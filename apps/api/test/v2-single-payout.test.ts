import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { createPool, runMigrations } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { createPayoutAuthorization, revokePayoutAuthorization } from "../src/v2/settlement/authorizations.ts";
import { spawnSync } from "node:child_process";
import { settleOnce } from "../src/v2/settlement/payouts.ts";
import { auditRecord, executeSinglePayout, type SinglePayoutExpectation, verifySinglePayout } from "../src/v2/settlement/single-payout.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";

/**
 * M6.7-B §E offline qualification of the single-payout command: PostgreSQL scratch schema, in-memory Solana ledger and
 * in-memory Rapyd Sandbox. No network, no hosted data, no Rapyd call. Global execution stays OFF in every world: the
 * command must send exactly the authorized, verified payout and nothing else, once.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

/** Three held payouts shaped like PAY-04/05/06 plus a PAY-07-shaped 200¢ target, all finalized and PAYOUT_PENDING; execution off. */
async function ledger() {
  const f = await createFiatWorld(pool, { execution: false, authorization: "manual" });
  f.config.limits.maxOutstandingCents = 4_500n;
  f.config.limits.maxCumulativeCents = 10_000n;
  const ids: Record<string, string> = {};
  for (const [label, cents] of [["PAY04", 450], ["PAY05", 450], ["PAY06", 200], ["PAY07", 200]] as const) {
    const invoice = await f.invoice(cents);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    ids[label] = invoice.request.requestId;
  }
  await settleOnce(f.world.ctx);
  const payout = async (label: string) => (await f.payoutRow(ids[label]!))[0] as {
    payout_id: string; state: string; submit_count: number; merchant_reference: string; provider_beneficiary_id: string; amount_cents: string;
    liquidity_reservation_id: string; obligation_id: string };
  const target = await payout("PAY07");
  assert.equal(target.state, "PAYOUT_PENDING");
  const approval = "M6.7-B PAY-07 SANDBOX SETTLEMENT (offline fixture)";
  const authorize = async (overrides: Partial<Parameters<typeof createPayoutAuthorization>[1]> = {}) => createPayoutAuthorization(f.world.ctx, {
    payoutId: target.payout_id, environment: "SANDBOX", provider: "rapyd", providerBeneficiaryId: target.provider_beneficiary_id, currency: "USD",
    maxAmountCents: BigInt(target.amount_cents), liquidityReservationId: target.liquidity_reservation_id, expiresInSeconds: 900,
    authorizedBy: "owner", approvalReference: approval, ...overrides,
  });
  const expectation = (authorizationId: string): SinglePayoutExpectation => ({
    payoutId: target.payout_id, requestId: ids.PAY07!, merchantId: f.merchantId, providerBeneficiaryId: target.provider_beneficiary_id,
    amountCents: BigInt(target.amount_cents), currency: "USD", reservationId: target.liquidity_reservation_id, authorizationId, approvalReference: approval,
  });
  const others = async () => Promise.all(["PAY04", "PAY05", "PAY06"].map(payout));
  return { f, ids, target, authorize, expectation, others, payout, ctx: f.world.ctx };
}

describe("M6.7-B single-payout command (offline)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_single_${randomBytes(6).toString("hex")}`;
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

  it("sends exactly the verified, authorized payout once while global execution stays off; a rerun only reads", async () => {
    const l = await ledger();
    const auth = await l.authorize();
    const verified = await verifySinglePayout(l.ctx, l.expectation(auth.authorization_id));
    assert.equal(verified.mode, "EXECUTE", JSON.stringify(verified.checks.filter((c) => !c.ok)));
    assert.equal(l.f.rapyd.creates, 0, "verification makes no provider call");
    const result = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { sleep: async () => undefined });
    assert.equal(result.mode, "EXECUTE");
    assert.equal(result.finalState, "PAYOUT_ACCEPTED");
    assert.match(result.providerPayoutId ?? "", /^payout_[0-9a-f]{32}$/);
    assert.equal(l.f.rapyd.creates, 1);
    assert.equal(l.f.config.payoutExecution, false, "the shared configuration still has execution off");
    assert.equal((await pool.query(`SELECT state FROM v2_payout_authorizations WHERE authorization_id = $1`, [auth.authorization_id])).rows[0].state, "CONSUMED");
    for (const other of await l.others()) assert.deepEqual([other.state, other.submit_count], ["PAYOUT_PENDING", 0], "held payouts untouched");
    assert.equal([...l.f.rapyd.payouts.values()].length, 1, "the provider holds exactly one payout");
    // The service's own worker, still with execution off, sends nothing.
    await settleOnce(l.ctx);
    assert.equal(l.f.rapyd.creates, 1);
    // Rerun: same authorization, already consumed -> reconcile mode, reads only.
    const rerun = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { sleep: async () => undefined });
    assert.equal(rerun.mode, "RECONCILE");
    assert.equal(l.f.rapyd.creates, 1, "never sent twice");
    // With --complete: sandbox completion requested once, then read.
    const completed = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { complete: true, sleep: async () => undefined });
    assert.equal(completed.finalState, "SANDBOX_COMPLETED");
    assert.equal(l.f.rapyd.completes, 1);
    await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { complete: true, sleep: async () => undefined });
    assert.equal(l.f.rapyd.completes, 1, "completion requested once");
    assert.equal(l.f.rapyd.creates, 1);
  });

  it("refuses every mismatched, incomplete or unauthorized request with no provider call and no change", async () => {
    const l = await ledger();
    const auth = await l.authorize();
    const good = l.expectation(auth.authorization_id);
    const other = await l.payout("PAY04");
    const cases: [string, Partial<SinglePayoutExpectation> | ((ctx: V2Context) => V2Context), string][] = [
      ["amount", { amountCents: 201n }, "AMOUNT_AND_CURRENCY"],
      ["lower amount", { amountCents: 199n }, "AMOUNT_AND_CURRENCY"],
      ["merchant", { merchantId: randomUUID() }, "MERCHANT"],
      ["beneficiary", { providerBeneficiaryId: `beneficiary_${randomBytes(16).toString("hex")}` }, "DESTINATION"],
      ["reservation", { reservationId: randomUUID() }, "RESERVATION"],
      ["request", { requestId: l.ids.PAY06! }, "OBLIGATION_OF_REQUEST"],
      ["authorization id", { authorizationId: randomUUID() }, "AUTHORIZATION"],
      ["approval", { approvalReference: "some other approval" }, "AUTHORIZATION"],
      ["held payout without authorization", { payoutId: other.payout_id, requestId: l.ids.PAY04!, amountCents: 450n, reservationId: other.liquidity_reservation_id }, "AUTHORIZATION"],
      ["unknown payout", { payoutId: randomUUID() }, "PAYOUT_EXISTS"],
      ["incomplete", { approvalReference: "" }, "INPUT_COMPLETE"],
      ["malformed", { payoutId: "PAY-07" }, "INPUT_COMPLETE"],
      ["currency", { currency: "EUR" as "USD" }, "INPUT_COMPLETE"],
      ["not sandbox", (ctx) => ({ ...ctx, cluster: "solana-mainnet" }) as V2Context, "SANDBOX_ENVIRONMENT"],
      ["settlement off", (ctx) => ({ ...ctx, settlement: null }) as unknown as V2Context, "SANDBOX_ENVIRONMENT"],
      ["other pool", (ctx) => ({ ...ctx, settlement: { ...ctx.settlement!, config: { ...ctx.settlement!.config, poolId: "rapyd-sandbox:ewallet_other" } } }), "SANDBOX_RECORD"],
    ];
    for (const [label, change, failed] of cases) {
      const ctx = typeof change === "function" ? change(l.ctx) : l.ctx;
      const expected = typeof change === "function" ? good : { ...good, ...change };
      const result = await executeSinglePayout(ctx, expected, { sleep: async () => undefined });
      assert.equal(result.mode, "REFUSED", label);
      assert.ok(result.checks.some((c) => c.name === failed && !c.ok), `${label}: expected ${failed} to fail, got ${JSON.stringify(result.checks.filter((c) => !c.ok))}`);
      assert.equal(l.f.rapyd.creates + l.f.rapyd.reads, 0, `${label}: no provider call`);
    }
    assert.deepEqual([(await l.payout("PAY07")).state, (await l.payout("PAY07")).submit_count], ["PAYOUT_PENDING", 0]);
    assert.equal((await pool.query(`SELECT state FROM v2_payout_authorizations WHERE authorization_id = $1`, [auth.authorization_id])).rows[0].state, "ACTIVE");
  });

  it("refuses an expired or revoked authorization and an authorization bound to other terms", async () => {
    const l = await ledger();
    const auth = await l.authorize({ expiresInSeconds: 60 });
    l.f.world.tick(61_000);
    const expired = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { sleep: async () => undefined });
    assert.equal(expired.mode, "REFUSED");
    assert.match(expired.checks.find((c) => c.name === "AUTHORIZATION")!.detail, /AUTHORIZATION_EXPIRED/);
    // An authorization for less than the payout is refused at creation.
    await assert.rejects(() => l.authorize({ maxAmountCents: 199n }), /does not match|AMOUNT|live authorization/);
    // Revoked: the expired one is revoked (an expired authorization stays live until revoked), then a fresh one, revoked before the run.
    await revokePayoutAuthorization(l.ctx, auth.authorization_id, "EXPIRED_UNUSED");
    const fresh = await l.authorize();
    await revokePayoutAuthorization(l.ctx, fresh.authorization_id, "OPERATOR_REVOKED");
    const revoked = await executeSinglePayout(l.ctx, l.expectation(fresh.authorization_id), { sleep: async () => undefined });
    assert.equal(revoked.mode, "REFUSED");
    assert.match(revoked.checks.find((c) => c.name === "AUTHORIZATION")!.detail, /no live authorization/);
    assert.equal(l.f.rapyd.creates, 0);
  });

  it("the command line refuses without an exact database target, on mainnet, or without the typed payout confirmation", () => {
    const script = new URL("../scripts/v2-single-payout.ts", import.meta.url).pathname;
    const terms = ["--payout", randomUUID(), "--request", randomUUID(), "--merchant", randomUUID(), "--beneficiary", `beneficiary_${"a".repeat(32)}`,
      "--amount-cents", "200", "--currency", "USD", "--reservation", randomUUID(), "--authorization", randomUUID(), "--approval", "x"];
    const run = (env: Record<string, string>, args: string[]) => spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script, ...args],
      { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 30_000 });
    const db = "postgres://u@127.0.0.1:59999/scratch";
    for (const [env, args, reason] of [
      [{ DATABASE_URL: db }, ["verify", ...terms], /V2_SINGLE_PAYOUT_TARGET/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "db.hosted.example:5432/payblo_v2" }, ["verify", ...terms], /V2_SINGLE_PAYOUT_TARGET/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "127.0.0.1:59999/scratch", V2_CLUSTER: "solana-mainnet" }, ["verify", ...terms], /solana-devnet/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "127.0.0.1:59999/scratch", V2_CLUSTER: "solana-devnet" }, ["execute", ...terms, "--operator", "owner"], /--confirm-payout/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "127.0.0.1:59999/scratch", V2_CLUSTER: "solana-devnet" }, ["execute", ...terms, "--operator", "owner", "--confirm-payout", randomUUID()], /--confirm-payout/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "127.0.0.1:59999/scratch", V2_CLUSTER: "solana-devnet" }, ["verify", ...terms], /V2_USD_SETTLEMENT/],
      [{ DATABASE_URL: db, V2_SINGLE_PAYOUT_TARGET: "127.0.0.1:59999/scratch", V2_CLUSTER: "solana-devnet", V2_USD_SETTLEMENT: "sandbox", V2_RAPYD_ENVIRONMENT: "production" }, ["verify", ...terms], /must be sandbox/],
      [{ DATABASE_URL: db }, ["pay-all"], /verify or execute/],
    ] as const) {
      const out = run(env as Record<string, string>, [...args]);
      assert.equal(out.status, 1, `${out.stdout}${out.stderr}`);
      assert.match(out.stderr, reason);
    }
  });

  it("an unanswered create stays SUBMITTED and is resolved by reads only; a duplicate provider record goes to review", async () => {
    const l = await ledger();
    const auth = await l.authorize();
    l.f.rapyd.createMode = "lost";
    l.f.rapyd.lookupDelay = 2;
    const first = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { reads: 1, sleep: async () => undefined });
    assert.equal(first.mode, "EXECUTE");
    assert.equal(first.finalState, "SUBMITTED", "outcome unknown: kept SUBMITTED, reservation kept");
    assert.equal(l.f.rapyd.creates, 1);
    assert.equal((await pool.query(`SELECT state FROM v2_usd_liquidity_reservations WHERE reservation_id = $1`, [l.target.liquidity_reservation_id])).rows[0].state, "ACTIVE");
    l.f.rapyd.createMode = "ok";
    const rerun = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { reads: 3, sleep: async () => undefined });
    assert.equal(rerun.mode, "RECONCILE");
    assert.equal(rerun.finalState, "PAYOUT_ACCEPTED", "found by reference lookup");
    assert.equal(l.f.rapyd.creates, 1, "never resent");

    // A provider record already under the reference before any send: review, no create.
    const m = await ledger();
    const mauth = await m.authorize();
    await m.f.rapyd.createPayout({ ...((await pool.query(`SELECT request_body FROM v2_usd_payouts WHERE payout_id = $1`, [m.target.payout_id])).rows[0].request_body) },
      `foreign-${randomUUID()}`);
    const creates = m.f.rapyd.creates;
    const review = await executeSinglePayout(m.ctx, m.expectation(mauth.authorization_id), { sleep: async () => undefined });
    assert.equal(review.finalState, "RECONCILIATION_REQUIRED");
    assert.equal(m.f.rapyd.creates, creates, "nothing created by the command");
  });

  it("two operators running the command at once send once; the loser changes nothing", async () => {
    const l = await ledger();
    const auth = await l.authorize();
    l.f.rapyd.createDelayMs = 30;
    l.f.rapyd.preflightDelayMs = 20;
    const runs = await Promise.all([0, 1, 2].map(() => executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { sleep: async () => undefined })));
    assert.equal(l.f.rapyd.creates, 1);
    assert.equal([...l.f.rapyd.payouts.values()].length, 1);
    assert.ok(runs.every((r) => r.mode !== "REFUSED"), JSON.stringify(runs.map((r) => r.mode)));
    assert.equal((await l.payout("PAY07")).submit_count, 1);
  });

  it("the audit record carries every term and check, chains to the previous record, and holds no secret", async () => {
    const l = await ledger();
    const auth = await l.authorize();
    const result = await executeSinglePayout(l.ctx, l.expectation(auth.authorization_id), { sleep: async () => undefined });
    const one = auditRecord({ at: "2026-12-15T00:00:00.000Z", operator: "owner", command: "execute", host: "lab", expected: l.expectation(auth.authorization_id), result }, null);
    const two = auditRecord({ at: "2026-12-15T00:01:00.000Z", operator: "owner", command: "execute", host: "lab", expected: l.expectation(auth.authorization_id), result }, one.sha256);
    assert.equal(two.record.previousSha256, one.sha256);
    const text = JSON.stringify(one.record);
    for (const secret of [l.f.rapyd.accessKey, l.f.rapyd.secretKey]) assert.ok(!text.includes(secret), "no provider key in the audit record");
    assert.match(text, /"amountCents":"200"/);
    assert.match(text, /COLLECTION_FINALIZED/);
  });
});
