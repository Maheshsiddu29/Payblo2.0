import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { createPool, runMigrations } from "../src/db.ts";
import { createPayoutAuthorization, revokePayoutAuthorization } from "../src/v2/settlement/authorizations.ts";
import { createPayoutDispatcher } from "../src/v2/settlement/dispatcher.ts";
import { advancePayout, settleOnce } from "../src/v2/settlement/payouts.ts";
import type { RapydUsdPort } from "../src/v2/settlement/rapyd-usd.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";

/**
 * M6.2.3 operation-level payout authorization: the disposable test ledger of the brief.
 *
 * Three held obligations shaped like the hosted PAY-04 (450 cents), PAY-05 (450) and PAY-06 (200), and one explicitly
 * authorized USD 1.00 sandbox obligation, all finalized and PAYOUT_PENDING in one pool with the execution switch ON and
 * aggregate limits raised to the hosted values (4,500 outstanding, 10,000 cumulative), so the aggregate cap is NOT what
 * holds the three: only the per-operation authorization does. Every provider call is counted per merchant reference.
 *
 * Needs TEST_DATABASE_URL (a disposable scratch database). Manual authorization: no test-only auto-authorizer.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the payout authorization suite cannot run" : false;

let pool: Pool;
let schema: string;

type Ledger = Awaited<ReturnType<typeof buildLedger>>;

/** Wraps a provider so every call is counted, by method and by the merchant reference or payout it concerns. */
function countingProvider(inner: RapydUsdPort) {
  const calls: { method: string; reference: string | null }[] = [];
  const port: RapydUsdPort = {
    readWalletUsd: (w) => { calls.push({ method: "readWalletUsd", reference: null }); return inner.readWalletUsd(w); },
    listRecentPayouts: () => { calls.push({ method: "listRecentPayouts", reference: null }); return inner.listRecentPayouts(); },
    findByReference: (r) => { calls.push({ method: "findByReference", reference: r }); return inner.findByReference(r); },
    getPayout: (id) => { calls.push({ method: "getPayout", reference: id }); return inner.getPayout(id); },
    createPayout: (body, key) => { calls.push({ method: "createPayout", reference: String(body.merchant_reference_id) }); return inner.createPayout(body, key); },
    completeSandboxPayout: (id, amount, key) => { calls.push({ method: "completeSandboxPayout", reference: id }); return inner.completeSandboxPayout(id, amount, key); },
    readBeneficiary: (id) => { calls.push({ method: "readBeneficiary", reference: id }); return inner.readBeneficiary(id); },
    readSender: (id) => { calls.push({ method: "readSender", reference: id }); return inner.readSender(id); },
    indicateInr: (paise) => { calls.push({ method: "indicateInr", reference: String(paise) }); return inner.indicateInr(paise); },
    confirmPayout: (id, key) => { calls.push({ method: "confirmPayout", reference: id }); return inner.confirmPayout(id, key); },
  };
  return { port, calls };
}

/** The ledger: PAY-04/05/06 replicas and the USD 1.00 test obligation, finalized and recorded PAYOUT_PENDING. */
async function buildLedger(options: { execution?: boolean } = {}) {
  const f = await createFiatWorld(pool, { execution: options.execution ?? true, authorization: "manual" });
  f.config.limits.maxOutstandingCents = 4_500n;
  f.config.limits.maxCumulativeCents = 10_000n;
  const counting = countingProvider(f.rapyd);
  f.world.ctx.settlement!.provider = counting.port;
  const held: Record<"PAY04" | "PAY05" | "PAY06", string> = { PAY04: "", PAY05: "", PAY06: "" };
  for (const [label, cents] of [["PAY04", 450], ["PAY05", 450], ["PAY06", 200]] as const) {
    const invoice = await f.invoice(cents);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    held[label] = invoice.request.requestId;
  }
  const test = await f.invoice(100);
  await f.payFinal(await f.world.wallet(10_000_000n), test.request.reference);
  // Record every payout without sending anything (execution off for this pass).
  const execution = f.config.payoutExecution;
  f.config.payoutExecution = false;
  await settleOnce(f.world.ctx);
  f.config.payoutExecution = execution;
  const payout = async (requestId: string) => (await f.payoutRow(requestId))[0] as {
    payout_id: string; state: string; submit_count: number; merchant_reference: string; provider_beneficiary_id: string; amount_cents: string;
    liquidity_reservation_id: string; obligation_id: string; pool_id: string };
  const heldPayouts = await Promise.all(Object.values(held).map(payout));
  const testPayout = await payout(test.request.requestId);
  for (const p of [...heldPayouts, testPayout]) assert.equal(p.state, "PAYOUT_PENDING");
  const authorize = (p: typeof testPayout, overrides: Partial<Parameters<typeof createPayoutAuthorization>[1]> = {}) =>
    createPayoutAuthorization(f.world.ctx, {
      payoutId: p.payout_id, environment: "SANDBOX", provider: "rapyd", providerBeneficiaryId: p.provider_beneficiary_id, currency: "USD",
      maxAmountCents: BigInt(p.amount_cents), liquidityReservationId: p.liquidity_reservation_id, expiresInSeconds: 900,
      authorizedBy: "owner", approvalReference: "M6.2-SANDBOX-APPROVAL B (test)", ...overrides,
    });
  const heldRefs = new Set(heldPayouts.map((p) => p.merchant_reference));
  /** Provider calls of any kind that concern a held payout's reference. */
  const heldCalls = () => counting.calls.filter((c) => c.reference !== null && heldRefs.has(c.reference));
  const creates = () => counting.calls.filter((c) => c.method === "createPayout");
  const assertHeldUntouched = async () => {
    for (const p of heldPayouts) {
      const now = (await f.payoutRow(Object.values(held)[heldPayouts.indexOf(p)]!))[0];
      assert.equal(now.state, "PAYOUT_PENDING", "held payout still pending");
      assert.equal(now.submit_count, 0, "held payout never submitted");
    }
    assert.equal(heldCalls().length, 0, "no provider call of any kind concerned a held payout");
    assert.equal([...f.rapyd.payouts.values()].filter((r) => heldRefs.has(r.merchant_reference_id)).length, 0, "the provider holds no payout for them");
    const reservations = (await pool.query(`SELECT state FROM v2_usd_liquidity_reservations WHERE reservation_id = ANY($1)`,
      [heldPayouts.map((p) => p.liquidity_reservation_id)])).rows.map((r) => r.state);
    assert.deepEqual(reservations, ["ACTIVE", "ACTIVE", "ACTIVE"], "held reservations stay");
  };
  return { f, held, heldPayouts, test, testPayout, authorize, counting, heldCalls, creates, assertHeldUntouched };
}

describe("v2 operation-level payout authorization (M6.2.3)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_auth_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 30, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("with execution on and hosted aggregate limits, only the authorized USD 1.00 payout reaches the provider, in any processing order", async () => {
    for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) {
      const l: Ledger = await buildLedger();
      await l.authorize(l.testPayout);
      const all = [...l.heldPayouts, l.testPayout];
      for (const index of order) await advancePayout(l.f.world.ctx, all[index]!.payout_id);
      await settleOnce(l.f.world.ctx);
      await settleOnce(l.f.world.ctx);
      assert.deepEqual(l.creates().map((c) => c.reference), [l.testPayout.merchant_reference], `order ${order.join(",")}`);
      assert.equal((await l.f.payoutRow(l.test.request.requestId))[0].state, "PAYOUT_ACCEPTED");
      await l.assertHeldUntouched();
    }
  });

  it("concurrent workers, two dispatchers, a second instance and duplicate wake-ups send the authorized payout exactly once and nothing else", async () => {
    const l = await buildLedger();
    l.f.rapyd.createDelayMs = 30;
    l.f.rapyd.preflightDelayMs = 20;
    await l.authorize(l.testPayout);
    const twin = await createFiatWorld(pool, { execution: true, authorization: "manual", restartOf: l.f });
    twin.config.limits.maxOutstandingCents = 4_500n;
    twin.config.limits.maxCumulativeCents = 10_000n;
    twin.world.ctx.settlement!.provider = l.counting.port;
    const dispatchers = [createPayoutDispatcher(l.f.world.ctx), createPayoutDispatcher(twin.world.ctx)];
    const requests = [...Object.values(l.held), l.test.request.requestId];
    const work: Promise<unknown>[] = [];
    for (let i = 0; i < 4; i += 1) {
      for (const d of dispatchers) for (const r of requests) work.push(d.wake(r));
      work.push(settleOnce(l.f.world.ctx), settleOnce(twin.world.ctx));
      for (const p of [...l.heldPayouts, l.testPayout]) work.push(advancePayout(i % 2 === 0 ? l.f.world.ctx : twin.world.ctx, p.payout_id).catch(() => "ERROR"));
    }
    await Promise.all(work);
    await Promise.all(dispatchers.map((d) => d.idle()));
    assert.equal(l.creates().length, 1, "one create in total");
    assert.equal(l.creates()[0]!.reference, l.testPayout.merchant_reference);
    assert.equal((await pool.query(`SELECT state FROM v2_payout_authorizations WHERE payout_id = $1`, [l.testPayout.payout_id])).rows[0].state, "CONSUMED");
    await l.assertHeldUntouched();
  });

  it("survives a restart before dispatch and after a lost response: never a second create, reads continue, the reservation stays", async () => {
    const l = await buildLedger();
    await l.authorize(l.testPayout);
    const restarted = await createFiatWorld(pool, { execution: true, authorization: "manual", restartOf: l.f });
    restarted.config.limits.maxOutstandingCents = 4_500n;
    restarted.config.limits.maxCumulativeCents = 10_000n;
    restarted.world.ctx.settlement!.provider = l.counting.port;
    l.f.rapyd.createMode = "lost";
    assert.equal(await advancePayout(restarted.world.ctx, l.testPayout.payout_id), "SUBMITTED");
    l.f.rapyd.createMode = "ok";
    const again = await createFiatWorld(pool, { execution: true, authorization: "manual", restartOf: restarted });
    again.config.limits.maxOutstandingCents = 4_500n;
    again.world.ctx.settlement!.provider = l.counting.port;
    l.f.rapyd.lookupDelay = 2;
    const readsBefore = l.counting.calls.filter((c) => c.method === "findByReference").length;
    for (let i = 0; i < 3; i += 1) await settleOnce(again.world.ctx);
    assert.ok(l.counting.calls.filter((c) => c.method === "findByReference").length > readsBefore, "read-only reconciliation kept running");
    assert.equal(l.creates().length, 1, "the lost create was never repeated");
    assert.equal((await l.f.payoutRow(l.test.request.requestId))[0].state, "PAYOUT_ACCEPTED", "bound by reference lookup");
    await l.assertHeldUntouched();
  });

  it("keeps an unresolved lost create SUBMITTED, then RECONCILIATION_REQUIRED, with its reservation ACTIVE and its authorization consumed (no reuse)", async () => {
    const l = await buildLedger();
    await l.authorize(l.testPayout);
    l.f.rapyd.createMode = "no-record-timeout";
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "SUBMITTED");
    l.f.rapyd.createMode = "ok";
    l.f.world.tick(16 * 60_000);
    await settleOnce(l.f.world.ctx);
    const row = (await l.f.payoutRow(l.test.request.requestId))[0];
    assert.equal(row.state, "RECONCILIATION_REQUIRED");
    assert.equal((await pool.query(`SELECT state FROM v2_usd_liquidity_reservations WHERE reservation_id = $1`, [row.liquidity_reservation_id])).rows[0].state, "ACTIVE");
    await assert.rejects(l.authorize(l.testPayout), /INVALID_STATE|live authorization|does not match/, "a payout already sent cannot be authorized again");
    assert.equal(l.creates().length, 1);
    await l.assertHeldUntouched();
  });

  it("an expired authorization releases nothing; the fence refuses it even when the pre-check is skipped", async () => {
    const l = await buildLedger();
    const auth = await l.authorize(l.testPayout, { expiresInSeconds: 60 });
    l.f.world.tick(61_000);
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "HELD");
    assert.equal(l.creates().length, 0);
    assert.equal(l.counting.calls.filter((c) => c.reference === l.testPayout.merchant_reference).length, 0, "not even a lookup was spent");
    // The database alone: consume the expired authorization by hand and try the fence.
    await assert.rejects(pool.query(`UPDATE v2_payout_authorizations SET state = 'CONSUMED', consumed_at = $2 WHERE authorization_id = $1`,
      [auth.authorization_id, new Date(auth.expires_at.getTime() + 1_000)]), (e: { code?: string }) => e.code === "23514");
    await l.assertHeldUntouched();
  });

  it("refuses to create an authorization whose beneficiary, amount, reservation or currency differ from the payout; inserted by hand, none releases it", async () => {
    const l = await buildLedger();
    const other = `beneficiary_${randomBytes(16).toString("hex")}`;
    await assert.rejects(l.authorize(l.testPayout, { providerBeneficiaryId: other }), /AUTHORIZATION_WRONG_BENEFICIARY/);
    await assert.rejects(l.authorize(l.testPayout, { maxAmountCents: 99n }), /AUTHORIZATION_AMOUNT_EXCEEDED/);
    await assert.rejects(l.authorize(l.testPayout, { liquidityReservationId: l.heldPayouts[0]!.liquidity_reservation_id }), /AUTHORIZATION_WRONG_RESERVATION/);
    const insert = (fields: { beneficiary?: string; max?: string; currency?: string; reservation?: string }) => pool.query(
      `INSERT INTO v2_payout_authorizations (authorization_id, payout_id, obligation_id, environment, provider, provider_beneficiary_id, currency, max_amount_cents,
         liquidity_reservation_id, pool_id, permitted_state, authorized_by, approval_reference, state, created_at, expires_at)
       VALUES ($1, $2, $3, 'SANDBOX', 'rapyd', $4, $5, $6, $7, $8, 'PAYOUT_PENDING', 'owner', 'tampered', 'ACTIVE', $9, $10)`,
      [randomUUID(), l.testPayout.payout_id, l.testPayout.obligation_id, fields.beneficiary ?? l.testPayout.provider_beneficiary_id, fields.currency ?? "USD",
        fields.max ?? l.testPayout.amount_cents, fields.reservation ?? l.testPayout.liquidity_reservation_id, l.testPayout.pool_id,
        l.f.world.clock, new Date(l.f.world.clock.getTime() + 600_000)]);
    await assert.rejects(insert({ currency: "EUR" }), (e: { code?: string }) => e.code === "23514", "a non-USD authorization cannot exist");
    for (const tampered of [{ beneficiary: other }, { max: "99" }, { reservation: l.heldPayouts[1]!.liquidity_reservation_id }]) {
      await pool.query(`UPDATE v2_payout_authorizations SET state = 'REVOKED', revoked_at = now(), revoke_reason = 'test' WHERE payout_id = $1 AND state = 'ACTIVE'`,
        [l.testPayout.payout_id]);
      await insert(tampered);
      assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "HELD", JSON.stringify(tampered));
    }
    assert.equal(l.creates().length, 0);
    await l.assertHeldUntouched();
  });

  it("an authorization cannot be reused: not for another payout, not twice, and its binding cannot be edited", async () => {
    const l = await buildLedger();
    const auth = await l.authorize(l.testPayout);
    await assert.rejects(pool.query(`UPDATE v2_payout_authorizations SET payout_id = $2 WHERE authorization_id = $1`,
      [auth.authorization_id, l.heldPayouts[2]!.payout_id]), (e: { code?: string }) => e.code === "23514", "binding is immutable");
    await assert.rejects(pool.query(`UPDATE v2_payout_authorizations SET max_amount_cents = 450 WHERE authorization_id = $1`, [auth.authorization_id]),
      (e: { code?: string }) => e.code === "23514");
    await assert.rejects(l.authorize(l.testPayout), /live authorization/, "one live authorization per payout");
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "ACCEPTED");
    await assert.rejects(pool.query(`UPDATE v2_payout_authorizations SET state = 'ACTIVE', consumed_at = NULL WHERE authorization_id = $1`, [auth.authorization_id]),
      (e: { code?: string }) => e.code === "23514", "a consumed authorization is final");
    // The consumed authorization names the test payout only: the held payouts stay unsendable.
    for (const p of l.heldPayouts) assert.equal(await advancePayout(l.f.world.ctx, p.payout_id), "HELD");
    assert.equal(l.creates().length, 1);
    await l.assertHeldUntouched();
  });

  it("the database refuses PAYOUT_PENDING -> SUBMITTED without a consumed, matching authorization (any path, including a manual SQL retry)", async () => {
    const l = await buildLedger();
    for (const p of [...l.heldPayouts, l.testPayout]) {
      await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET state = 'SUBMITTED', submit_count = 1, first_submitted_at = now(), last_submitted_at = now(), updated_at = now()
        WHERE payout_id = $1`, [p.payout_id]), (e: { code?: string; message?: string }) => e.code === "23514" && /operation-level authorization/.test(e.message ?? ""));
    }
    // A revoked authorization does not count either.
    const auth = await l.authorize(l.testPayout);
    assert.equal(await revokePayoutAuthorization(l.f.world.ctx, auth.authorization_id, "OWNER_WITHDREW"), true);
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "HELD");
    assert.equal(l.creates().length, 0);
    await l.assertHeldUntouched();
  });

  it("with the execution switch off, an authorized payout is held and no provider call is made for any payout", async () => {
    const l = await buildLedger({ execution: false });
    await l.authorize(l.testPayout);
    const payoutCalls = () => l.counting.calls.filter((c) => c.method !== "readWalletUsd" && c.method !== "listRecentPayouts").length;
    const before = payoutCalls();
    for (const p of [...l.heldPayouts, l.testPayout]) assert.equal(await advancePayout(l.f.world.ctx, p.payout_id), "HELD");
    const d = createPayoutDispatcher(l.f.world.ctx);
    for (const r of [...Object.values(l.held), l.test.request.requestId]) await d.wake(r);
    assert.equal(payoutCalls() - before, 0);
    assert.equal(l.creates().length, 0);
    assert.equal((await pool.query(`SELECT state FROM v2_payout_authorizations WHERE payout_id = $1`, [l.testPayout.payout_id])).rows[0].state, "ACTIVE", "not consumed");
    await l.assertHeldUntouched();
  });

  it("does not block read-only reconciliation of a submitted payout after its authorization's expiry", async () => {
    const l = await buildLedger();
    l.f.config.sandboxCompletion = false;
    await l.authorize(l.testPayout, { expiresInSeconds: 120 });
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "ACCEPTED");
    l.f.world.tick(10 * 60_000);
    const reads = l.counting.calls.filter((c) => c.method === "getPayout").length;
    l.f.rapyd.setStatus(l.f.rapyd.onlyPayout().id, "Completed", true);
    assert.equal(await advancePayout(l.f.world.ctx, l.testPayout.payout_id), "COMPLETED");
    assert.ok(l.counting.calls.filter((c) => c.method === "getPayout").length > reads);
    assert.equal(l.creates().length, 1);
    await l.assertHeldUntouched();
  });

  it("red check: with every payout authorized, the same ledger and limits send all four, so the authorization (not the aggregate cap) is what holds the three", async () => {
    const l = await buildLedger();
    for (const p of [...l.heldPayouts, l.testPayout]) await l.authorize(p);
    await settleOnce(l.f.world.ctx);
    assert.equal(l.creates().length, 4, "aggregate limits alone would have let PAY-04, PAY-05 and PAY-06 through");
  });
});
