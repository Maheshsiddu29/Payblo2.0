import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import pg from "pg";
import { parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../../src/db.ts";
import { endpointGenesis } from "../../src/v2/finality-evidence.ts";
import { createFinalityWatch } from "../../src/v2/finality-watch.ts";
import { StatusNotifier, listenForStatusEvents } from "../../src/v2/long-poll.ts";
import { FakeLedger } from "../v2/fake-ledger.ts";
import { type Wallet, World } from "../v2/world.ts";

/**
 * Receipt commit → notification delivery (P0-G), local and synthetic. Each payment has a held merchant long poll
 * (public request status by reference) and a held customer long poll (intent), through the real routes, the production
 * StatusNotifier bounds and a LISTEN connection. Payments finalize on the in-process chain at a fixed rate; the
 * observer verifies and commits; each poll re-arms on every version until it sees FINALIZED/PAID.
 *
 * "Commit" is the attempt's finalized_at, taken just before the finalizing transaction begins, so each figure is an
 * upper bound on commit → delivery. No network.
 *
 * Usage: TEST_DATABASE_URL=... node test/load/settlement-notify.ts <out.json> [payments] [rate]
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

const url = (process.env.TEST_DATABASE_URL ?? "").trim();
if (url === "") throw new Error("TEST_DATABASE_URL is required (a disposable scratch database)");
const out = process.argv[2] ?? "notify.json";
const count = Number(process.argv[3] ?? "90");
const rate = Number(process.argv[4] ?? "30");
const schema = `payblo_v2_notify_${randomBytes(6).toString("hex")}`;
const bootstrap = createPool(url, 2);
await bootstrap.query(`CREATE SCHEMA ${schema}`);
await bootstrap.end();
const pool = createPool(url, 10, schema);
await runMigrations(pool, { mode: "local-scratch" });
const ledger = new FakeLedger("rpc-1");
const world = new World(pool);
world.ledger = ledger;
await world.init({ rpc: [ledger, ledger.endpoint("rpc-2")], failover: true, realClock: true, sponsored: false });
for (const rpc of world.ctx.verifierRpcs) await endpointGenesis(rpc);
// Production bounds: 200 held requests, 20 per subject, 5 s re-check.
world.ctx.statusNotifier = new StatusNotifier();
const stopListening = listenForStatusEvents(async () => {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await client.connect();
  return client;
}, world.ctx.statusNotifier);
await sleep(200);
ledger.sendMode = "accept";
const merchant = await world.wallet(0n);
const customers: Wallet[] = await Promise.all(Array.from({ length: 8 }, () => world.wallet(1_000_000_000n, 1_000_000_000n)));
const payments: { attemptId: string; intentId: string; signature: string; reference: string; customer: Wallet }[] = [];
for (let i = 0; i < count; i += 1) {
  const customer = customers[i % customers.length]!;
  const invoice = await world.invoice(merchant, "1000000");
  const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
  const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
  const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
  payments.push({ attemptId: view.preparedTransactionId as string, intentId, signature: parseSubmitResponse(submitted.json).signature as string, reference: invoice.reference, customer });
}
const watch = createFinalityWatch(world.ctx, {});
world.ctx.finalityWatch = watch;

/** Re-arming long poll until `done(view)`; returns the wall-clock time the final view arrived. */
const follow = async (path: (version: number) => string, token: string | null, versionOf: (json: never) => number, done: (json: never) => boolean): Promise<number> => {
  let version = 0;
  for (;;) {
    const response = await world.app.inject({
      method: "GET", url: path(version), headers: { origin: "https://pay.example.com", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    });
    const json = response.json() as never;
    if (done(json)) return Date.now();
    version = versionOf(json);
  }
};
const deliveries = payments.map((p) => Promise.all([
  follow((v) => `/v2/payment-requests/by-reference/${p.reference}/status?afterVersion=${v}&waitMs=25000`, null,
    (j: { statusVersion: number }) => j.statusVersion, (j: { payment: string }) => j.payment === "FINALIZED"),
  follow((v) => `/v2/payment-intents/${p.intentId}?afterVersion=${v}&waitMs=25000`, p.customer.token,
    (j: { version: number }) => j.version, (j: { state: string }) => j.state === "FINALIZED"),
]));
await sleep(300); // every poll is held
const releaseStart = performance.now();
for (let i = 0; i < payments.length; i += 1) {
  const p = payments[i]!;
  const bytes = ledger.queued.get(p.signature)!;
  ledger.queued.delete(p.signature);
  await ledger.land(bytes);
  ledger.finalize(p.signature);
  watch.watch(p.attemptId, p.signature);
  await sleep(Math.max(0, releaseStart + ((i + 1) / rate) * 1000 - performance.now()));
}
const delivered = await Promise.all(deliveries);
const committed = (await pool.query(`SELECT prepared_transaction_id AS id, finalized_at FROM v2_transactions WHERE prepared_transaction_id = ANY($1)`, [payments.map((p) => p.attemptId)])).rows;
const commitAt = new Map(committed.map((r) => [r.id as string, (r.finalized_at as Date).getTime()]));
const merchantMs = payments.map((p, i) => delivered[i]![0] - commitAt.get(p.attemptId)!);
const customerMs = payments.map((p, i) => delivered[i]![1] - commitAt.get(p.attemptId)!);
const result = {
  payments: count, rate, heldPolls: count * 2, notifier: { maxHeld: 200, maxPerSubject: 20, recheckMs: 5000 },
  merchantCommitToDeliveredMs: { p50: pct(merchantMs, 0.5), p95: pct(merchantMs, 0.95), max: Math.max(...merchantMs) },
  customerCommitToDeliveredMs: { p50: pct(customerMs, 0.5), p95: pct(customerMs, 0.95), max: Math.max(...customerMs) },
  over300ms: { merchant: merchantMs.filter((m) => m > 300).length, customer: customerMs.filter((m) => m > 300).length },
};
process.stdout.write(`${JSON.stringify(result)}\n`);
writeFileSync(out, JSON.stringify({ result, merchantMs, customerMs }, null, 2));
watch.stop();
stopListening();
await pool.end();
const teardown = createPool(url, 2);
await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
await teardown.end();
process.exit(0);
