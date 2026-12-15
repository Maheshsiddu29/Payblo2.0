// M6.7-B: merchant checkout continuity (independent invoices, decline reopening, phases) and the wallet-decline classifier.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseIsoTimestamp } from "@payblo/shared/v2";
import {
  INVOICE_PHASE_TEXT, invoicePhase, isActiveMerchantInvoice, releasedAttemptOutcome, WATCHED_INVOICE_LIMIT, type MerchantInvoice,
} from "../app/(glass)/v2/merchant-invoices.ts";
import { isExplicitWalletDecline } from "../app/(glass)/v2/wallet-decline.ts";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const later = parseIsoTimestamp(new Date(NOW + 300_000).toISOString(), "expiresAt");
const earlier = parseIsoTimestamp(new Date(NOW - 1_000).toISOString(), "expiresAt");

/** Inputs: overrides - Request fields. Returns: A direct invoice with only the fields the phase reads. Errors: None. */
function direct(overrides: Record<string, unknown>): MerchantInvoice {
  return { mode: "USDC", request: { state: "OPEN", payment: "NONE", safeToCollectAnother: true, expiresAt: later, ...overrides } } as unknown as MerchantInvoice;
}

test("every Core payment status maps to exactly one merchant phase, uncertain ones to CHECKING", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{}, "AWAITING"],
    [{ payment: "RESERVED", safeToCollectAnother: false }, "AUTHORIZING"],
    [{ payment: "PROCESSING", safeToCollectAnother: false }, "CHECKING"],
    [{ payment: "VERIFICATION_PENDING", safeToCollectAnother: false }, "CHECKING"],
    [{ payment: "CONFIRMED", safeToCollectAnother: false }, "CONFIRMED"],
    [{ state: "PAID", payment: "FINALIZED", safeToCollectAnother: false }, "PAID"],
    [{ payment: "AMOUNT_MISMATCH", safeToCollectAnother: false }, "REVIEW"],
    [{ state: "CANCELLED" }, "CANCELLED"],
    [{ state: "EXPIRED", expiresAt: earlier }, "EXPIRED"],
    [{ expiresAt: earlier }, "EXPIRED"],
    // Past expiry but Core says collecting again is not safe: an attempt may still land, so it is not "expired".
    [{ expiresAt: earlier, safeToCollectAnother: false }, "CHECKING"],
    [{ payment: "FAILED", safeToCollectAnother: true }, "FAILED"],
    // Open, no payment, but Core says not safe (e.g. an unresolved external transfer): never shown as awaiting payment.
    [{ safeToCollectAnother: false }, "CHECKING"],
  ];
  for (const [fields, phase] of cases) assert.equal(invoicePhase(direct(fields), NOW), phase, JSON.stringify(fields));
  for (const text of Object.values(INVOICE_PHASE_TEXT)) assert.ok(text.label.length > 0);
});

test("a reserved, processing or unresolved invoice stays active (listed and watched); terminal ones do not", () => {
  for (const payment of ["RESERVED", "PROCESSING", "VERIFICATION_PENDING", "CONFIRMED"] as const) {
    assert.equal(isActiveMerchantInvoice({ state: "OPEN", payment, safeToCollectAnother: false, expiresAt: earlier }, undefined, NOW), true, payment);
  }
  assert.equal(isActiveMerchantInvoice({ state: "CANCELLED", payment: "NONE", safeToCollectAnother: true, expiresAt: later }, undefined, NOW), false);
  assert.equal(WATCHED_INVOICE_LIMIT, 10);
});

const attempt = (overrides: Record<string, unknown>) => ({
  intentState: "CANCELLED", attemptState: "ABANDONED", signature: null, createdAt: new Date(NOW).toISOString(),
  reservation: { state: "RELEASED", releaseReason: "NOT_AUTHORISED" }, ...overrides,
});

test("an invoice reopened by the customer's cancel reads as declined; any other release as not completed", () => {
  assert.equal(releasedAttemptOutcome([]), null);
  assert.equal(releasedAttemptOutcome([attempt({})]), "DECLINED");
  // Unsigned past its block height: released, but the customer did not cancel.
  assert.equal(releasedAttemptOutcome([attempt({ intentState: "READY" })]), "NOT_COMPLETED");
  // Signed and proven not landed.
  assert.equal(releasedAttemptOutcome([attempt({ intentState: "FAILED", attemptState: "DROPPED", signature: "5".repeat(88),
    reservation: { state: "RELEASED", releaseReason: "PROVEN_NOT_LANDED" } })]), "NOT_COMPLETED");
  // The newest attempt decides; an older declined attempt does not label a newer live one.
  assert.equal(releasedAttemptOutcome([attempt({ createdAt: new Date(NOW - 60_000).toISOString() }),
    attempt({ intentState: "PROCESSING", attemptState: "SUBMITTED", reservation: { state: "ACTIVE", releaseReason: null } })]), null);
});

test("explicit wallet declines are recognised; other wallet failures are not", () => {
  for (const cause of [{ code: 4001, message: "User rejected the request." }, { code: "4001" }, { code: "ACTION_REJECTED" },
    new Error("User rejected the request."), Object.assign(new Error("Transaction declined by user"), { name: "WalletSignTransactionError" }),
    { name: "WalletSignTransactionError", message: "User denied transaction signature" }]) {
    assert.equal(isExplicitWalletDecline(cause), true, JSON.stringify(cause));
  }
  for (const cause of [null, undefined, "4001", { code: -32603, message: "Internal error" }, new Error("Timed out"),
    { code: 4100, message: "Unauthorized" }, new Error("The wallet could not create the signature.")]) {
    assert.equal(isExplicitWalletDecline(cause), false, String(cause));
  }
});

test("source: an open invoice never blocks a new payment, and the customer decline path only asks Core to cancel", async () => {
  const merchant = await readFile(new URL("../app/(glass)/v2/merchant-checkout.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(merchant, /RECOVER_EXISTING_PAYMENT/, "no client-side one-active-invoice rule");
  assert.doesNotMatch(merchant, /active\[0\]\?\.request\.requestId/, "no automatic jump to an older open invoice");
  assert.match(merchant, /const switchBlocked = busy \|\| pending;/, "only an interrupted creation blocks switching type");
  const checkout = await readFile(new URL("../app/(glass)/v2/checkout.tsx", import.meta.url), "utf8");
  assert.match(checkout, /api\(`\$\{path\}\/\$\{id\}\/cancel`, readBoundIntent, \{ method: "POST", key: crypto\.randomUUID\(\) \}\)/);
  // The only reservation-affecting call is Core's cancel; no local state is treated as proof that nothing can land.
  assert.doesNotMatch(checkout, /payment-requests\/[^`]*\/cancel/, "the customer never cancels the merchant's invoice");
  const release = checkout.slice(checkout.indexOf("async function releaseAfterDecline"), checkout.indexOf("async function authorize("));
  assert.match(release, /cancelled\.state === "CANCELLED"/, "starts over only after Core reports the intent cancelled");
  assert.match(release, /OUTCOME_PENDING/);
});
