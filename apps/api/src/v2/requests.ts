import type { PoolClient } from "pg";
import {
  type CollectionSafety,
  type CreatePaymentRequest,
  type ListPaymentRequestsQuery,
  type MerchantPaymentStatus,
  type MerchantReconciliationView,
  type PaymentRequestState,
  type PaymentRequestView,
  type PublicRequestStatus,
  type PublicSettlementSummary,
  type ReconciledAttempt,
  type ReleaseReason,
  type ReservationState,
  type TransactionState,
  NOMINAL_USD_CONVENTION,
  NOMINAL_USD_CONVENTION_TEXT,
  NOMINAL_USD_CONVENTION_VERSION,
  buildCheckoutUrl,
  buildSolanaPayUrl,
  deriveMerchantPaymentStatus,
  evaluateUsdPricingGuard,
  settlementAmountOf,
  usdcDeviationBps,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type IdempotencyBinding, NO_BINDING } from "./idempotency.ts";
import { type V2Context, V2Error, appendStatusEvent, iso, lockOne, newId, randomReference, settlementAsset } from "./context.ts";
import { ASSET_KEYS } from "./market/coingecko.ts";
import { payoutExecutionOf, publicSettlementSummary } from "./settlement/status.ts";
import { allocatePaymentCode, liveCodeColumn, randomCodeSource } from "./payment-codes.ts";
import { span } from "./trace.ts";

/**
 * Merchant and personal payment requests: creation (USDC- or USD-priced),
 * cancellation, expiry, the authoritative merchant status, the public status
 * and the reconciliation view.
 */

/** A payment request row. */
export type RequestRow = {
  request_id: string;
  cluster: string;
  recipient_wallet: string;
  purpose: "MERCHANT" | "PERSONAL";
  usage: "SINGLE_USE" | "REUSABLE";
  amount_mode: "FIXED" | "PAYER_ENTERED";
  mint: string;
  decimals: number;
  amount_atomic: string | null;
  reference: string;
  label: string;
  message: string | null;
  state: PaymentRequestState;
  paid_intent_id: string | null;
  status_version: string;
  price_currency: "USD" | null;
  price_amount_minor: string | null;
  settlement_convention: string | null;
  convention_version: string | null;
  convention_accepted_at: Date | null;
  price_reference: { usdcUsdPrice: string; deviationBps: number; maxDeviationBps: number; observedAt: string; checkedAt: string } | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  /** Unretired payment code, when the query selected it (owner views only). Never part of the table. */
  payment_code?: string | null;
};

/**
 * Creates a payment request owned by the session wallet.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller; becomes the recipient.
 *   request - Parsed body.
 *
 * Returns:
 *   The owner view.
 *
 * Errors:
 *   V2Error CLUSTER_MISMATCH - If the body names another cluster.
 *   V2Error USD_PRICING_UNAVAILABLE - If USD pricing is paused by the reference guard.
 */
export async function createPaymentRequest(
  ctx: V2Context, principal: SessionPrincipal, request: CreatePaymentRequest, idempotency: IdempotencyBinding = NO_BINDING,
): Promise<PaymentRequestView> {
  if (request.cluster !== principal.cluster) {
    throw new V2Error("CLUSTER_MISMATCH", "This request is for another network than your session.");
  }
  const { row, status } = await insertPaymentRequest(ctx, principal.walletAddress, request, undefined, idempotency);
  return requestView(ctx, row, status);
}

/**
 * Inserts a payment request, runs `bind` in the same transaction (a USD bank
 * invoice records its settlement obligation there), then publishes version 1
 * of its public status.
 *
 * Inputs:
 *   ctx - Service context.
 *   recipientWallet - The wallet that receives the USDC: the merchant's own, or the settlement collection wallet.
 *   request - Parsed body.
 *   bind - Optional work inside the creating transaction.
 *   idempotency - Binds the new request to the caller's idempotency record in the same transaction (M6.2).
 *
 * Returns:
 *   The row and its status.
 *
 * Errors:
 *   V2Error USD_PRICING_UNAVAILABLE - If USD pricing is paused by the reference guard; errors thrown by bind.
 */
export async function insertPaymentRequest(
  ctx: V2Context,
  recipientWallet: string,
  request: CreatePaymentRequest,
  bind?: (client: PoolClient, row: RequestRow) => Promise<void>,
  idempotency: IdempotencyBinding = NO_BINDING,
): Promise<{ row: RequestRow; status: Awaited<ReturnType<typeof merchantStatus>> }> {
  const now = ctx.now();
  let priceReference: RequestRow["price_reference"] = null;
  if (request.pricing !== null) {
    const prices = await ctx.prices.read([ASSET_KEYS.USDC], now);
    const usdc = prices.get(ASSET_KEYS.USDC) ?? null;
    const guard = evaluateUsdPricingGuard(usdc === null ? null : { usdcUsdPrice: usdc.usdPrice, observedAt: usdc.observedAt },
      ctx.config.usdPricing, now);
    if (!guard.allowed || usdc === null) {
      throw new V2Error("USD_PRICING_UNAVAILABLE", "USD pricing is paused because the USDC reference price is unavailable or outside the allowed range.");
    }
    priceReference = {
      usdcUsdPrice: usdc.usdPrice, deviationBps: usdcDeviationBps(usdc.usdPrice), maxDeviationBps: ctx.config.usdPricing.maxDeviationBps,
      observedAt: usdc.observedAt, checkedAt: now.toISOString(),
    };
  }
  const asset = settlementAsset(request.cluster);
  const amountAtomic = settlementAmountOf(request);
  const requestId = newId();
  const expiresAt = request.expiresInSeconds === null ? null : new Date(now.getTime() + request.expiresInSeconds * 1000);
  return withTransaction(ctx.pool, async (client) => {
    const result = await client.query<RequestRow>(
      `INSERT INTO v2_payment_requests (
         request_id, cluster, recipient_wallet, purpose, usage, amount_mode, mint, decimals, amount_atomic, reference, label,
         message, state, price_currency, price_amount_minor, settlement_convention, convention_version, convention_accepted_at,
         price_reference, created_at, updated_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'OPEN', $13, $14, $15, $16, $17, $18, $19, $19, $20)
       RETURNING *`,
      [
        requestId, request.cluster, recipientWallet, request.purpose, request.usage, request.amountMode, asset.mint,
        asset.decimals, amountAtomic, randomReference(), request.label, request.message,
        request.pricing === null ? null : "USD", request.pricing?.amountMinor ?? null,
        request.pricing === null ? null : NOMINAL_USD_CONVENTION, request.pricing === null ? null : NOMINAL_USD_CONVENTION_VERSION,
        request.pricing === null ? null : now, priceReference === null ? null : JSON.stringify(priceReference), now, expiresAt,
      ],
    );
    const row = result.rows[0]!;
    // Every single-use request gets its six-digit code in this transaction, or is not created at all.
    if (row.usage === "SINGLE_USE") row.payment_code = await allocatePaymentCode(client, row, now, ctx.paymentCodeSource ?? randomCodeSource);
    if (bind !== undefined) await bind(client, row);
    await idempotency.bind(client, row.request_id);
    const status = await merchantStatus(client, row, payoutExecutionOf(ctx));
    await appendStatusEvent(client, "request", row.request_id, 1, row.cluster as never, publicStatusOf(row, status), now);
    return { row, status };
  });
}

/**
 * Reads the authoritative merchant status of a request.
 *
 * Inputs:
 *   client - Database client (inside the caller's transaction when it holds locks).
 *   row - The request.
 *
 * Returns:
 *   The payment status and collection safety.
 *
 * Errors: DatabaseError from pg.
 */
export async function merchantStatus(
  client: PoolClient, row: RequestRow, payoutExecution?: boolean,
): Promise<{ payment: MerchantPaymentStatus; collection: CollectionSafety; settlement: PublicSettlementSummary | null }> {
  const reservation = await client.query<{ state: ReservationState; release_reason: ReleaseReason | null; attempt_state: TransactionState | null }>(
    `SELECT r.state, r.release_reason, t.state AS attempt_state
       FROM v2_request_reservations r
       LEFT JOIN LATERAL (SELECT state FROM v2_transactions WHERE intent_id = r.intent_id ORDER BY attempt_number DESC LIMIT 1) t ON true
      WHERE r.request_id = $1
      ORDER BY (r.state IN ('ACTIVE', 'SETTLED')) DESC, r.created_at DESC
      LIMIT 1`,
    [row.request_id],
  );
  const latestSigned = row.usage === "REUSABLE" ? await client.query<{ state: TransactionState }>(
    `SELECT t.state FROM v2_transactions t JOIN v2_payment_intents i ON i.intent_id = t.intent_id
      WHERE i.payment_request_id = $1 AND t.signature IS NOT NULL ORDER BY t.created_at DESC LIMIT 1`,
    [row.request_id],
  ) : null;
  const mismatch = await client.query(
    `SELECT 1 FROM v2_observed_transfers WHERE request_id = $1 AND classification = 'AMOUNT_MISMATCH' AND resolved_at IS NULL LIMIT 1`,
    [row.request_id],
  );
  // On an open single-use invoice, money may already have arrived outside the checkout.
  const external = row.usage === "SINGLE_USE" && row.state === "OPEN" ? await client.query(
    `SELECT 1 FROM v2_observed_transfers WHERE request_id = $1 AND classification IN ('EXTERNAL_MATCH', 'NEEDS_REVIEW') AND resolved_at IS NULL LIMIT 1`,
    [row.request_id],
  ) : null;
  const r = reservation.rows[0];
  const settlement = await publicSettlementSummary(client, row, payoutExecution);
  return { settlement, ...deriveMerchantPaymentStatus({
    usage: row.usage,
    requestState: row.state,
    reservation: r === undefined ? null : { state: r.state, attemptState: r.attempt_state, releaseReason: r.release_reason },
    latestSignedAttemptState: latestSigned?.rows[0]?.state ?? null,
    unresolvedAmountMismatch: (mismatch.rowCount ?? 0) > 0,
    unresolvedExternalTransfer: (external?.rowCount ?? 0) > 0,
  }) };
}

/**
 * Builds the public, privacy-safe status of a request.
 *
 * Inputs:
 *   row - The request.
 *   status - Its merchant status.
 *
 * Returns:
 *   The public status.
 *
 * Errors: None.
 */
export function publicStatusOf(row: RequestRow, status: { payment: MerchantPaymentStatus; collection: CollectionSafety; settlement?: PublicSettlementSummary | null }): PublicRequestStatus {
  return {
    reference: row.reference as never,
    cluster: row.cluster as never,
    purpose: row.purpose,
    usage: row.usage,
    state: row.state,
    payment: status.payment,
    safeToCollectAnother: status.collection.safeToCollectAnother,
    statusVersion: Number(row.status_version),
    asset: { symbol: settlementAsset(row.cluster as never).symbol, decimals: row.decimals },
    amountAtomic: row.amount_atomic as never,
    pricing: row.price_currency === null ? null : { currency: "USD", amountMinor: row.price_amount_minor as never, convention: NOMINAL_USD_CONVENTION },
    label: row.label,
    expiresAt: iso(row.expires_at) as never,
    updatedAt: row.updated_at.toISOString() as never,
    settlement: status.settlement ?? null,
  };
}

/**
 * Builds the owner view of a request.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - The request.
 *   status - Its merchant status.
 *
 * Returns:
 *   The view.
 *
 * Errors: None.
 */
export function requestView(ctx: V2Context, row: RequestRow, status: { payment: MerchantPaymentStatus; collection: CollectionSafety }): PaymentRequestView {
  const asset = settlementAsset(row.cluster as never);
  const pricing: UsdPricingViewOrNull = row.price_currency === null || row.price_reference === null ? null : {
    currency: "USD",
    amountMinor: row.price_amount_minor as never,
    convention: NOMINAL_USD_CONVENTION,
    conventionVersion: row.convention_version!,
    disclosure: NOMINAL_USD_CONVENTION_TEXT,
    acceptedAt: row.convention_accepted_at!.toISOString() as never,
    settlementAtomic: row.amount_atomic as never,
    referenceCheck: { source: "coingecko", ...row.price_reference } as never,
  };
  return {
    requestId: row.request_id as never,
    reference: row.reference as never,
    cluster: row.cluster as never,
    purpose: row.purpose,
    usage: row.usage,
    amountMode: row.amount_mode,
    recipientWallet: row.recipient_wallet as never,
    asset,
    amountAtomic: row.amount_atomic as never,
    pricing,
    label: row.label,
    message: row.message,
    state: row.state,
    payment: status.payment,
    collection: status.collection,
    statusVersion: Number(row.status_version),
    checkoutUrl: buildCheckoutUrl(ctx.config.webOrigin, row.reference as never),
    solanaPayUrl: row.usage === "SINGLE_USE" ? null : buildSolanaPayUrl({
      recipientWallet: row.recipient_wallet as never, asset, amountAtomic: row.amount_atomic as never,
      reference: row.reference as never, label: row.label, message: row.message,
    }),
    createdAt: row.created_at.toISOString() as never,
    updatedAt: row.updated_at.toISOString() as never,
    expiresAt: iso(row.expires_at) as never,
    paidIntentId: row.paid_intent_id as never,
    // Shown only while the invoice can still be paid; a paid, cancelled or expired invoice's code is never displayed again.
    paymentCode: row.state === "OPEN" && row.expires_at !== null && row.expires_at > ctx.now() ? (row.payment_code ?? null) as never : null,
  };
}

type UsdPricingViewOrNull = PaymentRequestView["pricing"];

/**
 * Locks a request row. Every transition that touches a request takes this
 * lock first (lock order: request, intent, attempt, budget).
 *
 * Inputs:
 *   client - Transaction client.
 *   requestId - Request id.
 *
 * Returns:
 *   The locked row, or null.
 *
 * Errors: DatabaseError from pg.
 */
export function lockRequest(client: PoolClient, requestId: string): Promise<RequestRow | null> {
  return lockOne<RequestRow>(client, `SELECT * FROM v2_payment_requests WHERE request_id = $1 FOR UPDATE`, [requestId]);
}

/**
 * Records a change to a request or its authoritative payment: increments
 * statusVersion and publishes the new public status.
 *
 * Inputs:
 *   client - Transaction client holding the request lock.
 *   requestId - Request id.
 *   changes - Optional state change.
 *   now - Time.
 *
 * Returns:
 *   The updated row.
 *
 * Errors: DatabaseError from pg.
 */
export async function bumpRequest(
  client: PoolClient,
  requestId: string,
  now: Date,
  changes: { state?: PaymentRequestState; paidIntentId?: string } = {},
): Promise<RequestRow> {
  return span("publish.requestStatus", async () => {
    const result = await client.query<RequestRow>(
      `UPDATE v2_payment_requests
          SET status_version = status_version + 1, updated_at = GREATEST($2, updated_at),
              state = COALESCE($3, state), paid_intent_id = COALESCE($4, paid_intent_id)
        WHERE request_id = $1 RETURNING *`,
      [requestId, now, changes.state ?? null, changes.paidIntentId ?? null],
    );
    const row = result.rows[0]!;
    // The stored event payload keeps the switch-independent wording (no context here); every read is worded live.
    const status = await merchantStatus(client, row);
    await appendStatusEvent(client, "request", row.request_id, Number(row.status_version), row.cluster as never, publicStatusOf(row, status), now);
    return row;
  });
}

/**
 * Reads a request for its owner.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller.
 *   requestId - Request id.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown, or not the caller's.
 */
export async function readPaymentRequest(ctx: V2Context, principal: SessionPrincipal, requestId: string): Promise<PaymentRequestView> {
  const client = await ctx.pool.connect();
  try {
    const row = await ownedRequest(client, principal, requestId);
    row.payment_code = await liveCodeOf(client, row.request_id);
    return requestView(ctx, row, await merchantStatus(client, row, payoutExecutionOf(ctx)));
  } finally {
    client.release();
  }
}

/**
 * The unretired code of a request, whatever its state; requestView decides whether to show it.
 *
 * Inputs:
 *   client - Database client.
 *   requestId - Request id.
 *
 * Returns:
 *   The code, or null when the request never had one or it was retired.
 *
 * Errors: DatabaseError from pg.
 */
export async function liveCodeOf(client: PoolClient, requestId: string): Promise<string | null> {
  const found = await client.query<{ code: string }>(`SELECT code FROM v2_payment_codes WHERE request_id = $1 AND retired_at IS NULL`, [requestId]);
  return found.rows[0]?.code ?? null;
}

/**
 * Lists the caller's own wallet-merchant and personal requests, newest first,
 * so a merchant screen can recover its active invoice from server state.
 * `state: OPEN` returns only requests that can still be paid (not expired).
 * Bank-settled invoices are listed by GET /v2/merchant/invoices instead.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller; only requests where they are the recipient, on the session cluster.
 *   query - State filter and limit.
 *
 * Returns:
 *   The owner views.
 *
 * Errors: DatabaseError from pg.
 */
export async function listPaymentRequests(
  ctx: V2Context, principal: SessionPrincipal, query: ListPaymentRequestsQuery,
): Promise<{ items: PaymentRequestView[]; nextCursor: string | null }> {
  const now = ctx.now();
  // The cursor is the opaque form of the last row's id; the position is read back from that row, so timestamps keep full precision.
  let after: string | null = null;
  if (query.cursor !== null) {
    const hex = Buffer.from(query.cursor, "base64url").toString("hex");
    if (!/^[0-9a-f]{32}$/u.test(hex)) throw new V2Error("VALIDATION_FAILED", "The cursor is not valid.", null, "cursor");
    after = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const client = await ctx.pool.connect();
  try {
    const params: unknown[] = [principal.walletAddress, principal.cluster, now, query.limit + 1];
    let filter = "";
    if (query.state !== null) {
      params.push(query.state);
      filter += query.state === "OPEN" ? ` AND r.state = $${params.length} AND (r.expires_at IS NULL OR r.expires_at > $3)` : ` AND r.state = $${params.length}`;
    }
    if (after !== null) {
      params.push(after);
      filter += ` AND (r.created_at, r.request_id) < (SELECT p.created_at, p.request_id FROM v2_payment_requests p
                      WHERE p.request_id = $${params.length} AND p.recipient_wallet = $1 AND p.cluster = $2)`;
    }
    const rows = await client.query<RequestRow>(
      `SELECT r.*, ${liveCodeColumn("$3")} FROM v2_payment_requests r
        WHERE r.recipient_wallet = $1 AND r.cluster = $2
          AND NOT EXISTS (SELECT 1 FROM v2_settlement_obligations o WHERE o.request_id = r.request_id)${filter}
        ORDER BY r.created_at DESC, r.request_id DESC LIMIT $4`, params);
    const page = rows.rows.slice(0, query.limit);
    const items: PaymentRequestView[] = [];
    for (const row of page) items.push(requestView(ctx, row, await merchantStatus(client, row, payoutExecutionOf(ctx))));
    const last = page.at(-1);
    const nextCursor = rows.rows.length > query.limit && last !== undefined ? Buffer.from(last.request_id.replaceAll("-", ""), "hex").toString("base64url") : null;
    return { items, nextCursor };
  } finally {
    client.release();
  }
}

/**
 * Loads a request owned by the caller.
 *
 * Inputs:
 *   client - Database client.
 *   principal - Caller.
 *   requestId - Request id.
 *   lock - Take the row lock.
 *
 * Returns:
 *   The row.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown, or owned by someone else or on another cluster.
 */
async function ownedRequest(client: PoolClient, principal: SessionPrincipal, requestId: string, lock = false): Promise<RequestRow> {
  const row = await lockOne<RequestRow>(client,
    // A USD bank invoice belongs to its merchant, never to the settlement collection wallet that receives the USDC.
    `SELECT * FROM v2_payment_requests WHERE request_id = $1 AND recipient_wallet = $2 AND cluster = $3
        AND NOT EXISTS (SELECT 1 FROM v2_settlement_obligations o WHERE o.request_id = v2_payment_requests.request_id)${lock ? " FOR UPDATE" : ""}`,
    [requestId, principal.walletAddress, principal.cluster]);
  if (row === null) throw new V2Error("NOT_FOUND", "Payment request not found.");
  return row;
}

/**
 * Cancels an open request that no payment holds.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Owner.
 *   requestId - Request id.
 *
 * Returns:
 *   The updated view (or the current one when it is already cancelled).
 *
 * Errors:
 *   V2Error REQUEST_IN_PROGRESS - A payment holds the request.
 *   V2Error INVALID_STATE - Paid or expired.
 *   V2Error NOT_FOUND - Unknown or not the caller's.
 */
export async function cancelPaymentRequest(ctx: V2Context, principal: SessionPrincipal, requestId: string): Promise<PaymentRequestView> {
  return withTransaction(ctx.pool, async (client) => cancelLockedRequest(ctx, client, await ownedRequest(client, principal, requestId, true)));
}

/**
 * Cancels a request the caller has already authorised and locked.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Transaction holding the request lock.
 *   row - The locked request.
 *
 * Returns:
 *   The updated view (or the current one when it is already cancelled).
 *
 * Errors:
 *   V2Error REQUEST_IN_PROGRESS - A payment holds the request.
 *   V2Error INVALID_STATE - Paid or expired.
 */
export async function cancelLockedRequest(ctx: V2Context, client: PoolClient, row: RequestRow): Promise<PaymentRequestView> {
  const requestId = row.request_id;
  const status = await merchantStatus(client, row, payoutExecutionOf(ctx));
  if (row.state === "CANCELLED") return requestView(ctx, row, status);
  if (row.state !== "OPEN") throw new V2Error("INVALID_STATE", `This request is ${row.state.toLowerCase()} and cannot be cancelled.`);
  const active = await client.query(`SELECT 1 FROM v2_request_reservations WHERE request_id = $1 AND state = 'ACTIVE'`, [requestId]);
  if ((active.rowCount ?? 0) > 0) {
    throw new V2Error("REQUEST_IN_PROGRESS", "A payment for this request is still being processed, so it cannot be cancelled.", {
      kind: "REQUEST_STATUS", reference: row.reference as never, state: row.state, payment: status.payment, statusVersion: Number(row.status_version),
    });
  }
  const updated = await bumpRequest(client, requestId, ctx.now(), { state: "CANCELLED" });
  return requestView(ctx, updated, await merchantStatus(client, updated, payoutExecutionOf(ctx)));
}

/**
 * Expires open requests past their expiry that no payment holds. A reserved
 * request is skipped: it resolves with its payment.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Number of requests expired.
 *
 * Errors: DatabaseError from pg.
 */
export async function expireRequests(ctx: V2Context): Promise<number> {
  const due = await ctx.pool.query<{ request_id: string }>(
    `SELECT request_id FROM v2_payment_requests r
      WHERE state = 'OPEN' AND expires_at <= $1 AND cluster = $2
        AND NOT EXISTS (SELECT 1 FROM v2_request_reservations x WHERE x.request_id = r.request_id AND x.state = 'ACTIVE')
      LIMIT 100`,
    [ctx.now(), ctx.cluster],
  );
  let count = 0;
  for (const { request_id } of due.rows) {
    const expired = await withTransaction(ctx.pool, async (client) => {
      const row = await lockRequest(client, request_id);
      if (row === null || row.state !== "OPEN" || row.expires_at === null || row.expires_at > ctx.now()) return false;
      const active = await client.query(`SELECT 1 FROM v2_request_reservations WHERE request_id = $1 AND state = 'ACTIVE'`, [request_id]);
      if ((active.rowCount ?? 0) > 0) return false;
      await bumpRequest(client, request_id, ctx.now(), { state: "EXPIRED" });
      return true;
    });
    if (expired) count += 1;
  }
  return count;
}

/**
 * Public status by reference.
 *
 * Inputs:
 *   ctx - Service context.
 *   reference - Request reference.
 *
 * Returns:
 *   The public status.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown reference on this cluster.
 */
export async function publicRequestStatus(ctx: V2Context, reference: string): Promise<PublicRequestStatus> {
  const client = await ctx.pool.connect();
  try {
    const row = await lockOne<RequestRow>(client, `SELECT * FROM v2_payment_requests WHERE reference = $1 AND cluster = $2`, [reference, ctx.cluster]);
    if (row === null) throw new V2Error("NOT_FOUND", "Payment request not found.");
    return publicStatusOf(row, await merchantStatus(client, row, payoutExecutionOf(ctx)));
  } finally {
    client.release();
  }
}

/**
 * Owner reconciliation view: authoritative attempt, attempt history and
 * observed transfers.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Owner.
 *   requestId - Request id.
 *
 * Returns:
 *   The reconciliation view.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown or not the caller's.
 */
export async function reconciliationView(ctx: V2Context, principal: SessionPrincipal, requestId: string): Promise<MerchantReconciliationView> {
  const client = await ctx.pool.connect();
  try {
    return await reconciliationOf(ctx, client, await ownedRequest(client, principal, requestId));
  } finally {
    client.release();
  }
}

/**
 * Reconciliation view of a request the caller is already authorised for.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Database client.
 *   row - The request.
 *
 * Returns:
 *   The reconciliation view.
 *
 * Errors: DatabaseError from pg.
 */
export async function reconciliationOf(ctx: V2Context, client: PoolClient, row: RequestRow): Promise<MerchantReconciliationView> {
  const requestId = row.request_id;
  {
    const status = await merchantStatus(client, row, payoutExecutionOf(ctx));
    const attempts = await client.query<{
      intent_id: string; attempt_id: string; payer_wallet: string; intent_state: string; attempt_state: string;
      reservation_id: string; reservation_state: ReservationState; release_reason: ReleaseReason | null; signature: string | null;
      receipt_id: string | null; amount_received_atomic: string | null; confirmed_at: Date | null; finalized_at: Date | null;
      failure_code: string | null; created_at: Date;
    }>(
      `SELECT i.intent_id, t.prepared_transaction_id AS attempt_id, i.payer_wallet, i.state AS intent_state, t.state AS attempt_state,
              r.reservation_id, r.state AS reservation_state, r.release_reason, t.signature,
              rc.receipt_id, rc.amount_received_atomic, t.confirmed_at, t.finalized_at, i.failure_code, t.created_at
         FROM v2_transactions t
         JOIN v2_payment_intents i ON i.intent_id = t.intent_id
         JOIN v2_request_reservations r ON r.reservation_id = t.reservation_id
         LEFT JOIN v2_receipts rc ON rc.prepared_transaction_id = t.prepared_transaction_id AND rc.status = 'ACTIVE'
        WHERE i.payment_request_id = $1
        ORDER BY t.created_at DESC LIMIT 50`,
      [requestId],
    );
    const mapped: ReconciledAttempt[] = attempts.rows.map((a) => ({
      intentId: a.intent_id as never, attemptId: a.attempt_id as never, payerWallet: a.payer_wallet as never,
      intentState: a.intent_state as never, attemptState: a.attempt_state as never,
      reservation: { reservationId: a.reservation_id as never, state: a.reservation_state, releaseReason: a.release_reason },
      signature: a.signature as never, receiptId: a.receipt_id as never, amountReceivedAtomic: a.amount_received_atomic as never,
      confirmedAt: iso(a.confirmed_at) as never, finalizedAt: iso(a.finalized_at) as never, failureCode: a.failure_code,
      createdAt: a.created_at.toISOString() as never,
    }));
    const observed = await client.query<{ signature: string; classification: string; mint: string; amount_atomic: string; commitment: string; slot: string; observed_at: Date; resolved_at: Date | null }>(
      `SELECT * FROM v2_observed_transfers WHERE request_id = $1 ORDER BY observed_at DESC LIMIT 50`, [requestId]);
    return {
      request: requestView(ctx, row, status),
      authoritativeAttempt: mapped.find((a) => a.reservation.state === "ACTIVE" || a.reservation.state === "SETTLED") ?? null,
      attempts: mapped,
      observedTransfers: observed.rows.map((t) => ({
        signature: t.signature as never, classification: t.classification as never, mint: t.mint as never,
        amountAtomic: t.amount_atomic as never, commitment: t.commitment as never, slot: t.slot as never,
        observedAt: t.observed_at.toISOString() as never, resolvedAt: iso(t.resolved_at) as never,
      })),
    };
  }
}
