import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RapydError } from "../src/providers/rapyd.ts";
import { ProviderRateLimiter, isCreateCall, rateLimitOptionsFrom, rateLimitedTransport } from "../src/v2/settlement/rate-limit.ts";

/** P0-3: the provider request budget. Pure and deterministic: an injected clock, no network. */
describe("provider request budget", () => {
  const clocked = (options: ConstructorParameters<typeof ProviderRateLimiter>[0] = {}) => {
    const t = { now: 0 };
    const limiter = new ProviderRateLimiter({ nowMs: () => t.now, sleep: async (ms) => { t.now += ms; }, random: () => 0.5, ...options });
    return { t, limiter };
  };

  it("keeps a reserve for payouts that the background class can never use, and refuses background without waiting", async () => {
    const { limiter } = clocked({ budget: 5, windowMs: 1_000, reserve: 2 });
    for (let i = 0; i < 3; i += 1) await limiter.withPriority("background", () => limiter.acquire());
    await assert.rejects(limiter.withPriority("background", () => limiter.acquire()), (e: RapydError) => e.code === "PROVIDER_RATE_LIMITED" && e.kind === "unavailable");
    await limiter.acquire("payout");
    await limiter.acquire("payout");
    assert.equal(limiter.stats().used, 5);
  });

  it("makes a payout call wait for the window when it fits within maxWaitMs, and refuses it otherwise", async () => {
    const { t, limiter } = clocked({ budget: 2, windowMs: 1_000, reserve: 0, maxWaitMs: 2_000 });
    await limiter.acquire("payout");
    await limiter.acquire("payout");
    const waited = await limiter.acquire("payout");
    assert.equal(waited, 1_000);
    assert.equal(t.now, 1_000);
    const tight = clocked({ budget: 1, windowMs: 10_000, reserve: 0, maxWaitMs: 500 }).limiter;
    await tight.acquire("payout");
    await assert.rejects(tight.acquire("payout"), /budget exhausted/);
    assert.equal(tight.stats().refused, 1);
  });

  it("pauses every class for Retry-After on a 429, and backs off exponentially with jitter without one", async () => {
    const { t, limiter } = clocked({ budget: 100, windowMs: 1_000, reserve: 0, maxWaitMs: 60_000, backoffBaseMs: 1_000, backoffCapMs: 8_000 });
    limiter.observe(429, "3");
    assert.equal(limiter.stats().pausedForMs, 3_000);
    await limiter.acquire("payout");
    assert.equal(t.now, 3_000);
    limiter.observe(429, null); // consecutive 2: up to 2,000 ms, jitter 0.5
    assert.equal(limiter.stats().pausedForMs, 1_000);
    t.now += 1_000;
    limiter.observe(429, null); // consecutive 3: up to 4,000 ms
    assert.equal(limiter.stats().pausedForMs, 2_000);
    limiter.observe(200, null);
    t.now += 2_000;
    limiter.observe(429, null); // reset: up to 1,000 ms
    assert.equal(limiter.stats().pausedForMs, 500);
    assert.equal(limiter.stats().rateLimited, 4);
  });

  it("lets the reserved create through without waiting, and never refuses an unreserved create", async () => {
    const { limiter } = clocked({ budget: 1, windowMs: 1_000, reserve: 0, maxWaitMs: 0 });
    const calls: string[] = [];
    const fetchFake = (async (input: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    const transport = rateLimitedTransport(limiter, fetchFake);
    await limiter.reserveCreate(0);
    await transport("https://sandboxapi.rapyd.net/v1/payouts", { method: "POST" });
    await assert.rejects(transport("https://sandboxapi.rapyd.net/v1/payouts?merchant_reference_id=x", { method: "GET" }), /budget exhausted/);
    await transport("https://sandboxapi.rapyd.net/v1/payouts", { method: "POST" }); // waits for the window instead of refusing
    assert.deepEqual(calls, ["POST /v1/payouts", "POST /v1/payouts"]);
    assert.equal(isCreateCall("https://x/v1/payouts/complete/payout_1/4.50", "POST"), false);
    assert.equal(isCreateCall("https://x/v1/payouts", "GET"), false);
  });

  it("observes a provider 429 through the transport and returns the response unchanged for the caller to classify", async () => {
    const { limiter } = clocked({ budget: 10, windowMs: 1_000, reserve: 0 });
    const transport = rateLimitedTransport(limiter, (async () => new Response("{}", { status: 429, headers: { "retry-after": "7" } })) as unknown as typeof fetch);
    const response = await transport("https://sandboxapi.rapyd.net/v1/payouts/payout_1", { method: "GET" });
    assert.equal(response.status, 429);
    assert.equal(limiter.stats().pausedForMs, 7_000);
  });

  it("reads its settings from the environment and rejects nonsense", () => {
    assert.deepEqual(rateLimitOptionsFrom({}), { budget: undefined, windowMs: undefined, reserve: undefined });
    assert.deepEqual(rateLimitOptionsFrom({ V2_RAPYD_RATE_BUDGET: "1800" }).budget, 1800);
    assert.throws(() => rateLimitOptionsFrom({ V2_RAPYD_RATE_BUDGET: "-1" }), /positive integer/);
  });
});
