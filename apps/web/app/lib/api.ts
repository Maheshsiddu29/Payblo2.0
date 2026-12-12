/**
 * Server-side client for the Payblo API.
 *
 * Only server components and server actions import this file: it reads
 * PAYBLO_API_TOKEN, which must never reach the browser. The token is the
 * hosted demo's bounded customer; the API enforces its daily debit cap and
 * rate limit, so a direct POST to a server action cannot exceed them.
 */

/** An intent as POST /intents returns it. Amounts are decimal integer strings in base units. */
export type IntentView = {
  intentId: `0x${string}`;
  ownerAddress: `0x${string}`;
  orderId: `0x${string}` | null;
  state: string;
  recipientCommitment: `0x${string}`;
  settlementAsset: `0x${string}`;
  maxDebitUsdc: string;
  maxFeeUsdc: string;
  minInrPaise: string;
  riskPreference: "CONSERVATIVE" | "BALANCED" | "AGGRESSIVE";
  deadlineSeconds: string;
  replayed: boolean;
};

/** An order as GET /orders/:id returns it. */
export type OrderView = {
  direction?: "RECEIVED";
  order: {
    orderId: `0x${string}`;
    state: string;
    attempt: string;
    settler: string | null;
    providerRefHash: string | null;
    providerStatus?: string;
    terminalFailureVerified?: boolean;
    chainId: string;
    vault: string;
    observedAt: string;
  } | null;
  intent?: {
    intentId: string;
    state: string;
    maxDebitUsdc: string;
    maxFeeUsdc: string;
    minInrPaise: string;
    riskPreference: string;
    deadlineSeconds: string;
  };
  attempts: Array<{
    attempt: string;
    settler: string;
    providerRefHash: string | null;
    providerStatus: string;
    createdAt: string;
  }>;
  receipts: Array<{ chainId: string; txHash: string; logIndex: number; kind: string; observedAt: string }>;
  settlement?: {
    debitUsdc: string | null;
    feeUsdc: string | null;
    recipientPaise: string | null;
    purpose: string | null;
    agentEns: string | null;
    provider: "CASHFREE_SANDBOX" | "RAPYD_SANDBOX" | "SIMULATOR" | null;
    terminalSeconds: string;
    hcs: { receiptId: string; txId: string; topicId: string | null; sequenceNumber: string | null; publishedAt: string } | null;
  } | null;
};

/** A failed API call, carrying the API's own stable error code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Reads the API base URL and token from the server environment.
 *
 * Inputs: none.
 *
 * Returns:
 *   The base URL without a trailing slash, and the bearer token.
 *
 * Errors:
 *   ApiError API_NOT_CONFIGURED - If either is unset.
 */
export function apiSettings(): { baseUrl: string; token: string } {
  const baseUrl = (process.env.PAYBLO_API_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.PAYBLO_API_TOKEN ?? "").trim();
  if (baseUrl.length === 0 || token.length === 0) {
    throw new ApiError(503, "API_NOT_CONFIGURED", "PAYBLO_API_URL and PAYBLO_API_TOKEN are not set");
  }
  return { baseUrl, token };
}

/**
 * Sends one request to the API and parses its JSON answer.
 *
 * Inputs:
 *   path - Route, e.g. "/intents".
 *   init - Method and optional JSON body.
 *
 * Returns:
 *   The parsed body of a 2xx response.
 *
 * Errors:
 *   ApiError - For a non-2xx response, with the API's error code, or
 *   API_UNREACHABLE when the API could not be reached.
 */
async function apiRequest<T>(path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<T> {
  const { baseUrl, token } = apiSettings();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
    });
  } catch {
    throw new ApiError(503, "API_UNREACHABLE", "The Payblo API could not be reached");
  }
  const body = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body.error ?? "API_ERROR",
      body.message ?? `The API answered ${response.status}`,
    );
  }
  return body as T;
}

/**
 * Creates (or, for a repeated idempotency key, replays) a payout intent.
 *
 * Inputs:
 *   request - Intent fields; amounts in base units as decimal strings.
 *
 * Returns:
 *   The intent.
 *
 * Errors:
 *   ApiError - Validation (e.g. BUDGET_EXCEEDED) or infrastructure failure.
 */
export async function createIntent(request: {
  idempotencyKey: string;
  recipient: string;
  settlementAsset: string;
  maxDebitUsdc: string;
  maxFeeUsdc: string;
  minInrPaise: string;
  riskPreference: string;
  deadlineSeconds: string;
}): Promise<IntentView> {
  return apiRequest<IntentView>("/intents", { method: "POST", body: request });
}

/**
 * Reads one order's persisted state, attempts and chain receipts.
 *
 * Inputs:
 *   orderId - 32-byte order id.
 *
 * Returns:
 *   The order view, or null when the API has not observed that order (yet).
 *
 * Errors:
 *   ApiError - For anything other than 404.
 */
export async function getOrder(orderId: string): Promise<OrderView | null> {
  try {
    return await apiRequest<OrderView>(`/orders/${encodeURIComponent(orderId)}`, { method: "GET" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}
