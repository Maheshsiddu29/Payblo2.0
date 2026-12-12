import { decodeEventLog, toEventSelector } from "viem";
import type { Log } from "viem";
import {
  type Address,
  type Bytes32,
  type OrderState,
  ProtocolCode,
  ProtocolError,
  type ProviderStatus,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";

/**
 * The vault events that move an order, and nothing else.
 *
 * Deposited and Withdrawn are deliberately absent: they move a customer's
 * balance, not an order, and decoding them here would invite writing an order
 * row for a log that names no order. CoordinatorUpdated and AttestorUpdated are
 * absent for the same reason.
 */
export const VAULT_EVENTS_ABI = [
  {
    type: "event",
    name: "OrderCreated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "maxDebitUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "QuoteAssigned",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "settler", type: "address", indexed: true },
      { name: "principalUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "AssignmentInvalidated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PaymentInitiated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "providerRefHash", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "ReconciliationStarted",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Settled",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "principalUsdc", type: "uint256", indexed: false },
      { name: "feeUsdc", type: "uint256", indexed: false },
      { name: "unusedUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "FinalFailureRecorded",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "OrderReopened",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "OrderCancelled",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "amountUsdc", type: "uint256", indexed: false },
    ],
  },
] as const;

/**
 * The exact, non-heuristic link between an intent and the order it created.
 *
 * Decoded separately from VAULT_EVENTS_ABI: it names no order state, so it is
 * never passed to decodeVaultLog. The observer reads it to learn an
 * OrderCreated log's intent id directly from the chain instead of guessing
 * it from the owner and the debit ceiling.
 */
export const INTENT_EVENTS_ABI = [
  {
    type: "event",
    name: "IntentConsumed",
    inputs: [
      { name: "intentId", type: "bytes32", indexed: true },
      { name: "orderId", type: "bytes32", indexed: true },
    ],
  },
] as const;

/** One decoded IntentConsumed log. */
export type DecodedIntentConsumed = {
  intentId: Bytes32;
  orderId: Bytes32;
};

/**
 * Decodes one IntentConsumed log.
 *
 * Inputs:
 *   log - One log, as the chain returned it.
 *
 * Returns:
 *   The decoded event, or null when the log is not IntentConsumed.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the log matches IntentConsumed's
 *   signature but its fields do not decode to the expected types.
 */
export function decodeIntentConsumedLog(log: Log): DecodedIntentConsumed | null {
  if (log.topics[0]?.toLowerCase() !== toEventSelector(INTENT_EVENTS_ABI[0]).toLowerCase()) {
    return null;
  }
  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({
      abi: INTENT_EVENTS_ABI,
      data: log.data,
      topics: log.topics,
    }) as { eventName: string; args: Record<string, unknown> };
  } catch {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Malformed IntentConsumed event");
  }
  return {
    intentId: parseBytes32(expectString(decoded.args.intentId, "IntentConsumed", "intentId")),
    orderId: parseBytes32(expectString(decoded.args.orderId, "IntentConsumed", "orderId")),
  };
}

/** One vault log, decoded, before its intent is known. */
export type DecodedVaultEvent = {
  name: string;
  orderId: Bytes32;
  /** Order state this event puts the order in, matching the vault's enum. */
  state: OrderState;
  /** Attempt the event names. Zero for events that name no attempt. */
  attempt: bigint;
  /** Settler the event names, or null when it names none. */
  settlerAddress: Address | null;
  /** Provider reference hash the event names, or null. */
  providerRefHash: Bytes32 | null;
  /** What the event implies about the provider, never a guess beyond it. */
  providerStatus: ProviderStatus;
  /** True only when the chain recorded a verified terminal failure. */
  terminalFailureVerified: boolean;
  /** Owner, present only on OrderCreated, which is the only event naming one. */
  ownerAddress: Address | null;
  /** Debit ceiling, present only on OrderCreated. Carried for the authorization check. */
  maxDebitUsdc: bigint | null;
  /** Actual debit emitted by Settled, not the authorization ceiling. */
  settledDebitUsdc?: bigint;
  /** False when this event's own args do not name an attempt, so the stored value must stay. */
  setsAttempt: boolean;
  /** False when this event's own args do not name a settler, so the stored value must stay. */
  setsSettler: boolean;
  /** False when this event's own args do not name a provider ref, so the stored value must stay. */
  setsProviderRefHash: boolean;
  /** True for the events that mark progress on a specific attempt, worth its own history row. */
  recordsAttempt: boolean;
};

/**
 * What each event means for the order row.
 *
 * Taken from where the vault assigns order fields, not inferred from the event
 * name: AssignmentInvalidated and OrderReopened both return an order to LOCKED,
 * which a name-based reading would miss. setsAttempt, setsSettler and
 * setsProviderRefHash mirror exactly what the vault's own function body does to
 * that field; where the vault leaves a field untouched, the projection must
 * also leave it untouched. Replacing a field whenever an event is silent
 * about it would otherwise erase, for example, the settler a PaymentInitiated
 * log never repeats.
 */
const EVENT_EFFECTS: Readonly<
  Record<
    string,
    {
      state: OrderState;
      providerStatus: ProviderStatus;
      terminalFailureVerified: boolean;
      setsAttempt: boolean;
      setsSettler: boolean;
      setsProviderRefHash: boolean;
      recordsAttempt: boolean;
    }
  >
> = {
  OrderCreated: {
    state: "LOCKED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
    setsAttempt: true,
    setsSettler: true,
    setsProviderRefHash: true,
    recordsAttempt: false,
  },
  QuoteAssigned: {
    state: "ASSIGNED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
    // assignQuote sets order.attempt, order.settler and resets providerRefHash to zero.
    setsAttempt: true,
    setsSettler: true,
    setsProviderRefHash: true,
    recordsAttempt: true,
  },
  AssignmentInvalidated: {
    state: "LOCKED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
    // invalidateAssignment does not touch order.attempt; it clears order.settler.
    setsAttempt: false,
    setsSettler: true,
    setsProviderRefHash: false,
    recordsAttempt: false,
  },
  PaymentInitiated: {
    state: "PAYING",
    providerStatus: "INITIATED",
    terminalFailureVerified: false,
    // markPaymentInitiated binds providerRefHash but never touches order.settler.
    setsAttempt: true,
    setsSettler: false,
    setsProviderRefHash: true,
    recordsAttempt: true,
  },
  ReconciliationStarted: {
    state: "RECONCILING",
    // The provider's outcome is genuinely unknown at this point. Recording
    // anything else would be a guess about money that has left.
    providerStatus: "UNKNOWN",
    terminalFailureVerified: false,
    // markReconciling touches only order.state.
    setsAttempt: true,
    setsSettler: false,
    setsProviderRefHash: false,
    recordsAttempt: true,
  },
  Settled: {
    state: "SETTLED",
    providerStatus: "SUCCESS",
    terminalFailureVerified: false,
    // releaseAfterSuccess never clears order.settler or order.providerRefHash.
    setsAttempt: true,
    setsSettler: false,
    setsProviderRefHash: false,
    recordsAttempt: true,
  },
  FinalFailureRecorded: {
    state: "FINAL_FAILED",
    providerStatus: "FINAL_FAILURE",
    // The vault only records this against a signed terminal attestation, so
    // the failure is verified rather than assumed.
    terminalFailureVerified: true,
    // recordTerminalFailure never clears order.settler or order.providerRefHash.
    setsAttempt: true,
    setsSettler: false,
    setsProviderRefHash: false,
    recordsAttempt: true,
  },
  OrderReopened: {
    state: "LOCKED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
    // reopenOrder clears order.settler and order.providerRefHash.
    setsAttempt: true,
    setsSettler: true,
    setsProviderRefHash: true,
    recordsAttempt: false,
  },
  OrderCancelled: {
    state: "CANCELLED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
    // cancelOrder does not touch order.attempt, order.settler or
    // order.providerRefHash; the event does not even name an attempt.
    setsAttempt: false,
    setsSettler: false,
    setsProviderRefHash: false,
    recordsAttempt: false,
  },
};

/**
 * Decodes one vault log into the fields an observation needs.
 *
 * Returns null for a log this adapter does not handle, so an unknown or newly
 * added event is ignored rather than mapped to a wrong state. A log that
 * matches a known event but cannot be decoded is an error, not a skip: that
 * means the ABI and the chain disagree.
 *
 * Inputs:
 *   log - One log, as the chain returned it.
 *
 * Returns:
 *   The decoded event, or null when the log is not an order event.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If a known event's data does not decode, or
 *   it decodes to fields that are not the expected types.
 */
export function decodeVaultLog(log: Log): DecodedVaultEvent | null {
  const selector = log.topics[0]?.toLowerCase();
  if (!VAULT_EVENTS_ABI.some((event) => toEventSelector(event).toLowerCase() === selector)) {
    return null;
  }
  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({
      abi: VAULT_EVENTS_ABI,
      data: log.data,
      topics: log.topics,
    }) as { eventName: string; args: Record<string, unknown> };
  } catch {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Malformed known vault event");
  }

  const effect = EVENT_EFFECTS[decoded.eventName];
  if (effect === undefined) return null;

  const args = decoded.args;
  const orderId = parseBytes32(expectString(args.orderId, decoded.eventName, "orderId"));

  const attempt = args.attempt === undefined ? 0n : expectBigint(args.attempt, decoded.eventName, "attempt");
  const settlerAddress =
    args.settler === undefined
      ? null
      : parseAddress(expectString(args.settler, decoded.eventName, "settler"));
  const providerRefHash =
    args.providerRefHash === undefined
      ? null
      : parseBytes32(expectString(args.providerRefHash, decoded.eventName, "providerRefHash"));
  const ownerAddress =
    args.owner === undefined
      ? null
      : parseAddress(expectString(args.owner, decoded.eventName, "owner"));
  const maxDebitUsdc =
    args.maxDebitUsdc === undefined
      ? null
      : expectBigint(args.maxDebitUsdc, decoded.eventName, "maxDebitUsdc");

  return {
    name: decoded.eventName,
    orderId,
    state: effect.state,
    attempt,
    settlerAddress,
    providerRefHash,
    providerStatus: effect.providerStatus,
    terminalFailureVerified: effect.terminalFailureVerified,
    ownerAddress,
    maxDebitUsdc,
    ...(decoded.eventName === "Settled" ? {
      settledDebitUsdc: expectBigint(args.principalUsdc, decoded.eventName, "principalUsdc")
        + expectBigint(args.feeUsdc, decoded.eventName, "feeUsdc"),
    } : {}),
    setsAttempt: effect.setsAttempt,
    setsSettler: effect.setsSettler,
    setsProviderRefHash: effect.setsProviderRefHash,
    recordsAttempt: effect.recordsAttempt,
  };
}

/**
 * Reads a decoded argument that must be a string.
 *
 * Inputs:
 *   value - Decoded argument.
 *   event - Event name, for the error message.
 *   field - Field name, for the error message.
 *
 * Returns:
 *   The value as a string.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the value is not a string.
 */
function expectString(value: unknown, event: string, field: string): string {
  if (typeof value !== "string") {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${event}.${field} did not decode to a string`,
    );
  }
  return value;
}

/**
 * Reads a decoded argument that must be an unsigned integer.
 *
 * Inputs:
 *   value - Decoded argument.
 *   event - Event name, for the error message.
 *   field - Field name, for the error message.
 *
 * Returns:
 *   The value as a bigint.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the value is not a bigint.
 */
function expectBigint(value: unknown, event: string, field: string): bigint {
  if (typeof value !== "bigint") {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${event}.${field} did not decode to an integer`,
    );
  }
  return value;
}
