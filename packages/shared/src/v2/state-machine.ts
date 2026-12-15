import type { NextAction } from "./payment-intent.ts";
import type { PaymentRequestState, ReservationState } from "./payment-request.ts";

/**
 * Allowed state transitions for every v2 record with a lifecycle. The API
 * applies a transition with a row-locked `UPDATE ... WHERE state = <from>`
 * and calls assertTransition first, so a transition that is not listed here
 * cannot be written. docs/v2/STATE_MACHINE.md explains each edge.
 */

/** Payment intent: what the user asked to pay, across all attempts. */
export const IntentState = {
  CREATED: "CREATED",
  QUOTED: "QUOTED",
  READY: "READY",
  PROCESSING: "PROCESSING",
  CONFIRMED: "CONFIRMED",
  FINALIZED: "FINALIZED",
  FAILED: "FAILED",
  EXPIRED: "EXPIRED",
  CANCELLED: "CANCELLED",
  REQUIRES_REVIEW: "REQUIRES_REVIEW",
} as const;
export type IntentState = (typeof IntentState)[keyof typeof IntentState];

/** One prepared transaction for an intent, from build to chain outcome. */
export const TransactionState = {
  /** Built, simulated and stored; waiting for the user's signature. */
  PREPARED: "PREPARED",
  /** Signed bytes verified and stored durably; not yet accepted by RPC. */
  SIGNED: "SIGNED",
  /** An RPC node accepted the bytes. Not a settlement. */
  SUBMITTED: "SUBMITTED",
  /** Landed and verified at confirmed commitment. Shown as "Payment confirmed". Not yet complete. */
  CONFIRMED: "CONFIRMED",
  /** Landed and verified at finalized commitment. The payment is complete. */
  FINALIZED: "FINALIZED",
  /** Landed with an execution error. No transfer happened; the fee was paid. */
  FAILED: "FAILED",
  /**
   * Proven unable ever to land without having been signed by Payblo:
   * a Payblo-paid attempt Payblo never co-signed, or a customer-paid attempt
   * whose blockhash expired with no landing found (see STATE_MACHINE.md).
   */
  ABANDONED: "ABANDONED",
  /** Signed, but proven never to land: block height passed lastValidBlockHeight with no status. */
  DROPPED: "DROPPED",
  /** Outcome not yet determinable; reconciliation is running. */
  UNKNOWN: "UNKNOWN",
  /** Contradictory chain evidence. Needs an operator. */
  REQUIRES_REVIEW: "REQUIRES_REVIEW",
} as const;
export type TransactionState = (typeof TransactionState)[keyof typeof TransactionState];

/** Fiat payout, tracked separately from the on-chain payment. */
export const PayoutState = {
  NOT_REQUIRED: "NOT_REQUIRED",
  PAYOUT_PENDING: "PAYOUT_PENDING",
  PROVIDER_SUBMITTED: "PROVIDER_SUBMITTED",
  PROVIDER_ACCEPTED: "PROVIDER_ACCEPTED",
  PAYOUT_CONFIRMED: "PAYOUT_CONFIRMED",
  PAYOUT_FAILED: "PAYOUT_FAILED",
  PROVIDER_UNKNOWN: "PROVIDER_UNKNOWN",
  REQUIRES_REVIEW: "REQUIRES_REVIEW",
} as const;
export type PayoutState = (typeof PayoutState)[keyof typeof PayoutState];

/** Sponsor fee reservation for one signed transaction. */
export const SponsorUsageState = {
  RESERVED: "RESERVED",
  CHARGED: "CHARGED",
  RELEASED: "RELEASED",
} as const;
export type SponsorUsageState = (typeof SponsorUsageState)[keyof typeof SponsorUsageState];

type Transitions<S extends string> = Readonly<Record<S, readonly S[]>>;

export const INTENT_TRANSITIONS: Transitions<IntentState> = {
  CREATED: ["QUOTED", "CANCELLED", "EXPIRED"],
  QUOTED: ["QUOTED", "READY", "CANCELLED", "EXPIRED"],
  // READY -> QUOTED, READY, CANCELLED or EXPIRED only once the current attempt cannot land
  // (attemptCanStillLand is false). READY -> CONFIRMED, FINALIZED, FAILED or REQUIRES_REVIEW
  // when a customer-paid attempt is found on chain without having been submitted through Payblo.
  READY: ["READY", "QUOTED", "PROCESSING", "CANCELLED", "EXPIRED", "CONFIRMED", "FINALIZED", "FAILED", "REQUIRES_REVIEW"],
  // PROCESSING -> QUOTED only after the signed transaction is proven DROPPED.
  PROCESSING: ["CONFIRMED", "FINALIZED", "FAILED", "QUOTED", "EXPIRED", "REQUIRES_REVIEW"],
  CONFIRMED: ["FINALIZED", "REQUIRES_REVIEW"],
  FINALIZED: [],
  FAILED: [],
  EXPIRED: [],
  CANCELLED: [],
  // REQUIRES_REVIEW -> QUOTED or EXPIRED only after the transaction is proven DROPPED.
  REQUIRES_REVIEW: ["CONFIRMED", "FINALIZED", "FAILED", "EXPIRED", "QUOTED"],
};

export const TRANSACTION_TRANSITIONS: Transitions<TransactionState> = {
  // PREPARED -> CONFIRMED, FINALIZED, FAILED or REQUIRES_REVIEW only for a customer-paid attempt
  // seen on chain without submission (assertAttemptTransition enforces this).
  PREPARED: ["SIGNED", "ABANDONED", "CONFIRMED", "FINALIZED", "FAILED", "REQUIRES_REVIEW"],
  SIGNED: ["SUBMITTED", "CONFIRMED", "FINALIZED", "FAILED", "UNKNOWN", "DROPPED"],
  SUBMITTED: ["CONFIRMED", "FINALIZED", "FAILED", "UNKNOWN", "DROPPED"],
  UNKNOWN: ["CONFIRMED", "FINALIZED", "FAILED", "DROPPED", "REQUIRES_REVIEW"],
  CONFIRMED: ["FINALIZED", "REQUIRES_REVIEW"],
  FINALIZED: [],
  FAILED: [],
  ABANDONED: [],
  DROPPED: [],
  REQUIRES_REVIEW: ["CONFIRMED", "FINALIZED", "FAILED", "DROPPED"],
};

export const PAYOUT_TRANSITIONS: Transitions<PayoutState> = {
  NOT_REQUIRED: [],
  // PAYOUT_PENDING waits for a finalized on-chain receipt before any provider call.
  PAYOUT_PENDING: ["PROVIDER_SUBMITTED", "PROVIDER_UNKNOWN", "PAYOUT_FAILED"],
  PROVIDER_SUBMITTED: ["PROVIDER_ACCEPTED", "PAYOUT_CONFIRMED", "PAYOUT_FAILED", "PROVIDER_UNKNOWN"],
  PROVIDER_ACCEPTED: ["PAYOUT_CONFIRMED", "PAYOUT_FAILED", "PROVIDER_UNKNOWN"],
  PROVIDER_UNKNOWN: ["PROVIDER_ACCEPTED", "PAYOUT_CONFIRMED", "PAYOUT_FAILED", "REQUIRES_REVIEW"],
  PAYOUT_CONFIRMED: [],
  PAYOUT_FAILED: ["REQUIRES_REVIEW"],
  REQUIRES_REVIEW: ["PAYOUT_CONFIRMED", "PAYOUT_FAILED"],
};

export const REQUEST_TRANSITIONS: Transitions<PaymentRequestState> = {
  OPEN: ["PAID", "EXPIRED", "CANCELLED"],
  PAID: [],
  EXPIRED: [],
  CANCELLED: [],
};

/** Reservation of a single-use request. Never released while an attempt could still land. */
export const RESERVATION_TRANSITIONS: Transitions<ReservationState> = {
  ACTIVE: ["SETTLED", "RELEASED"],
  SETTLED: [],
  RELEASED: [],
};

/** Receipt status. Receipts are never edited back to ACTIVE. */
export type ReceiptStatus = "ACTIVE" | "SUPERSEDED" | "INVALIDATED";
export const RECEIPT_TRANSITIONS: Transitions<ReceiptStatus> = {
  ACTIVE: ["SUPERSEDED", "INVALIDATED"],
  SUPERSEDED: [],
  INVALIDATED: [],
};

export const SPONSOR_USAGE_TRANSITIONS: Transitions<SponsorUsageState> = {
  RESERVED: ["CHARGED", "RELEASED"],
  CHARGED: [],
  RELEASED: [],
};

/** Transaction states in which a signed transaction may still land or has landed. */
export const LIVE_TRANSACTION_STATES: readonly TransactionState[] = [
  "SIGNED", "SUBMITTED", "UNKNOWN", "CONFIRMED", "FINALIZED", "REQUIRES_REVIEW",
];

/**
 * Reports whether an attempt may still land, or has landed. A customer-paid
 * PREPARED attempt counts: once the wallet signs it, the customer holds a
 * complete transaction Payblo cannot stop. A Payblo-paid PREPARED attempt
 * does not: it cannot land without Payblo's signature, which Payblo gives
 * only at submit.
 *
 * Inputs:
 *   state - Attempt state.
 *   feePayerRole - Who pays the attempt's fee.
 *
 * Returns:
 *   True when the attempt blocks any replacement and any release of its reservation.
 *
 * Errors: None.
 */
export function attemptCanStillLand(state: TransactionState, feePayerRole: "PAYBLO" | "CUSTOMER"): boolean {
  return LIVE_TRANSACTION_STATES.includes(state) || (state === "PREPARED" && feePayerRole === "CUSTOMER");
}

/**
 * Checks an attempt transition, including the rule that only a customer-paid
 * attempt can be found on chain without passing through SIGNED.
 *
 * Inputs:
 *   from - Current attempt state.
 *   to - Requested state.
 *   feePayerRole - Who pays the attempt's fee.
 *
 * Returns: nothing.
 *
 * Errors:
 *   InvalidTransitionError - If the move is not allowed for this fee payer.
 */
export function assertAttemptTransition(from: TransactionState, to: TransactionState, feePayerRole: "PAYBLO" | "CUSTOMER"): void {
  assertTransition("transaction", TRANSACTION_TRANSITIONS, from, to);
  if (from === "PREPARED" && to !== "SIGNED" && to !== "ABANDONED" && feePayerRole !== "CUSTOMER") {
    throw new InvalidTransitionError("transaction", from, to);
  }
}

/**
 * Computes what the client should do next from stored facts only.
 *
 * Inputs:
 *   state - Intent state.
 *   attempt - The current attempt, with whether its block height has
 *   passed lastValidBlockHeight (from the chain, never the wall clock).
 *
 * Returns:
 *   The next action.
 *
 * Errors: None.
 */
export function nextActionFor(
  state: IntentState,
  attempt: { state: TransactionState; feePayerRole: "PAYBLO" | "CUSTOMER"; blockHeightExpired: boolean } | null,
): NextAction {
  switch (state) {
    case "CREATED":
      return "GET_QUOTES";
    case "QUOTED":
      return "PREPARE";
    case "READY":
      if (attempt === null) return "PREPARE";
      if (attempt.state === "PREPARED" && !attempt.blockHeightExpired) return "SIGN_AND_SUBMIT";
      return attemptCanStillLand(attempt.state, attempt.feePayerRole) ? "WAIT" : "PREPARE";
    case "PROCESSING":
    case "CONFIRMED":
    case "REQUIRES_REVIEW":
      return "WAIT";
    case "FINALIZED":
    case "FAILED":
    case "EXPIRED":
    case "CANCELLED":
      return "NONE";
  }
}

/**
 * Raised when code attempts a transition the state machine does not allow.
 *
 * Inputs:
 *   machine - Name of the state machine.
 *   from - Current state.
 *   to - Requested state.
 *
 * Returns:
 *   An Error named InvalidTransitionError.
 *
 * Errors: None.
 */
export class InvalidTransitionError extends Error {
  readonly from: string;
  readonly to: string;

  constructor(machine: string, from: string, to: string) {
    super(`${machine}: ${from} -> ${to} is not allowed`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

/**
 * Rejects a transition that the table does not list.
 *
 * Inputs:
 *   machine - Name used in the error, e.g. "intent".
 *   table - Transition table.
 *   from - Current state.
 *   to - Requested state.
 *
 * Returns: nothing.
 *
 * Errors:
 *   InvalidTransitionError - If `to` is not reachable from `from` in one step.
 */
export function assertTransition<S extends string>(
  machine: string,
  table: Transitions<S>,
  from: S,
  to: S,
): void {
  if (!table[from].includes(to)) {
    throw new InvalidTransitionError(machine, from, to);
  }
}

/**
 * Reports whether a state has no outgoing transitions.
 *
 * Inputs:
 *   table - Transition table.
 *   state - State to test.
 *
 * Returns:
 *   True when nothing can follow the state.
 *
 * Errors: None.
 */
export function isTerminal<S extends string>(table: Transitions<S>, state: S): boolean {
  return table[state].length === 0;
}

/**
 * Derives the intent state that follows a transaction outcome.
 *
 * Inputs:
 *   outcome - New transaction state reported by submission or reconciliation.
 *
 * Returns:
 *   The intent state to write, or null when the intent stays PROCESSING.
 *
 * Errors: None.
 */
export function intentStateAfterTransaction(outcome: TransactionState): IntentState | null {
  switch (outcome) {
    case "CONFIRMED":
      return "CONFIRMED";
    case "FINALIZED":
      return "FINALIZED";
    case "FAILED":
      return "FAILED";
    case "DROPPED":
    case "ABANDONED":
      // Proven never to land, so nothing was paid and a fresh quote is safe.
      // The caller writes EXPIRED instead once the intent is past its expiry.
      return "QUOTED";
    case "REQUIRES_REVIEW":
      return "REQUIRES_REVIEW";
    case "SIGNED":
    case "SUBMITTED":
    case "UNKNOWN":
      return null;
    case "PREPARED":
      return null;
  }
}

/**
 * Reports whether a payment is complete. Only finalized commitment counts:
 * a confirmed payment is shown as confirmed, never as complete.
 *
 * Inputs:
 *   state - Intent state.
 *
 * Returns:
 *   True only for FINALIZED.
 *
 * Errors: None.
 */
export function isPaymentComplete(state: IntentState): boolean {
  return state === IntentState.FINALIZED;
}
