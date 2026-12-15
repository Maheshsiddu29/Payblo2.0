import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CANDIDATE_PRICE_PROTECTION_POLICY as POLICY,
  type PriceProtectionInput,
  type ReferencePrice,
  V2ValidationError,
  evaluatePriceProtection,
  parsePriceProtection,
  priceProtectionAllowsRecommendation,
} from "../src/v2/index.ts";

/** M6.2.5 pure evaluation. Integer arithmetic only: every expected figure below is exact. */
const NOW = new Date("2026-12-14T12:00:00.000Z");
const ref = (assetKey: string, usdPrice: string, ageSeconds = 10, stale = false): ReferencePrice => ({ source: "coingecko", assetKey, mint: null,
  usdPrice: usdPrice as never, observedAt: new Date(NOW.getTime() - ageSeconds * 1000).toISOString() as never, fetchedAt: NOW.toISOString() as never, stale });
// 1 SOL in at a 100 USD reference into USDC at 1 USD: reference output = 100,000,000 atomic.
const base = (o: Partial<PriceProtectionInput> = {}): PriceProtectionInput => ({
  inputAtomic: 1_000_000_000n, inputDecimals: 9, knownInputDecimals: 9, outputDecimals: 6, knownOutputDecimals: 6,
  expectedOutputAtomic: 99_800_000n, minimumOutputAtomic: 99_300_000n, slippageBps: 50, inputReference: ref("solana", "100"), outputReference: ref("usd-coin", "1"),
  outputIsUsdStablecoin: true, solReference: ref("solana", "100"), networkFeeLamports: 10_000n, platformFeeAtomic: 0n, providerPriceImpactPct: "0.0001",
  quoteFetchedAt: new Date(NOW.getTime() - 2_000), afterRefresh: false, now: NOW, ...o });

describe("execution price protection (M6.2.5)", () => {
  it("computes reference output, adverse deviations, effective prices and fees exactly", () => {
    const p = evaluatePriceProtection(base(), POLICY);
    assert.equal(p.decision, "ELIGIBLE");
    assert.equal(p.reference.referenceOutputAtomic, "100000000");
    assert.deepEqual([p.deviation.expectedAdverseBps, p.deviation.worstCaseAdverseBps], [20, 70]);
    assert.deepEqual([p.execution.referenceUsdPerInput, p.execution.expectedUsdPerInput, p.execution.worstCaseUsdPerInput], ["100", "99.800000", "99.300000"]);
    // 10,000 lamports at 100 USD/SOL = 1,000 micro-USD = 0.1 bps of 100 USD, rounded up to 1.
    assert.deepEqual([p.fees.networkFeeUsdMicros, p.fees.networkFeeBps], ["1000", 1]);
    assert.deepEqual(p.totalFundingCost, { expectedBps: 21, worstCaseBps: 71 });
    assert.equal(p.deviation.stablecoinReferenceDeviationBps, 0);
  });

  it("values the output stablecoin at its own reference, never at an assumed USD 1", () => {
    // USDC at 0.995: the same 99.8 USDC is worth less, so the reference output in USDC is larger.
    const p = evaluatePriceProtection(base({ outputReference: ref("usd-coin", "0.995") }), POLICY);
    assert.equal(p.reference.referenceOutputAtomic, "100502512");
    assert.equal(p.deviation.expectedAdverseBps, 70);
    assert.equal(p.deviation.stablecoinReferenceDeviationBps, 50);
  });

  it("rounds toward the adverse side so a deviation is never understated", () => {
    const p = evaluatePriceProtection(base({ expectedOutputAtomic: 99_500_001n }), POLICY);
    assert.equal(p.deviation.expectedAdverseBps, 50, "49.9999 bps rounds up to 50");
  });

  it("decides by the candidate policy: refresh above 50, eligible to 100 after refresh, acceptance to 200, reject beyond", () => {
    const at = (expectedBps: number, afterRefresh: boolean, worstExtraBps = 50) => evaluatePriceProtection(base({
      expectedOutputAtomic: 100_000_000n - BigInt(expectedBps) * 10_000n, minimumOutputAtomic: 100_000_000n - BigInt(expectedBps + worstExtraBps) * 10_000n, afterRefresh }), POLICY);
    assert.equal(at(50, false).decision, "ELIGIBLE");
    assert.deepEqual([at(60, false).decision, at(60, false).reasons], ["REQUOTE_REQUIRED", ["ELEVATED_DEVIATION"]]);
    assert.equal(at(60, true).decision, "ELIGIBLE");
    assert.equal(at(100, true).decision, "ELIGIBLE");
    assert.equal(at(101, true, 40).decision, "ACCEPTANCE_REQUIRED");
    assert.equal(at(101, true, 40).acceptancePermitted, true);
    assert.equal(at(150, true, 51).decision, "REJECTED", "worst case 201 bps");
    assert.equal(at(10, false, 191).decision, "REJECTED", "a small expected deviation does not save a minimum output 201 bps below");
    assert.equal(evaluatePriceProtection(base({ expectedOutputAtomic: 98_800_000n, minimumOutputAtomic: 98_400_000n, afterRefresh: true }),
      { ...POLICY, allowExplicitAcceptance: false }).decision, "REJECTED");
  });

  it("favorable execution is negative and eligible", () => {
    const p = evaluatePriceProtection(base({ expectedOutputAtomic: 100_300_000n, minimumOutputAtomic: 99_800_000n }), POLICY);
    assert.deepEqual([p.decision, p.deviation.expectedAdverseBps], ["ELIGIBLE", -30]);
    assert.ok(p.reasons.includes("FAVORABLE_EXECUTION"));
  });

  it("fails closed on a missing, stale or unreliable reference, a decimals mismatch, invalid terms or a missing fee reference", () => {
    const cases: [Partial<PriceProtectionInput>, string][] = [
      [{ inputReference: null }, "REFERENCE_MISSING"], [{ outputReference: null }, "REFERENCE_MISSING"],
      [{ inputReference: ref("solana", "100", 121) }, "REFERENCE_STALE"], [{ outputReference: ref("usd-coin", "1", 5, true) }, "REFERENCE_STALE"],
      [{ outputReference: ref("usd-coin", "0.98") }, "STABLECOIN_REFERENCE_UNRELIABLE"], [{ inputDecimals: 6 }, "DECIMALS_MISMATCH"],
      [{ outputDecimals: 9 }, "DECIMALS_MISMATCH"], [{ expectedOutputAtomic: 1n, minimumOutputAtomic: 2n }, "INVALID_TERMS"],
      [{ solReference: null }, "FEE_REFERENCE_MISSING"], [{ inputReference: ref("solana", "0") }, "REFERENCE_MISSING"],
    ];
    for (const [overrides, reason] of cases) {
      const p = evaluatePriceProtection(base(overrides), POLICY);
      assert.equal(p.decision, "REJECTED", reason);
      assert.ok(p.reasons.includes(reason as never), `${reason}: ${p.reasons.join(",")}`);
      assert.equal(priceProtectionAllowsRecommendation(p), false);
    }
  });

  it("an executable quote older than the policy allows needs a requote", () => {
    const p = evaluatePriceProtection(base({ quoteFetchedAt: new Date(NOW.getTime() - 31_000) }), POLICY);
    assert.deepEqual([p.decision, p.requoteRequired, p.reasons], ["REQUOTE_REQUIRED", true, ["QUOTE_TOO_OLD"]]);
  });

  it("small and large payments: same price, different fee share; nothing in floating point", () => {
    const small = evaluatePriceProtection(base({ inputAtomic: 10_000_000n, expectedOutputAtomic: 998_000n, minimumOutputAtomic: 993_000n, networkFeeLamports: 10_000n }), POLICY);
    const large = evaluatePriceProtection(base({ inputAtomic: 100_000_000_000n, expectedOutputAtomic: 9_980_000_000n, minimumOutputAtomic: 9_930_000_000n }), POLICY);
    assert.deepEqual([small.deviation.expectedAdverseBps, large.deviation.expectedAdverseBps], [20, 20]);
    assert.deepEqual([small.fees.networkFeeBps, large.fees.networkFeeBps], [10, 1], "0.01 SOL pays 10 bps of fees; 100 SOL pays under 1 (rounded up)");
  });

  it("parses its own output and refuses contradictions", () => {
    const p = evaluatePriceProtection(base(), POLICY);
    assert.deepEqual(parsePriceProtection(JSON.parse(JSON.stringify(p)), "pp"), p);
    assert.throws(() => parsePriceProtection({ ...p, acceptancePermitted: true }, "pp"), V2ValidationError);
    assert.throws(() => parsePriceProtection({ ...p, deviation: { ...p.deviation, worstCaseAdverseBps: 201 } }, "pp"), V2ValidationError);
    assert.throws(() => parsePriceProtection({ ...p, decision: "OVERRIDDEN" }, "pp"), V2ValidationError);
  });
});
