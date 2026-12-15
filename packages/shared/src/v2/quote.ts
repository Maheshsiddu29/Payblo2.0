import { type PriceProtection, parsePriceProtection, priceProtectionAllowsRecommendation } from "./price-protection.ts";
import {
  type AtomicAmount,
  type DecimalString,
  type IsoTimestamp,
  type JsonObject,
  type SolanaAddress,
  type Uuid,
  V2ValidationError,
  atomicToBigInt,
  parseAtomicAmount,
  parseDecimalString,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseSignedInteger,
  parseSolanaAddress,
  parseText,
  parseUuid,
  readArray,
  readField,
  readNullable,
  readObject,
  readOptional,
  readResponseArray,
  readResponseObject,
} from "./codec.ts";
import {
  type CostComparison,
  type FundingEconomics,
  type LamportLiabilities,
  type ReferencePrice,
  compareFundingCosts,
  parseCostComparison,
  parseFundingEconomics,
  parseLamportLiabilities,
  parseReferencePrice,
} from "./economics.ts";
import type { FundsShortfall } from "./errors.ts";
import { type LendTerms, assertLendTerms, parseLendTerms } from "./lending.ts";
import { parseIntentTokenAmount } from "./payment-intent.ts";
import { CLUSTERS, type Cluster } from "./network.ts";
import { type FundingPreferences, MAX_FUNDING_MINTS, MAX_SLIPPAGE_BPS, type TokenAmountView } from "./payment-intent.ts";

/** Lifetime of a direct-transfer quote. Bounded again by the blockhash at prepare. */
export const DIRECT_QUOTE_TTL_SECONDS = 120;
/** Lifetime of a conversion quote. Short because pool prices move. */
export const CONVERSION_QUOTE_TTL_SECONDS = 30;
/** Market observations older than this are stale and are never used to value an option. */
export const MARKET_DATA_MAX_AGE_SECONDS = 120;

/** How a payment is funded. */
export const FundingRoute = {
  /** The customer already holds the settlement asset and transfers exactly the payment amount. */
  DIRECT: "DIRECT",
  /**
   * One atomic transaction: a Jupiter Swap V2 exact-input swap whose
   * guaranteed minimum output covers the payment, then a fixed transfer of
   * exactly the payment amount. Any surplus stays with the customer.
   * Disabled until the route passes live qualification.
   */
  JUPITER_V2_EXACT_IN: "JUPITER_V2_EXACT_IN",
  /** Deposit SOL as collateral, borrow exactly the payment in USDC and pay with it, in one transaction. Chosen explicitly, never recommended. */
  JUPITER_LEND_BORROW: "JUPITER_LEND_BORROW",
} as const;
export type FundingRoute = (typeof FundingRoute)[keyof typeof FundingRoute];

/** Why an option is listed but cannot be chosen. Options are never invented to fill a list. */
export const UnavailableReason = {
  INSUFFICIENT_BALANCE: "INSUFFICIENT_BALANCE",
  NO_ROUTE: "NO_ROUTE",
  ROUTE_NOT_VERIFIED: "ROUTE_NOT_VERIFIED",
  CLUSTER_NOT_SUPPORTED: "CLUSTER_NOT_SUPPORTED",
  ASSET_NOT_ELIGIBLE: "ASSET_NOT_ELIGIBLE",
  SLIPPAGE_ABOVE_LIMIT: "SLIPPAGE_ABOVE_LIMIT",
  PROVIDER_UNAVAILABLE: "PROVIDER_UNAVAILABLE",
  RECIPIENT_TOKEN_ACCOUNT_MISSING: "RECIPIENT_TOKEN_ACCOUNT_MISSING",
  CONVERSION_DISABLED_BY_USER: "CONVERSION_DISABLED_BY_USER",
} as const;
export type UnavailableReason = (typeof UnavailableReason)[keyof typeof UnavailableReason];

/**
 * Who pays the network fee. PAYBLO is Payblo's own dedicated fee payer. It is
 * never the merchant, and the UI must never describe it as the merchant.
 */
export type FeePayerRole = "PAYBLO" | "CUSTOMER";

/** Executable terms of an exact-input conversion, from the routing provider. */
export type ConversionTerms = {
  provider: "jupiter";
  api: "swap/v2/build";
  swapMode: "EXACT_IN";
  /** Exact swap input: the funding principal debited from the customer. */
  inputMint: SolanaAddress;
  inputAtomic: AtomicAmount;
  /** Swap output asset: the settlement asset. */
  outputMint: SolanaAddress;
  /** Provider estimate of swap output, net of every fee the route charges. */
  expectedOutputAtomic: AtomicAmount;
  /** Output the composed transaction enforces on chain or fails (`otherAmountThreshold`). At least the payment. */
  minimumOutputAtomic: AtomicAmount;
  /** The fixed transfer to the merchant: exactly the settlement amount. */
  paymentAtomic: AtomicAmount;
  /** expectedOutput minus payment. Stays in the customer's account. */
  expectedSurplusAtomic: AtomicAmount;
  /** minimumOutput minus payment. Never negative. Stays in the customer's account. */
  minimumSurplusAtomic: AtomicAmount;
  surplusRecipient: "CUSTOMER";
  slippageBps: number;
  /** Provider price impact as a decimal percentage, e.g. "0.0172", or null when not reported. */
  priceImpactPct: DecimalString | null;
  routeLabels: string[];
  /** Slot of the provider's pool state. */
  providerContextSlot: AtomicAmount;
  /** When Payblo received the provider's terms. */
  fetchedAt: IsoTimestamp;
  /**
   * VERIFIED_IN_TRANSACTION: the minimum output was decoded from the composed
   * swap instruction and a failing-minimum simulation was refused on chain.
   * An option is AVAILABLE only when this is VERIFIED_IN_TRANSACTION.
   */
  minimumOutputEnforcement: "NOT_QUALIFIED" | "VERIFIED_IN_TRANSACTION";
};

/** Fee and lamport terms of an available option. */
export type QuoteFees = {
  feePayer: FeePayerRole;
  /** Lamports the customer's wallet can lose besides any SOL principal. */
  lamportLiabilities: LamportLiabilities;
  /** SOL principal when the funding asset is SOL (the swap input, in lamports). "0" otherwise. Never includes fees or rent. */
  fundingLamports: AtomicAmount;
  /** fundingLamports + lamportLiabilities.totalLamports: the SOL balance the wallet needs. */
  customerLamportsRequired: AtomicAmount;
  /** Most lamports Payblo's fee payer can spend on this transaction. "0" when the customer pays. Payblo's cost, never the merchant's. */
  paybloMaxFeeLamports: AtomicAmount;
  /** Payblo service fee. Always "0": no service fee is approved. */
  serviceFeeAtomic: AtomicAmount;
};

/**
 * One funding option for an intent.
 *
 * AVAILABLE options have every term set. UNAVAILABLE options carry only
 * what was known when the option was rejected: customerDebit.amountAtomic,
 * fees, conversion, economics and expiresAt are null, so an unavailable
 * option never shows a price, fee or deadline it does not have.
 */
export type FundingQuote = {
  quoteId: Uuid;
  intentId: Uuid;
  cluster: Cluster;
  route: FundingRoute;
  availability: "AVAILABLE" | "UNAVAILABLE";
  unavailableReason: UnavailableReason | null;
  /** For INSUFFICIENT_BALANCE: every balance that falls short. Null otherwise. */
  shortfalls: FundsShortfall[] | null;
  /** The funding asset and the exact amount debited from the customer. amountAtomic is null only when UNAVAILABLE. */
  customerDebit: { mint: SolanaAddress; symbol: string; decimals: number; amountAtomic: AtomicAmount | null };
  /** What the recipient receives: always exactly the payment amount in the settlement asset. */
  settlement: TokenAmountView;
  fees: QuoteFees | null;
  conversion: ConversionTerms | null;
  /** Borrow-to-spend terms for JUPITER_LEND_BORROW; absent or null otherwise. */
  borrow?: LendTerms | null;
  /** Comparable cost. Null when UNAVAILABLE; status UNAVAILABLE inside when reference prices are missing or stale. */
  economics: FundingEconomics | null;
  /**
   * Execution price protection (M6.2.5) for a route that converts an asset; null when there is no conversion (DIRECT,
   * JUPITER_LEND_BORROW) or the option is unavailable. Absent from older servers. Only ELIGIBLE conversion quotes are
   * ever recommended; ACCEPTANCE_REQUIRED needs acceptPriceDeviation at prepare; REJECTED and REQUOTE_REQUIRED cannot be prepared.
   */
  priceProtection?: PriceProtection | null;
  /** Server time the option was evaluated. */
  createdAt: IsoTimestamp;
  /** Latest time the option may be prepared. Null when UNAVAILABLE. */
  expiresAt: IsoTimestamp | null;
};

/** Machine-readable reasons a recommendation was made. */
export const RecommendationReason = {
  ONLY_AVAILABLE_OPTION: "ONLY_AVAILABLE_OPTION",
  NO_CONVERSION_NEEDED: "NO_CONVERSION_NEEDED",
  USER_PREFERRED_ASSET: "USER_PREFERRED_ASSET",
  LOWEST_CONSERVATIVE_COST: "LOWEST_CONSERVATIVE_COST",
  COST_COMPARISON_UNAVAILABLE: "COST_COMPARISON_UNAVAILABLE",
  NETWORK_FEE_COVERED_BY_PAYBLO: "NETWORK_FEE_COVERED_BY_PAYBLO",
} as const;
export type RecommendationReason = (typeof RecommendationReason)[keyof typeof RecommendationReason];

/** Which option Payblo suggests, and the evidence behind it. */
export type Recommendation = {
  quoteId: Uuid | null;
  /**
   * DETERMINISTIC: rule-based (recommendQuote). NONE: nothing available.
   * MODEL_ASSISTED is reserved: a model may later re-order or explain
   * qualified options, never alter a figure. It is not used in this release.
   */
  mode: "DETERMINISTIC" | "MODEL_ASSISTED" | "NONE";
  reasons: RecommendationReason[];
  /** Short user-facing explanation generated from the evidence. */
  explanation: string;
  /** Quote ids and reference prices the recommendation relied on. */
  evidence: { quoteIds: Uuid[]; marketAssetKeys: string[] };
};

/** POST /v2/payment-intents/:intentId/quotes body. The field may be omitted or null. */
export type QuoteRequest = {
  /** Restrict this quote run to these mints. Must be within the intent's eligible mints. */
  fundingMints: SolanaAddress[] | null;
};

/**
 * POST /v2/payment-intents/:intentId/quotes response. Always 200 for an
 * intent that can be quoted: when nothing is available, `quotes` lists the
 * unavailable options with reasons and `recommendation.mode` is NONE.
 */
/**
 * How the recommendation was decided (P0-4). Optional in QuoteSet so older clients keep working. Every figure lives in
 * the quotes and comparison; this says only who decided, whether the advisor was available, and why it was not used.
 */
export type FundingIntelligence = {
  /** RULES: deterministic only. ADVISOR_AGREED / ADVISOR_ADOPTED: JEV consulted within deterministic limits. */
  source: "RULES" | "PREFERENCE" | "ONLY_OPTION" | "ADVISOR_AGREED" | "ADVISOR_ADOPTED" | "NONE";
  /** OFF: not configured. CONSULTED: answered. NOT_NEEDED: nothing to compare or the customer's preference decides. UNAVAILABLE: failed. */
  advisor: "OFF" | "CONSULTED" | "NOT_NEEDED" | "UNAVAILABLE";
  /** Why the deterministic recommendation stands when the advisor did not change it. */
  fallbackReason: "ADVISOR_OFF" | "ADVISOR_TIMEOUT" | "ADVISOR_UNAUTHORIZED" | "ADVISOR_ERROR" | "ADVISOR_ABSTAINED" | "COST_PREMIUM_ABOVE_LIMIT" |
    "COST_COMPARISON_UNAVAILABLE" | null;
  /** The model that answered (e.g. jev-1.14.0), or null. */
  model: string | null;
  latencyMs: number | null;
  /** The customer's preferred funding asset decided the route. */
  preferenceApplied: boolean;
  /** Borrowing is never recommended; it is only ever chosen by the customer. Always true. */
  borrowingExcluded: true;
  /** Any reference price used was stale (costs are then not compared). */
  marketStale: boolean;
};

export type QuoteSet = {
  intentId: Uuid;
  /** Intent version after this quote run. */
  intentVersion: number;
  quotes: FundingQuote[];
  recommendation: Recommendation;
  comparison: CostComparison;
  /** Every reference price used, with its own timestamps. */
  market: ReferencePrice[];
  generatedAt: IsoTimestamp;
  /** Decision source and advisor status. Absent from older servers. */
  intelligence?: FundingIntelligence;
  /** The validated decision data behind the recommendation (M6.6). Absent from older servers. */
  decision?: FundingDecision;
};

export const DECISION_EXCLUSIONS = ["UNAVAILABLE", "BORROWING_NEVER_RECOMMENDED", "EXPIRED", "PRICE_PROTECTION"] as const;
export const RISK_DISCLOSURES = [
  "CUSTOMER_PAYS_NETWORK_FEES", "NON_RECOVERABLE_RENT", "CONVERSION_MINIMUM_OUTPUT_ENFORCED", "CONVERSION_SURPLUS_RETURNED",
  "BORROWING_LIQUIDATION_RISK", "BORROWING_INTEREST_ACCRUES", "BORROWING_REPAYMENT_IS_CUSTOMER_ACTION", "BORROWING_OPENING_COST_NON_RECOVERABLE",
  "LIQUIDATION_PENALTY_UNIT_UNVERIFIED", "MARKET_DATA_STALE",
] as const;
export type RiskDisclosure = (typeof RISK_DISCLOSURES)[number];

/**
 * The decision data behind QuoteSet.recommendation (M6.6). Figures stay in quotes[] and comparison; this names which
 * quotes were eligible, why the others were not, how far the recommendation is from the cheapest worst case, how
 * fresh each reference price was, the verified outcomes the advisor was shown (null when it was not consulted) and
 * the risks each option carries. Never model text.
 */
export type FundingDecision = {
  recommendedQuoteId: string | null;
  eligibleQuoteIds: string[];
  excluded: { quoteId: string; reason: (typeof DECISION_EXCLUSIONS)[number] }[];
  /** Recommended worst-case cost above the cheapest eligible worst case, in basis points; null when costs are not comparable. */
  costPremiumBps: number | null;
  marketFreshness: { assetKey: string; observedAt: string; ageSeconds: number; stale: boolean }[];
  verifiedHistory: { route: FundingRoute; finalized: number; failed: number; notLanded: number; realizedVsQuotedBps: number | null; medianSubmitToFinalizedMs: number | null }[] | null;
  disclosures: { quoteId: string; codes: RiskDisclosure[] }[];
};

/**
 * Parses the quote request body. An empty object is valid.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If malformed, empty, or repeating a mint.
 */
export function parseQuoteRequest(value: unknown): QuoteRequest {
  const body = readObject(value, "", ["fundingMints"]);
  const fundingMints = readOptional(body, "fundingMints", () =>
    readArray(body, "fundingMints", "", MAX_FUNDING_MINTS, (mint, path) => parseSolanaAddress(mint, path)),
  );
  if (fundingMints !== null && (fundingMints.length === 0 || new Set(fundingMints).size !== fundingMints.length)) {
    throw new V2ValidationError("fundingMints", "must list at least one mint with no repeats");
  }
  return { fundingMints };
}

/**
 * Checks the invariants every quote must satisfy before it is stored, shown
 * or prepared.
 *
 * Inputs:
 *   quote - Candidate quote.
 *   paymentAmountAtomic - Exact amount the recipient must receive.
 *   now - Current time, or null to skip the expiry check (client-side parsing).
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2ValidationError - If the settlement differs from the payment amount;
 *   an unavailable option carries a price, fee, deadline or economics; an
 *   available option lacks an exact debit, fees, economics or deadline; a
 *   direct option converts or debits a different amount; a conversion's
 *   guaranteed output does not cover the payment, its surplus is wrong or
 *   not the customer's, or its minimum-output enforcement is unqualified;
 *   Payblo would pay fees for anything but a direct payment, or rent; lamport
 *   totals do not add up; or the quote has expired.
 */
export function assertQuoteInvariants(quote: FundingQuote, paymentAmountAtomic: AtomicAmount, now: Date | null): void {
  if (quote.settlement.amountAtomic !== paymentAmountAtomic) {
    throw new V2ValidationError("settlement.amountAtomic", "must equal the payment amount exactly");
  }
  if (quote.availability === "UNAVAILABLE") {
    if (quote.unavailableReason === null) {
      throw new V2ValidationError("unavailableReason", "is required for an unavailable option");
    }
    if (quote.customerDebit.amountAtomic !== null || quote.fees !== null || quote.conversion !== null ||
        quote.economics !== null || quote.expiresAt !== null) {
      throw new V2ValidationError("availability", "an unavailable option carries no debit, fees, conversion, economics or expiry");
    }
    if ((quote.unavailableReason === "INSUFFICIENT_BALANCE") !== (quote.shortfalls !== null && quote.shortfalls.length > 0)) {
      throw new V2ValidationError("shortfalls", "are present exactly for INSUFFICIENT_BALANCE");
    }
    return;
  }
  if (quote.unavailableReason !== null || quote.shortfalls !== null) {
    throw new V2ValidationError("unavailableReason", "must be null for an available option");
  }
  // Price protection describes exactly this quote's conversion terms, and exists only where there is a conversion.
  const protection = quote.priceProtection;
  if (protection !== undefined && protection !== null) {
    const c = quote.conversion;
    if (c === null || protection.execution.inputAtomic !== c.inputAtomic || protection.execution.expectedOutputAtomic !== c.expectedOutputAtomic ||
        protection.execution.minimumOutputAtomic !== c.minimumOutputAtomic || protection.deviation.slippageToleranceBps !== c.slippageBps) {
      throw new V2ValidationError("priceProtection", "must describe this quote's conversion terms exactly");
    }
  }
  const debit = quote.customerDebit.amountAtomic;
  if (debit === null || debit === "0") {
    throw new V2ValidationError("customerDebit.amountAtomic", "an available option needs an exact, positive debit");
  }
  const fees = quote.fees;
  if (fees === null || quote.economics === null || quote.expiresAt === null) {
    throw new V2ValidationError("fees", "an available option needs fees, economics and an expiry");
  }
  if (now !== null && Date.parse(quote.expiresAt) <= now.getTime()) {
    throw new V2ValidationError("expiresAt", "is already in the past");
  }
  if (Date.parse(quote.expiresAt) <= Date.parse(quote.createdAt)) {
    throw new V2ValidationError("expiresAt", "must be after createdAt");
  }
  if (fees.serviceFeeAtomic !== "0") {
    throw new V2ValidationError("fees.serviceFeeAtomic", "must be zero: no service fee is approved");
  }
  const liabilities = fees.lamportLiabilities;
  if (liabilities.networkFeePayer !== fees.feePayer) {
    throw new V2ValidationError("fees.lamportLiabilities.networkFeePayer", "must equal fees.feePayer");
  }
  const total = atomicToBigInt(liabilities.signatureFeeLamports) + atomicToBigInt(liabilities.priorityFeeLamports) +
    atomicToBigInt(liabilities.rentNonRecoverableLamports) + atomicToBigInt(liabilities.rentRecoverableLamports);
  if (atomicToBigInt(liabilities.totalLamports) !== total ||
      atomicToBigInt(fees.customerLamportsRequired) !== atomicToBigInt(fees.fundingLamports) + total) {
    throw new V2ValidationError("fees.customerLamportsRequired", "must be the SOL principal plus every lamport liability");
  }
  if (fees.feePayer === "PAYBLO") {
    if (quote.route !== FundingRoute.DIRECT) {
      throw new V2ValidationError("fees.feePayer", "Payblo pays network fees only for direct settlement-asset payments");
    }
    if (total !== 0n || fees.fundingLamports !== "0") {
      throw new V2ValidationError("fees.lamportLiabilities", "a Payblo-paid transaction creates no accounts and needs no customer SOL");
    }
  } else if (fees.paybloMaxFeeLamports !== "0") {
    throw new V2ValidationError("fees.paybloMaxFeeLamports", "must be zero when the customer pays the fee");
  }

  if (quote.route === FundingRoute.DIRECT) {
    if (quote.customerDebit.mint !== quote.settlement.mint || debit !== paymentAmountAtomic || quote.conversion !== null ||
        fees.fundingLamports !== "0") {
      throw new V2ValidationError("customerDebit", "a direct payment debits exactly the payment amount in the settlement asset");
    }
    return;
  }

  if (quote.route === FundingRoute.JUPITER_LEND_BORROW) {
    const borrow = quote.borrow ?? null;
    if (borrow === null || quote.conversion !== null || fees.feePayer !== "CUSTOMER" || quote.customerDebit.symbol !== "SOL" ||
        atomicToBigInt(debit) !== atomicToBigInt(borrow.collateralAtomic) + atomicToBigInt(borrow.roundingLamports) || borrow.borrowMint !== quote.settlement.mint) {
      throw new V2ValidationError("borrow", "a borrow option debits exactly its SOL collateral plus rounding, borrows the settlement asset and is customer-paid");
    }
    assertLendTerms(borrow, paymentAmountAtomic);
    return;
  }
  const conversion = quote.conversion;
  if (conversion === null || quote.customerDebit.mint === quote.settlement.mint) {
    throw new V2ValidationError("conversion", "a conversion needs its terms and a different funding mint");
  }
  if (conversion.minimumOutputEnforcement !== "VERIFIED_IN_TRANSACTION") {
    throw new V2ValidationError("conversion.minimumOutputEnforcement", "an available conversion must have its minimum output verified");
  }
  if (conversion.inputMint !== quote.customerDebit.mint || conversion.inputAtomic !== debit ||
      conversion.outputMint !== quote.settlement.mint || conversion.paymentAtomic !== paymentAmountAtomic) {
    throw new V2ValidationError("conversion", "input must be the exact debit and output the settlement asset");
  }
  const payment = atomicToBigInt(paymentAmountAtomic);
  const minimum = atomicToBigInt(conversion.minimumOutputAtomic);
  const expected = atomicToBigInt(conversion.expectedOutputAtomic);
  if (minimum < payment) {
    throw new V2ValidationError("conversion.minimumOutputAtomic", "must cover the payment amount");
  }
  if (expected < minimum) {
    throw new V2ValidationError("conversion.expectedOutputAtomic", "must be at least the guaranteed minimum");
  }
  if (
    atomicToBigInt(conversion.minimumSurplusAtomic) !== minimum - payment ||
    atomicToBigInt(conversion.expectedSurplusAtomic) !== expected - payment ||
    conversion.surplusRecipient !== "CUSTOMER"
  ) {
    throw new V2ValidationError("conversion", "surplus must be the output above the payment and belong to the customer");
  }
  if (conversion.slippageBps < 0 || conversion.slippageBps > MAX_SLIPPAGE_BPS) {
    throw new V2ValidationError("conversion.slippageBps", `must be from 0 to ${MAX_SLIPPAGE_BPS}`);
  }
  const isSolFunding = quote.customerDebit.decimals === 9 && quote.customerDebit.symbol === "SOL";
  if (isSolFunding !== (fees.fundingLamports === debit) || (!isSolFunding && fees.fundingLamports !== "0")) {
    throw new V2ValidationError("fees.fundingLamports", "is the swap input for SOL funding and zero otherwise");
  }
}

/**
 * Binds every row to one intent, network and settlement before callers index by quote ID.
 *
 * Inputs:
 *   quotes - The entire batch, including unavailable options.
 *   binding - Trusted batch terms, or the first row when validating a standalone batch.
 *
 * Returns: Nothing.
 *
 * Errors: V2ValidationError for an invalid or repeated ID or mismatched batch terms.
 */
export function assertQuoteBatch(
  quotes: readonly FundingQuote[],
  binding: Pick<FundingQuote, "intentId" | "cluster" | "settlement"> | undefined = quotes[0],
): void {
  if (binding === undefined) return;
  const ids = new Set<string>();
  for (const [i, quote] of quotes.entries()) {
    const id = parseUuid(quote.quoteId, "quotes[" + i + "].quoteId").toLowerCase();
    if (ids.has(id)) throw new V2ValidationError("quotes", "duplicate quote identity");
    ids.add(id);
    if (quote.intentId !== binding.intentId || quote.cluster !== binding.cluster ||
        quote.settlement.mint !== binding.settlement.mint || quote.settlement.amountAtomic !== binding.settlement.amountAtomic ||
        quote.settlement.decimals !== binding.settlement.decimals || quote.settlement.symbol !== binding.settlement.symbol) {
      throw new V2ValidationError("quotes", "must belong to the same intent and cluster and settle the same exact asset and amount");
    }
  }
}

/**
 * Gives the automatic recommendation exclusion for one quote.
 *
 * Inputs:
 *   quote - Quote from a validated batch.
 *   now - Trusted selection time, when provided.
 *
 * Returns: An existing decision exclusion code, or null for an eligible quote.
 *
 * Errors: None.
 */
export function fundingQuoteExclusion(quote: FundingQuote, now?: Date): (typeof DECISION_EXCLUSIONS)[number] | null {
  if (quote.availability !== "AVAILABLE") return "UNAVAILABLE";
  if (quote.route === FundingRoute.JUPITER_LEND_BORROW) return "BORROWING_NEVER_RECOMMENDED";
  if (quote.expiresAt === null || !Number.isFinite(Date.parse(quote.expiresAt)) ||
      (now !== undefined && !(Date.parse(quote.expiresAt) > now.getTime()))) return "EXPIRED";
  if (!priceProtectionAllowsRecommendation(quote.priceProtection)) return "PRICE_PROTECTION";
  const protection = quote.priceProtection;
  if (now !== undefined && protection?.decision === "ELIGIBLE") {
    const ageMs = now.getTime() - Date.parse(protection.execution.quoteFetchedAt);
    if (!(ageMs <= protection.policy.maxQuoteAgeSeconds * 1000)) return "EXPIRED";
    for (const reference of [protection.reference.input, protection.reference.output, protection.reference.sol]) {
      if (reference !== null && !(now.getTime() - Date.parse(reference.observedAt) <= protection.policy.maxReferenceAgeSeconds * 1000)) {
        return "PRICE_PROTECTION";
      }
    }
  }
  return null;
}

/**
 * Lists recommendation candidates with direct routes first and ties in validated batch order.
 *
 * Inputs: quotes - Entire batch. now - Trusted selection time, when available.
 *
 * Returns: Ordered eligible candidates.
 *
 * Errors: V2ValidationError for an invalid batch.
 */
export function eligibleFundingQuotes(quotes: readonly FundingQuote[], now?: Date): FundingQuote[] {
  assertQuoteBatch(quotes);
  return quotes.filter((quote) => fundingQuoteExclusion(quote, now) === null)
    .sort((a, b) => Number(b.route === FundingRoute.DIRECT) - Number(a.route === FundingRoute.DIRECT));
}

/**
 * Compares only automatically eligible options using their quoted economics.
 *
 * Inputs:
 *   quotes - Full quote batch.
 *   now - Trusted selection time.
 *
 * Returns: A complete comparison or its existing unavailable reason.
 *
 * Errors: V2ValidationError for a malformed batch or missing economics object.
 */
export function compareEligibleFundingCosts(quotes: readonly FundingQuote[], now: Date): CostComparison {
  return compareFundingCosts(eligibleFundingQuotes(quotes, now).map((quote) => {
    if (quote.economics === null) throw new V2ValidationError("economics", "required for an available quote");
    return { quoteId: quote.quoteId, economics: quote.economics };
  }));
}

/**
 * Requires matching expected and worst-case costs for every comparable candidate.
 *
 * Inputs:
 *   eligible - The eligible subset of a validated batch.
 *   comparison - The cost evidence at selection time.
 *
 * Returns: Conservative costs keyed by quote ID, or null for incomplete or contradictory evidence.
 *
 * Errors: None for parsed quote and comparison values.
 */
export function eligibleFundingCosts(eligible: readonly FundingQuote[], comparison: CostComparison): Map<Uuid, bigint> | null {
  if (comparison.status !== "AVAILABLE" || eligible.length < 2) return null;
  const ids = comparison.entries.map((entry) => entry.quoteId.toLowerCase());
  if (new Set(ids).size !== ids.length) return null;
  const byQuote = new Map(comparison.entries.map((entry) => [entry.quoteId, entry]));
  const costs = new Map<Uuid, bigint>();
  for (const quote of eligible) {
    const entry = byQuote.get(quote.quoteId);
    const economics = quote.economics;
    if (entry === undefined || economics?.status !== "AVAILABLE" ||
        entry.expectedCostUsdMicros !== economics.expectedCostUsdMicros ||
        entry.conservativeCostUsdMicros !== economics.conservativeCostUsdMicros) return null;
    costs.set(quote.quoteId, BigInt(entry.conservativeCostUsdMicros));
  }
  return costs;
}

/**
 * Chooses the recommended option by fixed rules:
 *   1. the user's preferred funding mint, when that option is available;
 *   2. when costs are comparable, the lowest conservative cost (ties go to
 *      the direct option, then to original display order);
 *   3. otherwise the direct option;
 *   4. otherwise the first eligible option in the original display order.
 *
 * Inputs:
 *   quotes - The authoritative batch in its original display order.
 *   comparison - Cost comparison of the available options.
 *   preferences - The intent's funding preferences.
 *
 * Returns:
 *   The recommendation, or mode NONE when nothing is available.
 *
 * Errors: V2ValidationError for an invalid batch.
 */
export function recommendQuote(
  quotes: readonly FundingQuote[],
  comparison: CostComparison,
  preferences: FundingPreferences,
  now?: Date,
): Recommendation {
  const available = eligibleFundingQuotes(quotes, now);
  const evidence = (chosen: FundingQuote[], costBased = false) => ({
    quoteIds: chosen.map((quote) => quote.quoteId),
    marketAssetKeys: costBased ? [...new Set(chosen.flatMap((quote) =>
      quote.economics?.status === "AVAILABLE"
        ? [quote.economics.priceKeys.funding, quote.economics.priceKeys.settlement, ...(quote.economics.priceKeys.sol === null ? [] : [quote.economics.priceKeys.sol])]
        : []))] : [],
  });
  if (available.length === 0) {
    return {
      quoteId: null,
      mode: "NONE",
      reasons: [],
      explanation: "No funding option is available for this payment right now.",
      evidence: evidence([]),
    };
  }
  const describe = (quote: FundingQuote, reasons: RecommendationReason[], explanation: string, costBased = false): Recommendation => {
    if (quote.fees?.feePayer === "PAYBLO") {
      reasons.push("NETWORK_FEE_COVERED_BY_PAYBLO");
      explanation += " Payblo covers the network fee.";
    }
    return { quoteId: quote.quoteId, mode: "DETERMINISTIC", reasons, explanation, evidence: evidence(available, costBased) };
  };
  if (available.length === 1) {
    const only = available[0]!;
    return describe(only, ["ONLY_AVAILABLE_OPTION"], only.route === "DIRECT"
      ? "You hold enough of the payment asset, so no conversion is needed."
      : "This is the only option available for this payment.");
  }
  const preferred = preferences.preferredFundingMint === null
    ? undefined
    : available.find((quote) => quote.customerDebit.mint === preferences.preferredFundingMint);
  if (preferred !== undefined) {
    return describe(preferred, ["USER_PREFERRED_ASSET"], "This uses the funding asset you prefer.");
  }
  const costs = eligibleFundingCosts(available, comparison);
  if (costs !== null) {
    const ranked = [...available].sort((a, b) => {
      const difference = costs.get(a.quoteId)! - costs.get(b.quoteId)!;
      return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    });
    const best = ranked[0]!;
    return describe(best, ["LOWEST_CONSERVATIVE_COST"], "This option has the lowest cost even in the worst case allowed by its terms.", true);
  }
  const direct = available.find((quote) => quote.route === "DIRECT");
  if (direct !== undefined) {
    return describe(direct, ["NO_CONVERSION_NEEDED", "COST_COMPARISON_UNAVAILABLE"],
      "No conversion is needed. A cost comparison is not available right now.");
  }
  return describe(available[0]!, ["COST_COMPARISON_UNAVAILABLE"], "A cost comparison is not available right now.");
}

/** Fields Payblo relies on from a Jupiter Swap V2 `/build` response. */
export type CheckedSwapBuild = {
  inAmountAtomic: AtomicAmount;
  expectedOutputAtomic: AtomicAmount;
  minimumOutputAtomic: AtomicAmount;
};

/**
 * Checks a Jupiter Swap V2 `/build` response against what was asked for.
 *
 * On 12 December 2026 the live `/build` endpoint accepted `swapMode=ExactOut`
 * but silently returned an exact-input swap that treated the amount as input.
 * A response is therefore never trusted to have honoured the request: the
 * mode, mints and input amount are compared, and the guaranteed minimum
 * output must cover the payment.
 *
 * Inputs:
 *   response - Parsed JSON body from `/swap/v2/build`.
 *   expected.inputMint - Funding mint requested.
 *   expected.outputMint - Settlement mint requested.
 *   expected.inAmountAtomic - Exact input requested.
 *   expected.paymentAmountAtomic - Amount the recipient must receive.
 *
 * Returns:
 *   The input, expected output and guaranteed minimum output.
 *
 * Errors:
 *   V2ValidationError - If any field is missing or malformed, the mode is not
 *   ExactIn, a mint or the input differs, or the minimum output is below the
 *   payment or above the expected output.
 */
export function checkSwapBuildResponse(
  response: unknown,
  expected: { inputMint: string; outputMint: string; inAmountAtomic: AtomicAmount; paymentAmountAtomic: AtomicAmount },
): CheckedSwapBuild {
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    throw new V2ValidationError("swapBuild", "must be an object");
  }
  const body = response as Record<string, unknown>;
  if (body["swapMode"] !== "ExactIn") {
    throw new V2ValidationError("swapBuild.swapMode", "must be ExactIn");
  }
  if (body["inputMint"] !== expected.inputMint || body["outputMint"] !== expected.outputMint) {
    throw new V2ValidationError("swapBuild.mints", "do not match the request");
  }
  const inAmountAtomic = parseAtomicAmount(body["inAmount"], "swapBuild.inAmount");
  if (inAmountAtomic !== expected.inAmountAtomic) {
    throw new V2ValidationError("swapBuild.inAmount", "differs from the requested input");
  }
  const expectedOutputAtomic = parseAtomicAmount(body["outAmount"], "swapBuild.outAmount");
  const minimumOutputAtomic = parseAtomicAmount(body["otherAmountThreshold"], "swapBuild.otherAmountThreshold");
  if (atomicToBigInt(minimumOutputAtomic) < atomicToBigInt(expected.paymentAmountAtomic)) {
    throw new V2ValidationError("swapBuild.otherAmountThreshold", "does not cover the payment");
  }
  if (atomicToBigInt(minimumOutputAtomic) > atomicToBigInt(expectedOutputAtomic)) {
    throw new V2ValidationError("swapBuild.otherAmountThreshold", "exceeds the expected output");
  }
  return { inAmountAtomic, expectedOutputAtomic, minimumOutputAtomic };
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

const atomicOrZero = (value: unknown, path: string) => parseAtomicAmount(value, path, { allowZero: true });

/**
 * Validates one quote of a quote set and checks its invariants.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The quote.
 *
 * Errors:
 *   V2ValidationError - If malformed or breaking an invariant of
 *   assertQuoteInvariants (expiry is not checked against the local clock).
 */
export function parseFundingQuote(value: unknown, path: string): FundingQuote {
  const o: JsonObject = readResponseObject(value, path);
  const debit = readField(o, "customerDebit", path, readResponseObject);
  const debitPath = `${path}.customerDebit`;
  const quote: FundingQuote = {
    quoteId: readField(o, "quoteId", path, parseUuid),
    intentId: readField(o, "intentId", path, parseUuid),
    cluster: readField(o, "cluster", path, (v, p) => parseEnumValue(v, p, CLUSTERS)),
    route: readField(o, "route", path, (v, p) => parseEnumValue(v, p, Object.values(FundingRoute))),
    availability: readField(o, "availability", path, (v, p) => parseEnumValue(v, p, ["AVAILABLE", "UNAVAILABLE"] as const)),
    unavailableReason: readNullable(o, "unavailableReason", path, (v, p) => parseEnumValue(v, p, Object.values(UnavailableReason))),
    shortfalls: readNullable(o, "shortfalls", path, (v, p) => readResponseArray(v, p, 8, (item, q) => {
      const s = readResponseObject(item, q);
      return {
        balance: readField(s, "balance", q, (x, r) => parseEnumValue(x, r, ["TOKEN", "LAMPORTS"] as const)),
        mint: readNullable(s, "mint", q, parseSolanaAddress),
        symbol: readField(s, "symbol", q, (x, r) => parseText(x, r, 16)),
        decimals: readField(s, "decimals", q, (x, r) => parseIntegerValue(x, r)),
        requiredAtomic: readField(s, "requiredAtomic", q, atomicOrZero),
        availableAtomic: readField(s, "availableAtomic", q, atomicOrZero),
        shortfallAtomic: readField(s, "shortfallAtomic", q, (x, r) => parseAtomicAmount(x, r)),
      };
    })),
    customerDebit: {
      mint: readField(debit, "mint", debitPath, parseSolanaAddress),
      symbol: readField(debit, "symbol", debitPath, (v, p) => parseText(v, p, 16)),
      decimals: readField(debit, "decimals", debitPath, (v, p) => parseIntegerValue(v, p)),
      amountAtomic: readNullable(debit, "amountAtomic", debitPath, (v, p) => parseAtomicAmount(v, p)),
    },
    settlement: readField(o, "settlement", path, parseIntentTokenAmount),
    fees: readNullable(o, "fees", path, (v, p) => {
      const f = readResponseObject(v, p);
      return {
        feePayer: readField(f, "feePayer", p, (x, q) => parseEnumValue(x, q, ["PAYBLO", "CUSTOMER"] as const)),
        lamportLiabilities: readField(f, "lamportLiabilities", p, parseLamportLiabilities),
        fundingLamports: readField(f, "fundingLamports", p, atomicOrZero),
        customerLamportsRequired: readField(f, "customerLamportsRequired", p, atomicOrZero),
        paybloMaxFeeLamports: readField(f, "paybloMaxFeeLamports", p, atomicOrZero),
        serviceFeeAtomic: readField(f, "serviceFeeAtomic", p, atomicOrZero),
      };
    }),
    borrow: o["borrow"] === undefined || o["borrow"] === null ? null : parseLendTerms(o["borrow"], `${path}.borrow`),
    conversion: readNullable(o, "conversion", path, (v, p) => {
      const c = readResponseObject(v, p);
      return {
        provider: readField(c, "provider", p, (x, q) => parseEnumValue(x, q, ["jupiter"] as const)),
        api: readField(c, "api", p, (x, q) => parseEnumValue(x, q, ["swap/v2/build"] as const)),
        swapMode: readField(c, "swapMode", p, (x, q) => parseEnumValue(x, q, ["EXACT_IN"] as const)),
        inputMint: readField(c, "inputMint", p, parseSolanaAddress),
        inputAtomic: readField(c, "inputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        outputMint: readField(c, "outputMint", p, parseSolanaAddress),
        expectedOutputAtomic: readField(c, "expectedOutputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        minimumOutputAtomic: readField(c, "minimumOutputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        paymentAtomic: readField(c, "paymentAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        expectedSurplusAtomic: readField(c, "expectedSurplusAtomic", p, atomicOrZero),
        minimumSurplusAtomic: readField(c, "minimumSurplusAtomic", p, atomicOrZero),
        surplusRecipient: readField(c, "surplusRecipient", p, (x, q) => parseEnumValue(x, q, ["CUSTOMER"] as const)),
        slippageBps: readField(c, "slippageBps", p, (x, q) => parseIntegerValue(x, q)),
        priceImpactPct: readNullable(c, "priceImpactPct", p, (x, q) => parseDecimalString(x, q)),
        routeLabels: readField(c, "routeLabels", p, (x, q) => readResponseArray(x, q, 16, (label, r) => parseText(label, r, 64))),
        providerContextSlot: readField(c, "providerContextSlot", p, atomicOrZero),
        fetchedAt: readField(c, "fetchedAt", p, parseIsoTimestamp),
        minimumOutputEnforcement: readField(c, "minimumOutputEnforcement", p, (x, q) =>
          parseEnumValue(x, q, ["NOT_QUALIFIED", "VERIFIED_IN_TRANSACTION"] as const)),
      };
    }),
    economics: readNullable(o, "economics", path, parseFundingEconomics),
    ...(o["priceProtection"] === undefined ? {} : { priceProtection: readNullable(o, "priceProtection", path, parsePriceProtection) }),
    createdAt: readField(o, "createdAt", path, parseIsoTimestamp),
    expiresAt: readNullable(o, "expiresAt", path, parseIsoTimestamp),
  };
  assertQuoteInvariants(quote, quote.settlement.amountAtomic, null);
  return quote;
}

/**
 * Validates a quote set: every quote, the comparison and the
 * recommendation, and their cross-references.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The quote set.
 *
 * Errors:
 *   V2ValidationError - If malformed; if quotes disagree on intent or
 *   settlement; if the recommendation names an unknown or unavailable quote;
 *   if a comparison entry names a quote that is not available, or its costs
 *   differ from that quote's economics.
 */
export function parseQuoteSet(value: unknown): QuoteSet {
  const o = readResponseObject(value, "");
  const intentId = readField(o, "intentId", "", parseUuid);
  const quotes = readField(o, "quotes", "", (v, p) => readResponseArray(v, p, 16, parseFundingQuote));
  const first = quotes[0];
  if (first !== undefined) assertQuoteBatch(quotes, { ...first, intentId });
  const generatedAt = readField(o, "generatedAt", "", parseIsoTimestamp);
  const generated = new Date(generatedAt);
  const available = new Map(quotes.filter((quote) => quote.availability === "AVAILABLE").map((quote) => [quote.quoteId, quote]));
  const comparison = readField(o, "comparison", "", parseCostComparison);
  if (comparison.status === "AVAILABLE") {
    const compared = new Set<string>();
    for (const entry of comparison.entries) {
      if (compared.has(entry.quoteId.toLowerCase())) throw new V2ValidationError("comparison.entries", "duplicate cost evidence");
      compared.add(entry.quoteId.toLowerCase());
      const quote = available.get(entry.quoteId);
      if (quote === undefined || quote.economics?.status !== "AVAILABLE" ||
          quote.economics.expectedCostUsdMicros !== entry.expectedCostUsdMicros ||
          quote.economics.conservativeCostUsdMicros !== entry.conservativeCostUsdMicros) {
        throw new V2ValidationError("comparison.entries", "must match the available quotes' economics");
      }
    }
    const eligible = quotes.filter((quote) => fundingQuoteExclusion(quote, generated) === null);
    if (eligible.length >= 2 && eligibleFundingCosts(eligible, comparison) === null) {
      throw new V2ValidationError("comparison.entries", "must cover every eligible quote");
    }
    if (!compared.has(comparison.lowestExpectedCostQuoteId) || !compared.has(comparison.lowestConservativeCostQuoteId)) {
      throw new V2ValidationError("comparison", "lowest costs must refer to compared quotes");
    }
  }
  const rec = readField(o, "recommendation", "", readResponseObject);
  const evidence = readField(rec, "evidence", "recommendation", readResponseObject);
  const recommendation: Recommendation = {
    quoteId: readNullable(rec, "quoteId", "recommendation", parseUuid),
    mode: readField(rec, "mode", "recommendation", (v, p) => parseEnumValue(v, p, ["DETERMINISTIC", "MODEL_ASSISTED", "NONE"] as const)),
    reasons: readField(rec, "reasons", "recommendation", (v, p) =>
      readResponseArray(v, p, 8, (r, q) => parseEnumValue(r, q, Object.values(RecommendationReason)))),
    explanation: readField(rec, "explanation", "recommendation", (v, p) => parseText(v, p, 280)),
    evidence: {
      quoteIds: readField(evidence, "quoteIds", "recommendation.evidence", (v, p) => readResponseArray(v, p, 16, parseUuid)),
      marketAssetKeys: readField(evidence, "marketAssetKeys", "recommendation.evidence", (v, p) =>
        readResponseArray(v, p, 16, (k, q) => parseText(k, q, 128))),
    },
  };
  const selected = recommendation.quoteId === null ? undefined : available.get(recommendation.quoteId);
  if ((recommendation.mode === "NONE") !== (recommendation.quoteId === null) ||
      (recommendation.quoteId !== null && (selected === undefined || fundingQuoteExclusion(selected, generated) !== null))) {
    throw new V2ValidationError("recommendation.quoteId", "must name an eligible quote, or be null exactly when mode is NONE");
  }
  return {
    intentId,
    intentVersion: readField(o, "intentVersion", "", (v, p) => parseIntegerValue(v, p, 1)),
    quotes,
    recommendation,
    comparison,
    market: readField(o, "market", "", (v, p) => readResponseArray(v, p, 16, parseReferencePrice)),
    generatedAt,
    ...(o.intelligence === undefined ? {} : { intelligence: parseFundingIntelligence(o.intelligence) }),
    ...(o.decision === undefined ? {} : { decision: parseFundingDecision(o.decision, quotes) }),
  };
}

/**
 * Parses QuoteSet.decision: every id must name a quote of the set, and a borrow quote is never eligible.
 *
 * Errors: V2ValidationError.
 */
function parseFundingDecision(value: unknown, quotes: readonly FundingQuote[]): FundingDecision {
  const o = readResponseObject(value, "decision");
  const ids = new Set(quotes.map((q) => q.quoteId as string));
  const borrow = new Set(quotes.filter((q) => q.route === FundingRoute.JUPITER_LEND_BORROW).map((q) => q.quoteId as string));
  const id = (v: unknown, path: string): string => { if (typeof v !== "string" || !ids.has(v)) throw new V2ValidationError(path, "must name a quote of this set"); return v; };
  const arr = (v: unknown, path: string): unknown[] => { if (!Array.isArray(v) || v.length > 16) throw new V2ValidationError(path, "must be a short array"); return v; };
  const int = (v: unknown, path: string, nullable = false): number | null => {
    if (nullable && v === null) return null;
    if (typeof v !== "number" || !Number.isInteger(v)) throw new V2ValidationError(path, "must be an integer");
    return v;
  };
  const recommended = o["recommendedQuoteId"] === null ? null : id(o["recommendedQuoteId"], "decision.recommendedQuoteId");
  const history = o["verifiedHistory"];
  return {
    recommendedQuoteId: recommended,
    eligibleQuoteIds: arr(o["eligibleQuoteIds"], "decision.eligibleQuoteIds").map((v, i) => {
      const q = id(v, `decision.eligibleQuoteIds[${i}]`);
      if (borrow.has(q)) throw new V2ValidationError(`decision.eligibleQuoteIds[${i}]`, "a borrow quote is never eligible for recommendation");
      return q;
    }),
    excluded: arr(o["excluded"], "decision.excluded").map((v, i) => {
      const e = readResponseObject(v, `decision.excluded[${i}]`);
      return { quoteId: id(e["quoteId"], `decision.excluded[${i}].quoteId`), reason: parseEnumValue(e["reason"], `decision.excluded[${i}].reason`, DECISION_EXCLUSIONS) };
    }),
    costPremiumBps: int(o["costPremiumBps"], "decision.costPremiumBps", true),
    marketFreshness: arr(o["marketFreshness"], "decision.marketFreshness").map((v, i) => {
      const m = readResponseObject(v, `decision.marketFreshness[${i}]`);
      if (typeof m["assetKey"] !== "string" || typeof m["observedAt"] !== "string" || typeof m["stale"] !== "boolean") throw new V2ValidationError(`decision.marketFreshness[${i}]`, "is malformed");
      return { assetKey: m["assetKey"], observedAt: m["observedAt"], ageSeconds: int(m["ageSeconds"], `decision.marketFreshness[${i}].ageSeconds`)!, stale: m["stale"] };
    }),
    verifiedHistory: history === null ? null : arr(history, "decision.verifiedHistory").map((v, i) => {
      const h = readResponseObject(v, `decision.verifiedHistory[${i}]`);
      return { route: parseEnumValue(h["route"], `decision.verifiedHistory[${i}].route`, Object.values(FundingRoute)) as FundingRoute,
        finalized: int(h["finalized"], "finalized")!, failed: int(h["failed"], "failed")!, notLanded: int(h["notLanded"], "notLanded")!,
        realizedVsQuotedBps: int(h["realizedVsQuotedBps"], "realizedVsQuotedBps", true), medianSubmitToFinalizedMs: int(h["medianSubmitToFinalizedMs"], "medianSubmitToFinalizedMs", true) };
    }),
    disclosures: arr(o["disclosures"], "decision.disclosures").map((v, i) => {
      const d = readResponseObject(v, `decision.disclosures[${i}]`);
      return { quoteId: id(d["quoteId"], `decision.disclosures[${i}].quoteId`), codes: arr(d["codes"], "codes").map((c, k) => parseEnumValue(c, `decision.disclosures[${i}].codes[${k}]`, RISK_DISCLOSURES)) };
    }),
  };
}

/** Parses QuoteSet.intelligence. */
function parseFundingIntelligence(value: unknown): FundingIntelligence {
  const o = readResponseObject(value, "intelligence");
  const p = "intelligence";
  return {
    source: readField(o, "source", p, (v, q) => parseEnumValue(v, q, ["RULES", "PREFERENCE", "ONLY_OPTION", "ADVISOR_AGREED", "ADVISOR_ADOPTED", "NONE"] as const)),
    advisor: readField(o, "advisor", p, (v, q) => parseEnumValue(v, q, ["OFF", "CONSULTED", "NOT_NEEDED", "UNAVAILABLE"] as const)),
    fallbackReason: readNullable(o, "fallbackReason", p, (v, q) => parseEnumValue(v, q, ["ADVISOR_OFF", "ADVISOR_TIMEOUT", "ADVISOR_UNAUTHORIZED", "ADVISOR_ERROR",
      "ADVISOR_ABSTAINED", "COST_PREMIUM_ABOVE_LIMIT", "COST_COMPARISON_UNAVAILABLE"] as const)),
    model: readNullable(o, "model", p, (v, q) => parseText(v, q, 64)),
    latencyMs: readNullable(o, "latencyMs", p, (v, q) => parseIntegerValue(v, q, 0)),
    preferenceApplied: readField(o, "preferenceApplied", p, (v, q) => { if (typeof v !== "boolean") throw new V2ValidationError(q, "must be a boolean"); return v; }),
    borrowingExcluded: readField(o, "borrowingExcluded", p, (v, q) => { if (v !== true) throw new V2ValidationError(q, "must be true"); return true as const; }),
    marketStale: readField(o, "marketStale", p, (v, q) => { if (typeof v !== "boolean") throw new V2ValidationError(q, "must be a boolean"); return v; }),
  };
}

