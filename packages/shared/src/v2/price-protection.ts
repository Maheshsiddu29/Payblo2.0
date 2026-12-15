import {
  type JsonObject,
  V2ValidationError,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseText,
  readField,
  readNullable,
  readResponseArray,
  readResponseObject,
} from "./codec.ts";
import { type ReferencePrice, divideRounded, valueUsdMicros } from "./economics.ts";

/**
 * Execution price protection (M6.2.5): a deterministic check that a conversion's executable terms are not materially
 * worse than an independent market reference, applied to every funding quote that converts an asset (Pay and Send both
 * fund through the same intent quotes; borrowing has no conversion to protect and reports NOT_APPLICABLE).
 *
 * Sources: CoinGecko gives the market reference (USD per whole token, with its own observation time). Jupiter gives the
 * executable quote: expected output and the guaranteed minimum output enforced in the transaction. Neither stablecoin is
 * assumed to be worth exactly USD 1: the output asset is valued at its own reference.
 *
 * For a fixed-input sale of `input` for `output`:
 *   reference output  = input x P(input) / P(output), decimals normalized
 *   expected adverse  = 1 - expected output / reference output
 *   worst-case adverse = 1 - guaranteed minimum output / reference output
 * Positive is worse than the reference; negative is better. Price impact and any provider fee are already inside the
 * expected and minimum outputs, so they are reported but never added again. Separately charged costs (network fee,
 * non-recoverable rent, a platform fee) are added once, valued at the SOL reference, for the total funding cost.
 *
 * All arithmetic is integer: prices are exact decimals turned into rationals, basis points round toward the adverse
 * side (CEIL), so the check never understates a deviation. No floating point decides anything.
 *
 * Policy (candidate, configurable; not an approved production default):
 *   expected adverse <= eligibleBps (50)           ELIGIBLE
 *   expected adverse > refreshBps (50)            refresh the reference and the executable quote once, then:
 *     <= acceptanceBps (100)                      ELIGIBLE, with ELEVATED_DEVIATION
 *     <= rejectBps (200)                          ACCEPTANCE_REQUIRED (never recommended; explicit customer acceptance) or
 *                                                 REJECTED when the policy does not permit acceptance
 *   worst-case adverse > rejectBps (200)          REJECTED, whatever the expected figure
 *   reference missing, stale or unreliable        REJECTED (fail closed for this route only)
 *   executable quote older than maxQuoteAgeSeconds REQUOTE_REQUIRED
 */

export const PRICE_PROTECTION_DECISIONS = ["NOT_APPLICABLE", "ELIGIBLE", "ACCEPTANCE_REQUIRED", "REJECTED", "REQUOTE_REQUIRED"] as const;
export type PriceProtectionDecision = (typeof PRICE_PROTECTION_DECISIONS)[number];

export const PRICE_PROTECTION_REASONS = [
  "NO_CONVERSION", "WITHIN_TOLERANCE", "FAVORABLE_EXECUTION", "ELEVATED_DEVIATION", "REFRESHED", "DEVIATION_ABOVE_ACCEPTANCE_THRESHOLD",
  "WORST_CASE_ABOVE_REJECT_THRESHOLD", "ACCEPTANCE_NOT_PERMITTED", "REFERENCE_MISSING", "REFERENCE_STALE", "STABLECOIN_REFERENCE_UNRELIABLE",
  "FEE_REFERENCE_MISSING", "UNSUPPORTED_ASSET", "DECIMALS_MISMATCH", "INVALID_TERMS", "QUOTE_TOO_OLD",
] as const;
export type PriceProtectionReason = (typeof PRICE_PROTECTION_REASONS)[number];

export type PriceProtectionPolicy = {
  version: string;
  eligibleBps: number;
  refreshBps: number;
  acceptanceBps: number;
  rejectBps: number;
  /** Whether a route between acceptanceBps and rejectBps may be prepared with explicit customer acceptance. */
  allowExplicitAcceptance: boolean;
  /** A reference older than this (by its own observation time) fails closed. */
  maxReferenceAgeSeconds: number;
  /** The executable quote must be at most this old when evaluated. */
  maxQuoteAgeSeconds: number;
  /** A stablecoin output whose reference is further than this from USD 1.00 makes the comparison unreliable. */
  stablecoinMaxDeviationBps: number;
};

/** The candidate policy for local evaluation (M6.2.5). Calibrated, not approved: see evidence/m6/M6.2-PRICE-PROTECTION.md. */
export const CANDIDATE_PRICE_PROTECTION_POLICY: PriceProtectionPolicy = {
  version: "pp-candidate-2026-12-14", eligibleBps: 50, refreshBps: 50, acceptanceBps: 100, rejectBps: 200, allowExplicitAcceptance: true,
  maxReferenceAgeSeconds: 120, maxQuoteAgeSeconds: 30, stablecoinMaxDeviationBps: 100,
};

export type ReferenceView = { assetKey: string; usdPrice: string; observedAt: string; ageSeconds: number; stale: boolean };

/** What the API returns per conversion quote, and what is stored with it and bound at prepare. */
export type PriceProtection = {
  policy: PriceProtectionPolicy;
  decision: PriceProtectionDecision;
  reasons: PriceProtectionReason[];
  /** The reference and executable quote were refreshed once because the first deviation was above refreshBps. */
  refreshed: boolean;
  reference: { input: ReferenceView | null; output: ReferenceView | null; sol: ReferenceView | null; referenceOutputAtomic: string | null };
  execution: {
    inputAtomic: string; inputDecimals: number; outputDecimals: number;
    expectedOutputAtomic: string; minimumOutputAtomic: string;
    /** USD per whole input token: the reference, what the expected output implies, and what the minimum output implies. */
    referenceUsdPerInput: string | null; expectedUsdPerInput: string | null; worstCaseUsdPerInput: string | null;
    quoteFetchedAt: string;
  };
  deviation: {
    expectedAdverseBps: number | null;
    worstCaseAdverseBps: number | null;
    /** The slippage tolerance the quote carries (expected -> minimum). Already inside worstCaseAdverseBps. */
    slippageToleranceBps: number;
    /** Output stablecoin reference vs USD 1.00, in bps (absolute). */
    stablecoinReferenceDeviationBps: number | null;
  };
  fees: {
    networkFeeLamports: string;
    networkFeeUsdMicros: string | null;
    networkFeeBps: number | null;
    platformFeeAtomic: string;
    /** Provider-reported price impact, informational: already inside the outputs, never added again. */
    providerPriceImpactPct: string | null;
  };
  totalFundingCost: { expectedBps: number | null; worstCaseBps: number | null };
  requoteRequired: boolean;
  acceptancePermitted: boolean;
  evaluatedAt: string;
};

/** Inputs for one evaluation. */
export type PriceProtectionInput = {
  inputAtomic: bigint;
  inputDecimals: number;
  /** The decimals Payblo's asset registry knows for the input mint (mismatch fails closed). */
  knownInputDecimals: number;
  outputDecimals: number;
  knownOutputDecimals: number;
  expectedOutputAtomic: bigint;
  minimumOutputAtomic: bigint;
  slippageBps: number;
  inputReference: ReferencePrice | null;
  outputReference: ReferencePrice | null;
  /** The output is a USD stablecoin (its reference is checked against USD 1.00). */
  outputIsUsdStablecoin: boolean;
  /** SOL reference, for separately charged network fees. */
  solReference: ReferencePrice | null;
  networkFeeLamports: bigint;
  platformFeeAtomic: bigint;
  providerPriceImpactPct: string | null;
  quoteFetchedAt: Date;
  /** This is the evaluation after one refresh. */
  afterRefresh: boolean;
  now: Date;
};

type Rational = { n: bigint; d: bigint };

function rational(decimal: string): Rational | null {
  if (!/^[0-9]+(\.[0-9]+)?$/.test(decimal)) return null;
  const [whole, fraction = ""] = decimal.split(".");
  const n = BigInt((whole ?? "0") + fraction);
  return n > 0n ? { n, d: 10n ** BigInt(fraction.length) } : null;
}

/** A positive rational as a decimal string with `places` fraction digits, truncated. */
function decimal(n: bigint, d: bigint, places = 6): string {
  const scaled = divideRounded(n * 10n ** BigInt(places), d, "FLOOR");
  const s = scaled.toString().padStart(places + 1, "0");
  return `${s.slice(0, -places)}.${s.slice(-places)}`;
}

function referenceView(price: ReferencePrice | null, now: Date): ReferenceView | null {
  if (price === null) return null;
  return { assetKey: price.assetKey, usdPrice: price.usdPrice, observedAt: price.observedAt,
    ageSeconds: Math.max(0, Math.floor((now.getTime() - Date.parse(price.observedAt)) / 1000)), stale: price.stale };
}

function isStale(price: ReferencePrice, now: Date, policy: PriceProtectionPolicy): boolean {
  return price.stale || now.getTime() - Date.parse(price.observedAt) > policy.maxReferenceAgeSeconds * 1000;
}

/**
 * Evaluates price protection for one conversion. Pure and deterministic.
 *
 * Inputs:
 *   input - Terms, references and fees (see PriceProtectionInput).
 *   policy - Thresholds.
 *
 * Returns:
 *   The evaluation. decision REFRESH is never returned: a first evaluation above refreshBps returns
 *   REQUOTE_REQUIRED with reason ELEVATED_DEVIATION and afterRefresh false, which the caller answers by refreshing once.
 *
 * Errors: None (invalid input yields REJECTED with a reason).
 */
export function evaluatePriceProtection(input: PriceProtectionInput, policy: PriceProtectionPolicy): PriceProtection {
  const reasons: PriceProtectionReason[] = [];
  const base = (): PriceProtection => ({
    policy, decision: "REJECTED", reasons, refreshed: input.afterRefresh,
    reference: { input: referenceView(input.inputReference, input.now), output: referenceView(input.outputReference, input.now),
      sol: referenceView(input.solReference, input.now), referenceOutputAtomic: null },
    execution: { inputAtomic: input.inputAtomic.toString(), inputDecimals: input.inputDecimals, outputDecimals: input.outputDecimals,
      expectedOutputAtomic: input.expectedOutputAtomic.toString(), minimumOutputAtomic: input.minimumOutputAtomic.toString(),
      referenceUsdPerInput: input.inputReference?.usdPrice ?? null, expectedUsdPerInput: null, worstCaseUsdPerInput: null, quoteFetchedAt: input.quoteFetchedAt.toISOString() },
    deviation: { expectedAdverseBps: null, worstCaseAdverseBps: null, slippageToleranceBps: input.slippageBps, stablecoinReferenceDeviationBps: null },
    fees: { networkFeeLamports: input.networkFeeLamports.toString(), networkFeeUsdMicros: null, networkFeeBps: null, platformFeeAtomic: input.platformFeeAtomic.toString(),
      providerPriceImpactPct: input.providerPriceImpactPct },
    totalFundingCost: { expectedBps: null, worstCaseBps: null },
    requoteRequired: false, acceptancePermitted: false, evaluatedAt: input.now.toISOString(),
  });
  const reject = (reason: PriceProtectionReason, requote = false): PriceProtection => {
    reasons.push(reason);
    return { ...base(), decision: "REJECTED", requoteRequired: requote };
  };
  if (input.inputDecimals !== input.knownInputDecimals || input.outputDecimals !== input.knownOutputDecimals) return reject("DECIMALS_MISMATCH");
  if (input.inputAtomic <= 0n || input.minimumOutputAtomic <= 0n || input.expectedOutputAtomic < input.minimumOutputAtomic ||
      input.slippageBps < 0 || input.networkFeeLamports < 0n || input.platformFeeAtomic < 0n) return reject("INVALID_TERMS");
  if (input.inputReference === null || input.outputReference === null) return reject("REFERENCE_MISSING", true);
  if (isStale(input.inputReference, input.now, policy) || isStale(input.outputReference, input.now, policy)) return reject("REFERENCE_STALE", true);
  const pIn = rational(input.inputReference.usdPrice);
  const pOut = rational(input.outputReference.usdPrice);
  if (pIn === null || pOut === null) return reject("REFERENCE_MISSING", true);
  if (input.now.getTime() - input.quoteFetchedAt.getTime() > policy.maxQuoteAgeSeconds * 1000) {
    reasons.push("QUOTE_TOO_OLD");
    return { ...base(), decision: "REQUOTE_REQUIRED", requoteRequired: true };
  }
  const result = base();
  // Stablecoin reference vs par: |pOut - 1| in bps, rounded up.
  let stableBps: number | null = null;
  if (input.outputIsUsdStablecoin) {
    stableBps = Number(divideRounded((pOut.n > pOut.d ? pOut.n - pOut.d : pOut.d - pOut.n) * 10_000n, pOut.d, "CEIL"));
    result.deviation.stablecoinReferenceDeviationBps = stableBps;
    if (stableBps > policy.stablecoinMaxDeviationBps) return { ...result, decision: "REJECTED", reasons: [...reasons, "STABLECOIN_REFERENCE_UNRELIABLE"], requoteRequired: true };
  }
  // reference output (atomic) = A / B with A = in * pIn.n * pOut.d * 10^outDec, B = 10^inDec * pIn.d * pOut.n.
  const A = input.inputAtomic * pIn.n * pOut.d * 10n ** BigInt(input.outputDecimals);
  const B = 10n ** BigInt(input.inputDecimals) * pIn.d * pOut.n;
  const bps = (out: bigint) => Number(divideRounded((A - out * B) * 10_000n, A, "CEIL"));
  const expected = bps(input.expectedOutputAtomic);
  const worst = bps(input.minimumOutputAtomic);
  result.reference.referenceOutputAtomic = divideRounded(A, B, "FLOOR").toString();
  // USD per whole input token implied by an output: out/10^outDec * pOut / (in/10^inDec).
  const implied = (out: bigint) => decimal(out * pOut.n * 10n ** BigInt(input.inputDecimals), pOut.d * input.inputAtomic * 10n ** BigInt(input.outputDecimals));
  result.execution.expectedUsdPerInput = implied(input.expectedOutputAtomic);
  result.execution.worstCaseUsdPerInput = implied(input.minimumOutputAtomic);
  result.deviation.expectedAdverseBps = expected;
  result.deviation.worstCaseAdverseBps = worst;
  // Separately charged costs, once: network fee at the SOL reference; platform fee in output atomic.
  const referenceValueMicros = valueUsdMicros(input.inputAtomic, input.inputDecimals, input.inputReference.usdPrice, "FLOOR");
  let feeBps: number | null = null;
  if (input.networkFeeLamports === 0n) {
    feeBps = 0;
    result.fees.networkFeeUsdMicros = "0";
  } else if (input.solReference !== null && !isStale(input.solReference, input.now, policy) && rational(input.solReference.usdPrice) !== null && referenceValueMicros > 0n) {
    const feeMicros = valueUsdMicros(input.networkFeeLamports, 9, input.solReference.usdPrice, "CEIL");
    result.fees.networkFeeUsdMicros = feeMicros.toString();
    feeBps = Number(divideRounded(feeMicros * 10_000n, referenceValueMicros, "CEIL"));
  }
  if (feeBps === null) return { ...result, decision: "REJECTED", reasons: [...reasons, "FEE_REFERENCE_MISSING"], requoteRequired: true };
  const platformBps = input.platformFeeAtomic === 0n ? 0 : Number(divideRounded(input.platformFeeAtomic * B * 10_000n, A, "CEIL"));
  result.fees.networkFeeBps = feeBps;
  result.totalFundingCost = { expectedBps: expected + feeBps + platformBps, worstCaseBps: worst + feeBps + platformBps };

  if (worst > policy.rejectBps) return { ...result, decision: "REJECTED", reasons: [...reasons, "WORST_CASE_ABOVE_REJECT_THRESHOLD"] };
  if (expected <= policy.eligibleBps) {
    return { ...result, decision: "ELIGIBLE", reasons: [...reasons, expected < 0 ? "FAVORABLE_EXECUTION" : "WITHIN_TOLERANCE", ...(input.afterRefresh ? ["REFRESHED" as const] : [])] };
  }
  if (!input.afterRefresh && expected > policy.refreshBps) {
    // Ask the caller to refresh the reference and the executable quote once.
    return { ...result, decision: "REQUOTE_REQUIRED", reasons: [...reasons, "ELEVATED_DEVIATION"], requoteRequired: true };
  }
  const refreshed: PriceProtectionReason[] = input.afterRefresh ? ["REFRESHED"] : [];
  if (expected <= policy.acceptanceBps) return { ...result, decision: "ELIGIBLE", reasons: [...reasons, "ELEVATED_DEVIATION", ...refreshed] };
  if (!policy.allowExplicitAcceptance) return { ...result, decision: "REJECTED", reasons: [...reasons, "DEVIATION_ABOVE_ACCEPTANCE_THRESHOLD", "ACCEPTANCE_NOT_PERMITTED", ...refreshed] };
  return { ...result, decision: "ACCEPTANCE_REQUIRED", reasons: [...reasons, "DEVIATION_ABOVE_ACCEPTANCE_THRESHOLD", ...refreshed], acceptancePermitted: true };
}

/**
 * Whether a quote with this protection may be recommended or chosen by any advisor (rules or JEV) without explicit
 * customer acceptance. A route without a conversion carries priceProtection null and is unaffected.
 */
export function priceProtectionAllowsRecommendation(protection: { decision: PriceProtectionDecision } | null | undefined): boolean {
  return protection === null || protection === undefined || protection.decision === "ELIGIBLE" || protection.decision === "NOT_APPLICABLE";
}

const bpsOrNull = (o: JsonObject, key: string, path: string) => readNullable(o, key, path, (v, p) => {
  if (typeof v !== "number" || !Number.isInteger(v) || Math.abs(v) > 1_000_000) throw new V2ValidationError(p, "must be an integer number of basis points");
  return v;
});

function parseReference(v: unknown, p: string): ReferenceView {
  const o = readResponseObject(v, p);
  return { assetKey: readField(o, "assetKey", p, (x, q) => parseText(x, q, 64)), usdPrice: readField(o, "usdPrice", p, (x, q) => parseText(x, q, 40)),
    observedAt: readField(o, "observedAt", p, parseIsoTimestamp), ageSeconds: readField(o, "ageSeconds", p, (x, q) => parseIntegerValue(x, q)),
    stale: readField(o, "stale", p, parseBooleanValue) };
}

/**
 * Parses a quote's priceProtection (present on conversion quotes from servers with M6.2.5; absent on older ones).
 *
 * Errors: V2ValidationError when malformed or self-contradictory.
 */
export function parsePriceProtection(value: unknown, path: string): PriceProtection {
  const o = readResponseObject(value, path);
  const pol = readField(o, "policy", path, readResponseObject);
  const pp = `${path}.policy`;
  const int = (obj: JsonObject, key: string, p: string) => readField(obj, key, p, (x, q) => parseIntegerValue(x, q));
  const ref = readField(o, "reference", path, readResponseObject);
  const exe = readField(o, "execution", path, readResponseObject);
  const dev = readField(o, "deviation", path, readResponseObject);
  const fees = readField(o, "fees", path, readResponseObject);
  const total = readField(o, "totalFundingCost", path, readResponseObject);
  const text = (obj: JsonObject, key: string, p: string, n = 40) => readField(obj, key, p, (x, q) => parseText(x, q, n));
  const textOrNull = (obj: JsonObject, key: string, p: string, n = 40) => readNullable(obj, key, p, (x, q) => parseText(x, q, n));
  const parsed: PriceProtection = {
    policy: { version: text(pol, "version", pp, 64), eligibleBps: int(pol, "eligibleBps", pp), refreshBps: int(pol, "refreshBps", pp), acceptanceBps: int(pol, "acceptanceBps", pp),
      rejectBps: int(pol, "rejectBps", pp), allowExplicitAcceptance: readField(pol, "allowExplicitAcceptance", pp, parseBooleanValue),
      maxReferenceAgeSeconds: int(pol, "maxReferenceAgeSeconds", pp), maxQuoteAgeSeconds: int(pol, "maxQuoteAgeSeconds", pp),
      stablecoinMaxDeviationBps: int(pol, "stablecoinMaxDeviationBps", pp) },
    decision: readField(o, "decision", path, (x, q) => parseEnumValue(x, q, PRICE_PROTECTION_DECISIONS)),
    reasons: readField(o, "reasons", path, (x, q) => readResponseArray(x, q, 16, (r, s) => parseEnumValue(r, s, PRICE_PROTECTION_REASONS))),
    refreshed: readField(o, "refreshed", path, parseBooleanValue),
    reference: { input: readNullable(ref, "input", `${path}.reference`, parseReference), output: readNullable(ref, "output", `${path}.reference`, parseReference),
      sol: readNullable(ref, "sol", `${path}.reference`, parseReference), referenceOutputAtomic: textOrNull(ref, "referenceOutputAtomic", `${path}.reference`) },
    execution: { inputAtomic: text(exe, "inputAtomic", `${path}.execution`), inputDecimals: int(exe, "inputDecimals", `${path}.execution`),
      outputDecimals: int(exe, "outputDecimals", `${path}.execution`), expectedOutputAtomic: text(exe, "expectedOutputAtomic", `${path}.execution`),
      minimumOutputAtomic: text(exe, "minimumOutputAtomic", `${path}.execution`), referenceUsdPerInput: textOrNull(exe, "referenceUsdPerInput", `${path}.execution`),
      expectedUsdPerInput: textOrNull(exe, "expectedUsdPerInput", `${path}.execution`), worstCaseUsdPerInput: textOrNull(exe, "worstCaseUsdPerInput", `${path}.execution`),
      quoteFetchedAt: readField(exe, "quoteFetchedAt", `${path}.execution`, parseIsoTimestamp) },
    deviation: { expectedAdverseBps: bpsOrNull(dev, "expectedAdverseBps", `${path}.deviation`), worstCaseAdverseBps: bpsOrNull(dev, "worstCaseAdverseBps", `${path}.deviation`),
      slippageToleranceBps: int(dev, "slippageToleranceBps", `${path}.deviation`), stablecoinReferenceDeviationBps: bpsOrNull(dev, "stablecoinReferenceDeviationBps", `${path}.deviation`) },
    fees: { networkFeeLamports: text(fees, "networkFeeLamports", `${path}.fees`), networkFeeUsdMicros: textOrNull(fees, "networkFeeUsdMicros", `${path}.fees`),
      networkFeeBps: bpsOrNull(fees, "networkFeeBps", `${path}.fees`), platformFeeAtomic: text(fees, "platformFeeAtomic", `${path}.fees`),
      providerPriceImpactPct: textOrNull(fees, "providerPriceImpactPct", `${path}.fees`) },
    totalFundingCost: { expectedBps: bpsOrNull(total, "expectedBps", `${path}.totalFundingCost`), worstCaseBps: bpsOrNull(total, "worstCaseBps", `${path}.totalFundingCost`) },
    requoteRequired: readField(o, "requoteRequired", path, parseBooleanValue),
    acceptancePermitted: readField(o, "acceptancePermitted", path, parseBooleanValue),
    evaluatedAt: readField(o, "evaluatedAt", path, parseIsoTimestamp),
  };
  if (parsed.acceptancePermitted !== (parsed.decision === "ACCEPTANCE_REQUIRED")) throw new V2ValidationError(`${path}.acceptancePermitted`, "must be true exactly when acceptance is required");
  if (parsed.decision === "ELIGIBLE" && (parsed.deviation.worstCaseAdverseBps === null || parsed.deviation.worstCaseAdverseBps > parsed.policy.rejectBps)) {
    throw new V2ValidationError(`${path}.decision`, "an eligible route cannot exceed the reject threshold");
  }
  return parsed;
}
