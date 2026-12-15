import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { flushMarks, readMarks, recordMarks } from "../src/v2/timings.ts";
import {
  Trace, countTrace, currentTrace, instrumentPool, instrumentRpc, isTraceName, runTraced, span, spanSync, validateTraceDetail,
} from "../src/v2/trace.ts";
import { World } from "./v2/world.ts";

/**
 * PERF-01 Step 0: critical-path traces. Unit behaviour (names, clock, pass-through, wrappers, validation)
 * and the summaries the payment path attaches to its latency marks.
 */

describe("critical-path trace", () => {
  it("times phases with its own monotonic clock and summarises total, count and max", async () => {
    let ns = 0n;
    const { result, trace } = await runTraced(async () => {
      await span("submit.blockHeight", () => { ns += 3_000_000n; return 1; });
      await span("submit.blockHeight", () => { ns += 1_000_000n; return 2; });
      spanSync("submit.localVerify", () => { ns += 500_000n; });
      countTrace("simulate.attempts");
      countTrace("simulate.attempts");
      return "done";
    }, () => ns);
    assert.equal(result, "done");
    assert.deepEqual(trace.summary(), {
      spans: { "submit.blockHeight": [4, 2, 3], "submit.localVerify": [0.5, 1, 0.5] },
      counts: { "simulate.attempts": 2 },
    });
  });

  it("returns and throws exactly what the phase does, inside and outside a trace", async () => {
    assert.equal(await span("submit.cosign", () => 7), 7);
    await assert.rejects(span("submit.cosign", () => { throw new RangeError("x"); }), RangeError);
    await assert.rejects(runTraced(() => span("submit.cosign", async () => { throw new TypeError("y"); })), TypeError);
    assert.equal(currentTrace(), undefined);
  });

  it("keeps traces of concurrent requests apart", async () => {
    const [a, b] = await Promise.all([
      runTraced(async () => { await span("quote.reads", () => new Promise((r) => setTimeout(r, 5))); }),
      runTraced(async () => { await span("prepare.reads", () => new Promise((r) => setTimeout(r, 5))); }),
    ]);
    assert.deepEqual(Object.keys(a.trace.summary().spans), ["quote.reads"]);
    assert.deepEqual(Object.keys(b.trace.summary().spans), ["prepare.reads"]);
  });

  it("accepts only fixed names: unknown or free-text names are dropped and rejected at storage", () => {
    const trace = new Trace(() => 0n);
    trace.add("2SL5b24z6gqT9drKpu55soTzumGGbV7tQRGoBpYeYnGH", 1n);
    trace.add("rpc.getTransaction@https://example.com/?api-key=abc", 1n);
    trace.add("SELECT * FROM v2_transactions", 1n);
    assert.deepEqual(trace.summary(), { spans: {}, counts: {} });
    assert.equal(isTraceName("rpc.getSignaturesForAddress@rpc-1"), true);
    assert.equal(isTraceName("db.query"), true);
    assert.throws(() => validateTraceDetail({ "4uy6g5bikMvEsZbnfXjWuMAMxvGj9skbSEtCsbQjTYWp": [1, 1, 1] }, undefined));
    assert.throws(() => validateTraceDetail({ "db.query": [1, "x", 1] }, undefined));
    assert.throws(() => validateTraceDetail(undefined, { "payer": 1 }));
    assert.doesNotThrow(() => validateTraceDetail({ "db.query": [1.5, 3, 0.9] }, { "db.queries": 3 }));
  });

  it("times RPC calls per method and endpoint label, passing arguments and results through", async () => {
    let ns = 0n;
    const calls: unknown[] = [];
    const port = { label: "rpc-1", async getBlockHeight(commitment: string) { calls.push(commitment); ns += 2_000_000n; return 42n; } };
    const wrapped = instrumentRpc(port as never) as unknown as typeof port;
    assert.equal(await wrapped.getBlockHeight("confirmed"), 42n);
    const { trace } = await runTraced(async () => { assert.equal(await wrapped.getBlockHeight("finalized"), 42n); }, () => ns);
    assert.deepEqual(calls, ["confirmed", "finalized"]);
    assert.deepEqual(trace.summary(), { spans: { "rpc.getBlockHeight@rpc-1": [2, 1, 2] }, counts: { "rpc.calls": 1 } });
    assert.equal(wrapped.label, "rpc-1");
  });
});

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the trace integration suite cannot run" : false;

describe("critical-path trace on the payment path", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_trace_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    instrumentPool(pool);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("times queries issued by promise and by callback", async () => {
    const { trace } = await runTraced(async () => {
      await pool.query("SELECT 1");
      const client = await pool.connect();
      try { await client.query("SELECT 2"); } finally { client.release(); }
    });
    const summary = trace.summary();
    assert.equal(summary.counts["db.queries"], 2);
    assert.equal(summary.spans["db.query"]![1], 2);
  });

  it("attaches step summaries to quote, prepare, signed-recorded and receipt marks, with no payment data", async () => {
    const world = await new World(pool).init();
    world.ctx.rpc = instrumentRpc(world.ctx.rpc);
    world.ctx.verifierRpcs = world.ctx.verifierRpcs.map(instrumentRpc);
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    await reconcileOnce(world.ctx);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await flushMarks();

    const marks = await readMarks(pool, intentId);
    const expected: Record<string, string[]> = {
      QUOTE_RETURNED: ["auth.session", "quote.total", "quote.reads", "quote.sponsorAvailable", "quote.commit", "sponsor.history",
        "sponsor.historyList", "publish.intentStatus", "db.query", "rpc.getTokenAccount@fake-1", "rpc.getSignaturesForAddress@fake-1"],
      PREPARE_RETURNED: ["auth.session", "prepare.total", "prepare.checks", "prepare.liquidityPreflight", "prepare.sponsorAvailable", "prepare.reads",
        "prepare.build", "prepare.simulation", "prepare.commit", "prepare.blockHeight", "check.requestPayable", "publish.requestStatus",
        "rpc.snapshotSimulation@fake-1", "rpc.getLatestBlockhash@fake-1", "db.query"],
      SIGNED_RECORDED: ["auth.session", "submit.load", "submit.localVerify", "submit.latestAttempt", "submit.blockHeight", "submit.reservationCheck",
        "check.reservation", "submit.sponsorHistory", "submit.recipientRead", "submit.sponsorDecision", "submit.cosign", "submit.simulation",
        "submit.commit", "submit.sponsorReserve", "publish.intentStatus", "publish.requestStatus", "rpc.getBlockHeight@fake-1", "rpc.snapshotSimulation@fake-1", "db.query"],
      RECEIPT_VERIFIED: ["finality.finalizedReads", "finality.verify", "finality.record", "publish.intentStatus", "publish.requestStatus",
        "rpc.getTransaction@fake-1", "rpc.getTransaction@fake-2", "db.query"],
    };
    for (const [stage, names] of Object.entries(expected)) {
      const detail = marks.get(stage as never)?.detail;
      assert.ok(detail?.spans !== undefined, `${stage} carries spans`);
      for (const name of names) assert.ok(name in detail.spans!, `${stage} has ${name}`);
      for (const [, [total, count, max]] of Object.entries(detail.spans!)) assert.ok(total >= max && count >= 1 && max >= 0);
    }
    assert.ok(marks.get("SIGNED_RECORDED")!.detail.counts!["simulate.attempts"]! >= 1);
    assert.ok(marks.get("RECEIPT_VERIFIED")!.detail.counts!["finality.passes"]! >= 1);
    assert.equal(marks.get("RECEIPT_VERIFIED")!.detail.commitment, "confirmed");

    // Nothing that identifies the payment or a party appears in any detail.
    const all = JSON.stringify([...marks.values()].map((m) => m.detail));
    for (const secret of [customer.address, merchant.address, invoice.reference, submitted.json.signature, signed.slice(0, 40), intentId, view.preparedTransactionId]) {
      assert.equal(all.includes(String(secret)), false);
    }
  });

  it("refuses to store a summary with an unknown step name", async () => {
    const intentId = "00000000-0000-4000-8000-000000000001";
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => { warnings.push(message); };
    try {
      await recordMarks(pool, [{ intentId, cluster: "solana-devnet", stage: "QUOTE_RETURNED", reading: { at: new Date(), monotonicNs: 1n }, quality: "OBSERVED",
        detail: { spans: { "customer 2SL5b24z": [1, 1, 1] } } }]);
    } finally { console.warn = original; }
    assert.deepEqual(warnings, ["latency mark QUOTE_RETURNED not recorded: trace span name is not allowed"]);
  });
});
