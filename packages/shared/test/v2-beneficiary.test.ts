import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { V2ValidationError, parseRegistrationResult, parseRegistrationView, parseSavedRecipientView } from "../src/v2/index.ts";

/** M6.2.2 shared contract: registration and saved-recipient views. */
const NOW = "2026-12-14T12:00:00.000Z";
const registration = (overrides: Record<string, unknown> = {}) => ({
  registrationId: "6f0c3c5e-1d2b-4c1f-9a0e-1f2e3d4c5b6a", state: "REGISTERED",
  corridor: { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", entityType: "individual" },
  fields: [{ name: "account_number", type: "number", required: true, pattern: "^([0-9.]){3,20}$", sensitive: true, collected: true }],
  provider: { name: "rapyd", environment: "SANDBOX" },
  verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false },
  displayName: "Mum", accountLast4: "4321", recipientId: "0b7e2a51-3c4d-4e5f-8a9b-0c1d2e3f4a5b", failureCode: null, reviewReason: null, replayUntil: null,
  createdAt: NOW, expiresAt: NOW, updatedAt: NOW, ...overrides,
});
const recipient = (overrides: Record<string, unknown> = {}) => ({
  recipientId: "0b7e2a51-3c4d-4e5f-8a9b-0c1d2e3f4a5b", country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", displayName: "Mum", accountLast4: "4321",
  verification: { state: "VERIFIED", verifiedAt: NOW, method: "PROVIDER_REGISTRATION", accountOwnershipVerified: false, providerState: "IN_SYNC", providerCheckedAt: NOW },
  provider: { name: "rapyd", environment: "SANDBOX" }, state: "ACTIVE", version: 1, createdAt: NOW, updatedAt: NOW, revokedAt: null, ...overrides,
});

describe("v2 beneficiary registration contract (M6.2.2)", () => {
  it("parses a registered result with its recipient", () => {
    const parsed = parseRegistrationResult({ registration: registration(), recipient: recipient() });
    assert.equal(parsed.registration.state, "REGISTERED");
    assert.equal(parsed.recipient?.verification.providerState, "IN_SYNC");
  });

  it("refuses any claim of bank-account ownership verification", () => {
    assert.throws(() => parseRegistrationView(registration({ verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: true } })),
      V2ValidationError);
    assert.throws(() => parseSavedRecipientView(recipient({ verification: { ...recipient().verification, accountOwnershipVerified: true } })), V2ValidationError);
  });

  it("refuses a result whose recipient does not match the registration state", () => {
    assert.throws(() => parseRegistrationResult({ registration: registration(), recipient: null }), V2ValidationError);
    assert.throws(() => parseRegistrationResult({ registration: registration({ state: "OUTCOME_UNKNOWN", recipientId: null }), recipient: recipient() }), V2ValidationError);
    assert.throws(() => parseRegistrationResult({ registration: registration(), recipient: recipient({ recipientId: "1b7e2a51-3c4d-4e5f-8a9b-0c1d2e3f4a5b" }) }), V2ValidationError);
  });

  it("refuses unknown states", () => {
    assert.throws(() => parseRegistrationView(registration({ state: "VERIFIED_OWNER" })), V2ValidationError);
    assert.throws(() => parseSavedRecipientView(recipient({ verification: { ...recipient().verification, providerState: "RESTORED" } })), V2ValidationError);
  });
});
