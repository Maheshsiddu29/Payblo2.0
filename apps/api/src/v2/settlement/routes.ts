import { closedSignal, parseLongPoll } from "../long-poll.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  parseChallengeRequest, parseCreateFiatInvoiceRequest, parseIdempotencyKey, parseMerchantSessionRequest, parseSessionRequest, parseTransactionSignature,
  parseUuid,
} from "@payblo/shared/v2";
import { type V2Context, V2Error } from "../context.ts";
import { type IdempotencyBinding, type IdempotencyReplay, runIdempotent } from "../idempotency.ts";
import {
  cancelFiatInvoice, createFiatInvoice, fiatReconciliation, listFiatInvoices, readFiatInvoice, readSettlementReceipt, resolveFiatObservedTransfer,
} from "./invoices.ts";
import {
  type MerchantPrincipal, WALLET_SESSION_HEADER, authenticateMerchant, createMerchantSession, createMerchantWalletChallenge, createMerchantWalletSession,
  merchantAccountFacts, requireBoundWallet, revokeMerchantSession,
} from "./merchant-auth.ts";
import { handleRapydWebhook } from "./webhooks.ts";

/** Path of the Rapyd callback endpoint on the API. Authenticated by Rapyd's signature, not the proxy token. */
export const RAPYD_WEBHOOK_PATH = "/v2/webhooks/rapyd";

/**
 * Merchant (USD bank) and provider callback routes.
 *
 *   POST   /v2/merchant/sessions                         { accessToken } -> { session, sessionToken }   (operator access token, legacy)
 *   POST   /v2/merchant/wallet-challenges                { cluster, walletAddress } -> challenge   (M6.7, merchant statement)
 *   POST   /v2/merchant/wallet-sessions                  { challengeId, cluster, walletAddress, signature } -> { session, sessionToken }
 *   GET    /v2/merchant/session
 *   DELETE /v2/merchant/session
 *   POST   /v2/merchant/invoices                         Idempotency-Key; { amountMinor, label, message?, expiresInSeconds }
 *   GET    /v2/merchant/invoices
 *   GET    /v2/merchant/invoices/:requestId
 *   GET    /v2/merchant/invoices/:requestId/settlement-receipt
 *   POST   /v2/merchant/invoices/:requestId/cancel                                 Idempotency-Key
 *   GET    /v2/merchant/invoices/:requestId/reconciliation
 *   POST   /v2/merchant/invoices/:requestId/observed-transfers/:signature/resolve   Idempotency-Key
 *   POST   /v2/webhooks/rapyd                            raw body, Rapyd signature headers
 *
 * Merchant routes take `Authorization: Bearer <merchant session token>`; the
 * web proxy reads it from its own HttpOnly cookie. A wallet-opened merchant
 * session also needs `X-Payblo-Wallet-Session: <personal session token>` of
 * the same wallet (M6.7-C), except to sign out. Mutations also need the web
 * origin, like every other v2 mutation.
 *
 * Inputs:
 *   app - Fastify instance.
 *   ctx - Service context.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
export function registerSettlementRoutes(app: FastifyInstance, ctx: V2Context): void {
  /** The bearer's principal, unbound: only for sign-out, which can only reduce access. */
  const merchantForSignOut = async (request: FastifyRequest): Promise<MerchantPrincipal> => {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
    if (match === null) throw new V2Error("UNAUTHENTICATED", "Sign in to continue.");
    return authenticateMerchant(ctx, match[1]!);
  };
  /** Every other merchant route: a WALLET session must come with the same wallet's live personal session (M6.7-C §A). */
  const merchant = async (request: FastifyRequest): Promise<MerchantPrincipal> => {
    const header = request.headers[WALLET_SESSION_HEADER];
    return requireBoundWallet(ctx, await merchantForSignOut(request), typeof header === "string" ? header : undefined);
  };
  const fromWebOrigin = (request: FastifyRequest): void => {
    if (request.headers.origin !== ctx.config.webOrigin) throw new V2Error("ORIGIN_NOT_ALLOWED", "This request did not come from the Payblo app.");
  };

  app.post("/v2/merchant/sessions", async (request, reply) => {
    fromWebOrigin(request);
    const body = parseMerchantSessionRequest(request.body);
    return reply.status(201).send(await createMerchantSession(ctx, body.accessToken));
  });
  // M6.7 §D: wallet-based merchant sign-in. The challenge carries the merchant statement and lives in its own table; the
  // session is opened only for a wallet with an ACTIVE operator-created link (never by connecting a wallet alone).
  app.post("/v2/merchant/wallet-challenges", async (request, reply) => {
    fromWebOrigin(request);
    return reply.status(201).send(await createMerchantWalletChallenge(ctx, parseChallengeRequest(request.body)));
  });
  app.post("/v2/merchant/wallet-sessions", async (request, reply) => {
    fromWebOrigin(request);
    return reply.status(201).send(await createMerchantWalletSession(ctx, parseSessionRequest(request.body)));
  });
  app.get("/v2/merchant/session", async (request) => {
    const principal = await merchant(request);
    const row = (await ctx.pool.query(`SELECT created_at, expires_at FROM v2_merchant_sessions WHERE session_id = $1`, [principal.sessionId])).rows[0];
    return { sessionId: principal.sessionId, merchantId: principal.merchantId, displayName: principal.displayName, settlementMode: "USD_BANK_SANDBOX",
      cluster: principal.cluster, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(),
      ...(await merchantAccountFacts(ctx, ctx.pool, principal.merchantId)), access: principal.access, walletAddress: principal.walletAddress };
  });
  app.delete("/v2/merchant/session", async (request, reply) => {
    fromWebOrigin(request);
    await revokeMerchantSession(ctx, await merchantForSignOut(request));
    return reply.status(204).send();
  });

  const idempotent = async (
    request: FastifyRequest, reply: FastifyReply, principal: MerchantPrincipal,
    operation: "CREATE_FIAT_INVOICE" | "CANCEL_FIAT_INVOICE" | "RESOLVE_OBSERVED_TRANSFER", body: unknown,
    work: (binding: IdempotencyBinding) => Promise<{ status: number; body: unknown }>, replay?: IdempotencyReplay,
  ) => {
    let key: string;
    try {
      key = parseIdempotencyKey(request.headers["idempotency-key"]);
    } catch {
      throw new V2Error("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header.");
    }
    const result = await runIdempotent(ctx, { merchantId: principal.merchantId, cluster: principal.cluster, operation, key }, body, work, replay);
    if (result.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(result.status).send(result.body);
  };

  app.post("/v2/merchant/invoices", async (request, reply: FastifyReply) => {
    fromWebOrigin(request);
    const principal = await merchant(request);
    const body = parseCreateFiatInvoiceRequest(request.body);
    return idempotent(request, reply, principal, "CREATE_FIAT_INVOICE", body,
      async (binding) => ({ status: 201, body: await createFiatInvoice(ctx, principal, body, binding) }),
      async (requestId) => ({ status: 201, body: await readFiatInvoice(ctx, principal, requestId) }));
  });
  app.post<{ Params: { requestId: string } }>("/v2/merchant/invoices/:requestId/cancel", async (request, reply) => {
    fromWebOrigin(request);
    const principal = await merchant(request);
    const requestId = parseUuid(request.params.requestId, "requestId");
    return idempotent(request, reply, principal, "CANCEL_FIAT_INVOICE", { requestId },
      async () => ({ status: 200, body: await cancelFiatInvoice(ctx, principal, requestId) }));
  });
  app.get<{ Params: { requestId: string } }>("/v2/merchant/invoices/:requestId/reconciliation", async (request) =>
    fiatReconciliation(ctx, await merchant(request), parseUuid(request.params.requestId, "requestId")));
  app.post<{ Params: { requestId: string; signature: string } }>("/v2/merchant/invoices/:requestId/observed-transfers/:signature/resolve", async (request, reply) => {
    fromWebOrigin(request);
    const principal = await merchant(request);
    const requestId = parseUuid(request.params.requestId, "requestId");
    const signature = parseTransactionSignature(request.params.signature, "signature");
    return idempotent(request, reply, principal, "RESOLVE_OBSERVED_TRANSFER", { requestId, signature },
      async () => ({ status: 200, body: await resolveFiatObservedTransfer(ctx, principal, requestId, signature) }));
  });
  app.get("/v2/merchant/invoices", async (request) => listFiatInvoices(ctx, await merchant(request)));
  app.get<{ Params: { requestId: string } }>("/v2/merchant/invoices/:requestId", async (request, reply) => {
    const principal = await merchant(request);
    const requestId = parseUuid(request.params.requestId, "requestId");
    const read = () => readFiatInvoice(ctx, principal, requestId);
    const params = parseLongPoll(request.query);
    if (params === null || ctx.statusNotifier == null) return read();
    return ctx.statusNotifier.hold(`request:${requestId}`, params, read, (view) => view.request.statusVersion, closedSignal(reply));
  });
  app.get<{ Params: { requestId: string } }>("/v2/merchant/invoices/:requestId/settlement-receipt", async (request) =>
    readSettlementReceipt(ctx, await merchant(request), parseUuid(request.params.requestId, "requestId")));

  // The callback needs its exact bytes for the signature, so this scope reads JSON as text.
  void app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 65_536 }, (_request, body, done) => done(null, body));
    scope.post(RAPYD_WEBHOOK_PATH, async (request, reply) => {
      const raw = typeof request.body === "string" ? request.body : "";
      const result = await handleRapydWebhook(ctx, raw, request.headers as Record<string, unknown>);
      // Categories and sanitized shapes only (see WebhookResult); the response never carries them.
      if (result.diagnostic !== undefined) request.log.warn({ rapydWebhook: result.diagnostic }, "rapyd webhook not processed");
      return reply.status(result.status).send(result.body);
    });
  });
}
