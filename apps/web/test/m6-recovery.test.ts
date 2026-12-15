import assert from "node:assert/strict";
import test from "node:test";
import { encodeBase58, NOMINAL_USD_CONVENTION } from "@payblo/shared/v2";
import { readBeneficiaryRegistration, readDeliveryMethods } from "../app/(glass)/v2/beneficiary-service.ts";
import { readCheckoutStatus } from "../app/(glass)/v2/bank-service.ts";
import { readCoreFeatures } from "../app/(glass)/v2/features.ts";
import { readIntentEvents, readIntentPage, readRepaymentList } from "../app/(glass)/v2/recovery-service.ts";
import { readBankEligibility, readBankRecipients } from "../app/(glass)/v2/recipient-service.ts";

const ID = "72e22824-1a60-4376-b6a1-2e626bad6c8c";
const AT = "2026-12-14T15:00:00.000Z";

test("history uses an opaque cursor and ordered Core versions with safe review text", () => {
  assert.deepEqual(readIntentPage({ items: [], nextCursor: null }), { items: [], nextCursor: null });
  assert.throws(() => readIntentPage({ items: [], nextCursor: "123" }), /cursor/);
  const event = { version: 4, at: AT, state: "REQUIRES_REVIEW", status: {
    review: { reason: "CONFLICTING_EVIDENCE", endpoints: ["fixture-endpoint"] },
  } };
  const parsed = readIntentEvents({ intentId: ID, events: [event] });
  assert.match(parsed.events[0]!.review!, /conflicting evidence/);
  assert.ok(!JSON.stringify(parsed).includes("fixture-endpoint"));
  assert.throws(() => readIntentEvents({ intentId: ID, events: [event, event] }), /Unordered/);
});

test("repayment discovery rejects impossible expiry and strips review message bytes from list items", () => {
  const operation = { operationId: ID, vaultId: 1, positionId: 2, state: "PREPARED", signature: null,
    statusVersion: 1, expiredReason: null, updatedAt: AT, transaction: "fixture-bytes", terms: { messageSha256: "fixture-digest" } };
  assert.equal(readRepaymentList({ items: [operation] }).items[0]?.operationId, ID);
  assert.doesNotMatch(JSON.stringify(readRepaymentList({ items: [operation] })), /fixture-bytes|fixture-digest/);
  assert.throws(() => readRepaymentList({ items: [{ ...operation, state: "EXPIRED" }] }), /Inconsistent/);
  assert.equal(readRepaymentList({ items: [{ ...operation, state: "EXPIRED", expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED" }] })
    .items[0]?.expiredReason, "BLOCKHASH_EXPIRED_UNSIGNED");
});

test("recipient projections keep masked digits and refuse unsupported delivery claims", () => {
  const bank = { recipientId: ID, displayName: "Fixture recipient", country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank",
    accountLast4: "4321", state: "ACTIVE", provider: { name: "rapyd", environment: "SANDBOX", beneficiaryId: "fixture-reference" },
    verification: { state: "VERIFIED", verifiedAt: AT } };
  assert.equal(readBankRecipients({ items: [bank] }).items[0]?.accountLast4, "4321");
  assert.doesNotMatch(JSON.stringify(readBankRecipients({ items: [bank] })), /beneficiaryId|fixture-reference/);
  assert.throws(() => readBankRecipients({ items: [{ ...bank, accountLast4: "123456" }] }));
  const eligibility = { recipientId: ID, corridor: { country: "US", currency: "USD", deliveryMethod: bank.deliveryMethod },
    environment: "SANDBOX", eligible: false, liveExecutable: false, blockedReasons: ["REMITTANCE_PAYOUTS_DISABLED"], notices: [] };
  assert.deepEqual(readBankEligibility(readBankEligibility(eligibility)), eligibility);
  assert.throws(() => readBankEligibility({ ...eligibility, liveExecutable: true }));
});

test("the checkout retains Core's read-side remittance purpose and validates sandbox terms", () => {
  const reference = encodeBase58(new Uint8Array(32).fill(3));
  const request = {
    reference, cluster: "solana-devnet", purpose: "REMITTANCE", usage: "SINGLE_USE", state: "OPEN", payment: "NONE",
    safeToCollectAnother: true, statusVersion: 1, asset: { symbol: "USDC", decimals: 6 }, amountAtomic: "1250000",
    pricing: { currency: "USD", amountMinor: "125", convention: NOMINAL_USD_CONVENTION }, label: "Sandbox remittance",
    expiresAt: AT, updatedAt: AT, settlement: { mode: "USD_BANK_SANDBOX", environment: "SANDBOX", simulated: true,
      status: "AWAITING_PAYMENT", statusText: "Waiting for the customer to pay.", collection: "NOT_STARTED", payout: "NOT_CREATED" },
  };
  assert.equal(readCheckoutStatus(request).purpose, "REMITTANCE");
  assert.throws(() => readCheckoutStatus({ ...request, amountAtomic: "2500000" }), /sandbox remittance/);
  assert.throws(() => readCheckoutStatus({ ...request, cluster: "solana-mainnet" }), /sandbox remittance/);
});

test("legacy feature flags and indicative rates cannot start a sandbox remittance", () => {
  const base = {
    cluster: "solana-devnet", remittance: { liveDelivery: false, savedRecipients: true },
    recovery: { repayments: false }, usdBankSettlement: { payoutExecution: true },
  };
  assert.equal(readCoreFeatures(base).sandboxRemittance, false);
  assert.equal(readCoreFeatures({ ...base, remittance: { ...base.remittance, sandboxPayoutsToRecipients: true } }).sandboxRemittance, true);
  assert.equal(readCoreFeatures({ ...base, usdBankSettlement: { payoutExecution: false },
    remittance: { ...base.remittance, sandboxPayoutsToRecipients: true } }).sandboxRemittance, false);
  assert.equal(readCoreFeatures({ ...base, cluster: "solana-mainnet",
    remittance: { ...base.remittance, sandboxPayoutsToRecipients: true } }).sandboxRemittance, false);
});

test("borrowing appears only where Core runs lending (M6.6 D-01)", () => {
  const base = { cluster: "solana-devnet", usdBankSettlement: { payoutExecution: false }, recovery: { repayments: false },
    remittance: { liveDelivery: false, savedRecipients: false } };
  assert.equal(readCoreFeatures(base).lending, false, "no funding block: off");
  assert.equal(readCoreFeatures({ ...base, funding: { solConversion: false, borrowToPay: false } }).lending, false);
  assert.equal(readCoreFeatures({ ...base, funding: { borrowToPay: "yes" } }).lending, false, "only a literal true enables it");
  assert.equal(readCoreFeatures({ ...base, funding: { borrowToPay: true } }).lending, true);
  assert.equal(readCoreFeatures({ ...base, recovery: { repayments: true } }).lending, true, "open repayments keep the entry");
});

test("beneficiary discovery only offers supported sandbox ACH methods", () => {
  const ach = { method: "us_standard_ach_bank", category: "bank", name: "ACH", available: true, supported: true };
  const wire = { method: "us_wires_bank", category: "bank", name: "Wire", available: true, supported: false };
  const methods = { corridor: { country: "US", currency: "USD" }, methods: [ach, wire], supported: true };
  assert.deepEqual(readDeliveryMethods(methods), methods);
  assert.throws(() => readDeliveryMethods({ ...methods, methods: [ach, { ...wire, supported: true }] }));
});

test("beneficiary registration exposes neither bank details nor ownership claims", () => {
  const view = { registrationId: ID, state: "OUTCOME_UNKNOWN", recipientId: null, replayUntil: AT, expiresAt: AT,
    fields: [{ name: "account_number", collected: true, required: true, sensitive: true, rawValue: "synthetic-account" }],
    corridor: { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", entityType: "individual" },
    provider: { name: "rapyd", environment: "SANDBOX" },
    verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false } };
  const projected = readBeneficiaryRegistration(view);
  assert.deepEqual(readBeneficiaryRegistration(projected), projected);
  assert.doesNotMatch(JSON.stringify(projected), /synthetic-account/);
  assert.throws(() => readBeneficiaryRegistration({ ...view, verification: { ...view.verification, accountOwnershipVerified: true } }));
  assert.throws(() => readBeneficiaryRegistration({ ...view, fields: [{ name: "date_of_birth", collected: false, required: true, sensitive: true }] }));
  assert.throws(() => readBeneficiaryRegistration({ ...view, state: "REGISTERED" }));
});
