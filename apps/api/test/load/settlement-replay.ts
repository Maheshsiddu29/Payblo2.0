import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../../src/db.ts";
import { createFinalityWatch } from "../../src/v2/finality-watch.ts";
import { reconcileOnce } from "../../src/v2/reconcile.ts";
import { DEFAULT_RPC_DEADLINES_MS, RpcUnavailableError, type SolanaRpcPort } from "../../src/v2/solana/rpc.ts";
import { FakeLedger } from "../v2/fake-ledger.ts";
import { World } from "../v2/world.ts";

/**
 * Deterministic settlement replay (P0 settlement acceleration). Runs real payments through the engine as server.ts wires
 * it (finality watch from broadcast, 2 s reconcile loop, read failover) against two in-process verifier endpoints whose
 * behaviour is modelled on measured evidence: per-method latency, finalized-visibility lag, timeouts at the engine's
 * deadlines, and HTTP 429 on status reads. Real timers, real PostgreSQL (scratch), no network.
 *
 * The same file runs unchanged against an older revision of the engine, so before and after are measured under the
 * same models. Results are modelled, not live network measurements.
 *
 * Usage: TEST_DATABASE_URL=... node test/load/settlement-replay.ts <out.json> [runs]
 */

type Model = {
  /** Per-method latency in ms (median); calls take latency × (0.8..1.2). */
  latencyMs: Record<string, number>;
  /** Default latency. */
  baseMs: number;
  /** Probability a status read is rate-limited (HTTP 429), answered after baseMs. */
  statusRateLimitP: number;
  /** Probability a read takes longer than its deadline (times out at the deadline). */
  timeoutP: number;
  /** How long after the cluster finalizes the transaction this endpoint first returns it at finalized. */
  finalizedLagMs: number;
};
type Scenario = { name: string; description: string; landMs: number; finalizeMs: number; endpoints: [Model, Model] };

const healthy = (baseMs: number, lag: number): Model => ({ latencyMs: {}, baseMs, statusRateLimitP: 0, timeoutP: 0, finalizedLagMs: lag });
export const SCENARIOS: Scenario[] = [
  {
    name: "HEALTHY",
    description: "P0-B warm medians (Helius-like 75 ms, PublicNode-like 95 ms); inclusion 400 ms and finality 550 ms after acceptance; second endpoint sees finality 250 ms later (live sample: PublicNode poll p50 550 ms vs Helius 300 ms)",
    landMs: 400, finalizeMs: 550, endpoints: [healthy(75, 0), healthy(95, 250)],
  },
  {
    name: "TX-B-LIKE",
    description: "TX-B observer log: rpc-1 ~45 ms reads; rpc-2 getTransaction 1,968 ms, genesis 875 ms, statuses 290-975 ms",
    landMs: 400, finalizeMs: 550,
    endpoints: [healthy(45, 0), { latencyMs: { getTransaction: 1_968, getGenesisHash: 875, getSignatureStatuses: 500 }, baseMs: 100, statusRateLimitP: 0, timeoutP: 0, finalizedLagMs: 0 }],
  },
  {
    name: "TX-A-LIKE",
    description: "TX-A conditions: rpc-1 answers in ~160 ms but rate-limits half its status reads (HTTP 429); rpc-2 answers in ~3.7 s (genesis 1.3 s), 30% of its reads time out at the engine deadline, and it returns the finalized transaction 2 s after rpc-1",
    landMs: 400, finalizeMs: 550,
    endpoints: [
      { latencyMs: {}, baseMs: 160, statusRateLimitP: 0.5, timeoutP: 0, finalizedLagMs: 0 },
      { latencyMs: { getGenesisHash: 1_342 }, baseMs: 3_700, statusRateLimitP: 0, timeoutP: 0.3, finalizedLagMs: 2_000 },
    ],
  },
];

/** Seeded random (mulberry32), so a scenario replays the same faults. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wraps one endpoint of the shared fake chain with a behaviour model; counts calls per method. */
function modelled(port: FakeLedger, label: string, model: Model, finalizedAt: Map<string, number>, random: () => number, calls: Record<string, number>): SolanaRpcPort {
  const visibleFinal = (signature: string) => {
    const at = finalizedAt.get(signature);
    return at !== undefined && performance.now() >= at + model.finalizedLagMs;
  };
  const delayed = async <T>(method: string, run: () => Promise<T>): Promise<T> => {
    calls[`${method}@${label}`] = (calls[`${method}@${label}`] ?? 0) + 1;
    const deadline = DEFAULT_RPC_DEADLINES_MS[method] ?? 4_000;
    const latency = (model.latencyMs[method] ?? model.baseMs) * (0.8 + random() * 0.4);
    if (method !== "sendTransaction" && (random() < model.timeoutP || latency >= deadline)) {
      await sleep(deadline);
      throw new RpcUnavailableError(`RPC ${method} failed (TIMEOUT)`, { category: "TIMEOUT", method, endpoint: label });
    }
    if (method === "getSignatureStatuses" && random() < model.statusRateLimitP) {
      await sleep(model.baseMs);
      throw new RpcUnavailableError(`RPC ${method} failed (RATE_LIMITED)`, { category: "RATE_LIMITED", method, endpoint: label, httpStatus: 429 });
    }
    await sleep(latency);
    return run();
  };
  return {
    label,
    getGenesisHash: () => delayed("getGenesisHash", () => port.getGenesisHash()),
    getLatestBlockhash: () => delayed("getLatestBlockhash", () => port.getLatestBlockhash()),
    getBlockHeight: (c) => delayed("getBlockHeight", () => port.getBlockHeight(c)),
    getLamports: (a) => delayed("getBalance", () => port.getLamports(a)),
    getTokenAccount: (a) => delayed("getAccountInfo", () => port.getTokenAccount(a)),
    getRentExemption: (s) => delayed("getMinimumBalanceForRentExemption", () => port.getRentExemption(s)),
    simulate: (w, o) => delayed("simulateTransaction", () => port.simulate(w, o)),
    snapshotSimulation: (w, o) => delayed("simulateTransaction", () => port.snapshotSimulation(w, o)),
    sendRaw: (w) => delayed("sendTransaction", () => port.sendRaw(w)),
    getSignatureStatus: (s) => delayed("getSignatureStatuses", async () => {
      const status = await port.getSignatureStatus(s);
      return status !== null && status.confirmationStatus === "finalized" && !visibleFinal(s) ? { ...status, confirmationStatus: "confirmed" as const } : status;
    }),
    getSignatureStatuses: (ss) => delayed("getSignatureStatuses", async () => (await port.getSignatureStatuses(ss)).map((status, i) =>
      status !== null && status.confirmationStatus === "finalized" && !visibleFinal(ss[i]!) ? { ...status, confirmationStatus: "confirmed" as const } : status)),
    getTransaction: (s, c) => delayed("getTransaction", async () => (c === "finalized" && !visibleFinal(s) ? null : port.getTransaction(s, c))),
    getSignaturesForAddress: (a, c, o) => delayed("getSignaturesForAddress", () => port.getSignaturesForAddress(a, c, o)),
  };
}

/** One payment under one scenario; returns acceptance-to-finalized timing, review and RPC counts. */
async function runOne(pool: ReturnType<typeof createPool>, scenario: Scenario, seed: number) {
  const random = seeded(seed);
  const ledger = new FakeLedger("rpc-1");
  const finalizedAt = new Map<string, number>();
  const calls: Record<string, number> = {};
  const rpcs = [modelled(ledger, "rpc-1", scenario.endpoints[0], finalizedAt, random, calls), modelled(ledger.endpoint("rpc-2"), "rpc-2", scenario.endpoints[1], finalizedAt, random, calls)];
  const world = new World(pool);
  world.ledger = ledger;
  await world.init({ rpc: rpcs, failover: true, realClock: true });
  world.ledger.setLamports(world.feePayer!, 1_000_000_000n);
  // Server start: each endpoint's genesis is checked once (through the per-endpoint cache where the engine has one).
  const evidence = await import("../../src/v2/finality-evidence.ts").catch(() => null);
  // A server retries its start-up check until it succeeds; it is not part of any payment's timing.
  for (const rpc of rpcs) {
    for (;;) {
      try {
        await (evidence?.endpointGenesis ?? ((port: SolanaRpcPort) => port.getGenesisHash()))(rpc);
        break;
      } catch {
        await sleep(100);
      }
    }
  }
  // The chain: accepted bytes land after landMs and finalize after finalizeMs.
  ledger.sendMode = "accept";
  const send = ledger.sendRaw.bind(ledger);
  ledger.sendRaw = async (bytes) => {
    const signature = await send(bytes);
    setTimeout(() => void ledger.landQueued(), scenario.landMs);
    setTimeout(() => { ledger.finalizeAll(); finalizedAt.set(signature, performance.now()); }, scenario.finalizeMs);
    return signature;
  };
  // Wired as server.ts wires it: the watch from broadcast, and the 2 s loop as the fallback.
  world.ctx.finalityWatch = createFinalityWatch(world.ctx, {});
  let looping = false;
  const loop = setInterval(() => {
    if (looping) return;
    looping = true;
    void reconcileOnce(world.ctx).catch(() => undefined).finally(() => { looping = false; });
  }, 2_000);
  try {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    for (const key of Object.keys(calls)) delete calls[key];
    const submitStart = performance.now();
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    const accepted = performance.now();
    if (submitted.status !== 202) {
      // A refused submit (nothing recorded or sent) is an outcome of the scenario, reported, never dropped.
      return { submitMs: Math.round(accepted - submitStart), submitRefused: `${submitted.status} ${(submitted.json as { code?: string }).code ?? ""}`.trim(),
        acceptedToFinalizedMs: null, requiresReview: false, states: [], rpcCalls: { ...calls } };
    }
    parseSubmitResponse(submitted.json);
    let finalizedMs: number | null = null;
    while (performance.now() - accepted < 90_000) {
      const state = (await pool.query(`SELECT state FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].state;
      if (state === "FINALIZED") { finalizedMs = performance.now() - accepted; break; }
      await sleep(10);
    }
    const events = (await pool.query(`SELECT payload->>'state' AS state FROM v2_status_events WHERE stream = 'intent' AND subject_id = $1 ORDER BY version`, [intentId])).rows.map((r) => r.state as string);
    return {
      submitMs: Math.round(accepted - submitStart),
      acceptedToFinalizedMs: finalizedMs === null ? null : Math.round(finalizedMs),
      requiresReview: events.includes("REQUIRES_REVIEW"),
      states: events.slice(events.indexOf("PROCESSING")),
      rpcCalls: { ...calls },
    };
  } finally {
    clearInterval(loop);
    world.ctx.finalityWatch?.stop();
  }
}

const url = (process.env.TEST_DATABASE_URL ?? "").trim();
if (url === "") throw new Error("TEST_DATABASE_URL is required (a disposable scratch database)");
const out = process.argv[2] ?? "replay.json";
const runs = Number(process.argv[3] ?? "5");
const schema = `payblo_v2_replay_${randomBytes(6).toString("hex")}`;
const bootstrap = createPool(url, 2);
await bootstrap.query(`CREATE SCHEMA ${schema}`);
await bootstrap.end();
const pool = createPool(url, 20, schema);
try {
  await runMigrations(pool, { mode: "local-scratch" });
  const results: Record<string, unknown> = {};
  const only = (process.argv[4] ?? "").split(",").filter((name) => name.length > 0);
  for (const scenario of SCENARIOS.filter((sc) => only.length === 0 || only.includes(sc.name))) {
    const list = [];
    for (let i = 0; i < runs; i += 1) list.push(await runOne(pool, scenario, 1_000 + i));
    results[scenario.name] = { description: scenario.description, runs: list };
    writeFileSync(out, JSON.stringify(results, null, 2));
    process.stdout.write(`${scenario.name}: ${list.map((r) => ("submitRefused" in r ? `refused(${r.submitRefused})` : `${r.acceptedToFinalizedMs}ms${r.requiresReview ? "(review)" : ""}`)).join(" ")}\n`);
  }
  writeFileSync(out, JSON.stringify(results, null, 2));
} finally {
  await pool.end();
  const teardown = createPool(url, 2);
  await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await teardown.end();
}
process.exit(0);
