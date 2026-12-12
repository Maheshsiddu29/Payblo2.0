/** Fixed limits for the prepared one-attempt Rapyd Sandbox policy. */
export const RAPYD_SANDBOX_LIMITS = {
  recipientPaise: 10_000n,
  customerDebitUsdc: 2_000_000n,
  providerDebitUsdCents: 150n,
  providerFeeUsdCents: 25n,
  fxMovementBps: 100n,
  rateAgeSeconds: 60n,
} as const;

const RATE_SCALE = 10n ** 12n;
const BPS = 10_000n;
const USD_CENT_TO_USDC_NUMERATOR = 10n ** 12n;
const CONFIRMATION_CALL_SECONDS = 10n;

type Indication = {
  recipientPaise: bigint;
  senderUsdCents: bigint;
  inrPerUsdE12: bigint;
  observedAt: bigint;
  /** Provider issuance and expiry require independent provider evidence beyond a local fetch time. */
  issuedAt: bigint | null;
  expiresAt: bigint | null;
};

type CostBounds = {
  /** Verified corridor fee ceiling, inclusive of provider fees; recipient deductions must be zero. */
  providerFeeUsdCents: bigint;
  recipientFeePaise: bigint;
  /** Verified upper bound on the single USD wallet debit, including provider fees and FX movement. */
  providerDebitUsdCents: bigint;
  networkUsdc: bigint;
  treasuryUsdc: bigint;
  /** USDC converted at the reference, less any independently bounded conversion loss. */
  usdcUsdFloorE8: bigint;
};

type PricingInput = {
  indication: Indication;
  reference: { usdcUsdE8: bigint; observedAt: bigint };
  costs: CostBounds | null;
  now: bigint;
  attempt: bigint;
  maxDebitUsdc: bigint;
  maxFeeUsdc: bigint;
  minInrPaise: bigint;
  availableBondUsdc: bigint;
  /** Earliest of the customer intent and agent strategy expiry. */
  authorizationExpiry: bigint;
  /** Target compensation net of provider, network and treasury expenses. */
  marginUsdc: bigint;
};

type PricingResult =
  | { status: "PROVISIONAL"; indicativePrincipalUsdc: bigint; adverseSenderUsdCents: bigint }
  | { status: "DECLINED"; reason: "SCOPE" | "STALE_REFERENCE" | "PROVIDER_LIMIT" | "EXPIRY" | "COLLATERAL" | "AUTHORIZATION" | "EXPENSES" }
  | { status: "PRICEABLE"; amountInrPaise: bigint; principalUsdc: bigint; feeUsdc: bigint; debitUsdc: bigint; marginFloorUsdc: bigint; expiry: bigint };

/**
 * Rounds a positive monetary conversion up so a fraction cannot create a funding shortfall.
 * Inputs: numerator, denominator - Positive integers. Returns: The rounded quotient. Errors: None.
 */
function ceil(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Prices a fixed INR Rapyd Sandbox candidate using bounded expenses. A priceable result is for
 * review. The caller still needs provider evidence binding the bounds to the approved reference,
 * live authorization, agent capacity and separate execution approvals before signing or sending.
 * Inputs: input - Size-specific provider indication, independent USDC/USD and scoped cost bounds.
 * Returns: A provisional lower bound, a decline, or a conservative unsigned price. Errors: None.
 */
export function priceRapydSandbox(input: PricingInput): PricingResult {
  const limit = RAPYD_SANDBOX_LIMITS;
  const { indication, reference, now, costs } = input;
  if (indication.recipientPaise !== limit.recipientPaise || input.minInrPaise !== limit.recipientPaise ||
      input.attempt !== 1n || input.maxDebitUsdc <= 0n || input.maxDebitUsdc > limit.customerDebitUsdc) {
    return { status: "DECLINED", reason: "SCOPE" };
  }
  if (reference.usdcUsdE8 <= 0n || reference.observedAt > now || now - reference.observedAt > limit.rateAgeSeconds) {
    return { status: "DECLINED", reason: "STALE_REFERENCE" };
  }
  if (indication.inrPerUsdE12 <= 0n || indication.senderUsdCents <= 0n ||
      indication.senderUsdCents > limit.providerDebitUsdCents) {
    return { status: "DECLINED", reason: "PROVIDER_LIMIT" };
  }
  if (indication.observedAt > now || now - indication.observedAt > limit.rateAgeSeconds) {
    return { status: "DECLINED", reason: "EXPIRY" };
  }
  const adverseSenderUsdCents = ceil(
    indication.recipientPaise * RATE_SCALE * BPS,
    indication.inrPerUsdE12 * (BPS - limit.fxMovementBps),
  );
  const senderBoundUsdCents = adverseSenderUsdCents > indication.senderUsdCents
    ? adverseSenderUsdCents : indication.senderUsdCents;
  if (senderBoundUsdCents > limit.providerDebitUsdCents) return { status: "DECLINED", reason: "PROVIDER_LIMIT" };
  if (costs === null || indication.issuedAt === null || indication.expiresAt === null) {
    return {
      status: "PROVISIONAL",
      indicativePrincipalUsdc: ceil(indication.senderUsdCents * USD_CENT_TO_USDC_NUMERATOR, reference.usdcUsdE8),
      adverseSenderUsdCents: senderBoundUsdCents,
    };
  }
  if (costs.providerFeeUsdCents < 0n || costs.providerFeeUsdCents > limit.providerFeeUsdCents ||
      costs.recipientFeePaise !== 0n || costs.providerDebitUsdCents > limit.providerDebitUsdCents ||
      costs.providerDebitUsdCents < senderBoundUsdCents + costs.providerFeeUsdCents) {
    return { status: "DECLINED", reason: "PROVIDER_LIMIT" };
  }
  const expiry = [input.authorizationExpiry, indication.expiresAt, indication.issuedAt + limit.rateAgeSeconds,
    reference.observedAt + limit.rateAgeSeconds].reduce((earliest, time) => time < earliest ? time : earliest);
  if (indication.issuedAt > indication.observedAt || expiry <= now + CONFIRMATION_CALL_SECONDS) {
    return { status: "DECLINED", reason: "EXPIRY" };
  }
  if (costs.networkUsdc < 0n || costs.treasuryUsdc < 0n || input.marginUsdc <= 0n ||
      costs.usdcUsdFloorE8 <= 0n || costs.usdcUsdFloorE8 > reference.usdcUsdE8) {
    return { status: "DECLINED", reason: "EXPENSES" };
  }

  const principalUsdc = ceil(costs.providerDebitUsdCents * USD_CENT_TO_USDC_NUMERATOR, costs.usdcUsdFloorE8);
  const feeUsdc = costs.networkUsdc + costs.treasuryUsdc + input.marginUsdc;
  const debitUsdc = principalUsdc + feeUsdc;
  if (principalUsdc > input.availableBondUsdc) return { status: "DECLINED", reason: "COLLATERAL" };
  if (debitUsdc > input.maxDebitUsdc || feeUsdc > input.maxFeeUsdc) return { status: "DECLINED", reason: "AUTHORIZATION" };
  return { status: "PRICEABLE", amountInrPaise: indication.recipientPaise, principalUsdc, feeUsdc, debitUsdc,
    marginFloorUsdc: input.marginUsdc, expiry };
}

/**
 * Approved operating inputs for one attempt. A null field is an unknown cost estimate: it is never
 * replaced by zero or a default, and it blocks the review.
 */
export type RapydOperatingCosts = {
  /** Network cost the agent pays for this attempt, in atomic USDC. */
  networkUsdc: bigint | null;
  /** Treasury, funding and rebalancing cost allocated to this attempt, in atomic USDC. */
  treasuryUsdc: bigint | null;
  /** Expected loss on the provider exposure from an approved loss model, in basis points. */
  expectedLossBps: bigint | null;
  /** Haircut applied to the independent USDC/USD observation before converting USD spend, in basis points. */
  usdcUsdHaircutBps: bigint | null;
  /** Minimum risk-adjusted net margin per attempt, in atomic USDC. Equality is accepted. */
  marginFloorUsdc: bigint | null;
};

/** The agent's signed fee, split as recorded with the quote. Its parts must sum to the signed fee. */
export type RapydFeeSplit = {
  networkAllowanceUsdc: bigint;
  treasuryAllowanceUsdc: bigint;
  baseCompensationUsdc: bigint;
  liquidityPremiumUsdc: bigint;
  riskPremiumUsdc: bigint;
};

type ReviewInput = {
  /** The assigned signed quote. Its principal and fee are never amended. */
  signed: { principalUsdc: bigint; feeUsdc: bigint; amountInrPaise: bigint };
  /** The recorded split of the signed fee, or null when none was recorded. */
  feeSplit: RapydFeeSplit | null;
  /** Frozen terms from an independent payout GET, in USD cents and INR paise. */
  terms: { senderUsdCents: bigint; feeUsdCents: bigint; debitUsdCents: bigint; recipientPaise: bigint; recipientDeductionPaise: bigint };
  /** Independent USDC/USD observation, at most 60 seconds old. */
  reference: { usdcUsdE8: bigint; observedAt: bigint };
  /** USDC/USD floor the customer and agent signed; the conversion never uses a higher rate. */
  signedUsdcUsdFloorE8: bigint;
  /** Approved operating costs, or null when no approved configuration exists. */
  costs: RapydOperatingCosts | null;
  now: bigint;
};

/** Realized and expected agent economics, all in atomic USDC. */
export type RapydEconomics = {
  /** Conservative conversion rate actually used, USD per USDC scaled by 10^8. */
  usdcUsdFloorE8: bigint;
  /** Full USD wallet debit converted up at the conservative floor. */
  providerSpendUsdc: bigint;
  networkUsdc: bigint;
  treasuryUsdc: bigint;
  /** Provider spend plus network and treasury costs. Reimbursed from the signed total. */
  reimbursedExpensesUsdc: bigint;
  /** Signed principal not spent on the provider. The vault pays it to the agent on success. */
  principalHeadroomUsdc: bigint;
  /** Signed network and treasury allowances less the approved costs. Can be negative. */
  allowanceVarianceUsdc: bigint;
  baseCompensationUsdc: bigint;
  liquidityPremiumUsdc: bigint;
  /** Compensation for bearing risk. It is not profit until expected losses are deducted. */
  riskPremiumUsdc: bigint;
  /** Expected loss on the provider exposure, rounded up. Deducted once. */
  expectedLossUsdc: bigint;
  /** Signed total less reimbursed expenses. Equals headroom, variance and compensation combined. */
  netCashMarginUsdc: bigint;
  /** Net cash margin less expected loss. Compared with the floor. */
  riskAdjustedMarginUsdc: bigint;
  marginFloorUsdc: bigint;
};

export type RapydReviewRefusal = "TERMS" | "RECIPIENT_MISMATCH" | "STALE_REFERENCE" | "UNKNOWN_COST" |
  "UNKNOWN_FEE_SPLIT" | "FEE_SPLIT" | "EXPENSES" | "PRINCIPAL_SHORTFALL" | "BELOW_MARGIN";

type ReviewResult =
  | { status: "COVERED"; economics: RapydEconomics }
  | { status: "REFUSED"; reason: RapydReviewRefusal; economics: RapydEconomics | null };

/**
 * Reviews frozen provider terms against the signed quote before any confirmation (stage D).
 *
 * Reimbursed expenses are the full USD wallet debit, converted up at the lower of the signed floor
 * and the hair-cut independent observation, plus the approved network and treasury costs. The debit
 * must fit inside the signed principal, so the agent never subsidizes the provider. Net cash margin
 * is the signed total less reimbursed expenses. The signed fee split separates it into principal
 * headroom, allowance variance, base compensation, liquidity premium and risk premium. The
 * risk premium pays for risk; it is not profit. Risk-adjusted margin deducts the expected loss once
 * from net cash margin. It does not deduct the risk premium as well, and the expected loss is not
 * added to reimbursed expenses. The risk-adjusted margin must be at least the approved floor.
 *
 * Inputs: input - Signed amounts and fee split, retrieved terms, independent observation, signed
 *   conversion floor and approved costs.
 * Returns: COVERED with the economics, or REFUSED with the first failed check and, when the costs
 *   were known, the economics that failed. A refusal holds the payout for manual review; it never
 *   authorizes amending the quote, increasing the customer's debit or a second attempt.
 * Errors: None.
 */
export function reviewRapydEconomics(input: ReviewInput): ReviewResult {
  const { signed, terms, reference, now, costs, feeSplit } = input;
  if (signed.principalUsdc <= 0n || signed.feeUsdc < 0n || terms.senderUsdCents <= 0n || terms.feeUsdCents < 0n ||
      terms.debitUsdCents !== terms.senderUsdCents + terms.feeUsdCents || terms.recipientDeductionPaise !== 0n) {
    return { status: "REFUSED", reason: "TERMS", economics: null };
  }
  if (terms.recipientPaise !== signed.amountInrPaise) return { status: "REFUSED", reason: "RECIPIENT_MISMATCH", economics: null };
  if (reference.usdcUsdE8 <= 0n || reference.observedAt > now || now - reference.observedAt > RAPYD_SANDBOX_LIMITS.rateAgeSeconds) {
    return { status: "REFUSED", reason: "STALE_REFERENCE", economics: null };
  }
  if (costs === null || costs.networkUsdc === null || costs.treasuryUsdc === null || costs.expectedLossBps === null ||
      costs.usdcUsdHaircutBps === null || costs.marginFloorUsdc === null) {
    return { status: "REFUSED", reason: "UNKNOWN_COST", economics: null };
  }
  if (feeSplit === null) return { status: "REFUSED", reason: "UNKNOWN_FEE_SPLIT", economics: null };
  const parts = [feeSplit.networkAllowanceUsdc, feeSplit.treasuryAllowanceUsdc, feeSplit.baseCompensationUsdc,
    feeSplit.liquidityPremiumUsdc, feeSplit.riskPremiumUsdc];
  if (parts.some((part) => part < 0n) || parts.reduce((a, b) => a + b, 0n) !== signed.feeUsdc) {
    return { status: "REFUSED", reason: "FEE_SPLIT", economics: null };
  }
  if (costs.networkUsdc < 0n || costs.treasuryUsdc < 0n || costs.expectedLossBps < 0n || costs.expectedLossBps > BPS ||
      costs.usdcUsdHaircutBps < 0n || costs.usdcUsdHaircutBps >= BPS || costs.marginFloorUsdc <= 0n ||
      input.signedUsdcUsdFloorE8 <= 0n || input.signedUsdcUsdFloorE8 > reference.usdcUsdE8) {
    return { status: "REFUSED", reason: "EXPENSES", economics: null };
  }
  const observedFloor = reference.usdcUsdE8 * (BPS - costs.usdcUsdHaircutBps) / BPS;
  const usdcUsdFloorE8 = observedFloor < input.signedUsdcUsdFloorE8 ? observedFloor : input.signedUsdcUsdFloorE8;
  const providerSpendUsdc = ceil(terms.debitUsdCents * USD_CENT_TO_USDC_NUMERATOR, usdcUsdFloorE8);
  const reimbursedExpensesUsdc = providerSpendUsdc + costs.networkUsdc + costs.treasuryUsdc;
  const netCashMarginUsdc = signed.principalUsdc + signed.feeUsdc - reimbursedExpensesUsdc;
  const expectedLossUsdc = ceil(providerSpendUsdc * costs.expectedLossBps, BPS);
  const economics: RapydEconomics = {
    usdcUsdFloorE8, providerSpendUsdc, networkUsdc: costs.networkUsdc, treasuryUsdc: costs.treasuryUsdc,
    reimbursedExpensesUsdc, principalHeadroomUsdc: signed.principalUsdc - providerSpendUsdc,
    allowanceVarianceUsdc: feeSplit.networkAllowanceUsdc + feeSplit.treasuryAllowanceUsdc - costs.networkUsdc - costs.treasuryUsdc,
    baseCompensationUsdc: feeSplit.baseCompensationUsdc, liquidityPremiumUsdc: feeSplit.liquidityPremiumUsdc,
    riskPremiumUsdc: feeSplit.riskPremiumUsdc, expectedLossUsdc, netCashMarginUsdc,
    riskAdjustedMarginUsdc: netCashMarginUsdc - expectedLossUsdc, marginFloorUsdc: costs.marginFloorUsdc,
  };
  if (providerSpendUsdc > signed.principalUsdc) return { status: "REFUSED", reason: "PRINCIPAL_SHORTFALL", economics };
  if (economics.riskAdjustedMarginUsdc < costs.marginFloorUsdc) return { status: "REFUSED", reason: "BELOW_MARGIN", economics };
  return { status: "COVERED", economics };
}
