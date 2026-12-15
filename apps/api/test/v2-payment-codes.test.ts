import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";
import Fastify from "fastify";
import type { Pool } from "pg";
import {
  PAYMENT_CODE_POLICY,
  parseApiErrorBody,
  parsePaymentCodeResolution,
  parsePaymentRequestList,
  parsePreparedTransactionView,
} from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { PaymentCodeGuard } from "../src/v2/payment-codes.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import { registerV2Routes } from "../src/v2/routes.ts";
import { ORIGIN, type Wallet, World } from "./v2/world.ts";

/**
 * Six-digit payment codes and active-invoice recovery, through the HTTP
 * routes against PostgreSQL. No network: wallets and the ledger are in memory.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the payment code suite cannot run" : false;

let pool: Pool;
let schema: string;

/** A code source that returns the given values in order, then random ones. */
function scripted(...values: number[]): () => number {
  let i = 0;
  return () => (i < values.length ? values[i++]! : Math.floor(Math.random() * 1_000_000));
}

describe("v2 payment codes", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_codes_${randomBytes(6).toString("hex")}`;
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

  let world: World;
  beforeEach(async () => {
    await pool.query(`TRUNCATE v2_payment_codes, v2_payment_requests CASCADE`).catch(() => undefined);
    world = await new World(pool).init();
  });

  const resolve = (wallet: Wallet | null, code: unknown) => world.call("POST", "/v2/payment-codes/resolve", wallet, { cluster: "solana-devnet", code }, null);
  const counts = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM v2_payment_intents)::int intents, (SELECT count(*) FROM v2_request_reservations)::int reservations,
      (SELECT count(*) FROM v2_funding_quotes)::int quotes, (SELECT count(*) FROM v2_transactions)::int attempts,
      (SELECT count(*) FROM v2_payment_requests)::int requests, (SELECT count(*) FROM v2_status_events)::int events`)).rows[0];
  const withoutTrace = (json: { error: Record<string, unknown> }) => JSON.stringify({ ...json.error, traceId: null });

  it("gives every single-use invoice a six-digit code that resolves to the same invoice as its QR link, without side effects", async () => {
    world.ctx.paymentCodeSource = scripted(4217);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    assert.equal(invoice.paymentCode, "004217", "leading zeros are part of the code");
    const owner = await world.call("GET", `/v2/payment-requests/${invoice.requestId}`, merchant, undefined, null);
    assert.equal(owner.json.paymentCode, "004217");

    const before = await counts();
    const hit = await resolve(customer, "004217");
    assert.equal(hit.status, 200, JSON.stringify(hit.json));
    const resolution = parsePaymentCodeResolution(hit.json);
    assert.equal(resolution.checkoutUrl, invoice.checkoutUrl, "QR and code open the same checkout link");
    assert.equal(resolution.status.reference, invoice.reference);
    assert.equal(resolution.status.label, "Corner Coffee");
    assert.equal(resolution.status.amountAtomic, "4500000");
    assert.ok(!JSON.stringify(hit.json).includes(merchant.address), "no wallet address is disclosed");
    assert.ok(!("paymentCode" in hit.json.status), "the public status never carries the code");
    assert.deepEqual(await counts(), before, "resolution creates no intent, reservation, quote, attempt, request or event");
  });

  it("refuses unauthenticated, cross-origin and cross-cluster lookups", async () => {
    const merchant = await world.wallet(0n);
    const invoice = await world.invoice(merchant);
    assert.equal(parseApiErrorBody((await resolve(null, invoice.paymentCode)).json).code, "UNAUTHENTICATED");
    const response = await world.app.inject({ method: "POST", url: "/v2/payment-codes/resolve", headers: { authorization: `Bearer ${merchant.token}`, origin: "https://evil.example.com" },
      payload: { cluster: "solana-devnet", code: invoice.paymentCode } });
    assert.equal(JSON.parse(response.body).error.code, "ORIGIN_NOT_ALLOWED");
    const other = await world.call("POST", "/v2/payment-codes/resolve", merchant, { cluster: "solana-mainnet", code: invoice.paymentCode }, null);
    assert.equal(parseApiErrorBody(other.json).code, "CLUSTER_MISMATCH");
  });

  it("answers unknown, expired, cancelled and paid codes with the same not-found response", async () => {
    world.ctx.paymentCodeSource = scripted(111111, 222222, 333333);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const lookups = await world.wallet(0n);
    const unknown = await resolve(lookups, "999999");

    const cancelled = await world.invoice(merchant);
    assert.equal((await world.call("POST", `/v2/payment-requests/${cancelled.requestId}/cancel`, merchant, {})).status, 200);
    const cancelledLookup = await resolve(lookups, "111111");

    const paid = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, paid.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    assert.equal((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).status, 202);
    await reconcileOnce(world.ctx);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    assert.equal((await world.status(paid.reference)).state, "PAID");
    const paidLookup = await resolve(customer, "222222");
    const paidOwner = await world.call("GET", `/v2/payment-requests/${paid.requestId}`, merchant, undefined, null);
    assert.equal(paidOwner.json.paymentCode, null, "a paid invoice's code is never shown again");

    await world.invoice(merchant, "1000000", 120);
    world.tick(121_000);
    const expiredLookup = await resolve(customer, "333333");

    for (const r of [unknown, cancelledLookup, paidLookup, expiredLookup]) {
      assert.equal(r.status, 404);
      assert.equal(withoutTrace(r.json), withoutTrace(unknown.json), "every miss is byte-identical apart from the trace id");
    }
    assert.equal(unknown.json.error.code, "PAYMENT_CODE_NOT_FOUND");
    assert.equal(unknown.json.error.details, null);
    for (const code of ["999999", "111111", "222222", "333333"]) {
      assert.ok(![unknown, cancelledLookup, paidLookup, expiredLookup].some((r) => JSON.stringify(r.json).includes(code)), "the code is never echoed");
    }
  });

  it("refuses malformed codes without counting them as guesses", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(0n);
    const invoice = await world.invoice(merchant);
    for (const bad of ["12345", "1234567", "12a456", " 123456", "１２３４５６", 123456, null]) {
      const r = await resolve(customer, bad);
      assert.equal(r.status, 400, `${String(bad)} -> ${r.status}`);
      assert.equal(r.json.error.code, "VALIDATION_FAILED");
    }
    assert.equal((await resolve(customer, invoice.paymentCode)).status, 200, "seven malformed inputs did not lock the wallet");
  });

  it("locks a wallet after five failed guesses, even for a correct code, and a success never resets the count", async () => {
    world.ctx.paymentCodeSource = scripted(500500);
    const merchant = await world.wallet(0n);
    const guesser = await world.wallet(0n);
    const bystander = await world.wallet(0n);
    await world.invoice(merchant);
    for (let i = 0; i < 4; i += 1) assert.equal((await resolve(guesser, `90000${i}`)).status, 404);
    assert.equal((await resolve(guesser, "500500")).status, 200);
    assert.equal((await resolve(guesser, "900009")).status, 404, "fifth failure");
    const locked = await resolve(guesser, "500500");
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error.code, "PAYMENT_CODE_ATTEMPTS_EXCEEDED");
    assert.equal(locked.json.error.details.kind, "RETRY_AFTER");
    const wait = locked.json.error.details.retryAfterSeconds;
    assert.ok(wait > 0 && wait <= PAYMENT_CODE_POLICY.failureWindowSeconds, String(wait));
    assert.equal(locked.headers["retry-after"], String(wait));
    assert.equal((await resolve(bystander, "500500")).status, 200, "another wallet is unaffected");
  });

  it("never gives two live invoices the same code: collisions draw again, and exhaustion creates nothing", async () => {
    world.ctx.paymentCodeSource = scripted(123123, 123123, 456456);
    const merchant = await world.wallet(0n);
    const first = await world.invoice(merchant);
    const second = await world.invoice(merchant);
    assert.equal(first.paymentCode, "123123");
    assert.equal(second.paymentCode, "456456", "the colliding draw was replaced");

    world.ctx.paymentCodeSource = () => 123123;
    const before = await counts();
    const exhausted = await world.call("POST", "/v2/payment-requests", merchant, {
      cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic: "1000000", mint: world.ctx.cluster === "solana-devnet" ? first.asset.mint : "", label: "Corner Coffee", expiresInSeconds: 900,
    });
    assert.equal(exhausted.status, 503);
    assert.equal(exhausted.json.error.code, "PAYMENT_CODE_UNAVAILABLE");
    assert.deepEqual(await counts(), before, "the invoice was not created without a code");

    world.ctx.paymentCodeSource = scripted(777777, 777777);
    const [a, b] = await Promise.all([world.invoice(merchant), world.invoice(merchant)]);
    assert.notEqual(a.paymentCode, b.paymentCode, "concurrent creations never share a live code");
  });

  it("quarantines a code for a day after its invoice expires, then reuses it for a new invoice only", async () => {
    world.ctx.paymentCodeSource = scripted(424242);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(0n);
    const old = await world.invoice(merchant, "1000000", 300);
    world.tick(301_000);
    world.ctx.paymentCodeSource = scripted(424242, 515151);
    const during = await world.invoice(merchant);
    assert.equal(during.paymentCode, "515151", "an expired invoice's code is not reissued during quarantine");
    assert.equal((await resolve(customer, "424242")).status, 404);

    world.tick(24 * 3600_000);
    // Sessions last 8 hours: both wallets sign in again after the day passes.
    const merchantAgain = await world.wallet(0n, 0n, merchant.keyPair);
    const customerAgain = await world.wallet(0n, 0n, customer.keyPair);
    world.ctx.paymentCodeSource = scripted(424242);
    const fresh = await world.invoice(merchantAgain);
    assert.equal(fresh.paymentCode, "424242");
    const r = parsePaymentCodeResolution((await resolve(customerAgain, "424242")).json);
    assert.equal(r.status.reference, fresh.reference);
    assert.notEqual(r.status.reference, old.reference);
    const history = (await pool.query(`SELECT request_id, retired_at FROM v2_payment_codes WHERE code = '424242' ORDER BY issued_at`)).rows;
    assert.equal(history.length, 2, "the old binding is kept as history");
    assert.ok(history[0].retired_at !== null && history[1].retired_at === null);
  });

  it("resolves an invoice a payment already holds, which still cannot be paid twice", async () => {
    world.ctx.paymentCodeSource = scripted(606060);
    const merchant = await world.wallet(0n);
    const first = await world.wallet(10_000_000n);
    const second = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(first, invoice.reference);
    assert.equal((await world.prepare(first, intentId, quoteId)).status, 201);
    const r = parsePaymentCodeResolution((await resolve(second, "606060")).json);
    assert.equal(r.status.payment, "RESERVED");
    assert.equal(r.status.safeToCollectAnother, false);
    const intent = await world.call("POST", "/v2/payment-intents", second, { cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: invoice.reference } });
    if (intent.status === 201) {
      const quotes = await world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, second, {});
      const prepared = await world.prepare(second, intent.json.intentId, quotes.json.recommendation?.quoteId);
      assert.equal(parseApiErrorBody(prepared.json).code, "REQUEST_IN_PROGRESS");
    } else {
      assert.equal(parseApiErrorBody(intent.json).code, "REQUEST_IN_PROGRESS");
    }
  });

  it("lists a merchant's own invoices newest first for recovery, with OPEN meaning still payable, in pages", async () => {
    const merchant = await world.wallet(0n);
    const stranger = await world.wallet(0n);
    const expiring = await world.invoice(merchant, "1000000", 120);
    world.tick(1000);
    const open = await world.invoice(merchant);
    world.tick(1000);
    const cancelled = await world.invoice(merchant);
    await world.call("POST", `/v2/payment-requests/${cancelled.requestId}/cancel`, merchant, {});
    world.tick(120_000);

    type Item = { requestId: string; paymentCode: string | null; state: string };
    const list = async (query = "", who: Wallet | null = merchant) => {
      const r = await world.call("GET", `/v2/payment-requests${query}`, who, undefined, null);
      return { status: r.status, page: r.status === 200 ? parsePaymentRequestList(r.json, (v) => v as Item) : null };
    };
    const all = (await list()).page!;
    assert.deepEqual(all.items.map((r) => r.requestId), [cancelled.requestId, open.requestId, expiring.requestId]);
    assert.deepEqual(all.items.map((r) => r.paymentCode === null), [true, false, true], "only the payable invoice shows its code");
    assert.equal(all.nextCursor, null);
    const active = (await list("?state=OPEN&limit=5")).page!;
    assert.deepEqual(active.items.map((r) => r.requestId), [open.requestId], "expired and cancelled invoices are not active");
    assert.equal(active.items[0]!.paymentCode, open.paymentCode);

    const first = (await list("?limit=2")).page!;
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor !== null);
    const second = (await list(`?limit=2&cursor=${first.nextCursor}`)).page!;
    assert.deepEqual([...first.items, ...second.items].map((r) => r.requestId), all.items.map((r) => r.requestId), "pages neither skip nor repeat");
    assert.equal(second.nextCursor, null);

    assert.equal((await list("", stranger)).page!.items.length, 0, "owner only");
    assert.equal((await list(`?cursor=${first.nextCursor}`, stranger)).page!.items.length, 0, "another wallet's cursor reveals nothing");
    for (const bad of ["?limit=0", "?limit=51", "?state=PENDING", "?page=2", "?cursor=%21%21"]) assert.equal((await list(bad)).status, 400, bad);
    assert.equal((await list("", null)).status, 401);
  });

  it("pays an invoice found by its code end to end, then retires the code from view and records latency marks", async () => {
    world.ctx.paymentCodeSource = scripted(246810);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const found = parsePaymentCodeResolution((await resolve(customer, "246810")).json);
    const reference = found.checkoutUrl.split("/pay/")[1]!;
    assert.equal(reference, invoice.reference);
    const { intentId, quoteId } = await world.checkout(customer, reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    assert.equal((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).status, 202);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();
    assert.equal((await world.status(reference)).state, "PAID");
    assert.equal((await resolve(customer, "246810")).status, 404, "a paid invoice's code no longer resolves");
    const marks = await readMarks(pool, intentId);
    for (const stage of ["SUBMIT_RECEIVED", "RPC_ACCEPTED", "FINALIZED_OBSERVED", "MERCHANT_NOTIFIED"] as const) assert.ok(marks.has(stage), stage);
  });

  it("never writes a code into the request log", async () => {
    world.ctx.paymentCodeSource = scripted(818181);
    const merchant = await world.wallet(0n);
    await world.invoice(merchant);
    const lines: string[] = [];
    const app = Fastify({ logger: { level: "trace", stream: new Writable({ write(chunk, _e, done) { lines.push(String(chunk)); done(); } }) } });
    registerV2Routes(app, world.ctx);
    for (const code of ["818181", "717171"]) {
      await app.inject({ method: "POST", url: "/v2/payment-codes/resolve", headers: { authorization: `Bearer ${merchant.token}`, origin: ORIGIN },
        payload: { cluster: "solana-devnet", code } });
    }
    assert.ok(lines.length > 0, "the logger ran");
    assert.ok(!lines.some((line) => line.includes("818181") || line.includes("717171")), "no code in any log line");
  });

  it("enforces one holder per code, retirement only after quarantine and immutability in the database itself", async () => {
    world.ctx.paymentCodeSource = scripted(303030);
    const merchant = await world.wallet(0n);
    const a = await world.invoice(merchant);
    const b = await world.invoice(merchant);
    const row = (await pool.query(`SELECT * FROM v2_payment_codes WHERE request_id = $1`, [a.requestId])).rows[0];
    await assert.rejects(pool.query(`INSERT INTO v2_payment_codes (code_id, code, request_id, cluster, issued_at, expires_at, reusable_after)
      VALUES (gen_random_uuid(), '303030', $1, 'solana-devnet', now(), now() + interval '5 minutes', now() + interval '1 day 5 minutes')`, [b.requestId]),
      /duplicate key|unique/u, "a second holder of a live code is refused");
    await assert.rejects(pool.query(`UPDATE v2_payment_codes SET retired_at = issued_at WHERE code_id = $1`, [row.code_id]), /check/u, "no retirement before quarantine");
    await assert.rejects(pool.query(`UPDATE v2_payment_codes SET code = '303031' WHERE code_id = $1`, [row.code_id]), /immutable/u);
    await assert.rejects(pool.query(`DELETE FROM v2_payment_codes WHERE code_id = $1`, [row.code_id]));
    await assert.rejects(pool.query(`INSERT INTO v2_payment_codes (code_id, code, request_id, cluster, issued_at, expires_at, reusable_after)
      VALUES (gen_random_uuid(), '12345', $1, 'solana-devnet', now(), now() + interval '5 minutes', now() + interval '1 day 5 minutes')`, [b.requestId]), /check/u);
  });
});

describe("payment code failure guard", () => {
  const W = PAYMENT_CODE_POLICY.failureWindowSeconds * 1000;
  it("limits per client across wallets, and across the service, in fixed windows", () => {
    const guard = new PaymentCodeGuard();
    for (let i = 0; i < PAYMENT_CODE_POLICY.maxFailuresPerClient; i += 1) guard.recordFailure(`wallet-${i}`, "198.51.100.7", 1000);
    assert.ok(guard.retryAfterSeconds("fresh-wallet", "198.51.100.7", 1000) > 0, "the address is locked for every wallet");
    assert.equal(guard.retryAfterSeconds("fresh-wallet", "198.51.100.8", 1000), 0);
    assert.equal(guard.retryAfterSeconds("fresh-wallet", "198.51.100.7", 1000 + W), 0, "the window ends");

    const service = new PaymentCodeGuard();
    for (let i = 0; i < PAYMENT_CODE_POLICY.maxFailuresGlobal; i += 1) service.recordFailure(`w${i}`, `203.0.113.${i % 250}/${i}`, 5000);
    assert.ok(service.retryAfterSeconds("anyone", "192.0.2.1", 5000) > 0, "service-wide pause");
    assert.equal(service.retryAfterSeconds("anyone", "192.0.2.1", 5000 + W), 0);
  });

  it("reports the remaining window in whole seconds", () => {
    const guard = new PaymentCodeGuard();
    for (let i = 0; i < PAYMENT_CODE_POLICY.maxFailuresPerWallet; i += 1) guard.recordFailure("w", "c", 0);
    assert.equal(guard.retryAfterSeconds("w", "c", 0), PAYMENT_CODE_POLICY.failureWindowSeconds);
    assert.equal(guard.retryAfterSeconds("w", "c", W - 1500), 2);
  });

  it("keeps counting when its key table is full instead of forgetting failures", () => {
    const guard = new PaymentCodeGuard(3);
    for (const w of ["a", "b", "c"]) guard.recordFailure(w, "x", 0);
    for (let i = 0; i < PAYMENT_CODE_POLICY.maxFailuresPerWallet; i += 1) guard.recordFailure(`new-${i}`, "x2", 1);
    assert.ok(guard.retryAfterSeconds("another-new-wallet", "y", 2) > 0, "unknown wallets share the overflow lockout while the table is full");
    assert.equal(guard.retryAfterSeconds("a", "y", 2), 0, "a known wallet below its own limit is not affected");
  });
});
