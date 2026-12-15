import { type JsonObject, V2ValidationError, readObject, readField, readResponseArray, readResponseObject, parseText } from "./codec.ts";
import { type Cluster, parseCluster } from "./network.ts";
import { type PaymentRequestState, type PublicRequestStatus, PAYMENT_REQUEST_STATES, parsePublicRequestStatus } from "./payment-request.ts";

/**
 * Six-digit payment codes: a typed shortcut to one single-use invoice, shown
 * next to its QR code. A code is not a payment credential. It only finds the
 * invoice; the checkout link it resolves to is the same one the QR encodes,
 * and every authorization, reservation and idempotency rule still applies.
 * docs/v2/PAYMENT_CODES.md explains the design.
 */

/** Number of digits in a payment code. */
export const PAYMENT_CODE_LENGTH = 6;

/** Exactly six ASCII digits; leading zeros are significant ("004217"). */
export type PaymentCode = string & { readonly __brand: "PaymentCode" };

/** Server limits for codes, shared so the client can explain them. */
export const PAYMENT_CODE_POLICY = {
  /** Size of the code space. */
  space: 1_000_000,
  /** Live codes allowed at once (1% of the space). */
  maxLiveCodes: 10_000,
  /** Random draws before invoice creation gives up. */
  maxAllocationAttempts: 10,
  /** A code is not reissued until this long after its invoice expires. */
  quarantineSeconds: 24 * 60 * 60,
  /** Fixed window over which failed lookups are counted. */
  failureWindowSeconds: 15 * 60,
  /** Failed lookups allowed per window for one wallet session. */
  maxFailuresPerWallet: 5,
  /** Failed lookups allowed per window for one client address. */
  maxFailuresPerClient: 20,
  /** Failed lookups allowed per window across the whole service; above it, code lookup pauses. */
  maxFailuresGlobal: 300,
} as const;

const CODE_PATTERN = /^[0-9]{6}$/u;

/**
 * Strict payment code parser for request and response bodies. No
 * normalisation: the client sends exactly six digits.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The code.
 *
 * Errors:
 *   V2ValidationError - If it is not a string of exactly six ASCII digits.
 */
export function parsePaymentCode(value: unknown, path: string): PaymentCode {
  if (typeof value !== "string" || !CODE_PATTERN.test(value)) {
    throw new V2ValidationError(path, "must be exactly six digits");
  }
  return value as PaymentCode;
}

/**
 * Keeps the digits of keypad or pasted input, at most six ("482 913" becomes
 * "482913"). For client input handling only; the server never normalises.
 *
 * Inputs:
 *   text - Raw input.
 *
 * Returns:
 *   Up to six ASCII digits.
 *
 * Errors: None.
 */
export function normalizePaymentCodeInput(text: string): string {
  return text.replace(/[^0-9]/gu, "").slice(0, PAYMENT_CODE_LENGTH);
}

/**
 * Display form, grouped 3+3 ("482 913"). Display only; never sent.
 *
 * Inputs:
 *   code - A parsed code.
 *
 * Returns:
 *   The grouped text.
 *
 * Errors: None.
 */
export function formatPaymentCode(code: PaymentCode): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** POST /v2/payment-codes/resolve body. */
export type ResolvePaymentCodeRequest = { cluster: Cluster; code: PaymentCode };

/**
 * Parses the resolve body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If malformed or carrying unknown fields.
 */
export function parseResolvePaymentCodeRequest(value: unknown): ResolvePaymentCodeRequest {
  const body = readObject(value, "", ["cluster", "code"]);
  return { cluster: parseCluster(body["cluster"], "cluster"), code: parsePaymentCode(body["code"], "code") };
}

/** POST /v2/payment-codes/resolve response. */
export type PaymentCodeResolution = {
  /** The invoice's own checkout link (the QR content). The client navigates here; nothing is paid on resolution. */
  checkoutUrl: string;
  /** Exactly the public status by reference: no wallet addresses, no payer data. */
  status: PublicRequestStatus;
};

/**
 * Parses a resolve response.
 *
 * Inputs:
 *   value - Response JSON.
 *
 * Returns:
 *   The resolution.
 *
 * Errors:
 *   V2ValidationError - If malformed, or the link does not open the status's reference.
 */
export function parsePaymentCodeResolution(value: unknown): PaymentCodeResolution {
  const o = readResponseObject(value, "");
  const status = readField(o, "status", "", (v) => parsePublicRequestStatus(v));
  const checkoutUrl = readField(o, "checkoutUrl", "", (v, p) => parseText(v, p, 300));
  if (!checkoutUrl.startsWith("https://") || !checkoutUrl.endsWith(`/pay/${status.reference}`)) {
    throw new V2ValidationError("checkoutUrl", "must be the HTTPS checkout link of this invoice");
  }
  return { checkoutUrl, status };
}

/**
 * Reads the optional `paymentCode` of an owner view. An API that predates
 * codes omits the field, which reads as null.
 *
 * Inputs:
 *   o - Response object.
 *   path - Path of the object.
 *
 * Returns:
 *   The code or null.
 *
 * Errors:
 *   V2ValidationError - If present and not six digits.
 */
export function readOptionalPaymentCode(o: JsonObject, path: string): PaymentCode | null {
  const value = o["paymentCode"];
  return value === undefined || value === null ? null : parsePaymentCode(value, path === "" ? "paymentCode" : `${path}.paymentCode`);
}

/** Query of GET /v2/payment-requests. */
export type ListPaymentRequestsQuery = { state: PaymentRequestState | null; cursor: string | null; limit: number };

/** Most rows one page of GET /v2/payment-requests returns. */
export const PAYMENT_REQUEST_LIST_MAX = 50;
/** Page size when `limit` is absent. */
export const PAYMENT_REQUEST_LIST_DEFAULT = 20;

/**
 * Parses the list query. Unknown parameters are refused.
 *
 * Inputs:
 *   query - Fastify's parsed query object.
 *
 * Returns:
 *   State filter (null for all), the opaque cursor of the previous page (null for the first) and the limit.
 *
 * Errors:
 *   V2ValidationError - Unknown parameter, unknown state, malformed cursor, or limit outside 1..50.
 */
export function parseListPaymentRequestsQuery(query: unknown): ListPaymentRequestsQuery {
  const q = (query ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(q)) {
    if (key !== "state" && key !== "limit" && key !== "cursor") throw new V2ValidationError(key, "is not a supported query parameter");
  }
  let state: PaymentRequestState | null = null;
  if (q["state"] !== undefined) {
    if (typeof q["state"] !== "string" || !PAYMENT_REQUEST_STATES.includes(q["state"] as PaymentRequestState)) {
      throw new V2ValidationError("state", `must be one of ${PAYMENT_REQUEST_STATES.join(", ")}`);
    }
    state = q["state"] as PaymentRequestState;
  }
  let limit = PAYMENT_REQUEST_LIST_DEFAULT;
  if (q["limit"] !== undefined) {
    if (typeof q["limit"] !== "string" || !/^[0-9]{1,2}$/u.test(q["limit"]) || Number(q["limit"]) < 1 || Number(q["limit"]) > PAYMENT_REQUEST_LIST_MAX) {
      throw new V2ValidationError("limit", `must be an integer from 1 to ${PAYMENT_REQUEST_LIST_MAX}`);
    }
    limit = Number(q["limit"]);
  }
  let cursor: string | null = null;
  if (q["cursor"] !== undefined) {
    if (typeof q["cursor"] !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(q["cursor"])) throw new V2ValidationError("cursor", "is not a valid cursor");
    cursor = q["cursor"];
  }
  return { state, cursor, limit };
}

/**
 * Reads a GET /v2/payment-requests page with a caller-supplied item reader.
 *
 * Inputs:
 *   value - Response JSON.
 *   read - Reader for one item.
 *
 * Returns:
 *   The items, newest first as sent, and the cursor of the next page (null on the last page).
 *
 * Errors:
 *   V2ValidationError - If malformed or longer than the maximum.
 */
export function parsePaymentRequestList<T>(value: unknown, read: (item: unknown, path: string) => T): { items: T[]; nextCursor: string | null } {
  const o = readResponseObject(value, "");
  const nextCursor = o["nextCursor"];
  if (nextCursor !== null && (typeof nextCursor !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(nextCursor))) {
    throw new V2ValidationError("nextCursor", "must be a cursor or null");
  }
  return { items: readField(o, "items", "", (v, p) => readResponseArray(v, p, PAYMENT_REQUEST_LIST_MAX, read)), nextCursor };
}
