import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createPool, runMigrations } from "../src/db.ts";
import { RapydError } from "../src/providers/rapyd.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { createPayoutDispatcher } from "../src/v2/settlement/dispatcher.ts";
import { settleOnce } from "../src/v2/settlement/payouts.ts";
import { PgSharedBudget, ProviderRateLimiter } from "../src/v2/settlement/rate-limit.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";

/**
 * M6.5: fiat settlement reliability faults not covered by v2-settlement.test.ts (which already covers lost wake-ups,
 * lost create responses, crashes once the provider executed, duplicate workers and dispatchers, webhook
 * authentication, duplicates and ordering, budget refusal, insufficient liquidity and reservations kept while a payout
 * is unresolved). In-memory provider; no sandbox or real payout is created.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the fiat reliability suite cannot run" : false;

let pool: Pool;
let schema: string;

/** Wraps pool.connect so the first client statement matching `pattern` fails, as a crash at that statement would. */
function crashOnClientStatement(target: Pool, pattern: RegExp): { pool: Pool; fired: () => boolean } {
  let armed = true;
  const connect = target.connect.bind(target);
  const proxy = new Proxy(target, {
    get(t, key) {
      if (key === "connect") {
        return async () => {
          const client = await connect() as PoolClient;
          const query = client.query.bind(client);
          (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) => {
            if (armed && typeof text === "string" && pattern.test(text)) {
              armed = false;
              return Promise.reject(new Error("simulated crash before the durable commit"));
            }
            return (query as (...a: unknown[]) => unknown)(text, ...rest);
          };
          const release = client.release.bind(client);
          client.release = ((...a: unknown[]) => {
            (client as unknown as { query: unknown }).query = query;
            return (release as (...x: unknown[]) => void)(...a);
          }) as PoolClient["release"];
          return client;
        };
      }
      const value = Reflect.get(t, key, t);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return { pool: proxy, fired: () => !armed };
}

describe("v2 fiat settlement reliability (M6.5)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6f_${randomBytes(6).toString("hex")}`;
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

  it("shares one provider budget across instances: two limiters never spend more than one window between them", async () => {
    await pool.query(`DELETE FROM v2_provider_request_slots WHERE provider = 'rapyd' AND environment = 'SANDBOX'`);
    await pool.query(`DELETE FROM v2_provider_budget_state WHERE provider = 'rapyd' AND environment = 'SANDBOX'`);
    const instances = ["api-1", "worker-1"].map((id) => {
      const limiter = new ProviderRateLimiter({ budget: 10, windowMs: 60_000, reserve: 3 });
      limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", id));
      return limiter;
    });
    // Each instance alone would allow 10 payout calls (7 background). Together: 10 in all.
    const attempts = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => instances[i % 2]!.acquire("payout", 0)));
    const granted = attempts.filter((a) => a.status === "fulfilled").length;
    assert.equal(granted, 10, "one shared window");
    for (const refused of attempts.filter((a) => a.status === "rejected")) {
      assert.ok((refused as PromiseRejectedResult).reason instanceof RapydError);
      assert.equal(((refused as PromiseRejectedResult).reason as RapydError).code, "PROVIDER_RATE_LIMITED");
    }
    const byInstance = (await pool.query(`SELECT instance_id, count(*)::int AS n FROM v2_provider_request_slots WHERE provider = 'rapyd' GROUP BY 1 ORDER BY 1`)).rows;
    assert.equal(byInstance.reduce((sum, r) => sum + r.n, 0), 10);
    // Background work never takes the payout reserve, from any instance (fresh processes over an empty window: each
    // process's local window only ever holds a subset of the shared one, so it is cleared with it here).
    await pool.query(`DELETE FROM v2_provider_request_slots`);
    const fresh = ["api-2", "worker-2"].map((id) => {
      const limiter = new ProviderRateLimiter({ budget: 10, windowMs: 60_000, reserve: 3 });
      limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", id));
      return limiter;
    });
    const background = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => fresh[i % 2]!.acquire("background", 0)));
    assert.equal(background.filter((a) => a.status === "fulfilled").length, 7);
    assert.equal((await Promise.allSettled([fresh[0]!.acquire("payout", 0)]))[0]!.status, "fulfilled", "the reserve is still there for a payout");
  });

  it("pauses every instance after one instance sees HTTP 429 with Retry-After", async () => {
    await pool.query(`DELETE FROM v2_provider_request_slots`);
    await pool.query(`DELETE FROM v2_provider_budget_state`);
    const [a, b] = ["api-1", "worker-1"].map((id) => {
      const limiter = new ProviderRateLimiter({ budget: 50, windowMs: 60_000, reserve: 5 });
      limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", id));
      return limiter;
    });
    a!.observe(429, "30");
    // The shared pause is written asynchronously; wait for it.
    for (let i = 0; i < 50; i += 1) {
      if ((await pool.query(`SELECT 1 FROM v2_provider_budget_state WHERE paused_until > clock_timestamp()`)).rowCount === 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await assert.rejects(b!.acquire("payout", 0), (e: unknown) => e instanceof RapydError && e.code === "PROVIDER_RATE_LIMITED", "the other instance is paused too");
    const state = (await pool.query(`SELECT consecutive_429, EXTRACT(EPOCH FROM (paused_until - clock_timestamp()))::int AS left_s FROM v2_provider_budget_state`)).rows[0];
    assert.equal(state.consecutive_429, 1);
    assert.ok(state.left_s > 25 && state.left_s <= 30, `Retry-After honoured (${state.left_s} s left)`);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_provider_request_slots`)).rows[0].n, 0, "nothing was sent while paused");
  });

  it("after a crash before the finalized collection commits: no payout, no wake-up; the next pass commits once and pays once", async () => {
    const f = await createFiatWorld(pool, { execution: true });
    const dispatcher = createPayoutDispatcher(f.world.ctx);
    const wakes: string[] = [];
    const created = await f.invoice(450);
    const paid = await f.pay(await f.world.wallet(10_000_000n), created.request.reference);
    assert.equal((await reconcileOnce(f.world.ctx)).get(paid.attemptId), "CONFIRMED");
    f.world.ledger.finalizeAll();
    const real = f.world.ctx.pool;
    const crash = crashOnClientStatement(real, /INSERT INTO v2_receipts/);
    f.world.ctx.pool = crash.pool;
    const first = await reconcileOnce(f.world.ctx);
    f.world.ctx.pool = real;
    assert.ok(crash.fired());
    assert.notEqual(first.get(paid.attemptId), "FINALIZED");
    // Nothing durable says "paid", so nothing may move money.
    const finalized = await pool.query(`SELECT count(*)::int AS n FROM v2_receipts WHERE intent_id = $1 AND commitment = 'finalized'`, [paid.intentId]);
    assert.equal(finalized.rows[0].n, 0);
    assert.equal((await settleOnce(f.world.ctx))?.size ?? 0, 0);
    assert.equal((await f.payoutRow(created.request.requestId)).length, 0);
    assert.equal(f.rapyd.creates, 0);
    // The restarted pass commits the receipt; the committed status event is what wakes dispatch.
    assert.equal((await reconcileOnce(f.world.ctx)).get(paid.attemptId), "FINALIZED");
    wakes.push(created.request.requestId);
    await dispatcher.wake(created.request.requestId);
    await settleOnce(f.world.ctx);
    const payouts = await f.payoutRow(created.request.requestId);
    assert.equal(payouts.length, 1);
    assert.equal(f.rapyd.creates, 1, "exactly one create");
  });

  it("keeps a payout and its reservation unchanged while the provider cannot be read, and resumes when it can", async () => {
    const f = await createFiatWorld(pool, { execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    const [accepted] = await f.payoutRow(created.request.requestId);
    assert.equal(accepted.state, "PAYOUT_ACCEPTED");
    assert.equal(f.rapyd.creates, 1);
    // Provider outage during reconciliation.
    const outage = async () => { throw new RapydError("unavailable", "provider down"); };
    const saved = { getPayout: f.rapyd.getPayout, findByReference: f.rapyd.findByReference, listRecentPayouts: f.rapyd.listRecentPayouts, readWalletUsd: f.rapyd.readWalletUsd };
    Object.assign(f.rapyd, { getPayout: outage, findByReference: outage, listRecentPayouts: outage, readWalletUsd: outage });
    f.world.tick(60_000);
    for (let i = 0; i < 3; i += 1) await settleOnce(f.world.ctx).catch(() => undefined);
    const [during] = await f.payoutRow(created.request.requestId);
    assert.equal(during.state, "PAYOUT_ACCEPTED", "no state is invented from an unreadable provider");
    assert.equal(during.submit_count, 1);
    assert.deepEqual((await f.usdReservations(created.request.requestId)).map((r) => r.state), ["ACTIVE"], "reserved USD is not released while the payout is unresolved");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_receipts s JOIN v2_usd_payouts p ON p.payout_id = s.payout_id
      WHERE p.payout_id = $1`, [accepted.payout_id])).rows[0].n, 0, "no completed status without provider evidence");
    // The provider is back and reports completion: then, and only then, the payout completes.
    Object.assign(f.rapyd, saved);
    f.rapyd.setStatus(f.rapyd.onlyPayout().id, "Completed", true);
    await settleOnce(f.world.ctx);
    const [after] = await f.payoutRow(created.request.requestId);
    assert.equal(after.state, "SANDBOX_COMPLETED");
    assert.equal(f.rapyd.creates, 1, "still one create");
    assert.deepEqual((await f.usdReservations(created.request.requestId)).map((r) => r.state), ["SETTLED"]);
  });
});
