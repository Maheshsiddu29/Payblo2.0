import { recipientCorridorOf, RECIPIENT_CORRIDORS } from "./recipient-corridors.ts";
import { parseEnumValue, parseIsoTimestamp, parseText, parseUuid, readNullable, readResponseArray, readResponseObject } from "@payblo/shared/v2";

/** Inputs: value - Masked Core recipient record. Returns: Fields visible to the signed-in owner. Errors: Invalid mask or corridor. */
export function readBankRecipient(value: unknown) {
  const data = readResponseObject(value, "recipient");
  const verification = readResponseObject(data.verification, "verification");
  const provider = readResponseObject(data.provider, "provider");
  const accountLast4 = parseText(data.accountLast4, "accountLast4", 4);
  const state = parseEnumValue(data.state, "state", ["ACTIVE", "REVOKED"] as const);
  const corridor = recipientCorridorOf(data.country, data.currency, data.deliveryMethod);
  if (corridor === null ||
      provider.name !== "rapyd" || provider.environment !== "SANDBOX" ||
      !/^[0-9]{4}$/u.test(accountLast4) && !(state === "REVOKED" && accountLast4 === "----")) {
    throw new Error("Invalid sandbox recipient response.");
  }
  const providerState = verification.providerState == null ? null : parseEnumValue(verification.providerState,
    "providerState", ["IN_SYNC", "PROVIDER_CHANGED", "PROVIDER_MISSING"] as const);
  if (verification.accountOwnershipVerified === true || providerState !== null && (verification.method !== "PROVIDER_REGISTRATION" ||
      verification.accountOwnershipVerified !== false)) throw new Error("Invalid recipient verification evidence.");
  return {
    recipientId: parseUuid(data.recipientId, "recipientId"), displayName: parseText(data.displayName, "displayName", 80),
    country: RECIPIENT_CORRIDORS[corridor!].country, currency: RECIPIENT_CORRIDORS[corridor!].currency,
    deliveryMethod: RECIPIENT_CORRIDORS[corridor!].deliveryMethod, corridor: corridor!, accountLast4, state,
    provider: { name: "rapyd", environment: "SANDBOX" }, verification: {
      state: parseEnumValue(verification.state, "verification.state", ["VERIFIED", "REJECTED"] as const),
      providerState,
      ...(providerState ? { method: "PROVIDER_REGISTRATION", accountOwnershipVerified: false } : {}),
      verifiedAt: readNullable(verification, "verifiedAt", "verification", parseIsoTimestamp),
    },
  };
}

/** Inputs: value - Core's owner-scoped recipient list. Returns: Masked recipient records. Errors: Malformed list. */
export function readBankRecipients(value: unknown) {
  return { items: readResponseArray(readResponseObject(value, "").items, "items", 100, readBankRecipient) };
}

/** Inputs: value - Core delivery-eligibility response. Returns: Bound sandbox eligibility and its blocked reasons. Errors: Unexpected corridor or unsupported eligibility. */
export function readBankEligibility(value: unknown) {
  const data = readResponseObject(value, "eligibility");
  const corridor = readResponseObject(data.corridor, "corridor");
  const key = recipientCorridorOf(corridor.country, corridor.currency, corridor.deliveryMethod);
  if (key === null ||
      data.environment !== "SANDBOX" || data.liveExecutable !== false || typeof data.eligible !== "boolean") {
    throw new Error("Invalid sandbox eligibility.");
  }
  const blockedReasons = readResponseArray(data.blockedReasons, "blockedReasons", 16, (v, p) => parseText(v, p, 160));
  if (data.eligible !== (blockedReasons.length === 0)) throw new Error("Conflicting recipient eligibility.");
  return { recipientId: parseUuid(data.recipientId, "recipientId"),
    corridor: { country: RECIPIENT_CORRIDORS[key!].country, currency: RECIPIENT_CORRIDORS[key!].currency, deliveryMethod: RECIPIENT_CORRIDORS[key!].deliveryMethod },
    environment: "SANDBOX", liveExecutable: false, eligible: data.eligible, blockedReasons,
    notices: data.notices === undefined ? [] : readResponseArray(data.notices, "notices", 16, (v, p) => parseText(v, p, 160)) };
}
