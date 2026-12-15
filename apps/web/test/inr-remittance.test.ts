import assert from "node:assert/strict";
import test from "node:test";
import { readCorridor, readRemittanceQuote } from "../app/(glass)/v2/remittance-service.ts";
import { readBankRecipient } from "../app/(glass)/v2/recipient-service.ts";
import { readBeneficiaryRegistration } from "../app/(glass)/v2/beneficiary-service.ts";

// Phase I INR (Core migration 026). Synthetic Core payloads; no provider data.
const ID = "11111111-1111-4111-8111-111111111111";
const QID = "22222222-2222-4222-8222-222222222222";
const AT = "2026-12-15T18:00:00.000Z";
const INR = { referenceRate: "84724177835200", conversionMinor: "119", rateProtectionMinor: "2", providerFeeMaxMinor: "25", totalMinor: "146",
  maxRateMoveBps: 150, residualPolicy: "RETURNED_TO_CUSTOMER", observedAt: AT };
const QUOTE = { corridor: "IN-INR", recipientAmount: { currency: "INR", minor: "10000" }, collectionUsdcAtomic: "1460000", kind: "INR_FX_BOUNDED_USD_DEBIT",
  executable: true, indicative: { rate: "84.7241778352", usdMinor: "119", observedAt: AT, source: "rapyd-sandbox fx_rates" }, inr: INR,
  paybloFeeMinor: "0", providerFeeMinor: null, validUntil: AT, liquidity: "AVAILABLE", blockedReasons: [],
  recipient: { recipientId: ID, displayName: "Amma savings", accountLast4: "5678", verified: true }, quoteId: QID, expiresAt: AT };

test("an executable INR quote is accepted only when its breakdown sums and the USDC collection equals the total", () => {
  const quote = readRemittanceQuote(QUOTE);
  assert.equal(quote.currency, "INR");
  assert.equal(quote.recipientMinor, "10000");
  assert.equal(quote.inr?.totalMinor, "146");
  assert.equal(quote.collectionUsdcAtomic, "1460000");
  assert.throws(() => readRemittanceQuote({ ...QUOTE, inr: { ...INR, totalMinor: "145" } }), /INR terms/);
  assert.throws(() => readRemittanceQuote({ ...QUOTE, collectionUsdcAtomic: "1450000" }));
  assert.throws(() => readRemittanceQuote({ ...QUOTE, inr: { ...INR, residualPolicy: "RETAINED_BY_PAYBLO_AS_FEE" } }));
  assert.throws(() => readRemittanceQuote({ ...QUOTE, inr: null }), "executable INR needs its terms");
  // The indicative (not executable) INR quote still parses as before.
  assert.equal(readRemittanceQuote({ ...QUOTE, kind: "INDICATIVE_FX_NOT_EXECUTABLE", executable: false, inr: null, collectionUsdcAtomic: null,
    validUntil: null, quoteId: null, expiresAt: null }).executable, false);
});

test("the India corridor is executable only with bounded-FX terms; the US corridor stays nominal", () => {
  const route = { provider: "rapyd", environment: "SANDBOX", liveExecutable: false, instantRail: false, providerFeeMinor: null, sandboxExecutable: true,
    quoteKind: "INR_FX_BOUNDED_USD_DEBIT", deliveryMethod: "in_ach_bank", expectedDelivery: "Bank transfer", providerFeeNote: "capped",
    limits: { maxRecipientMinor: 50000, minRecipientMinor: 100 }, blockedReasons: [] };
  const corridor = { country: "IN", currency: "INR", preference: "LOWEST_COST", routes: [route], decision: "ONLY_ROUTE", recommendedRouteIndex: 0,
    liveRecommendation: false, advisor: "NOT_CONSULTED" };
  assert.equal(readCorridor(corridor).routes[0]!.minRecipientMinor, 100);
  assert.throws(() => readCorridor({ ...corridor, routes: [{ ...route, quoteKind: "INDICATIVE_FX_NOT_EXECUTABLE" }] }));
  assert.throws(() => readCorridor({ ...corridor, country: "US", currency: "USD" }));
});

test("an Indian bank recipient parses with its corridor; an unknown corridor is refused", () => {
  const recipient = { recipientId: ID, country: "IN", currency: "INR", deliveryMethod: "in_ach_bank", displayName: "Amma savings", accountLast4: "5678",
    verification: { state: "VERIFIED", verifiedAt: AT, method: "PROVIDER_REGISTRATION", accountOwnershipVerified: false, providerState: "IN_SYNC", providerCheckedAt: AT },
    provider: { name: "rapyd", environment: "SANDBOX" }, state: "ACTIVE", version: 1, createdAt: AT, updatedAt: AT, revokedAt: null };
  assert.equal(readBankRecipient(recipient).corridor, "IN-INR");
  assert.throws(() => readBankRecipient({ ...recipient, deliveryMethod: "us_standard_ach_bank" }));
  assert.throws(() => readBankRecipient({ ...recipient, country: "GB", currency: "GBP" }));
});

test("an India registration only collects the India fields", () => {
  const view = { registrationId: ID, state: "AWAITING_DETAILS", recipientId: null, replayUntil: null, expiresAt: AT,
    fields: ["first_name", "last_name", "bank_account_type", "account_number", "ifsc"].map((name) => ({ name, collected: true, required: true, sensitive: name !== "first_name" && name !== "last_name" })),
    corridor: { country: "IN", currency: "INR", deliveryMethod: "in_ach_bank", entityType: "individual" },
    provider: { name: "rapyd", environment: "SANDBOX" },
    verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false } };
  assert.equal(readBeneficiaryRegistration(view).corridorKey, "IN-INR");
  assert.throws(() => readBeneficiaryRegistration({ ...view, fields: [...view.fields, { name: "aba", collected: true, required: true, sensitive: true }] }));
});

test("a parsed INR remittance parses again unchanged (the proxy projects it, the browser reads the projection)", async () => {
  const { readRemittance } = await import("../app/(glass)/v2/remittance-service.ts");
  const { PAYOUT_HELD_TEXT } = await import("../app/(glass)/v2/bank-service.ts");
  const SETTLEMENT = { mode: "USD_BANK_SANDBOX", environment: "SANDBOX", simulated: true, status: "PAYOUT_PENDING", statusText: PAYOUT_HELD_TEXT,
    payout: "PAYOUT_PENDING", collection: "VERIFIED_FINALIZED" };
  const remittance = { remittanceId: ID, reference: "8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", paymentCode: null, environment: "SANDBOX", state: "QUOTE_AVAILABLE",
    amount: { currency: "USD", minor: "146", collectionUsdcAtomic: "1460000" }, recipientAmount: { currency: "INR", minor: "10000" },
    inr: { referenceRate: INR.referenceRate, conversionMinor: "119", rateProtectionMinor: "2", providerFeeMaxMinor: "25", maxRateMoveBps: 150, residualPolicy: "RETURNED_TO_CUSTOMER" },
    costs: { estimatedConversionMinor: "119", maxCollectionMinor: "146", reconciledProviderDebitMinor: "120", finalCustomerCostMinor: "120", refundOwedMinor: "26", paybloFeeMinor: "0" },
    refund: { refundId: QID, reason: "UNUSED_FX_ALLOWANCE", state: "OWED", amountAtomic: "260000", mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      destinationWallet: "8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", signature: null, finalizedAt: null, basis: {} },
    recipient: { recipientId: ID, displayName: "Amma savings", accountLast4: "5678" }, quoteId: QID,
    settlement: SETTLEMENT, createdAt: AT, expiresAt: AT };
  const once = readRemittance(remittance);
  assert.equal(once.recipientAmount.currency, "INR");
  assert.deepEqual(readRemittance(JSON.parse(JSON.stringify(once))), once);
  assert.throws(() => readRemittance({ ...remittance, costs: { ...remittance.costs, refundOwedMinor: "27" } }), /costs/);
  assert.throws(() => readRemittance({ ...remittance, refund: { ...remittance.refund, amountAtomic: "1460001" } }), /exceeds/);
});
