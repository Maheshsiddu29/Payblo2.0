import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { measurePayment, percentile, summarise } from "../src/v2/latency-report.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { PROCESS_ID, type StoredMark, durationBetween, flushMarks, readMarks, recordMarks } from "../src/v2/timings.ts";
import { type Wallet, World } from "./v2/world.ts";

/**
 * Latency instrumentation: marks written by the payment path and the
 * reconciler, their quality labels, execution outcomes, client timings and
 * the report. In-memory ledger and a controllable monotonic clock.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the latency suite cannot run" : false;

let pool: Pool;
let schema: string;

describe("v2 latency instrumentation", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_lat_${randomBytes(6).toString("hex")}`;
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
  let mono: bigint;
  beforeEach(async () => {
    world = await new World(pool).init();
    mono = 0n;
    // Every reading advances the monotonic clock by exactly 1 ms.
    world.ctx.monotonicNs = () => (mono += 1_000_000n);
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
  });

  /** Runs a payment to the point of submission. */
  async function pay(merchant: Wallet, customer: Wallet) {
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    return { invoice, intentId, attemptId: view.preparedTransactionId, signed, signature: submitted.json.signature as string };
  }

  it("marks every stage of a payment that is confirmed before it is final, with monotonic durations", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const { intentId } = await pay(merchant, customer);
    assert.equal((await reconcileOnce(world.ctx)).size > 0, true);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();

    const marks = await readMarks(pool, intentId);
    const order = ["QUOTE_REQUESTED", "QUOTE_RETURNED", "PREPARE_REQUESTED", "PREPARE_RETURNED", "SUBMIT_RECEIVED", "SIGNED_RECORDED",
      "BROADCAST_STARTED", "RPC_ACCEPTED", "CONFIRMED_OBSERVED", "RECEIPT_VERIFIED", "MERCHANT_NOTIFIED", "FINALIZED_OBSERVED"] as const;
    for (const stage of order) {
      const mark = marks.get(stage);
      assert.ok(mark !== undefined, `${stage} recorded`);
      assert.equal(mark.source, "SERVER");
      assert.equal(mark.process_id, PROCESS_ID);
    }
    // Receipt verification and the merchant-visible status commit together, so they share one reading; every other step is strictly later.
    const together = new Set(["RECEIPT_VERIFIED>MERCHANT_NOTIFIED"]);
    for (let i = 1; i < order.length; i += 1) {
      const a = BigInt(marks.get(order[i - 1]!)!.monotonic_ns!), b = BigInt(marks.get(order[i]!)!.monotonic_ns!);
      assert.ok(together.has(`${order[i - 1]}>${order[i]}`) ? b === a : b > a, `${order[i - 1]} before ${order[i]}`);
    }
    assert.equal(marks.get("CONFIRMED_OBSERVED")!.quality, "OBSERVED", "confirmation was seen on its own");
    assert.equal(marks.get("CONFIRMED_OBSERVED")!.detail.firstSeenCommitment, "confirmed");
    assert.equal(marks.get("RECEIPT_VERIFIED")!.detail.commitment, "confirmed", "the first verified receipt wins");
    assert.equal(marks.get("MERCHANT_NOTIFIED")!.detail.payment, "CONFIRMED", "the merchant was first told at confirmation");
    assert.equal(marks.get("FINALIZED_OBSERVED")!.detail.pollIntervalMs, 2000);
    const landed = marks.get("LANDED_ESTIMATED")!;
    assert.deepEqual([landed.source, landed.quality, landed.process_id, landed.monotonic_ns], ["CHAIN", "ESTIMATED", null, null]);
    assert.equal(landed.at.getTime(), world.ledger.blockTimeSec * 1000);

    const outcome = (await pool.query(`SELECT * FROM v2_execution_outcomes WHERE intent_id = $1`, [intentId])).rows[0];
    const ms = (a: string, b: string) => Number(BigInt(marks.get(b as never)!.monotonic_ns!) - BigInt(marks.get(a as never)!.monotonic_ns!)) / 1e6;
    assert.equal(outcome.route, "DIRECT");
    assert.equal(outcome.actual_debit_atomic, outcome.quoted_debit_atomic);
    assert.equal(outcome.signed_to_submitted_ms, ms("SIGNED_RECORDED", "RPC_ACCEPTED"));
    assert.equal(outcome.signed_to_confirmed_ms, ms("SIGNED_RECORDED", "CONFIRMED_OBSERVED"));
    assert.equal(outcome.signed_to_finalized_ms, ms("SIGNED_RECORDED", "FINALIZED_OBSERVED"));
  });

  it("labels confirmation an upper bound when finality is the first thing seen, and stores no confirmation duration", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const { intentId } = await pay(merchant, customer);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();
    const marks = await readMarks(pool, intentId);
    const confirmed = marks.get("CONFIRMED_OBSERVED")!;
    assert.equal(confirmed.quality, "UPPER_BOUND");
    assert.equal(confirmed.detail.firstSeenCommitment, "finalized");
    assert.equal(confirmed.monotonic_ns, marks.get("FINALIZED_OBSERVED")!.monotonic_ns, "both come from the same observation");
    assert.equal(marks.get("MERCHANT_NOTIFIED")!.detail.payment, "FINALIZED");
    const outcome = (await pool.query(`SELECT * FROM v2_execution_outcomes WHERE intent_id = $1`, [intentId])).rows[0];
    assert.equal(outcome.signed_to_confirmed_ms, null, "an upper bound is never stored as a measured duration");
    assert.ok(outcome.signed_to_finalized_ms > 0);
    const report = measurePayment({ marks, client: new Map(), legacy: null });
    assert.equal(report.FIRST_OBSERVED_CONFIRMATION.ms !== null && report.FIRST_OBSERVED_CONFIRMATION.basis, "UPPER_BOUND");
    assert.equal(report.FIRST_OBSERVED_FINALITY.ms !== null && report.FIRST_OBSERVED_FINALITY.basis, "MONOTONIC");
  });

  it("measures with the monotonic clock even when the wall clock steps backwards", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    let wall = world.clock.getTime();
    world.ctx.now = () => new Date((wall -= 5_000)); // every wall reading is 5 s earlier than the last
    const { intentId } = await pay(merchant, customer);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();
    const report = measurePayment({ marks: await readMarks(pool, intentId), client: new Map(), legacy: null });
    for (const name of ["SUBMIT_RECEIVED_TO_RPC_ACCEPTED", "RPC_BROADCAST", "FIRST_OBSERVED_FINALITY", "MERCHANT_NOTIFICATION"] as const) {
      const m = report[name];
      assert.ok(m.ms !== null && m.ms > 0 && m.basis === "MONOTONIC", `${name}: ${JSON.stringify(m)}`);
    }
  });

  it("keeps first marks, refuses changes to them, and never lets a telemetry failure affect a payment", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const first = await pay(merchant, customer);
    await flushMarks();
    const before = (await readMarks(pool, first.intentId)).get("SUBMIT_RECEIVED")!;
    assert.equal((await world.submit(customer, first.intentId, first.attemptId, first.signed)).status, 202, "a retry returns the recorded signature");
    await flushMarks();
    assert.equal((await readMarks(pool, first.intentId)).get("SUBMIT_RECEIVED")!.monotonic_ns, before.monotonic_ns, "the first mark wins");
    await assert.rejects(pool.query(`UPDATE v2_latency_marks SET at = now() WHERE intent_id = $1`, [first.intentId]), /append-only/u);
    await assert.rejects(pool.query(`DELETE FROM v2_latency_marks WHERE intent_id = $1`, [first.intentId]));

    // Break telemetry completely: payments must still go through to finality.
    await pool.query(`ALTER TABLE v2_latency_marks RENAME TO v2_latency_marks_offline`);
    try {
      const second = await pay(merchant, customer);
      world.ledger.finalizeAll();
      await reconcileOnce(world.ctx);
      await flushMarks();
      assert.equal((await world.intent(customer, second.intentId)).state, "FINALIZED");
      assert.equal((await world.status(second.invoice.reference)).state, "PAID");
    } finally {
      await pool.query(`ALTER TABLE v2_latency_marks_offline RENAME TO v2_latency_marks`);
    }
  });

  it("keeps wallet addresses, signatures, references and tokens out of telemetry", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const { intentId, invoice, signature } = await pay(merchant, customer);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();
    const stored = JSON.stringify((await pool.query(`SELECT rpc_label, detail FROM v2_latency_marks WHERE intent_id = $1`, [intentId])).rows);
    for (const secret of [merchant.address, customer.address, signature, invoice.reference, customer.token, merchant.token]) {
      assert.ok(!stored.includes(secret), "no sensitive value in marks");
    }
    await recordMarks(pool, [{ intentId, cluster: "solana-devnet", stage: "QUOTE_REQUESTED", reading: { at: new Date(), monotonicNs: 1n }, quality: "OBSERVED",
      detail: { walletAddress: customer.address } as never }]);
    assert.ok(!JSON.stringify((await pool.query(`SELECT detail FROM v2_latency_marks`)).rows).includes(customer.address), "unknown detail keys are refused");
  });

  it("enforces mark quality rules in the database", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const { intentId } = await pay(merchant, customer);
    await assert.rejects(pool.query(`INSERT INTO v2_latency_marks (intent_id, cluster, stage, at, quality, source, process_id, monotonic_ns)
      VALUES ($1, 'solana-devnet', 'LANDED_ESTIMATED', now(), 'ESTIMATED', 'CHAIN', gen_random_uuid(), 1)`, [intentId]), /source_rules/u);
    await assert.rejects(pool.query(`INSERT INTO v2_latency_marks (intent_id, cluster, stage, at, quality, source, process_id, monotonic_ns)
      VALUES ($1, 'solana-devnet', 'CONFIRMED_OBSERVED', now(), 'ESTIMATED', 'SERVER', gen_random_uuid(), 1)`, [intentId]), /source_rules/u);
    await assert.rejects(pool.query(`INSERT INTO v2_latency_marks (intent_id, cluster, stage, at, quality, source, process_id)
      VALUES ($1, 'solana-devnet', 'CONFIRMED_OBSERVED', now(), 'OBSERVED', 'SERVER', gen_random_uuid())`, [intentId]), /monotonic_pair|source_rules/u);
  });

  it("accepts client timings from the payer and the merchant's own metric from the merchant, first report wins", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const stranger = await world.wallet(0n);
    const { intentId } = await pay(merchant, customer);
    const post = (who: Wallet, durations: Record<string, unknown>) => world.call("POST", `/v2/payment-intents/${intentId}/client-timings`, who, { durations }, null);
    assert.equal((await post(customer, { WALLET_SIGNING_MS: 3810, PAY_TAP_TO_RECEIPT_MS: 6200, SIGNED_TO_SUBMIT_RESPONSE_MS: 410 })).status, 204);
    assert.equal((await post(customer, { WALLET_SIGNING_MS: 1 })).status, 204);
    assert.equal((await post(merchant, { MERCHANT_STATUS_RECEIVED_MS: 2900 })).status, 204);
    assert.equal((await post(customer, { MERCHANT_STATUS_RECEIVED_MS: 10 })).json.error.code, "FORBIDDEN");
    assert.equal((await post(merchant, { WALLET_SIGNING_MS: 10 })).json.error.code, "FORBIDDEN");
    assert.equal((await post(stranger, { WALLET_SIGNING_MS: 10 })).json.error.code, "NOT_FOUND");
    for (const bad of [{ WALLET_SIGNING_MS: 600_001 }, { WALLET_SIGNING_MS: -1 }, { WALLET_SIGNING_MS: 1.5 }, { UNKNOWN_MS: 1 }, {}]) {
      assert.equal((await post(customer, bad)).status, 400, JSON.stringify(bad));
    }
    const rows = (await pool.query(`SELECT metric, duration_ms FROM v2_client_timings WHERE intent_id = $1 ORDER BY metric`, [intentId])).rows;
    assert.deepEqual(rows.map((r) => `${r.metric}=${r.duration_ms}`),
      ["MERCHANT_STATUS_RECEIVED_MS=2900", "PAY_TAP_TO_RECEIPT_MS=6200", "SIGNED_TO_SUBMIT_RESPONSE_MS=410", "WALLET_SIGNING_MS=3810"]);

    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();
    const report = measurePayment({ marks: await readMarks(pool, intentId), client: new Map(rows.map((r) => [r.metric, r.duration_ms])), legacy: null });
    assert.deepEqual(report.WALLET_APPROVAL, { ms: 3810, basis: "CLIENT_MONOTONIC", definition: report.WALLET_APPROVAL.definition });
    assert.equal(report.CUSTOMER_RECEIPT_RENDERED.ms, 6200);
    assert.equal(report.MERCHANT_STATUS_RECEIVED.ms, 2900);
  });
});

describe("latency report", () => {
  const mark = (stage: string, ms: number, over: Partial<StoredMark> = {}): [never, StoredMark] => [stage as never, {
    stage: stage as never, at: new Date(1_800_000_000_000 + ms), quality: "OBSERVED", source: "SERVER", process_id: "p1", monotonic_ns: String(ms * 1_000_000), detail: {}, ...over,
  }];

  it("never reports a missing measurement as zero, and says why it is missing", () => {
    const report = measurePayment({ marks: new Map([mark("SUBMIT_RECEIVED", 0), mark("SIGNED_RECORDED", 40)]), client: new Map(), legacy: null });
    assert.deepEqual(report.RPC_BROADCAST, { ms: null, missing: "MARK_ABSENT:BROADCAST_STARTED", definition: report.RPC_BROADCAST.definition });
    assert.equal(report.WALLET_APPROVAL.ms, null);
    assert.equal(report.CUSTOMER_RECEIPT_RENDERED.ms === null && report.CUSTOMER_RECEIPT_RENDERED.missing, "CLIENT_NOT_REPORTED");
    for (const m of Object.values(report)) assert.notEqual(m.ms, 0);
  });

  it("falls back to wall clock across processes and to an upper bound for wallet approval", () => {
    const d = durationBetween(mark("A", 0)[1], mark("B", 300, { process_id: "p2", monotonic_ns: "5" })[1]);
    assert.deepEqual(d, { ms: 300, basis: "WALL_CLOCK" });
    const report = measurePayment({ marks: new Map([mark("PREPARE_RETURNED", 0), mark("SUBMIT_RECEIVED", 4200)]), client: new Map(), legacy: null });
    assert.deepEqual([report.WALLET_APPROVAL.ms, report.WALLET_APPROVAL.ms !== null && report.WALLET_APPROVAL.basis], [4200, "UPPER_BOUND"]);
  });

  it("labels payments made before instrumentation, including the confirmation upper bound", () => {
    const t = (s: string) => new Date(`2026-12-13T10:08:${s}Z`);
    const report = measurePayment({ marks: new Map(), client: new Map(), legacy: {
      signedAt: t("04.209"), firstSubmittedAt: t("04.265"), confirmedAt: t("06.563"), finalizedAt: t("06.563"), blockTime: t("04.000") } });
    assert.deepEqual(report.SIGNED_RECORDED_TO_RPC_ACCEPTED, { ms: 56, basis: "LEGACY_WALL_CLOCK", definition: report.SIGNED_RECORDED_TO_RPC_ACCEPTED.definition });
    assert.equal(report.FIRST_OBSERVED_CONFIRMATION.ms !== null && report.FIRST_OBSERVED_CONFIRMATION.basis, "LEGACY_UPPER_BOUND");
    assert.equal(report.FIRST_OBSERVED_FINALITY.ms, 2298);
    assert.equal(report.SUBMISSION_TO_LANDING.ms !== null && report.SUBMISSION_TO_LANDING.basis, "ESTIMATED");
    assert.equal(report.RPC_BROADCAST.ms === null && report.RPC_BROADCAST.missing, "NOT_INSTRUMENTED");
  });

  it("summarises by basis without pooling, with nearest-rank percentiles and a small-sample label", () => {
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
    const mono = measurePayment({ marks: new Map([mark("RPC_ACCEPTED", 0), mark("FINALIZED_OBSERVED", 1200)]), client: new Map(), legacy: null });
    const bound = measurePayment({ marks: new Map([mark("RPC_ACCEPTED", 0), mark("FINALIZED_OBSERVED", 900, { quality: "UPPER_BOUND" })]), client: new Map(), legacy: null });
    const s = summarise([mono, bound, mono]);
    assert.deepEqual(s.FIRST_OBSERVED_FINALITY.groups.map((g) => [g.basis, g.n, g.p50, g.smallSample]).sort(), [["MONOTONIC", 2, 1200, true], ["UPPER_BOUND", 1, 900, true]]);
    assert.equal(s.RPC_BROADCAST.missing, 3);
  });
});
