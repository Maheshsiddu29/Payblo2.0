import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { type ReferencePrice, WRAPPED_SOL_MINT, parseApiErrorBody, parseQuoteSet } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { DEFAULT_CONVERSION_CONFIG } from "../src/v2/conversion.ts";
import type { JevTransport } from "../src/intelligence/jev.ts";
import type { PriceSource } from "../src/v2/market/coingecko.ts";
import type { SmartFundingConfig } from "../src/v2/smart-funding.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * M6.2.5 execution price protection end to end: quote, recommendation, JEV, prepare, over PostgreSQL with the in-memory
 * ledger and Jupiter. The fake executes at 57 USDC per SOL (minus 50 bps slippage tolerance for the minimum); the
 * CoinGecko reference is set per test to place the deviation where each case needs it.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the price protection suite cannot run" : false;
const BOTH = { eligibleFundingMints: [USDC, WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };
const SOL_ONLY = { eligibleFundingMints: [WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };

let pool: Pool;
let schema: string;

/** A CoinGecko stand-in: each read takes the next SOL price in the list (the last one repeats). */
function referencePrices(sol: (string | null)[], options: { usdc?: string | null; ageSeconds?: number } = {}): PriceSource & { reads: number } {
  const source = {
    reads: 0,
    async read(keys: readonly string[], now: Date) {
      const solPrice = sol[Math.min(source.reads, sol.length - 1)] ?? null;
      source.reads += 1;
      const age = options.ageSeconds ?? 20;
      const map = new Map<string, ReferencePrice>();
      const observedAt = new Date(now.getTime() - age * 1000).toISOString();
      const entries: Record<string, string | null> = { "usd-coin": options.usdc === undefined ? "1" : options.usdc, solana: solPrice };
      for (const key of keys) {
        const price = entries[key];
        if (price === null || price === undefined) continue;
        map.set(key, { source: "coingecko", assetKey: key, mint: null, usdPrice: price as never, observedAt: observedAt as never, fetchedAt: now.toISOString() as never,
          stale: age > 120 });
      }
      return map;
    },
  };
  return source;
}

/** A TypeSafe stand-in that always picks the conversion option when it is offered. */
function jevPreferringConversion() {
  const calls: { options: string[] }[] = [];
  const transport: JevTransport = async (request) => {
    const body = JSON.parse(request.body);
    const ids = Object.keys(body.questions.funding.criteria).filter((k: string) => k !== "ABSTAIN");
    calls.push({ options: ids });
    const conversion = ids.find((id) => JSON.stringify(body.state).includes(`"${id}"`) && JSON.stringify(body.state[id] ?? body.state.options?.[id] ?? "").includes("JUPITER"))
      ?? ids[ids.length - 1]!;
    return { status: 200, body: JSON.stringify({ model: "jev-test", usage: { input_tokens: 1, output_tokens: 1 },
      answers: { funding: { type: "choice", choice: conversion, confidence: 0.99, probabilities: Object.fromEntries([...ids, "ABSTAIN"].map((id) => [id, id === conversion ? 0.99 : 0.001])) } } }) };
  };
  return { transport, calls };
}

async function ppWorld(sol: (string | null)[], options: { usdc?: string | null; ageSeconds?: number; jev?: ReturnType<typeof jevPreferringConversion> } = {}) {
  const world = await new World(pool).init();
  world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: true };
  const jupiter = new FakeJupiter(world.ledger);
  world.ctx.jupiter = jupiter;
  const source = referencePrices(sol, options);
  world.ctx.prices = source;
  if (options.jev !== undefined) {
    (world.ctx as { smartFunding?: SmartFundingConfig }).smartFunding = { enabled: true, maxCostPremiumBps: 10_000n, transport: options.jev.transport,
      jev: { enabled: true, apiKey: "test-key", model: "jev-test", timeoutMs: 2_000, endpoint: "https://jev.invalid/v1/systemone" } };
  }
  const merchant = await world.wallet(0n);
  const quoteFor = async (payer: Wallet, preferences: Record<string, unknown> = SOL_ONLY) => {
    const invoice = await world.invoice(merchant);
    const intent = await world.call("POST", "/v2/payment-intents", payer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: invoice.reference }, fundingPreferences: preferences });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    const response = await world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, payer, {});
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const set = parseQuoteSet(response.json);
    return { intentId: intent.json.intentId as string, set, conversion: set.quotes.find((q) => q.route === "JUPITER_V2_EXACT_IN")!,
      direct: set.quotes.find((q) => q.route === "DIRECT") ?? null };
  };
  const prepare = (payer: Wallet, intentId: string, quoteId: string, accept?: unknown) =>
    world.call("POST", `/v2/payment-intents/${intentId}/prepare`, payer, { quoteId, payerWallet: payer.address, ...(accept === undefined ? {} : { acceptPriceDeviation: accept }) });
  return { world, jupiter, source, quoteFor, prepare };
}

describe("v2 execution price protection (M6.2.5)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_pp_${randomBytes(6).toString("hex")}`;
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

  /**
   * Checks that a failed preparation recorded no attempt, reservation or changed debit.
   *
   * Inputs: intentId - The intent under test.
   *
   * Returns: Nothing.
   *
   * Errors: AssertionError if a preparation side effect escaped.
   */
  async function assertUnprepared(intentId: string) {
    const result = await pool.query(
      "SELECT state, selected_quote_id, customer_debit_atomic, attempt_count, " +
      "(SELECT count(*)::int FROM v2_transactions WHERE intent_id = $1) AS transactions, " +
      "(SELECT count(*)::int FROM v2_request_reservations WHERE intent_id = $1) AS reservations " +
      "FROM v2_payment_intents WHERE intent_id = $1", [intentId]);
    assert.deepEqual(result.rows[0], { state: "QUOTED", selected_quote_id: null, customer_debit_atomic: null, attempt_count: 0,
      transactions: 0, reservations: 0 });
  }

  it("normal agreement: ELIGIBLE, stored with its digest, recommended, prepared", async () => {
    const w = await ppWorld(["57.1"]);
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const { intentId, set, conversion } = await w.quoteFor(payer);
    const p = conversion.priceProtection!;
    assert.equal(p.decision, "ELIGIBLE");
    assert.ok(p.deviation.expectedAdverseBps! >= 17 && p.deviation.expectedAdverseBps! <= 19, String(p.deviation.expectedAdverseBps));
    assert.ok(p.deviation.worstCaseAdverseBps! > p.deviation.expectedAdverseBps!, "the minimum output is the worst case");
    assert.equal(p.deviation.slippageToleranceBps, conversion.conversion!.slippageBps);
    assert.equal(p.refreshed, false);
    assert.equal(set.recommendation.quoteId, conversion.quoteId);
    const row = (await pool.query(`SELECT price_protection_decision, price_protection_sha256 FROM v2_funding_quotes WHERE quote_id = $1`, [conversion.quoteId])).rows[0];
    assert.equal(row.price_protection_decision, "ELIGIBLE");
    assert.equal(row.price_protection_sha256.length, 32);
    assert.equal((await w.prepare(payer, intentId, conversion.quoteId)).status, 201);
  });

  it("favorable execution is eligible and reported as negative adverse deviation", async () => {
    const w = await ppWorld(["56.5"]);
    const { conversion } = await w.quoteFor(await w.world.wallet(0n, 2_000_000_000n));
    assert.equal(conversion.priceProtection!.decision, "ELIGIBLE");
    assert.ok(conversion.priceProtection!.deviation.expectedAdverseBps! < 0);
    assert.ok(conversion.priceProtection!.reasons.includes("FAVORABLE_EXECUTION"));
  });

  it("rapid movement: an elevated first deviation refreshes the reference and the quote once, then decides on fresh data", async () => {
    const w = await ppWorld(["57.5", "57.1"]);
    const calls = w.jupiter.calls;
    const { conversion } = await w.quoteFor(await w.world.wallet(0n, 2_000_000_000n));
    assert.equal(conversion.priceProtection!.decision, "ELIGIBLE");
    assert.equal(conversion.priceProtection!.refreshed, true);
    assert.ok(conversion.priceProtection!.reasons.includes("REFRESHED"));
    assert.ok(w.jupiter.calls > calls + 1, "a fresh executable quote was built");
    assert.ok(w.source.reads >= 2, "a fresh reference was read");
  });

  it("unfavorable within reject: ACCEPTANCE_REQUIRED, never recommended, prepare needs the exact acceptance, which is recorded once", async () => {
    const w = await ppWorld(["57.85"]);
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const { intentId, set, conversion } = await w.quoteFor(payer);
    const p = conversion.priceProtection!;
    assert.equal(p.decision, "ACCEPTANCE_REQUIRED", JSON.stringify(p.deviation));
    assert.equal(p.acceptancePermitted, true);
    assert.notEqual(set.recommendation.quoteId, conversion.quoteId);
    assert.ok(set.decision!.excluded.some((e) => e.quoteId === conversion.quoteId && e.reason === "PRICE_PROTECTION"));
    assert.equal(parseApiErrorBody((await w.prepare(payer, intentId, conversion.quoteId)).json).code, "PRICE_DEVIATION_ACCEPTANCE_REQUIRED");
    assert.equal(parseApiErrorBody((await w.prepare(payer, intentId, conversion.quoteId, { worstCaseAdverseBps: p.deviation.worstCaseAdverseBps! - 1 })).json).code,
      "PRICE_DEVIATION_ACCEPTANCE_REQUIRED", "an acceptance of other terms does not count");
    const ok = await w.prepare(payer, intentId, conversion.quoteId, { worstCaseAdverseBps: p.deviation.worstCaseAdverseBps });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    const row = (await pool.query(`SELECT price_deviation_accepted_bps FROM v2_funding_quotes WHERE quote_id = $1`, [conversion.quoteId])).rows[0];
    assert.equal(row.price_deviation_accepted_bps, p.deviation.worstCaseAdverseBps);
    await assert.rejects(pool.query(`UPDATE v2_funding_quotes SET price_deviation_accepted_bps = 1 WHERE quote_id = $1`, [conversion.quoteId]), /written once/);
    await assert.rejects(pool.query(`UPDATE v2_funding_quotes SET price_protection_decision = 'ELIGIBLE' WHERE quote_id = $1`, [conversion.quoteId]), /immutable/);
  });

  it("a minimum output too far below the reference is REJECTED and cannot be prepared", async () => {
    const w = await ppWorld(["58.5"]);
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const { intentId, conversion } = await w.quoteFor(payer);
    assert.equal(conversion.priceProtection!.decision, "REJECTED");
    assert.ok(conversion.priceProtection!.reasons.includes("WORST_CASE_ABOVE_REJECT_THRESHOLD"));
    assert.equal(parseApiErrorBody((await w.prepare(payer, intentId, conversion.quoteId, { worstCaseAdverseBps: conversion.priceProtection!.deviation.worstCaseAdverseBps })).json).code,
      "PRICE_PROTECTION_REJECTED", "no acceptance can override a rejection");
  });

  it("stale or missing reference fails closed for the conversion only: direct USDC stays available and recommended", async () => {
    for (const [label, world] of [["stale", await ppWorld(["57.1"], { ageSeconds: 200 })], ["SOL outage", await ppWorld([null])]] as const) {
      const payer = await world.world.wallet(10_000_000n, 2_000_000_000n);
      const { intentId, set, conversion, direct } = await world.quoteFor(payer, BOTH);
      assert.equal(conversion.priceProtection?.decision, "REJECTED", label);
      assert.equal(conversion.priceProtection.requoteRequired, true, label);
      assert.ok(conversion.priceProtection.reasons.includes(label === "stale" ? "REFERENCE_STALE" : "REFERENCE_MISSING"), label);
      const response = await world.prepare(payer, intentId, conversion.quoteId);
      assert.equal(response.status, 422);
      assert.equal(parseApiErrorBody(response.json).code, "PRICE_PROTECTION_REJECTED");
      await assertUnprepared(intentId);
      assert.equal(direct!.availability, "AVAILABLE", label);
      assert.equal(direct!.priceProtection ?? null, null, "no protection applies to a direct transfer");
      assert.equal(set.recommendation.quoteId, direct!.quoteId, `${label}: the direct transfer is not blocked`);
    }
  });

  it("refuses a stored ELIGIBLE conversion at its exact reference-driven expiry", async () => {
    const w = await ppWorld(["57.1"], { ageSeconds: 119 });
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const { intentId, conversion } = await w.quoteFor(payer);
    assert.equal(conversion.priceProtection?.decision, "ELIGIBLE");
    const stored = (await pool.query("SELECT expires_at, price_protection_decision FROM v2_funding_quotes WHERE quote_id = $1",
      [conversion.quoteId])).rows[0];
    assert.equal(stored.price_protection_decision, "ELIGIBLE");
    assert.equal(stored.expires_at.toISOString(), conversion.expiresAt);
    assert.equal(stored.expires_at.getTime() - w.world.clock.getTime(), 1001);
    w.world.clock = stored.expires_at;
    const response = await w.prepare(payer, intentId, conversion.quoteId);
    assert.equal(parseApiErrorBody(response.json).code, "QUOTE_EXPIRED");
    await assertUnprepared(intentId);
  });

  it("rejects changed stored conversion terms before producing a signable transaction", async () => {
    const w = await ppWorld(["57.1"]);
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const { intentId, conversion } = await w.quoteFor(payer);
    const changed = (BigInt(conversion.conversion!.minimumOutputAtomic) + 1n).toString();
    await pool.query("UPDATE v2_funding_quotes SET swap_minimum_output_atomic = $2 WHERE quote_id = $1", [conversion.quoteId, changed]);
    const response = await w.prepare(payer, intentId, conversion.quoteId);
    assert.equal(parseApiErrorBody(response.json).code, "REQUOTE_REQUIRED");
    await assertUnprepared(intentId);
  });

  it("rejects a valid conversion quote ID from a different intent of the same payer", async () => {
    const w = await ppWorld(["57.1"]);
    const payer = await w.world.wallet(0n, 2_000_000_000n);
    const first = await w.quoteFor(payer);
    const second = await w.quoteFor(payer);
    assert.notEqual(first.intentId, second.intentId);
    const response = await w.prepare(payer, second.intentId, first.conversion.quoteId);
    assert.equal(parseApiErrorBody(response.json).code, "NOT_FOUND");
    await assertUnprepared(first.intentId);
    await assertUnprepared(second.intentId);
  });

  it("an unreliable stablecoin reference (depeg) fails closed instead of assuming USD 1", async () => {
    const w = await ppWorld(["57.1"], { usdc: "0.97" });
    const { conversion } = await w.quoteFor(await w.world.wallet(0n, 2_000_000_000n));
    assert.equal(conversion.priceProtection!.decision, "REJECTED");
    assert.ok(conversion.priceProtection!.reasons.includes("STABLECOIN_REFERENCE_UNRELIABLE"));
    assert.equal(conversion.priceProtection!.deviation.stablecoinReferenceDeviationBps, 300);
  });

  it("JEV is never offered, and can never pick, a conversion price protection did not find eligible", async () => {
    const jev = jevPreferringConversion();
    const w = await ppWorld(["57.85"], { jev });
    const payer = await w.world.wallet(10_000_000n, 2_000_000_000n);
    const { set, conversion, direct } = await w.quoteFor(payer, BOTH);
    assert.equal(conversion.priceProtection!.decision, "ACCEPTANCE_REQUIRED");
    assert.equal(set.recommendation.quoteId, direct!.quoteId);
    assert.ok(jev.calls.every((c) => c.options.length <= 1), "the advisor saw at most the one eligible option");
    // And when the advisor is handed the ineligible quote directly, its choice is overruled.
    const { adviseFunding } = await import("../src/v2/smart-funding.ts");
    const advised = await adviseFunding(w.world.ctx, { quotes: set.quotes.map((q) => q.quoteId === conversion.quoteId ? { ...q } : q), comparison: set.comparison,
      preferences: BOTH as never, market: set.market, now: w.world.clock }, w.world.ctx.smartFunding!);
    assert.notEqual(advised.recommendation.quoteId, conversion.quoteId);
  });

  it("provider outage: no executable route, nothing to protect, the direct transfer unaffected", async () => {
    const w = await ppWorld(["57.1"]);
    w.jupiter.mode = "no-route";
    const payer = await w.world.wallet(10_000_000n, 2_000_000_000n);
    const { set, conversion, direct } = await w.quoteFor(payer, BOTH);
    assert.equal(conversion.availability, "UNAVAILABLE");
    assert.equal(conversion.priceProtection ?? null, null);
    assert.equal(set.recommendation.quoteId, direct!.quoteId);
  });
});
