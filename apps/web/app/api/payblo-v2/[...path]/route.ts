import { readBeneficiaryRegistration, readBeneficiaryResult, readDeliveryMethods } from "../../../(glass)/v2/beneficiary-service.ts";
import { NextResponse } from "next/server";
import { buildApiError, parseCheckoutOrigin, parseMerchantReconciliation } from "@payblo/shared/v2";
import { LONG_POLL, longPollOf, trustedClientIp } from "../proxy-policy.ts";
import { parseMerchantSessionView, readBankInvoice, readBankInvoices, readBankReceipt } from "../../../(glass)/v2/bank-service.ts";
import { readRemittance, readRemittances } from "../../../(glass)/v2/remittance-service.ts";
import { RECIPIENT_CORRIDORS, recipientCorridorOf } from "../../../(glass)/v2/recipient-corridors.ts";
import { readBankEligibility, readBankRecipient, readBankRecipients } from "../../../(glass)/v2/recipient-service.ts";
import { readRepaymentList } from "../../../(glass)/v2/recovery-service.ts";
import { readSessionView } from "../../../(glass)/v2/service.ts";

const WALLET_TOKEN = "payblo_v2_session";
const MERCHANT_TOKEN = "payblo_v2_merchant_session";
const UUID = "[0-9a-f-]{36}";
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
const POSITION_NUMBER = "[1-9][0-9]{0,15}";
const ROUTES = {
  GET: new RegExp(`^(auth/session|features|activity|remittances(?:/${UUID})?|merchant/session|remittance/(?:corridors/[A-Z]{2}/[A-Z]{3}|delivery-methods|beneficiary-registrations/${UUID}|recipients(?:/${UUID}(?:/eligibility)?)?)|merchant/invoices(?:/${UUID}(?:/settlement-receipt|/reconciliation)?)?|balances|lending/(?:positions|repayments(?:/${UUID})?)|payment-requests(?:/(?:${UUID}(?:/reconciliation)?|by-reference/${BASE58}{32,44}/status))?|payment-intents(?:/(?:${UUID}(?:/receipts?|/events)?|by-reference/${BASE58}{32,44}))?)$`),
  POST: new RegExp(`^(auth/(?:challenges|sessions)|remittances|remittance/(?:quotes|recipients|beneficiary-registrations(?:/${UUID}/submit)?)|merchant/(?:sessions|wallet-challenges|wallet-sessions|invoices(?:/${UUID}/(?:cancel|observed-transfers/${BASE58}{64,88}/resolve))?)|lending/(?:positions/${POSITION_NUMBER}/${POSITION_NUMBER}/repay|repayments/${UUID}/submit)|payment-(?:links|codes)/resolve|payment-requests(?:/${UUID}/(?:cancel|observed-transfers/${BASE58}{64,88}/resolve))?|payment-intents(?:/${UUID}/(?:quotes|prepare|submit|cancel|client-timings))?)$`),
  DELETE: /^(?:auth|merchant)\/session$/,
};

/** A held read can last the hold plus the usual 20 s answer time. */
export const maxDuration = 60;

/**
 * Relays allowed v2 operations from the configured web origin and exchanges the wallet
 * session token for an HttpOnly cookie.
 * Inputs: request - Incoming web request. context - Route parameters.
 * Returns: The filtered upstream JSON response or a structured local error.
 * Errors: Network and invalid upstream responses are returned as structured errors.
 */
async function relay(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const target = path.join("/");
  const method = request.method as keyof typeof ROUTES;
  const localError = (code: "ORIGIN_NOT_ALLOWED" | "NOT_FOUND" | "PROVIDER_UNAVAILABLE" | "VALIDATION_FAILED", message: string) => {
    const error = buildApiError(code, message, crypto.randomUUID());
    return NextResponse.json(error.body, { status: error.status, headers: { "Cache-Control": "no-store" } });
  };
  if (!ROUTES[method]?.test(target)) return localError("NOT_FOUND", "This operation is unavailable.");
  let upstream: URL;
  let origin: string;
  try {
    origin = parseCheckoutOrigin(process.env.PAYBLO_V2_WEB_ORIGIN ?? "");
    upstream = new URL(process.env.PAYBLO_V2_API_ORIGIN ?? "");
    const loopbackHttp = origin.startsWith("http://localhost") && upstream.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(upstream.hostname);
    if ((upstream.protocol !== "https:" && !loopbackHttp) || upstream.username || upstream.password ||
        upstream.pathname !== "/" || upstream.search || upstream.hash) throw new Error("Invalid API origin");
  } catch {
    return localError("PROVIDER_UNAVAILABLE", "The payment service is not configured.");
  }
  const incomingOrigin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" ||
      ((method !== "GET" || incomingOrigin !== null) && incomingOrigin !== origin)) {
    return localError("ORIGIN_NOT_ALLOWED", "Return to the Payblo checkout before continuing.");
  }
  const headers = new Headers({ Accept: request.headers.get("accept") ?? "application/json" });
  const proxyToken = process.env.PAYBLO_V2_PROXY_TOKEN?.trim();
  if (process.env.NODE_ENV === "production" && (!proxyToken || proxyToken.length < 32)) {
    return localError("PROVIDER_UNAVAILABLE", "The payment service is not configured.");
  }
  if (proxyToken) {
    headers.set("X-Payblo-Proxy-Token", proxyToken);
    const clientIp = trustedClientIp(request.headers, process.env);
    if (clientIp) headers.set("X-Payblo-Client-IP", clientIp);
  }
  const merchant = target.startsWith("merchant/");
  const tokenName = merchant ? MERCHANT_TOKEN : WALLET_TOKEN;
  const signIn = target === "auth/sessions" || target === "merchant/sessions" || target === "merchant/wallet-sessions";
  const publicRoute = signIn || target === "auth/challenges" || target === "merchant/wallet-challenges" || target.startsWith("payment-requests/by-reference/");
  const cookieToken = (name: string) => request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{43})(?=;|$)`))?.[1];
  const token = cookieToken(tokenName);
  if (!publicRoute && token) headers.set("Authorization", `Bearer ${token}`);
  // M6.7-C: Core accepts a wallet-opened business session only together with the same wallet's live personal session,
  // taken here from this proxy's own HttpOnly cookie (never from a client header or a wallet address).
  const walletToken = merchant && !publicRoute ? cookieToken(WALLET_TOKEN) : undefined;
  if (walletToken) headers.set("X-Payblo-Wallet-Session", walletToken);
  if (incomingOrigin !== null) headers.set("Origin", incomingOrigin);
  const key = request.headers.get("idempotency-key");
  if (key) headers.set("Idempotency-Key", key);
  let body: string | undefined;
  if (method === "POST") {
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
      return localError("VALIDATION_FAILED", "Expected a JSON request.");
    }
    const reader = request.body?.getReader();
    if (!reader) return localError("VALIDATION_FAILED", "Expected a JSON body.");
    const decoder = new TextDecoder();
    let size = 0;
    body = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16_384) {
          await reader.cancel();
          return localError("VALIDATION_FAILED", "Request is too large.");
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } catch {
      return localError("VALIDATION_FAILED", "The request body could not be read.");
    }
    headers.set("Content-Type", request.headers.get("content-type")!);
  }
  try {
    const destination = new URL(`/v2/${target}`, upstream);
    if (method === "GET" && target === "payment-requests") destination.search = new URL(request.url).search;
    if (method === "GET" && (target === "payment-intents" || target === "lending/repayments" || target === "activity")) {
      const query = new URL(request.url).searchParams;
      const allow = target === "payment-intents" ? ["kind", "state", "cursor", "limit"]
        : target === "activity" ? ["direction", "cursor", "limit"] : ["vaultId", "positionId", "active"];
      for (const parameter of allow) {
        const value = query.get(parameter);
        if (value !== null) destination.searchParams.set(parameter, value);
      }
    }
    if (method === "GET" && target.startsWith("remittance/corridors/")) {
      const preference = new URL(request.url).searchParams.get("preference");
      if (preference !== null && preference !== "LOWEST_COST" && preference !== "FASTEST") {
        return localError("VALIDATION_FAILED", "Choose a supported delivery preference.");
      }
      if (preference) destination.searchParams.set("preference", preference);
    }
    if (method === "GET" && target === "remittance/delivery-methods") {
      const query = new URL(request.url).searchParams;
      // Exactly the registration corridors Payblo supports: US/USD ACH and (Core 026) IN/INR bank accounts.
      const corridor = recipientCorridorOf(query.get("country"), query.get("currency"));
      if (corridor === null) return localError("VALIDATION_FAILED", "Choose a supported registration corridor.");
      destination.searchParams.set("country", RECIPIENT_CORRIDORS[corridor].country);
      destination.searchParams.set("currency", RECIPIENT_CORRIDORS[corridor].currency);
    }
    // Versioned long-poll (status reads only): forward exactly the two bounded parameters, and wait for the hold.
    const held = method === "GET" && LONG_POLL.test(target) ? longPollOf(new URL(request.url).searchParams, process.env.PAYBLO_V2_LONG_POLL) : null;
    if (held) destination.search = `?afterVersion=${held.afterVersion}&waitMs=${held.waitMs}`;
    // A held read ends with its viewer: navigation or a hidden tab aborts the browser request, which releases the
    // API's hold and this function's in-flight request (on Fluid compute, memory is billed while any is in flight).
    const deadline = AbortSignal.timeout(20_000 + (held?.waitMs ?? 0));
    const signal = held || target.startsWith("remittance/") ? AbortSignal.any([request.signal, deadline]) : deadline;
    const response = await fetch(destination, {
      method, headers, body, cache: "no-store", redirect: "error", signal,
    });
    const outgoing = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    for (const name of ["X-Trace-Id", "Retry-After", "Idempotent-Replayed"]) {
      const value = response.headers.get(name);
      if (value) outgoing.set(name, value);
    }
    const options = { path: "/api/payblo-v2", httpOnly: true, secure: origin.startsWith("https:"), sameSite: "strict" as const };
    if (response.status === 204) {
      const result = new NextResponse(null, { status: 204, headers: outgoing });
      if (method === "DELETE") result.cookies.set(tokenName, "", { ...options, maxAge: 0 });
      return result;
    }
    const data: unknown = await response.json();
    if (signIn && response.ok) {
      const payload = data as Record<string, unknown>;
      const session = merchant ? parseMerchantSessionView(payload.session) : readSessionView(payload.session);
      const result = NextResponse.json(session, { status: response.status, headers: outgoing });
      if (typeof payload.sessionToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(payload.sessionToken)) throw new Error("Invalid session token");
      result.cookies.set(tokenName, payload.sessionToken,
        { ...options, expires: new Date(session.expiresAt) });
      return result;
    }
    let projection = data;
    if (response.ok && (target === "remittances" || target.startsWith("remittances/"))) {
      projection = target === "remittances" && method === "GET" ? readRemittances(data) : readRemittance(data);
    } else if (response.ok && target === "remittance/delivery-methods") {
      const asked = new URL(request.url).searchParams;
      projection = readDeliveryMethods(data, recipientCorridorOf(asked.get("country"), asked.get("currency")) ?? "US-USD");
    } else if (response.ok && target.startsWith("remittance/beneficiary-registrations")) {
      projection = target.endsWith("/submit") ? readBeneficiaryResult(data) : readBeneficiaryRegistration(data);
    } else if (response.ok && target === "remittance/recipients") {
      projection = method === "POST" ? readBankRecipient(data) : readBankRecipients(data);
    } else if (response.ok && target.startsWith("remittance/recipients/")) {
      projection = target.endsWith("/eligibility") ? readBankEligibility(data) : readBankRecipient(data);
    } else if (response.ok && target === "lending/repayments") {
      projection = readRepaymentList(data);
    } else if (response.ok && target.startsWith("merchant/invoices")) {
      if (target.endsWith("/settlement-receipt")) {
        projection = readBankReceipt(data);
      } else if (target === "merchant/invoices" && method === "GET") {
        projection = readBankInvoices(data);
      } else if (target.endsWith("/reconciliation")) {
        const { status, collection, authoritativeAttempt, attempts, observedTransfers } = parseMerchantReconciliation(data);
        projection = { request: { ...status, collection }, authoritativeAttempt, attempts, observedTransfers };
      } else if (target.endsWith("/resolve")) {
        projection = { resolvedAt: (data as { resolvedAt?: unknown })?.resolvedAt };
      } else {
        projection = readBankInvoice(data);
      }
    } else if (!response.ok && /^remittance\/(?:beneficiary-registrations|delivery-methods|recipients)/u.test(target)) {
      const code = (data as { error?: { code?: string } })?.error?.code;
      projection = { error: {
        code: typeof code === "string" && /^[A-Z_]{1,60}$/u.test(code) ? code : "PROVIDER_UNAVAILABLE",
        message: "The sandbox recipient request could not be completed.",
        traceId: outgoing.get("X-Trace-Id") ?? crypto.randomUUID(), retryable: response.status === 429 || response.status >= 500,
        field: null, details: null,
      } };
    } else if (merchant && !response.ok) {
      // Merchant endpoints never echo the access token or provider data, including on upstream errors.
      const code = (data as { error?: { code?: string } })?.error?.code;
      const messages: Record<string, string> = {
        UNAUTHENTICATED: "Sign in to your business again.",
        SESSION_EXPIRED: "Your business session ended. Sign in again.",
        FORBIDDEN: "This wallet is not linked to a Payblo business.",
        CHALLENGE_INVALID: "The business sign-in request expired. Start again.",
        WALLET_SIGNATURE_INVALID: "Payblo could not verify the wallet signature.",
        FIAT_PAYOUT_DISABLED: "USD payouts are paused, so new fiat payments are not being accepted.",
        VALIDATION_FAILED: "Check the merchant sign-in or invoice details.",
        BENEFICIARY_NOT_VERIFIED: "This merchant's payout setup requires review.",
        SETTLEMENT_UNAVAILABLE: "USD bank settlement is unavailable.",
        PAYMENT_CODE_UNAVAILABLE: "A payment code is unavailable. Try issuing this invoice again.",
      };
      projection = { error: {
        code: typeof code === "string" && /^[A-Z_]{1,60}$/.test(code) ? code : "PROVIDER_UNAVAILABLE",
        message: Object.hasOwn(messages, code ?? "") ? messages[code!] : "The merchant request could not be completed. Check invoice status.",
        traceId: outgoing.get("X-Trace-Id") ?? crypto.randomUUID(), retryable: response.status === 429 || response.status >= 500,
        field: null, details: null,
      } };
    }
    const result = NextResponse.json(projection, { status: response.status, headers: outgoing });
    if (response.status === 401 && (target === "auth/session" || merchant)) result.cookies.set(tokenName, "", { ...options, maxAge: 0 });
    return result;
  } catch {
    return localError("PROVIDER_UNAVAILABLE", "The payment service could not answer. Check status before trying again.");
  }
}

export { relay as GET, relay as POST, relay as DELETE };
