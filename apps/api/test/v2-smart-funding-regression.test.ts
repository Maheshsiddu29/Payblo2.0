import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CANDIDATE_PRICE_PROTECTION_POLICY, CLUSTER_PROFILES, WRAPPED_SOL_MINT, V2ValidationError,
  assertQuoteBatch, assertQuoteInvariants, compareEligibleFundingCosts, computeFundingEconomics,
  evaluatePriceProtection, lamportLiabilities, parseQuoteSet, recommendQuote,
  type AtomicAmount, type CostComparison, type FundingPreferences, type FundingQuote, type IsoTimestamp, type ReferencePrice,
} from "@payblo/shared/v2";
import type { V2Context } from "../src/v2/context.ts";
import type { IntentRow } from "../src/v2/intents.ts";
import { assertFundingIntentCurrent, quoteIntent } from "../src/v2/quotes.ts";
import { adviseFunding, fundingDecision, fundingIntelligence, type SmartFundingConfig } from "../src/v2/smart-funding.ts";
import type { JevTransport } from "../src/intelligence/jev.ts";

const START = Date.parse("2026-12-15T12:00:00.000Z");
const NOW = new Date(START);
const AT = NOW.toISOString() as IsoTimestamp;
const ZERO = "0" as AtomicAmount;
const PAYMENT = "1000000" as AtomicAmount;
const INTENT = "00000000-0000-4000-8000-000000000100" as FundingQuote["intentId"];
const USDC = CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint;
const PREFS: FundingPreferences = { eligibleFundingMints: [USDC, WRAPPED_SOL_MINT], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 50 };
const MARKET: ReferencePrice[] = [
  { assetKey: "usd-coin", mint: null, source: "coingecko", usdPrice: "1" as never, observedAt: AT, fetchedAt: AT, stale: false },
  { assetKey: "solana", mint: WRAPPED_SOL_MINT, source: "coingecko", usdPrice: "1000" as never, observedAt: AT, fetchedAt: AT, stale: false },
];

type ModelOptions = { state: { options: { id: string; route: string; worstCaseCostUsdMicros: string }[] }; questions: Record<string, unknown> };

/**
 * Builds exact synthetic direct or conversion terms for integer-premium tests.
 *
 * Inputs:
 *   route - Direct or conversion.
 *   debitLamports - Synthetic conversion principal in lamports.
 *   id - Last digit of the fixture UUID.
 *
 * Returns: A priced and invariant-checked quote.
 *
 * Errors: V2ValidationError for inconsistent fixture terms.
 */
function quote(route: "DIRECT" | "JUPITER_V2_EXACT_IN", debitLamports = 1_000_000n, id = 1): FundingQuote {
  const direct = route === "DIRECT";
  const debit = debitLamports.toString() as AtomicAmount;
  const liabilities = lamportLiabilities({
    networkFeePayer: direct ? "PAYBLO" : "CUSTOMER", signatureFeeLamports: direct ? ZERO : "5000" as AtomicAmount,
    priorityFeeLamports: ZERO, rentNonRecoverableLamports: ZERO, rentRecoverableLamports: ZERO,
  });
  const result: FundingQuote = {
    quoteId: ("00000000-0000-4000-8000-00000000000" + id) as FundingQuote["quoteId"],
    intentId: INTENT, cluster: "solana-mainnet", route, availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: PAYMENT },
    customerDebit: direct ? { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: PAYMENT }
      : { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: debit },
    fees: {
      feePayer: liabilities.networkFeePayer, lamportLiabilities: liabilities, fundingLamports: direct ? ZERO : debit,
      customerLamportsRequired: direct ? ZERO : (debitLamports + 5_000n).toString() as AtomicAmount,
      paybloMaxFeeLamports: direct ? "10000" as AtomicAmount : ZERO, serviceFeeAtomic: ZERO,
    },
    conversion: direct ? null : {
      provider: "jupiter", api: "swap/v2/build", swapMode: "EXACT_IN", inputMint: WRAPPED_SOL_MINT, inputAtomic: debit,
      outputMint: USDC, expectedOutputAtomic: PAYMENT, minimumOutputAtomic: PAYMENT, paymentAtomic: PAYMENT,
      expectedSurplusAtomic: ZERO, minimumSurplusAtomic: ZERO, surplusRecipient: "CUSTOMER",
      slippageBps: 50, priceImpactPct: null, routeLabels: [], providerContextSlot: "1" as never, fetchedAt: AT,
      minimumOutputEnforcement: "VERIFIED_IN_TRANSACTION",
    },
    priceProtection: direct ? null : evaluatePriceProtection({
      inputAtomic: debitLamports, inputDecimals: 9, knownInputDecimals: 9, outputDecimals: 6, knownOutputDecimals: 6,
      expectedOutputAtomic: 1_000_000n, minimumOutputAtomic: 1_000_000n, slippageBps: 50,
      inputReference: MARKET[1]!, outputReference: MARKET[0]!, outputIsUsdStablecoin: true, solReference: MARKET[1]!,
      networkFeeLamports: 5_000n, platformFeeAtomic: 0n, providerPriceImpactPct: null, quoteFetchedAt: NOW, afterRefresh: false, now: NOW,
    }, CANDIDATE_PRICE_PROTECTION_POLICY),
    economics: computeFundingEconomics({
      settlementDecimals: 6, paymentAtomic: PAYMENT, settlementPrice: MARKET[0]!, settlementAssetKey: "usd-coin", solPrice: MARKET[1]!,
      funding: { decimals: direct ? 6 : 9, principalAtomic: direct ? PAYMENT : debit, price: MARKET[direct ? 0 : 1]!,
        assetKey: direct ? "usd-coin" : "solana" },
      lamportLiabilities: liabilities,
      conversion: direct ? null : { expectedOutputAtomic: PAYMENT, minimumOutputAtomic: PAYMENT }, embeddedFees: [],
    }),
    createdAt: AT,
    expiresAt: new Date(START + (direct ? 120_000 : 30_000)).toISOString() as IsoTimestamp,
  };
  assertQuoteInvariants(result, PAYMENT, NOW);
  return result;
}

const direct = quote("DIRECT", 0n, 1);
const swap = quote("JUPITER_V2_EXACT_IN", 1_000_000n, 2);
const pair = [direct, swap];

/**
 * Builds the provider's structured funding answer with closed probability keys.
 *
 * Inputs: options - Request state. choice - Returned id or abstention.
 *
 * Returns: Local transport response.
 *
 * Errors: None.
 */
function answer(options: ModelOptions, choice: string) {
  return { status: 200, body: JSON.stringify({
    model: "jev-fixture", usage: { input_tokens: 1, output_tokens: 1 },
    answers: { funding: { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(
      [...options.state.options.map((option) => option.id), "ABSTAIN"].map((id) => [id, Number(id === choice || (choice === "unknown" && id === "ABSTAIN"))]),
    ) } },
  }) };
}

/**
 * Runs the production advisory path against a controlled clock and fixture transport.
 *
 * Inputs: quotes, optional answer, cost evidence, clock, deadline, premium, and preferences.
 *
 * Returns: Production advisory and recommendation.
 *
 * Errors: Validation failures from production.
 */
function advise(
  quotes: FundingQuote[], send: JevTransport | undefined,
  options: { now?: () => Date; timeoutMs?: number; premium?: bigint; comparison?: CostComparison; preferences?: FundingPreferences } = {},
) {
  const ctx = { now: options.now ?? (() => NOW), cluster: "solana-mainnet", pool: { query: async () => ({ rows: [] }) } } as unknown as V2Context;
  const config: SmartFundingConfig = {
    enabled: true, maxCostPremiumBps: options.premium ?? 50n, ...(send === undefined ? {} : { transport: send }),
    jev: { enabled: true, model: "jev-fixture", apiKey: "fixture", timeoutMs: options.timeoutMs ?? 1000, endpoint: "https://jev.invalid" },
  };
  return adviseFunding(ctx, {
    quotes, comparison: options.comparison ?? compareEligibleFundingCosts(quotes, NOW),
    preferences: options.preferences ?? PREFS, market: MARKET, now: NOW,
  }, config);
}

/**
 * Selects the conversion from the options in an injected funding request.
 *
 * Inputs: request - The production Choice request.
 *
 * Returns: The fixture answer.
 *
 * Errors: AssertionError when the option is absent.
 */
const chooseSwap: JevTransport = async (request) => {
  const sent: ModelOptions = JSON.parse(request.body);
  assert.deepEqual(Object.keys(sent.questions), ["funding"]);
  const chosen = sent.state.options.find((option) => option.route === "JUPITER_V2_EXACT_IN");
  assert.ok(chosen);
  return answer(sent, chosen.id);
};

test("01 identical duplicate quote IDs fail before ranking or indexing", () => {
  assert.throws(() => compareEligibleFundingCosts([direct, direct], NOW), /duplicate quote identity/);
});

test("02 a conflicting duplicate is rejected even if one row is unavailable", () => {
  assert.throws(() => assertQuoteBatch([direct, { ...swap, quoteId: direct.quoteId, availability: "UNAVAILABLE" }]), /duplicate quote identity/);
  assert.throws(() => assertQuoteBatch([{ ...direct, quoteId: "" as never }]), V2ValidationError);
});

test("03 quote batches reject the wrong intent or Solana cluster", () => {
  assert.throws(() => assertQuoteBatch([{ ...direct, intentId: swap.quoteId }], direct), /same intent and cluster/);
  assert.throws(() => assertQuoteBatch([direct, { ...swap, cluster: "solana-devnet" }]), /same intent and cluster/);
});

test("04 quote batches reject a different settlement mint, amount, symbol or scale", () => {
  for (const change of [{ mint: WRAPPED_SOL_MINT }, { amountAtomic: ZERO }, { symbol: "SOL" }, { decimals: 9 }]) {
    assert.throws(() => assertQuoteBatch([direct, { ...swap, settlement: { ...swap.settlement, ...change } }]), /same exact asset/);
  }
});

test("05 incomplete, duplicate or contradictory cost evidence falls back without asking JEV", async () => {
  const full = compareEligibleFundingCosts(pair, NOW);
  assert.equal(full.status, "AVAILABLE");
  if (full.status !== "AVAILABLE") return;
  let called = false;
  const transport: JevTransport = async () => { called = true; return { status: 500, body: "" }; };
  for (const entries of [[full.entries[1]!], [full.entries[0]!, ...full.entries],
    [{ ...full.entries[0]!, conservativeCostUsdMicros: "0" as never }, full.entries[1]!]]) {
    const result = await advise(pair, transport, { comparison: { ...full, entries } });
    assert.equal(result.recommendation.quoteId, direct.quoteId);
    assert.equal(result.advisory.reason, "COST_COMPARISON_UNAVAILABLE");
  }
  const unpriced = { ...swap, economics: { status: "UNAVAILABLE", reason: "PRICE_UNAVAILABLE", assetKeys: ["solana"] } } satisfies FundingQuote;
  assert.deepEqual(compareEligibleFundingCosts([direct, unpriced], NOW),
    { status: "UNAVAILABLE", reason: "MARKET_DATA_UNAVAILABLE", quoteIdsWithoutData: [swap.quoteId] });
  assert.equal(called, false);
});

test("06 a quote expiring exactly at the trusted selection time is not offered to JEV", async () => {
  const result = await advise([direct, { ...swap, expiresAt: AT }], chooseSwap);
  assert.equal(result.recommendation.quoteId, direct.quoteId);
  assert.equal(result.advisory.status, "SINGLE_OPTION");
});

test("07 advice arriving after a conversion expires falls back to fresh direct", async () => {
  let now = NOW;
  const response = await advise(pair, async (request) => {
    now = new Date(START + 30_000);
    return chooseSwap(request);
  }, { now: () => now });
  assert.equal(response.recommendation.quoteId, direct.quoteId);
  assert.equal(response.recommendation.mode, "DETERMINISTIC");
  assert.equal(response.advisory.reason, "STALE_QUOTE_SET");
});

test("08 expiring every option during advice produces a true abstention", async () => {
  let now = NOW;
  const result = await advise(pair, async (request) => {
    now = new Date(START + 120_000);
    return chooseSwap(request);
  }, { now: () => now });
  assert.equal(result.recommendation.quoteId, null);
  assert.equal(result.recommendation.mode, "NONE");
});

test("09 the locked intent must still match the version and no stale decision is stored", async () => {
  const initial = { intent_id: INTENT, version: 7, state: "QUOTED", cluster: direct.cluster,
    amount_atomic: PAYMENT, mint: USDC, decimals: 6, expires_at: new Date(START + 1000), funding_preferences: PREFS,
    payer_wallet: USDC, recipient_token_account: USDC } as unknown as IntentRow;
  assert.doesNotThrow(() => assertFundingIntentCurrent(initial, initial, NOW));
  for (const change of [{ version: 8 }, { amount_atomic: ZERO }, { cluster: "solana-devnet" }, { recipient_token_account: "changed" }]) {
    assert.throws(() => assertFundingIntentCurrent(initial, { ...initial, ...change }, NOW), { code: "REQUOTE_REQUIRED" });
  }
  assert.throws(() => assertFundingIntentCurrent(initial, initial, initial.expires_at), { code: "INTENT_EXPIRED" });
  assert.throws(() => assertFundingIntentCurrent(initial, { ...initial, state: "PROCESSING" }, NOW), { code: "INVALID_STATE" });
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      return { rows: [{ ...initial, version: initial.version + 1 }] };
    },
    release: () => undefined,
  };
  const ctx = {
    now: () => NOW, config: { computeUnitLimit: 10_000, computeUnitPriceMicroLamports: 0n },
    rpc: { getLamports: async () => ({ lamports: 1_000_000n }), getTokenAccount: async () => ({ exists: true, mint: USDC, amount: 2_000_000n }) },
    prices: { read: async () => new Map(MARKET.map((price) => [price.assetKey, price])) },
    pool: { query: async () => ({ rows: [initial] }), connect: async () => client }, feePayer: null,
  } as unknown as V2Context;
  await assert.rejects(quoteIntent(ctx, { walletAddress: initial.payer_wallet as never, cluster: direct.cluster } as never,
    INTENT, { fundingMints: [USDC] }), { code: "REQUOTE_REQUIRED" });
  assert.equal(statements[0], "BEGIN");
  assert.match(statements[1] ?? "", /payer_wallet = \$2 AND cluster = \$3 FOR UPDATE$/);
  assert.deepEqual(statements.slice(2), ["ROLLBACK"]);

});

test("10 an unknown advisory choice falls back to the deterministic quote", async () => {
  const result = await advise(pair, async (request) => answer(JSON.parse(request.body), "unknown"));
  assert.equal(result.advisory.reason, "UNKNOWN_CANDIDATE");
  assert.equal(result.recommendation.quoteId, direct.quoteId);
});

test("11 malformed JSON, wrong question and missing structured fields fail closed", async () => {
  for (const body of ["{", '{"answers":{"settlement":{}}}', '{"answers":{"funding":{"choice":"option1"}}}']) {
    const result = await advise(pair, async () => ({ status: 200, body }));
    assert.equal(result.advisory.reason, "MALFORMED");
    assert.equal(result.recommendation.mode, "DETERMINISTIC");
  }
});

test("12 the UTF-8 byte budget applies to injected and streamed HTTP bodies", async (t) => {
  const result = await advise(pair, async (request) => {
    const response = await chooseSwap(request);
    return { ...response, body: response.body.slice(0, -1) + ',"padding":"' + "é".repeat(32_768) + '"}' };
  });
  assert.equal(result.advisory.reason, "MALFORMED");
  assert.equal(result.recommendation.quoteId, direct.quoteId);
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("é".repeat(32_769))); },
    cancel() { cancelled = true; },
  })));
  const streamed = await advise(pair, undefined);
  assert.equal(streamed.advisory.reason, "MALFORMED");
  assert.equal(cancelled, true);

});

test("13 the funding deadline cuts off a transport that never resolves", async () => {
  const result = await advise(pair, () => new Promise(() => undefined), { timeoutMs: 5 });
  assert.equal(result.advisory.reason, "TIMEOUT");
  assert.equal(result.recommendation.quoteId, direct.quoteId);
  assert.equal(fundingIntelligence(result.advisory, result.recommendation, MARKET).fallbackReason, "ADVISOR_TIMEOUT");
});

test("14 advisory abstention uses the deterministic option without implying an authorization", async () => {
  const result = await advise(pair, async (request) => answer(JSON.parse(request.body), "ABSTAIN"));
  assert.equal(result.advisory.status, "ABSTAINED");
  assert.equal(result.recommendation.mode, "DETERMINISTIC");
  assert.equal(result.recommendation.quoteId, direct.quoteId);
});

test("15 cheaper but ineligible options cannot lower the premium denominator or enter the model request", async () => {
  const cheap = quote("JUPITER_V2_EXACT_IN", 980_000n, 3);
  const blocked = { ...cheap, priceProtection: { ...cheap.priceProtection!, decision: "REJECTED" as const } };
  const quotes = [blocked, ...pair];
  const result = await advise(quotes, async (request) => {
    const sent: ModelOptions = JSON.parse(request.body);
    assert.deepEqual(sent.state.options.map((option) => option.worstCaseCostUsdMicros), ["1000000", "1005000"]);
    return chooseSwap(request);
  });
  assert.equal(result.advisory.status, "ADOPTED");
  const decision = fundingDecision({ quotes, comparison: compareEligibleFundingCosts(quotes, NOW),
    recommendation: result.recommendation, market: MARKET, now: NOW, history: null });
  assert.equal(decision.costPremiumBps, 50);
  assert.deepEqual(decision.excluded, [{ quoteId: blocked.quoteId, reason: "PRICE_PROTECTION" }]);
});

test("16 an exact 50 bps premium is inclusive and one micro-dollar more is rejected", async () => {
  assert.equal((await advise(pair, chooseSwap)).advisory.status, "ADOPTED");
  const above = quote("JUPITER_V2_EXACT_IN", 1_000_001n, 2);
  const result = await advise([direct, above], chooseSwap);
  assert.equal(result.advisory.reason, "COST_PREMIUM_ABOVE_LIMIT");
  assert.equal(result.recommendation.quoteId, direct.quoteId);
});

test("17 explicit asset preferences remain authoritative and direct wins cost ties in either input order", async () => {
  let requests = 0;
  const preferred = await advise(pair, async (request) => { requests++; return chooseSwap(request); },
    { preferences: { ...PREFS, preferredFundingMint: WRAPPED_SOL_MINT } });
  assert.equal(preferred.recommendation.quoteId, swap.quoteId);
  assert.equal(preferred.advisory.status, "PREFERENCE_AUTHORITATIVE");
  assert.equal(requests, 0);
  const tie = quote("JUPITER_V2_EXACT_IN", 995_000n, 2);
  for (const order of [[tie, direct], [direct, tie]]) {
    const result = await advise(order, chooseSwap);
    assert.equal(result.recommendation.quoteId, direct.quoteId);
    assert.equal(result.advisory.reason, "DIRECT_COST_TIE");
  }
});

test("18 borrowing is never auto-selected and the quote wire retains exact, zero-service-fee terms", async () => {
  const borrow = { ...swap, route: "JUPITER_LEND_BORROW" as const };
  const result = await advise([borrow], chooseSwap, { preferences: { ...PREFS, preferredFundingMint: WRAPPED_SOL_MINT } });
  assert.equal(result.advisory.status, "NO_OPTIONS");
  assert.equal(result.recommendation.quoteId, null);
  const comparison = compareEligibleFundingCosts(pair, NOW);
  const recommendation = recommendQuote(pair, comparison, PREFS, NOW);
  const response = {
    intentId: INTENT, intentVersion: 7, quotes: pair, comparison, recommendation, market: MARKET, generatedAt: AT,
    intelligence: fundingIntelligence(null, recommendation, MARKET),
    decision: fundingDecision({ quotes: pair, comparison, recommendation, market: MARKET, now: NOW, history: null }),
  };
  const set = parseQuoteSet(JSON.parse(JSON.stringify(response)));
  assert.equal(set.intelligence?.borrowingExcluded, true);
  assert.equal(set.quotes[0]!.settlement.amountAtomic, PAYMENT);
  assert.equal(set.quotes[0]!.fees!.serviceFeeAtomic, ZERO);
  assert.equal(set.quotes[1]!.conversion!.minimumOutputAtomic, PAYMENT);
  assert.throws(() => parseQuoteSet({ ...response, quotes: [direct, ...pair] }), /duplicate quote identity/);
  assert.throws(() => parseQuoteSet({ ...response, quotes: [{ ...direct, fees: { ...direct.fees, serviceFeeAtomic: "1" } }, swap] }),
    /serviceFeeAtomic/);
});

test("v2-recommendation-05 exact conversion cost ties retain the validated display order", () => {
  const first = quote("JUPITER_V2_EXACT_IN", 1_000_000n, 9);
  const second = quote("JUPITER_V2_EXACT_IN", 1_000_000n, 2);
  for (const order of [[first, second], [second, first]]) {
    const costs = compareEligibleFundingCosts(order, NOW);
    assert.equal(costs.status, "AVAILABLE");
    if (costs.status !== "AVAILABLE") continue;
    assert.equal(costs.lowestConservativeCostQuoteId, order[0]!.quoteId);
    const result = recommendQuote(order, costs, PREFS, NOW);
    assert.equal(result.quoteId, order[0]!.quoteId);
    assert.deepEqual(result.reasons, ["LOWEST_CONSERVATIVE_COST"]);
  }
});

test("v2-recommendation-07 incomplete costs keep the first eligible conversion without a lowest-cost claim", async () => {
  const first = quote("JUPITER_V2_EXACT_IN", 1_000_000n, 9);
  const second = { ...swap, economics: { status: "UNAVAILABLE", reason: "PRICE_UNAVAILABLE", assetKeys: ["solana"] } } satisfies FundingQuote;
  const expired = { ...first, quoteId: direct.quoteId, expiresAt: AT };
  const transport: JevTransport = async () => { assert.fail("incomplete costs must not reach JEV"); };
  for (const order of [[first, second], [second, first]]) {
    const result = await advise([expired, ...order], transport);
    assert.equal(result.recommendation.quoteId, order[0]!.quoteId);
    assert.deepEqual(result.recommendation.reasons, ["COST_COMPARISON_UNAVAILABLE"]);
    assert.deepEqual(result.recommendation.evidence.quoteIds, order.map((option) => option.quoteId));
    assert.equal(result.advisory.status, "COST_UNAVAILABLE");
  }
});
