import type { PoolClient } from "pg";
import {
  type CreateFiatInvoiceRequest,
  type MerchantReconciliationView,
  type MerchantSettlementView,
  type PaymentRequestView,
  type SettlementReceiptView,
  NOMINAL_USD_CONVENTION,
  NOMINAL_USD_CONVENTION_VERSION,
  SANDBOX_DELIVERY_CLAIM,
  SANDBOX_PAYOUT_COMPLETED_TEXT,
  type ReleaseReason,
  type ReservationState,
  type TransactionState,
  deriveMerchantPaymentStatus,
} from "@payblo/shared/v2";
import { type V2Context, V2Error, iso, newId, settlementAsset } from "../context.ts";
import { type IdempotencyBinding, NO_BINDING } from "../idempotency.ts";
import { associatedTokenAccount } from "../intents.ts";
import { withTransaction } from "../../db.ts";
import { resolveLockedTransfer } from "../observed.ts";
import { type RequestRow, cancelLockedRequest, insertPaymentRequest, lockRequest, merchantStatus, reconciliationOf, requestView, liveCodeOf } from "../requests.ts";
import { advisoryCapacityCheck, ensurePool } from "./liquidity.ts";
import type { MerchantPrincipal } from "./merchant-auth.ts";
import { canonicalDigest } from "./rapyd-usd.ts";
import { collectionAvailability } from "./merchant-auth.ts";
import { type ObligationRow, deriveSettlementFacts, payoutExecutionOf, settlementFacts, summaryOf } from "./status.ts";

/**
 * USD bank invoices: creation with frozen terms, the merchant's views and the
 * combined settlement receipt. Bank details enter only through the operator
 * tool; nothing here reads them from a request.
 */

export type FiatInvoiceView = { request: PaymentRequestView; settlement: MerchantSettlementView };

type BeneficiaryRow = { beneficiary_id: string; provider_beneficiary_id: string; display_name: string; account_last4: string };

/**
 * Creates a USD bank invoice: a single-use USD-priced request paid into the
 * settlement collection wallet, and its immutable obligation, in one transaction.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   body - Parsed body (amount in cents, label, message, expiry).
 *
 * Returns:
 *   The invoice view.
 *
 * Errors:
 *   V2Error SETTLEMENT_UNAVAILABLE - Not configured, or not devnet.
 *   V2Error BENEFICIARY_NOT_VERIFIED - No active beneficiary, or not the pinned one.
 *   V2Error USD_PRICING_UNAVAILABLE - The USDC reference guard is closed.
 */
export async function createFiatInvoice(
  ctx: V2Context, principal: MerchantPrincipal, body: CreateFiatInvoiceRequest, idempotency: IdempotencyBinding = NO_BINDING,
): Promise<FiatInvoiceView> {
  const settlement = ctx.settlement;
  if (settlement == null || ctx.cluster !== "solana-devnet") throw new V2Error("SETTLEMENT_UNAVAILABLE", "USD bank invoices are not available right now.");
  const beneficiary = (await ctx.pool.query<BeneficiaryRow>(
    `SELECT beneficiary_id, provider_beneficiary_id, display_name, account_last4 FROM v2_bank_beneficiaries WHERE merchant_id = $1 AND state = 'ACTIVE'`,
    [principal.merchantId])).rows[0];
  if (beneficiary === undefined || beneficiary.provider_beneficiary_id !== settlement.config.pinned.beneficiaryId) {
    throw new V2Error("BENEFICIARY_NOT_VERIFIED", "Payblo has not verified a bank account for this merchant yet.");
  }
  // M6.7 §C: never take a customer's payment into a route whose payout is intentionally paused, unless the operator
  // explicitly authorized held-payment test collections. Checked before anything is written (no invoice, no obligation).
  if (!collectionAvailability(ctx, true).accepting) {
    throw new V2Error("FIAT_PAYOUT_DISABLED", "USD payouts are paused, so new fiat payments are not being accepted. Use a crypto payment instead.");
  }
  const asset = settlementAsset(ctx.cluster);
  const collectionWallet = settlement.config.collectionWallet;
  const collectionTokenAccount = await associatedTokenAccount(collectionWallet, asset.mint);
  const now = ctx.now();
  await ensurePool(ctx.pool, settlement, now);
  // Advisory only: refuse an invoice that could not be paid now. Prepare keeps the authoritative locked check.
  await advisoryCapacityCheck(ctx, BigInt(body.amountMinor));
  const { row } = await insertPaymentRequest(ctx, collectionWallet, {
    cluster: ctx.cluster, purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic: null, mint: asset.mint as never,
    label: body.label, message: body.message, expiresInSeconds: body.expiresInSeconds,
    pricing: { currency: "USD", amountMinor: String(body.amountMinor) as never, convention: NOMINAL_USD_CONVENTION, acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION },
  }, async (client, request) => {
    const cents = BigInt(body.amountMinor);
    const terms = {
      version: 1, settlementMode: "USD_BANK_SANDBOX", environment: "SANDBOX", provider: "rapyd", cluster: ctx.cluster,
      requestId: request.request_id, reference: request.reference, merchantId: principal.merchantId,
      beneficiaryId: beneficiary.beneficiary_id, providerBeneficiaryId: beneficiary.provider_beneficiary_id, payoutMethod: "us_standard_ach_bank",
      poolId: settlement.config.poolId, collectionWallet, collectionTokenAccount, mint: asset.mint,
      usdAmountCents: cents.toString(), settlementAtomic: (cents * 10_000n).toString(), convention: NOMINAL_USD_CONVENTION,
      expiresAt: iso(request.expires_at), createdAt: now.toISOString(),
    };
    await client.query(
      `INSERT INTO v2_settlement_obligations (obligation_id, request_id, cluster, merchant_id, beneficiary_id, settlement_mode, environment, provider, pool_id,
         collection_wallet, collection_token_account, mint, usd_amount_cents, settlement_atomic, terms, terms_sha256, created_at)
       VALUES ($1, $2, $3, $4, $5, 'USD_BANK_SANDBOX', 'SANDBOX', 'rapyd', $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [newId(), request.request_id, ctx.cluster, principal.merchantId, beneficiary.beneficiary_id, settlement.config.poolId, collectionWallet,
        collectionTokenAccount, asset.mint, cents.toString(), (cents * 10_000n).toString(), JSON.stringify(terms),
        Buffer.from(canonicalDigest(terms), "hex"), now]);
  }, idempotency);
  return readFiatInvoice(ctx, principal, row.request_id);
}

/**
 * Reads one of the merchant's USD bank invoices.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   requestId - Request id.
 *
 * Returns:
 *   The invoice view.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown, or another merchant's.
 */
export async function readFiatInvoice(ctx: V2Context, principal: MerchantPrincipal, requestId: string): Promise<FiatInvoiceView> {
  const client = await ctx.pool.connect();
  try {
    const found = await ownedObligation(client, principal, requestId);
    return await invoiceView(ctx, client, found.obligation, found.request);
  } finally {
    client.release();
  }
}

/**
 * The merchant's most recent USD bank invoices.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *
 * Returns:
 *   Up to 50 invoices, newest first.
 *
 * Errors: DatabaseError from pg.
 */
export async function listFiatInvoices(ctx: V2Context, principal: MerchantPrincipal): Promise<{ items: FiatInvoiceView[] }> {
  const client = await ctx.pool.connect();
  try {
    const rows = await client.query<ObligationRow>(
      `SELECT * FROM v2_settlement_obligations WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 50`, [principal.merchantId]);
    // Set-based: a constant number of queries for the page (PERF-01 B4); tenant scope is the merchant_id filter above.
    return { items: await invoiceViews(ctx, client, rows.rows) };
  } finally {
    client.release();
  }
}

/**
 * The combined settlement receipt of an invoice.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   requestId - Request id.
 *
 * Returns:
 *   The receipt.
 *
 * Errors:
 *   V2Error NOT_FOUND - No such invoice, or no completed sandbox payout yet.
 */
export async function readSettlementReceipt(ctx: V2Context, principal: MerchantPrincipal, requestId: string): Promise<SettlementReceiptView> {
  const client = await ctx.pool.connect();
  try {
    const { obligation } = await ownedObligation(client, principal, requestId);
    // The currency comes from the payout row itself (constrained to USD), not from a constant.
    const r = (await client.query(`SELECT s.*, p.currency AS payout_currency FROM v2_settlement_receipts s
       JOIN v2_usd_payouts p ON p.payout_id = s.payout_id WHERE s.obligation_id = $1`, [obligation.obligation_id])).rows[0];
    if (r === undefined) throw new V2Error("NOT_FOUND", "There is no completed sandbox payout for this invoice yet.");
    return {
      settlementReceiptId: r.settlement_receipt_id, obligationId: r.obligation_id,
      collection: { cluster: "solana-devnet", signature: r.signature, slot: String(r.slot), finalizedAt: r.collection_finalized_at.toISOString(),
        collectionWallet: r.collection_wallet, amountReceivedAtomic: String(r.amount_received_atomic) },
      payout: { provider: "rapyd", environment: "SANDBOX", providerPayoutId: r.provider_payout_id, providerStatus: "Completed",
        paidAt: iso(r.provider_paid_at) as never, amountCents: Number(r.amount_cents), currency: r.payout_currency },
      deliveryClaim: SANDBOX_DELIVERY_CLAIM, statusText: SANDBOX_PAYOUT_COMPLETED_TEXT,
      evidenceSha256: (r.evidence_sha256 as Buffer).toString("hex"), createdAt: r.created_at.toISOString(),
    } as SettlementReceiptView;
  } finally {
    client.release();
  }
}

/**
 * Cancels one of the merchant's open USD bank invoices that no payment holds.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   requestId - Request id.
 *
 * Returns:
 *   The invoice view.
 *
 * Errors:
 *   V2Error NOT_FOUND (another merchant's or unknown), REQUEST_IN_PROGRESS (a payment holds it, or a transfer outside the
 *   checkout is unresolved), INVALID_STATE (paid or expired).
 */
export async function cancelFiatInvoice(ctx: V2Context, principal: MerchantPrincipal, requestId: string): Promise<FiatInvoiceView> {
  await withTransaction(ctx.pool, async (client) => {
    const owned = await client.query(`SELECT 1 FROM v2_settlement_obligations WHERE request_id = $1 AND merchant_id = $2`, [requestId, principal.merchantId]);
    if ((owned.rowCount ?? 0) === 0) throw new V2Error("NOT_FOUND", "Invoice not found.");
    const row = (await lockRequest(client, requestId))!;
    // Money that reached the collection wallet outside the checkout must be resolved first; cancelling would hide it.
    const external = await client.query(`SELECT 1 FROM v2_observed_transfers WHERE request_id = $1 AND resolved_at IS NULL LIMIT 1`, [requestId]);
    if ((external.rowCount ?? 0) > 0) {
      throw new V2Error("REQUEST_IN_PROGRESS", "A transfer for this invoice arrived outside the checkout. Resolve it before cancelling.");
    }
    await cancelLockedRequest(ctx, client, row);
  });
  return readFiatInvoice(ctx, principal, requestId);
}

/**
 * The merchant's reconciliation view of a USD bank invoice: attempts and observed transfers.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   requestId - Request id.
 *
 * Returns:
 *   The reconciliation view.
 *
 * Errors:
 *   V2Error NOT_FOUND.
 */
export async function fiatReconciliation(ctx: V2Context, principal: MerchantPrincipal, requestId: string): Promise<MerchantReconciliationView> {
  const client = await ctx.pool.connect();
  try {
    const { request } = await ownedObligation(client, principal, requestId);
    return await reconciliationOf(ctx, client, request);
  } finally {
    client.release();
  }
}

/**
 * Marks a transfer observed on one of the merchant's USD bank invoices resolved.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Merchant.
 *   requestId - Request id.
 *   signature - Transfer signature.
 *
 * Returns:
 *   The resolution time.
 *
 * Errors:
 *   V2Error NOT_FOUND.
 */
export async function resolveFiatObservedTransfer(ctx: V2Context, principal: MerchantPrincipal, requestId: string, signature: string): Promise<{ resolvedAt: string }> {
  return withTransaction(ctx.pool, async (client) => {
    const owned = await client.query(`SELECT 1 FROM v2_settlement_obligations WHERE request_id = $1 AND merchant_id = $2`, [requestId, principal.merchantId]);
    if ((owned.rowCount ?? 0) === 0) throw new V2Error("NOT_FOUND", "Invoice not found.");
    await lockRequest(client, requestId);
    return resolveLockedTransfer(ctx, client, requestId, signature);
  });
}

async function ownedObligation(client: PoolClient, principal: MerchantPrincipal, requestId: string): Promise<{ obligation: ObligationRow; request: RequestRow }> {
  const obligation = (await client.query<ObligationRow>(
    `SELECT * FROM v2_settlement_obligations WHERE request_id = $1 AND merchant_id = $2`, [requestId, principal.merchantId])).rows[0];
  if (obligation === undefined) throw new V2Error("NOT_FOUND", "Invoice not found.");
  const request = (await client.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [requestId])).rows[0]!;
  return { obligation, request };
}

async function invoiceView(ctx: V2Context, client: PoolClient, obligation: ObligationRow, request: RequestRow): Promise<FiatInvoiceView> {
  const status = await merchantStatus(client, request, payoutExecutionOf(ctx));
  const facts = await settlementFacts(client, obligation, request.state);
  const beneficiary = (await client.query<BeneficiaryRow>(
    `SELECT beneficiary_id, provider_beneficiary_id, display_name, account_last4 FROM v2_bank_beneficiaries WHERE beneficiary_id = $1`,
    [obligation.beneficiary_id])).rows[0]!;
  const evidence = facts.attemptId === null ? null : (await client.query<EvidenceRow>(
    `SELECT signature, landed_slot, finalized_at FROM v2_transactions WHERE prepared_transaction_id = $1`, [facts.attemptId])).rows[0] ?? null;
  const payout = (await client.query(`SELECT * FROM v2_usd_payouts WHERE obligation_id = $1`, [obligation.obligation_id])).rows[0];
  const reservedByPayment = ((await client.query(`SELECT 1 FROM v2_request_reservations WHERE request_id = $1 AND state = 'ACTIVE'`,
    [request.request_id])).rowCount ?? 0) > 0;
  const unresolvedTransfers = ((await client.query(`SELECT 1 FROM v2_observed_transfers WHERE request_id = $1 AND resolved_at IS NULL LIMIT 1`,
    [request.request_id])).rowCount ?? 0) > 0;
  return assembleInvoiceView(ctx, {
    obligation, request, status, facts, beneficiary, evidence, payout, reservedByPayment, unresolvedTransfers,
    liveCode: await liveCodeOf(client, request.request_id),
  });
}

type EvidenceRow = { signature: string | null; landed_slot: string | null; finalized_at: Date | null };

/**
 * Builds an invoice view from its facts. Pure: the single read and the set-based list feed it the same facts.
 *
 * Inputs:
 *   ctx - Service context.
 *   parts - The obligation, request, merchant status, settlement facts, beneficiary, collection evidence, payout row,
 *     whether a payment holds the request, whether an observed transfer is unresolved, and the live payment code.
 *
 * Returns:
 *   The view.
 *
 * Errors: None.
 */
function assembleInvoiceView(ctx: V2Context, parts: {
  obligation: ObligationRow; request: RequestRow; status: Awaited<ReturnType<typeof merchantStatus>>; facts: Awaited<ReturnType<typeof settlementFacts>>;
  beneficiary: BeneficiaryRow; evidence: EvidenceRow | null; payout: Record<string, any> | undefined; reservedByPayment: boolean;
  unresolvedTransfers: boolean; liveCode: string | null;
}): FiatInvoiceView {
  const { obligation, request, status, facts, beneficiary, evidence, payout, reservedByPayment, unresolvedTransfers } = parts;
  const settlement: MerchantSettlementView = {
    ...summaryOf(request.state, facts, payoutExecutionOf(ctx)),
    obligationId: obligation.obligation_id as never,
    usdAmountCents: Number(obligation.usd_amount_cents),
    settlementAtomic: String(obligation.settlement_atomic),
    collectionWallet: obligation.collection_wallet as never,
    termsSha256: obligation.terms_sha256.toString("hex"),
    beneficiary: { displayName: beneficiary.display_name, accountLast4: beneficiary.account_last4, payoutMethod: "us_standard_ach_bank", provider: "rapyd", environment: "SANDBOX" },
    liquidity: { state: facts.liquidity, amountCents: facts.liquidityAmountCents },
    collectionEvidence: evidence === null || evidence.signature === null || evidence.landed_slot === null ? null
      : { signature: evidence.signature as never, slot: String(evidence.landed_slot), finalizedAt: iso(evidence.finalized_at) as never },
    payoutEvidence: payout === undefined ? null : {
      providerPayoutId: payout.provider_payout_id, providerStatus: payout.provider_status, acceptedAt: iso(payout.accepted_at) as never,
      completedAt: iso(payout.completed_at) as never, failureCode: payout.failure_code ?? payout.review_reason ?? null, deliveryClaim: SANDBOX_DELIVERY_CLAIM,
    },
    actions: {
      cancelInvoice: request.state === "OPEN" && !reservedByPayment && !unresolvedTransfers,
      resolveObservedTransfers: unresolvedTransfers,
      // Only an open invoice whose collection never started (or failed on chain) may be paid again; a payout problem never re-opens it.
      customerMayPayAgain: request.state === "OPEN" && status.collection.safeToCollectAnother && (facts.collection === "NOT_STARTED" || facts.collection === "FAILED"),
      payoutRecovery: payout !== undefined && (payout.state === "PAYOUT_FAILED" || payout.state === "RECONCILIATION_REQUIRED") ? "OPERATOR_REVIEW" : "NONE",
    },
  };
  // The QR code and the six-digit code are two ways into the same invoice; the view decides whether the code is still shown.
  return { request: requestView(ctx, { ...request, payment_code: parts.liveCode }, status), settlement };
}

/**
 * Invoice views for a page of obligations with a constant number of queries (PERF-01 B4), each equal to the single
 * read of the same invoice (the history contract test checks this across lifecycle states).
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Database client.
 *   obligations - The page, in display order; all the same merchant's.
 *
 * Returns:
 *   The views, in the same order.
 *
 * Errors: DatabaseError from pg.
 */
async function invoiceViews(ctx: V2Context, client: PoolClient, obligations: ObligationRow[]): Promise<FiatInvoiceView[]> {
  if (obligations.length === 0) return [];
  const requestIds = obligations.map((o) => o.request_id);
  const obligationIds = obligations.map((o) => o.obligation_id);
  const requests = new Map((await client.query<RequestRow>(
    `SELECT * FROM v2_payment_requests WHERE request_id = ANY($1::uuid[])`, [requestIds])).rows.map((r) => [r.request_id, r]));
  // merchantStatus's reservation (ACTIVE or SETTLED first, then newest) with its latest attempt, and whether any is ACTIVE.
  const reservations = new Map((await client.query<{ request_id: string; state: ReservationState; release_reason: ReleaseReason | null; attempt_state: TransactionState | null; any_active: boolean }>(
    `SELECT DISTINCT ON (r.request_id) r.request_id, r.state, r.release_reason, t.state AS attempt_state,
            bool_or(r.state = 'ACTIVE') OVER (PARTITION BY r.request_id) AS any_active
       FROM v2_request_reservations r
       LEFT JOIN LATERAL (SELECT state FROM v2_transactions WHERE intent_id = r.intent_id ORDER BY attempt_number DESC LIMIT 1) t ON true
      WHERE r.request_id = ANY($1::uuid[])
      ORDER BY r.request_id, (r.state IN ('ACTIVE', 'SETTLED')) DESC, r.created_at DESC`, [requestIds])).rows.map((r) => [r.request_id, r]));
  const reusable = [...requests.values()].filter((r) => r.usage === "REUSABLE").map((r) => r.request_id);
  const latestSigned = reusable.length === 0 ? new Map<string, TransactionState>() : new Map((await client.query<{ request_id: string; state: TransactionState }>(
    `SELECT DISTINCT ON (i.payment_request_id) i.payment_request_id AS request_id, t.state
       FROM v2_transactions t JOIN v2_payment_intents i ON i.intent_id = t.intent_id
      WHERE i.payment_request_id = ANY($1::uuid[]) AND t.signature IS NOT NULL
      ORDER BY i.payment_request_id, t.created_at DESC`, [reusable])).rows.map((r) => [r.request_id, r.state]));
  const transfers = new Map((await client.query<{ request_id: string; mismatch: boolean; external: boolean; unresolved: boolean }>(
    `SELECT request_id,
            bool_or(classification = 'AMOUNT_MISMATCH' AND resolved_at IS NULL) AS mismatch,
            bool_or(classification IN ('EXTERNAL_MATCH', 'NEEDS_REVIEW') AND resolved_at IS NULL) AS external,
            bool_or(resolved_at IS NULL) AS unresolved
       FROM v2_observed_transfers WHERE request_id = ANY($1::uuid[]) GROUP BY request_id`, [requestIds])).rows.map((r) => [r.request_id, r]));
  // settlementFacts's USD reservation (ACTIVE or SETTLED first, then newest) with its attempt's state.
  const usd = new Map((await client.query<{ obligation_id: string; state: "ACTIVE" | "SETTLED" | "RELEASED"; amount_cents: string; prepared_transaction_id: string; attempt_state: string | null }>(
    `SELECT DISTINCT ON (u.obligation_id) u.obligation_id, u.state, u.amount_cents, u.prepared_transaction_id, t.state AS attempt_state
       FROM v2_usd_liquidity_reservations u LEFT JOIN v2_transactions t ON t.prepared_transaction_id = u.prepared_transaction_id
      WHERE u.obligation_id = ANY($1::uuid[])
      ORDER BY u.obligation_id, (u.state IN ('ACTIVE', 'SETTLED')) DESC, u.created_at DESC`, [obligationIds])).rows.map((r) => [r.obligation_id, r]));
  const payouts = new Map((await client.query(`SELECT * FROM v2_usd_payouts WHERE obligation_id = ANY($1::uuid[])`, [obligationIds])).rows
    .map((r) => [r.obligation_id as string, r as Record<string, any>]));
  const beneficiaries = new Map((await client.query<BeneficiaryRow>(
    `SELECT beneficiary_id, provider_beneficiary_id, display_name, account_last4 FROM v2_bank_beneficiaries WHERE beneficiary_id = ANY($1::uuid[])`,
    [[...new Set(obligations.map((o) => o.beneficiary_id))]])).rows.map((r) => [r.beneficiary_id, r]));
  const attemptIds = [...usd.values()].map((r) => r.prepared_transaction_id).filter((id): id is string => id !== null);
  const evidence = attemptIds.length === 0 ? new Map<string, EvidenceRow>() : new Map((await client.query<EvidenceRow & { prepared_transaction_id: string }>(
    `SELECT prepared_transaction_id, signature, landed_slot, finalized_at FROM v2_transactions WHERE prepared_transaction_id = ANY($1::uuid[])`, [attemptIds])).rows
    .map((r) => [r.prepared_transaction_id, { signature: r.signature, landed_slot: r.landed_slot, finalized_at: r.finalized_at }]));
  const codes = new Map((await client.query<{ request_id: string; code: string }>(
    `SELECT request_id, code FROM v2_payment_codes WHERE request_id = ANY($1::uuid[]) AND retired_at IS NULL`, [requestIds])).rows.map((r) => [r.request_id, r.code]));

  return obligations.map((obligation) => {
    const request = requests.get(obligation.request_id)!;
    const reservation = reservations.get(request.request_id);
    const transfer = transfers.get(request.request_id);
    const facts = deriveSettlementFacts(usd.get(obligation.obligation_id), payouts.get(obligation.obligation_id)?.state, request.state);
    const status = {
      settlement: summaryOf(request.state as never, facts, payoutExecutionOf(ctx)),
      ...deriveMerchantPaymentStatus({
        usage: request.usage,
        requestState: request.state,
        reservation: reservation === undefined ? null : { state: reservation.state, attemptState: reservation.attempt_state, releaseReason: reservation.release_reason },
        latestSignedAttemptState: request.usage === "REUSABLE" ? latestSigned.get(request.request_id) ?? null : null,
        unresolvedAmountMismatch: transfer?.mismatch === true,
        unresolvedExternalTransfer: request.usage === "SINGLE_USE" && request.state === "OPEN" && transfer?.external === true,
      }),
    };
    return assembleInvoiceView(ctx, {
      obligation, request, status, facts, beneficiary: beneficiaries.get(obligation.beneficiary_id!)!,
      evidence: facts.attemptId === null ? null : evidence.get(facts.attemptId) ?? null,
      payout: payouts.get(obligation.obligation_id), reservedByPayment: reservation?.any_active === true, unresolvedTransfers: transfer?.unresolved === true,
      liveCode: codes.get(request.request_id) ?? null,
    });
  });
}
