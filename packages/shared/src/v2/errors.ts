import {
  type AtomicAmount,
  type JsonObject,
  type SolanaAddress,
  V2ValidationError,
  parseAtomicAmount,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseSolanaAddress,
  parseText,
  readField,
  readNullable,
  readResponseArray,
  readResponseObject,
} from "./codec.ts";
import type { MerchantPaymentStatus, PaymentRequestState } from "./payment-request.ts";

/**
 * Stable error codes returned by every v2 endpoint. A code never changes
 * meaning once published; new situations get new codes.
 *
 * `status` is the HTTP status. `retryable` tells the client whether sending
 * the same request again, with the same idempotency key, can succeed without
 * any change by the user.
 */
export const ERROR_CATALOGUE = {
  // Request shape and authentication
  VALIDATION_FAILED: { status: 400, retryable: false },
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, retryable: false },
  IDEMPOTENCY_KEY_REUSED: { status: 422, retryable: false },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, retryable: true },
  UNAUTHENTICATED: { status: 401, retryable: false },
  SESSION_EXPIRED: { status: 401, retryable: false },
  CHALLENGE_INVALID: { status: 401, retryable: false },
  WALLET_SIGNATURE_INVALID: { status: 401, retryable: false },
  ORIGIN_NOT_ALLOWED: { status: 403, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },

  // Network isolation
  CLUSTER_MISMATCH: { status: 409, retryable: false },
  CLUSTER_DISABLED: { status: 403, retryable: false },

  // Payment requests and intents
  UNSUPPORTED_ASSET: { status: 422, retryable: false },
  UNSUPPORTED_PAYMENT_URL: { status: 422, retryable: false },
  RECIPIENT_INVALID: { status: 422, retryable: false },
  RECIPIENT_TOKEN_ACCOUNT_MISSING: { status: 422, retryable: false },
  SELF_PAYMENT: { status: 422, retryable: false },
  AMOUNT_NOT_ALLOWED: { status: 422, retryable: false },
  REQUEST_EXPIRED: { status: 410, retryable: false },
  REQUEST_CANCELLED: { status: 410, retryable: false },
  REQUEST_ALREADY_PAID: { status: 409, retryable: false },
  REQUEST_IN_PROGRESS: { status: 409, retryable: true },
  SETTLEMENT_TERMS_NOT_ACCEPTED: { status: 422, retryable: false },
  USD_PRICING_UNAVAILABLE: { status: 503, retryable: true },
  INTENT_EXPIRED: { status: 410, retryable: false },
  INVALID_STATE: { status: 409, retryable: false },
  // Payment codes. NOT_FOUND is uniform for unknown, expired, paid, cancelled and other-cluster codes.
  PAYMENT_CODE_NOT_FOUND: { status: 404, retryable: false },
  PAYMENT_CODE_ATTEMPTS_EXCEEDED: { status: 429, retryable: true },
  PAYMENT_CODE_UNAVAILABLE: { status: 503, retryable: true },
  /** Borrow-to-spend: the lending protocol does not hold the recorded position for this wallet. */
  LENDING_POSITION_MISMATCH: { status: 409, retryable: false },

  // Quotes
  QUOTE_EXPIRED: { status: 410, retryable: false },
  QUOTE_UNAVAILABLE: { status: 422, retryable: false },
  MARKET_DATA_STALE: { status: 503, retryable: true },
  ASSET_NOT_ELIGIBLE: { status: 403, retryable: false },
  INSUFFICIENT_FUNDS: { status: 422, retryable: false },
  /** M6.2.5: the conversion's worst-case execution is too far below the market reference; this route is refused. */
  PRICE_PROTECTION_REJECTED: { status: 422, retryable: false },
  /** M6.2.5: the price moved enough since quoting that the customer must authorize fresh terms. Quote again. */
  REQUOTE_REQUIRED: { status: 409, retryable: false },
  /** M6.2.5: preparing this route needs the customer's explicit acceptance of its price deviation (acceptPriceDeviation). */
  PRICE_DEVIATION_ACCEPTANCE_REQUIRED: { status: 409, retryable: false },

  // Preparation and submission
  SIMULATION_FAILED: { status: 422, retryable: false },
  TRANSACTION_EXPIRED: { status: 410, retryable: false },
  TRANSACTION_MISMATCH: { status: 422, retryable: false },
  SIGNER_MISMATCH: { status: 422, retryable: false },
  SPONSOR_POLICY_REJECTED: { status: 422, retryable: false },
  SPONSOR_UNAVAILABLE: { status: 503, retryable: true },
  DUPLICATE_PAYMENT: { status: 409, retryable: false },
  OUTCOME_PENDING: { status: 409, retryable: true },
  PREPARED_TRANSACTION_SUPERSEDED: { status: 409, retryable: false },

  // Fiat payout
  FIAT_PAYOUT_DISABLED: { status: 403, retryable: false },
  /** USD bank settlement is not configured or is paused on this server. */
  SETTLEMENT_UNAVAILABLE: { status: 503, retryable: true },
  /** Not enough provider-backed sandbox USD is free to reserve for this invoice. Nothing was prepared. */
  SETTLEMENT_LIQUIDITY_UNAVAILABLE: { status: 503, retryable: true },
  /** This merchant has no verified active bank beneficiary. */
  BENEFICIARY_NOT_VERIFIED: { status: 409, retryable: false },
  PROVIDER_SIGNATURE_INVALID: { status: 401, retryable: false },
  /** M6.2.2: the provider does not deliver to this country, currency or method, or Payblo does not support it yet. */
  CORRIDOR_UNSUPPORTED: { status: 422, retryable: false },
  /** M6.2.2: the registration session expired before the details were submitted. Start a new one. */
  REGISTRATION_EXPIRED: { status: 410, retryable: false },
  /** M6.2.2: another submission of this registration is in flight. Read it again shortly. */
  REGISTRATION_IN_PROGRESS: { status: 409, retryable: true },
  /**
   * M6.2.2: the provider's answer was lost. Resend the SAME details with the SAME Idempotency-Key (once, within the
   * replay window) to resolve it; anything else is refused and the registration goes to manual review.
   */
  REGISTRATION_OUTCOME_UNKNOWN: { status: 409, retryable: true },

  // Infrastructure
  RPC_UNAVAILABLE: { status: 503, retryable: true },
  PROVIDER_UNAVAILABLE: { status: 503, retryable: true },
  INTERNAL_ERROR: { status: 500, retryable: true },
} as const;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;

export const ERROR_CODES = Object.keys(ERROR_CATALOGUE) as ErrorCode[];

/** One balance that is below what an option needs. */
export type FundsShortfall = {
  /** TOKEN: an SPL token balance. LAMPORTS: the wallet's SOL balance, for fees, rent or SOL funding. */
  balance: "TOKEN" | "LAMPORTS";
  /** Token mint, or null for LAMPORTS. */
  mint: SolanaAddress | null;
  symbol: string;
  decimals: number;
  requiredAtomic: AtomicAmount;
  availableAtomic: AtomicAmount;
  /** requiredAtomic minus availableAtomic. Always positive. */
  shortfallAtomic: AtomicAmount;
};

/**
 * Structured facts attached to some errors, so the client never parses
 * `message`. `kind` names the shape.
 */
export type ErrorDetails =
  | {
      kind: "INSUFFICIENT_FUNDS";
      /** Every balance that falls short. Balances that are sufficient are not listed. */
      shortfalls: FundsShortfall[];
      /** Slot of the balance read, as a decimal string. */
      observedSlot: AtomicAmount;
    }
  | {
      kind: "REQUEST_STATUS";
      /** Public status of the payment request at the time of the error. */
      reference: SolanaAddress;
      state: PaymentRequestState;
      payment: MerchantPaymentStatus;
      statusVersion: number;
    }
  | {
      kind: "RETRY_AFTER";
      /** Seconds the client should wait before trying again. */
      retryAfterSeconds: number;
    };

/** Body of every non-2xx v2 response. */
export type ApiErrorBody = {
  error: {
    code: ErrorCode;
    /** Safe to show to the user. Never contains secrets, keys or raw provider text. */
    message: string;
    retryable: boolean;
    /** Correlates the response with server logs. */
    traceId: string;
    /** Present for VALIDATION_FAILED: the JSON path that failed. Null otherwise. */
    field: string | null;
    /** Structured facts for INSUFFICIENT_FUNDS, REQUEST_IN_PROGRESS, REQUEST_ALREADY_PAID, OUTCOME_PENDING and PAYMENT_CODE_ATTEMPTS_EXCEEDED. Null otherwise. */
    details: ErrorDetails | null;
  };
};

/**
 * Builds the error body for a code. The HTTP status and retryability come
 * from the catalogue, so a handler cannot contradict them.
 *
 * Inputs:
 *   code - Stable error code.
 *   message - User-safe message.
 *   traceId - Request trace id.
 *   field - Failing JSON path, for validation errors.
 *   details - Structured facts for the codes that define them.
 *
 * Returns:
 *   status - HTTP status to send.
 *   body - The response body.
 *
 * Errors: None.
 */
export function buildApiError(
  code: ErrorCode,
  message: string,
  traceId: string,
  field: string | null = null,
  details: ErrorDetails | null = null,
): { status: number; body: ApiErrorBody } {
  const entry = ERROR_CATALOGUE[code];
  return {
    status: entry.status,
    body: { error: { code, message, retryable: entry.retryable, traceId, field, details } },
  };
}

/**
 * Converts a validation failure into the standard error body.
 *
 * Inputs:
 *   error - Validation failure raised by a parser.
 *   traceId - Request trace id.
 *
 * Returns:
 *   A 400 VALIDATION_FAILED response naming the failing field.
 *
 * Errors: None.
 */
export function validationErrorResponse(
  error: V2ValidationError,
  traceId: string,
): { status: number; body: ApiErrorBody } {
  return buildApiError("VALIDATION_FAILED", `Invalid ${error.path || "request"}: ${error.reason}`, traceId, error.path || null);
}

/** What a client gets from parseApiErrorBody. */
export type ParsedApiError = {
  /** A code this client knows, or UNRECOGNISED for a code added by a newer server. */
  code: ErrorCode | "UNRECOGNISED";
  /** The code exactly as sent. */
  rawCode: string;
  message: string;
  /** For UNRECOGNISED codes the server's flag is used; otherwise the catalogue wins if they disagree. */
  retryable: boolean;
  traceId: string;
  field: string | null;
  details: ErrorDetails | null;
};

/**
 * Parses an error body received by a client. Unknown fields are ignored, as
 * for every response. An unknown error code is reported as UNRECOGNISED
 * rather than rejected, so a newer server cannot break an older client.
 * Unknown `details` kinds become null.
 *
 * Inputs:
 *   value - Parsed JSON response body.
 *
 * Returns:
 *   The error.
 *
 * Errors:
 *   V2ValidationError - If the body is not a v2 error at all.
 */
export function parseApiErrorBody(value: unknown): ParsedApiError {
  const root = readResponseObject(value, "");
  const error: JsonObject = readField(root, "error", "", readResponseObject);
  const rawCode = readField(error, "code", "error", (code, path) => parseText(code, path, 64));
  const known = (ERROR_CODES as readonly string[]).includes(rawCode) ? (rawCode as ErrorCode) : null;
  const sentRetryable = readField(error, "retryable", "error", parseBooleanValue);
  return {
    code: known ?? "UNRECOGNISED",
    rawCode,
    message: readField(error, "message", "error", (message, path) => parseText(message, path, 500)),
    retryable: known === null ? sentRetryable : ERROR_CATALOGUE[known].retryable,
    traceId: readField(error, "traceId", "error", (trace, path) => parseText(trace, path, 64)),
    field: "field" in error ? readNullable(error, "field", "error", (field, path) => parseText(field, path, 200)) : null,
    details: "details" in error ? readNullable(error, "details", "error", parseErrorDetails) : null,
  };
}

/**
 * Parses the details block of an error. Unknown kinds return null.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The details, or null for a kind this client does not know.
 *
 * Errors:
 *   V2ValidationError - If a known kind is malformed.
 */
function parseErrorDetails(value: unknown, path: string): ErrorDetails | null {
  const object = readResponseObject(value, path);
  const kind = object["kind"];
  if (kind === "INSUFFICIENT_FUNDS") {
    return {
      kind,
      observedSlot: readField(object, "observedSlot", path, (slot, slotPath) => parseAtomicAmount(slot, slotPath, { allowZero: true })),
      shortfalls: readField(object, "shortfalls", path, (list, listPath) =>
        readResponseArray(list, listPath, 8, (item, itemPath) => {
          const entry = readResponseObject(item, itemPath);
          return {
            balance: readField(entry, "balance", itemPath, (b, p) => parseEnumValue(b, p, ["TOKEN", "LAMPORTS"] as const)),
            mint: readNullable(entry, "mint", itemPath, parseSolanaAddress),
            symbol: readField(entry, "symbol", itemPath, (t, p) => parseText(t, p, 16)),
            decimals: readField(entry, "decimals", itemPath, (d, p) => parseIntegerValue(d, p)),
            requiredAtomic: readField(entry, "requiredAtomic", itemPath, (a, p) => parseAtomicAmount(a, p, { allowZero: true })),
            availableAtomic: readField(entry, "availableAtomic", itemPath, (a, p) => parseAtomicAmount(a, p, { allowZero: true })),
            shortfallAtomic: readField(entry, "shortfallAtomic", itemPath, (a, p) => parseAtomicAmount(a, p)),
          };
        }),
      ),
    };
  }
  if (kind === "REQUEST_STATUS") {
    return {
      kind,
      reference: readField(object, "reference", path, parseSolanaAddress),
      state: readField(object, "state", path, (s, p) => parseEnumValue(s, p, ["OPEN", "PAID", "EXPIRED", "CANCELLED"] as const)),
      payment: readField(object, "payment", path, (s, p) => parseEnumValue(s, p, MERCHANT_PAYMENT_STATUS_VALUES)),
      statusVersion: readField(object, "statusVersion", path, (v, p) => parseIntegerValue(v, p, 1)),
    };
  }
  if (kind === "RETRY_AFTER") {
    return { kind, retryAfterSeconds: readField(object, "retryAfterSeconds", path, (v, p) => parseIntegerValue(v, p)) };
  }
  return null;
}

/** Merchant payment status values, repeated here to avoid a runtime import cycle. */
const MERCHANT_PAYMENT_STATUS_VALUES: readonly MerchantPaymentStatus[] = [
  "NONE", "RESERVED", "PROCESSING", "VERIFICATION_PENDING", "CONFIRMED", "FINALIZED", "FAILED", "AMOUNT_MISMATCH",
];

/**
 * Builds the details for INSUFFICIENT_FUNDS from required and available
 * balances, listing only the balances that fall short.
 *
 * Inputs:
 *   observedSlot - Slot of the balance read.
 *   balances - Each balance the option needs, with what the wallet holds.
 *
 * Returns:
 *   The details, or null when nothing falls short.
 *
 * Errors: None.
 */
export function insufficientFundsDetails(
  observedSlot: AtomicAmount,
  balances: readonly Omit<FundsShortfall, "shortfallAtomic">[],
): ErrorDetails | null {
  const shortfalls: FundsShortfall[] = [];
  for (const balance of balances) {
    const required = BigInt(balance.requiredAtomic);
    const available = BigInt(balance.availableAtomic);
    if (available < required) {
      shortfalls.push({ ...balance, shortfallAtomic: (required - available).toString(10) as AtomicAmount });
    }
  }
  return shortfalls.length === 0 ? null : { kind: "INSUFFICIENT_FUNDS", observedSlot, shortfalls };
}
