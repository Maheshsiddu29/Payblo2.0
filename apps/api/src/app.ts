import { settlerNamehash } from "./agents/settler.ts";
import { readTreasuryEvidence } from "./dex/treasury-ledger.ts";
import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { type Address, type Bytes32, type Quote, ProviderStatus, assertSignatureShape, hashQuote, quoteFromJson } from "@payblo/shared";
import { ProtocolError, amountToDecimalString } from "@payblo/shared";
import { RateLimiter, authenticate } from "./auth.ts";
import { peekCursor } from "./chain/observer.ts";
import { buildAssignQuoteCall } from "./chain/vault.ts";
import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { DatabaseError, checkSchemaCurrent } from "./db.ts";
import { IdempotencyConflictError, recipientHistoryKey } from "./intents.ts";
import {
  CustomerError, createCustomerIntent, createRequest, declineRequest, isReceiver, listContacts, listRequests,
  priceRequest, readContactRecipient, readRequest, removeContact, saveContact,
} from "./customers.ts";
import { assessPaymentAmount, assessRecipient, isPurpose, readPaymentContext, saveMemoryPreference } from "./memory.ts";
import { classifyPurpose, parsePurposeCorrection, paymentInsight, setIntentPurpose } from "./intelligence/purpose.ts";
import { amountFromDecimalString } from "@payblo/shared";
import type { JevConfig, JevTransport } from "./intelligence/jev.ts";
import { FxUnavailableError, type ReferenceRate } from "./market/fx.ts";
import { assignSelectedQuote, compareIndicativeQuotes, describeComparison, readSelectedQuote, type IndicativeComparison, type VerifiedAgent } from "./market/live.ts";
import { readSettlerEvidence } from "./memory.ts";
import { JobKind, countJobsByState, enqueueJob } from "./jobs.ts";
import { countUnresolvedObservations, findAttemptByProviderRef, readOrderView, recordProviderEvent } from "./orders.ts";
import { loadElevenLabsConfig, registerVoiceRoutes, type ElevenLabsConfig } from "./voice/elevenlabs.ts";
import { DuplicateQuoteError } from "./quotes.ts";
import {
  type PayoutClient,
  mapClaimedStatus,
  providerRefHashFor,
  verifyCashfreeWebhook,
} from "./providers/cashfree.ts";
import { rapydWebhookEvent, verifyRapydWebhook, type RapydWebhookConfig } from "./providers/rapyd.ts";

export type HealthResponse = {
  status: "ok";
};

/** What the persistent routes need. Absent when the API runs without a database. */
export type ApiDeps = {
  pool: Pool;
  config: PersistenceConfig;
  /**
   * Vault the chain observer is reading, for readiness reporting only.
   * Absent when no vault is configured, exactly as openChain reports in
   * server.ts.
   */
  chain?: { chainId: bigint; vaultAddress: Address };
  /** JEV settings for purpose classification. Absent or disabled, ambiguous purposes stay UNKNOWN. */
  jev?: { config: JevConfig; transport?: JevTransport };
  /** Market inputs for indicative quotes. Absent, no quote is priced and none is invented. */
  market?: {
    /** allowClosed returns a closed-market rate marked CLOSED, for labelled display only. */
    readRate: (now: bigint, options?: { allowClosed?: boolean }) => Promise<ReferenceRate>;
    readAgents: (now: bigint) => Promise<VerifiedAgent[]>;
    settlementToken: Address;
    /** Verified Cashfree available balance in paise, or null when it cannot be verified. */
    readFunding?: () => Promise<bigint | null>;
  };
  /**
   * What POST /quotes/assign and POST /webhooks/payout need: the
   * coordinator-bound clients that send an assignment and wait for its
   * receipt, the vault it targets, which provider is configured, and the
   * secret its webhooks are signed with (null in simulator mode, which has
   * no webhooks). Absent exactly when EX04's payout settings are not
   * configured.
   */
  payout?: {
    walletClient: WalletClient<Transport, Chain | undefined, Account>;
    publicClient: PublicClient;
    chainId: bigint;
    vaultAddress: Address;
    /** Must read the durable approved auction decision and verify live ENS/policy admission. */
    authorizeQuote?: (quote: Quote) => Promise<boolean>;
    provider: PayoutClient["provider"];
    webhookSecret: string | null;
    rapydWebhook?: RapydWebhookConfig;
    allowedRecipient?: string;
  };
};

/**
 * Converts bigints to decimal strings for a JSON response.
 *
 * Inputs:
 *   value - Any JSON-ready value that may contain bigints.
 *
 * Returns:
 *   The same shape with every bigint as a string.
 *
 * Errors: None.
 */
function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString(10);
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  }
  return value;
}

/**
 * Shapes an indicative comparison for clients: the reference rate split into its two feeds, the
 * TrustedFx the draft review uses, every quote, and the recommendation.
 *
 * Inputs:
 *   comparison - Result of compareIndicativeQuotes.
 *   status - INDICATIVE, or MARKET_CLOSED for a labelled last-published rate with no trustedFx.
 *
 * Returns:
 *   A plain object. feeCeilingUsdc is the TrustedFee for the draft review; every eligible agent's
 *   fee at the common debit is at or below it.
 *
 * Errors: None.
 */
async function marketView(pool: Pool, comparison: IndicativeComparison, status: "INDICATIVE" | "MARKET_CLOSED") {
  const agentIds = comparison.quotes.flatMap((quote) => quote.ensName === null ? [] : [settlerNamehash(quote.ensName)]);
  const evidence = agentIds.length ? await readTreasuryEvidence(pool, agentIds) : [];
  const executable = status === "INDICATIVE";
  return {
    status,
    binding: false,
    liquidity: comparison.liquidity,
    providerCost: comparison.providerCost,
    rate: {
      source: comparison.rate.source,
      market: comparison.rate.market,
      inrUsdUpdatedAt: new Date(Number(comparison.rate.inrUsd.updatedAt) * 1000).toISOString(),
      usdcUsd: comparison.rate.usdcUsd,
      inrUsd: comparison.rate.inrUsd,
      paisePerToken: comparison.rate.paisePerToken,
      observedAt: comparison.rate.observedAt,
      tokenDecimals: comparison.rate.tokenDecimals,
    },
    // A closed-market rate is shown but never handed to the draft review, so it cannot be authorized.
    trustedFx: executable ? comparison.rate.fx : null,
    profile: comparison.profile,
    riskBps: comparison.riskBps,
    quotes: comparison.quotes.map((quote) => {
      const hash = quote.ensName === null ? null : settlerNamehash(quote.ensName);
      return { ...quote, treasury: evidence.filter((row) => row.agent_id === hash) };
    }),
    recommended: comparison.recommended?.strategy ?? null,
    recommendedName: comparison.recommended === null ? null
      : comparison.recommended.ensName ?? (comparison.recommended.settlerAddress === null ? null
        : `Agent ${comparison.recommended.settlerAddress.slice(0, 6)}…${comparison.recommended.settlerAddress.slice(-4)}`),
    debitUsdc: comparison.debitUsdc,
    feeCeilingUsdc: comparison.recommended === null || !executable ? null : comparison.feeCeilingUsdc,
    purposeChoice: comparison.purposeChoice === null ? null : { preference: comparison.purposeChoice.preference, strategy: comparison.purposeChoice.quote.strategy },
  };
}

/** A request body larger than this is rejected before it is parsed. */
const BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Reports that this API process can serve HTTP.
 *
 * Inputs: none.
 *
 * Returns:
 *   status - "ok". This does not check a database or a chain.
 *
 * Errors: None.
 */
function healthz(): HealthResponse {
  return { status: "ok" };
}

/**
 * Turns an error into a status code and a safe body.
 *
 * A validation failure and an infrastructure failure never share a code: a
 * ProtocolError is the caller's to fix and carries its protocol code, while a
 * DatabaseError is ours and says nothing about the connection. Anything
 * unrecognized becomes a bare 500 so an internal message cannot leak.
 *
 * Inputs:
 *   error - Whatever the route threw.
 *
 * Returns:
 *   statusCode - HTTP status to send.
 *   body - Response body with a stable error code.
 *
 * Errors: None.
 */
function toErrorResponse(error: unknown): {
  statusCode: number;
  body: { error: string; message: string };
} {
  if (error instanceof CustomerError) {
    return { statusCode: error.status, body: { error: error.code, message: error.message } };
  }
  if (error instanceof FxUnavailableError) {
    return { statusCode: 503, body: { error: error.reason, message: "The request exchange rate is unavailable." } };
  }
  if (error instanceof ProtocolError) {
    return { statusCode: 422, body: { error: error.code, message: error.message } };
  }
  if (error instanceof IdempotencyConflictError) {
    return {
      statusCode: 409,
      body: { error: "IDEMPOTENCY_CONFLICT", message: error.message },
    };
  }
  if (error instanceof DuplicateQuoteError) {
    return {
      statusCode: 409,
      body: { error: "DUPLICATE_QUOTE", message: error.message },
    };
  }
  if (error instanceof DatabaseError) {
    return {
      statusCode: 503,
      body: { error: "DATABASE_UNAVAILABLE", message: "The database is unavailable" },
    };
  }
  return {
    statusCode: 500,
    body: { error: "INTERNAL", message: "The request could not be completed" },
  };
}

/**
 * Authenticates a request and charges it against the owner's rate limit.
 *
 * Inputs:
 *   deps - Pool and settings for the persistent routes.
 *   limiter - Shared rate limiter for this process.
 *   request - Incoming request.
 *   reply - Reply used to send 401 or 429.
 *
 * Returns:
 *   The caller, or null when a response has already been sent.
 *
 * Errors: None.
 */
function admit(
  deps: ApiDeps,
  limiter: RateLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
): ApiCaller | null {
  const caller = authenticate(deps.config, request.headers.authorization);
  if (caller === null) {
    void reply.code(401).send({ error: "UNAUTHORIZED", message: "A bearer token is required" });
    return null;
  }

  const decision = limiter.take(caller.ownerId, Date.now());
  if (!decision.allowed) {
    void reply
      .code(429)
      .header("retry-after", String(decision.retryAfterSeconds))
      .send({ error: "RATE_LIMITED", message: "Too many requests for this owner" });
    return null;
  }

  return caller;
}

const LOCAL_ASSISTANT_ROUTES = new Map([
  ["/intelligence/payment", "POST"],
  ["/contacts", "GET, POST"],
  ["/contacts/:id", "PUT, DELETE"],
  ["/payment-requests", "GET, POST"],
  ["/payment-requests/:id", "GET"],
  ["/payment-requests/:id/decline", "POST"],
  ["/memory", "GET"],
  ["/orders/:id", "GET"],
  ["/memory/preference", "PUT"],
  ["/intents", "POST"],
  ["/intents/:id/purpose", "PUT"],
]);

/**
 * Enables local assistant calls from a different loopback port.
 *
 * Inputs:
 *   request - The incoming request and any browser Origin.
 *   reply - Populates CORS headers only on local assistant routes.
 *
 * Returns: Nothing. Normal request authentication and route handling continue.
 *
 * Errors: None.
 */
async function allowLocalAssistant(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const method = LOCAL_ASSISTANT_ROUTES.get(request.routeOptions.url ?? "");
  const origin = request.headers.origin;
  if (method === undefined || origin === undefined ||
      !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$/.test(origin)) return;
  reply.header("access-control-allow-origin", origin);
  reply.header("vary", "Origin");
  reply.header("access-control-allow-headers", "authorization, content-type, accept");
  reply.header("access-control-allow-methods", method);
}

/**
 * Completes a local assistant preflight without accessing payment data.
 *
 * Inputs:
 *   request - The preflight request.
 *   reply - The reply carrying any approved loopback headers.
 *
 * Returns: The HTTP response.
 *
 * Errors: None.
 */
async function assistantPreflight(_request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  return reply.code(reply.hasHeader("access-control-allow-origin") ? 204 : 403).send();
}

/**
 * Builds the API without opening a port.
 *
 * Inputs:
 *   options.logger - When true, Fastify writes request logs.
 *   options.deps - Pool, settings, and optionally the vault being observed.
 *   When omitted, only GET /healthz and GET /readyz are registered and
 *   readiness reports that no database is configured. The persistent routes
 *   are not served at all, so they cannot answer with a fake success. When
 *   deps.chain is also given, a ready response includes the observer's last
 *   scanned block and when it last advanced, alongside the count of logs
 *   recorded to unresolved_observations, so a caller can see observer lag and
 *   unresolved reconciliation work without querying the database directly.
 *
 * Returns:
 *   A Fastify instance with the routes its dependencies allow.
 *
 * Errors: None.
 */
export function buildApp(
  options: { logger?: boolean; deps?: ApiDeps; elevenLabs?: ElevenLabsConfig; voiceFetch?: typeof fetch } = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: BODY_LIMIT_BYTES,
  });
  const deps = options.deps;
  registerVoiceRoutes(app, options.elevenLabs ?? loadElevenLabsConfig(), options.voiceFetch ?? fetch, undefined, deps?.config);

  app.get("/healthz", healthz);

  app.get("/readyz", async (_request, reply) => {
    if (deps === undefined) {
      return reply
        .code(503)
        .send({ status: "not_ready", reason: "No database is configured" });
    }
    try {
      const schema = await checkSchemaCurrent(deps.pool);
      if (!schema.ready) {
        return reply.code(503).send({
          status: "not_ready",
          reason: "Migrations are outstanding",
          pendingMigrations: schema.pendingMigrations,
        });
      }
      const unresolvedObservations = await countUnresolvedObservations(deps.pool);
      const cursor =
        deps.chain === undefined
          ? null
          : await peekCursor(deps.pool, deps.chain.chainId, deps.chain.vaultAddress);
      return reply.code(200).send({
        status: "ready",
        jobs: await countJobsByState(deps.pool),
        unresolvedObservations,
        payoutProvider: deps.payout === undefined ? null : deps.payout.provider,
        observer:
          deps.chain === undefined
            ? null
            : {
                chainId: deps.chain.chainId.toString(),
                vaultAddress: deps.chain.vaultAddress,
                lastScannedBlock: cursor === null ? null : cursor.lastScannedBlock.toString(),
                lastAdvancedAt: cursor === null ? null : cursor.updatedAt.toISOString(),
              },
      });
    } catch {
      // The reason is deliberately generic. A probe must not publish the
      // database host or the driver's message.
      return reply
        .code(503)
        .send({ status: "not_ready", reason: "The database is unavailable" });
    }
  });

  if (deps === undefined) {
    return app;
  }

  app.addHook("onRequest", allowLocalAssistant);
  for (const path of LOCAL_ASSISTANT_ROUTES.keys()) app.options(path, assistantPreflight);
  const limiter = new RateLimiter(deps.config.rateLimitPerMinute);

  /**
   * Applies the existing authentication, rate limit and safe error mapping to a customer route.
   * Inputs: action - A scoped contact or request operation. Returns: Fastify handler. Errors: None.
   */
  function customerRoute(action: (caller: ApiCaller, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
    /** Executes one scoped route. Inputs: request, reply - Fastify exchange. Returns: API result. Errors: None. */
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const caller = admit(deps!, limiter, request, reply);
      if (caller === null) return reply;
      reply.header("cache-control", "no-store");
      try {
        return await action(caller, request, reply);
      } catch (error) {
        const mapped = toErrorResponse(error);
        if (mapped.statusCode === 500) request.log.error("Could not complete the customer data operation");
        return reply.code(mapped.statusCode).send(mapped.body);
      }
    };
  }

  /** Lists masked contacts. Inputs: caller - Authenticated owner. Returns: Contact book. Errors: Mapped by customerRoute. */
  app.get("/contacts", customerRoute(async (caller) => listContacts(deps.pool, deps.config, caller)));
  /** Creates a private contact. Inputs: caller, request, reply - Scoped body. Returns: Masked contact. Errors: Mapped. */
  app.post("/contacts", customerRoute(async (caller, request, reply) => {
    const contact = await saveContact(deps.pool, deps.config, caller, request.body);
    return reply.code(201).send(contact);
  }));
  /** Replaces a reviewed contact version. Inputs: caller, request - Scoped ID and fields. Returns: Masked contact. Errors: Mapped. */
  app.put("/contacts/:id", customerRoute(async (caller, request) =>
    saveContact(deps.pool, deps.config, caller, request.body, (request.params as { id: string }).id)));
  /** Deletes a reviewed contact. Inputs: caller, request, reply - Scoped ID and version. Returns: 204. Errors: Mapped. */
  app.delete("/contacts/:id", customerRoute(async (caller, request, reply) => {
    await removeContact(deps.pool, caller, (request.params as { id: string }).id, (request.body as { version?: unknown } | null)?.version);
    return reply.code(204).send();
  }));
  /** Lists the customer's requests. Inputs: caller - Request party. Returns: Incoming and outgoing requests. Errors: Mapped. */
  app.get("/payment-requests", customerRoute(async (caller) => listRequests(deps.pool, caller)));
  /** Sends a draft to a configured payer. Inputs: caller, request, reply - Requester and draft. Returns: Acknowledgment. Errors: Mapped. */
  app.post("/payment-requests", customerRoute(async (caller, request, reply) => {
    const result = await createRequest(deps.pool, deps.config, caller, request.body);
    return reply.code(result.replayed ? 200 : 201).send(result.request);
  }));
  /** Reads a request as either party. Inputs: caller, request - Party and ID. Returns: Request view. Errors: Mapped. */
  app.get("/payment-requests/:id", customerRoute(async (caller, request) =>
    readRequest(deps.pool, caller, (request.params as { id: string }).id)));
  /** Declines an open incoming request. Inputs: caller, request - Payer and ID. Returns: Updated view. Errors: Mapped. */
  app.post("/payment-requests/:id/decline", customerRoute(async (caller, request) =>
    declineRequest(deps.pool, caller, (request.params as { id: string }).id)));

  app.post("/intents", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }

    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "A JSON object is required" });
    }

    try {
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      const market = deps.market;
      const { record, replayed } = await createCustomerIntent(deps.pool, deps.config, caller, body, nowSeconds,
        market ? { asset: market.settlementToken, readFx: async (now) => {
          const rate = await market.readRate(now);
          if (rate.market !== "OPEN") throw new CustomerError(503, "MARKET_CLOSED", "The request exchange rate is unavailable.");
          return rate.fx;
        } } : undefined, deps.payout?.allowedRecipient);
      // A replay is 200 and a first write is 201, so a client can tell whether
      // its retry created anything without authorizing a second payout.
      return reply.code(replayed ? 200 : 201).send({
        intentId: record.intentId,
        // The vault requires msg.sender to be this address when the intent is
        // locked, so a client needs it to refuse locking from another wallet.
        ownerAddress: record.ownerAddress,
        orderId: record.orderId,
        state: record.state,
        recipientCommitment: record.recipientCommitment,
        settlementAsset: record.settlementAsset,
        maxDebitUsdc: amountToDecimalString(record.maxDebitUsdc),
        maxFeeUsdc: amountToDecimalString(record.maxFeeUsdc),
        minInrPaise: amountToDecimalString(record.minInrPaise),
        riskPreference: record.riskPreference,
        deadlineSeconds: amountToDecimalString(record.deadlineSeconds),
        replayed,
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) {
        request.log.error(error);
      }
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  /**
   * Returns a private read-only context for the authenticated owner.
   * Inputs: request - Authenticated HTTP request. reply - Response.
   * Returns: Evidence snapshot, or unavailable when no vault is configured.
   * Errors: Validation and database failures are safely mapped.
   */
  app.get("/memory", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    if (deps.chain === undefined) return reply.code(503).send({ error: "NO_VAULT" });
    try {
      return reply.header("cache-control", "no-store").send(jsonSafe(await readPaymentContext(
        deps.pool, caller, deps.chain, BigInt(Math.floor(Date.now() / 1000)),
      )));
    } catch (error) {
      const mapped = toErrorResponse(error);
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  /**
   * Looks up history for an exact recipient without exposing the private key.
   * Inputs: request - Authenticated request with a recipient identifier in its body.
   *   reply - Response.
   * Returns: Scoped context, never the identifier or digest.
   * Errors: Invalid request or unavailable database/vault.
   */
  app.post("/memory/recipient", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    if (deps.chain === undefined) return reply.code(503).send({ error: "NO_VAULT" });
    const body = request.body as { recipient?: unknown } | null;
    if (typeof body?.recipient !== "string" || body.recipient.length > 256) {
      return reply.code(400).send({ error: "INVALID_RECIPIENT" });
    }
    try {
      const key = recipientHistoryKey(deps.config.recipientKey, caller, body.recipient);
      return reply.header("cache-control", "no-store").send(jsonSafe(await readPaymentContext(
        deps.pool, caller, deps.chain, BigInt(Math.floor(Date.now() / 1000)), key,
      )));
    } catch (error) {
      const mapped = toErrorResponse(error);
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  /**
   * Saves an explicitly selected preference; null forgets it.
   * Inputs: request - Authenticated request with a riskPreference field.
   *   reply - Response.
   * Returns: Saved preference, not financial authorization.
   * Errors: Unsupported preference or database failure.
   */
  app.put("/memory/preference", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    const body = request.body as { riskPreference?: unknown; purpose?: unknown; purposeText?: unknown } | null;
    try {
      let purpose = body?.purpose ?? "ANY";
      if (typeof body?.purposeText === "string" && body.purposeText.length <= 1_000) {
        const parsed = parsePurposeCorrection(body.purposeText);
        if (parsed === null) return reply.code(409).send({ error: "PURPOSE_UNCLEAR" });
        purpose = parsed;
      }
      const preference = await saveMemoryPreference(deps.pool, caller, body?.riskPreference, purpose);
      return reply.header("cache-control", "no-store").send({ preference });
    } catch (error) {
      const mapped = toErrorResponse(error);
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  app.post("/quotes/assign", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }
    if (deps.payout === undefined) {
      return reply
        .code(503)
        .send({ error: "PAYOUT_NOT_CONFIGURED", message: "No coordinator key is configured" });
    }

    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "A JSON object is required" });
    }
    const { quote: quoteJson, signature: signatureJson } = body as {
      quote?: unknown;
      signature?: unknown;
    };
    if (typeof signatureJson !== "string") {
      return reply
        .code(400)
        .send({ error: "INVALID_BODY", message: "signature must be a string" });
    }

    try {
      assertSignatureShape(signatureJson);
      const signature = signatureJson as `0x${string}`;
      const quote = quoteFromJson(quoteJson as Parameters<typeof quoteFromJson>[0]);
      const domain = { chainId: deps.payout.chainId, verifyingContract: deps.payout.vaultAddress };

      // buildAssignQuoteCall verifies the signature recovers to quote.settler
      // before anything is sent, so a forged or mismatched signature never
      // reaches the chain or the quotes table.
      const view = await readOrderView(deps.pool, quote.orderId);
      if (!view?.order || view.order.orderId !== quote.orderId ||
          view.intent.ownerId !== caller.ownerId || view.intent.ownerAddress !== caller.ownerAddress) {
        return reply.code(404).send({ error: "NOT_FOUND", message: "No such order" });
      }
      const payout = deps.payout;
      if (!payout.authorizeQuote) {
        return reply.code(503).send({ error: "AUCTION_ADMISSION_REQUIRED", message: "Verified auction integration is not configured" });
      }
      // A forged signature is refused before anything else is read.
      await buildAssignQuoteCall(domain, quote, signature);
      // Only the exact quote the signed auction selected, with VERIFIED admission, can be assigned.
      const selected = await readSelectedQuote(deps.pool, domain, quote.orderId, quote.attempt);
      if (selected === null || hashQuote(domain, selected.quote) !== hashQuote(domain, quote) ||
          selected.signature.toLowerCase() !== signature.toLowerCase()) {
        return reply.code(422).send({ error: "QUOTE_NOT_APPROVED", message: "Quote is not the auction's admitted selection" });
      }
      const result = await assignSelectedQuote(
        { pool: deps.pool, walletClient: payout.walletClient, publicClient: payout.publicClient, chainId: payout.chainId, vaultAddress: payout.vaultAddress, authorizeQuote: payout.authorizeQuote },
        quote.orderId,
        quote.attempt,
        async () => true,
      );
      if (result.status !== "SENT") {
        return reply.code(409).send({ error: "ASSIGNMENT_ALREADY_CLAIMED", message: "This attempt was already claimed; reconcile from the chain" });
      }
      // The scheduler enqueues START_PAYOUT only after the observer has
      // applied QuoteAssigned, so a stale LOCKED projection cannot consume it.
      return reply.code(201).send({
        orderId: quote.orderId,
        attempt: amountToDecimalString(quote.attempt),
        txHash: result.txHash,
        startPayoutJobId: null,
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) {
        request.log.error(error);
      }
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  app.get("/orders/:id", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) {
      return reply;
    }

    const { id } = request.params as { id: string };
    try {
      const view = await readOrderView(deps.pool, id);
      // An order belonging to another owner is reported as missing rather than
      // forbidden, so the response does not confirm that the id exists.
      const isOwner = view !== null && view.intent.ownerId === caller.ownerId && view.intent.ownerAddress === caller.ownerAddress;
      const receiver = !isOwner && view?.order?.orderId === id.toLowerCase() && view.order.state === "SETTLED" &&
        await isReceiver(deps.pool, caller, view.order.orderId);
      if (view === null || (!isOwner && !receiver)) {
        return reply.code(404).send({ error: "NOT_FOUND", message: "No such order" });
      }
      if (receiver) {
        // A receiver gets settlement facts, not private wallet admission data or risk limits.
        return reply.header("cache-control", "no-store").send({
          direction: "RECEIVED", settlement: view.settlement && { ...view.settlement, debitUsdc: null, feeUsdc: null },
          order: { orderId: view.order!.orderId, state: "SETTLED", chainId: amountToDecimalString(view.order!.chainId), settler: view.order!.settlerAddress },
          receipts: view.receipts.map((receipt) => ({ ...receipt, chainId: amountToDecimalString(receipt.chainId) })),
          attempts: [],
        });
      }

      return reply.header("cache-control", "no-store").code(200).send({
        settlement: view.settlement,
        order:
          view.order === null
            ? null
            : {
                orderId: view.order.orderId,
                state: view.order.state,
                attempt: amountToDecimalString(view.order.attempt),
                settler: view.order.settlerAddress,
                providerRefHash: view.order.providerRefHash,
                providerStatus: view.order.providerStatus,
                terminalFailureVerified: view.order.terminalFailureVerified,
                chainId: amountToDecimalString(view.order.chainId),
                vault: view.order.vaultAddress,
                observedAt: view.order.observedAt,
              },
        intent: {
          intentId: view.intent.intentId,
          state: view.intent.state,
          recipientCommitment: view.intent.recipientCommitment,
          settlementAsset: view.intent.settlementAsset,
          maxDebitUsdc: amountToDecimalString(view.intent.maxDebitUsdc),
          maxFeeUsdc: amountToDecimalString(view.intent.maxFeeUsdc),
          minInrPaise: amountToDecimalString(view.intent.minInrPaise),
          riskPreference: view.intent.riskPreference,
          deadlineSeconds: amountToDecimalString(view.intent.deadlineSeconds),
        },
        attempts: view.attempts.map((attempt) => ({
          attempt: amountToDecimalString(attempt.attemptNumber),
          settler: attempt.settlerAddress,
          providerRefHash: attempt.providerRefHash,
          providerStatus: attempt.providerStatus,
          createdAt: attempt.createdAt,
        })),
        receipts: view.receipts.map((receipt) => ({
          chainId: amountToDecimalString(receipt.chainId),
          txHash: receipt.txHash,
          logIndex: receipt.logIndex,
          kind: receipt.kind,
          observedAt: receipt.observedAt,
        })),
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) {
        request.log.error(error);
      }
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  /**
   * Classifies the purpose of a finished, uncancelled payment request. Nothing is stored.
   *
   * Inputs:
   *   request.body.text - Customer words, at most 1,000 characters.
   *   request.body.final - Must be true. Partial transcripts are skipped, never classified.
   *
   * Returns:
   *   200 with the classification; 400 for a bad body; 401 or 429 from admit.
   *
   * Errors: None. JEV failures become UNKNOWN.
   */
  app.post("/intelligence/purpose", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    const body = request.body as { text?: unknown; final?: unknown } | null;
    if (typeof body?.text !== "string" || body.text.length > 1_000) {
      return reply.code(400).send({ error: "INVALID_TEXT" });
    }
    const result = await classifyPurpose(body.text, { final: body.final === true, ...(deps.jev ? { jev: deps.jev } : {}) });
    return reply.header("cache-control", "no-store").send({
      ...result,
      confidenceBps: result.confidenceBps === null ? null : result.confidenceBps.toString(10),
    });
  });

  /**
   * Pre-authorization intelligence for a finalized voice or typed payment request.
   *
   * Classifies the purpose (or takes the owner's confirmed purpose or correction), reads the owner's
   * verified memory for this vault, and returns a purpose-specific risk suggestion, verified
   * evidence, display lines and a short announcement. Nothing is stored and nothing is authorized.
   *
   * Inputs:
   *   request.body.text - The finalized request, at most 2,000 characters. Must have final true.
   *   request.body.final - Must be true. Partial or cancelled requests are skipped.
   *   request.body.purpose - Optional purpose the owner already confirmed.
   *   request.body.purposeCorrection - Optional spoken correction, such as "it's for rent".
   *   request.body.recipient - Optional exact recipient, for keyed recipient history. Not returned.
   *   request.body.debitUsdc - Optional reviewed debit ceiling, for the large-amount flag.
   *   request.body.riskPreference, preferenceSource - The draft's preference and its source.
   *
   * Returns:
   *   200 with the insight, or with skipped true; 400 for a bad body; 409 PURPOSE_UNCLEAR when a
   *   correction names no single purpose.
   *
   * Errors: None. Database failures map through toErrorResponse.
   */
  app.post("/intelligence/payment", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    const body = request.body as {
      text?: unknown; final?: unknown; purpose?: unknown; purposeCorrection?: unknown; recipient?: unknown;
      contactId?: unknown; contactVersion?: unknown; paymentRequestId?: unknown;
      debitUsdc?: unknown; riskPreference?: unknown; preferenceSource?: unknown;
      amountUsdc?: unknown; amountInrPaise?: unknown; maxFeeUsdc?: unknown; maxDebitUsdc?: unknown; expirySeconds?: unknown;
    } | null;
    if (typeof body?.text !== "string" || body.text.length > 2_000 ||
        (body.recipient !== undefined && (typeof body.recipient !== "string" || body.recipient.length > 256)) ||
        (body.debitUsdc !== undefined && typeof body.debitUsdc !== "string") ||
        [body.amountUsdc, body.amountInrPaise, body.maxFeeUsdc, body.maxDebitUsdc, body.expirySeconds]
          .some((value) => value !== undefined && value !== null && typeof value !== "string") ||
        (body.riskPreference !== "CONSERVATIVE" && body.riskPreference !== "BALANCED" && body.riskPreference !== "AGGRESSIVE")) {
      return reply.code(400).send({ error: "INVALID_BODY" });
    }
    try {
      if ([body.recipient, body.contactId, body.paymentRequestId].filter((source) => source !== undefined).length > 1) {
        throw new CustomerError(422, "INVALID_RECIPIENT", "Use one recipient source.");
      }
      const reviewed = body.paymentRequestId === undefined ? null : await priceRequest(deps.pool, deps.config, caller, body.paymentRequestId);
      const destination = reviewed?.recipient ?? (body.contactId !== undefined
        ? await readContactRecipient(deps.pool, deps.config, caller, body.contactId, body.contactVersion) : body.recipient);
      let purpose: Parameters<typeof paymentInsight>[0]["purpose"];
      if (reviewed !== null) {
        const resolved = parsePurposeCorrection(reviewed.purpose) ?? "UNKNOWN";
        purpose = { purpose: resolved, source: resolved === "UNKNOWN" ? null : "USER_CONFIRMED", confidenceBps: null, model: "USER_CONFIRMED" };
      } else if (typeof body.purposeCorrection === "string" && body.purposeCorrection.length <= 1_000) {
        const corrected = parsePurposeCorrection(body.purposeCorrection);
        if (corrected === null) return reply.code(409).send({ error: "PURPOSE_UNCLEAR" });
        purpose = { purpose: corrected, source: "USER_CONFIRMED", confidenceBps: null, model: "USER_CONFIRMED" };
      } else if (isPurpose(body.purpose) && body.purpose !== "UNKNOWN") {
        purpose = { purpose: body.purpose, source: "USER_CONFIRMED", confidenceBps: null, model: "USER_CONFIRMED" };
      } else {
        const classified = await classifyPurpose(body.text, { final: body.final === true, ...(deps.jev ? { jev: deps.jev } : {}) });
        if (classified.status === "SKIPPED") return reply.header("cache-control", "no-store").send({ skipped: true, reason: classified.skipReason });
        purpose = { purpose: classified.purpose, source: classified.source, confidenceBps: classified.confidenceBps, model: classified.model };
      }
      const now = BigInt(Math.floor(Date.now() / 1000));
      const context = deps.chain === undefined ? null : await readPaymentContext(deps.pool, caller, deps.chain, now);
      const recipientContext = deps.chain === undefined || typeof destination !== "string" || destination.trim() === ""
        ? null
        : await readPaymentContext(deps.pool, caller, deps.chain, now, recipientHistoryKey(deps.config.recipientKey, caller, destination));
      const debit = typeof body.debitUsdc === "string" ? amountFromDecimalString(body.debitUsdc) : null;
      const amount = (value: unknown) => (typeof value === "string" ? amountFromDecimalString(value) : null);
      const principalUsdc = reviewed === null ? amount(body.amountUsdc) : reviewed.currency === "USDC" ? reviewed.amount : null;
      const targetInrPaise = reviewed === null ? amount(body.amountInrPaise) : reviewed.currency === "INR" ? reviewed.amount : null;
      let market:
        | { status: "INDICATIVE" | "MARKET_CLOSED"; comparison: IndicativeComparison }
        | { status: "UNAVAILABLE"; reason: string; lastUpdatedAt: string | null }
        | null = null;
      if (deps.market !== undefined && (principalUsdc !== null || targetInrPaise !== null)) {
        let rate: ReferenceRate | null = null;
        let agents: VerifiedAgent[] | null = null;
        try {
          rate = await deps.market.readRate(now, { allowClosed: true });
        } catch (error) {
          if (!(error instanceof FxUnavailableError)) throw error;
          market = {
            status: "UNAVAILABLE",
            reason: error.reason,
            lastUpdatedAt: error.lastUpdatedAt === null ? null : new Date(Number(error.lastUpdatedAt) * 1000).toISOString(),
          };
        }
        if (rate !== null) {
          try {
            agents = await deps.market.readAgents(now);
          } catch {
            market = { status: "UNAVAILABLE", reason: "AGENTS_UNAVAILABLE", lastUpdatedAt: null };
          }
        }
        if (rate !== null && agents !== null) {
          const accounts = agents.flatMap((agent) => (agent.account === null ? [] : [agent.account]));
          const evidence = deps.chain === undefined ? new Map() : await readSettlerEvidence(deps.pool, deps.chain, accounts, now);
          const saved = purpose.purpose === "UNKNOWN" ? context?.purposePreferences.ANY ?? null
            : context?.purposePreferences[purpose.purpose] ?? context?.purposePreferences.ANY ?? null;
          const funding = deps.market.readFunding ? await deps.market.readFunding() : null;
          try {
            market = {
              status: rate.market === "OPEN" ? "INDICATIVE" : "MARKET_CLOSED",
              comparison: compareIndicativeQuotes({
                agents,
                rate,
                now,
                owner: caller.ownerAddress,
                settlementAsset: deps.market.settlementToken,
                principalUsdc,
                targetInrPaise,
                maxFeeUsdc: amount(body.maxFeeUsdc),
                maxDebitUsdc: amount(body.maxDebitUsdc),
                expirySeconds: amount(body.expirySeconds) ?? 3_600n,
                preference: body.riskPreference,
                savedPreference: saved,
                evidence,
                history: context?.agents ?? [],
                fiatLiquidityPaise: funding,
              }),
            };
          } catch (error) {
            if (!(error instanceof ProtocolError)) throw error;
            market = { status: "UNAVAILABLE", reason: "INVALID_AMOUNT", lastUpdatedAt: null };
          }
        }
      }
      const label = purpose.purpose === "UNKNOWN" ? null : purpose.purpose.replace(/_/g, " ").toLowerCase();
      const insight = paymentInsight({
        purpose,
        context,
        recipient: recipientContext === null ? null : assessRecipient(recipientContext),
        amount: recipientContext === null || debit === null ? null : assessPaymentAmount(recipientContext, debit),
        draftPreference: body.riskPreference,
        draftPreferenceSource: typeof body.preferenceSource === "string" ? body.preferenceSource : "DEFAULT",
        quoteText: market === null ? null
          : market.status === "UNAVAILABLE"
            ? (market.lastUpdatedAt === null ? null : {
              lines: [`The last Chainlink INR/USD update was at ${market.lastUpdatedAt} (${market.reason}). It is not a live rate, so no quote or authorization is offered.`],
              spoken: "The exchange rate isn't current, so I can't quote or authorize this payment yet.",
            })
            : describeComparison(market.comparison, now, label),
        quoteStatus: market === null ? "UNAVAILABLE" : market.status,
      });
      return reply.header("cache-control", "no-store").send(jsonSafe({
        ...insight,
        market: market === null ? null : market.status === "UNAVAILABLE" ? market : await marketView(deps.pool, market.comparison, market.status),
      }));
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) request.log.error(error);
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  /**
   * Sets the purpose of one of the caller's intents. It never changes the authorization.
   *
   * Inputs:
   *   request.params.id - Intent id.
   *   request.body.purpose - A purpose the owner chose or corrected, stored as USER_CONFIRMED; or
   *   request.body.correction - Spoken correction text, such as "no, it's rent"; or
   *   request.body.text with final true - Words to classify and store as EXPLICIT or INFERRED.
   *
   * Returns:
   *   200 with the stored purpose and any classification; 404 when the caller has no such intent;
   *   409 PURPOSE_UNCLEAR when a correction names no single purpose; 400 for a bad body.
   *
   * Errors: None. Database failures map through toErrorResponse.
   */
  app.put("/intents/:id/purpose", async (request, reply) => {
    const caller = admit(deps, limiter, request, reply);
    if (caller === null) return reply;
    const { id } = request.params as { id: string };
    const body = request.body as { purpose?: unknown; correction?: unknown; text?: unknown; final?: unknown } | null;
    try {
      let update: Parameters<typeof setIntentPurpose>[3];
      let classification: Awaited<ReturnType<typeof classifyPurpose>> | null = null;
      if (body?.purpose !== undefined) {
        if (!isPurpose(body.purpose) || body.purpose === "UNKNOWN") return reply.code(400).send({ error: "INVALID_PURPOSE" });
        update = { purpose: body.purpose, source: "USER_CONFIRMED" };
      } else if (typeof body?.correction === "string" && body.correction.length <= 1_000) {
        const corrected = parsePurposeCorrection(body.correction);
        if (corrected === null) return reply.code(409).send({ error: "PURPOSE_UNCLEAR" });
        update = { purpose: corrected, source: "USER_CONFIRMED" };
      } else if (typeof body?.text === "string" && body.text.length <= 1_000) {
        classification = await classifyPurpose(body.text, { final: body.final === true, ...(deps.jev ? { jev: deps.jev } : {}) });
        if (classification.status === "SKIPPED") return reply.code(200).send({ stored: null, classification: { ...classification, confidenceBps: null } });
        update = { purpose: classification.purpose, source: classification.source ?? "INFERRED", confidenceBps: classification.confidenceBps };
      } else {
        return reply.code(400).send({ error: "INVALID_BODY" });
      }
      const stored = await setIntentPurpose(deps.pool, caller, id, update);
      if (stored === null) return reply.code(404).send({ error: "NOT_FOUND", message: "No such intent" });
      return reply.header("cache-control", "no-store").send({
        stored,
        classification: classification === null
          ? null
          : { ...classification, confidenceBps: classification.confidenceBps === null ? null : classification.confidenceBps.toString(10) },
      });
    } catch (error) {
      const mapped = toErrorResponse(error);
      if (mapped.statusCode === 500) request.log.error(error);
      return reply.code(mapped.statusCode).send(mapped.body);
    }
  });

  app.register(async (scope) => {
    // The signature covers the exact provider payload, so this route must
    // see them before any JSON parsing. The parser is scoped to this plugin;
    // every other route keeps Fastify's own JSON parser.
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => done(null, body),
    );

    scope.post("/webhooks/payout", async (request, reply) => {
      const payout = deps.payout;
      if (payout === undefined || (payout.provider === "rapyd" ? payout.rapydWebhook === undefined : payout.webhookSecret === null)) {
        return reply
          .code(503)
          .send({ error: "WEBHOOK_NOT_CONFIGURED", message: "No sandbox webhook secret is configured" });
      }
      const rawBody = request.body;
      const timestamp = request.headers["x-webhook-timestamp"];
      const signature = request.headers["x-webhook-signature"];
      if (typeof rawBody !== "string" || !(payout.provider === "rapyd"
        ? payout.rapydWebhook !== undefined && verifyRapydWebhook(payout.rapydWebhook, rawBody, request.headers)
        : payout.webhookSecret !== null && typeof timestamp === "string" && typeof signature === "string" &&
          verifyCashfreeWebhook(payout.webhookSecret, rawBody, timestamp, signature))) {
        return reply
          .code(401)
          .send({ error: "INVALID_SIGNATURE", message: "The webhook signature did not verify" });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return reply.code(400).send({ error: "INVALID_BODY", message: "The body is not JSON" });
      }
      const envelope = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<
        string,
        unknown
      >;
      const data = (
        typeof envelope.data === "object" && envelope.data !== null ? envelope.data : envelope
      ) as Record<string, unknown>;
      const rapyd = payout.provider === "rapyd" ? rapydWebhookEvent(parsed) : null;
      if (payout.provider === "rapyd" && rapyd === null) {
        return reply.code(200).send({ received: true, reconcileQueued: false });
      }
      const transferId = rapyd?.transferId ?? data.transfer_id;
      if (typeof transferId !== "string" || transferId.trim().length === 0) {
        return reply.code(400).send({ error: "INVALID_BODY", message: "transfer_id is required" });
      }

      try {
        // Keyed on the digest of the exact body, so a redelivered webhook is
        // a no-op. The claimed status is recorded as evidence only: nothing
        // here settles or fails an order. RECONCILE_ATTEMPT reads the status
        // from the provider itself before anything is attested.
        const bodyDigest = `0x${createHash("sha256").update(rawBody, "utf8").digest("hex")}` as Bytes32;
        const providerRefHash = providerRefHashFor(payout.provider, transferId);
        const eventId = "webhook:" + (rapyd?.id ?? bodyDigest);
        const attempt = await findAttemptByProviderRef(deps.pool, providerRefHash);
        if (rapyd === null || attempt !== null) {
          await recordProviderEvent(deps.pool, {
            provider: payout.provider, providerEventId: eventId, providerRefHash,
            providerStatus: rapyd === null && typeof data.status === "string"
              ? mapClaimedStatus(data.status) : ProviderStatus.UNKNOWN,
            payloadDigest: bodyDigest,
          });
        }
        if (attempt !== null) {
          await enqueueJob(deps.pool, {
            kind: JobKind.RECONCILE_ATTEMPT,
            dedupeKey: "reconcile-" + eventId,
            orderId: attempt.orderId,
            attemptNumber: attempt.attempt,
          });
        }
        return reply.code(200).send({ received: true, reconcileQueued: attempt !== null });
      } catch (error) {
        const mapped = toErrorResponse(error);
        if (mapped.statusCode === 500) {
          request.log.error(error);
        }
        return reply.code(mapped.statusCode).send(mapped.body);
      }
    });
  });

  return app;
}
