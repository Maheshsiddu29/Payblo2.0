import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLUSTER_PROFILES, WRAPPED_SOL_MINT } from "@payblo/shared/v2";
import { CoinGeckoClient, type CoinGeckoConfig, Secret, loadCoinGeckoConfig, marketKeyForMint, redact } from "../src/v2/market/coingecko.ts";

/**
 * The CoinGecko client against a scripted fetch: no network.
 */
const NOW = Date.parse("2026-12-12T10:00:00.000Z");
const KEY = "CG-testkeyvalue0000000000";

/**
 * Builds a client with scripted responses and a manual clock.
 *
 * Inputs:
 *   responses - Responses returned in order (the last repeats).
 *   overrides - Config overrides.
 *
 * Returns:
 *   The client, the recorded calls, logs and sleeps.
 *
 * Errors: None.
 */
function client(responses: (() => Response | Promise<Response>)[], overrides: Partial<CoinGeckoConfig> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  let clock = NOW;
  const config: CoinGeckoConfig = { ...loadCoinGeckoConfig({ COINGECKO_API_KEY: KEY, COINGECKO_API_PLAN: "demo" }), ...overrides };
  const instance = new CoinGeckoClient(config, {
    fetch: (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      const next = responses[Math.min(calls.length - 1, responses.length - 1)]!;
      return next();
    }) as never,
    nowMs: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 1,
    log: (event) => logs.push(JSON.stringify(event)),
  });
  return { instance, calls, logs, sleeps, advance: (ms: number) => { clock += ms; } };
}

const ok = (body: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status: 200, headers });
const prices = (updatedSec = NOW / 1000 - 20) => ok({
  "usd-coin": { usd: 0.999884, last_updated_at: updatedSec },
  solana: { usd: 134.27, last_updated_at: updatedSec },
});

describe("CoinGecko client", () => {
  it("maps only known mints, per cluster", () => {
    assert.equal(marketKeyForMint("solana-mainnet", CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint), "usd-coin");
    assert.equal(marketKeyForMint("solana-devnet", CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint), "usd-coin");
    assert.equal(marketKeyForMint("solana-devnet", CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint), null);
    assert.equal(marketKeyForMint("solana-mainnet", WRAPPED_SOL_MINT), "solana");
    assert.equal(marketKeyForMint("solana-mainnet", "11111111111111111111111111111111"), null);
  });

  it("returns exact decimal prices with observation and fetch timestamps, sending the key only in the header", async () => {
    const c = client([prices()]);
    const result = await c.instance.read(["usd-coin", "solana"], new Date(NOW));
    assert.equal(result.get("usd-coin")?.usdPrice, "0.999884");
    assert.equal(result.get("solana")?.usdPrice, "134.27");
    assert.equal(result.get("solana")?.mint, WRAPPED_SOL_MINT);
    assert.equal(result.get("usd-coin")?.observedAt, new Date(NOW - 20_000).toISOString());
    assert.equal(result.get("usd-coin")?.fetchedAt, new Date(NOW).toISOString());
    assert.equal(result.get("usd-coin")?.stale, false);
    assert.equal(c.calls[0]!.headers["x-cg-demo-api-key"], KEY);
    assert.ok(!c.calls[0]!.url.includes(KEY));
    assert.ok(c.calls[0]!.url.startsWith("https://api.coingecko.com/api/v3/simple/price?ids=solana%2Cusd-coin"));
    assert.ok(c.logs.every((line) => !line.includes(KEY)));
  });

  it("caches within the TTL and coalesces concurrent requests", async () => {
    const c = client([prices()]);
    await Promise.all([1, 2, 3].map(() => c.instance.read(["usd-coin", "solana"], new Date(NOW))));
    assert.equal(c.calls.length, 1);
    c.advance(10_000);
    await c.instance.read(["usd-coin"], new Date(NOW + 10_000));
    assert.equal(c.calls.length, 1, "served from cache");
    c.advance(15_000);
    await c.instance.read(["usd-coin"], new Date(NOW + 25_000));
    assert.equal(c.calls.length, 2, "refetched after the TTL");
  });

  it("marks old and future-dated observations stale", async () => {
    const old = client([prices(NOW / 1000 - 600)]);
    assert.equal((await old.instance.read(["usd-coin"], new Date(NOW))).get("usd-coin")?.stale, true);
    const future = client([prices(NOW / 1000 + 300)]);
    assert.equal((await future.instance.read(["usd-coin"], new Date(NOW))).get("usd-coin")?.stale, true);
  });

  it("retries 429 and 5xx with bounded backoff, honouring Retry-After, and gives up after the attempt limit", async () => {
    const c = client([() => new Response("", { status: 429, headers: { "retry-after": "2" } }), () => new Response("", { status: 503 }), prices()]);
    const result = await c.instance.read(["usd-coin"], new Date(NOW));
    assert.equal(result.get("usd-coin")?.usdPrice, "0.999884");
    assert.equal(c.calls.length, 3);
    assert.deepEqual(c.sleeps, [2000, 500]);
    const failing = client([() => new Response("", { status: 500 })]);
    assert.equal((await failing.instance.read(["usd-coin"], new Date(NOW))).size, 0);
    assert.equal(failing.calls.length, 3);
    const longWait = client([() => new Response("", { status: 429, headers: { "retry-after": "60" } })]);
    assert.equal((await longWait.instance.read(["usd-coin"], new Date(NOW))).size, 0);
    assert.equal(longWait.calls.length, 1, "a long Retry-After is not waited for");
  });

  it("does not retry authentication failures or malformed bodies, and times out", async () => {
    const auth = client([() => new Response("", { status: 401 })]);
    assert.equal((await auth.instance.read(["usd-coin"], new Date(NOW))).size, 0);
    assert.equal(auth.calls.length, 1);
    assert.equal(auth.instance.health().lastFailure?.kind, "AUTH");
    const malformed = client([() => new Response("not json", { status: 200 })]);
    assert.equal((await malformed.instance.read(["usd-coin"], new Date(NOW))).size, 0);
    assert.equal(malformed.calls.length, 1);
    const slow = client([() => new Promise<Response>(() => undefined)], { timeoutMs: 20, maxAttempts: 2 });
    assert.equal((await slow.instance.read(["usd-coin"], new Date(NOW))).size, 0);
    assert.equal(slow.instance.health().lastFailure?.kind, "TIMEOUT");
  });

  it("never prices a missing or malformed entry", async () => {
    const c = client([ok({ "usd-coin": { usd: "0.99", last_updated_at: NOW / 1000 }, solana: { usd: -1, last_updated_at: NOW / 1000 } })]);
    assert.equal((await c.instance.read(["usd-coin", "solana", "unknown"], new Date(NOW))).size, 0);
  });

  it("enforces the per-minute rate limit and the daily budget without blocking", async () => {
    const limited = client([prices()], { requestsPerMinute: 1, cacheTtlMs: 0 });
    await limited.instance.read(["usd-coin"], new Date(NOW));
    await limited.instance.read(["solana"], new Date(NOW));
    assert.equal(limited.calls.length, 1);
    assert.equal(limited.instance.health().lastFailure?.kind, "RATE_LIMITED_LOCALLY");
    limited.advance(60_000);
    await limited.instance.read(["solana"], new Date(NOW + 60_000));
    assert.equal(limited.calls.length, 2);
    const budget = client([prices()], { dailyBudget: 1, cacheTtlMs: 0 });
    await budget.instance.read(["usd-coin"], new Date(NOW));
    await budget.instance.read(["usd-coin"], new Date(NOW));
    assert.equal(budget.calls.length, 1);
    assert.equal(budget.instance.health().lastFailure?.kind, "BUDGET_EXHAUSTED");
  });

  it("reads token prices by contract on the documented endpoint", async () => {
    const mint = CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint;
    const c = client([ok({ [mint]: { usd: 1.0001, last_updated_at: NOW / 1000 - 5 } })], { plan: "pro" });
    const result = await c.instance.readTokenPrices([mint], new Date(NOW));
    assert.equal(result.get(`solana:${mint}`)?.usdPrice, "1.0001");
    assert.ok(c.calls[0]!.url.startsWith("https://pro-api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses="));
    assert.equal(c.calls[0]!.headers["x-cg-pro-api-key"], KEY);
  });

  it("keeps the key out of strings, JSON and logs", () => {
    const secret = new Secret(KEY);
    assert.equal(String(secret), "[redacted]");
    assert.equal(JSON.stringify({ secret }), '{"secret":"[redacted]"}');
    assert.ok(!redact(`failed for ${KEY} at ?x_cg_pro_api_key=${KEY}`, secret).includes(KEY));
    assert.throws(() => loadCoinGeckoConfig({ COINGECKO_API_KEY: KEY }), /COINGECKO_API_PLAN/);
    assert.equal(loadCoinGeckoConfig({}).plan, "public");
  });
});
