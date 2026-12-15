import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type AtomicAmount,
  type DecimalString,
  type FundingQuote,
  type IsoTimestamp,
  type LendTerms,
  type ReferencePrice,
  V2ValidationError,
  WRAPPED_SOL_MINT,
  assertLendTerms,
  collateralForBorrow,
  computeBorrowEconomics,
  financingCost,
  lamportLiabilities,
  parseLendTerms,
  positionRisk,
  recommendQuote,
} from "../src/v2/index.ts";

/**
 * Borrow-to-spend contract: collateral sizing, risk, financing over the
 * horizon, comparable economics, conservative limits, and the rule that
 * borrowing is never recommended.
 */
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const price = (assetKey: string, usdPrice: string): ReferencePrice => ({
  source: "coingecko", assetKey, mint: assetKey === "solana" ? WRAPPED_SOL_MINT : USDC, usdPrice: usdPrice as DecimalString,
  observedAt: "2026-12-12T09:59:30.000Z" as IsoTimestamp, fetchedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp, stale: false,
} as ReferencePrice);

function terms(overrides: Partial<LendTerms> = {}): LendTerms {
  const collateral = collateralForBorrow(4_500_001n, 57_000_000n, 250);
  const risk = positionRisk(collateral, 4_500_001n, 57_000_000n, 850);
  return {
    provider: "jupiter-lend", vaultId: 1, positionId: null, collateralMint: WRAPPED_SOL_MINT as never, collateralAtomic: collateral.toString() as AtomicAmount,
    roundingLamports: "1" as AtomicAmount, borrowMint: USDC as never, borrowAtomic: "4500000" as AtomicAmount, maxDebtAtomic: "4500001" as AtomicAmount,
    borrowRateBps: 420, borrowFeeBps: 0, rateSource: "jupiter-lend-api", rateObservedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp,
    collateralFactorPermille: 800, liquidationThresholdPermille: 850, liquidationMaxLimitPermille: 900, liquidationPenaltyRaw: 100,
    liquidationPenaltyUnit: "UNVERIFIED", oracleSolUsdMicros: "57000000" as AtomicAmount, loanToValuePermille: risk.loanToValuePermille,
    liquidationSolUsdMicros: risk.liquidationSolUsdMicros.toString() as AtomicAmount, priceFallToLiquidationPermille: risk.priceFallToLiquidationPermille,
    repaymentHorizonDays: 30, financingCostAtomic: financingCost(4_500_000n, 420, 0, 30).toString() as AtomicAmount,
    positionOpeningLamports: "13600000" as AtomicAmount, explicitSelectionRequired: true, repayment: "SEPARATE_TRANSACTION", ...overrides,
  };
}

describe("borrow-to-spend contract", () => {
  it("sizes collateral up so the loan-to-value never exceeds the target, and computes the liquidation price", () => {
    // 4.500001 USDC at 25% of $57 SOL = 0.315789544 SOL, rounded up.
    const collateral = collateralForBorrow(4_500_001n, 57_000_000n, 250);
    assert.equal(collateral, 315_789_544n);
    assert.ok((collateral - 1n) * 57_000_000n * 250n < 4_500_001n * 1_000n * 1_000_000_000n, "one lamport less would exceed the target");
    const risk = positionRisk(collateral, 4_500_001n, 57_000_000n, 850);
    assert.equal(risk.loanToValuePermille, 250);
    // Liquidation when debt / (collateral × price) reaches 85%: price = 4.500001 / (0.315789544 × 0.85) = $16.764706, rounded up
    assert.equal(risk.liquidationSolUsdMicros, 16_764_706n);
    assert.equal(risk.priceFallToLiquidationPermille, 705);
    assert.throws(() => collateralForBorrow(0n, 57_000_000n, 250), RangeError);
  });

  it("charges simple interest over the horizon plus the borrow fee, rounded up", () => {
    // 4.5 USDC × 4.20% × 30/365 = 0.015534… -> 15535 atomic.
    assert.equal(financingCost(4_500_000n, 420, 0, 30), 15_535n);
    assert.equal(financingCost(4_500_000n, 420, 10, 30), 15_535n + 4_500n);
    assert.equal(financingCost(4_500_000n, 0, 0, 30), 0n);
  });

  it("values borrowing comparably: repayment with financing as principal, opening costs as costs, rent as a deposit, collateral returned", () => {
    const t = terms();
    const liabilities = lamportLiabilities({ networkFeePayer: "CUSTOMER", signatureFeeLamports: "5000" as AtomicAmount, priorityFeeLamports: "10000" as AtomicAmount,
      rentNonRecoverableLamports: t.positionOpeningLamports, rentRecoverableLamports: "2039280" as AtomicAmount });
    const e = computeBorrowEconomics({ settlementDecimals: 6, paymentAtomic: "4500000" as AtomicAmount, terms: t, usdcPrice: price("usd-coin", "1"),
      solPrice: price("solana", "57"), lamportLiabilities: liabilities });
    assert.equal(e.status, "AVAILABLE");
    if (e.status !== "AVAILABLE") return;
    assert.equal(e.principal.amountAtomic, String(4_500_000 + 15_535), "borrowed amount plus 30 days of interest");
    assert.equal(e.principal.usdMicros, "4515535");
    // Fees and the position opening are costs: 13,615,000 lamports at $57 = $0.776055.
    assert.equal(e.additionalCosts.expectedUsdMicros, "776055");
    assert.equal(e.recoverableDeposit.amountAtomic, "2039280");
    assert.equal(e.expectedCostUsdMicros, String(4_515_535 + 776_055));
    // Conservative cost adds the liquidation exposure at the worse reading of the penalty (10% of the maximum debt).
    assert.equal(e.conservativeCostUsdMicros, String(BigInt(e.expectedCostUsdMicros) + 450_001n));
  });

  it("refuses terms beyond Payblo's conservative limits", () => {
    const bad: Record<string, LendTerms> = {
      borrowNotPayment: terms({ borrowAtomic: "4500001" as AtomicAmount }),
      ltvAboveCeiling: terms({ loanToValuePermille: 351 }),
      ltvAtCollateralFactor: terms({ loanToValuePermille: 300, collateralFactorPermille: 300, liquidationThresholdPermille: 850 }),
      tooCloseToLiquidation: terms({ priceFallToLiquidationPermille: 499 }),
      thresholdNotAboveFactor: terms({ liquidationThresholdPermille: 800 }),
      debtBelowBorrow: terms({ maxDebtAtomic: "4499999" as AtomicAmount }),
    };
    for (const [name, value] of Object.entries(bad)) assert.throws(() => assertLendTerms(value, "4500000" as AtomicAmount), V2ValidationError, name);
    assertLendTerms(terms(), "4500000" as AtomicAmount);
    assert.throws(() => parseLendTerms({ ...terms(), explicitSelectionRequired: false }, "borrow"), V2ValidationError);
    assert.throws(() => parseLendTerms({ ...terms(), liquidationPenaltyUnit: "BPS" }, "borrow"), V2ValidationError);
    assert.deepEqual(parseLendTerms(JSON.parse(JSON.stringify(terms())), "borrow"), terms());
  });

  it("never recommends borrowing, even as the only or cheapest option", () => {
    const quote = { quoteId: "6f1a2c3d-0000-4000-8000-000000000001", intentId: "6f1a2c3d-0000-4000-8000-000000000002",
      cluster: "solana-mainnet", settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: "4500000" }, route: "JUPITER_LEND_BORROW", availability: "AVAILABLE",
      customerDebit: { mint: WRAPPED_SOL_MINT }, fees: { feePayer: "CUSTOMER" }, economics: null } as unknown as FundingQuote;
    const prefs = { eligibleFundingMints: [], preferredFundingMint: WRAPPED_SOL_MINT as never, allowConversion: true, maxSlippageBps: 50 };
    const comparison = { status: "UNAVAILABLE", reason: "FEWER_THAN_TWO_OPTIONS", quoteIdsWithoutData: [] } as never;
    const recommendation = recommendQuote([quote], comparison, prefs);
    assert.deepEqual([recommendation.mode, recommendation.quoteId], ["NONE", null]);
  });
});
