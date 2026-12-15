import { parseEnumValue, parseIntegerValue, parseIsoTimestamp, parseQuoteSet, parseText, parseUuid, readNullable, readResponseArray, readResponseObject, type FundingQuote, type QuoteSet } from "@payblo/shared/v2";

export type FundingOption = FundingQuote & { priceProtectionBlock?: string | null };

const SOURCES = ["RULES", "PREFERENCE", "ONLY_OPTION", "ADVISOR_AGREED", "ADVISOR_ADOPTED", "NONE"] as const;
const ADVISORS = ["OFF", "CONSULTED", "NOT_NEEDED", "UNAVAILABLE"] as const;
const FALLBACKS = ["ADVISOR_OFF", "ADVISOR_TIMEOUT", "ADVISOR_UNAUTHORIZED", "ADVISOR_ERROR",
  "ADVISOR_ABSTAINED", "COST_PREMIUM_ABOVE_LIMIT", "COST_COMPARISON_UNAVAILABLE"] as const;

/** Inputs: value - Funding reply from Core. Returns: Validated quote set with optional c978b70 decision metadata. Errors: Invalid quotes. */
export function readFundingQuotes(value: unknown) {
  const { intelligence: raw, decision: metadata, ...base } = readResponseObject(value, "");
  const parsed = parseQuoteSet(base);
  const rawQuotes = readResponseArray(base.quotes, "quotes", 16, readResponseObject);
  const quotes = { ...parsed, decision: readDecision(metadata, parsed), quotes: parsed.quotes.map((quote, index) => ({
    ...quote, priceProtectionBlock: conversionProtectionBlock(quote, rawQuotes[index]?.priceProtection),
  })) };
  if (raw === undefined) return { ...quotes, intelligence: null };
  // Optional display metadata cannot prevent an otherwise valid route from being selected.
  try {
    const data = readResponseObject(raw, "intelligence");
    const source = parseEnumValue(data.source, "source", SOURCES);
    const advisor = parseEnumValue(data.advisor, "advisor", ADVISORS);
    const fallbackReason = readNullable(data, "fallbackReason", "", (v, p) => parseEnumValue(v, p, FALLBACKS));
    const model = readNullable(data, "model", "", (v, p) => parseText(v, p, 64));
    const latencyMs = readNullable(data, "latencyMs", "", (v, p) => parseIntegerValue(v, p, 0));
    const preferenceApplied = data.preferenceApplied;
    const marketStale = data.marketStale;
    const assisted = source === "ADVISOR_AGREED" || source === "ADVISOR_ADOPTED";
    if (data.borrowingExcluded !== true || typeof preferenceApplied !== "boolean" || typeof marketStale !== "boolean" ||
        (source === "NONE") !== (quotes.recommendation.mode === "NONE") ||
        assisted !== (quotes.recommendation.mode === "MODEL_ASSISTED") ||
        (assisted && (advisor !== "CONSULTED" || model === null || fallbackReason !== null)) ||
        preferenceApplied !== quotes.recommendation.reasons.includes("USER_PREFERRED_ASSET")) {
      return { ...quotes, intelligence: null };
    }
    return { ...quotes, intelligence: { source, advisor, fallbackReason, model, latencyMs, preferenceApplied, marketStale } };
  } catch {
    return { ...quotes, intelligence: null };
  }
}

/**
 * Checks Core's stored price decision against the exact conversion quote.
 * Inputs: quote - Parsed funding option. value - Optional migration 024 price evidence.
 * Returns: The reason the client holds a conversion, or null for a reviewable option.
 * Errors: Malformed or unsupported evidence blocks conversion without affecting other funding.
 */
export function conversionProtectionBlock(quote: Pick<FundingQuote, "route" | "availability"> & {
  conversion: Pick<NonNullable<FundingQuote["conversion"]>,
    "inputAtomic" | "expectedOutputAtomic" | "minimumOutputAtomic" | "slippageBps"> | null;
}, value: unknown): string | null {
  if (quote.route !== "JUPITER_V2_EXACT_IN" || quote.availability !== "AVAILABLE" || value === undefined) return null;
  const invalid = "The price check could not be verified. Refresh the funding quotes.";
  try {
    const data = readResponseObject(value, "priceProtection");
    const terms = quote.conversion;
    const execution = readResponseObject(data.execution, "execution");
    const deviation = readResponseObject(data.deviation, "deviation");
    if (!terms || execution.inputAtomic !== terms.inputAtomic || execution.expectedOutputAtomic !== terms.expectedOutputAtomic ||
        execution.minimumOutputAtomic !== terms.minimumOutputAtomic || deviation.slippageToleranceBps !== terms.slippageBps) return invalid;
    if (data.decision === "REQUOTE_REQUIRED") return "The conversion needs a new price check. Refresh the funding quotes.";
    if (data.decision === "REJECTED") return "The conversion did not pass Core’s price check.";
    if (data.decision === "ACCEPTANCE_REQUIRED" && data.acceptancePermitted === true) {
      return "The conversion requires separate price acceptance. Choose another available route.";
    }
    const policy = readResponseObject(data.policy, "policy");
    const worst = parseIntegerValue(deviation.worstCaseAdverseBps, "worstCaseAdverseBps", -100_000);
    const limit = parseIntegerValue(policy.rejectBps, "rejectBps", 0);
    return data.decision === "ELIGIBLE" && data.acceptancePermitted === false && data.requoteRequired === false &&
      worst <= limit && limit <= 100_000 ? null : invalid;
  } catch {
    return invalid;
  }
}

export const FUNDING_RISKS = {
  CUSTOMER_PAYS_NETWORK_FEES: "Your wallet pays the Solana network fees.",
  NON_RECOVERABLE_RENT: "The quoted account cost is non-recoverable.",
  CONVERSION_MINIMUM_OUTPUT_ENFORCED: "Solana enforces the minimum swap output.",
  CONVERSION_SURPLUS_RETURNED: "Any surplus USDC stays in your wallet.",
  BORROWING_LIQUIDATION_RISK: "Your collateral can be liquidated.",
  BORROWING_INTEREST_ACCRUES: "Borrowing accrues variable interest.",
  BORROWING_REPAYMENT_IS_CUSTOMER_ACTION: "Repayment needs a separate approval from your wallet.",
  BORROWING_OPENING_COST_NON_RECOVERABLE: "The position-opening cost is non-recoverable.",
  LIQUIDATION_PENALTY_UNIT_UNVERIFIED: "The protocol’s liquidation penalty unit is unverified.",
  MARKET_DATA_STALE: "Some market observations are stale.",
} as const;

const RISK_CODES = Object.keys(FUNDING_RISKS) as (keyof typeof FUNDING_RISKS)[];

/** Inputs: raw - Optional Core decision. quotes - Validated quote set. Returns: Per-route risks, eligible IDs, cost premium and price ages. Errors: Malformed metadata is omitted. */
function readDecision(raw: unknown, quotes: QuoteSet) {
  if (raw === undefined) return null;
  try {
    const object = readResponseObject(raw, "decision");
    const recommendedQuoteId = readNullable(object, "recommendedQuoteId", "decision", parseUuid);
    if (recommendedQuoteId !== quotes.recommendation.quoteId) return null;
    const eligible = readResponseArray(object.eligibleQuoteIds, "eligibleQuoteIds", 16, parseUuid);
    if (eligible.some((id) => !quotes.quotes.some((quote) => quote.quoteId === id &&
        quote.route !== "JUPITER_LEND_BORROW" && quote.availability === "AVAILABLE")) ||
        recommendedQuoteId !== null && !eligible.includes(recommendedQuoteId)) return null;
    const disclosures = readResponseArray(object.disclosures, "disclosures", 16, (value, path) => {
      const item = readResponseObject(value, path);
      const quoteId = parseUuid(item.quoteId, "quoteId");
      if (!quotes.quotes.some((quote) => quote.quoteId === quoteId)) throw new Error("Unknown funding option.");
      return { quoteId, codes: readResponseArray(item.codes, "codes", 16, (code, field) => parseEnumValue(code, field, RISK_CODES)) };
    });
    const marketFreshness = readResponseArray(object.marketFreshness, "marketFreshness", 16, (value, path) => {
      const item = readResponseObject(value, path);
      const assetKey = parseText(item.assetKey, "assetKey", 128);
      const observedAt = parseIsoTimestamp(item.observedAt, "observedAt");
      if (typeof item.stale !== "boolean" || !quotes.market.some((price) => price.assetKey === assetKey &&
          price.observedAt === observedAt && price.stale === item.stale)) throw new Error("Market evidence mismatch.");
      return { assetKey, observedAt, stale: item.stale, ageSeconds: parseIntegerValue(item.ageSeconds, "ageSeconds", 0) };
    });
    const costPremiumBps = readNullable(object, "costPremiumBps", "decision", (value, path) => parseIntegerValue(value, path, 0));
    return { eligible, costPremiumBps, disclosures, marketFreshness };
  } catch {
    return null;
  }
}

export type FundingQuoteSet = ReturnType<typeof readFundingQuotes>;
