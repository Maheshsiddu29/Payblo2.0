import {
  type AtomicAmount,
  type IsoTimestamp,
  type SolanaAddress,
  V2ValidationError,
  parseAtomicAmount,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseSolanaAddress,
  readField,
  readNullable,
  readResponseObject,
  signedFromBigInt,
} from "./codec.ts";
import { type FundingEconomics, type LamportLiabilities, type ReferencePrice, computeFundingEconomics, valueUsdMicros } from "./economics.ts";

/**
 * Borrow-to-spend through Jupiter Lend: the customer deposits SOL as
 * collateral, borrows exactly the payment in USDC, and the borrowed USDC pays
 * the same settlement obligation as any other funding method, in one
 * customer-signed transaction.
 *
 * Units, from authoritative protocol evidence (@jup-ag/lend-read SDK math and
 * Jupiter's docs, checked 2026-12-13):
 *   - collateralFactor, liquidationThreshold, liquidationMaxLimit: per mille (1000 = 100%).
 *     The SDK computes the liquidation tick as ratio × liquidationThreshold / 1e3.
 *   - borrowRate, borrowFee, borrowRateMagnifier: basis points (10000 = 100%). The SDK accrues
 *     borrowExchangePrice × borrowRate × seconds / (SECONDS_PER_YEAR × 1e4).
 *   - liquidationPenalty: UNVERIFIED. The SDK stores it but never uses it in math. It is shown
 *     raw and never as an executable percentage; risk checks assume the worse reading
 *     (per mille, so 100 = 10%).
 * Recorded debt is rounded up by one raw unit, and the vault pulls the
 * collateral rounded up by one lamport.
 */

export const LEND_PROVIDER = "jupiter-lend" as const;
/** Repayment horizon used to state financing cost, in days. */
export const DEFAULT_REPAYMENT_HORIZON_DAYS = 30;
/** Payblo's loan-to-value ceiling after the borrow, per mille. Far below any liquidation threshold. */
export const MAX_TARGET_LTV_PERMILLE = 350;
/** The customer's collateral must survive at least this SOL price fall before reaching the liquidation threshold, per mille. */
export const MIN_PRICE_FALL_TO_LIQUIDATION_PERMILLE = 500;

/** Executable and disclosed terms of a borrow-to-spend option. */
export type LendTerms = {
  provider: typeof LEND_PROVIDER;
  vaultId: number;
  /** Existing position NFT id reused, or null to open a new position. */
  positionId: number | null;
  collateralMint: SolanaAddress;
  /** Exact SOL deposited, lamports (the vault pulls one more lamport for rounding; disclosed in roundingLamports). */
  collateralAtomic: AtomicAmount;
  roundingLamports: AtomicAmount;
  borrowMint: SolanaAddress;
  /** Exact USDC borrowed: equal to the payment. */
  borrowAtomic: AtomicAmount;
  /** Upper bound on debt recorded at once, including the borrow fee and one raw unit of rounding. */
  maxDebtAtomic: AtomicAmount;
  /** Variable annual borrow rate in basis points, as read from the protocol, and its source and time. */
  borrowRateBps: number;
  borrowFeeBps: number;
  rateSource: "jupiter-lend-api";
  rateObservedAt: IsoTimestamp;
  collateralFactorPermille: number;
  liquidationThresholdPermille: number;
  liquidationMaxLimitPermille: number;
  /** Raw protocol value; the unit is not verified, so it is never an executable percentage. */
  liquidationPenaltyRaw: number;
  liquidationPenaltyUnit: "UNVERIFIED";
  /** SOL price in USD micros used for the checks (protocol oracle) and the resulting ratios. */
  oracleSolUsdMicros: AtomicAmount;
  loanToValuePermille: number;
  /** SOL price (USD micros) at which the position reaches the liquidation threshold. */
  liquidationSolUsdMicros: AtomicAmount;
  /** SOL price fall to the liquidation threshold, per mille. */
  priceFallToLiquidationPermille: number;
  repaymentHorizonDays: number;
  /** Interest plus borrow fee over the horizon, USDC atomic, rounded up. Variable-rate estimate. */
  financingCostAtomic: AtomicAmount;
  /** Lamports for opening a position (position account and NFT); recovery on close is not documented, so treated as a cost. */
  positionOpeningLamports: AtomicAmount;
  /** The customer must choose this option; it is never recommended automatically. */
  explicitSelectionRequired: true;
  /** Repayment: a separate customer-signed transaction repays the debt in USDC and withdraws the collateral. */
  repayment: "SEPARATE_TRANSACTION";
};

/**
 * Sizes collateral for a borrow at a target loan-to-value, rounding the
 * collateral up so the ratio never exceeds the target.
 *
 * Inputs:
 *   borrowAtomic - USDC atomic (6 decimals) to borrow.
 *   oracleSolUsdMicros - SOL price in USD micros.
 *   targetLtvPermille - Target loan-to-value, per mille.
 *
 * Returns:
 *   Collateral in lamports.
 *
 * Errors:
 *   RangeError - Non-positive inputs.
 */
export function collateralForBorrow(borrowAtomic: bigint, oracleSolUsdMicros: bigint, targetLtvPermille: number): bigint {
  if (borrowAtomic <= 0n || oracleSolUsdMicros <= 0n || targetLtvPermille <= 0) throw new RangeError("positive inputs required");
  // debt_usd_micros = borrowAtomic (USDC 6 decimals ≈ USD micros at par); collateral_usd_micros = lamports × price / 1e9.
  const numerator = borrowAtomic * 1_000n * 1_000_000_000n;
  const denominator = BigInt(targetLtvPermille) * oracleSolUsdMicros;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Risk figures of a position.
 *
 * Inputs:
 *   collateralLamports, debtAtomic, oracleSolUsdMicros, liquidationThresholdPermille.
 *
 * Returns:
 *   Loan-to-value (per mille, rounded up), the liquidation SOL price (micros, rounded up) and the price fall to it (per mille, rounded down).
 *
 * Errors: None.
 */
export function positionRisk(collateralLamports: bigint, debtAtomic: bigint, oracleSolUsdMicros: bigint, liquidationThresholdPermille: number) {
  const collateralUsdMicros = (collateralLamports * oracleSolUsdMicros) / 1_000_000_000n;
  const ltv = collateralUsdMicros === 0n ? 1_000_000n : (debtAtomic * 1_000n + collateralUsdMicros - 1n) / collateralUsdMicros;
  // Liquidation when debt / (collateral × price) ≥ threshold, so price_liq = debt / (collateral × threshold).
  const liquidationPrice = (debtAtomic * 1_000n * 1_000_000_000n + collateralLamports * BigInt(liquidationThresholdPermille) - 1n) /
    (collateralLamports * BigInt(liquidationThresholdPermille));
  const fall = liquidationPrice >= oracleSolUsdMicros ? 0n : ((oracleSolUsdMicros - liquidationPrice) * 1_000n) / oracleSolUsdMicros;
  return { loanToValuePermille: Number(ltv), liquidationSolUsdMicros: liquidationPrice, priceFallToLiquidationPermille: Number(fall) };
}

/**
 * Financing cost over a horizon: simple interest at the variable rate plus the borrow fee, rounded up.
 *
 * Inputs:
 *   borrowAtomic - Principal.
 *   borrowRateBps, borrowFeeBps - Basis points.
 *   horizonDays - Days.
 *
 * Returns:
 *   USDC atomic.
 *
 * Errors: None.
 */
export function financingCost(borrowAtomic: bigint, borrowRateBps: number, borrowFeeBps: number, horizonDays: number): bigint {
  const interestDenominator = 10_000n * 365n;
  const interest = (borrowAtomic * BigInt(borrowRateBps) * BigInt(horizonDays) + interestDenominator - 1n) / interestDenominator;
  const fee = (borrowAtomic * BigInt(borrowFeeBps) + 9_999n) / 10_000n;
  return interest + fee;
}

/**
 * Checks a borrow option against Payblo's conservative limits.
 *
 * Inputs:
 *   terms - Proposed terms.
 *   paymentAtomic - The settlement amount.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2ValidationError - Borrow not equal to the payment, loan-to-value above Payblo's ceiling or the protocol's
 *   collateral factor, too small a price fall to liquidation, or a liquidation threshold not above the collateral factor.
 */
export function assertLendTerms(terms: LendTerms, paymentAtomic: AtomicAmount): void {
  if (terms.borrowAtomic !== paymentAtomic) throw new V2ValidationError("borrow.borrowAtomic", "must equal the payment");
  if (BigInt(terms.collateralAtomic) <= 0n) throw new V2ValidationError("borrow.collateralAtomic", "must be positive");
  if (BigInt(terms.maxDebtAtomic) < BigInt(terms.borrowAtomic)) throw new V2ValidationError("borrow.maxDebtAtomic", "must cover the borrow");
  if (terms.loanToValuePermille > MAX_TARGET_LTV_PERMILLE || terms.loanToValuePermille >= terms.collateralFactorPermille) {
    throw new V2ValidationError("borrow.loanToValuePermille", "exceeds Payblo's ceiling or the protocol's collateral factor");
  }
  if (terms.liquidationThresholdPermille <= terms.collateralFactorPermille) throw new V2ValidationError("borrow.liquidationThresholdPermille", "must exceed the collateral factor");
  if (terms.priceFallToLiquidationPermille < MIN_PRICE_FALL_TO_LIQUIDATION_PERMILLE) {
    throw new V2ValidationError("borrow.priceFallToLiquidationPermille", "leaves too little room before liquidation");
  }
  if (terms.liquidationPenaltyUnit !== "UNVERIFIED" || terms.explicitSelectionRequired !== true || terms.repayment !== "SEPARATE_TRANSACTION") {
    throw new V2ValidationError("borrow", "must disclose the unverified penalty unit, explicit selection and separate repayment");
  }
}

/**
 * Validates borrow terms in a response.
 *
 * Inputs:
 *   value - JSON.
 *   path - Field path.
 *
 * Returns:
 *   The terms.
 *
 * Errors:
 *   V2ValidationError - Malformed.
 */
export function parseLendTerms(value: unknown, path: string): LendTerms {
  const o = readResponseObject(value, path);
  const int = (k: string, min = 0) => readField(o, k, path, (v, p) => parseIntegerValue(v, p, min));
  const atomic = (k: string, zero = false) => readField(o, k, path, (v, p) => parseAtomicAmount(v, p, { allowZero: zero }));
  return {
    provider: readField(o, "provider", path, (v, p) => parseEnumValue(v, p, [LEND_PROVIDER] as const)),
    vaultId: int("vaultId", 1),
    positionId: readNullable(o, "positionId", path, (v, p) => parseIntegerValue(v, p, 1)),
    collateralMint: readField(o, "collateralMint", path, parseSolanaAddress),
    collateralAtomic: atomic("collateralAtomic"),
    roundingLamports: atomic("roundingLamports", true),
    borrowMint: readField(o, "borrowMint", path, parseSolanaAddress),
    borrowAtomic: atomic("borrowAtomic"),
    maxDebtAtomic: atomic("maxDebtAtomic"),
    borrowRateBps: int("borrowRateBps"),
    borrowFeeBps: int("borrowFeeBps"),
    rateSource: readField(o, "rateSource", path, (v, p) => parseEnumValue(v, p, ["jupiter-lend-api"] as const)),
    rateObservedAt: readField(o, "rateObservedAt", path, parseIsoTimestamp),
    collateralFactorPermille: int("collateralFactorPermille"),
    liquidationThresholdPermille: int("liquidationThresholdPermille"),
    liquidationMaxLimitPermille: int("liquidationMaxLimitPermille"),
    liquidationPenaltyRaw: int("liquidationPenaltyRaw"),
    liquidationPenaltyUnit: readField(o, "liquidationPenaltyUnit", path, (v, p) => parseEnumValue(v, p, ["UNVERIFIED"] as const)),
    oracleSolUsdMicros: atomic("oracleSolUsdMicros"),
    loanToValuePermille: int("loanToValuePermille"),
    liquidationSolUsdMicros: atomic("liquidationSolUsdMicros"),
    priceFallToLiquidationPermille: int("priceFallToLiquidationPermille"),
    repaymentHorizonDays: int("repaymentHorizonDays", 1),
    financingCostAtomic: atomic("financingCostAtomic", true),
    positionOpeningLamports: atomic("positionOpeningLamports", true),
    explicitSelectionRequired: readField(o, "explicitSelectionRequired", path, (v, p) => {
      if (!parseBooleanValue(v, p)) throw new V2ValidationError(p, "must be true");
      return true as const;
    }),
    repayment: readField(o, "repayment", path, (v, p) => parseEnumValue(v, p, ["SEPARATE_TRANSACTION"] as const)),
  };
}

/** Verified state of a position after execution, read back from the protocol. */
export type LendPositionView = {
  positionId: number;
  vaultId: number;
  ownerWallet: SolanaAddress;
  collateralAtomic: AtomicAmount;
  debtAtomic: AtomicAmount;
  verifiedAt: IsoTimestamp;
  source: "jupiter-lend-api";
};

/** Text shown with any borrow option. */
export const LEND_DISCLOSURE = "Borrowing locks your SOL as collateral and creates a variable-rate USDC debt you repay later. " +
  "If SOL falls far enough, the protocol can liquidate part of your collateral and charge a penalty.";


/**
 * Comparable cost of borrow-to-spend. The "principal" is what the customer
 * repays (the borrow plus financing over the stated horizon, in USDC);
 * position opening and fees are irreversible costs; recoverable rent is a
 * deposit. The SOL collateral is not a cost: it is returned on repayment.
 * The conservative cost also carries a liquidation exposure: the penalty, at
 * its worse unverified reading (per mille), applied to the whole debt.
 *
 * Inputs:
 *   input - Settlement figures, borrow terms, prices and lamport liabilities.
 *
 * Returns:
 *   FundingEconomics, comparable with direct and conversion options.
 *
 * Errors: RangeError from the underlying valuation.
 */
export function computeBorrowEconomics(input: {
  settlementDecimals: number;
  paymentAtomic: AtomicAmount;
  terms: LendTerms;
  usdcPrice: ReferencePrice | null;
  solPrice: ReferencePrice | null;
  lamportLiabilities: LamportLiabilities;
}): FundingEconomics {
  const owed = BigInt(input.terms.borrowAtomic) + BigInt(input.terms.financingCostAtomic);
  const base = computeFundingEconomics({
    settlementDecimals: input.settlementDecimals, paymentAtomic: input.paymentAtomic,
    funding: { decimals: input.settlementDecimals, principalAtomic: owed.toString() as AtomicAmount, price: input.usdcPrice, assetKey: "usd-coin" },
    settlementPrice: input.usdcPrice, settlementAssetKey: "usd-coin", solPrice: input.solPrice, lamportLiabilities: input.lamportLiabilities,
    conversion: null, embeddedFees: [],
  });
  if (base.status !== "AVAILABLE" || input.usdcPrice === null) return base;
  const exposureAtomic = (BigInt(input.terms.maxDebtAtomic) * BigInt(input.terms.liquidationPenaltyRaw) + 999n) / 1_000n;
  const exposure = valueUsdMicros(exposureAtomic, input.settlementDecimals, input.usdcPrice.usdPrice, "CEIL");
  return { ...base, conservativeCostUsdMicros: signedFromBigInt(BigInt(base.conservativeCostUsdMicros) + exposure) };
}
