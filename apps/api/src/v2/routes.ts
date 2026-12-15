import { randomUUID } from "node:crypto";
import { inrExecutable } from "./settlement/inr.ts";
import { isIP } from "node:net";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  type PayerRecoveryView,
  WRAPPED_SOL_MINT,
  type PaymentLinkResolution,
  type VerifiedReceipt,
  V2ValidationError,
  NOMINAL_USD_CONVENTION,
  attemptCanStillLand,
  parseChallengeRequest,
  parseClientTimings,
  parseCreatePaymentIntent,
  parseCreatePaymentRequest,
  parseIdempotencyKey,
  parseActivityDirection,
  parseListPaymentIntentsQuery,
  parseListPaymentRequestsQuery,
  parseResolvePaymentCodeRequest,
  parsePaymentLink,
  parsePrepareRequest,
  parseQuoteRequest,
  parseResolvePaymentLinkRequest,
  parseSessionRequest,
  parseSolanaAddress,
  parseSubmitRequest,
  parseTransactionSignature,
  parseUuid,
  validationErrorResponse,
  buildApiError,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import { type SessionPrincipal, authenticateSession, createChallenge, createSession, revokeSession } from "./auth.ts";
import { type V2Context, V2Error, settlementAsset, sha256 } from "./context.ts";
import { type IdempotencyBinding, type IdempotencyReplay, type WalletIdempotencyScope, canonicalJson, runIdempotent } from "./idempotency.ts";
import { type AttemptRow, assertRequestPayable, associatedTokenAccount, bumpIntent, createIntent, intentHistory, intentView, latestAttempt, listActivity, listIntents, ownedIntent, readIntent } from "./intents.ts";
import { CLIENT_IP_HEADER, PROXY_TOKEN_HEADER, RateLimiter, proxyTokenChecker, routeGroup } from "./edge.ts";
import { resolveObservedTransfer } from "./observed.ts";
import { PaymentCodeGuard, resolvePaymentCode } from "./payment-codes.ts";
import { readClocks, recordClientTimings, recordMarksLater } from "./timings.ts";
import { runTraced, span } from "./trace.ts";
import { prepareTransaction, submitTransaction } from "./payments.ts";
import { quoteIntent } from "./quotes.ts";
import {
  type RequestRow,
  bumpRequest,
  cancelPaymentRequest,
  createPaymentRequest,
  listPaymentRequests,
  lockRequest,
  merchantStatus,
  publicRequestStatus,
  readPaymentRequest,
  reconciliationView,
} from "./requests.ts";
import { RpcUnavailableError } from "./solana/rpc.ts";
import { closedSignal, parseLongPoll } from "./long-poll.ts";
import { RAPYD_WEBHOOK_PATH, registerSettlementRoutes } from "./settlement/routes.ts";
import { evaluateCorridor, quoteRemittance } from "./remittance.ts";
import { createRecipient, listRecipients, parseCreateRecipient, readRecipient, recipientEligibility, revokeRecipient, updateRecipient } from "./remittance-recipients.ts";
import { discoverDeliveryMethods, readRegistration, startRegistration, submitRegistration } from "./beneficiary-registration.ts";
import { createRemittance, listRemittances, quoteForRecipient, readRemittance } from "./remittances.ts";
import { payoutExecutionOf } from "./settlement/status.ts";
import { listPositions, listRepayments, prepareRepay, repayStatus, submitRepay } from "./lending-positions.ts";

/**
 * The /v2 HTTP API. Every handler parses with the shared strict parsers,
 * authorises by ownership, and maps failures to the shared error catalogue.
 */

declare module "fastify" {
  interface FastifyRequest {
    v2TraceId?: string;
  }
}

/**
 * Registers the v2 routes and error handling on a Fastify instance.
 *
 * Inputs:
 *   app - Fastify instance (dedicated to v2).
 *   ctx - Service context.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
/** Probe paths: exempt from the proxy token and rate limits. */
const HEALTH_PATHS = new Set(["/healthz", "/readyz", "/v2/healthz", "/v2/readyz"]);

/** A positive integer path parameter. */
function positiveInt(value: string, name: string): number {
  if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > 2 ** 32 - 1) throw new V2Error("VALIDATION_FAILED", `${name} must be a positive integer.`);
  return Number(value);
}

export function registerV2Routes(app: FastifyInstance, ctx: V2Context): void {
  const proxyOk = proxyTokenChecker(ctx.config.proxyToken ?? null);
  const proxyRequired = (ctx.config.proxyToken ?? null) !== null;
  const limiter = ctx.config.rateLimits == null ? null : new RateLimiter(ctx.config.rateLimits);
  const codeGuard = new PaymentCodeGuard();
  // The reported address is trusted only from the authenticated proxy, and only when it is an IP literal.
  const clientOf = (request: FastifyRequest): string => {
    const reported = request.headers[CLIENT_IP_HEADER];
    return proxyRequired && typeof reported === "string" && isIP(reported) !== 0 ? reported : request.ip;
  };
  app.addHook("onRequest", async (request, reply) => {
    request.v2TraceId = randomUUID();
    reply.header("X-Trace-Id", request.v2TraceId);
    reply.header("Cache-Control", "no-store");
    const path = request.url.split("?")[0]!;
    if (HEALTH_PATHS.has(path)) return;
    // Rapyd calls this path directly; it is authenticated by Rapyd's signature instead of the proxy token, and still rate-limited.
    const providerCallback = request.method === "POST" && path === RAPYD_WEBHOOK_PATH;
    if (!providerCallback && !proxyOk(request.headers[PROXY_TOKEN_HEADER])) {
      const response = buildApiError("ORIGIN_NOT_ALLOWED", "This request did not come through the Payblo app.", request.v2TraceId);
      return reply.status(response.status).send(response.body);
    }
    if (limiter !== null) {
      if (!limiter.allow(clientOf(request), routeGroup(request.method, path), Date.now())) {
        const response = buildApiError("RATE_LIMITED", "Too many requests. Wait a minute and try again.", request.v2TraceId);
        reply.header("Retry-After", "60");
        return reply.status(response.status).send(response.body);
      }
    }
  });
  app.setErrorHandler((error, request, reply) => {
    const traceId = request.v2TraceId ?? "unknown";
    if (error instanceof V2Error) {
      const response = error.toResponse(traceId);
      if (error.code === "RATE_LIMITED" || error.code === "OUTCOME_PENDING") reply.header("Retry-After", "30");
      if (error.details?.kind === "RETRY_AFTER") reply.header("Retry-After", String(error.details.retryAfterSeconds));
      return reply.status(response.status).send(response.body);
    }
    if (error instanceof V2ValidationError) {
      const response = validationErrorResponse(error, traceId);
      return reply.status(response.status).send(response.body);
    }
    if (error instanceof RpcUnavailableError) {
      // Sanitized: category, method, endpoint label, HTTP status and JSON-RPC code only.
      request.log.warn({ traceId, rpc: error.toLog() }, "v2 rpc unavailable");
      const response = buildApiError("RPC_UNAVAILABLE", "Solana is not answering right now. Try again.", traceId);
      return reply.status(response.status).send(response.body);
    }
    if ((error as { statusCode?: number }).statusCode === 400) {
      const response = buildApiError("VALIDATION_FAILED", "The request body is not valid JSON.", traceId);
      return reply.status(response.status).send(response.body);
    }
    request.log.error({ err: error, traceId }, "v2 request failed");
    const response = buildApiError("INTERNAL_ERROR", "Something went wrong. Try again.", traceId);
    return reply.status(response.status).send(response.body);
  });

  app.setNotFoundHandler((request, reply) => {
    const response = buildApiError("NOT_FOUND", "This endpoint is not available.", request.v2TraceId ?? "unknown");
    return reply.status(response.status).send(response.body);
  });

  const session = async (request: FastifyRequest): Promise<SessionPrincipal> => {
    const header = request.headers.authorization ?? "";
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
    if (match === null) throw new V2Error("UNAUTHENTICATED", "Sign in to continue.");
    return authenticateSession(ctx, match[1]!);
  };
  const mutating = async (request: FastifyRequest): Promise<SessionPrincipal> => {
    if (request.headers.origin !== ctx.config.webOrigin) throw new V2Error("ORIGIN_NOT_ALLOWED", "This request did not come from the Payblo app.");
    return session(request);
  };
  const idempotent = async (
    request: FastifyRequest, reply: FastifyReply, principal: SessionPrincipal, operation: WalletIdempotencyScope["operation"], body: unknown,
    work: (binding: IdempotencyBinding) => Promise<{ status: number; body: unknown }>, replay?: IdempotencyReplay,
  ) => {
    let key: string;
    try {
      key = parseIdempotencyKey(request.headers["idempotency-key"]);
    } catch {
      throw new V2Error("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header.");
    }
    const result = await runIdempotent(ctx, { walletAddress: principal.walletAddress, cluster: principal.cluster, operation, key }, body, work, replay);
    if (result.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(result.status).send(result.body);
  };
  const id = (value: unknown, path: string) => parseUuid(value, path);

  // Platform probes. Liveness says the process serves HTTP; readiness also
  // needs the database. Neither calls an RPC endpoint, so an RPC outage does
  // not restart the service, and neither reveals configuration.
  // The root paths keep a platform's existing probe settings valid.
  const ready = async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      await ctx.pool.query("SELECT 1");
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "unavailable" });
    }
  };
  for (const path of ["/v2/healthz", "/healthz"]) app.get(path, async () => ({ status: "ok" }));
  for (const path of ["/v2/readyz", "/readyz"]) app.get(path, ready);

  // Authentication
  app.post("/v2/auth/challenges", async (request, reply) => reply.status(201).send(await createChallenge(ctx, parseChallengeRequest(request.body))));
  app.post("/v2/auth/sessions", async (request, reply) => reply.status(201).send(await createSession(ctx, parseSessionRequest(request.body))));
  app.get("/v2/auth/session", async (request) => {
    const principal = await session(request);
    const row = (await ctx.pool.query(`SELECT created_at, expires_at FROM v2_sessions WHERE session_id = $1`, [principal.sessionId])).rows[0];
    return { sessionId: principal.sessionId, walletAddress: principal.walletAddress, cluster: principal.cluster,
      createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), scope: "READ_AND_PREPARE" };
  });
  app.delete("/v2/auth/session", async (request, reply) => {
    await revokeSession(ctx, await mutating(request));
    return reply.status(204).send();
  });

  // Payment requests
  app.post("/v2/payment-requests", async (request, reply) => {
    const principal = await mutating(request);
    const body = parseCreatePaymentRequest(request.body);
    return idempotent(request, reply, principal, "CREATE_REQUEST", body, async (binding) => ({ status: 201, body: await createPaymentRequest(ctx, principal, body, binding) }),
      async (requestId) => ({ status: 201, body: await readPaymentRequest(ctx, principal, requestId) }));
  });
  app.get("/v2/payment-requests", async (request) =>
    listPaymentRequests(ctx, await session(request), parseListPaymentRequestsQuery(request.query)));
  app.get<{ Params: { requestId: string } }>("/v2/payment-requests/:requestId", async (request) =>
    readPaymentRequest(ctx, await session(request), id(request.params.requestId, "requestId")));
  app.post<{ Params: { requestId: string } }>("/v2/payment-requests/:requestId/cancel", async (request, reply) => {
    const principal = await mutating(request);
    const requestId = id(request.params.requestId, "requestId");
    return idempotent(request, reply, principal, "CANCEL_REQUEST", { requestId }, async () => ({ status: 200, body: await cancelPaymentRequest(ctx, principal, requestId) }));
  });
  app.get<{ Params: { requestId: string } }>("/v2/payment-requests/:requestId/reconciliation", async (request) =>
    reconciliationView(ctx, await session(request), id(request.params.requestId, "requestId")));
  app.post<{ Params: { requestId: string; signature: string } }>("/v2/payment-requests/:requestId/observed-transfers/:signature/resolve", async (request, reply) => {
    const principal = await mutating(request);
    const requestId = id(request.params.requestId, "requestId");
    const signature = parseTransactionSignature(request.params.signature, "signature");
    return idempotent(request, reply, principal, "RESOLVE_OBSERVED_TRANSFER", { requestId, signature },
      async () => ({ status: 200, body: await resolveObservedTransfer(ctx, principal, requestId, signature) }));
  });
  app.get<{ Params: { reference: string } }>("/v2/payment-requests/by-reference/:reference/status", async (request, reply) => {
    reply.header("Cache-Control", "no-cache");
    const reference = parseSolanaAddress(request.params.reference, "reference");
    const read = () => publicRequestStatus(ctx, reference);
    const params = parseLongPoll(request.query);
    if (params === null || ctx.statusNotifier == null) return read();
    const subject = (await ctx.pool.query<{ request_id: string }>(`SELECT request_id FROM v2_payment_requests WHERE reference = $1`, [reference])).rows[0];
    if (subject === undefined) return read();
    return ctx.statusNotifier.hold(`request:${subject.request_id}`, params, read, (view) => view.statusVersion, closedSignal(reply));
  });

  // Six-digit payment codes: lookup only. The client then opens checkoutUrl; nothing is paid here.
  app.post("/v2/payment-codes/resolve", async (request) => {
    const principal = await mutating(request);
    return resolvePaymentCode(ctx, codeGuard, principal, clientOf(request), parseResolvePaymentCodeRequest(request.body), performance.now());
  });

  // Scanned links
  app.post("/v2/payment-links/resolve", async (request) => {
    const principal = await mutating(request);
    return resolvePaymentLink(ctx, principal, parseResolvePaymentLinkRequest(request.body).url);
  });

  // Payment intents
  app.post("/v2/payment-intents", async (request, reply) => {
    const principal = await mutating(request);
    const body = parseCreatePaymentIntent(request.body);
    const key = String(request.headers["idempotency-key"] ?? "");
    return idempotent(request, reply, principal, "CREATE_INTENT", body, async () => ({ status: 201, body: await createIntent(ctx, principal, body, key) }));
  });
  // The documented activity list (docs/v2/API.md): signed payments sent and received, for recovery on any device.
  app.get<{ Querystring: Record<string, string> }>("/v2/activity", async (request) => {
    const principal = await session(request);
    const q = request.query ?? {};
    for (const key of Object.keys(q)) if (!["direction", "cursor", "limit"].includes(key)) throw new V2ValidationError(key, "is not a supported query parameter");
    const page = parseListPaymentIntentsQuery({ ...(q.cursor === undefined ? {} : { cursor: q.cursor }), ...(q.limit === undefined ? {} : { limit: q.limit }) });
    return listActivity(ctx, principal, { direction: parseActivityDirection(q.direction), cursor: page.cursor, limit: page.limit });
  });
  // The payer's authoritative activity and an intent's status history, for recovery on any device (M6.4).
  app.get("/v2/payment-intents", async (request) =>
    listIntents(ctx, await session(request), parseListPaymentIntentsQuery(request.query)));
  app.get<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/events", async (request) =>
    intentHistory(ctx, await session(request), id(request.params.intentId, "intentId")));
  app.get<{ Params: { reference: string } }>("/v2/payment-intents/by-reference/:reference", async (request) =>
    recoverPayerPayment(ctx, await session(request), parseSolanaAddress(request.params.reference, "reference")));
  app.get<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId", async (request, reply) => {
    const principal = await session(request);
    const intentId = id(request.params.intentId, "intentId");
    const read = () => readIntent(ctx, principal, intentId);
    const params = parseLongPoll(request.query);
    if (params === null || ctx.statusNotifier == null) return read();
    return ctx.statusNotifier.hold(`intent:${intentId}`, params, read, (view) => view.version, closedSignal(reply));
  });
  app.post<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/quotes", async (request) => (await runTraced(async (trace) => {
    const principal = await span("auth.session", () => mutating(request));
    const intentId = id(request.params.intentId, "intentId");
    const requested = readClocks(ctx);
    const set = await span("quote.total", () => quoteIntent(ctx, principal, intentId, parseQuoteRequest(request.body ?? {})));
    const returned = readClocks(ctx);
    recordMarksLater(ctx.pool, [
      { intentId, cluster: principal.cluster, stage: "QUOTE_REQUESTED", reading: requested, quality: "OBSERVED" },
      { intentId, cluster: principal.cluster, stage: "QUOTE_RETURNED", reading: returned, quality: "OBSERVED", detail: trace.summary() },
    ]);
    return set;
  })).result);
  app.post<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/prepare", async (request, reply) => (await runTraced(async (trace) => {
    const principal = await span("auth.session", () => mutating(request));
    const intentId = id(request.params.intentId, "intentId");
    const body = parsePrepareRequest(request.body);
    return idempotent(request, reply, principal, "PREPARE", { intentId, ...body }, async () => {
      const requested = readClocks(ctx);
      const prepared = await span("prepare.total", () => prepareTransaction(ctx, principal, intentId, body));
      const returned = readClocks(ctx);
      const attemptId = (prepared as { preparedTransactionId: string }).preparedTransactionId;
      recordMarksLater(ctx.pool, [
        { intentId, cluster: principal.cluster, attemptId, stage: "PREPARE_REQUESTED", reading: requested, quality: "OBSERVED" },
        { intentId, cluster: principal.cluster, attemptId, stage: "PREPARE_RETURNED", reading: returned, quality: "OBSERVED", detail: trace.summary() },
      ]);
      return { status: 201, body: prepared };
    });
  })).result);
  app.post<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/submit", async (request, reply) => {
    // Read before anything else, so SUBMIT_RECEIVED is the arrival of the signed request.
    const received = readClocks(ctx);
    return (await runTraced(async () => {
      const principal = await span("auth.session", () => mutating(request));
      const intentId = id(request.params.intentId, "intentId");
      const body = parseSubmitRequest(request.body);
      return idempotent(request, reply, principal, "SUBMIT", { intentId, preparedTransactionId: body.preparedTransactionId, signedTransaction: body.signedTransaction },
        async () => ({ status: 202, body: await span("submit.total", () => submitTransaction(ctx, principal, intentId, body.preparedTransactionId, body.signedBytes, received)) }));
    })).result;
  });
  app.post<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/client-timings", async (request, reply) => {
    const principal = await mutating(request);
    await recordClientTimings(ctx, principal, id(request.params.intentId, "intentId"), parseClientTimings(request.body));
    return reply.status(204).send();
  });
  app.post<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/cancel", async (request, reply) => {
    const principal = await mutating(request);
    const intentId = id(request.params.intentId, "intentId");
    return idempotent(request, reply, principal, "CANCEL_INTENT", { intentId }, async () => ({ status: 200, body: await cancelIntent(ctx, principal, intentId) }));
  });
  app.get<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/receipt", async (request) => {
    const principal = await session(request);
    const receipts = await receiptsFor(ctx, principal, id(request.params.intentId, "intentId"));
    const active = receipts.find((r) => r.status === "ACTIVE");
    if (active === undefined) throw new V2Error("NOT_FOUND", "There is no verified receipt for this payment yet.");
    return active;
  });
  app.get<{ Params: { intentId: string } }>("/v2/payment-intents/:intentId/receipts", async (request) => {
    const principal = await session(request);
    const intentId = id(request.params.intentId, "intentId");
    return { intentId, items: await receiptsFor(ctx, principal, intentId) };
  });

  // USD bank sandbox settlement: merchant sessions, invoices, receipts and provider callbacks.
  registerSettlementRoutes(app, ctx);

  // Remittance (P0-5): corridor evaluation and quotes. Signed-in customers only; read-only, nothing reserved.
  app.get<{ Params: { country: string; currency: string }; Querystring: { preference?: string } }>("/v2/remittance/corridors/:country/:currency", async (request) => {
    await session(request);
    const preference = request.query.preference === "FASTEST" ? "FASTEST" : "LOWEST_COST";
    if (!/^[A-Za-z]{2}$/.test(request.params.country) || !/^[A-Za-z]{3}$/.test(request.params.currency)) throw new V2Error("VALIDATION_FAILED", "Use an ISO country and currency.", null, "corridor");
    return evaluateCorridor(ctx, { country: request.params.country, currency: request.params.currency, preference });
  });
  app.post<{ Body: { country?: unknown; currency?: unknown; recipientMinor?: unknown; recipientId?: unknown } }>("/v2/remittance/quotes", async (request) => {
    const principal = await session(request);
    const body = request.body ?? {};
    if (typeof body.country !== "string" || typeof body.currency !== "string" || typeof body.recipientMinor !== "string" ||
        !/^[A-Za-z]{2}$/.test(body.country) || !/^[A-Za-z]{3}$/.test(body.currency)) {
      throw new V2Error("VALIDATION_FAILED", "country, currency and recipientMinor (string) are required.", null, "body");
    }
    if (body.recipientId === undefined) return quoteRemittance(ctx, { country: body.country, currency: body.currency, recipientMinor: body.recipientMinor });
    // A quote for a saved recipient (M6.1-B): owner- and corridor-checked; executable (stored with an id and expiry)
    // only when the recipient is verified and remittance payouts are enabled in Sandbox.
    return quoteForRecipient(ctx, principal, { country: body.country, currency: body.currency, recipientMinor: body.recipientMinor,
      recipientId: id(body.recipientId, "recipientId") });
  });

  // Sender-owned recipients (M6.3): persistent, owner-scoped, masked; off unless enabled with a qualified provider.
  // One-step create (M6.3 shape): a durable beneficiary registration (M6.2.2) started and submitted under the caller's
  // Idempotency-Key. Idempotency lives in the registration record, so no bank-derived value enters the generic records.
  app.post("/v2/remittance/recipients", async (request, reply) => {
    const principal = await mutating(request);
    const key = String(request.headers["idempotency-key"] ?? "");
    if (key.length < 8 || key.length > 128) throw new V2Error("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key of 8 to 128 characters.");
    const parsed = parseCreateRecipient(request.body);
    reply.status(201);
    return createRecipient(ctx, principal, parsed, key);
  });
  // Beneficiary registration (M6.2.2): discover methods, start (required fields), submit, read.
  app.get<{ Querystring: { country?: string; currency?: string } }>("/v2/remittance/delivery-methods", async (request) => {
    await session(request);
    return discoverDeliveryMethods(ctx, request.query ?? {});
  });
  app.post("/v2/remittance/beneficiary-registrations", async (request, reply) => {
    const principal = await mutating(request);
    reply.status(201);
    return startRegistration(ctx, principal, request.body);
  });
  app.get<{ Params: { registrationId: string } }>("/v2/remittance/beneficiary-registrations/:registrationId", async (request) =>
    readRegistration(ctx, await session(request), id(request.params.registrationId, "registrationId")));
  app.post<{ Params: { registrationId: string } }>("/v2/remittance/beneficiary-registrations/:registrationId/submit", async (request, reply) => {
    const principal = await mutating(request);
    const key = String(request.headers["idempotency-key"] ?? "");
    const result = await submitRegistration(ctx, principal, id(request.params.registrationId, "registrationId"), request.body, key);
    reply.status(201);
    return result;
  });
  app.get<{ Querystring: { includeRevoked?: string } }>("/v2/remittance/recipients", async (request) =>
    listRecipients(ctx, await session(request), request.query?.includeRevoked === "true"));
  app.get<{ Params: { recipientId: string } }>("/v2/remittance/recipients/:recipientId", async (request) =>
    readRecipient(ctx, await session(request), id(request.params.recipientId, "recipientId")));
  app.post<{ Params: { recipientId: string } }>("/v2/remittance/recipients/:recipientId/update", async (request, reply) => {
    const principal = await mutating(request);
    const recipientId = id(request.params.recipientId, "recipientId");
    return idempotent(request, reply, principal, "UPDATE_RECIPIENT", { recipientId, body: request.body ?? null },
      async () => ({ status: 200, body: await updateRecipient(ctx, principal, recipientId, request.body) }));
  });
  app.post<{ Params: { recipientId: string }; Body: { erase?: unknown } }>("/v2/remittance/recipients/:recipientId/revoke", async (request, reply) => {
    const principal = await mutating(request);
    const recipientId = id(request.params.recipientId, "recipientId");
    const erase = (request.body ?? {}).erase === true;
    return idempotent(request, reply, principal, "REVOKE_RECIPIENT", { recipientId, erase },
      async () => ({ status: 200, body: await revokeRecipient(ctx, principal, recipientId, erase) }));
  });
  app.get<{ Params: { recipientId: string } }>("/v2/remittance/recipients/:recipientId/eligibility", async (request) =>
    recipientEligibility(ctx, await session(request), id(request.params.recipientId, "recipientId")));
  // Remittance history and status: the payer's REMITTANCE intents (authoritative; none can be created while remittance
  // intents answer FIAT_PAYOUT_DISABLED). Each item's status is GET /v2/payment-intents/:intentId.
  // Remittances to saved recipients (M6.1-B): bind an executable quote, then fund the returned request (reference) with a
  // REMITTANCE intent from the same wallet. History and status come from the obligations, scoped to the sender.
  app.post<{ Body: { quoteId?: unknown } }>("/v2/remittances", async (request, reply) => {
    const principal = await mutating(request);
    const quoteId = id((request.body ?? {}).quoteId, "quoteId");
    return idempotent(request, reply, principal, "CREATE_REMITTANCE", { quoteId },
      async (binding) => ({ status: 201, body: await createRemittance(ctx, principal, quoteId, binding) }),
      async (remittanceId) => ({ status: 201, body: await readRemittance(ctx, principal, remittanceId) }));
  });
  app.get("/v2/remittances", async (request) => listRemittances(ctx, await session(request)));
  app.get<{ Params: { remittanceId: string } }>("/v2/remittances/:remittanceId", async (request) =>
    readRemittance(ctx, await session(request), id(request.params.remittanceId, "remittanceId")));

  // Balances
  // Borrow-to-spend positions: listing, repayment and collateral withdrawal. Only while lending is enabled.
  app.get("/v2/lending/positions", async (request) => ({ items: await listPositions(ctx, await session(request)) }));
  app.post<{ Params: { vaultId: string; positionId: string } }>("/v2/lending/positions/:vaultId/:positionId/repay", async (request, reply) => {
    const principal = await mutating(request);
    const vaultId = positiveInt(request.params.vaultId, "vaultId");
    const positionId = positiveInt(request.params.positionId, "positionId");
    return idempotent(request, reply, principal, "LEND_REPAY_PREPARE", { vaultId, positionId },
      async () => ({ status: 201, body: await prepareRepay(ctx, principal, vaultId, positionId) }));
  });
  app.post<{ Params: { operationId: string } }>("/v2/lending/repayments/:operationId/submit", async (request, reply) => {
    const principal = await mutating(request);
    const operationId = id(request.params.operationId, "operationId");
    const body = parseSubmitRequest({ ...(request.body as object), preparedTransactionId: operationId });
    return idempotent(request, reply, principal, "LEND_REPAY_SUBMIT", { operationId, signedTransaction: body.signedTransaction },
      async () => ({ status: 202, body: await submitRepay(ctx, principal, operationId, body.signedBytes) }));
  });
  app.get<{ Params: { operationId: string } }>("/v2/lending/repayments/:operationId", async (request) =>
    repayStatus(ctx, await session(request), id(request.params.operationId, "operationId")));
  // The wallet's repayments for recovery on any device (M6.4): ?vaultId=&positionId=&active=true for the open one.
  app.get<{ Querystring: { vaultId?: string; positionId?: string; active?: string } }>("/v2/lending/repayments", async (request) => {
    const principal = await session(request);
    const q = request.query ?? {};
    if (q.active !== undefined && q.active !== "true" && q.active !== "false") throw new V2ValidationError("active", "must be true or false");
    return listRepayments(ctx, principal, {
      ...(q.vaultId === undefined ? {} : { vaultId: positiveInt(q.vaultId, "vaultId") }),
      ...(q.positionId === undefined ? {} : { positionId: positiveInt(q.positionId, "positionId") }),
      active: q.active === "true",
    });
  });
  // Feature availability for the signed-in session's cluster (M6.7): what this server will execute right now, so the
  // app never infers a capability. Switches only; no configuration values, addresses or credentials.
  app.get("/v2/features", async (request) => {
    const principal = await session(request);
    const settlement = ctx.settlement ?? null;
    return {
      cluster: principal.cluster,
      payments: { direct: true, sponsoredFees: ctx.feePayer !== null, paymentCodes: true, longPoll: ctx.statusNotifier != null },
      funding: { solConversion: ctx.conversion?.enabled === true, borrowToPay: ctx.lending?.enabled === true, smartFundingAdvisor: ctx.smartFunding?.enabled === true },
      usdBankSettlement: settlement === null
        ? { available: false, environment: null, payoutExecution: false, sandboxCompletion: false, acceptingCollections: false, heldCollectionTest: false }
        : { available: true, environment: "SANDBOX", payoutExecution: settlement.config.payoutExecution, sandboxCompletion: settlement.config.sandboxCompletion,
          // M6.7 §C: whether a new collection is accepted at all (refused while payouts are paused unless a held test is authorized).
          acceptingCollections: settlement.config.payoutExecution || settlement.config.heldCollection === "AUTHORIZED_HELD_TEST",
          heldCollectionTest: !settlement.config.payoutExecution && settlement.config.heldCollection === "AUTHORIZED_HELD_TEST" },
      remittance: { corridors: true, savedRecipients: ctx.recipients?.enabled === true && ctx.recipients.provider !== null,
        // M6.2.2: registration establishes the provider accepted the details' format; never account ownership.
        beneficiaryRegistration: { available: ctx.recipients?.enabled === true && ctx.recipients.provider !== null, accountOwnershipVerification: false },
        sandboxPayoutsToRecipients: settlement !== null && settlement.config.remittancePayouts === true, executable: false, liveDelivery: false,
        // 026: INR to a saved Indian bank recipient (Sandbox only; additive field, older clients ignore it).
        inrSandbox: settlement !== null && inrExecutable(settlement.config.inr) && settlement.config.remittancePayouts === true },
      recovery: { activity: true, intentHistory: true, repayments: ctx.lending?.enabled === true },
    };
  });
  app.get("/v2/balances", async (request) => {
    const principal = await session(request);
    const asset = settlementAsset(principal.cluster);
    const ata = await associatedTokenAccount(principal.walletAddress, asset.mint);
    // M6.7 §B: the indicative USD price is display only and never delays the balance: it is read alongside the chain
    // reads and dropped (null) if it is not ready when they are. A chain read failure fails the request (5xx); it is
    // never reported as a zero balance. A missing token account is an authoritative zero.
    const price = ctx.prices.read(["usd-coin"], ctx.now()).then((map) => map.get("usd-coin")).catch(() => undefined);
    const [token, lamports] = await Promise.all([ctx.rpc.getTokenAccount(ata), ctx.rpc.getLamports(principal.walletAddress)]);
    const ready = await Promise.race([price, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]);
    const amount = token.exists && token.mint === asset.mint ? token.amount : 0n;
    return {
      cluster: principal.cluster, walletAddress: principal.walletAddress, slot: token.slot.toString(), observedAt: ctx.now().toISOString(),
      solLamports: lamports.lamports.toString(),
      tokens: [{ mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, tokenProgram: asset.tokenProgram, amountAtomic: amount.toString(),
        usableForFunding: true, accountExists: token.exists, indicativeUsd: ready === undefined || ready.stale ? null : usdOf(amount, asset.decimals, ready.usdPrice) }],
    };
  });
}

/**
 * Indicative USD value with 6 decimals, from integers only.
 *
 * Inputs:
 *   amount - Atomic amount.
 *   decimals - Asset decimals.
 *   price - Decimal price.
 *
 * Returns:
 *   Decimal string.
 *
 * Errors: None.
 */
function usdOf(amount: bigint, decimals: number, price: string): string {
  const [whole, fraction = ""] = price.split(".");
  const micros = (amount * BigInt(whole + fraction) * 1_000_000n) / (10n ** BigInt(decimals) * 10n ** BigInt(fraction.length));
  const text = micros.toString().padStart(7, "0");
  return `${text.slice(0, -6)}.${text.slice(-6)}`.replace(/\.?0+$/, "") || "0";
}

/**
 * Resolves a checkout link or Solana Pay URL to exact payment terms.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller.
 *   url - Scanned text.
 *
 * Returns:
 *   The resolution.
 *
 * Errors:
 *   V2Error UNSUPPORTED_PAYMENT_URL, CLUSTER_MISMATCH, NOT_FOUND and the REQUEST_* codes.
 */
async function resolvePaymentLink(ctx: V2Context, principal: SessionPrincipal, url: string): Promise<PaymentLinkResolution> {
  let link;
  try {
    link = parsePaymentLink(url, ctx.config.webOrigin);
  } catch (error) {
    throw new V2Error("UNSUPPORTED_PAYMENT_URL", error instanceof V2ValidationError ? `This code ${error.reason}.` : "This code cannot be paid.");
  }
  const references = link.kind === "PAYBLO_CHECKOUT" ? [link.reference] : link.transfer.references;
  if (link.kind === "SOLANA_PAY" && link.transfer.cluster !== principal.cluster) throw new V2Error("CLUSTER_MISMATCH", "This code is for another network.");
  const request = (await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE reference = ANY($1)`, [references])).rows[0] ?? null;
  if (request === null) {
    if (link.kind === "PAYBLO_CHECKOUT") throw new V2Error("NOT_FOUND", "This payment request does not exist.");
    const t = link.transfer;
    return { source: "EXTERNAL_SOLANA_PAY", cluster: t.cluster, recipientWallet: t.recipient, asset: t.asset, amountAtomic: t.amountAtomic,
      amountEditable: t.amountAtomic === null, label: t.label, message: t.message, externalReferences: t.references, request: null };
  }
  if (request.cluster !== principal.cluster) throw new V2Error("CLUSTER_MISMATCH", "This code is for another network.");
  if (link.kind === "SOLANA_PAY" && (link.transfer.recipient !== request.recipient_wallet ||
      (request.amount_atomic !== null && link.transfer.amountAtomic !== null && link.transfer.amountAtomic !== request.amount_atomic))) {
    throw new V2Error("UNSUPPORTED_PAYMENT_URL", "This code does not match the payment request it refers to.");
  }
  await assertRequestPayable(ctx, request);
  const client = await ctx.pool.connect();
  let payment;
  try {
    payment = (await merchantStatus(client, request, payoutExecutionOf(ctx))).payment;
  } finally {
    client.release();
  }
  return {
    source: "PAYBLO_REQUEST", cluster: request.cluster as never, recipientWallet: request.recipient_wallet as never,
    asset: settlementAsset(request.cluster as never), amountAtomic: request.amount_atomic as never, amountEditable: request.amount_atomic === null,
    label: request.label, message: request.message, externalReferences: [],
    request: {
      reference: request.reference as never, purpose: request.purpose, usage: request.usage, state: request.state, payment,
      statusVersion: Number(request.status_version), expiresAt: request.expires_at?.toISOString() as never ?? null,
      pricing: request.price_currency === null ? null : { currency: "USD", amountMinor: request.price_amount_minor as never, convention: NOMINAL_USD_CONVENTION },
    },
  };
}

/**
 * Cancels an intent whose attempts cannot land.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intentId - Intent id.
 *
 * Returns:
 *   The intent view.
 *
 * Errors:
 *   V2Error INVALID_STATE once signed; OUTCOME_PENDING while a customer-paid attempt awaits proof.
 */
async function cancelIntent(ctx: V2Context, principal: SessionPrincipal, intentId: string) {
  const now = ctx.now();
  const intent = await ownedIntent(ctx.pool, principal, intentId);
  const row = await withTransaction(ctx.pool, async (client) => {
    if (intent.payment_request_id !== null) await lockRequest(client, intent.payment_request_id);
    const locked = await ownedIntent(client, principal, intentId, true);
    if (locked.state === "CANCELLED") return locked;
    if (!["CREATED", "QUOTED", "READY"].includes(locked.state)) throw new V2Error("INVALID_STATE", "A signed payment cannot be cancelled.");
    const attempt: AttemptRow | null = await latestAttempt(client, intentId, true);
    if (attempt !== null && attempt.state === "PREPARED" && attempt.fee_payer_role === "PAYBLO") {
      await client.query(`UPDATE v2_transactions SET state = 'ABANDONED', non_inclusion_proof = $2, updated_at = $3 WHERE prepared_transaction_id = $1`,
        [attempt.prepared_transaction_id, JSON.stringify({ kind: "NEVER_COSIGNED", cancelled: true }), now]);
    } else if (attempt !== null && attemptCanStillLand(attempt.state, attempt.fee_payer_role)) {
      throw new V2Error("OUTCOME_PENDING", "An earlier attempt may still be sent by your wallet. Try again shortly.", { kind: "RETRY_AFTER", retryAfterSeconds: 30 });
    }
    const updated = await bumpIntent(client, intentId, now, { state: "CANCELLED" });
    if (intent.payment_request_id !== null) {
      const released = await client.query(`UPDATE v2_request_reservations SET state = 'RELEASED', release_reason = 'NOT_AUTHORISED', released_at = $2
        WHERE intent_id = $1 AND state = 'ACTIVE'`, [intentId, now]);
      if ((released.rowCount ?? 0) > 0) await bumpRequest(client, intent.payment_request_id, now);
    }
    return updated;
  });
  return intentView(ctx, row);
}

/**
 * The signed-in wallet's own payment for a request, for a fresh browser:
 * the intent holding the request's reservation if it is the caller's,
 * otherwise the caller's most recent intent for it, with its active receipt.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller (wallet session).
 *   reference - Request reference.
 *
 * Returns:
 *   The recovery view.
 *
 * Errors:
 *   V2Error NOT_FOUND - No such request on this cluster, or no payment by this wallet for it.
 */
async function recoverPayerPayment(ctx: V2Context, principal: SessionPrincipal, reference: string): Promise<PayerRecoveryView> {
  const found = await ctx.pool.query<{ intent_id: string }>(
    `SELECT i.intent_id FROM v2_payment_intents i
       JOIN v2_payment_requests r ON r.request_id = i.payment_request_id
       LEFT JOIN v2_request_reservations x ON x.intent_id = i.intent_id AND x.state IN ('ACTIVE', 'SETTLED')
      WHERE r.reference = $1 AND r.cluster = $2 AND i.cluster = $2 AND i.payer_wallet = $3
      ORDER BY (x.reservation_id IS NOT NULL) DESC, i.created_at DESC LIMIT 1`,
    [reference, principal.cluster, principal.walletAddress]);
  const intentId = found.rows[0]?.intent_id;
  if (intentId === undefined) throw new V2Error("NOT_FOUND", "This wallet has no payment for this request.");
  const intent = await intentView(ctx, await ownedIntent(ctx.pool, principal, intentId));
  const receipt = (await receiptsFor(ctx, principal, intentId)).find((r) => r.status === "ACTIVE") ?? null;
  return { reference: reference as never, intent, receipt };
}

/**
 * Every receipt of an intent, newest first, for the payer, the request owner, or the recipient of a direct wallet
 * transfer (no payment request; FE-M6.4).
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller.
 *   intentId - Intent id.
 *
 * Returns:
 *   Receipts.
 *
 * Errors:
 *   V2Error NOT_FOUND.
 */
async function receiptsFor(ctx: V2Context, principal: SessionPrincipal, intentId: string): Promise<VerifiedReceipt[]> {
  const access = await ctx.pool.query(
    `SELECT 1 FROM v2_payment_intents i LEFT JOIN v2_payment_requests r ON r.request_id = i.payment_request_id
      WHERE i.intent_id = $1 AND i.cluster = $3 AND (i.payer_wallet = $2 OR (r.recipient_wallet = $2
        AND NOT EXISTS (SELECT 1 FROM v2_settlement_obligations o WHERE o.request_id = r.request_id))
        OR (i.payment_request_id IS NULL AND i.recipient_wallet = $2))`,
    [intentId, principal.walletAddress, principal.cluster]);
  if ((access.rowCount ?? 0) === 0) throw new V2Error("NOT_FOUND", "Payment not found.");
  const rows = await ctx.pool.query(
    `SELECT rc.*, q.route AS funding_route, t.simulation AS attempt_simulation FROM v2_receipts rc
       JOIN v2_transactions t ON t.prepared_transaction_id = rc.prepared_transaction_id
       JOIN v2_funding_quotes q ON q.quote_id = t.quote_id
      WHERE rc.intent_id = $1 ORDER BY rc.created_at DESC, rc.commitment DESC`, [intentId]);
  return rows.rows.map((r) => {
    const asset = settlementAsset(r.cluster);
    const amount = { mint: r.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: r.amount_received_atomic };
    const finalized = r.commitment === "finalized";
    return {
      receiptId: r.receipt_id, intentId: r.intent_id, attemptId: r.prepared_transaction_id, cluster: r.cluster, status: r.status,
      supersededBy: r.superseded_by, invalidation: r.invalidated_at === null ? null : { reason: r.invalidation_reason, at: r.invalidated_at.toISOString() },
      commitment: r.commitment, signature: r.signature, slot: r.slot, blockTime: r.block_time?.toISOString() ?? null,
      confirmation: { level: finalized ? "FINALIZED" : "CONFIRMED", confirmedAt: r.confirmed_at.toISOString(), finalizedAt: r.finalized_at?.toISOString() ?? null },
      complete: r.status === "ACTIVE" && finalized,
      feePayer: { role: r.fee_payer_role, address: r.fee_payer }, feeLamports: r.fee_lamports,
      recipientWallet: r.recipient_wallet, recipientTokenAccount: r.recipient_token_account, settlement: amount,
      customerDebit: r.customer_debit_mint === WRAPPED_SOL_MINT
        ? { mint: r.customer_debit_mint, symbol: "SOL", decimals: 9, amountAtomic: r.customer_debit_atomic, bound: "EXACT", actualAmountAtomic: r.customer_debit_atomic }
        : { mint: r.customer_debit_mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: r.customer_debit_atomic, bound: "EXACT", actualAmountAtomic: r.customer_debit_atomic },
      conversion: r.swap_output_atomic === null || r.funding_route === "JUPITER_LEND_BORROW" ? null
        : { actualOutputAtomic: r.swap_output_atomic, surplusToCustomerAtomic: r.surplus_to_customer_atomic },
      // A borrow deposits the debit (less the vault's one-lamport rounding) as collateral and borrows exactly the settlement.
      borrow: r.funding_route !== "JUPITER_LEND_BORROW" ? null : {
        vaultId: r.attempt_simulation?.vaultId ?? 1, positionId: r.attempt_simulation?.positionId ?? null,
        collateralLamports: (BigInt(r.customer_debit_atomic) - 1n).toString(), borrowedAtomic: r.amount_received_atomic,
      },
      references: r.references_found, checks: r.checks,
    } as VerifiedReceipt;
  });
}
