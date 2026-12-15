import assert from "node:assert/strict";
import test from "node:test";
import { isSettlementStatusText, parsePublicSettlementSummary, PAYOUT_HELD_TEXT, PAYOUT_SUBMITTING_TEXT } from "../app/(glass)/v2/bank-service.ts";
import { customerSettlementText, sandboxPayoutProgressText } from "../app/(glass)/v2/settlement-text.ts";
import { usdSettlementLabel } from "../app/(glass)/v2/merchant-invoices.ts";

const PAID = { state: "PAID", payment: "FINALIZED", safeToCollectAnother: false, expiresAt: null } as const;
const summary = (status: string, statusText: string, payout: string, collection = "VERIFIED_FINALIZED") =>
  ({ mode: "USD_BANK_SANDBOX", environment: "SANDBOX", simulated: true, status, statusText, payout, collection });

test("accepts the held and submitted PAYOUT_PENDING wordings from the API, and only for that status", () => {
  // Byte-identical to the backend's shared constants (packages/shared/src/v2/settlement.ts in core).
  assert.equal(PAYOUT_HELD_TEXT, "USD payout held — sandbox payout execution is paused. No bank transfer has started.");
  assert.equal(PAYOUT_SUBMITTING_TEXT, "Sandbox USD payout request sent to the provider. Waiting for its answer; no bank transfer is confirmed.");
  for (const text of ["Sandbox USD payout is being created.", PAYOUT_HELD_TEXT, PAYOUT_SUBMITTING_TEXT]) {
    assert.equal(parsePublicSettlementSummary(summary("PAYOUT_PENDING", text, "PAYOUT_PENDING"))?.statusText, text);
  }
  assert.equal(isSettlementStatusText("PAYOUT_ACCEPTED", PAYOUT_HELD_TEXT), false);
  assert.throws(() => parsePublicSettlementSummary(summary("PAYOUT_ACCEPTED", PAYOUT_HELD_TEXT, "PAYOUT_ACCEPTED")), /status text/);
});

test("labels a held payout as held for the merchant, and a sent one as awaiting the provider", () => {
  assert.equal(usdSettlementLabel(PAID, { status: "PAYOUT_PENDING", payout: "PAYOUT_PENDING", collection: "VERIFIED_FINALIZED", statusText: PAYOUT_HELD_TEXT }),
    "USD payout held");
  assert.equal(usdSettlementLabel(PAID, { status: "PAYOUT_PENDING", payout: "SUBMITTED", collection: "VERIFIED_FINALIZED", statusText: PAYOUT_SUBMITTING_TEXT }),
    "USD payout submitted · awaiting sandbox provider");
  // An older API (no held wording) keeps the previous label.
  assert.equal(usdSettlementLabel(PAID, { status: "PAYOUT_PENDING", payout: "PAYOUT_PENDING", collection: "VERIFIED_FINALIZED",
    statusText: "Sandbox USD payout is being created." }), "USD payout pending");
});

test("tells the customer their payment is collected and the merchant's USD is held, never that USD was delivered", () => {
  const held = customerSettlementText(summary("PAYOUT_PENDING", PAYOUT_HELD_TEXT, "PAYOUT_PENDING") as never);
  assert.equal(held, "Collected — USD settlement held for the merchant.");
  for (const payout of ["NOT_CREATED", "PAYOUT_PENDING", "SUBMITTED", "PAYOUT_ACCEPTED", "PAYOUT_FAILED", "RECONCILIATION_REQUIRED"]) {
    const text = customerSettlementText(summary("PAYOUT_PENDING", PAYOUT_HELD_TEXT, payout) as never);
    assert.doesNotMatch(text, /delivered|deposited|credited to|arrived/i, payout);
  }
  assert.match(customerSettlementText(summary("RECONCILIATION_REQUIRED", "This settlement needs review before anything else happens.", "RECONCILIATION_REQUIRED") as never),
    /Do not pay this invoice again/);
  // Before collection finalizes, the customer sees the collection-focused server text.
  assert.equal(customerSettlementText(summary("BLOCKCHAIN_SUBMITTED", "Customer payment sent on Solana devnet. Waiting for verification.", "NOT_CREATED", "SUBMITTED") as never),
    "Customer payment sent on Solana devnet. Waiting for verification.");
});

test("separates a payout being created, one submitted to the provider, and a verified failure", () => {
  assert.match(customerSettlementText(summary("PAYOUT_PENDING", "Sandbox USD payout is being created.", "PAYOUT_PENDING") as never),
    /pending/);
  assert.match(customerSettlementText(summary("PAYOUT_PENDING", PAYOUT_SUBMITTING_TEXT, "PAYOUT_PENDING") as never), /contacted/);
  assert.match(customerSettlementText(summary("PAYOUT_FAILED", "Sandbox USD payout failed. Payblo is reviewing it.", "PAYOUT_FAILED") as never),
    /failed.*Do not pay this invoice again/);
});

test("a pending payout without dispatch evidence stays awaiting dispatch", () => {
  assert.equal(sandboxPayoutProgressText(summary("PAYOUT_PENDING", "Sandbox USD payout is being created.", "PAYOUT_PENDING") as never),
    "Sandbox USD payout is awaiting dispatch.");
  assert.equal(sandboxPayoutProgressText(summary("PAYOUT_PENDING", PAYOUT_HELD_TEXT, "PAYOUT_PENDING") as never), PAYOUT_HELD_TEXT);
  assert.equal(sandboxPayoutProgressText(summary("PAYOUT_PENDING", PAYOUT_SUBMITTING_TEXT, "SUBMITTED") as never), PAYOUT_SUBMITTING_TEXT);
});
