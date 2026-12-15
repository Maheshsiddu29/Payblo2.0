import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import type { Pool, PoolClient } from "pg";
import { parseApiErrorBody } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileRepayments } from "../src/v2/lending-positions.ts";
import { redactSecrets, registerEnvironmentSecrets, serializeError } from "../src/v2/redact.ts";
import { PgSharedBudget, ProviderRateLimiter } from "../src/v2/settlement/rate-limit.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { createLendingWorld } from "./v2/lending-world.ts";
import { USDC, type Wallet } from "./v2/world.ts";

/**
 * M6.1-F: harder regressions for the M6 defects — process death inside invoice creation, concurrent key reuse with
 * different payloads, real multi-process budget sharing and restart recovery, bounded history scans, racing repayment
 * readers, and redaction of every credential the server loads.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the M6 regression suite cannot run" : false;
let pool: Pool;
let schema: string;
const run = promisify(execFile);

describe("M6.1 regressions", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6x_${randomBytes(6).toString("hex")}`;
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

  it("process death inside invoice creation: the server connection is killed mid-transaction; nothing persists; the retry creates once", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const real = f.world.ctx.pool;
    const connect = real.connect.bind(real);
    let armed = true;
    f.world.ctx.pool = new Proxy(real, {
      get(t, k) {
        if (k === "connect") {
          return async () => {
            const client = await connect() as PoolClient;
            const query = client.query.bind(client);
            (client as unknown as { query: unknown }).query = async (text: unknown, ...rest: unknown[]) => {
              const result = await (query as (...a: unknown[]) => Promise<unknown>)(text, ...rest);
              if (armed && typeof text === "string" && /INSERT INTO v2_settlement_obligations/.test(text)) {
                armed = false;
                // The database server ends this session before COMMIT, as when the API process dies.
                await pool.query(`SELECT pg_terminate_backend($1)`, [(await (query as (s: string) => Promise<{ rows: { pid: number }[] }>)("SELECT pg_backend_pid() AS pid")).rows[0]!.pid]).catch(() => undefined);
              }
              return result;
            };
            client.on("error", () => undefined);
            return client;
          };
        }
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as Pool;
    const key = randomUUID();
    const first = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 120, label: "Corner Coffee", expiresInSeconds: 900 }, key);
    f.world.ctx.pool = real;
    assert.ok(first.status >= 500, `the dying request did not succeed (${first.status})`);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId])).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_payment_requests WHERE recipient_wallet = $1 AND price_amount_minor = 120`, [f.collection])).rows[0].n, 0);
    const retry = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 120, label: "Corner Coffee", expiresInSeconds: 900 }, key);
    assert.equal(retry.status, 201, retry.raw);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId])).rows[0].n, 1);
  });

  it("concurrent reuse of one key with different payloads creates at most one invoice and never mixes terms", async () => {
    const f = await createFiatWorld(pool, { available: 100_000n });
    const key = randomUUID();
    const amounts = [101, 102, 103, 104, 105, 106];
    const results = await Promise.all(amounts.map((amountMinor) => f.m("POST", "/v2/merchant/invoices", { amountMinor, label: "Corner Coffee", expiresInSeconds: 900 }, key)));
    assert.equal(f.world.errors.length, 0);
    const created = results.filter((r) => r.status === 201);
    assert.ok(created.length <= 1);
    for (const r of results.filter((x) => x.status !== 201)) assert.ok(["IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_IN_PROGRESS"].includes(parseApiErrorBody(r.json).code), r.raw);
    const rows = (await pool.query(`SELECT usd_amount_cents::int AS c FROM v2_settlement_obligations WHERE merchant_id = $1`, [f.merchantId])).rows;
    assert.ok(rows.length <= 1);
    if (created.length === 1) assert.equal(String(rows[0].c), String(Number(created[0]!.json.request.amountAtomic) / 10_000), "the stored terms are the winner's");
    // After the race the key is bound to exactly one body: every other body is refused for good.
    const winner = created[0]?.json.request.amountAtomic;
    for (const amountMinor of amounts) {
      const again = await f.m("POST", "/v2/merchant/invoices", { amountMinor, label: "Corner Coffee", expiresInSeconds: 900 }, key);
      if (winner !== undefined && String(amountMinor * 10_000) === winner) assert.equal(again.status, 201);
      else assert.ok([422, 409].includes(again.status));
    }
  });

  it("two operating-system processes share one provider budget, and a restarted process inherits the spent window and the pause", async () => {
    await pool.query(`DELETE FROM v2_provider_request_slots`);
    await pool.query(`DELETE FROM v2_provider_budget_state`);
    const dir = await mkdtemp(join(tmpdir(), "payblo-budget-"));
    const script = join(dir, "acquire.ts");
    await writeFile(script, `
      import { createPool } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "db.ts"))};
      import { PgSharedBudget, ProviderRateLimiter } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "v2", "settlement", "rate-limit.ts"))};
      const pool = createPool(process.env.URL!, 4, process.env.SCHEMA!);
      const limiter = new ProviderRateLimiter({ budget: 12, windowMs: 60_000, reserve: 2 });
      limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", "proc-" + process.pid));
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => limiter.acquire("payout", 0)));
      console.log(JSON.stringify({ granted: results.filter((r) => r.status === "fulfilled").length }));
      await pool.end();
    `);
    const env = { ...process.env, URL: TEST_DATABASE_URL, SCHEMA: schema };
    const [a, b] = await Promise.all([run(process.execPath, [script], { env }), run(process.execPath, [script], { env })]);
    const granted = JSON.parse(a.stdout).granted + JSON.parse(b.stdout).granted;
    assert.equal(granted, 12, `two processes together get one window (${a.stdout.trim()} + ${b.stdout.trim()})`);
    const instances = (await pool.query(`SELECT count(DISTINCT instance_id)::int AS n FROM v2_provider_request_slots`)).rows[0].n;
    assert.equal(instances, 2);
    // A "restarted" process (fresh limiter, empty local window) still sees the spent window.
    const restarted = new ProviderRateLimiter({ budget: 12, windowMs: 60_000, reserve: 2 });
    restarted.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", "restarted"));
    await assert.rejects(restarted.acquire("payout", 0), /budget exhausted/);
    // And a 429 pause recorded before the restart still binds after it.
    await pool.query(`DELETE FROM v2_provider_request_slots`);
    const before429 = new ProviderRateLimiter({ budget: 12, windowMs: 60_000, reserve: 2 });
    before429.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", "before-restart"));
    before429.observe(429, "20");
    for (let i = 0; i < 50 && (await pool.query(`SELECT 1 FROM v2_provider_budget_state WHERE paused_until > clock_timestamp()`)).rowCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const after429 = new ProviderRateLimiter({ budget: 12, windowMs: 60_000, reserve: 2 });
    after429.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", "after-restart"));
    await assert.rejects(after429.acquire("payout", 0), /budget exhausted/, "the pause survives the restart");
    await pool.query(`DELETE FROM v2_provider_budget_state`);
    assert.equal((await after429.acquire("payout", 0)) >= 0, true, "and lifts with it");
  });

  it("never expires an unsigned repayment when the wallet's history cannot be read in full (scan bound reached)", async () => {
    const c = await createLendingWorld(pool);
    const payer: Wallet = await c.customer();
    await c.pay(payer);
    c.world.ledger.setToken(await associatedTokenAccount(payer.address, USDC), payer.address, USDC, 6_000_000n);
    const prepared = await c.world.call("POST", `/v2/lending/positions/1/${c.firstId}/repay`, payer, {});
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    c.world.ledger.advance(200n);
    // Every verifier reports an endless history of unrelated, unreadable signatures newer than the preparation.
    for (const rpc of c.world.ctx.verifierRpcs) {
      (rpc as unknown as { getSignaturesForAddress: unknown }).getSignaturesForAddress = async () =>
        ({ signatures: Array.from({ length: 100 }, () => randomBytes(32).toString("hex")), blockTimes: Array.from({ length: 100 }, () => null), contextSlot: null });
      (rpc as unknown as { getTransaction: unknown }).getTransaction = async () => null;
    }
    const states = await reconcileRepayments(c.world.ctx);
    assert.equal(states.get(prepared.json.operationId), "PREPARED", "nothing concluded without a complete scan");
    const row = (await pool.query(`SELECT state, expired_reason FROM v2_lend_operations WHERE operation_id = $1`, [prepared.json.operationId])).rows[0];
    assert.deepEqual(row, { state: "PREPARED", expired_reason: null });
  });

  it("keeps one forward history when status reads, the background sweep and a retried submit race", async () => {
    const c = await createLendingWorld(pool);
    const payer: Wallet = await c.customer();
    await c.pay(payer);
    c.world.ledger.setToken(await associatedTokenAccount(payer.address, USDC), payer.address, USDC, 6_000_000n);
    const prepared = await c.world.call("POST", `/v2/lending/positions/1/${c.firstId}/repay`, payer, {});
    const signed = await c.world.sign(payer, prepared.json.transaction);
    const submit = () => c.world.call("POST", `/v2/lending/repayments/${prepared.json.operationId}/submit`, payer, { signedTransaction: signed });
    const sentBefore = c.world.ledger.sent.length;
    const first = await submit();
    assert.equal(first.status, 202);
    c.world.ledger.finalizeAll();
    const read = () => c.world.call("GET", `/v2/lending/repayments/${prepared.json.operationId}`, payer, undefined, null);
    await Promise.all([read(), read(), reconcileRepayments(c.world.ctx), submit(), read(), reconcileRepayments(c.world.ctx), submit()]);
    const events = (await pool.query(`SELECT version, payload->>'state' AS state FROM v2_status_events WHERE stream = 'lend_operation' AND subject_id = $1 ORDER BY version`,
      [prepared.json.operationId])).rows;
    const order = ["PREPARED", "SUBMITTED", "CONFIRMED", "FINALIZED"];
    const idx = events.map((e) => order.indexOf(e.state));
    assert.deepEqual(idx, [...idx].sort((x, y) => x - y), JSON.stringify(events));
    assert.equal(events.filter((e) => e.state === "FINALIZED").length, 1);
    assert.equal(new Set(events.map((e) => e.version)).size, events.length);
    // Whatever raced, only the one recorded signature was ever broadcast.
    assert.deepEqual([...new Set(c.world.ledger.sent.slice(sentBefore))], [first.json.signature]);
  });

  it("redacts every credential the server loads from its environment, wherever it appears", () => {
    const secrets = {
      TYPESAFE_API_KEY: `ts_${randomBytes(40).toString("base64url")}`,
      RAPYD_SECRET_KEY: `rsk_${randomBytes(40).toString("hex")}`,
      RAPYD_ACCESS_KEY: `rak_${randomBytes(12).toString("hex")}`,
      V2_PROXY_TOKEN: randomBytes(32).toString("hex"),
      COINGECKO_API_KEY: `CG-${randomBytes(12).toString("hex")}`,
      DATABASE_URL: `postgresql://payblo_v2:${randomBytes(18).toString("hex")}@db.internal:5432/payblo_v2?sslmode=verify-full`,
      V2_RPC_URLS: `https://api.devnet.solana.com,https://devnet.helius-rpc.com/?api-key=${randomUUID()}`,
    };
    registerEnvironmentSecrets(secrets as NodeJS.ProcessEnv);
    const password = new URL(secrets.DATABASE_URL).password;
    const helius = new URL(secrets.V2_RPC_URLS.split(",")[1]!).searchParams.get("api-key")!;
    const text = `rapyd said: bad signature for ${secrets.RAPYD_ACCESS_KEY}/${secrets.RAPYD_SECRET_KEY}; jev key ${secrets.TYPESAFE_API_KEY}; proxy ${secrets.V2_PROXY_TOKEN}; `
      + `cg ${secrets.COINGECKO_API_KEY}; db password ${password}; helius ${helius}`;
    const out = redactSecrets(text);
    for (const value of [secrets.RAPYD_ACCESS_KEY, secrets.RAPYD_SECRET_KEY, secrets.TYPESAFE_API_KEY, secrets.V2_PROXY_TOKEN, secrets.COINGECKO_API_KEY, password, helius]) {
      assert.ok(!out.includes(value), `${value.slice(0, 4)}… survived`);
    }
    const nested = JSON.stringify(serializeError(new Error("outer", { cause: new Error(text) })));
    assert.ok(!nested.includes(secrets.RAPYD_SECRET_KEY) && !nested.includes(helius));
  });
});
