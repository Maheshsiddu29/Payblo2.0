import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { encodeBase58, NOMINAL_USD_CONVENTION, parseIsoTimestamp } from "@payblo/shared/v2";
import { customerPaymentLabel, isActiveMerchantInvoice, needsSettlementFollowUp,
  parseCreationJournal, showsInHistory, usdSettlementLabel } from "../app/(glass)/v2/merchant-invoices.ts";
import { readBankInvoice, SANDBOX_PAYOUT_COMPLETED_TEXT, type BankInvoice } from "../app/(glass)/v2/bank-service.ts";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const OPEN = { state: "OPEN", payment: "NONE", safeToCollectAnother: true, expiresAt: parseIsoTimestamp(new Date(NOW + 300_000).toISOString(), "expiresAt") } as const;
const PAID = { ...OPEN, state: "PAID", payment: "FINALIZED", safeToCollectAnother: false } as const;
const EXPIRED = { ...OPEN, state: "EXPIRED", expiresAt: parseIsoTimestamp(new Date(NOW - 1000).toISOString(), "expiresAt") } as const;
const UNRESOLVED = { ...EXPIRED, payment: "VERIFICATION_PENDING", safeToCollectAnother: false } as const;

/** Inputs: payout - Fixture payout state. collection - Fixture collection state. resolve - Unresolved transfer flag. Returns: Settlement fields used for recovery. Errors: None. */
function settlement(payout: BankInvoice["settlement"]["payout"], collection: BankInvoice["settlement"]["collection"], resolve = false) {
  return { payout, collection, actions: { resolveObservedTransfers: resolve } };
}

test("direct checkout resumes payable or unresolved invoices and archives finalized or safely expired invoices", () => {
  assert.equal(isActiveMerchantInvoice(OPEN, undefined, NOW), true);
  assert.equal(isActiveMerchantInvoice(UNRESOLVED, undefined, NOW), true);
  assert.equal(isActiveMerchantInvoice(PAID, undefined, NOW), false);
  assert.equal(isActiveMerchantInvoice(EXPIRED, undefined, NOW), false);
  assert.equal(isActiveMerchantInvoice({ ...EXPIRED, state: "OPEN" }, undefined, NOW), false);
});

test("a finalized collection clears customer recovery even when its payout or transfer needs review", () => {
  assert.equal(isActiveMerchantInvoice(OPEN, settlement("NOT_CREATED", "NOT_STARTED"), NOW), true);
  for (const payout of ["NOT_CREATED", "PAYOUT_PENDING", "SUBMITTED", "PAYOUT_ACCEPTED", "PAYOUT_FAILED", "RECONCILIATION_REQUIRED"] as const) {
    assert.equal(isActiveMerchantInvoice(PAID, settlement(payout, "VERIFIED_FINALIZED"), NOW), false, payout);
  }
  assert.equal(isActiveMerchantInvoice(PAID, settlement("SANDBOX_COMPLETED", "VERIFIED_FINALIZED", true), NOW), false);
  assert.equal(isActiveMerchantInvoice(OPEN, settlement("NOT_CREATED", "NOT_STARTED", true), NOW), true);
  assert.equal(isActiveMerchantInvoice({ ...OPEN, payment: "CONFIRMED" }, settlement("NOT_CREATED", "CONFIRMED"), NOW), true);
  assert.equal(isActiveMerchantInvoice(EXPIRED, settlement("NOT_CREATED", "REQUIRES_REVIEW"), NOW), true);
  assert.equal(isActiveMerchantInvoice(EXPIRED, settlement("NOT_CREATED", "NOT_STARTED"), NOW), false);
});

/** Inputs: payout - Fixture payout state. Returns: A parsed, finalized bank invoice with that payout state. Errors: Fixture shape must match the wire contract. */
function collectedInvoice(payout: "PAYOUT_PENDING" | "SANDBOX_COMPLETED" | "PAYOUT_FAILED") {
  const reference = encodeBase58(randomBytes(32));
  const collectionWallet = encodeBase58(randomBytes(32));
  const collection = { safeToCollectAnother: false };
  const summaries = {
    PAYOUT_PENDING: { status: "PAYOUT_PENDING", statusText: "Sandbox USD payout is being created." },
    SANDBOX_COMPLETED: { status: "SANDBOX_PAYOUT_COMPLETED", statusText: SANDBOX_PAYOUT_COMPLETED_TEXT },
    PAYOUT_FAILED: { status: "PAYOUT_FAILED", statusText: "Sandbox USD payout failed. Payblo is reviewing it." },
  };
  return { mode: "USD_BANK_SANDBOX" as const, ...readBankInvoice({
    request: { ...PAID, requestId: randomUUID(), statusVersion: 3, cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE",
      asset: { symbol: "USDC", decimals: 6 }, reference, collection, label: "Fixture merchant", amountAtomic: "1500000",
      updatedAt: new Date(NOW).toISOString(), checkoutUrl: "https://fixture.example/pay/" + reference, recipientWallet: collectionWallet,
      pricing: { currency: "USD", amountMinor: "150", convention: NOMINAL_USD_CONVENTION } },
    settlement: { ...summaries[payout], mode: "USD_BANK_SANDBOX", environment: "SANDBOX", simulated: true, payout,
      obligationId: randomUUID(), usdAmountCents: 150, settlementAtomic: "1500000", collectionWallet,
      collection: "VERIFIED_FINALIZED", collectionEvidence: null,
      actions: { cancelInvoice: false, resolveObservedTransfers: false, customerMayPayAgain: false,
        payoutRecovery: payout === "PAYOUT_FAILED" ? "OPERATOR_REVIEW" : "NONE" } },
  }) };
}

test("pending and failed payouts remain in history and can keep updating after collection", () => {
  const pending = collectedInvoice("PAYOUT_PENDING");
  const failed = collectedInvoice("PAYOUT_FAILED");
  const complete = collectedInvoice("SANDBOX_COMPLETED");
  for (const invoice of [pending, failed, complete]) assert.equal(showsInHistory(invoice), true);
  assert.equal(needsSettlementFollowUp(pending), true);
  assert.equal(needsSettlementFollowUp(failed), true);
  assert.equal(needsSettlementFollowUp(complete), false);
  const confirmed = { ...pending, request: { ...pending.request, state: "OPEN", payment: "CONFIRMED" },
    settlement: { ...pending.settlement, collection: "CONFIRMED", payout: "NOT_CREATED" } } as const;
  assert.equal(showsInHistory(confirmed), true);
});

test("merchant labels distinguish collection finality, payout pending, sandbox completion and failure", () => {
  assert.equal(customerPaymentLabel({ ...OPEN, expiresAt: null }), "Awaiting customer payment");
  assert.match(customerPaymentLabel({ ...OPEN, payment: "CONFIRMED" }), /confirmed.*finality pending/);
  assert.equal(customerPaymentLabel(PAID), "Customer payment finalized");
  for (const [payout, label] of [
    ["PAYOUT_PENDING", "USD payout pending"], ["PAYOUT_FAILED", "Sandbox USD payout failed"],
    ["SANDBOX_COMPLETED", SANDBOX_PAYOUT_COMPLETED_TEXT],
  ] as const) {
    const invoice = collectedInvoice(payout);
    assert.equal(usdSettlementLabel(invoice.request, invoice.settlement), label);
  }
});

test("issuance recovery preserves legacy keys and exact bodies and rejects a corrupt journal", () => {
  const key = randomUUID();
  const body = '{"amountMinor":450}';
  assert.deepEqual(parseCreationJournal(JSON.stringify({ key, text: body })), { key, body });
  assert.deepEqual(parseCreationJournal(JSON.stringify({ key, body })), { key, body });
  assert.throws(() => parseCreationJournal(JSON.stringify({ key: "invalid", body })));
  assert.throws(() => parseCreationJournal(JSON.stringify({ key, body: {} })));
});
