import {
  type JsonObject,
  V2ValidationError,
  parseBooleanValue,
  parseEnumValue,
  parseIsoTimestamp,
  parseText,
  parseUuid,
  readField,
  readNullable,
  readResponseArray,
  readResponseObject,
} from "./codec.ts";

/**
 * Saved bank recipients and beneficiary registration (M6.3, M6.2.2). Response types and validating parsers for
 *   GET  /v2/remittance/delivery-methods
 *   POST /v2/remittance/beneficiary-registrations, GET .../:registrationId, POST .../:registrationId/submit
 *   GET  /v2/remittance/recipients[/:recipientId], POST /v2/remittance/recipients (one step)
 *
 * A registration proves the payout provider accepted the details' format. It never proves the sender or the named
 * holder owns the account: accountOwnershipVerified is always false, and an app must not present it otherwise.
 * No response ever carries a bank account number, routing number, provider reference or provider beneficiary id.
 */

export const REGISTRATION_STATES = ["AWAITING_DETAILS", "SUBMITTING", "REGISTERED", "REJECTED", "OUTCOME_UNKNOWN", "EXPIRED", "MANUAL_REVIEW"] as const;
export type RegistrationState = (typeof REGISTRATION_STATES)[number];
export const RECIPIENT_PROVIDER_STATES = ["IN_SYNC", "PROVIDER_CHANGED", "PROVIDER_MISSING"] as const;
export type RecipientProviderState = (typeof RECIPIENT_PROVIDER_STATES)[number];

/** What a registration establishes. Constant by design. */
export type RegistrationVerification = { method: "PROVIDER_REGISTRATION"; establishes: "PROVIDER_ACCEPTED_FORMAT"; accountOwnershipVerified: false };

export type DeliveryMethodView = {
  method: string; category: string; name: string; payoutCurrencies: string[]; entityTypes: string[]; available: boolean;
  /** Payblo can register and pay this method for this corridor today. */
  supported: boolean;
};
export type DeliveryMethodsView = { corridor: { country: string; currency: string }; methods: DeliveryMethodView[]; supported: boolean };

/** One field to collect. Render `sensitive` fields as secure inputs; never store, log or echo their values. */
export type RegistrationField = { name: string; type: string; required: boolean; pattern: string | null; sensitive: boolean; collected: boolean };

export type RegistrationView = {
  registrationId: string;
  state: RegistrationState;
  corridor: { country: string; currency: string; deliveryMethod: string; entityType: "individual" };
  fields: RegistrationField[];
  provider: { name: "rapyd"; environment: "SANDBOX" };
  verification: RegistrationVerification;
  displayName: string | null;
  accountLast4: string | null;
  recipientId: string | null;
  failureCode: string | null;
  reviewReason: string | null;
  /** OUTCOME_UNKNOWN: resend the same details with the same Idempotency-Key before this time to finish it. */
  replayUntil: string | null;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
};

export type SavedRecipientView = {
  recipientId: string;
  country: string;
  currency: string;
  deliveryMethod: string;
  displayName: string;
  accountLast4: string;
  verification: { state: "VERIFIED" | "REJECTED"; verifiedAt: string | null; method: "PROVIDER_REGISTRATION"; accountOwnershipVerified: false;
    providerState: RecipientProviderState; providerCheckedAt: string | null };
  provider: { name: "rapyd"; environment: "SANDBOX" };
  state: "ACTIVE" | "REVOKED";
  version: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
};

const code = (v: unknown, q: string) => parseText(v, q, 64);
const strings = (o: JsonObject, key: string, path: string) => readField(o, key, path, (v, p) => readResponseArray(v, p, 16, (x, q) => parseText(x, q, 32)));

function onlyFalse(value: unknown, path: string): false {
  if (parseBooleanValue(value, path) !== false) throw new V2ValidationError(path, "must be false: a registration is not ownership verification");
  return false;
}

/**
 * Parses GET /v2/remittance/delivery-methods.
 *
 * Errors: V2ValidationError when malformed.
 */
export function parseDeliveryMethodsView(value: unknown): DeliveryMethodsView {
  const o = readResponseObject(value, "");
  const c = readField(o, "corridor", "", readResponseObject);
  return {
    corridor: { country: readField(c, "country", "corridor", (v, p) => parseText(v, p, 2)), currency: readField(c, "currency", "corridor", (v, p) => parseText(v, p, 3)) },
    methods: readField(o, "methods", "", (v, p) => readResponseArray(v, p, 64, (item, q) => {
      const m = readResponseObject(item, q);
      return { method: readField(m, "method", q, code), category: readField(m, "category", q, (x, r) => parseText(x, r, 32)), name: readField(m, "name", q, (x, r) => parseText(x, r, 80)),
        payoutCurrencies: strings(m, "payoutCurrencies", q), entityTypes: strings(m, "entityTypes", q), available: readField(m, "available", q, parseBooleanValue),
        supported: readField(m, "supported", q, parseBooleanValue) };
    })),
    supported: readField(o, "supported", "", parseBooleanValue),
  };
}

/**
 * Parses a registration view.
 *
 * Errors: V2ValidationError when malformed, or when it claims ownership verification.
 */
export function parseRegistrationView(value: unknown, path = ""): RegistrationView {
  const o = readResponseObject(value, path);
  const corridor = readField(o, "corridor", path, readResponseObject);
  const verification = readField(o, "verification", path, readResponseObject);
  const vPath = `${path}.verification`;
  return {
    registrationId: readField(o, "registrationId", path, parseUuid),
    state: readField(o, "state", path, (v, p) => parseEnumValue(v, p, REGISTRATION_STATES)),
    corridor: { country: readField(corridor, "country", `${path}.corridor`, (v, p) => parseText(v, p, 2)),
      currency: readField(corridor, "currency", `${path}.corridor`, (v, p) => parseText(v, p, 3)),
      deliveryMethod: readField(corridor, "deliveryMethod", `${path}.corridor`, (v, p) => parseText(v, p, 64)),
      entityType: readField(corridor, "entityType", `${path}.corridor`, (v, p) => parseEnumValue(v, p, ["individual"] as const)) },
    fields: readField(o, "fields", path, (v, p) => readResponseArray(v, p, 32, (item, q) => {
      const f = readResponseObject(item, q);
      return { name: readField(f, "name", q, (x, r) => parseText(x, r, 40)), type: readField(f, "type", q, (x, r) => parseText(x, r, 16)),
        required: readField(f, "required", q, parseBooleanValue), pattern: readNullable(f, "pattern", q, (x, r) => parseText(x, r, 200)),
        sensitive: readField(f, "sensitive", q, parseBooleanValue), collected: readField(f, "collected", q, parseBooleanValue) };
    })),
    provider: { name: "rapyd", environment: "SANDBOX" },
    verification: {
      method: readField(verification, "method", vPath, (v, p) => parseEnumValue(v, p, ["PROVIDER_REGISTRATION"] as const)),
      establishes: readField(verification, "establishes", vPath, (v, p) => parseEnumValue(v, p, ["PROVIDER_ACCEPTED_FORMAT"] as const)),
      accountOwnershipVerified: readField(verification, "accountOwnershipVerified", vPath, onlyFalse),
    },
    displayName: readNullable(o, "displayName", path, (v, p) => parseText(v, p, 80)),
    accountLast4: readNullable(o, "accountLast4", path, (v, p) => parseText(v, p, 4)),
    recipientId: readNullable(o, "recipientId", path, parseUuid),
    failureCode: readNullable(o, "failureCode", path, (v, p) => parseText(v, p, 64)),
    reviewReason: readNullable(o, "reviewReason", path, (v, p) => parseText(v, p, 64)),
    replayUntil: readNullable(o, "replayUntil", path, parseIsoTimestamp),
    createdAt: readField(o, "createdAt", path, parseIsoTimestamp),
    expiresAt: readField(o, "expiresAt", path, parseIsoTimestamp),
    updatedAt: readField(o, "updatedAt", path, parseIsoTimestamp),
  };
}

/**
 * Parses a saved recipient view.
 *
 * Errors: V2ValidationError when malformed, or when it claims ownership verification.
 */
export function parseSavedRecipientView(value: unknown, path = ""): SavedRecipientView {
  const o = readResponseObject(value, path);
  const v = readField(o, "verification", path, readResponseObject);
  const vPath = `${path}.verification`;
  return {
    recipientId: readField(o, "recipientId", path, parseUuid),
    country: readField(o, "country", path, (x, p) => parseText(x, p, 2)),
    currency: readField(o, "currency", path, (x, p) => parseText(x, p, 3)),
    deliveryMethod: readField(o, "deliveryMethod", path, (x, p) => parseText(x, p, 64)),
    displayName: readField(o, "displayName", path, (x, p) => parseText(x, p, 80)),
    accountLast4: readField(o, "accountLast4", path, (x, p) => parseText(x, p, 4)),
    verification: {
      state: readField(v, "state", vPath, (x, p) => parseEnumValue(x, p, ["VERIFIED", "REJECTED"] as const)),
      verifiedAt: readNullable(v, "verifiedAt", vPath, parseIsoTimestamp),
      method: readField(v, "method", vPath, (x, p) => parseEnumValue(x, p, ["PROVIDER_REGISTRATION"] as const)),
      accountOwnershipVerified: readField(v, "accountOwnershipVerified", vPath, onlyFalse),
      providerState: readField(v, "providerState", vPath, (x, p) => parseEnumValue(x, p, RECIPIENT_PROVIDER_STATES)),
      providerCheckedAt: readNullable(v, "providerCheckedAt", vPath, parseIsoTimestamp),
    },
    provider: { name: "rapyd", environment: "SANDBOX" },
    state: readField(o, "state", path, (x, p) => parseEnumValue(x, p, ["ACTIVE", "REVOKED"] as const)),
    version: readField(o, "version", path, (x, p) => {
      if (typeof x !== "number" || !Number.isInteger(x) || x < 1) throw new V2ValidationError(p, "must be a positive integer");
      return x;
    }),
    createdAt: readField(o, "createdAt", path, parseIsoTimestamp),
    updatedAt: readField(o, "updatedAt", path, parseIsoTimestamp),
    revokedAt: readNullable(o, "revokedAt", path, parseIsoTimestamp),
  };
}

/**
 * Parses POST .../beneficiary-registrations/:registrationId/submit (201).
 *
 * Errors: V2ValidationError when malformed or inconsistent (REGISTERED without a recipient, or ids that disagree).
 */
export function parseRegistrationResult(value: unknown): { registration: RegistrationView; recipient: SavedRecipientView | null } {
  const o = readResponseObject(value, "");
  const registration = readField(o, "registration", "", (v, p) => parseRegistrationView(v, p));
  const recipient = readNullable(o, "recipient", "", (v, p) => parseSavedRecipientView(v, p));
  if ((registration.state === "REGISTERED") !== (recipient !== null) || (recipient !== null && recipient.recipientId !== registration.recipientId)) {
    throw new V2ValidationError("recipient", "must be present exactly when the registration is REGISTERED, and match it");
  }
  return { registration, recipient };
}
