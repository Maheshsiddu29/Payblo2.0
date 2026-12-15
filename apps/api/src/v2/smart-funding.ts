import { assertQuoteBatch, eligibleFundingCosts, eligibleFundingQuotes, fundingQuoteExclusion, recommendQuote } from "@payblo/shared/v2";
import type { FundingQuote, CostComparison, FundingDecision, FundingIntelligence, FundingPreferences, Recommendation, ReferencePrice, RiskDisclosure } from "@payblo/shared/v2";
import { type JevConfig, type JevTransport, MAX_JEV_RESPONSE_BYTES, askJev, buildChoiceRequest, loadJevConfig } from "../intelligence/jev.ts";
import type { V2Context } from "./context.ts";

/**
 * Smart Funding: JEV as an advisor over Payblo's own, already qualified funding options.
 *
 * What JEV may do: pick one option from the closed set of AVAILABLE, recommendable quotes, or abstain.
 * What it may not do, by construction:
 *   - add, change or price an option: every figure comes from the quote engine (live Jupiter build, live lending
 *     terms, CoinGecko reference prices, the customer's balances read at quote time);
 *   - recommend borrowing (borrowing is only ever chosen explicitly by the customer);
 *   - override the customer's preferred funding asset;
 *   - choose an option whose worst-case cost exceeds the cheapest by more than `maxCostPremiumBps`;
 *   - touch a transaction: it runs only while quoting, never in prepare, submit or after a signature.
 * Failure, timeout or abstention uses the deterministic recommendation from the still-eligible options.
 * Off unless V2_SMART_FUNDING=jev, JEV_ENABLED=true and a TypeSafe key are set.
 */

export type SmartFundingConfig = {
  enabled: boolean;
  jev: JevConfig;
  /** Largest worst-case cost premium over the cheapest option that an advised choice may carry. Default 50 (0.5%). */
  maxCostPremiumBps: bigint;
  /** HTTP transport to TypeSafe. Absent: fetch. Tests inject one. */
  transport?: JevTransport;
};

/** What happened when the advisor was consulted; stored with the recommendation, never shown as model text. */
export type FundingAdvisory = {
  status: "NOT_CONFIGURED" | "NO_OPTIONS" | "SINGLE_OPTION" | "PREFERENCE_AUTHORITATIVE" | "COST_UNAVAILABLE" | "AGREED" | "ADOPTED" | "ABSTAINED" | "OVERRULED" | "FAILED";
  reason: string | null;
  model: string | null;
  latencyMs: number | null;
  candidateSetHash: string | null;
  candidates: number;
  chosenQuoteId: string | null;
};

/**
 * Reads the Smart Funding configuration.
 *
 * Inputs:
 *   env - Process environment: V2_SMART_FUNDING (jev to enable), V2_SMART_FUNDING_MAX_PREMIUM_BPS, and the JEV variables.
 *
 * Returns:
 *   The configuration; disabled unless every requirement is present.
 *
 * Errors:
 *   Error - When the premium is not an integer between 0 and 500.
 */
export function loadSmartFundingConfig(env: NodeJS.ProcessEnv): SmartFundingConfig {
  const jev = loadJevConfig(env);
  const premium = BigInt(env.V2_SMART_FUNDING_MAX_PREMIUM_BPS ?? "50");
  if (premium < 0n || premium > 500n) throw new Error("V2_SMART_FUNDING_MAX_PREMIUM_BPS must be between 0 and 500");
  return { enabled: env.V2_SMART_FUNDING === "jev" && jev.enabled && jev.apiKey !== null, jev, maxCostPremiumBps: premium };
}

/**
 * Verified outcomes per funding route on this cluster (one database per network, so mainnet and devnet never mix) in
 * the last 30 days, from terminal attempt states and receipts only: never quotes, estimates or simulations.
 * `realizedVsQuotedBps` compares each finalized conversion's on-chain swap output with the quote's expected output
 * (negative = less than quoted; the on-chain minimum still held). `medianSubmitToFinalizedMs` uses the engine's own
 * marks. Read while quoting, outside every payment's critical path; the model's weights do not change.
 */
export type RouteOutcomes = {
  finalized: number; failed: number; notLanded: number;
  realizedVsQuotedBps: number | null; medianSubmitToFinalizedMs: number | null; failureCategories: Record<string, number>;
};

export async function routeOutcomes(ctx: Pick<V2Context, "pool" | "cluster">): Promise<Map<string, RouteOutcomes>> {
  const rows = (await ctx.pool.query<{ route: string; finalized: string; failed: string; not_landed: string; realized_bps: string | null; median_ms: string | null; failures: Record<string, number> | null }>(
    `WITH t AS (
       SELECT q.route, t.state, t.chain_error, t.prepared_transaction_id, t.intent_id,
              CASE WHEN q.swap_expected_output_atomic IS NOT NULL AND r.swap_output_atomic IS NOT NULL AND q.swap_expected_output_atomic::numeric > 0
                   THEN (r.swap_output_atomic::numeric - q.swap_expected_output_atomic::numeric) * 10000 / q.swap_expected_output_atomic::numeric END AS realized_bps,
              (SELECT EXTRACT(EPOCH FROM (f.at - s.at)) * 1000 FROM v2_latency_marks s JOIN v2_latency_marks f
                  ON f.prepared_transaction_id = s.prepared_transaction_id AND f.stage = 'FINALIZED_OBSERVED'
                WHERE s.prepared_transaction_id = t.prepared_transaction_id AND s.stage = 'SUBMIT_RECEIVED' LIMIT 1) AS submit_to_final_ms
         FROM v2_transactions t JOIN v2_funding_quotes q ON q.quote_id = t.quote_id
         LEFT JOIN v2_receipts r ON r.prepared_transaction_id = t.prepared_transaction_id AND r.status = 'ACTIVE'
        WHERE t.cluster = $1 AND t.created_at > now() - interval '30 days')
     SELECT route, count(*) FILTER (WHERE state = 'FINALIZED') AS finalized, count(*) FILTER (WHERE state = 'FAILED') AS failed,
            count(*) FILTER (WHERE state IN ('ABANDONED', 'DROPPED', 'EXPIRED')) AS not_landed,
            round(avg(realized_bps) FILTER (WHERE state = 'FINALIZED'))::text AS realized_bps,
            round(percentile_cont(0.5) WITHIN GROUP (ORDER BY submit_to_final_ms) FILTER (WHERE state = 'FINALIZED'))::text AS median_ms,
            (SELECT jsonb_object_agg(cat, n) FROM (SELECT COALESCE(left(x.chain_error::text, 40), 'UNKNOWN') AS cat, count(*) AS n FROM t x
               WHERE x.route = t.route AND x.state = 'FAILED' GROUP BY 1) c) AS failures
       FROM t GROUP BY route`, [ctx.cluster])).rows;
  return new Map(rows.map((r) => [r.route, {
    finalized: Number(r.finalized), failed: Number(r.failed), notLanded: Number(r.not_landed),
    realizedVsQuotedBps: r.realized_bps === null ? null : Number(r.realized_bps), medianSubmitToFinalizedMs: r.median_ms === null ? null : Number(r.median_ms),
    failureCategories: r.failures ?? {},
  }]));
}

/**
 * Fetches one funding Choice, limiting UTF-8 response bytes as they arrive.
 *
 * Inputs: request - The authenticated request and deadline in milliseconds.
 *
 * Returns: HTTP status and response text, or an empty body if oversized or invalid UTF-8.
 *
 * Errors: Network and timeout failures propagate to the advisory fallback.
 */
const fetchFundingChoice: JevTransport = async (request) => {
  const response = await fetch(request.url, {
    method: "POST", headers: { authorization: request.authorization, "content-type": "application/json" },
    body: request.body, signal: AbortSignal.timeout(request.timeoutMs), redirect: "error",
  });
  const reader = response.body?.getReader();
  if (reader === undefined) return { status: response.status, body: "" };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  try {
    if (response.status === 200) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return { status: response.status, body: body + decoder.decode() };
        bytes += value.byteLength;
        if (bytes > MAX_JEV_RESPONSE_BYTES) break;
        body += decoder.decode(value, { stream: true });
      }
    }
    await reader.cancel();
    return { status: response.status, body: "" };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    await reader.cancel().catch(() => undefined);
    return { status: response.status, body: "" };
  } finally {
    reader.releaseLock();
  }
};

/**
 * Applies the same deadline and funding-answer envelope to injected and HTTP transports.
 *
 * Inputs: transport - Transport for one advisory request.
 *
 * Returns: Transport that also rejects an oversized response or an unrelated answer.
 *
 * Errors: Transport and timeout failures become reason codes in askJev.
 */
function fundingTransport(transport: JevTransport): JevTransport {
  return async (request) => {
    const until = performance.now() + request.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DOMException("Funding advice timed out", "TimeoutError")), request.timeoutMs);
    });
    try {
      const response = await Promise.race([deadline, transport(request)]);
      if (performance.now() >= until) throw new DOMException("Funding advice timed out", "TimeoutError");
      if (response.status !== 200) return response;
      const malformed = { status: 200, body: "" };
      if (typeof response.body !== "string" || Buffer.byteLength(response.body, "utf8") > MAX_JEV_RESPONSE_BYTES) return malformed;
      try {
        const answers: unknown = JSON.parse(response.body)?.answers;
        // askJev also validates the Choice shape, accounting metadata, and allowed IDs.
        if (answers === null || typeof answers !== "object" || Object.keys(answers).length !== 1 ||
            !Object.hasOwn(answers, "funding")) return malformed;
        return response;
      } catch {
        return malformed;
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Consults JEV on the deterministic recommendation and returns the recommendation to show.
 *
 * Inputs:
 *   ctx - Service context.
 *   input.quotes - Every quote of this run, in display order.
 *   input.comparison - The deterministic cost comparison.
 *   input.preferences - The intent's funding preferences.
 *   input.market - Reference prices used.
 *   input.now - Quote time.
 *   config - Smart Funding configuration.
 *   transport - HTTP transport (tests inject one).
 *
 * Returns:
 *   The recommendation (the deterministic one unless an advised choice passed every constraint) and the advisory record.
 *
 * Errors: V2ValidationError for an invalid quote batch. Advisory failures fall back to the rules.
 */
export async function adviseFunding(
  ctx: V2Context,
  input: { quotes: readonly FundingQuote[]; comparison: CostComparison; preferences: FundingPreferences; market: ReferencePrice[]; now: Date },
  config: SmartFundingConfig,
  transport: JevTransport = config.transport ?? fetchFundingChoice,
): Promise<{ recommendation: Recommendation; advisory: FundingAdvisory; model: string | null; history: Map<string, RouteOutcomes> | null }> {
  const deterministic = recommendQuote(input.quotes, input.comparison, input.preferences, input.now);
  const candidates = eligibleFundingQuotes(input.quotes, input.now);
  const base: FundingAdvisory = { status: "NOT_CONFIGURED", reason: null, model: null, latencyMs: null, candidateSetHash: null, candidates: candidates.length, chosenQuoteId: null };
  let shown: Map<string, RouteOutcomes> | null = null;
  const keep = (advisory: FundingAdvisory, recommendation = deterministic) => ({ recommendation, advisory, model: null, history: shown });
  if (candidates.length === 0) return keep({ ...base, status: "NO_OPTIONS" });
  if (candidates.length === 1) return keep({ ...base, status: "SINGLE_OPTION" });
  if (deterministic.reasons.includes("USER_PREFERRED_ASSET")) return keep({ ...base, status: "PREFERENCE_AUTHORITATIVE" });
  if (!config.enabled) return keep(base);

  const costs = eligibleFundingCosts(candidates, input.comparison);
  if (costs === null) return keep({ ...base, status: "COST_UNAVAILABLE", reason: "COST_COMPARISON_UNAVAILABLE" });
  const history = await routeOutcomes(ctx).catch(() => new Map<string, RouteOutcomes>());
  let fresh = recommendQuote(input.quotes, input.comparison, input.preferences, ctx.now());
  if (fresh.evidence.quoteIds.length !== candidates.length ||
      fresh.evidence.quoteIds.some((id, i) => id !== deterministic.evidence.quoteIds[i])) return keep({ ...base, status: "FAILED", reason: "STALE_QUOTE_SET" }, fresh);
  shown = history;
  const localIds = new Map(candidates.map((q, i) => [`option${i + 1}`, q]));
  const criteria: Record<string, string> = { ABSTAIN: "Make no recommendation; Payblo keeps its rule-based choice." };
  const state = {
    payment: { settlementAtomic: candidates[0]!.settlement.amountAtomic, settlementSymbol: candidates[0]!.settlement.symbol, settlementDecimals: candidates[0]!.settlement.decimals },
    preferences: { preferredFundingMint: input.preferences.preferredFundingMint ?? null },
    market: input.market.map((p) => ({ asset: p.assetKey, usdPrice: p.usdPrice, observedAt: p.observedAt, stale: p.stale, source: p.source })),
    deterministicChoice: [...localIds].find(([, q]) => q.quoteId === deterministic.quoteId)?.[0] ?? null,
    options: [...localIds].map(([id, q]) => {
      const h = history.get(q.route) ?? { finalized: 0, failed: 0, notLanded: 0, realizedVsQuotedBps: null, medianSubmitToFinalizedMs: null, failureCategories: {} };
      criteria[id] = `${q.route}: pay ${q.customerDebit.amountAtomic} atomic ${q.customerDebit.symbol} to settle exactly ${q.settlement.amountAtomic} atomic ${q.settlement.symbol}`;
      return {
        id, route: q.route, fundingSymbol: q.customerDebit.symbol, customerDebitAtomic: q.customerDebit.amountAtomic,
        feePayer: q.fees?.feePayer ?? null, networkAndRentLamports: q.fees?.lamportLiabilities.totalLamports ?? null,
        rentNonRecoverableLamports: q.fees?.lamportLiabilities.rentNonRecoverableLamports ?? null,
        worstCaseCostUsdMicros: costs.get(q.quoteId)!.toString(),
        conversion: q.conversion === null ? null : { minimumOutputAtomic: q.conversion.minimumOutputAtomic, slippageBps: q.conversion.slippageBps },
        verifiedHistory30d: h,
        quoteExpiresAt: q.expiresAt,
      };
    }),
    valueKinds: {
      customerDebitAtomic: "live_quote", worstCaseCostUsdMicros: "computed_from_live_quote_and_reference_prices",
      verifiedHistory30d: "server_verified_terminal_outcomes_this_network", market: "coingecko_reference_prices_not_executable",
    },
  };
  const built = buildChoiceRequest(config.jev.model, "funding", state, [
    "Choose the funding option in `options` that best serves the customer.",
    "Every option settles exactly the same amount to the merchant; options differ only in what the customer pays and in execution risk.",
    "Prefer the lowest worstCaseCostUsdMicros. Prefer a costlier option only when the cheaper one has materially worse verifiedHistory30d.",
    "Few history samples are weak evidence, not failure. Stale market prices make cost comparisons less reliable.",
    "Choose ABSTAIN when you cannot tell the options apart or none should be preferred.",
  ].join(" "), criteria);
  const answer = await askJev(config.jev, built.body, fundingTransport(transport), [...localIds.keys()], "funding");
  const consulted = { ...base, model: answer.ok ? answer.returnedModel : config.jev.model, latencyMs: answer.latencyMs === null ? null : Number(answer.latencyMs), candidateSetHash: built.stateHash };
  fresh = recommendQuote(input.quotes, input.comparison, input.preferences, ctx.now());
  if (fresh.evidence.quoteIds.length !== candidates.length ||
      fresh.evidence.quoteIds.some((id, i) => id !== deterministic.evidence.quoteIds[i])) {
    return keep({ ...consulted, status: "FAILED", reason: "STALE_QUOTE_SET" }, fresh);
  }
  if (!answer.ok) return keep({ ...consulted, status: "FAILED", reason: answer.reason });
  const chosen = localIds.get(answer.choice);
  if (chosen === undefined) return keep({ ...consulted, status: "ABSTAINED", reason: "ABSTAIN" });
  const withChoice = { ...consulted, chosenQuoteId: chosen.quoteId };
  // Deterministic constraints are authoritative.
  if (chosen.quoteId === deterministic.quoteId) {
    return {
      recommendation: { ...deterministic, mode: "MODEL_ASSISTED", explanation: clip(`${deterministic.explanation} Payblo's advisor agreed.`) },
      advisory: { ...withChoice, status: "AGREED" }, model: withChoice.model, history: shown,
    };
  }
  const best = [...costs.values()].reduce<bigint | null>((m, c) => (m === null || c < m ? c : m), null);
  const cost = costs.get(chosen.quoteId)!;
  if (best === null || (best <= 0n && cost !== best)) {
    return keep({ ...withChoice, status: "OVERRULED", reason: "COST_COMPARISON_UNAVAILABLE" });
  }
  if (cost > best && cost * 10_000n > best * (10_000n + config.maxCostPremiumBps)) {
    return keep({ ...withChoice, status: "OVERRULED", reason: "COST_PREMIUM_ABOVE_LIMIT" });
  }
  const local = candidates.find((quote) => quote.quoteId === deterministic.quoteId);
  if (local?.route === "DIRECT" && cost === costs.get(local.quoteId)) {
    return keep({ ...withChoice, status: "OVERRULED", reason: "DIRECT_COST_TIE" });
  }
  const reasons: Recommendation["reasons"] = chosen.fees?.feePayer === "PAYBLO" ? ["NETWORK_FEE_COVERED_BY_PAYBLO"] : [];
  return {
    recommendation: {
      quoteId: chosen.quoteId, mode: "MODEL_ASSISTED", reasons,
      explanation: clip(`Payblo's advisor preferred this option; its worst-case cost is within ${Number(config.maxCostPremiumBps) / 100}% of the cheapest.`),
      evidence: deterministic.evidence,
    },
    advisory: { ...withChoice, status: "ADOPTED" }, model: withChoice.model, history: shown,
  };
}

/** Keeps an explanation within the stored 280-character limit. */
function clip(text: string): string {
  return text.length <= 280 ? text : `${text.slice(0, 279)}…`;
}

/**
 * The public decision summary for a quote run (QuoteSet.intelligence): no model text, no figures.
 *
 * Inputs:
 *   advisory - The advisory record, or null when Smart Funding is off.
 *   recommendation - The final recommendation.
 *   market - Reference prices used.
 *
 * Returns: The summary.
 *
 * Errors: None.
 */
export function fundingIntelligence(advisory: FundingAdvisory | null, recommendation: Recommendation, market: readonly ReferencePrice[]): FundingIntelligence {
  const stale = market.some((p) => p.stale);
  const common = { borrowingExcluded: true as const, marketStale: stale, model: null, latencyMs: null };
  const preference = recommendation.reasons.includes("USER_PREFERRED_ASSET");
  if (recommendation.mode === "NONE") return { ...common, source: "NONE", advisor: advisory === null ? "OFF" : "NOT_NEEDED", fallbackReason: null, preferenceApplied: false };
  const deterministicSource = preference ? "PREFERENCE" as const : recommendation.reasons.includes("ONLY_AVAILABLE_OPTION") ? "ONLY_OPTION" as const : "RULES" as const;
  if (advisory === null || advisory.status === "NOT_CONFIGURED") {
    return { ...common, source: deterministicSource, advisor: "OFF", fallbackReason: deterministicSource === "RULES" ? "ADVISOR_OFF" : null, preferenceApplied: preference };
  }
  const consulted = { model: advisory.model, latencyMs: advisory.latencyMs, preferenceApplied: preference };
  switch (advisory.status) {
    case "NO_OPTIONS": case "SINGLE_OPTION": case "PREFERENCE_AUTHORITATIVE":
      return { ...common, source: deterministicSource, advisor: "NOT_NEEDED", fallbackReason: null, preferenceApplied: preference };
    case "COST_UNAVAILABLE": return { ...common, source: deterministicSource, advisor: "NOT_NEEDED", fallbackReason: "COST_COMPARISON_UNAVAILABLE", preferenceApplied: false };
    case "AGREED": return { ...common, ...consulted, source: "ADVISOR_AGREED", advisor: "CONSULTED", fallbackReason: null };
    case "ADOPTED": return { ...common, ...consulted, source: "ADVISOR_ADOPTED", advisor: "CONSULTED", fallbackReason: null };
    case "ABSTAINED": return { ...common, ...consulted, source: deterministicSource, advisor: "CONSULTED", fallbackReason: "ADVISOR_ABSTAINED" };
    case "OVERRULED": return { ...common, ...consulted, source: deterministicSource, advisor: "CONSULTED",
      fallbackReason: advisory.reason === "COST_COMPARISON_UNAVAILABLE" ? "COST_COMPARISON_UNAVAILABLE" :
        advisory.reason === "COST_PREMIUM_ABOVE_LIMIT" ? "COST_PREMIUM_ABOVE_LIMIT" : "ADVISOR_ERROR" };
    default: return { ...common, ...consulted, source: deterministicSource, advisor: "UNAVAILABLE",
      fallbackReason: advisory.reason === "TIMEOUT" ? "ADVISOR_TIMEOUT" : advisory.reason === "UNAUTHORIZED" ? "ADVISOR_UNAUTHORIZED" : "ADVISOR_ERROR" };
  }
}

/**
 * The validated decision data for QuoteSet.decision (M6.6): eligibility and exclusions, the recommendation's premium
 * over the cheapest worst case, reference-price freshness, the verified outcomes the advisor was shown and each
 * option's risk disclosures. Computed from the engine's own quotes and comparison; no model output appears here.
 *
 * Inputs:
 *   input - Quotes, comparison, final recommendation, reference prices, quote time and the history shown (or null).
 *
 * Returns:
 *   The decision.
 *
 * Errors: None.
 */
export function fundingDecision(input: {
  quotes: readonly FundingQuote[]; comparison: CostComparison; recommendation: Recommendation; market: readonly ReferencePrice[]; now: Date;
  history: Map<string, RouteOutcomes> | null;
}): FundingDecision {
  assertQuoteBatch(input.quotes);
  const excluded: FundingDecision["excluded"] = [];
  const eligible: FundingQuote[] = [];
  for (const q of input.quotes) {
    const reason = fundingQuoteExclusion(q, input.now);
    if (reason === null) eligible.push(q);
    else excluded.push({ quoteId: q.quoteId, reason });
  }
  const costs = eligibleFundingCosts(eligible, input.comparison);
  const best = [...(costs?.values() ?? [])].reduce<bigint | null>((m, c) => (m === null || c < m ? c : m), null);
  const chosen = input.recommendation.quoteId === null ? undefined : costs?.get(input.recommendation.quoteId);
  const premium = best === null || chosen === undefined || best <= 0n ? null : Number(((chosen - best) * 10_000n) / best);
  const stale = input.market.some((p) => p.stale);
  const disclosures = input.quotes.filter((q) => q.availability === "AVAILABLE").map((q) => {
    const codes: RiskDisclosure[] = [];
    if (q.fees?.feePayer === "CUSTOMER") codes.push("CUSTOMER_PAYS_NETWORK_FEES");
    if (q.fees !== undefined && q.fees !== null && BigInt(q.fees.lamportLiabilities.rentNonRecoverableLamports) > 0n) codes.push("NON_RECOVERABLE_RENT");
    if (q.conversion !== null && q.conversion !== undefined) codes.push("CONVERSION_MINIMUM_OUTPUT_ENFORCED", "CONVERSION_SURPLUS_RETURNED");
    if (q.route === "JUPITER_LEND_BORROW") {
      codes.push("BORROWING_LIQUIDATION_RISK", "BORROWING_INTEREST_ACCRUES", "BORROWING_REPAYMENT_IS_CUSTOMER_ACTION", "LIQUIDATION_PENALTY_UNIT_UNVERIFIED");
      if ((q.borrow?.positionId ?? null) === null) codes.push("BORROWING_OPENING_COST_NON_RECOVERABLE");
    }
    if (stale) codes.push("MARKET_DATA_STALE");
    return { quoteId: q.quoteId, codes };
  });
  return {
    recommendedQuoteId: input.recommendation.quoteId, eligibleQuoteIds: eligible.map((quote) => quote.quoteId), excluded, costPremiumBps: premium,
    marketFreshness: input.market.map((p) => ({ assetKey: p.assetKey, observedAt: p.observedAt, ageSeconds: Math.max(0, Math.round((input.now.getTime() - Date.parse(p.observedAt)) / 1000)), stale: p.stale })),
    verifiedHistory: input.history === null ? null : [...input.history].map(([route, h]) => ({ route: route as FundingQuote["route"],
      finalized: h.finalized, failed: h.failed, notLanded: h.notLanded, realizedVsQuotedBps: h.realizedVsQuotedBps, medianSubmitToFinalizedMs: h.medianSubmitToFinalizedMs })),
    disclosures,
  };
}
