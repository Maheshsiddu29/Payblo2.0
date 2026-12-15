import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parseIntentStatusHistory, parsePaymentIntentPage, parsePreparedTransactionView, parseQuoteSet } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileRepayments } from "../src/v2/lending-positions.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { createLendingWorld } from "./v2/lending-world.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * M6.4: backend-authoritative recovery of repayments across devices, lost responses, restarts and wallets that
 * broadcast on their own. "Two devices" are two independent sign-in sessions of the same wallet (each its own SIWS
 * challenge and session token); nothing is shared between them but the backend.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the recovery suite cannot run" : false;

let pool: Pool;
let schema: string;

/** A borrowed position, a wallet holding USDC to repay it, and a second device signed in to the same wallet. */
async function repayable() {
  const c = await createLendingWorld(pool);
  const deviceA = await c.customer();
  await c.pay(deviceA);
  c.world.ledger.setToken(await associatedTokenAccount(deviceA.address, USDC), deviceA.address, USDC, 6_000_000n);
  const deviceB: Wallet = await c.world.wallet(0n, 0n, deviceA.keyPair);
  assert.notEqual(deviceA.token, deviceB.token, "two independent sessions");
  const prepare = (device: Wallet, key: string = randomUUID()) => c.world.call("POST", `/v2/lending/positions/1/${c.firstId}/repay`, device, {}, key);
  const submit = (device: Wallet, operationId: string, signedTransaction: string, key: string = randomUUID()) =>
    c.world.call("POST", `/v2/lending/repayments/${operationId}/submit`, device, { signedTransaction }, key);
  const status = (device: Wallet, operationId: string) => c.world.call("GET", `/v2/lending/repayments/${operationId}`, device, undefined, null);
  const active = (device: Wallet) => c.world.call("GET", `/v2/lending/repayments?vaultId=1&positionId=${c.firstId}&active=true`, device, undefined, null);
  const rows = async () => (await pool.query(`SELECT operation_id, state, signature, signature_source, expired_reason, status_version FROM v2_lend_operations
    WHERE vault_id = 1 AND position_id = $1 ORDER BY created_at`, [c.firstId])).rows;
  const events = async (operationId: string) => (await pool.query(`SELECT version, payload FROM v2_status_events WHERE stream = 'lend_operation' AND subject_id = $1 ORDER BY version`,
    [operationId])).rows;
  return { c, deviceA, deviceB, prepare, submit, status, active, rows, events };
}

describe("v2 operation recovery: repayments across devices (M6.4)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6r_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("resumes the same repayment on a second device: same operation, message and disclosed terms; one open repayment", async () => {
    const r = await repayable();
    const a = await r.prepare(r.deviceA);
    assert.equal(a.status, 201, JSON.stringify(a.json));
    const b = await r.prepare(r.deviceB);
    assert.equal(b.status, 201, JSON.stringify(b.json));
    assert.equal(b.json.resumed, true);
    for (const field of ["operationId", "transaction", "messageSha256", "maxRepayAtomic", "debtAtomic", "collateralLamports", "networkFeeLamports"]) {
      assert.equal(b.json[field], a.json[field], field);
    }
    assert.equal((await r.rows()).length, 1);
    const found = await r.active(r.deviceB);
    assert.equal(found.status, 200);
    assert.deepEqual(found.json.items.map((i: { operationId: string }) => i.operationId), [a.json.operationId]);
    assert.equal(found.json.items[0].transaction, a.json.transaction, "device B can sign the very transaction device A was shown");
  });

  it("lets two devices prepare at the same moment and still holds one open repayment", async () => {
    const r = await repayable();
    const [a, b] = await Promise.all([r.prepare(r.deviceA), r.prepare(r.deviceB)]);
    assert.equal(r.c.world.errors.length, 0, JSON.stringify(r.c.world.errors.map((e) => String(e.error))));
    const ok = [a, b].filter((x) => x.status === 201);
    assert.ok(ok.length >= 1);
    for (const x of [a, b].filter((y) => y.status !== 201)) assert.equal(parseApiErrorBody(x.json).code, "OUTCOME_PENDING");
    assert.equal(new Set(ok.map((x) => x.json.operationId)).size, 1);
    assert.equal((await r.rows()).length, 1);
  });

  it("after device A's submit response is lost, device B sees the submitted repayment and cannot start another", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    const submitted = await r.submit(r.deviceA, prepared.json.operationId, signed);
    assert.equal(submitted.status, 202);
    // Device A never saw that answer. Device B, from nothing but the backend:
    const found = await r.active(r.deviceB);
    assert.equal(found.json.items.length, 1);
    assert.equal(found.json.items[0].signature, submitted.json.signature);
    assert.ok(["SUBMITTED", "CONFIRMED"].includes(found.json.items[0].state));
    const again = await r.prepare(r.deviceB);
    assert.equal(again.status, 409);
    assert.equal(parseApiErrorBody(again.json).code, "OUTCOME_PENDING");
    // Retrying the same signed bytes from device B returns the recorded signature; nothing new is broadcast as a new transaction.
    const retry = await r.submit(r.deviceB, prepared.json.operationId, signed);
    assert.equal(retry.status, 202);
    assert.equal(retry.json.signature, submitted.json.signature);
    r.c.world.ledger.finalizeAll();
    const final = await r.status(r.deviceB, prepared.json.operationId);
    assert.equal(final.json.state, "FINALIZED");
    assert.equal(final.json.position.state, "REPAID", "the authoritative lending state is re-read from the protocol");
    const versions = (await r.events(prepared.json.operationId)).map((e) => e.version);
    assert.deepEqual(versions, [...versions].sort((x, y) => Number(x) - Number(y)));
    assert.equal(new Set(versions).size, versions.length, "strictly increasing status versions");
  });

  it("expires an abandoned unsigned repayment only once its blockhash is past everywhere and its message is proven absent", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    // Still valid: status reads never expire it.
    assert.equal((await r.status(r.deviceB, prepared.json.operationId)).json.state, "PREPARED");
    r.c.world.ledger.advance(200n);
    const after = await r.status(r.deviceB, prepared.json.operationId);
    assert.equal(after.json.state, "EXPIRED");
    assert.equal(after.json.expiredReason, "BLOCKHASH_EXPIRED_UNSIGNED");
    assert.equal(after.json.transaction, null, "an expired repayment offers nothing to sign");
    // Definitively non-executable: a new repayment may now be prepared.
    const fresh = await r.prepare(r.deviceB);
    assert.equal(fresh.status, 201, JSON.stringify(fresh.json));
    assert.notEqual(fresh.json.operationId, prepared.json.operationId);
    assert.equal(fresh.json.resumed, undefined);
  });

  it("finds a repayment the wallet broadcast itself and never marks it expired", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    // The wallet broadcasts; Payblo never receives the bytes (the app was closed).
    await r.c.world.ledger.sendRaw(Buffer.from(signed, "base64"));
    r.c.world.ledger.finalizeAll();
    r.c.world.ledger.advance(200n);
    const seen = await r.status(r.deviceB, prepared.json.operationId);
    assert.equal(seen.json.state, "FINALIZED", JSON.stringify(seen.json));
    assert.equal(seen.json.signatureSource, "FOUND_ON_CHAIN");
    assert.equal(seen.json.expiredReason, null);
    assert.equal(seen.json.position.state, "REPAID");
  });

  it("records a repayment the wallet already broadcast when the app submits it afterwards, instead of refusing it", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    await r.c.world.ledger.sendRaw(Buffer.from(signed, "base64"));
    // The app reconnects late: the blockhash has passed, so this request alone would answer "expired". It looks first.
    r.c.world.ledger.advance(200n);
    const late = await r.submit(r.deviceA, prepared.json.operationId, signed);
    assert.equal(late.status, 202, JSON.stringify(late.json));
    const row = (await r.rows())[0];
    assert.equal(row.signature_source, "FOUND_ON_CHAIN");
    assert.equal(row.expired_reason, null);
    assert.ok(["SUBMITTED", "CONFIRMED"].includes(row.state));
    // When the simulation still passes (bytes not yet landed or landed), the app's submit records the same bytes as RECORDED;
    // either way there is one signature and one operation.
    assert.equal((await r.rows()).length, 1);
  });

  it("follows a submitted repayment with every client gone: the worker finalizes it, or rebroadcasts the same bytes while valid", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    r.c.world.ledger.sendMode = "accept";
    const submitted = await r.submit(r.deviceA, prepared.json.operationId, signed);
    assert.equal(submitted.status, 202);
    const sentBefore = r.c.world.ledger.sent.length;
    r.c.world.ledger.sendMode = "land";
    // No client reads anything. The worker:
    await reconcileRepayments(r.c.world.ctx);
    // The sweep covers every open repayment in this database; whatever it sends must be some operation's recorded bytes.
    const recorded = new Set((await pool.query(`SELECT signature FROM v2_lend_operations WHERE signature IS NOT NULL`)).rows.map((x) => x.signature));
    const resent = r.c.world.ledger.sent.slice(sentBefore);
    assert.ok(resent.includes(submitted.json.signature), "this repayment's recorded bytes were rebroadcast");
    assert.ok(resent.every((x) => recorded.has(x)), "only recorded bytes are ever rebroadcast");
    r.c.world.ledger.finalizeAll();
    const states = await reconcileRepayments(r.c.world.ctx);
    assert.equal(states.get(prepared.json.operationId), "FINALIZED");
  });

  it("never moves a repayment backwards under concurrent stale status reads", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    await r.submit(r.deviceA, prepared.json.operationId, signed);
    r.c.world.ledger.finalizeAll();
    const reads = await Promise.all(Array.from({ length: 6 }, (_, i) => r.status(i % 2 === 0 ? r.deviceA : r.deviceB, prepared.json.operationId)));
    assert.ok(reads.every((x) => x.status === 200));
    const row = (await r.rows())[0];
    assert.equal(row.state, "FINALIZED");
    const states = (await r.events(prepared.json.operationId)).map((e) => e.payload.state);
    assert.equal(states.filter((s: string) => s === "FINALIZED").length, 1, "finalized once");
    assert.ok(states.indexOf("FINALIZED") === states.length - 1, "nothing after FINALIZED");
  });

  it("keeps one wallet's repayments invisible to another wallet", async () => {
    const r = await repayable();
    const prepared = await r.prepare(r.deviceA);
    const stranger = await r.c.customer();
    assert.equal((await r.status(stranger, prepared.json.operationId)).status, 404);
    const list = await r.c.world.call("GET", "/v2/lending/repayments", stranger, undefined, null);
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.items, []);
    const signed = await r.c.world.sign(r.deviceA, prepared.json.transaction);
    assert.equal((await r.submit(stranger, prepared.json.operationId, signed)).status, 404);
  });
});

describe("v2 operation recovery: payments across devices (M6.4)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6p_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  /** One customer, two independent sessions (devices), a merchant with invoices. */
  async function twoDevices() {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const deviceA = await world.wallet(50_000_000n);
    const deviceB: Wallet = await world.wallet(0n, 0n, deviceA.keyPair);
    const activity = async (device: Wallet, query = "") => {
      const r = await world.call("GET", `/v2/payment-intents${query}`, device, undefined, null);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return parsePaymentIntentPage(r.json);
    };
    return { world, merchant, deviceA, deviceB, activity };
  }

  it("shows the same authoritative history on both devices, including a pending payment, and finishes it from either", async () => {
    const d = await twoDevices();
    // One finalized payment and one left PROCESSING (signed and submitted on device A, then the phone died).
    const paidInvoice = await d.world.invoice(d.merchant, "1000000");
    const paid = await d.world.checkout(d.deviceA, paidInvoice.reference);
    const paidPrep = parsePreparedTransactionView((await d.world.prepare(d.deviceA, paid.intentId, paid.quoteId)).json, d.deviceA.address as never);
    await d.world.submit(d.deviceA, paid.intentId, paidPrep.preparedTransactionId, await d.world.sign(d.deviceA, paidPrep.transaction));
    await reconcileOnce(d.world.ctx);
    d.world.ledger.finalizeAll();
    await reconcileOnce(d.world.ctx);
    // The test clock is frozen; equal created_at would order by intent id (deterministic, but not "newest").
    d.world.tick(1_000);
    const pendingInvoice = await d.world.invoice(d.merchant, "2000000");
    const pending = await d.world.checkout(d.deviceA, pendingInvoice.reference);
    const pendingPrep = parsePreparedTransactionView((await d.world.prepare(d.deviceA, pending.intentId, pending.quoteId)).json, d.deviceA.address as never);
    d.world.ledger.sendMode = "accept";
    const sent = await d.world.submit(d.deviceA, pending.intentId, pendingPrep.preparedTransactionId, await d.world.sign(d.deviceA, pendingPrep.transaction));
    assert.equal(sent.status, 202);

    const onA = await d.activity(d.deviceA);
    const onB = await d.activity(d.deviceB);
    assert.deepEqual(onB.items.map((i) => i.intentId), onA.items.map((i) => i.intentId), "the same history, from the backend alone");
    assert.deepEqual(onB.items.map((i) => i.intentId), [pending.intentId, paid.intentId], "newest first");
    assert.equal(onB.items[0]!.state, "PROCESSING", "the pending payment is recovered on device B");
    assert.equal(onB.items[1]!.state, "FINALIZED");
    // Device B can never start a second payment while the first is unresolved.
    const again = await d.world.prepare(d.deviceB, pending.intentId, pending.quoteId);
    assert.equal(again.status, 409, JSON.stringify(again.json));
    // The original attempt lands; device B sees it finalize with no client action on device A.
    d.world.ledger.sendMode = "land";
    await d.world.ledger.sendRaw(Buffer.from(await d.world.sign(d.deviceA, pendingPrep.transaction), "base64")).catch(() => undefined);
    await reconcileOnce(d.world.ctx);
    d.world.ledger.finalizeAll();
    await reconcileOnce(d.world.ctx);
    const finalB = await d.activity(d.deviceB, "?state=FINALIZED");
    assert.deepEqual(finalB.items.map((i) => i.intentId).sort(), [paid.intentId, pending.intentId].sort());
    const history = await d.world.call("GET", `/v2/payment-intents/${pending.intentId}/events`, d.deviceB, undefined, null);
    const parsed = parseIntentStatusHistory(history.json);
    // Forward only: each state's first appearance follows the engine's order (CONFIRMED may be skipped when finality comes with it).
    const order = ["CREATED", "QUOTED", "READY", "PROCESSING", "CONFIRMED", "FINALIZED"];
    const seen = parsed.events.map((e) => order.indexOf(e.state)).filter((i) => i >= 0);
    assert.deepEqual(seen, [...seen].sort((x, y) => x - y), JSON.stringify(parsed.events.map((e) => e.state)));
    assert.equal(parsed.events.at(-1)!.state, "FINALIZED");
    assert.equal(parsed.events.filter((e) => e.state === "FINALIZED").length, 1);
    for (const e of parsed.events) for (const forbidden of [d.deviceA.address, d.merchant.address]) assert.ok(!JSON.stringify(e).includes(forbidden), "no addresses in history");
  });

  it("pages the activity with an opaque cursor and filters by kind, inside the payer's scope only", async () => {
    const d = await twoDevices();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const invoice = await d.world.invoice(d.merchant, "1000000");
      ids.unshift((await d.world.checkout(d.deviceA, invoice.reference)).intentId);
      d.world.tick(1_000);
    }
    const first = await d.activity(d.deviceB, "?limit=2");
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor !== null);
    const second = await d.activity(d.deviceB, `?limit=2&cursor=${first.nextCursor}`);
    const third = await d.activity(d.deviceB, `?limit=2&cursor=${second.nextCursor}`);
    assert.deepEqual([...first.items, ...second.items, ...third.items].map((i) => i.intentId), ids);
    assert.equal(third.nextCursor, null);
    assert.equal((await d.activity(d.deviceB, "?kind=P2P")).items.length, 0);
    // Another payer, even holding this payer's cursor, sees nothing of it.
    const stranger = await d.world.wallet(0n);
    assert.deepEqual((await d.activity(stranger)).items, []);
    assert.deepEqual((await d.activity(stranger, `?cursor=${first.nextCursor}`)).items, []);
    assert.equal((await d.world.call("GET", `/v2/payment-intents/${ids[0]}/events`, stranger, undefined, null)).status, 404);
    assert.equal((await d.world.call("GET", `/v2/payment-intents?unknown=1`, d.deviceA, undefined, null)).status, 400);
  });

  it("lists signed payments sent and received in GET /v2/activity, the same on both devices, scoped to the wallet", async () => {
    const d = await twoDevices();
    const invoice = await d.world.invoice(d.merchant, "1500000");
    const paid = await d.world.checkout(d.deviceA, invoice.reference);
    const prep = parsePreparedTransactionView((await d.world.prepare(d.deviceA, paid.intentId, paid.quoteId)).json, d.deviceA.address as never);
    const submitted = await d.world.submit(d.deviceA, paid.intentId, prep.preparedTransactionId, await d.world.sign(d.deviceA, prep.transaction));
    await reconcileOnce(d.world.ctx);
    d.world.ledger.finalizeAll();
    await reconcileOnce(d.world.ctx);
    d.world.tick(1_000);
    // Quoted but never signed: not activity.
    await d.world.checkout(d.deviceA, (await d.world.invoice(d.merchant, "2500000")).reference);
    const read = async (w: Wallet, query = "") => {
      const r = await d.world.call("GET", `/v2/activity${query}`, w, undefined, null);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { items: { intentId: string; direction: string; signature: string; receiptId: string | null; state: string; counterparty: { walletAddress: string }; amount: { amountAtomic: string } }[]; nextCursor: string | null };
    };
    const onA = await read(d.deviceA);
    const onB = await read(d.deviceB);
    assert.deepEqual(onB, onA, "identical from the backend alone");
    assert.equal(onB.items.length, 1);
    const item = onB.items[0]!;
    assert.deepEqual([item.intentId, item.direction, item.state, item.signature, item.amount.amountAtomic, item.counterparty.walletAddress],
      [paid.intentId, "SENT", "FINALIZED", submitted.json.signature, "1500000", d.merchant.address]);
    assert.ok(item.receiptId !== null, "the verified receipt is named");
    const merchantSide = await read(d.merchant, "?direction=RECEIVED");
    assert.deepEqual(merchantSide.items.map((i) => [i.intentId, i.direction, i.counterparty.walletAddress]), [[paid.intentId, "RECEIVED", d.deviceA.address]]);
    assert.deepEqual((await read(d.merchant, "?direction=SENT")).items, []);
    const stranger = await d.world.wallet(0n);
    assert.deepEqual((await read(stranger)).items, []);
    assert.equal((await d.world.call("GET", "/v2/activity?direction=BOTH", d.deviceA, undefined, null)).status, 400);
    assert.equal((await d.world.call("GET", "/v2/activity?since=1", d.deviceA, undefined, null)).status, 400);
  });

  it("lists a direct wallet transfer as RECEIVED for its recipient only, with the recipient able to read its receipt (FE-M6.4)", async () => {
    const d = await twoDevices();
    const friend = await d.world.wallet(0n);
    const created = await d.world.call("POST", "/v2/payment-intents", d.deviceA, {
      cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: friend.address },
      recipientAmount: { kind: "TOKEN", mint: USDC, amountAtomic: "1250000" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const intentId = created.json.intentId as string;
    const quotes = parseQuoteSet((await d.world.call("POST", `/v2/payment-intents/${intentId}/quotes`, d.deviceA, {})).json);
    const read = async (w: Wallet, query = "") => {
      const r = await d.world.call("GET", `/v2/activity${query}`, w, undefined, null);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { items: { intentId: string; direction: string; kind: string; state: string; receiptId: string | null;
        counterparty: { walletAddress: string }; amount: { amountAtomic: string } }[]; nextCursor: string | null };
    };
    // Quoted but unsigned: not yet activity for either side.
    assert.deepEqual((await read(friend)).items, []);
    const prep = parsePreparedTransactionView((await d.world.prepare(d.deviceA, intentId, quotes.recommendation.quoteId!)).json, d.deviceA.address as never);
    await d.world.submit(d.deviceA, intentId, prep.preparedTransactionId, await d.world.sign(d.deviceA, prep.transaction));
    await reconcileOnce(d.world.ctx);
    d.world.ledger.finalizeAll();
    await reconcileOnce(d.world.ctx);

    const received = await read(friend, "?direction=RECEIVED");
    assert.deepEqual(received.items.map((i) => [i.intentId, i.direction, i.kind, i.state, i.counterparty.walletAddress, i.amount.amountAtomic]),
      [[intentId, "RECEIVED", "P2P", "FINALIZED", d.deviceA.address, "1250000"]]);
    assert.ok(received.items[0]!.receiptId !== null);
    assert.deepEqual((await read(friend, "?direction=SENT")).items, []);
    // The sender sees it once, as SENT, on either device; never as RECEIVED.
    assert.deepEqual((await read(d.deviceB)).items.map((i) => [i.intentId, i.direction]), [[intentId, "SENT"]]);
    assert.deepEqual((await read(d.deviceA, "?direction=RECEIVED")).items, []);
    const receipt = await d.world.call("GET", `/v2/payment-intents/${intentId}/receipt`, friend, undefined, null);
    assert.equal(receipt.status, 200, JSON.stringify(receipt.json));
    assert.equal(receipt.json.recipientWallet, friend.address);
    const stranger = await d.world.wallet(0n);
    assert.deepEqual((await read(stranger)).items, []);
    assert.equal((await d.world.call("GET", `/v2/payment-intents/${intentId}/receipt`, stranger, undefined, null)).status, 404);
    // The recipient may read the receipt, never the payer's intent (no status, history or actions).
    assert.equal((await d.world.call("GET", `/v2/payment-intents/${intentId}`, friend, undefined, null)).status, 404);
    const paged = await read(friend, "?limit=1");
    assert.equal(paged.items.length, 1);
    assert.equal(paged.nextCursor, null);
  });

  it("refuses to execute an expired quote from either device", async () => {
    const d = await twoDevices();
    const invoice = await d.world.invoice(d.merchant, "1000000");
    const { intentId, quoteId } = await d.world.checkout(d.deviceA, invoice.reference);
    d.world.tick(10 * 60_000);
    const prepared = await d.world.prepare(d.deviceB, intentId, quoteId);
    assert.equal(prepared.status, 410, JSON.stringify(prepared.json));
    assert.ok(["QUOTE_EXPIRED", "INTENT_EXPIRED"].includes(parseApiErrorBody(prepared.json).code));
  });
});
