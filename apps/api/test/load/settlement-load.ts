import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Pool, PoolClient } from "pg";
import { parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../../src/db.ts";
import { endpointGenesis } from "../../src/v2/finality-evidence.ts";
import { createFinalityWatch } from "../../src/v2/finality-watch.ts";
import { reconcileOnce } from "../../src/v2/reconcile.ts";
import type { SolanaRpcPort } from "../../src/v2/solana/rpc.ts";
import { FakeLedger } from "../v2/fake-ledger.ts";
import { type Wallet, World } from "../v2/world.ts";

/**
 * Isolated synthetic settlement load (P0 settlement acceleration). Measures the engine's settlement path (observer,
 * per-endpoint verification, receipt commit, merchant status) at a fixed rate of payment events per second.
 *
 * An event is one recorded payment whose transaction finalizes on the (in-process) chain at that instant, with the
 * observer told as broadcast tells it. Payments are created beforehand through the real API (sign-in, invoice, quote,
 * prepare, signature, submit with D1 checks), with their bytes accepted but not landed. Two in-process verifier endpoints
 * answer with modelled latency (75 ms and 95 ms medians, the P0-B warm medians); nothing contacts a real RPC provider.
 *
 * This is local synthetic event throughput of one engine process and one PostgreSQL on this machine. It says nothing
 * about on-chain transaction throughput.
 *
 * Usage: TEST_DATABASE_URL=... node test/load/settlement-load.ts <out.json> [rates] [seconds-per-rate]
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pct = (values: number[], p: number) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const k = (sorted.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.min(f + 1, sorted.length - 1);
  return Math.round(sorted[f]! + (sorted[c]! - sorted[f]!) * (k - f));
};

/** An endpoint over the shared fake chain with a fixed median latency (±20%), counting calls per method. */
function latent(port: FakeLedger, label: string, medianMs: number, calls: Record<string, number>): SolanaRpcPort {
  const wrap = <A extends unknown[], R>(method: string, fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    calls[method] = (calls[method] ?? 0) + 1;
    await sleep(medianMs * (0.8 + Math.random() * 0.4));
    return fn(...args);
  };
  return {
    label,
    getGenesisHash: wrap("getGenesisHash", () => port.getGenesisHash()),
    getLatestBlockhash: wrap("getLatestBlockhash", () => port.getLatestBlockhash()),
    getBlockHeight: wrap("getBlockHeight", (c) => port.getBlockHeight(c)),
    getLamports: wrap("getBalance", (a) => port.getLamports(a)),
    getTokenAccount: wrap("getAccountInfo", (a) => port.getTokenAccount(a)),
    getRentExemption: wrap("getMinimumBalanceForRentExemption", (s) => port.getRentExemption(s)),
    simulate: wrap("simulateTransaction", (w, o) => port.simulate(w, o)),
    snapshotSimulation: wrap("simulateTransaction", (w, o) => port.snapshotSimulation(w, o)),
    sendRaw: wrap("sendTransaction", (w) => port.sendRaw(w)),
    getSignatureStatus: wrap("getSignatureStatuses", (s) => port.getSignatureStatus(s)),
    getSignatureStatuses: wrap("getSignatureStatuses", (s) => port.getSignatureStatuses(s)),
    getTransaction: wrap("getTransaction", (s, c) => port.getTransaction(s, c)),
    getSignaturesForAddress: wrap("getSignaturesForAddress", (a, c, o) => port.getSignaturesForAddress(a, c, o)),
  };
}

/** Counts every query issued through the pool and its clients. */
function countingPool(pool: Pool, counter: { queries: number }): Pool {
  return new Proxy(pool, {
    get(target, key) {
      if (key === "query") return (...args: unknown[]) => { counter.queries += 1; return (target.query as (...a: unknown[]) => unknown)(...args); };
      if (key === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, k) {
              if (k === "query") return (...args: unknown[]) => { counter.queries += 1; return (c.query as (...a: unknown[]) => unknown)(...args); };
              const value = Reflect.get(c, k);
              return typeof value === "function" ? value.bind(c) : value;
            },
          }) as PoolClient;
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type Prepared = { attemptId: string; intentId: string; signature: string; reference: string };

/** Creates payments through the real API, bytes accepted but not landed. */
async function createPayments(world: World, merchant: Wallet, customers: Wallet[], count: number, concurrency: number): Promise<Prepared[]> {
  const made: Prepared[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < count; i = next++) {
      const customer = customers[i % customers.length]!;
      const invoice = await world.invoice(merchant, "1000000");
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
      if (submitted.status !== 202) throw new Error(`submit ${submitted.status}: ${JSON.stringify(submitted.json)}`);
      made.push({ attemptId: view.preparedTransactionId as string, intentId, signature: parseSubmitResponse(submitted.json).signature as string, reference: invoice.reference });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return made;
}

async function runRate(url: string, rate: number, seconds: number) {
  const schema = `payblo_v2_load_${randomBytes(6).toString("hex")}`;
  const bootstrap = createPool(url, 2);
  await bootstrap.query(`CREATE SCHEMA ${schema}`);
  await bootstrap.end();
  // The engine's default pool size (createPool: 10 connections), as server.ts opens it.
  const rawPool = createPool(url, 10, schema);
  await runMigrations(rawPool, { mode: "local-scratch" });
  const counter = { queries: 0 };
  const pool = countingPool(rawPool, counter);
  const calls: Record<string, Record<string, number>> = { "rpc-1": {}, "rpc-2": {} };
  const ledger = new FakeLedger("rpc-1");
  const rpcs = [latent(ledger, "rpc-1", 75, calls["rpc-1"]!), latent(ledger.endpoint("rpc-2"), "rpc-2", 95, calls["rpc-2"]!)];
  const world = new World(pool);
  world.ledger = ledger;
  await world.init({ rpc: rpcs, failover: true, realClock: true, sponsored: false });
  for (const rpc of rpcs) await endpointGenesis(rpc);
  ledger.sendMode = "accept";
  const merchant = await world.wallet(0n);
  const customers = await Promise.all(Array.from({ length: 16 }, () => world.wallet(1_000_000_000_000n, 1_000_000_000_000n)));
  const total = rate * seconds;
  const createStart = performance.now();
  const payments = await createPayments(world, merchant, customers, total, 24);
  const createSeconds = (performance.now() - createStart) / 1000;

  // Measurement: reset counters, then release `rate` events per second.
  for (const c of Object.values(calls)) for (const k of Object.keys(c)) delete c[k];
  counter.queries = 0;
  const statBefore = (await rawPool.query(`SELECT xact_commit::bigint AS commits FROM pg_stat_database WHERE datname = current_database()`)).rows[0].commits;
  const watch = createFinalityWatch(world.ctx, {});
  world.ctx.finalityWatch = watch;
  let looping = false;
  const loop = setInterval(() => {
    if (looping) return;
    looping = true;
    void reconcileOnce(world.ctx).catch(() => undefined).finally(() => { looping = false; });
  }, 2_000);
  const releasedAt = new Map<string, number>();
  const samples: { t: number; watched: number; checksQueued: number; checksRunning: number; rssMb: number; heapMb: number }[] = [];
  const sampleStart = performance.now();
  const sampler = setInterval(() => {
    const s = watch.stats!();
    const m = process.memoryUsage();
    samples.push({ t: Math.round(performance.now() - sampleStart), watched: s.watched, checksQueued: s.checksQueued, checksRunning: s.checksRunning,
      rssMb: Math.round(m.rss / 1e6), heapMb: Math.round(m.heapUsed / 1e6) });
  }, 100);
  const tickMs = 10;
  const perTick = rate * tickMs / 1000;
  let released = 0;
  let owed = 0;
  const releaseStart = performance.now();
  while (released < payments.length) {
    owed += perTick;
    while (owed >= 1 && released < payments.length) {
      owed -= 1;
      const p = payments[released++]!;
      const bytes = ledger.queued.get(p.signature)!;
      ledger.queued.delete(p.signature);
      await ledger.land(bytes);
      ledger.finalize(p.signature);
      releasedAt.set(p.attemptId, Date.now());
      watch.watch(p.attemptId, p.signature);
      watch.accepted?.(p.signature);
    }
    const target = releaseStart + (released / rate) * 1000;
    await sleep(Math.max(0, target - performance.now()));
  }
  const releaseSeconds = (performance.now() - releaseStart) / 1000;

  // Drain: wait until every event is finalized or 60 s pass.
  const ids = payments.map((p) => p.attemptId);
  const drainEnd = performance.now() + 60_000;
  let finalized = 0;
  while (performance.now() < drainEnd) {
    finalized = (await rawPool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE prepared_transaction_id = ANY($1) AND state = 'FINALIZED'`, [ids])).rows[0].n;
    if (finalized === ids.length) break;
    await sleep(100);
  }
  const drainedSeconds = (performance.now() - releaseStart) / 1000;
  clearInterval(sampler);
  clearInterval(loop);
  watch.stop();
  const finalizedRows = (await rawPool.query(`SELECT prepared_transaction_id AS id, finalized_at FROM v2_transactions WHERE prepared_transaction_id = ANY($1) AND state = 'FINALIZED'`, [ids])).rows;
  const latencies = finalizedRows.map((r) => (r.finalized_at as Date).getTime() - releasedAt.get(r.id)!);
  const statAfter = (await rawPool.query(`SELECT xact_commit::bigint AS commits FROM pg_stat_database WHERE datname = current_database()`)).rows[0].commits;
  const duplicateReceipts = (await rawPool.query(`SELECT count(*)::int AS n FROM (SELECT intent_id FROM v2_receipts WHERE commitment = 'finalized' GROUP BY intent_id HAVING count(*) > 1) d`)).rows[0].n;
  const duplicatePaid = (await rawPool.query(`SELECT count(*)::int AS n FROM (SELECT subject_id FROM v2_status_events WHERE stream = 'request' AND payload->>'state' = 'PAID' GROUP BY subject_id HAVING count(*) > 1) d`)).rows[0].n;
  const duplicateFinal = (await rawPool.query(`SELECT count(*)::int AS n FROM (SELECT subject_id FROM v2_status_events WHERE stream = 'intent' AND payload->>'state' = 'FINALIZED' GROUP BY subject_id HAVING count(*) > 1) d`)).rows[0].n;
  const reviews = (await rawPool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE state = 'REQUIRES_REVIEW'`)).rows[0].n;
  const rpcTotal = Object.values(calls).reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0);
  const result = {
    rate, seconds, events: total, createSeconds: Math.round(createSeconds),
    releaseSeconds: Number(releaseSeconds.toFixed(2)), achievedReleaseRate: Math.round(total / releaseSeconds),
    drainedSeconds: Number(drainedSeconds.toFixed(2)), finalized, dropped: total - finalized,
    duplicates: { finalizedReceipts: duplicateReceipts, merchantPaidEvents: duplicatePaid, intentFinalizedEvents: duplicateFinal }, reviews,
    throughputFinalizedPerSecond: Math.round(finalized / drainedSeconds),
    receiptLatencyMs: { p50: pct(latencies, 0.5), p95: pct(latencies, 0.95), p99: pct(latencies, 0.99), max: latencies.length ? Math.max(...latencies) : null },
    rpcPerPayment: Number((rpcTotal / total).toFixed(2)),
    rpcByMethod: Object.fromEntries(Object.entries(calls).map(([label, c]) => [label, c])),
    dbQueriesPerPayment: Number((counter.queries / total).toFixed(1)),
    dbCommitsPerPayment: Number((Number(statAfter - statBefore) / total).toFixed(1)),
    queue: {
      maxWatched: Math.max(...samples.map((s) => s.watched)), maxChecksQueued: Math.max(...samples.map((s) => s.checksQueued)),
      maxChecksRunning: Math.max(...samples.map((s) => s.checksRunning)),
    },
    memory: { maxRssMb: Math.max(...samples.map((s) => s.rssMb)), maxHeapMb: Math.max(...samples.map((s) => s.heapMb)) },
    observer: watch.stats!(),
  };
  await rawPool.end();
  const teardown = createPool(url, 2);
  await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await teardown.end();
  return { result, samples };
}

const url = (process.env.TEST_DATABASE_URL ?? "").trim();
if (url === "") throw new Error("TEST_DATABASE_URL is required (a disposable scratch database)");
const out = process.argv[2] ?? "load.json";
const rates = (process.argv[3] ?? "10,50,100,500,1000").split(",").map(Number);
const seconds = Number(process.argv[4] ?? "5");
const results = [];
for (const rate of rates) {
  const { result, samples } = await runRate(url, rate, seconds);
  results.push({ ...result, samples });
  const { observer: _o, rpcByMethod: _r, ...brief } = result;
  process.stdout.write(`${JSON.stringify(brief)}\n`);
}
writeFileSync(out, JSON.stringify({ machine: { node: process.version, platform: process.platform, arch: process.arch }, results }, null, 2));
process.exit(0);
