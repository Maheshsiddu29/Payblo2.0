import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { World } from "./v2/world.ts";

/**
 * M6.2: invoice creation under concurrency, financial idempotency and crash recovery, over PostgreSQL.
 *
 * Root cause covered here (reproduced before the fix: 3/200 and 6/120 requests answered 500, PostgreSQL 23505 on
 * v2_usd_liquidity_pools_provider_wallet_id_key): the first invoices of a pool raced to insert the pool row with
 * `ON CONFLICT (pool_id)`, which arbitrates one unique index only. Each fiat world has a fresh pool, so every round
 * below exercises that first-use race.
 *
 * Related suites already cover multiple finalizers (v2-settlement-observer "two workers observe one payment"), two
 * payout claimers (v2-settlement "exactly one of two concurrent workers send a payout"), prepare races
 * (v2-schema "two customers race for one single-use invoice") and restart recovery.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the concurrency suite cannot run" : false;

let pool: Pool;
let schema: string;

/** A pool whose `query` fails once for SQL matching `pattern`, as a process dying at that statement would. */
function failingOnce(target: Pool, pattern: RegExp): { pool: Pool; armed: () => boolean } {
  let armed = true;
  const proxy = new Proxy(target, {
    get(t, key) {
      if (key === "query") {
        return (text: unknown, ...rest: unknown[]) => {
          if (armed && typeof text === "string" && pattern.test(text)) {
            armed = false;
            return Promise.reject(new Error("simulated crash before this statement"));
          }
          return (t.query as (...a: unknown[]) => unknown).call(t, text, ...rest);
        };
      }
      const value = Reflect.get(t, key, t);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return { pool: proxy, armed: () => armed };
}

const invoiceBody = (cents = 450) => ({ amountMinor: cents, label: "Corner Coffee", expiresInSeconds: 900 });

describe("v2 concurrency and financial idempotency (M6.2)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6c_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 40, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("creates simultaneous independent invoices on a pool's first use without a 500, each with its own identity", async () => {
    for (let round = 0; round < 25; round += 1) {
      const f = await createFiatWorld(pool, { available: 100_000n });
      const results = await Promise.all(Array.from({ length: 4 }, () => f.m("POST", "/v2/merchant/invoices", invoiceBody(100))));
      assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201], JSON.stringify(f.world.errors.map((e) => String(e.error))));
      assert.equal(f.world.errors.length, 0);
      const ids = results.map((r) => r.json.request.requestId);
      const refs = results.map((r) => r.json.request.reference);
      const codes = results.map((r) => r.json.request.paymentCode);
      assert.equal(new Set(ids).size, 4);
      assert.equal(new Set(refs).size, 4);
      assert.equal(new Set(codes).size, 4, "active payment codes stay unambiguous");
      const obligations = await pool.query(`SELECT request_id FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
      assert.deepEqual(obligations.rows.map((r) => r.request_id).sort(), [...ids].sort(), "one obligation per invoice, none overwritten");
    }
  });

  it("answers concurrent requests sharing an idempotency key with one invoice and its original terms", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 8 }, () => f.m("POST", "/v2/merchant/invoices", invoiceBody(300), key)));
    assert.equal(f.world.errors.length, 0);
    const created = results.filter((r) => r.status === 201);
    const waiting = results.filter((r) => r.status !== 201);
    assert.ok(created.length >= 1);
    for (const w of waiting) assert.equal(parseApiErrorBody(w.json).code, "IDEMPOTENCY_IN_PROGRESS", w.raw);
    assert.equal(new Set(created.map((r) => r.json.request.requestId)).size, 1, "every success names the same invoice");
    const count = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
    assert.equal(count.rows[0].n, 1, "one invoice for one key");
    // Retried after the race: the stored answer, unchanged terms.
    const replay = await f.m("POST", "/v2/merchant/invoices", invoiceBody(300), key);
    assert.equal(replay.status, 201);
    assert.equal(replay.json.request.requestId, created[0]!.json.request.requestId);
    assert.equal(replay.json.request.amountAtomic, "3000000");
  });

  it("refuses the same key with different request contents, and creates nothing for it", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const key = randomUUID();
    assert.equal((await f.m("POST", "/v2/merchant/invoices", invoiceBody(300), key)).status, 201);
    const conflicting = await f.m("POST", "/v2/merchant/invoices", invoiceBody(301), key);
    assert.equal(conflicting.status, 422, conflicting.raw);
    assert.equal(parseApiErrorBody(conflicting.json).code, "IDEMPOTENCY_KEY_REUSED");
    const count = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
    assert.equal(count.rows[0].n, 1);
  });

  it("keeps codes unique when every draw collides: the losers get a clear 503 and no invoice, never a 500", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    f.world.ctx.paymentCodeSource = () => 424_242;
    const results = await Promise.all(Array.from({ length: 6 }, () => f.m("POST", "/v2/merchant/invoices", invoiceBody(100))));
    assert.equal(f.world.errors.length, 0, JSON.stringify(f.world.errors.map((e) => String(e.error))));
    const ok = results.filter((r) => r.status === 201);
    assert.equal(ok.length, 1, "one holder for one code");
    assert.equal(ok[0]!.json.request.paymentCode, "424242");
    for (const r of results.filter((x) => x.status !== 201)) {
      assert.equal(r.status, 503);
      assert.equal(parseApiErrorBody(r.json).code, "PAYMENT_CODE_UNAVAILABLE");
    }
    const count = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
    assert.equal(count.rows[0].n, 1, "a refused invoice leaves nothing behind");
  });

  it("after a lost response, a retry with the same key returns the same invoice", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const key = randomUUID();
    const first = await f.m("POST", "/v2/merchant/invoices", invoiceBody(200), key);
    assert.equal(first.status, 201);
    // The client never saw `first`; it retries from another tab a minute later.
    f.world.tick(60_000);
    const retry = await f.m("POST", "/v2/merchant/invoices", invoiceBody(200), key);
    assert.equal(retry.status, 201);
    assert.deepEqual(retry.json, first.json);
  });

  it("after a crash between the invoice commit and the stored answer, a retry replays that invoice instead of creating a second", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const real = f.world.ctx.pool;
    const crash = failingOnce(real, /^\s*UPDATE v2_merchant_idempotency_records SET response_status/);
    f.world.ctx.pool = crash.pool;
    const key = randomUUID();
    const first = await f.m("POST", "/v2/merchant/invoices", invoiceBody(250), key);
    assert.equal(first.status, 500, "the process 'died' before storing the answer");
    assert.equal(crash.armed(), false);
    f.world.ctx.pool = real;
    const committed = await pool.query(`SELECT request_id FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
    assert.equal(committed.rows.length, 1, "the invoice itself committed");
    // Immediately, and again past the 120 s abandonment window that previously re-ran the creation.
    const soon = await f.m("POST", "/v2/merchant/invoices", invoiceBody(250), key);
    f.world.tick(121_000);
    const late = await f.m("POST", "/v2/merchant/invoices", invoiceBody(250), key);
    for (const r of [soon, late]) {
      assert.equal(r.status, 201, r.raw);
      assert.equal(r.json.request.requestId, committed.rows[0].request_id);
    }
    const after = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
    assert.equal(after.rows[0].n, 1, "still exactly one invoice");
  });

  it("after a crash inside the creating transaction, nothing is bound and a retry creates the invoice once", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const real = f.world.ctx.pool;
    // Every insert goes through a transaction client, so fail the client's obligation insert instead.
    const original = real.connect.bind(real);
    let armed = true;
    f.world.ctx.pool = new Proxy(real, {
      get(t, k) {
        if (k === "connect") {
          return async () => {
            const client = await original();
            const query = client.query.bind(client);
            (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
              if (armed && typeof text === "string" && /INSERT INTO v2_settlement_obligations/.test(text)) {
                armed = false;
                return Promise.reject(new Error("simulated crash inside the transaction"));
              }
              return (query as (...a: unknown[]) => unknown)(text, ...rest);
            };
            client.release = ((release) => (...a: unknown[]) => { (client as unknown as { query: unknown }).query = query; return (release as (...x: unknown[]) => void)(...a); })(client.release.bind(client));
            return client;
          };
        }
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as Pool;
    const key = randomUUID();
    assert.equal((await f.m("POST", "/v2/merchant/invoices", invoiceBody(150), key)).status, 500);
    f.world.ctx.pool = real;
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId])).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_payment_requests r WHERE NOT EXISTS (SELECT 1 FROM v2_settlement_obligations o WHERE o.request_id = r.request_id)
      AND r.recipient_wallet = $1`, [f.collection])).rows[0].n, 0, "the request rolled back with its obligation");
    const retry = await f.m("POST", "/v2/merchant/invoices", invoiceBody(150), key);
    assert.equal(retry.status, 201);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId])).rows[0].n, 1);
  });

  it("wallet payment requests: a crash before the stored answer replays the same request", async () => {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const real = world.ctx.pool;
    const crash = failingOnce(real, /^\s*UPDATE v2_idempotency_records SET response_status/);
    world.ctx.pool = crash.pool;
    const key = randomUUID();
    const body = { cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic: "1000000",
      mint: (await import("./v2/world.ts")).USDC, label: "Corner Coffee", expiresInSeconds: 900 };
    assert.equal((await world.call("POST", "/v2/payment-requests", merchant, body, key)).status, 500);
    world.ctx.pool = real;
    world.tick(121_000);
    const retry = await world.call("POST", "/v2/payment-requests", merchant, body, key);
    assert.equal(retry.status, 201, JSON.stringify(retry.json));
    const n = await pool.query(`SELECT count(*)::int AS n FROM v2_payment_requests WHERE recipient_wallet = $1`, [merchant.address]);
    assert.equal(n.rows[0].n, 1);
  });

  it("lets an invoice expire or be prepared, never both, when expiry and preparation race", async () => {
    const outcomes = new Map<string, number>();
    for (let round = 0; round < 10; round += 1) {
      const f = await createFiatWorld(pool, { available: 100_000n });
      const created = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 100, label: "Corner Coffee", expiresInSeconds: 60 });
      assert.equal(created.status, 201);
      const customer = await f.world.wallet(10_000_000n);
      const { intentId, quoteId } = await f.world.checkout(customer, created.json.request.reference);
      // Move the clock to the exact expiry instant and race preparation with the merchant's cancel.
      f.world.tick(60_000 - 1 + (round % 2) * 2);
      const [prepared, cancelled] = await Promise.all([
        f.world.prepare(customer, intentId, quoteId),
        f.m("POST", `/v2/merchant/invoices/${created.json.request.requestId}/cancel`, {}),
      ]);
      assert.equal(f.world.errors.length, 0, JSON.stringify(f.world.errors.map((e) => String(e.error))));
      const reservations = await f.usdReservations(created.json.request.requestId);
      const active = reservations.filter((r) => r.state === "ACTIVE").length;
      const state = (await pool.query(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [created.json.request.requestId])).rows[0].state;
      const key = `prepare ${prepared.status} / cancel ${cancelled.status} / request ${state} / active reservations ${active}`;
      outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      assert.ok(!(prepared.status === 201 && cancelled.status === 200), "an invoice is never both prepared and cancelled");
      if (prepared.status === 201) {
        assert.equal(active, 1);
        parsePreparedTransactionView(prepared.json, customer.address as never);
      } else {
        assert.equal(active, 0, "a refused preparation reserves nothing");
      }
    }
    assert.ok(outcomes.size >= 1);
  });

  it("finalizes one payment once when two reconcilers run at the same moment", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const created = await f.m("POST", "/v2/merchant/invoices", invoiceBody(100));
    const paid = await f.pay(await f.world.wallet(10_000_000n), created.json.request.reference);
    f.world.ledger.finalizeAll();
    const [a, b] = await Promise.all([reconcileOnce(f.world.ctx), reconcileOnce(f.world.ctx)]);
    assert.ok([a.get(paid.attemptId), b.get(paid.attemptId)].includes("FINALIZED"));
    const receipts = await pool.query(`SELECT count(*)::int AS n FROM v2_receipts WHERE intent_id = $1 AND commitment = 'finalized' AND status = 'ACTIVE'`, [paid.intentId]);
    assert.equal(receipts.rows[0].n, 1);
    const paidEvents = await pool.query(`SELECT count(*)::int AS n FROM v2_status_events WHERE stream = 'request' AND subject_id = $1 AND payload->>'state' = 'PAID'`,
      [created.json.request.requestId]);
    assert.equal(paidEvents.rows[0].n, 1);
    const outcomes = await pool.query(`SELECT count(*)::int AS n FROM v2_execution_outcomes WHERE intent_id = $1`, [paid.intentId]);
    assert.ok(outcomes.rows[0].n <= 1);
  });

  /**
   * Opt-in load measurement (M6_LOAD=1): N simultaneous invoice creations over real HTTP (a listening Fastify server,
   * fetch with real sockets) against PostgreSQL, at 10/50/100/500. Writes the numbers to M6_LOAD_OUT when set.
   */
  it("load: simultaneous invoice creation at increasing levels", { skip: process.env.M6_LOAD !== "1" && "set M6_LOAD=1 to measure" }, async () => {
    const levels = (process.env.M6_LOAD_LEVELS ?? "10,50,100,500").split(",").map(Number);
    const report: unknown[] = [];
    for (const level of levels) {
      const f = await createFiatWorld(pool, { available: 10_000_000n, realClock: true });
      f.config.limits = { maxPayoutCents: 450n, maxOutstandingCents: 10_000_000n, maxCumulativeCents: 10_000_000n };
      const address = await f.world.app.listen({ host: "127.0.0.1", port: 0 });
      const waitsBefore = await pool.query(`SELECT COALESCE(sum(xact_commit),0)::text AS commits, COALESCE(sum(xact_rollback),0)::text AS rollbacks, COALESCE(sum(deadlocks),0)::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`);
      const lockWaitSamples: number[] = [];
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          const w = await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
          lockWaitSamples.push(w.rows[0].n);
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      const started = performance.now();
      const results = await Promise.all(Array.from({ length: level }, async () => {
        const t0 = performance.now();
        const response = await fetch(`${address}/v2/merchant/invoices`, {
          method: "POST",
          headers: { origin: "https://pay.example.com", authorization: `Bearer ${f.sessionToken}`, "idempotency-key": randomUUID(), "content-type": "application/json" },
          body: JSON.stringify(invoiceBody(1)),
        });
        const text = await response.text();
        return { status: response.status, ms: performance.now() - t0, body: text };
      }));
      const wallMs = performance.now() - started;
      sampling = false;
      await sampler;
      const waitsAfter = await pool.query(`SELECT COALESCE(sum(xact_commit),0)::text AS commits, COALESCE(sum(xact_rollback),0)::text AS rollbacks, COALESCE(sum(deadlocks),0)::text AS deadlocks FROM pg_stat_database WHERE datname = current_database()`);
      await f.world.app.close();
      const ms = results.map((r) => r.ms).sort((a, b) => a - b);
      const pct = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]! * 10) / 10;
      const statuses: Record<string, number> = {};
      for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      const ids = new Set(results.filter((r) => r.status === 201).map((r) => JSON.parse(r.body).request.requestId));
      const codes = new Set(results.filter((r) => r.status === 201).map((r) => JSON.parse(r.body).request.paymentCode));
      const rows = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId]);
      const entry = {
        level, statuses, failureRate: (level - (statuses["201"] ?? 0)) / level, wallMs: Math.round(wallMs), throughputPerS: Math.round((level / wallMs) * 1000 * 10) / 10,
        latencyMs: { p50: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: pct(1) }, uniqueInvoices: ids.size, uniqueCodes: codes.size, obligationRows: rows.rows[0].n,
        internalErrors: f.world.errors.length, appPoolSize: 40,
        db: {
          commits: Number(waitsAfter.rows[0].commits) - Number(waitsBefore.rows[0].commits),
          rollbacks: Number(waitsAfter.rows[0].rollbacks) - Number(waitsBefore.rows[0].rollbacks),
          deadlocks: Number(waitsAfter.rows[0].deadlocks) - Number(waitsBefore.rows[0].deadlocks),
          lockWaitingBackendsMax: Math.max(0, ...lockWaitSamples), lockWaitSamples: lockWaitSamples.length,
        },
      };
      report.push(entry);
      assert.equal(f.world.errors.length, 0, JSON.stringify(f.world.errors.slice(0, 3).map((e) => String(e.error))));
      assert.equal(statuses["500"] ?? 0, 0);
      assert.equal(ids.size, statuses["201"] ?? 0);
      assert.equal(codes.size, statuses["201"] ?? 0);
      assert.equal(rows.rows[0].n, statuses["201"] ?? 0);
    }
    console.log(JSON.stringify(report));
    if (process.env.M6_LOAD_OUT) await writeFile(process.env.M6_LOAD_OUT, `${JSON.stringify(report, null, 2)}\n`);
  });
});
