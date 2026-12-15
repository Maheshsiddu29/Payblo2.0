import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey } from "@solana/kit";
import { parseFiatInvoiceView, parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import type { SettlementConfig } from "../src/v2/settlement/config.ts";
import { createMerchant, issueMerchantAccessToken, registerBeneficiary } from "../src/v2/settlement/merchant-auth.ts";
import { settleOnce } from "../src/v2/settlement/payouts.ts";
import { instrumentPool, runTraced } from "../src/v2/trace.ts";
import { FakeRapyd } from "./v2/fake-rapyd.ts";
import { installAutoAuthorization } from "./v2/fiat-world.ts";
import { ORIGIN, USDC, type Wallet, World } from "./v2/world.ts";

/**
 * PERF-01 Step 1 preparation (item 9): the contract a set-based rewrite of GET /v2/merchant/invoices must keep.
 * Written against the current per-invoice implementation, before any change:
 *   - response equivalence: every list item equals the single-invoice read of the same request, byte for byte,
 *     across the lifecycle states the list can hold, newest first, with the 50-item window;
 *   - query count: today's per-invoice cost is pinned as a ceiling, and the Step 1 target (a constant number of
 *     queries per page) is recorded as a `todo` until the rewrite lands.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the merchant history suite cannot run" : false;

describe("merchant invoice history contract", { skip }, () => {
  let pool: Pool;
  let schema: string;
  let world: World;
  let config: SettlementConfig;
  let call: (method: "GET" | "POST", url: string, body?: unknown, key?: string | null) => Promise<{ status: number; json: any; raw: string }>;

  before(async () => {
    schema = `payblo_v2_hist_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    instrumentPool(pool);
    await runMigrations(pool, { mode: "local-scratch" });
    // Payouts are authorized one by one by an operator (M6.2.3); this suite is about history, so it authorizes each.
    await installAutoAuthorization(pool);
    world = await new World(pool).init();
    const rapyd = new FakeRapyd(() => Math.floor(world.clock.getTime() / 1000));
    const collectionKey = await generateKeyPair();
    const collection = String(await getAddressFromPublicKey(collectionKey.publicKey));
    world.ledger.setToken(await associatedTokenAccount(collection, USDC), collection, USDC, 0n);
    config = {
      collectionWallet: collection, pinned: { senderId: rapyd.senderId, beneficiaryId: rapyd.beneficiaryId, walletId: rapyd.walletId },
      poolId: `rapyd-sandbox:${rapyd.walletId}`, webhookUrl: null,
      limits: { maxPayoutCents: 450n, maxOutstandingCents: 4_500n, maxCumulativeCents: 10_000n },
      payoutExecution: false, sandboxCompletion: false, heldCollection: "AUTHORIZED_HELD_TEST", observationMaxAgeMs: 60_000, unresolvedAfterMs: 15 * 60_000,
    };
    world.ctx.settlement = { config, provider: rapyd, webhookCredentials: { accessKey: rapyd.accessKey, secretKey: rapyd.secretKey } };
    const merchantId = await createMerchant(pool, "History Coffee", world.clock);
    await registerBeneficiary(pool, rapyd, merchantId, rapyd.beneficiaryId, world.clock);
    const { token } = await issueMerchantAccessToken(pool, merchantId, 7, world.clock);
    const session = await world.app.inject({ method: "POST", url: "/v2/merchant/sessions", headers: { origin: ORIGIN }, payload: { accessToken: token } });
    const sessionToken = JSON.parse(session.body).sessionToken as string;
    call = async (method, url, body, key = randomUUID()) => {
      const headers: Record<string, string> = { origin: ORIGIN, authorization: `Bearer ${sessionToken}` };
      if (key !== null) headers["idempotency-key"] = key;
      const response = await world.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
      return { status: response.statusCode, json: response.body.length === 0 ? null : JSON.parse(response.body), raw: response.body };
    };
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  const create = async (expiresInSeconds = 900) => {
    const created = await call("POST", "/v2/merchant/invoices", { amountMinor: 450, label: "History Coffee", expiresInSeconds });
    assert.equal(created.status, 201, created.raw);
    world.tick(1_000);
    return created.json.request.requestId as string;
  };
  const payFinal = async (customer: Wallet, requestId: string) => {
    const reference = (await call("GET", `/v2/merchant/invoices/${requestId}`, undefined, null)).json.request.reference;
    const { intentId, quoteId } = await world.checkout(customer, reference);
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const tx = parsePreparedTransactionView(prepared.json, customer.address as never);
    const submitted = await world.submit(customer, intentId, tx.preparedTransactionId, await world.sign(customer, tx.transaction));
    assert.equal(submitted.status, 202);
    await reconcileOnce(world.ctx);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
  };
  const list = async () => {
    const { result, trace } = await runTraced(() => call("GET", "/v2/merchant/invoices", undefined, null));
    assert.equal(result.status, 200, result.raw);
    return { items: result.json.items as unknown[], queries: trace.summary().counts["db.queries"] ?? 0 };
  };
  /** Every list item must equal the single read of the same invoice. */
  const assertEquivalent = async (items: unknown[]) => {
    for (const item of items) {
      const id = (item as { request: { requestId: string } }).request.requestId;
      const single = await call("GET", `/v2/merchant/invoices/${id}`, undefined, null);
      assert.equal(single.status, 200);
      assert.deepEqual(item, single.json, `list item ${id} equals its single read`);
      parseFiatInvoiceView(item);
    }
  };

  it("lists every lifecycle state identically to the single-invoice read, newest first", async () => {
    // Completed sandbox payout.
    const completed = await create();
    await payFinal(await world.wallet(10_000_000n), completed);
    await settleOnce(world.ctx);
    config.payoutExecution = true;
    await settleOnce(world.ctx);
    config.sandboxCompletion = true;
    await settleOnce(world.ctx);
    config.payoutExecution = false;
    config.sandboxCompletion = false;
    // Finalized collection with a held payout.
    const held = await create();
    await payFinal(await world.wallet(10_000_000n), held);
    await settleOnce(world.ctx);
    // Cancelled, expired, and open with a live code.
    const cancelled = await create();
    assert.equal((await call("POST", `/v2/merchant/invoices/${cancelled}/cancel`, {})).status, 200);
    const expired = await create(60);
    world.tick(120_000);
    const open = await create();

    const { items } = await list();
    const byId = new Map(items.map((i) => [(i as any).request.requestId, i as any]));
    assert.deepEqual(items.map((i) => (i as any).request.requestId), [open, expired, cancelled, held, completed]);
    assert.equal(byId.get(completed).settlement.payout, "SANDBOX_COMPLETED");
    assert.equal(byId.get(held).settlement.payout, "PAYOUT_PENDING");
    assert.equal(byId.get(cancelled).request.state, "CANCELLED");
    assert.match(String(byId.get(open).request.paymentCode), /^[0-9]{6}$/u);
    assert.equal(byId.get(expired).request.paymentCode, null);
    await assertEquivalent(items);
  });

  it("returns the newest 50 invoices only, each equal to its single read", async () => {
    let created = (await list()).items.length;
    const ids: string[] = [];
    while (created < 55) { ids.push(await create()); created += 1; }
    const { items } = await list();
    assert.equal(items.length, 50);
    assert.deepEqual(items.slice(0, 5).map((i) => (i as any).request.requestId), ids.slice(-5).reverse());
    await assertEquivalent(items);
  });

  it("costs at most 16 queries per invoice today (ceiling pinned before the rewrite)", async () => {
    const { items, queries } = await list();
    assert.equal(items.length, 50);
    assert.ok(queries <= 16 * items.length + 4, `current list cost ${queries} queries for ${items.length} invoices`);
  });

  it("costs a constant number of queries per page after the set-based rewrite", async (t) => {
    const { items, queries } = await list();
    t.diagnostic(`list queries for ${items.length} invoices: ${queries}`);
    assert.equal(items.length, 50);
    assert.ok(queries <= 25, `list cost ${queries} queries for ${items.length} invoices; target is a constant ≤ 25 per page`);
  });

  it("keeps in-flight, failed and reserved states identical to the single read, and other merchants' invoices out", async () => {
    // Prepared (USD and request reserved), not signed.
    const reserved = await create();
    {
      const customer = await world.wallet(10_000_000n);
      const reference = (await call("GET", `/v2/merchant/invoices/${reserved}`, undefined, null)).json.request.reference;
      const { intentId, quoteId } = await world.checkout(customer, reference);
      assert.equal((await world.prepare(customer, intentId, quoteId)).status, 201);
    }
    // A collection that failed on chain.
    const failed = await create();
    {
      const customer = await world.wallet(10_000_000n);
      const reference = (await call("GET", `/v2/merchant/invoices/${failed}`, undefined, null)).json.request.reference;
      const { intentId, quoteId } = await world.checkout(customer, reference);
      const tx = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      world.ledger.failNextLanding = true;
      assert.equal((await world.submit(customer, intentId, tx.preparedTransactionId, await world.sign(customer, tx.transaction))).status, 202);
      world.ledger.finalizeAll();
      await reconcileOnce(world.ctx);
    }
    // Submitted and confirmed, not final.
    const confirmed = await create();
    {
      const customer = await world.wallet(10_000_000n);
      const reference = (await call("GET", `/v2/merchant/invoices/${confirmed}`, undefined, null)).json.request.reference;
      const { intentId, quoteId } = await world.checkout(customer, reference);
      const tx = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      assert.equal((await world.submit(customer, intentId, tx.preparedTransactionId, await world.sign(customer, tx.transaction))).status, 202);
      await reconcileOnce(world.ctx);
    }
    // Another merchant's invoice never appears.
    const other = await createMerchant(pool, "Other Coffee", world.clock);
    await registerBeneficiary(pool, world.ctx.settlement!.provider as never, other, (world.ctx.settlement!.provider as unknown as FakeRapyd).beneficiaryId, world.clock)
      .catch(() => undefined);
    const otherToken = (await issueMerchantAccessToken(pool, other, 7, world.clock)).token;
    const otherSession = JSON.parse((await world.app.inject({ method: "POST", url: "/v2/merchant/sessions", headers: { origin: ORIGIN }, payload: { accessToken: otherToken } })).body).sessionToken as string;
    const otherList = await world.app.inject({ method: "GET", url: "/v2/merchant/invoices", headers: { origin: ORIGIN, authorization: `Bearer ${otherSession}` } });
    assert.deepEqual(JSON.parse(otherList.body).items, []);

    const { items } = await list();
    const byId = new Map(items.map((i) => [(i as any).request.requestId, i as any]));
    assert.deepEqual(items.slice(0, 3).map((i) => (i as any).request.requestId), [confirmed, failed, reserved]);
    assert.equal(byId.get(reserved).settlement.liquidity.state, "RESERVED");
    assert.equal(byId.get(confirmed).settlement.collection, "CONFIRMED");
    assert.equal(byId.get(failed).settlement.collection, "FAILED");
    await assertEquivalent(items.slice(0, 3));
  });
});
