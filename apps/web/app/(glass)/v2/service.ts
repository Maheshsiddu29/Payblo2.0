import {
  parseApiErrorBody, parseAtomicAmount, parseCluster, parseIntegerValue, parseIsoTimestamp, parseText,
  parseSolanaAddress, parseUuid, readResponseObject,
  type BalancesView, type ChallengeResponse, type SessionView, type TokenAmountView,
} from "@payblo/shared/v2";

const RETRY_LATER = "Too many requests. Try again shortly.";
const RATE_LIMIT_WINDOWS = new Map<string, number>();

/**
 * Identifies the API quota shared by the requested endpoints.
 * Inputs:
 *   path - Relative API resource path.
 *
 * Returns:
 *   The quota group used by the backend.
 *
 * Errors:
 *   None.
 */
function quotaGroup(path: string) {
  if (path === "auth/challenges" || path === "auth/sessions" || path === "merchant/sessions" ||
      path === "merchant/wallet-challenges" || path === "merchant/wallet-sessions") return "auth";
  if (path === "payment-links/resolve" || path === "payment-codes/resolve" || path.startsWith("payment-requests/by-reference/")) return "public";
  return "general";
}

export class ServiceError extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number;

  /** Inputs: code - API error code. message - User-facing text. retryAfterSeconds - Backoff hint. Returns: Error. Errors: None. */
  constructor(code: string, message: string, retryAfterSeconds = 0) {
    super(message);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Calls the same-origin API and validates the returned payload.
 * Inputs: path - Allowlisted v2 resource. parse - Response parser. options - Mutation or poll options, including an optional request trace callback.
 * Returns: Parsed server response.
 * Errors: ServiceError or a validation or transport error.
 */
export async function api<T>(path: string, parse: (data: unknown) => T,
  options: { method?: "POST" | "DELETE"; body?: unknown; key?: string; signal?: AbortSignal; onTrace?: (id: string) => void } = {}): Promise<T> {
  const group = quotaGroup(path);
  const blockedUntil = RATE_LIMIT_WINDOWS.get(group) ?? 0;
  if (blockedUntil > Date.now()) {
    throw new ServiceError("RATE_LIMITED", RETRY_LATER, Math.ceil((blockedUntil - Date.now()) / 1000));
  }
  RATE_LIMIT_WINDOWS.delete(group);
  // Reads are shared: identical GETs in flight become one request, and a status or session read answered in the last
  // moment is reused. Any mutation clears the reuse, so a read after a write is always fresh.
  const response = options.method === undefined
    ? await sharedGet(path, options.signal)
    : (path !== "remittance/quotes" && RECENT.clear(), await send(path, options));
  return finish(path, group, response, parse, options.onTrace);
}

type Answer = { status: number; headers: Headers; body: unknown };
type Shared = { answer: Promise<Answer>; controller: AbortController; waiting: number; pinned: boolean };
const IN_FLIGHT = new Map<string, Shared>();
/** How long a shared read may take before it is abandoned. */
const SHARED_TIMEOUT_MS = 30_000;
const RECENT = new Map<string, { at: number; answer: Answer }>();
/** Reads whose very recent answer may be reused (status and session), and for how long. */
const REUSE_MS = 750;
const reusable = (path: string) => path === "auth/session" || /^payment-requests\/by-reference\/[^/?]+\/status$/u.test(path);

/** Inputs: path - Resource. options - Request options. Returns: The answer with its body read. Errors: Transport errors. */
async function send(path: string, options: { method?: "POST" | "DELETE"; body?: unknown; key?: string; signal?: AbortSignal }): Promise<Answer> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.method === "POST") headers.set("Content-Type", "application/json");
  if (options.key) headers.set("Idempotency-Key", options.key);
  const response = await fetch("/api/payblo-v2/" + path, {
    method: options.method ?? "GET", headers, cache: "no-store",
    body: options.method === "POST" ? JSON.stringify(options.body ?? {}) : undefined, signal: options.signal,
  });
  const body: unknown = response.status === 204 || response.status === 429 && path !== "payment-codes/resolve"
    ? null : await response.json().catch(() => null);
  return { status: response.status, headers: response.headers, body };
}

/**
 * One request for identical concurrent GETs. Each caller stops waiting when its own signal aborts, and the shared
 * request itself is cancelled once every caller has left (a caller without a signal never leaves), so navigation or a
 * hidden tab ends it instead of leaving it to be torn down with the page.
 * Inputs: path - Resource. signal - Caller's abort signal. Returns: The shared answer. Errors: Transport errors or AbortError.
 */
function sharedGet(path: string, signal?: AbortSignal): Promise<Answer> {
  // A caller that has already left starts nothing (and leaves no shared request without an observer).
  if (signal?.aborted) return Promise.reject(signal.reason);
  // A held (long-poll) read belongs to its caller: it is never shared, and it ends when the caller leaves.
  if (path.includes("afterVersion=")) return send(path, { signal });
  const recent = RECENT.get(path);
  if (recent && performance.now() - recent.at <= REUSE_MS) return Promise.resolve(recent.answer);
  let shared = IN_FLIGHT.get(path);
  if (!shared) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("The read timed out.", "TimeoutError")), SHARED_TIMEOUT_MS);
    const entry: Shared = { controller, waiting: 0, pinned: false, answer: Promise.resolve(null as never) };
    entry.answer = send(path, { signal: controller.signal }).then((answer) => {
      if (reusable(path) && answer.status === 200) RECENT.set(path, { at: performance.now(), answer });
      return answer;
    }).finally(() => {
      clearTimeout(timer);
      if (IN_FLIGHT.get(path) === entry) IN_FLIGHT.delete(path);
    });
    // Every caller observes the answer itself; this keeps a failure after all of them left from being unhandled.
    entry.answer.catch(() => undefined);
    IN_FLIGHT.set(path, entry);
    shared = entry;
  }
  const entry = shared;
  if (!signal) {
    entry.pinned = true;
    return entry.answer;
  }
  entry.waiting += 1;
  return new Promise<Answer>((resolve, reject) => {
    const leave = () => {
      reject(signal.reason);
      entry.waiting -= 1;
      if (entry.waiting === 0 && !entry.pinned) {
        if (IN_FLIGHT.get(path) === entry) IN_FLIGHT.delete(path);
        entry.controller.abort(signal.reason);
      }
    };
    signal.addEventListener("abort", leave, { once: true });
    entry.answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

/** Test hook: forgets shared and recent reads. */
export function resetSharedReads() {
  IN_FLIGHT.clear();
  RECENT.clear();
}

/** Inputs: path, group - Resource and quota. answer - Response. parse - Parser. onTrace - Trace callback. Returns: Parsed body. Errors: ServiceError. */
function finish<T>(path: string, group: string, answer: Answer, parse: (data: unknown) => T, onTrace?: (id: string) => void): T {
  const response = { status: answer.status, headers: answer.headers, ok: answer.status >= 200 && answer.status < 300 };
  const trace = response.headers.get("X-Trace-Id");
  if (trace) onTrace?.(trace);
  if (response.status === 429) {
    const retryAfter = response.headers.get("Retry-After") ?? "";
    const seconds = /^[0-9]+$/.test(retryAfter) ? Number(retryAfter) : NaN;
    const delay = Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 2_147_483 ? seconds : 60;
    if (path === "payment-codes/resolve") {
      const body = answer.body;
      const rawCode = (body as { error?: { code?: unknown } } | null)?.error?.code;
      if (rawCode === "PAYMENT_CODE_ATTEMPTS_EXCEEDED") {
        throw new ServiceError(rawCode, "Too many code attempts.", delay);
      }
    }
    const deadline = Math.max(RATE_LIMIT_WINDOWS.get(group) ?? 0, Date.now() + delay * 1000);
    RATE_LIMIT_WINDOWS.set(group, deadline);
    throw new ServiceError("RATE_LIMITED", RETRY_LATER, Math.ceil((deadline - Date.now()) / 1000));
  }
  const body = answer.body;
  if (!response.ok) {
    const error = parseApiErrorBody(body);
    if (!trace) onTrace?.(error.traceId);
    const retryAfter = Number(response.headers.get("Retry-After"));
    throw new ServiceError(error.rawCode, error.message, Number.isFinite(retryAfter) ? Math.min(60, Math.max(0, retryAfter)) : 0);
  }
  return parse(body);
}

/** Inputs: value - Challenge JSON. Returns: Checked challenge. Errors: Invalid response fields. */
export function readChallenge(value: unknown): ChallengeResponse {
  const o = readResponseObject(value, "");
  if (typeof o.message !== "string" || !o.message || o.message.length > 2048) throw new Error("Invalid sign-in challenge.");
  return { message: o.message, challengeId: parseUuid(o.challengeId, "challengeId"), expiresAt: parseIsoTimestamp(o.expiresAt, "expiresAt") };
}

/** Inputs: value - Session JSON. Returns: Checked session. Errors: Invalid response fields. */
export function readSessionView(value: unknown): SessionView {
  const o = readResponseObject(value, "");
  if (o.scope !== "READ_AND_PREPARE") throw new Error("Invalid session scope.");
  return {
    sessionId: parseUuid(o.sessionId, "sessionId"), walletAddress: parseSolanaAddress(o.walletAddress, "walletAddress"),
    cluster: parseCluster(o.cluster, "cluster"), createdAt: parseIsoTimestamp(o.createdAt, "createdAt"),
    expiresAt: parseIsoTimestamp(o.expiresAt, "expiresAt"), scope: o.scope,
  };
}

/** Inputs: value - Balances JSON. Returns: Checked amounts bound to an account and cluster. Errors: Invalid fields. */
export function readBalances(value: unknown): Pick<BalancesView, "cluster" | "walletAddress" | "solLamports"> & { tokens: TokenAmountView[] } {
  const o = readResponseObject(value, "");
  if (!Array.isArray(o.tokens) || o.tokens.length > 30) throw new Error("Invalid token balances.");
  return {
    cluster: parseCluster(o.cluster, "cluster"), walletAddress: parseSolanaAddress(o.walletAddress, "walletAddress"),
    solLamports: parseAtomicAmount(o.solLamports, "solLamports", { allowZero: true }),
    tokens: o.tokens.map((token, index) => {
      const t = readResponseObject(token, `tokens[${index}]`);
      const amountAtomic = parseAtomicAmount(t.amountAtomic, "amountAtomic", { allowZero: true });
      const decimals = parseIntegerValue(t.decimals, "decimals");
      if (decimals > 18) throw new Error("Invalid token decimals.");
      return { mint: parseSolanaAddress(t.mint, "mint"), symbol: parseText(t.symbol, "symbol", 16), decimals, amountAtomic };
    }),
  };
}

/** Inputs: value - Unknown thrown value. Returns: Display-safe text. Errors: None. */
export function errorMessage(value: unknown) {
  return value instanceof ServiceError ? value.message : "Payblo could not complete this step. Check the current status and try again.";
}

/** Inputs: wire - Prepared or returned wire. signers - Required slot count. Returns: Signed message slice. Errors: Invalid envelope. */
export function wireMessage(wire: Uint8Array, signers: number): Uint8Array {
  if (signers < 1 || signers > 2 || wire[0] !== signers || wire.length <= 1 + 64 * signers || wire.length > 1232) {
    throw new Error("Invalid payment envelope");
  }
  return wire.subarray(1 + 64 * signers);
}

/** Inputs: transaction - Base64 unsigned wire. messageSha256 - Server's digest of that message. signers - Signature slot count. sign - Wallet's sign-only method. Returns: Signed bytes carrying the same message. Errors: Invalid envelope, digest, or wallet output. */
export async function signPreparedWire(transaction: string, messageSha256: string, signers: number, sign: (wire: Uint8Array) => Promise<Uint8Array>) {
  const text = atob(transaction);
  const original = Uint8Array.from(text, (character) => character.charCodeAt(0));
  const message = wireMessage(original, signers);
  if (btoa(text) !== transaction || original.subarray(1, 1 + 64 * signers).some((byte) => byte !== 0)) throw new Error("Invalid unsigned transaction.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(message)));
  if (Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") !== messageSha256) throw new Error("Prepared transaction does not match its digest.");
  const signed = await sign(original.slice());
  const returned = wireMessage(signed, signers);
  // Solana puts the fee payer first. For Payblo-paid payments the second slot belongs to the customer.
  const customerOffset = signers === 2 ? 65 : 1;
  if (message.length !== returned.length || !message.every((byte, index) => byte === returned[index]) ||
      signed.subarray(customerOffset, customerOffset + 64).every((byte) => byte === 0) ||
      (signers === 2 && signed.subarray(1, 65).some((byte) => byte !== 0))) {
    throw new ServiceError("TRANSACTION_MISMATCH", "The wallet did not sign the exact prepared transaction.");
  }
  return signed;
}
