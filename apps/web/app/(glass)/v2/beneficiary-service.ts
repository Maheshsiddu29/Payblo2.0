import {
  parseBooleanValue, parseEnumValue, parseIsoTimestamp, parseText, parseUuid, readNullable,
  readResponseArray, readResponseObject,
} from "@payblo/shared/v2";
import { readBankRecipient } from "./recipient-service.ts";

export const REGISTRATION_PATH = "remittance/beneficiary-registrations";
export { ACH, ACH_FIELDS, INR_BANK, INR_FIELDS, RECIPIENT_CORRIDORS, recipientCorridorOf, type RecipientCorridor } from "./recipient-corridors.ts";
import { RECIPIENT_CORRIDORS, recipientCorridorOf, type RecipientCorridor } from "./recipient-corridors.ts";

const REGISTRATION_STATES = ["AWAITING_DETAILS", "SUBMITTING", "REGISTERED", "REJECTED", "OUTCOME_UNKNOWN", "EXPIRED", "MANUAL_REVIEW"] as const;

/** Inputs: value - Core's delivery methods. expected - Corridor asked for. Returns: Provider methods with supported options. Errors: Unsupported destination or malformed response. */
export function readDeliveryMethods(value: unknown, expected: RecipientCorridor = "US-USD") {
  const data = readResponseObject(value, "deliveryMethods");
  const corridor = readResponseObject(data.corridor, "corridor");
  const spec = RECIPIENT_CORRIDORS[expected];
  if (corridor.country !== spec.country || corridor.currency !== spec.currency) throw new Error("Delivery corridor mismatch.");
  const methods = readResponseArray(data.methods, "methods", 64, (value, path) => {
    const method = readResponseObject(value, path);
    const id = parseText(method.method, "method", 64);
    const supported = parseBooleanValue(method.supported, "supported");
    if (supported && (id !== spec.deliveryMethod || method.category !== "bank" || method.available !== true)) throw new Error("Unsupported delivery method.");
    return { method: id, category: parseText(method.category, "category", 32), name: parseText(method.name, "name", 80),
      available: parseBooleanValue(method.available, "available"), supported };
  });
  if (data.supported !== methods.some((method) => method.supported)) throw new Error("Conflicting delivery methods.");
  return { corridor: { country: spec.country, currency: spec.currency }, supported: data.supported, methods };
}

/** Inputs: value - Core's registration view. Returns: Validated status and field requirements, without provider identifiers. Errors: Unexpected claims or required fields. */
export function readBeneficiaryRegistration(value: unknown) {
  const data = readResponseObject(value, "registration");
  const corridor = readResponseObject(data.corridor, "corridor");
  const provider = readResponseObject(data.provider, "provider");
  const verification = readResponseObject(data.verification, "verification");
  const key = recipientCorridorOf(corridor.country, corridor.currency, corridor.deliveryMethod);
  if (key === null || corridor.entityType !== "individual" || provider.name !== "rapyd" || provider.environment !== "SANDBOX" ||
      verification.method !== "PROVIDER_REGISTRATION" || verification.establishes !== "PROVIDER_ACCEPTED_FORMAT" ||
      verification.accountOwnershipVerified !== false) throw new Error("Invalid beneficiary evidence.");
  const fields = readResponseArray(data.fields, "fields", 32, (value, path) => {
    const field = readResponseObject(value, path);
    return { name: parseText(field.name, "name", 40), required: parseBooleanValue(field.required, "required"),
      collected: parseBooleanValue(field.collected, "collected"), sensitive: parseBooleanValue(field.sensitive, "sensitive") };
  });
  const spec = RECIPIENT_CORRIDORS[key];
  const names = new Set<string>(spec.fields);
  if (fields.some((field) => (field.required || field.collected) && (!field.collected || !names.has(field.name))) ||
      new Set(fields.map((field) => field.name)).size !== fields.length) throw new Error("Unsupported recipient requirements.");
  const state = parseEnumValue(data.state, "state", REGISTRATION_STATES);
  const recipientId = readNullable(data, "recipientId", "registration", parseUuid);
  if ((state === "REGISTERED") !== (recipientId !== null)) throw new Error("Conflicting registration state.");
  return { registrationId: parseUuid(data.registrationId, "registrationId"), state, recipientId, fields,
    corridor: { country: spec.country, currency: spec.currency, deliveryMethod: spec.deliveryMethod, entityType: "individual" }, corridorKey: key,
    provider: { name: "rapyd", environment: "SANDBOX" },
    verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false },
    replayUntil: readNullable(data, "replayUntil", "registration", parseIsoTimestamp),
    expiresAt: parseIsoTimestamp(data.expiresAt, "expiresAt") };
}

/** Inputs: value - Core's submission result. Returns: The registration and matching masked recipient when registered. Errors: Unbound recipient. */
export function readBeneficiaryResult(value: unknown) {
  const data = readResponseObject(value, "result");
  const registration = readBeneficiaryRegistration(data.registration);
  const recipient = readNullable(data, "recipient", "result", readBankRecipient);
  if ((registration.state === "REGISTERED") !== (recipient !== null) ||
      recipient && registration.recipientId !== recipient.recipientId) throw new Error("Conflicting registration result.");
  return { registration, recipient };
}
