import { V2ValidationError, readResponseArray, readResponseObject } from "./codec.ts";
import { IntentKind, type PaymentIntentView, parsePaymentIntentView } from "./payment-intent.ts";
import { IntentState } from "./state-machine.ts";

/**
 * Cross-device recovery contracts (M6.4): the payer's authoritative activity, an intent's durable status history and
 * the repayment view. The backend is the only source of financial state; a browser keeps at most ids.
 */

/** Query of GET /v2/payment-intents (the signed-in payer's intents on the session cluster, newest first). */
export type ListPaymentIntentsQuery = { kind: IntentKind | null; state: IntentState | null; cursor: string | null; limit: number };

export const PAYMENT_INTENT_LIST_MAX = 50;
export const PAYMENT_INTENT_LIST_DEFAULT = 20;

/**
 * Parses the activity query. Unknown parameters are refused.
 *
 * Inputs:
 *   query - Parsed query object.
 *
 * Returns:
 *   Filters, opaque cursor and limit.
 *
 * Errors:
 *   V2ValidationError - Unknown parameter, unknown kind or state, malformed cursor, limit outside 1..50.
 */
export function parseListPaymentIntentsQuery(query: unknown): ListPaymentIntentsQuery {
  const q = (query ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(q)) {
    if (!["kind", "state", "limit", "cursor"].includes(key)) throw new V2ValidationError(key, "is not a supported query parameter");
  }
  const kinds = Object.values(IntentKind) as string[];
  const states = Object.values(IntentState) as string[];
  if (q["kind"] !== undefined && (typeof q["kind"] !== "string" || !kinds.includes(q["kind"]))) throw new V2ValidationError("kind", `must be one of ${kinds.join(", ")}`);
  if (q["state"] !== undefined && (typeof q["state"] !== "string" || !states.includes(q["state"]))) throw new V2ValidationError("state", `must be one of ${states.join(", ")}`);
  let limit = PAYMENT_INTENT_LIST_DEFAULT;
  if (q["limit"] !== undefined) {
    if (typeof q["limit"] !== "string" || !/^[0-9]{1,2}$/u.test(q["limit"]) || Number(q["limit"]) < 1 || Number(q["limit"]) > PAYMENT_INTENT_LIST_MAX) {
      throw new V2ValidationError("limit", `must be an integer from 1 to ${PAYMENT_INTENT_LIST_MAX}`);
    }
    limit = Number(q["limit"]);
  }
  let cursor: string | null = null;
  if (q["cursor"] !== undefined) {
    if (typeof q["cursor"] !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(q["cursor"])) throw new V2ValidationError("cursor", "is not a valid cursor");
    cursor = q["cursor"];
  }
  return { kind: (q["kind"] as IntentKind | undefined) ?? null, state: (q["state"] as IntentState | undefined) ?? null, cursor, limit };
}

/** A page of GET /v2/payment-intents. */
export type PaymentIntentPage = { items: PaymentIntentView[]; nextCursor: string | null };

/**
 * Parses a GET /v2/payment-intents page.
 *
 * Errors: V2ValidationError on any malformed field.
 */
export function parsePaymentIntentPage(value: unknown): PaymentIntentPage {
  const body = readResponseObject(value, "");
  const items = readResponseArray(body["items"], "items", PAYMENT_INTENT_LIST_MAX, (item) => parsePaymentIntentView(item));
  const next = body["nextCursor"];
  if (next !== null && (typeof next !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(next))) throw new V2ValidationError("nextCursor", "must be a cursor or null");
  return { items, nextCursor: next as string | null };
}

/** Most events GET /v2/payment-intents/:intentId/events returns (oldest first). */
export const INTENT_HISTORY_MAX = 100;

/** One entry of GET /v2/payment-intents/:intentId/events: the committed status at that version. */
export type IntentStatusEvent = { version: number; at: string; state: IntentState; status: Record<string, unknown> };

/**
 * Parses GET /v2/payment-intents/:intentId/events.
 *
 * Errors: V2ValidationError on any malformed field, or versions not strictly increasing.
 */
export function parseIntentStatusHistory(value: unknown): { intentId: string; events: IntentStatusEvent[] } {
  const body = readResponseObject(value, "");
  if (typeof body["intentId"] !== "string") throw new V2ValidationError("intentId", "must be a string");
  let i = -1;
  const events = readResponseArray(body["events"], "events", INTENT_HISTORY_MAX, (raw, path) => {
    i += 1;
    const e = readResponseObject(raw, path);
    if (typeof e["version"] !== "number" || !Number.isInteger(e["version"]) || e["version"] < 1) throw new V2ValidationError(`events[${i}].version`, "must be a positive integer");
    if (typeof e["at"] !== "string" || Number.isNaN(Date.parse(e["at"]))) throw new V2ValidationError(`events[${i}].at`, "must be a timestamp");
    if (typeof e["state"] !== "string" || !(Object.values(IntentState) as string[]).includes(e["state"])) throw new V2ValidationError(`events[${i}].state`, "must be an intent state");
    return { version: e["version"], at: e["at"], state: e["state"] as IntentState, status: readResponseObject(e["status"], `events[${i}].status`) };
  });
  for (let k = 1; k < events.length; k += 1) {
    if (events[k]!.version <= events[k - 1]!.version) throw new V2ValidationError("events", "versions must strictly increase");
  }
  return { intentId: body["intentId"], events };
}

export const REPAYMENT_STATES = ["PREPARED", "SUBMITTED", "CONFIRMED", "FINALIZED", "FAILED", "EXPIRED"] as const;
export type RepaymentState = (typeof REPAYMENT_STATES)[number];

/** GET /v2/lending/repayments/:operationId and the items of GET /v2/lending/repayments. */
export type RepaymentView = {
  operationId: string;
  vaultId: number;
  positionId: number;
  state: RepaymentState;
  statusVersion: number;
  signature: string | null;
  signatureSource: "RECORDED" | "FOUND_ON_CHAIN" | null;
  expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED" | "BLOCKHASH_EXPIRED_NOT_LANDED" | null;
  lastValidBlockHeight: string;
  /** The unsigned transaction, only while PREPARED. */
  transaction: string | null;
  terms: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * Parses one repayment view.
 *
 * Errors: V2ValidationError on any malformed field.
 */
export function parseRepaymentView(value: unknown): RepaymentView {
  const v = readResponseObject(value, "");
  const str = (k: string) => { if (typeof v[k] !== "string") throw new V2ValidationError(k, "must be a string"); return v[k] as string; };
  const strOrNull = (k: string) => { if (v[k] !== null && typeof v[k] !== "string") throw new V2ValidationError(k, "must be a string or null"); return v[k] as string | null; };
  const int = (k: string) => { if (typeof v[k] !== "number" || !Number.isInteger(v[k])) throw new V2ValidationError(k, "must be an integer"); return v[k] as number; };
  const state = str("state");
  if (!(REPAYMENT_STATES as readonly string[]).includes(state)) throw new V2ValidationError("state", "must be a repayment state");
  const source = strOrNull("signatureSource");
  if (source !== null && source !== "RECORDED" && source !== "FOUND_ON_CHAIN") throw new V2ValidationError("signatureSource", "unknown");
  const expired = strOrNull("expiredReason");
  if (expired !== null && expired !== "BLOCKHASH_EXPIRED_UNSIGNED" && expired !== "BLOCKHASH_EXPIRED_NOT_LANDED") throw new V2ValidationError("expiredReason", "unknown");
  if ((state === "EXPIRED") !== (expired !== null)) throw new V2ValidationError("expiredReason", "must be set exactly when EXPIRED");
  const transaction = strOrNull("transaction");
  if (transaction !== null && state !== "PREPARED") throw new V2ValidationError("transaction", "is only offered while PREPARED");
  return {
    operationId: str("operationId"), vaultId: int("vaultId"), positionId: int("positionId"), state: state as RepaymentState, statusVersion: int("statusVersion"),
    signature: strOrNull("signature"), signatureSource: source as RepaymentView["signatureSource"], expiredReason: expired as RepaymentView["expiredReason"],
    lastValidBlockHeight: str("lastValidBlockHeight"), transaction,
    terms: v["terms"] === null ? null : readResponseObject(v["terms"], "terms"), createdAt: str("createdAt"), updatedAt: str("updatedAt"),
  };
}

/**
 * Parses GET /v2/lending/repayments.
 *
 * Errors: V2ValidationError on any malformed item.
 */
export function parseRepaymentList(value: unknown): { items: RepaymentView[] } {
  const body = readResponseObject(value, "");
  return { items: readResponseArray(body["items"], "items", 20, (item) => parseRepaymentView(item)) };
}
