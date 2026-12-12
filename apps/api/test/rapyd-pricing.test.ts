import assert from "node:assert/strict";
import { test } from "node:test";
import { priceRapydSandbox, reviewRapydEconomics } from "../src/market/rapyd-pricing.ts";

const NOW = 1_796_906_636n;
const INDICATION = { recipientPaise: 10_000n, senderUsdCents: 118n, inrPerUsdE12: 84_724_177_835_200n,
  observedAt: NOW, issuedAt: NOW - 2n, expiresAt: NOW + 60n };
const BOUNDS = { providerFeeUsdCents: 25n, providerDebitUsdCents: 145n, recipientFeePaise: 0n,
  networkUsdc: 4_000n, treasuryUsdc: 6_000n, usdcUsdFloorE8: 99_990_000n };
const REQUEST = { indication: INDICATION, reference: { usdcUsdE8: 99_990_000n, observedAt: NOW - 4n }, now: NOW,
  costs: BOUNDS, attempt: 1n, maxDebitUsdc: 2_000_000n, maxFeeUsdc: 250_000n, minInrPaise: 10_000n,
  availableBondUsdc: 2_105_264n, authorizationExpiry: NOW + 240n, marginUsdc: 9_819n };

/**
 * Ensures unproven fees or provider expiry cannot produce an executable reimbursement.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if an incomplete indication is priceable.
 */
function provisional(): void {
  const expected = { status: "PROVISIONAL", indicativePrincipalUsdc: 1_180_119n, adverseSenderUsdCents: 120n };
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, costs: null }), expected);
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, indication: { ...INDICATION, issuedAt: null, expiresAt: null } }), expected);
}

/**
 * Checks that bounds cover adverse FX, explicit expenses and a positive margin inside the signed caps.
 * Inputs: None. Returns: Nothing. Errors: AssertionError on rounding, amount or admission mistakes.
 */
function bounds(): void {
  assert.deepEqual(priceRapydSandbox(REQUEST), { status: "PRICEABLE", amountInrPaise: 10_000n,
    principalUsdc: 1_450_146n, feeUsdc: 19_819n, debitUsdc: 1_469_965n, marginFloorUsdc: 9_819n, expiry: NOW + 56n });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, maxDebitUsdc: 1_090_000n }), { status: "DECLINED", reason: "AUTHORIZATION" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, maxFeeUsdc: 19_818n }), { status: "DECLINED", reason: "AUTHORIZATION" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, costs: { ...BOUNDS, providerDebitUsdCents: 144n } }),
    { status: "DECLINED", reason: "PROVIDER_LIMIT" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, costs: { ...BOUNDS, providerFeeUsdCents: 26n } }),
    { status: "DECLINED", reason: "PROVIDER_LIMIT" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, costs: { ...BOUNDS, providerDebitUsdCents: 151n } }),
    { status: "DECLINED", reason: "PROVIDER_LIMIT" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, costs: { ...BOUNDS, recipientFeePaise: 1n } }),
    { status: "DECLINED", reason: "PROVIDER_LIMIT" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, availableBondUsdc: 1_450_145n }), { status: "DECLINED", reason: "COLLATERAL" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, marginUsdc: 0n }), { status: "DECLINED", reason: "EXPENSES" });
}

/**
 * Exercises fixed amount, attempt count, independent rate age and safe confirmation timing.
 * Inputs: None. Returns: Nothing. Errors: AssertionError on policy leaks.
 */
function scope(): void {
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, attempt: 2n }), { status: "DECLINED", reason: "SCOPE" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, indication: { ...INDICATION, recipientPaise: 9_999n } }),
    { status: "DECLINED", reason: "SCOPE" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, maxDebitUsdc: 2_000_001n }), { status: "DECLINED", reason: "SCOPE" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, reference: { ...REQUEST.reference, observedAt: NOW - 61n } }),
    { status: "DECLINED", reason: "STALE_REFERENCE" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, indication: { ...INDICATION, observedAt: NOW - 61n } }),
    { status: "DECLINED", reason: "EXPIRY" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, indication: { ...INDICATION, issuedAt: NOW - 61n } }),
    { status: "DECLINED", reason: "EXPIRY" });
  assert.deepEqual(priceRapydSandbox({ ...REQUEST, authorizationExpiry: NOW + 10n }), { status: "DECLINED", reason: "EXPIRY" });
}

test("Rapyd indication remains provisional without cost or provider validity evidence", provisional);
test("Rapyd quote protects exact INR, reimbursement, collateral and customer authorization", bounds);
test("Rapyd refuses stale evidence or a run outside the one-attempt approval", scope);

const SIGNED = { principalUsdc: 1_450_146n, feeUsdc: 19_819n, amountInrPaise: 10_000n };
const SPLIT = { networkAllowanceUsdc: 4_000n, treasuryAllowanceUsdc: 6_000n, baseCompensationUsdc: 5_000n,
  liquidityPremiumUsdc: 2_000n, riskPremiumUsdc: 2_819n };
const COSTS = { networkUsdc: 4_000n, treasuryUsdc: 6_000n, expectedLossBps: 50n, usdcUsdHaircutBps: 0n, marginFloorUsdc: 9_819n };
const TERMS = { senderUsdCents: 118n, feeUsdCents: 25n, debitUsdCents: 143n, recipientPaise: 10_000n, recipientDeductionPaise: 0n };
const REVIEW = { signed: SIGNED, feeSplit: SPLIT, terms: TERMS, reference: { usdcUsdE8: 99_990_000n, observedAt: NOW - 4n },
  signedUsdcUsdFloorE8: 99_990_000n, costs: COSTS, now: NOW };

/**
 * Builds the expected economics for the base review, overriding the fields a case changes.
 * Inputs: changes - Fields that differ. Returns: Economics. Errors: None.
 */
function economics(changes: Record<string, bigint> = {}) {
  return { usdcUsdFloorE8: 99_990_000n, providerSpendUsdc: 1_430_144n, networkUsdc: 4_000n, treasuryUsdc: 6_000n,
    reimbursedExpensesUsdc: 1_440_144n, principalHeadroomUsdc: 20_002n, allowanceVarianceUsdc: 0n,
    baseCompensationUsdc: 5_000n, liquidityPremiumUsdc: 2_000n, riskPremiumUsdc: 2_819n, expectedLossUsdc: 7_151n,
    netCashMarginUsdc: 29_821n, riskAdjustedMarginUsdc: 22_670n, marginFloorUsdc: 9_819n, ...changes };
}

/**
 * Checks cash and risk-adjusted margins, their separation into components and the inclusive floor.
 * Inputs: None. Returns: Nothing. Errors: AssertionError on a rounding, boundary or classification mistake.
 */
function review(): void {
  // 143 cents at 0.9999 rounds up to 1.430144 USDC. Expenses 1.440144; cash margin 0.029821.
  // Expected loss is 50 bps of the provider exposure, rounded up: 0.007151, deducted once.
  const covered = reviewRapydEconomics(REVIEW);
  assert.deepEqual(covered, { status: "COVERED", economics: economics() });
  const e = covered.economics!;
  // Cash margin is exactly headroom, allowance variance and the three compensation parts.
  assert.equal(e.netCashMarginUsdc, e.principalHeadroomUsdc + e.allowanceVarianceUsdc + e.baseCompensationUsdc +
    e.liquidityPremiumUsdc + e.riskPremiumUsdc);
  // Expected loss is not an expense, and the risk premium is not deducted as well.
  assert.equal(e.reimbursedExpensesUsdc, e.providerSpendUsdc + e.networkUsdc + e.treasuryUsdc);
  assert.equal(e.riskAdjustedMarginUsdc, e.netCashMarginUsdc - e.expectedLossUsdc);
  // A debit at the full bound with no expected loss leaves exactly the floor, which is accepted.
  const full = { ...TERMS, senderUsdCents: 120n, debitUsdCents: 145n };
  const atFloor = economics({ providerSpendUsdc: 1_450_146n, reimbursedExpensesUsdc: 1_460_146n, principalHeadroomUsdc: 0n,
    expectedLossUsdc: 0n, netCashMarginUsdc: 9_819n, riskAdjustedMarginUsdc: 9_819n });
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: full, costs: { ...COSTS, expectedLossBps: 0n } }),
    { status: "COVERED", economics: atFloor });
  // One basis point of expected loss puts the same quote below the floor although its cash margin meets it.
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: full, costs: { ...COSTS, expectedLossBps: 1n } }),
    { status: "REFUSED", reason: "BELOW_MARGIN", economics: { ...atFloor, expectedLossUsdc: 146n, riskAdjustedMarginUsdc: 9_673n } });
}

/**
 * Checks the inclusive floor on the risk-adjusted margin, the haircut and an allowance overrun.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if a thin margin is accepted.
 */
function agentMargin(): void {
  assert.equal(reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, marginFloorUsdc: 22_670n } }).status, "COVERED");
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, marginFloorUsdc: 22_671n } }),
    { status: "REFUSED", reason: "BELOW_MARGIN", economics: economics({ marginFloorUsdc: 22_671n }) });
  // A 10 bps haircut lowers the conversion rate below the signed floor and raises the provider spend.
  const haircut = reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, usdcUsdHaircutBps: 10n } });
  assert.equal(haircut.economics?.usdcUsdFloorE8, 99_890_010n);
  assert.equal(haircut.economics?.providerSpendUsdc, 1_431_575n);
  // Network costs above the signed allowance reduce the agent's margin; the customer's total never grows.
  const overrun = reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, networkUsdc: 10_000n } });
  assert.equal(overrun.economics?.allowanceVarianceUsdc, -6_000n);
  assert.equal(overrun.economics?.netCashMarginUsdc, 23_821n);
}

/**
 * Checks a signed principal that cannot cover the provider debit, reporting the resulting loss.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if the agent would subsidize the payout.
 */
function principalShortfall(): void {
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: { ...TERMS, senderUsdCents: 121n, debitUsdCents: 146n } }),
    { status: "REFUSED", reason: "PRINCIPAL_SHORTFALL", economics: economics({ providerSpendUsdc: 1_460_147n,
      reimbursedExpensesUsdc: 1_470_147n, principalHeadroomUsdc: -10_001n, expectedLossUsdc: 7_301n,
      netCashMarginUsdc: -182n, riskAdjustedMarginUsdc: -7_483n }) });
}

/**
 * Replays Gamma's DEMO-05 quote: a reference-priced principal cannot cover the provider's USD debit.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if the rehearsal quote would be accepted.
 */
function gammaRehearsal(): void {
  const gamma = { ...REVIEW, signed: { principalUsdc: 1_081_314n, feeUsdc: 9_819n, amountInrPaise: 10_000n },
    feeSplit: { networkAllowanceUsdc: 0n, treasuryAllowanceUsdc: 0n, baseCompensationUsdc: 9_819n, liquidityPremiumUsdc: 0n, riskPremiumUsdc: 0n },
    terms: { ...TERMS, feeUsdCents: 0n, debitUsdCents: 118n }, reference: { usdcUsdE8: 99_980_000n, observedAt: NOW - 3n },
    signedUsdcUsdFloorE8: 99_980_000n };
  // As quoted, no operating cost was approved: the review cannot proceed.
  assert.deepEqual(reviewRapydEconomics({ ...gamma, costs: null }), { status: "REFUSED", reason: "UNKNOWN_COST", economics: null });
  // Even with every operating cost and expected loss at zero, the agent loses 0.089104 USDC.
  const zero = { networkUsdc: 0n, treasuryUsdc: 0n, expectedLossBps: 0n, usdcUsdHaircutBps: 0n, marginFloorUsdc: 1n };
  const result = reviewRapydEconomics({ ...gamma, costs: zero });
  assert.equal(result.status, "REFUSED");
  assert.equal(result.status === "REFUSED" && result.reason, "PRINCIPAL_SHORTFALL");
  assert.equal(result.economics?.providerSpendUsdc, 1_180_237n);
  assert.equal(result.economics?.netCashMarginUsdc, -89_104n);
  assert.equal(result.economics?.riskAdjustedMarginUsdc, -89_104n);
}

/**
 * Refuses inconsistent terms, a recipient mismatch, stale or optimistic conversion, unknown costs and an unknown fee split.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if unproven evidence is reviewed as covered.
 */
function reviewRefusals(): void {
  const refused = (reason: string) => ({ status: "REFUSED", reason, economics: null });
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: { ...TERMS, debitUsdCents: 142n } }), refused("TERMS"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: { ...TERMS, recipientDeductionPaise: 1n } }), refused("TERMS"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, terms: { ...TERMS, recipientPaise: 9_999n } }), refused("RECIPIENT_MISMATCH"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, reference: { ...REVIEW.reference, observedAt: NOW - 61n } }),
    refused("STALE_REFERENCE"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, reference: { ...REVIEW.reference, observedAt: NOW + 1n } }),
    refused("STALE_REFERENCE"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, costs: null }), refused("UNKNOWN_COST"));
  for (const field of Object.keys(COSTS)) {
    assert.deepEqual(reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, [field]: null } }), refused("UNKNOWN_COST"), field);
  }
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, feeSplit: null }), refused("UNKNOWN_FEE_SPLIT"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, feeSplit: { ...SPLIT, riskPremiumUsdc: 2_820n } }), refused("FEE_SPLIT"));
  assert.deepEqual(reviewRapydEconomics({ ...REVIEW, signedUsdcUsdFloorE8: 99_990_001n }), refused("EXPENSES"));
  for (const change of [{ networkUsdc: -1n }, { expectedLossBps: 10_001n }, { usdcUsdHaircutBps: 10_000n }, { marginFloorUsdc: 0n }]) {
    assert.deepEqual(reviewRapydEconomics({ ...REVIEW, costs: { ...COSTS, ...change } }), refused("EXPENSES"));
  }
}

test("Rapyd review separates cash and risk-adjusted margin and accepts equality with the floor", review);
test("Rapyd review refuses insufficient agent margin after expected loss and allowance overruns", agentMargin);
test("Rapyd review refuses a signed principal below the provider debit and reports the loss", principalShortfall);
test("Rapyd review refuses Gamma's original DEMO-05 quote as unknown cost and as a principal shortfall", gammaRehearsal);
test("Rapyd review refuses inconsistent terms, stale conversion, unknown costs and an unknown fee split", reviewRefusals);
