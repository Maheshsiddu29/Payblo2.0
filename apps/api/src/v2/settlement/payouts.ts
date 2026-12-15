import type { PoolClient } from "pg";
import { recordRefundObligations } from "./refunds.ts";
import { type UsdPayoutState, CLUSTER_PROFILES } from "@payblo/shared/v2";
import { withTransaction } from "../../db.ts";
import { RapydError } from "../../providers/rapyd.ts";
import { type V2Context, lockOne, newId, sha256 } from "../context.ts";
import { bumpRequest, lockRequest } from "../requests.ts";
import { authorizationBlock, consumeAuthorization } from "./authorizations.ts";
import { observeLiquidity, releaseUncollectedReservations } from "./liquidity.ts";
import {
  FAILED_PROVIDER_STATUSES,
  PENDING_PROVIDER_STATUSES,
  type ProviderPayout,
  USD_PAYOUT_METHOD,
  buildUsdPayoutBody,
  canonicalDigest,
  centsToDecimal,
  parseProviderPayout,
  usdMerchantReference,
} from "./rapyd-usd.ts";
import type { ObligationRow } from "./status.ts";
import { INR_CONFIRMATION_WINDOW_MS, INR_PAYOUT_METHOD, type InrBounds, buildInrPayoutBody, inrConfirmationKey, inrConfirmationTerms, inrExecutable } from "./inr.ts";

/**
 * The USD payout worker.
 *
 * 1. A payout is recorded only for a collection verified at finalized
 *    commitment on every verifier endpoint (an ACTIVE finalized receipt whose
 *    recipient, token account, mint and amount equal the obligation's). An RPC
 *    acceptance or a wallet signature is never enough.
 * 2. The record (merchant reference, exact request and its digest) is
 *    committed before any provider call. One payout per obligation and per
 *    collection receipt is enforced by unique constraints.
 * 3. Nothing is sent unless V2_USD_PAYOUT_EXECUTION=enabled. The move to
 *    SUBMITTED is committed before the create call, so a crash after the
 *    provider executed leaves SUBMITTED, never PAYOUT_PENDING.
 * 4. Exactly one create call per payout, ever. Rapyd documents its idempotency
 *    key only as preventing duplicate objects (no retention window, no rule for
 *    a changed body) and does not document merchant-reference uniqueness, so a
 *    resend is never provably safe. SUBMITTED is resolved only by reference
 *    lookups and reads; an empty lookup may be stale. If nothing is visible
 *    after unresolvedAfterMs, the payout needs reconciliation, its liquidity
 *    stays reserved, and nothing is sent.
 * 5. Every state after SUBMITTED comes from an authoritative provider read
 *    checked against the stored request. A webhook only triggers such a read.
 * 3a. Nothing is sent without an operation-level authorization (M6.2.3, migration 022) bound to that exact payout:
 *    environment, provider, beneficiary, currency, maximum amount, its ACTIVE reservation, pool, expiry and state. It
 *    is checked before any provider call and consumed in the fence transaction; the database refuses the fence
 *    without it. Aggregate limits remain as a second, independent defense.
 * 6. The sandbox completion call is sent only when
 *    V2_USD_SANDBOX_COMPLETION=enabled, once per payout, and its response is
 *    ignored: the next authoritative read decides.
 */

export type PayoutRow = {
  payout_id: string;
  obligation_id: string;
  collection_receipt_id: string;
  liquidity_reservation_id: string;
  pool_id: string;
  merchant_reference: string;
  provider_sender_id: string;
  provider_beneficiary_id: string;
  provider_wallet_id: string;
  amount_cents: string;
  request_body: Record<string, unknown>;
  request_sha256: Buffer;
  state: UsdPayoutState;
  provider_payout_id: string | null;
  provider_status: string | null;
  submit_count: number;
  last_submitted_at: Date | null;
  completion_requested_at: Date | null;
  review_reason: string | null;
  created_at: Date;
  /** 026. USD rows: 'USD' and the INR fields null / 0. */
  payout_currency?: "USD" | "INR";
  payout_minor?: string | null;
  provider_fee_max_cents?: string | null;
  fx_reference_rate?: string | null;
  fx_max_move_bps?: number | null;
  confirm_count?: number;
  confirm_requested_at?: Date | null;
  fx_terms?: { rate: string; senderCents: string; feeCents: string; debitCents: string } | null;
  last_evidence?: { record?: unknown; digest?: unknown; readAt?: unknown } | null;
  last_evidence_sha256?: Buffer | null;
  confirmed_debit_cents?: string | null;
};

/** The INR bounds of a payout row, or null for a USD payout. */
export function inrBoundsOf(row: PayoutRow): InrBounds | null {
  if (row.payout_currency !== "INR") return null;
  return { paise: BigInt(row.payout_minor!), referenceRate: BigInt(row.fx_reference_rate!), maxMoveBps: Number(row.fx_max_move_bps),
    providerFeeMaxCents: BigInt(row.provider_fee_max_cents!), debitMaxCents: BigInt(row.amount_cents) };
}

/** The INR terms an obligation froze at authorization (026), or null for USD. */
function inrTermsOf(obligation: ObligationRow): { paise: bigint; referenceRate: string; maxMoveBps: number; providerFeeMaxCents: bigint } | null {
  if (obligation.payout_currency !== "INR") return null;
  const inr = (obligation.terms as { inr?: { paise?: string; referenceRate?: string; maxMoveBps?: number; providerFeeMaxCents?: string } }).inr;
  if (inr === undefined || String(inr.paise) !== String(obligation.payout_minor) || !/^[1-9]\d{0,19}$/.test(String(inr.referenceRate ?? ""))
      || !Number.isInteger(inr.maxMoveBps) || !/^\d{1,3}$/.test(String(inr.providerFeeMaxCents ?? ""))) return null;
  return { paise: BigInt(obligation.payout_minor!), referenceRate: String(inr.referenceRate), maxMoveBps: inr.maxMoveBps!, providerFeeMaxCents: BigInt(inr.providerFeeMaxCents!) };
}

export type PayoutOutcome = "HELD" | "WAITING" | "SUBMITTED" | "ACCEPTED" | "COMPLETED" | "FAILED" | "REVIEW" | "UNCHANGED";

type ReceiptRow = {
  receipt_id: string; intent_id: string; status: string; commitment: string; recipient_wallet: string; recipient_token_account: string;
  mint: string; amount_received_atomic: string; signature: string; slot: string; finalized_at: Date | null; cluster: string;
};

/**
 * Whether a finalized receipt is exactly the obligation's collection.
 *
 * Inputs:
 *   obligation - Obligation.
 *   receipt - Candidate receipt.
 *   paidIntentId - The request's paid intent.
 *
 * Returns:
 *   Null when it matches, or the first mismatch.
 *
 * Errors: None.
 */
export function collectionMismatch(obligation: ObligationRow, receipt: ReceiptRow, paidIntentId: string | null): string | null {
  if (receipt.status !== "ACTIVE" || receipt.commitment !== "finalized" || receipt.finalized_at === null) return "NOT_FINALIZED";
  if (receipt.intent_id !== paidIntentId) return "NOT_THE_PAID_INTENT";
  if (receipt.cluster !== obligation.cluster || obligation.cluster !== "solana-devnet") return "CLUSTER";
  if (receipt.recipient_wallet !== obligation.collection_wallet) return "COLLECTION_WALLET";
  if (receipt.recipient_token_account !== obligation.collection_token_account) return "COLLECTION_TOKEN_ACCOUNT";
  if (receipt.mint !== obligation.mint || obligation.mint !== CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint) return "MINT";
  if (BigInt(receipt.amount_received_atomic) !== BigInt(obligation.settlement_atomic)) return "AMOUNT";
  return null;
}

async function mark(client: PoolClient | V2Context["pool"], obligationId: string, stage: string, at: Date): Promise<void> {
  await client.query(`INSERT INTO v2_settlement_marks (obligation_id, stage, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [obligationId, stage, at]);
}

/**
 * Records a PAYOUT_PENDING payout for every obligation whose collection is
 * verified final and has none yet. Mismatched collections are recorded as
 * RECONCILIATION_REQUIRED and are never sent.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *
 * Returns:
 *   Number of payouts recorded.
 *
 * Errors: DatabaseError from pg.
 */
export async function recordPayouts(ctx: V2Context): Promise<number> {
  const due = await ctx.pool.query<{ obligation_id: string; request_id: string }>(
    `SELECT o.obligation_id, o.request_id FROM v2_settlement_obligations o
       JOIN v2_payment_requests r ON r.request_id = o.request_id
      WHERE r.state = 'PAID' AND o.cluster = $1 AND NOT EXISTS (SELECT 1 FROM v2_usd_payouts p WHERE p.obligation_id = o.obligation_id)
      LIMIT 50`, [ctx.cluster]);
  let recorded = 0;
  for (const { obligation_id, request_id } of due.rows) {
    if (await recordPayoutFor(ctx, obligation_id, request_id)) recorded += 1;
  }
  return recorded;
}

/**
 * Records the payout for one request's obligation when its collection is verified final and none exists yet: the
 * scoped form of recordPayouts that the event-driven dispatcher calls on the request's PAID status event.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *   requestId - Payment request.
 *
 * Returns:
 *   The request's payout id and state (recorded now or earlier), or null when there is no payout to make yet.
 *
 * Errors: DatabaseError from pg.
 */
export async function recordPayoutForRequest(ctx: V2Context, requestId: string): Promise<{ payoutId: string; state: string; recordedNow: boolean } | null> {
  const row = (await ctx.pool.query<{ obligation_id: string; payout_id: string | null; state: string | null; request_state: string }>(
    `SELECT o.obligation_id, p.payout_id, p.state, r.state AS request_state FROM v2_settlement_obligations o
       JOIN v2_payment_requests r ON r.request_id = o.request_id
       LEFT JOIN v2_usd_payouts p ON p.obligation_id = o.obligation_id
      WHERE o.request_id = $1 AND o.cluster = $2`, [requestId, ctx.cluster])).rows[0];
  if (row === undefined) return null;
  if (row.payout_id !== null) return { payoutId: row.payout_id, state: row.state!, recordedNow: false };
  if (row.request_state !== "PAID") return null;
  const recordedNow = await recordPayoutFor(ctx, row.obligation_id, requestId);
  const after = (await ctx.pool.query<{ payout_id: string; state: string }>(
    `SELECT payout_id, state FROM v2_usd_payouts WHERE obligation_id = $1`, [row.obligation_id])).rows[0];
  return after === undefined ? null : { payoutId: after.payout_id, state: after.state, recordedNow };
}

/**
 * The payout destination an obligation authorizes.
 *
 * Inputs:
 *   obligation - The obligation.
 *   merchantBeneficiaryId - The pinned, operator-verified merchant beneficiary.
 *
 * Returns:
 *   The provider beneficiary and its entity type; beneficiaryId null when a remittance obligation lacks its snapshot.
 *
 * Errors: None.
 */
export function payeeOf(obligation: ObligationRow, merchantBeneficiaryId: string): { kind: "MERCHANT_BENEFICIARY" | "REMITTANCE_RECIPIENT"; beneficiaryId: string | null; entityType: "company" | "individual" } {
  if ((obligation.payee_kind ?? "MERCHANT_BENEFICIARY") === "MERCHANT_BENEFICIARY") return { kind: "MERCHANT_BENEFICIARY", beneficiaryId: merchantBeneficiaryId, entityType: "company" };
  const snapshot = (obligation.terms as { payee?: { providerBeneficiaryId?: unknown } }).payee?.providerBeneficiaryId;
  return { kind: "REMITTANCE_RECIPIENT", beneficiaryId: typeof snapshot === "string" && /^beneficiary_[0-9a-f]{32}$/.test(snapshot) ? snapshot : null, entityType: "individual" };
}

/** Records one obligation's payout in one transaction; false when it is not due or already recorded. */
async function recordPayoutFor(ctx: V2Context, obligation_id: string, request_id: string): Promise<boolean> {
  const settlement = ctx.settlement!;
  {
    const done = await withTransaction(ctx.pool, async (client) => {
      const request = await lockRequest(client, request_id);
      if (request === null || request.state !== "PAID") return false;
      if ((await client.query(`SELECT 1 FROM v2_usd_payouts WHERE obligation_id = $1`, [obligation_id])).rowCount) return false;
      const obligation = (await client.query<ObligationRow>(`SELECT * FROM v2_settlement_obligations WHERE obligation_id = $1`, [obligation_id])).rows[0]!;
      const receipt = (await client.query<ReceiptRow>(
        `SELECT * FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE' AND commitment = 'finalized'`, [request.paid_intent_id])).rows[0];
      const reservation = (await client.query<{ reservation_id: string; amount_cents: string }>(
        `SELECT reservation_id, amount_cents FROM v2_usd_liquidity_reservations WHERE obligation_id = $1 AND intent_id = $2 AND state = 'ACTIVE' FOR UPDATE`,
        [obligation_id, request.paid_intent_id])).rows[0];
      if (receipt === undefined || reservation === undefined) return false;
      const mismatch = collectionMismatch(obligation, receipt, request.paid_intent_id);
      const amount = BigInt(obligation.usd_amount_cents);
      const reference = usdMerchantReference(obligation_id);
      const pinned = settlement.config.pinned;
      // The destination comes from the obligation: the pinned, operator-verified merchant beneficiary, or the remittance
      // recipient's provider beneficiary frozen in the obligation's immutable terms at authorization (021). Never from
      // the recipient row as it is now, and never from a request.
      const payee = payeeOf(obligation, pinned.beneficiaryId);
      // No valid frozen destination: record nothing (never fall back to another account). Unreachable through the API,
      // which writes the snapshot with the obligation; the obligation stays visible to reconciliation.
      if (payee.beneficiaryId === null) return false;
      // 026: an INR obligation pays its exact paise from the same USD wallet; amount stays the maximum USD debit.
      const inr = inrTermsOf(obligation);
      if (obligation.payout_currency === "INR" && inr === null) return false;
      // INR pays from the same USD wallet but through the INR sender (purpose code); without one nothing is recorded.
      const senderId = inr === null ? pinned.senderId : settlement.config.inr?.senderId ?? null;
      if (senderId === null) return false;
      const body = inr === null ? buildUsdPayoutBody({ ...pinned, beneficiaryId: payee.beneficiaryId }, amount, reference, payee.entityType)
        : buildInrPayoutBody({ senderId, walletId: pinned.walletId }, payee.beneficiaryId, inr.paise, reference);
      const now = ctx.now();
      const pinnedMismatch = obligation.pool_id !== settlement.config.poolId ? "POOL_CHANGED" : null;
      const review = mismatch === null && pinnedMismatch === null && BigInt(reservation.amount_cents) === amount ? null
        : `COLLECTION_MISMATCH:${mismatch ?? pinnedMismatch ?? "RESERVATION_AMOUNT"}`;
      await client.query(
        `INSERT INTO v2_usd_payouts (payout_id, obligation_id, collection_receipt_id, liquidity_reservation_id, pool_id, provider, environment, payout_method,
           merchant_reference, provider_sender_id, provider_beneficiary_id, provider_wallet_id, amount_cents, currency, request_body, request_sha256,
           state, review_reason, created_at, updated_at, payout_currency, payout_minor, provider_fee_max_cents, fx_reference_rate, fx_max_move_bps)
         VALUES ($1, $2, $3, $4, $5, 'rapyd', 'SANDBOX', $6, $7, $8, $9, $10, $11, 'USD', $12, $13, $14, $15, $16, $16, $17, $18, $19, $20, $21)`,
        [newId(), obligation_id, receipt.receipt_id, reservation.reservation_id, obligation.pool_id, inr === null ? USD_PAYOUT_METHOD : INR_PAYOUT_METHOD, reference,
          senderId, payee.beneficiaryId, pinned.walletId, amount.toString(), JSON.stringify(body), Buffer.from(canonicalDigest(body), "hex"),
          review === null ? "PAYOUT_PENDING" : "RECONCILIATION_REQUIRED", review, now, inr === null ? "USD" : "INR", inr?.paise.toString() ?? null,
          inr?.providerFeeMaxCents.toString() ?? null, inr?.referenceRate ?? null, inr?.maxMoveBps ?? null]);
      await mark(client, obligation_id, "COLLECTION_FINALIZED_OBSERVED", now);
      await mark(client, obligation_id, "PAYOUT_RECORDED", now);
      await bumpRequest(client, request_id, now);
      return true;
    });
    return done;
  }
}

/**
 * Checks a provider record against the stored request.
 *
 * Inputs:
 *   row - Payout.
 *   found - Provider record.
 *
 * Returns:
 *   Null when it binds, or the first mismatch.
 *
 * Errors: None.
 */
export function bindingMismatch(row: PayoutRow, found: ProviderPayout): string | null {
  if (found.merchantReference !== row.merchant_reference) return "REFERENCE";
  if (row.provider_payout_id !== null && found.id !== row.provider_payout_id) return "PAYOUT_ID";
  if (found.beneficiaryId !== row.provider_beneficiary_id) return "BENEFICIARY";
  if (found.senderId !== row.provider_sender_id) return "SENDER";
  if (found.walletIds.length !== 1 || found.walletIds[0] !== row.provider_wallet_id) return "WALLET";
  // The funding wallet is always debited in USD.
  if (found.senderCurrency !== "" && found.senderCurrency !== "USD") return "SENDER_CURRENCY";
  if (row.payout_currency === "INR") {
    if (found.currency !== "INR") return "CURRENCY";
    if (found.amountCents !== BigInt(row.payout_minor!)) return "AMOUNT";
    if (found.payoutMethod !== INR_PAYOUT_METHOD) return "METHOD";
    // After the one confirmation the provider's economics must stay exactly what was confirmed (never above the bound).
    // Missing figures after confirmation are a mismatch (fail closed), as for USD.
    if (row.fx_terms != null && found.senderAmountCents?.toString() !== row.fx_terms.senderCents) return "SENDER_AMOUNT";
    if (row.fx_terms != null && found.walletDebitCents?.toString() !== row.fx_terms.debitCents) return "WALLET_DEBIT";
    return null;
  }
  if (found.currency !== "USD") return "CURRENCY";
  if (found.amountCents !== BigInt(row.amount_cents)) return "AMOUNT";
  if (found.payoutMethod !== USD_PAYOUT_METHOD) return "METHOD";
  // Provider debit reconciliation (USD to USD, PAY-07 hotfix). This runs on the provider's record, i.e. AFTER creation: it
  // cannot prevent or undo a debit. It stops the separately approved completion when the stated debit is not exactly the
  // payout amount. A missing or unreadable debit figure is treated as a mismatch (fail closed), not as agreement.
  if (found.senderCurrency !== "USD") return "SENDER_CURRENCY";
  if (found.senderAmountCents !== BigInt(row.amount_cents)) return "SENDER_AMOUNT";
  if (found.walletDebitCents !== BigInt(row.amount_cents)) return "WALLET_DEBIT";
  return null;
}

/**
 * Applies an authoritative provider record to a payout, in one transaction
 * with its request lock: state, evidence, reservation, receipt and status event.
 *
 * Inputs:
 *   ctx - Service context.
 *   payoutId - Payout.
 *   found - Provider record read just now.
 *
 * Returns:
 *   The outcome.
 *
 * Errors: DatabaseError from pg.
 */
export async function applyProviderRecord(ctx: V2Context, payoutId: string, found: ProviderPayout): Promise<PayoutOutcome> {
  const now = ctx.now();
  const requestId = (await ctx.pool.query<{ request_id: string }>(
    `SELECT o.request_id FROM v2_usd_payouts p JOIN v2_settlement_obligations o ON o.obligation_id = p.obligation_id WHERE p.payout_id = $1`, [payoutId])).rows[0]!.request_id;
  return withTransaction<PayoutOutcome>(ctx.pool, async (client) => {
    await lockRequest(client, requestId);
    const row = (await lockOne<PayoutRow>(client, `SELECT * FROM v2_usd_payouts WHERE payout_id = $1 FOR UPDATE`, [payoutId]))!;
    if (row.state === "PAYOUT_FAILED" || (row.state === "PAYOUT_PENDING")) return "UNCHANGED";
    if (row.review_reason?.startsWith("COLLECTION_MISMATCH") === true) return "REVIEW";
    // An INR payout refused at confirmation stays in review while the provider still holds it unconfirmed: it is never
    // re-checked into a confirmation automatically. A terminal provider status (expired, canceled) still applies below.
    if (row.payout_currency === "INR" && row.state === "RECONCILIATION_REQUIRED" && row.review_reason?.startsWith("INR_") === true &&
        (row.confirm_count ?? 0) === 0 && found.status === "Confirmation") return "REVIEW";
    const evidence = { record: found.record, digest: found.digest, readAt: now.toISOString() };
    const mismatch = bindingMismatch(row, found);
    let target: UsdPayoutState;
    let review: string | null = null;
    let failure: string | null = null;
    if (mismatch !== null) {
      target = "RECONCILIATION_REQUIRED";
      review = `PROVIDER_RECORD_MISMATCH:${mismatch}`;
    } else if (found.status === "Completed") {
      const due = row.payout_currency === "INR" ? BigInt(row.payout_minor!) : BigInt(row.amount_cents);
      // An INR payout completes only after its one bounded confirmation (026 CHECK enforces it too).
      if (row.payout_currency === "INR" && row.confirm_count !== 1) { target = "RECONCILIATION_REQUIRED"; review = "INR_COMPLETED_WITHOUT_CONFIRMATION"; }
      else if (found.paidCents === due) target = "SANDBOX_COMPLETED";
      else { target = "RECONCILIATION_REQUIRED"; review = "PAID_AMOUNT_MISMATCH"; }
    } else if (FAILED_PROVIDER_STATUSES.has(found.status)) {
      if (row.state === "SANDBOX_COMPLETED") { target = "RECONCILIATION_REQUIRED"; review = `REVERSED_AFTER_COMPLETION:${found.status}`; }
      else { target = "PAYOUT_FAILED"; failure = `PROVIDER_${found.status.toUpperCase()}`; }
    } else if (PENDING_PROVIDER_STATUSES.has(found.status)) {
      target = row.state === "SANDBOX_COMPLETED" ? "SANDBOX_COMPLETED" : "PAYOUT_ACCEPTED";
    } else {
      target = "RECONCILIATION_REQUIRED";
      review = `UNRECOGNISED_PROVIDER_STATUS:${found.status.slice(0, 32)}`;
    }
    if (row.state === "SANDBOX_COMPLETED" && target !== "RECONCILIATION_REQUIRED") target = "SANDBOX_COMPLETED";
    // Financial review is sticky (owner invariant, 2026-12-15): once a payout is in RECONCILIATION_REQUIRED, no provider
    // status update moves it anywhere (not accepted, completed or failed). The read below is still recorded as evidence;
    // only an explicit operator reconciliation, outside this function, may resolve the review.
    if (row.state === "RECONCILIATION_REQUIRED") target = "RECONCILIATION_REQUIRED";
    const bindId = mismatch === null ? found.id : null;
    await client.query(
      `UPDATE v2_usd_payouts SET provider_payout_id = COALESCE(provider_payout_id, $2), provider_status = $3, last_evidence = $4, last_evidence_sha256 = $5,
              last_reconciled_at = $6, updated_at = $6 WHERE payout_id = $1`,
      [payoutId, bindId, found.status, JSON.stringify(evidence), sha256(found.digest), now]);
    if (target === row.state) return "UNCHANGED";
    // The table moves SUBMITTED -> PAYOUT_ACCEPTED -> SANDBOX_COMPLETED; a record seen first as Completed takes both steps.
    if (target === "SANDBOX_COMPLETED" && row.state === "SUBMITTED") {
      await client.query(`UPDATE v2_usd_payouts SET state = 'PAYOUT_ACCEPTED', accepted_at = COALESCE(accepted_at, $2) WHERE payout_id = $1`, [payoutId, now]);
    }
    await client.query(
      `UPDATE v2_usd_payouts SET state = $2,
              accepted_at = CASE WHEN $2 IN ('PAYOUT_ACCEPTED', 'SANDBOX_COMPLETED') THEN COALESCE(accepted_at, $3) ELSE accepted_at END,
              completed_at = CASE WHEN $2 = 'SANDBOX_COMPLETED' THEN COALESCE(completed_at, $3) ELSE completed_at END,
              failed_at = CASE WHEN $2 = 'PAYOUT_FAILED' THEN $3 ELSE failed_at END,
              failure_code = COALESCE($4, failure_code), review_reason = COALESCE($5, review_reason)
        WHERE payout_id = $1`,
      [payoutId, target, now, failure, review ?? (target === "RECONCILIATION_REQUIRED" ? "UNSPECIFIED" : null)]);
    if (target === "PAYOUT_ACCEPTED" || target === "SANDBOX_COMPLETED") await mark(client, row.obligation_id, "PAYOUT_ACCEPTED_OBSERVED", now);
    if (target === "SANDBOX_COMPLETED") {
      await mark(client, row.obligation_id, "SANDBOX_COMPLETION_OBSERVED", now);
      await client.query(`UPDATE v2_usd_liquidity_reservations SET state = 'SETTLED', settled_at = $2 WHERE reservation_id = $1 AND state = 'ACTIVE'`,
        [row.liquidity_reservation_id, now]);
      await writeSettlementReceipt(client, row, found, now);
    }
    if (target === "PAYOUT_FAILED") {
      await mark(client, row.obligation_id, "PAYOUT_FAILED_OBSERVED", now);
      await client.query(`UPDATE v2_usd_liquidity_reservations SET state = 'RELEASED', release_reason = 'PAYOUT_FAILED_VERIFIED', released_at = $2
        WHERE reservation_id = $1 AND state = 'ACTIVE'`, [row.liquidity_reservation_id, now]);
    }
    await bumpRequest(client, requestId, now);
    if (target === "SANDBOX_COMPLETED" || target === "PAYOUT_FAILED") await mark(client, row.obligation_id, "MERCHANT_PAYOUT_NOTIFIED", ctx.now());
    return target === "SANDBOX_COMPLETED" ? "COMPLETED" : target === "PAYOUT_FAILED" ? "FAILED" : target === "PAYOUT_ACCEPTED" ? "ACCEPTED" : "REVIEW";
  });
}

async function writeSettlementReceipt(client: PoolClient, row: PayoutRow, found: ProviderPayout, now: Date): Promise<void> {
  const c = (await client.query<{ signature: string; slot: string; finalized_at: Date; recipient_wallet: string; amount_received_atomic: string; cluster: string }>(
    `SELECT signature, slot, finalized_at, recipient_wallet, amount_received_atomic, cluster FROM v2_receipts WHERE receipt_id = $1`, [row.collection_receipt_id])).rows[0]!;
  const evidence = {
    collection: { receiptId: row.collection_receipt_id, signature: c.signature, slot: String(c.slot), finalizedAt: c.finalized_at.toISOString() },
    payout: { payoutId: row.payout_id, provider: found.record, digest: found.digest }, deliveryClaim: "SIMULATED_NO_BANK_CREDIT",
    ...(row.payout_currency === "INR" ? { inr: { paise: row.payout_minor, maxDebitCents: row.amount_cents, confirmed: row.fx_terms } } : {}),
  };
  await client.query(
    `INSERT INTO v2_settlement_receipts (settlement_receipt_id, obligation_id, payout_id, collection_receipt_id, cluster, signature, slot, collection_finalized_at,
       collection_wallet, amount_received_atomic, provider, environment, provider_payout_id, provider_status, provider_paid_at, amount_cents, delivery_claim,
       evidence_sha256, created_at, payout_currency, payout_minor, usd_debit_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'rapyd', 'SANDBOX', $11, 'Completed', $12, $13, 'SIMULATED_NO_BANK_CREDIT', $14, $15, $16, $17, $18)
     ON CONFLICT (obligation_id) DO NOTHING`,
    [newId(), row.obligation_id, row.payout_id, row.collection_receipt_id, c.cluster, c.signature, c.slot, c.finalized_at, c.recipient_wallet,
      c.amount_received_atomic, found.id, found.paidAt, row.amount_cents, Buffer.from(canonicalDigest(evidence), "hex"), now,
      row.payout_currency ?? "USD", row.payout_currency === "INR" ? row.payout_minor : null, row.payout_currency === "INR" ? row.confirmed_debit_cents : null]);
}

async function toReview(ctx: V2Context, payoutId: string, reason: string): Promise<PayoutOutcome> {
  const now = ctx.now();
  const requestId = (await ctx.pool.query<{ request_id: string }>(
    `SELECT o.request_id FROM v2_usd_payouts p JOIN v2_settlement_obligations o ON o.obligation_id = p.obligation_id WHERE p.payout_id = $1`, [payoutId])).rows[0]!.request_id;
  return withTransaction(ctx.pool, async (client) => {
    await lockRequest(client, requestId);
    const moved = await client.query(`UPDATE v2_usd_payouts SET state = 'RECONCILIATION_REQUIRED', review_reason = $2, updated_at = $3
      WHERE payout_id = $1 AND state IN ('PAYOUT_PENDING', 'SUBMITTED', 'PAYOUT_ACCEPTED')`, [payoutId, reason, now]);
    if ((moved.rowCount ?? 0) > 0) await bumpRequest(client, requestId, now);
    return "REVIEW" as const;
  });
}

/**
 * Reads the provider for a payout and applies what it says. Used by the
 * worker for every state after SUBMITTED and by webhooks. Never creates.
 *
 * Inputs:
 *   ctx - Service context.
 *   payoutId - Payout.
 *
 * Returns:
 *   The outcome; WAITING when the provider has no record yet.
 *
 * Errors:
 *   RapydError - Provider read failure.
 */
export async function readAuthoritative(ctx: V2Context, payoutId: string): Promise<PayoutOutcome> {
  const settlement = ctx.settlement!;
  const row = (await ctx.pool.query<PayoutRow>(`SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [payoutId])).rows[0]!;
  if (row.state === "PAYOUT_PENDING" || row.state === "PAYOUT_FAILED") return "UNCHANGED";
  if (row.review_reason?.startsWith("COLLECTION_MISMATCH") === true) return "REVIEW";
  if (row.provider_payout_id !== null) {
    const found = await settlement.provider.getPayout(row.provider_payout_id);
    if (found === null) {
      // Rapyd Sandbox serves no payout in status Confirmation, by id or by reference (demo06d 12-10, INR-Q1 and INR-Q2
      // 12-15; readable again once confirmed). For an INR payout whose last authenticated record is that state, an
      // unknown id is not a lost payout: the recorded create response stands, and the reference listing still decides
      // a duplicate or a newer record. Anything else that disappears needs review.
      if (row.payout_currency === "INR" && row.provider_status === "Confirmation") {
        const listed = await settlement.provider.findByReference(row.merchant_reference);
        if (listed.length > 1) return toReview(ctx, payoutId, "DUPLICATE_PROVIDER_RECORDS");
        if (listed.length === 1) return applyProviderRecord(ctx, payoutId, listed[0]!);
        return "WAITING";
      }
      return toReview(ctx, payoutId, "PROVIDER_LOST_PAYOUT");
    }
    return applyProviderRecord(ctx, payoutId, found);
  }
  const found = await settlement.provider.findByReference(row.merchant_reference);
  if (found.length > 1) return toReview(ctx, payoutId, "DUPLICATE_PROVIDER_RECORDS");
  if (found.length === 1) return applyProviderRecord(ctx, payoutId, found[0]!);
  return "WAITING";
}

/**
 * Re-checks the provider before money moves: breaker, balance (net of
 * foreign pending payouts), pinned sender and beneficiary.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - Payout.
 *
 * Returns:
 *   Null when clear, HELD for a temporary condition, or a review reason.
 *
 * Errors:
 *   RapydError - Provider read failure.
 */
async function preflightSend(ctx: V2Context, row: PayoutRow): Promise<null | "HELD" | string> {
  const settlement = ctx.settlement!;
  const { pinned, limits } = settlement.config;
  const obligation = (await ctx.pool.query<ObligationRow>(`SELECT * FROM v2_settlement_obligations WHERE obligation_id = $1`, [row.obligation_id])).rows[0]!;
  const payee = payeeOf(obligation, pinned.beneficiaryId);
  const expectedSender = row.payout_currency === "INR" ? settlement.config.inr?.senderId ?? null : pinned.senderId;
  // 026: INR payouts are a separately enabled destination currency; until it is enabled, its sender configured and the
  // unconfirmed-FX flow qualified, they wait HELD before any provider call.
  if (row.payout_currency === "INR" && !inrExecutable(settlement.config.inr)) return "HELD";
  if (row.provider_sender_id !== expectedSender || row.provider_beneficiary_id !== payee.beneficiaryId || row.provider_wallet_id !== pinned.walletId ||
      row.pool_id !== settlement.config.poolId) return "PINNED_IDENTITY_CHANGED";
  if (payee.kind === "REMITTANCE_RECIPIENT") {
    // A second, separately enabled destination type: off unless V2_REMITTANCE_PAYOUTS=sandbox (the payout waits HELD).
    if (settlement.config.remittancePayouts !== true) return "HELD";
    const blocked = await remittancePayeeBlocked(ctx, obligation, row);
    if (blocked !== null) return blocked;
  }
  if (BigInt(row.amount_cents) > limits.maxPayoutCents) return "ABOVE_PAYOUT_LIMIT";
  if (canonicalDigest(row.request_body) !== row.request_sha256.toString("hex")) return "REQUEST_DIGEST_MISMATCH";
  const cumulative = (await ctx.pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0)::text AS total FROM v2_usd_payouts WHERE pool_id = $1 AND state <> 'PAYOUT_FAILED' AND submit_count > 0`,
    [row.pool_id])).rows[0]!.total;
  if (BigInt(cumulative) + (row.submit_count === 0 ? BigInt(row.amount_cents) : 0n) > limits.maxCumulativeCents) return "HELD";
  // The fresh provider reads are independent: one round trip instead of three. Every one must pass before a send.
  const [pool, beneficiary, sender] = await Promise.all([observeLiquidity(ctx),
    settlement.provider.readBeneficiary(payee.beneficiaryId!), settlement.provider.readSender(expectedSender!)]);
  if (pool.breaker_reason !== null) return "HELD";
  const available = BigInt(pool.observed_available_cents ?? "0") - BigInt(pool.observed_foreign_pending_cents ?? "0");
  if (available < BigInt(row.amount_cents)) return "HELD";
  // The provider's own record of the destination must still be exactly what was authorized.
  const [country, currency] = row.payout_currency === "INR" ? ["IN", "INR"] : ["US", "USD"];
  if (beneficiary.id !== payee.beneficiaryId || String(beneficiary.country).toUpperCase() !== country || String(beneficiary.currency).toUpperCase() !== currency ||
      beneficiary.entity_type !== payee.entityType || beneficiary.category !== "bank") {
    return payee.kind === "MERCHANT_BENEFICIARY" ? "PINNED_BENEFICIARY_INVALID" : "RECIPIENT_PROVIDER_MISMATCH";
  }
  if (sender.id !== expectedSender || String(sender.country).toUpperCase() !== "US" || String(sender.currency).toUpperCase() !== "USD" ||
      sender.entity_type !== "company") return "PINNED_SENDER_INVALID";
  // in_ach_bank requires a sender purpose code (R1); a personal remittance must say so.
  if (row.payout_currency === "INR" && sender.purpose_code !== "inward_remittance") return "INR_SENDER_PURPOSE_INVALID";
  return null;
}

/**
 * Fail-closed checks for a remittance destination, just before money would move: the recipient still belongs to the
 * sender, is not revoked, is provider-verified, still names the provider beneficiary frozen at authorization, and the
 * corridor and delivery method are the supported ones. A recipient renamed after authorization still passes (the name
 * is not a payment term); anything else needs reconciliation and nothing is sent.
 *
 * Inputs:
 *   ctx - Service context.
 *   obligation - The remittance obligation.
 *   row - Its payout.
 *
 * Returns:
 *   Null when clear, otherwise the review reason.
 *
 * Errors: DatabaseError from pg.
 */
async function remittancePayeeBlocked(ctx: V2Context, obligation: ObligationRow, row: PayoutRow): Promise<string | null> {
  const terms = obligation.terms as { payee?: { country?: string; currency?: string; deliveryMethod?: string; providerBeneficiaryId?: string } };
  const corridorOk = row.payout_currency === "INR"
    ? terms.payee?.country === "IN" && terms.payee?.currency === "INR" && terms.payee?.deliveryMethod === INR_PAYOUT_METHOD
    : terms.payee?.country === "US" && terms.payee?.currency === "USD" && terms.payee?.deliveryMethod === USD_PAYOUT_METHOD;
  if (!corridorOk) return "RECIPIENT_CORRIDOR_UNSUPPORTED";
  const recipient = (await ctx.pool.query<{ owner_wallet: string; cluster: string; revoked_at: Date | null; verification_state: string; provider_beneficiary_id: string | null;
    provider_state: string | null }>(
    `SELECT owner_wallet, cluster, revoked_at, verification_state, provider_beneficiary_id, to_jsonb(r) ->> 'provider_state' AS provider_state
       FROM v2_remittance_recipients r WHERE recipient_id = $1`,
    [obligation.remittance_recipient_id])).rows[0];
  if (recipient === undefined || recipient.owner_wallet !== obligation.sender_wallet || recipient.cluster !== obligation.cluster) return "RECIPIENT_OWNERSHIP_MISMATCH";
  if (recipient.revoked_at !== null) return "RECIPIENT_REVOKED_AFTER_AUTHORIZATION";
  if (recipient.verification_state !== "VERIFIED") return "RECIPIENT_NOT_VERIFIED";
  // The provider's record changed or vanished since registration (M6.2.2, 023): never paid.
  if (recipient.provider_state !== null && recipient.provider_state !== "IN_SYNC") return "RECIPIENT_PROVIDER_OUT_OF_SYNC";
  if (recipient.provider_beneficiary_id !== terms.payee?.providerBeneficiaryId || recipient.provider_beneficiary_id !== row.provider_beneficiary_id) return "RECIPIENT_PROVIDER_MISMATCH";
  return null;
}

/**
 * Sends the one create call for a payout after its fence commits, and applies the answer.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - Payout in PAYOUT_PENDING.
 *
 * Returns:
 *   The outcome.
 *
 * Errors: DatabaseError from pg.
 */
async function send(ctx: V2Context, row: PayoutRow): Promise<PayoutOutcome> {
  const settlement = ctx.settlement!;
  // The create's provider slot is taken before the fence, so a fenced create never waits on, or is refused by, the
  // request budget. No room: nothing was fenced or sent, and the payout stays PAYOUT_PENDING for the next pass.
  if (settlement.limiter !== undefined) {
    try {
      await settlement.limiter.reserveCreate();
    } catch {
      return "HELD";
    }
  }
  // The only send. Concurrent workers race on this fence; exactly one wins, and it commits before the call. The fence
  // consumes the payout's operation-level authorization in the same transaction (re-checked under locks); without a
  // valid one nothing is fenced, and migration 022's trigger refuses the transition even if this check were bypassed.
  const fenced = await withTransaction<"FENCED" | "LOST" | "UNAUTHORIZED">(ctx.pool, async (client) => {
    const now = ctx.now();
    const locked = await lockOne<PayoutRow>(client, `SELECT * FROM v2_usd_payouts WHERE payout_id = $1 FOR UPDATE`, [row.payout_id]);
    if (locked === null || locked.state !== "PAYOUT_PENDING" || locked.submit_count !== 0) return "LOST";
    if ((await consumeAuthorization(client, locked, now)) !== null) return "UNAUTHORIZED";
    const moved = await client.query(`UPDATE v2_usd_payouts SET state = 'SUBMITTED', submit_count = 1, first_submitted_at = $2, last_submitted_at = $2, updated_at = $2
      WHERE payout_id = $1 AND state = 'PAYOUT_PENDING' AND submit_count = 0`, [row.payout_id, now]);
    return (moved.rowCount ?? 0) === 1 ? "FENCED" : "LOST";
  });
  if (fenced !== "FENCED") {
    settlement.limiter?.takeReservedCreate();
    return fenced === "UNAUTHORIZED" ? "HELD" : "UNCHANGED";
  }
  await mark(ctx.pool, row.obligation_id, "PAYOUT_CREATE_SENT", ctx.now());
  try {
    const created = await settlement.provider.createPayout(row.request_body, row.merchant_reference);
    return await applyProviderRecord(ctx, row.payout_id, created);
  } catch (error) {
    if (error instanceof RapydError && error.kind === "rejected") {
      // A definite refusal. Confirm nothing exists under the reference before recording the failure.
      const found = await settlement.provider.findByReference(row.merchant_reference).catch(() => null);
      if (found === null) return "SUBMITTED";
      if (found.length === 1) return applyProviderRecord(ctx, row.payout_id, found[0]!);
      if (found.length > 1) return toReview(ctx, row.payout_id, "DUPLICATE_PROVIDER_RECORDS");
      return failRejected(ctx, row, error.code ?? "REJECTED");
    }
    // Lost or unusable response: the outcome is unknown. Stay SUBMITTED; reconciliation looks it up.
    return "SUBMITTED";
  }
}

async function failRejected(ctx: V2Context, row: PayoutRow, code: string): Promise<PayoutOutcome> {
  const now = ctx.now();
  const requestId = (await ctx.pool.query<{ request_id: string }>(`SELECT request_id FROM v2_settlement_obligations WHERE obligation_id = $1`, [row.obligation_id])).rows[0]!.request_id;
  return withTransaction<PayoutOutcome>(ctx.pool, async (client) => {
    await lockRequest(client, requestId);
    const moved = await client.query(`UPDATE v2_usd_payouts SET state = 'PAYOUT_FAILED', failed_at = $2, failure_code = $3, updated_at = $2
      WHERE payout_id = $1 AND state = 'SUBMITTED' AND provider_payout_id IS NULL`, [row.payout_id, now, `PROVIDER_REJECTED:${code}`.slice(0, 64)]);
    if ((moved.rowCount ?? 0) === 0) return "UNCHANGED";
    await client.query(`UPDATE v2_usd_liquidity_reservations SET state = 'RELEASED', release_reason = 'PAYOUT_FAILED_VERIFIED', released_at = $2
      WHERE reservation_id = $1 AND state = 'ACTIVE'`, [row.liquidity_reservation_id, now]);
    await mark(client, row.obligation_id, "PAYOUT_FAILED_OBSERVED", now);
    await bumpRequest(client, requestId, now);
    await mark(client, row.obligation_id, "MERCHANT_PAYOUT_NOTIFIED", ctx.now());
    return "FAILED";
  });
}

/**
 * Moves one payout as far as the evidence and the execution policy allow.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *   payoutId - Payout.
 *
 * Returns:
 *   The outcome.
 *
 * Errors:
 *   RapydError - Provider read failure (the payout is left as it was).
 */
export async function advancePayout(ctx: V2Context, payoutId: string): Promise<PayoutOutcome> {
  const settlement = ctx.settlement!;
  const row = (await ctx.pool.query<PayoutRow>(`SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [payoutId])).rows[0]!;
  switch (row.state) {
    case "PAYOUT_PENDING": {
      if (!settlement.config.payoutExecution) return "HELD";
      // No operation-level authorization for this exact payout: held, and not one provider request is spent on it.
      if ((await authorizationBlock(ctx, row)) !== null) return "HELD";
      const [existing, blocked] = await Promise.all([settlement.provider.findByReference(row.merchant_reference), preflightSend(ctx, row)]);
      if (existing.length > 1) return toReview(ctx, payoutId, "DUPLICATE_PROVIDER_RECORDS");
      if (existing.length === 1) return toReview(ctx, payoutId, "PROVIDER_RECORD_BEFORE_SEND");
      if (blocked === "HELD") return "HELD";
      if (blocked !== null) return toReview(ctx, payoutId, blocked);
      return send(ctx, row);
    }
    case "SUBMITTED": {
      // Never sent again: only reads and reference lookups resolve an unanswered create.
      const outcome = await readAuthoritative(ctx, payoutId);
      if (outcome !== "WAITING") return outcome;
      const since = row.last_submitted_at ?? row.created_at;
      if (ctx.now().getTime() - since.getTime() >= settlement.config.unresolvedAfterMs) return toReview(ctx, payoutId, "NO_PROVIDER_RECORD_AFTER_SEND");
      return "WAITING";
    }
    case "PAYOUT_ACCEPTED": {
      const outcome = await readAuthoritative(ctx, payoutId);
      const fresh = (await ctx.pool.query<PayoutRow>(`SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [payoutId])).rows[0]!;
      // INR: the provider holds the payout in Confirmation (no debit) until Payblo confirms its FX once, within bounds.
      if (fresh.state === "PAYOUT_ACCEPTED" && fresh.payout_currency === "INR" && fresh.provider_status === "Confirmation" && fresh.confirm_count === 0) {
        if (!settlement.config.payoutExecution || !inrExecutable(settlement.config.inr)) return "HELD";
        return confirmInrPayout(ctx, fresh);
      }
      // Confirmed once but the provider still shows Confirmation: wait (reads only); never confirmed again. Past the
      // unresolved window it needs review (an unconfirmed payout debits nothing; Rapyd expires it).
      if (fresh.state === "PAYOUT_ACCEPTED" && fresh.payout_currency === "INR" && fresh.provider_status === "Confirmation" && fresh.confirm_count === 1) {
        const since = fresh.confirm_requested_at ?? fresh.created_at;
        if (ctx.now().getTime() - since.getTime() >= settlement.config.unresolvedAfterMs) return toReview(ctx, payoutId, "INR_CONFIRMATION_UNRESOLVED");
        return "WAITING";
      }
      if (fresh.state !== "PAYOUT_ACCEPTED" || fresh.provider_status !== "Created" || fresh.completion_requested_at !== null || !settlement.config.sandboxCompletion) {
        return outcome;
      }
      return requestSandboxCompletion(ctx, fresh);
    }
    case "RECONCILIATION_REQUIRED":
      return readAuthoritative(ctx, payoutId);
    default:
      return "UNCHANGED";
  }
}

/**
 * Sends the sandbox completion call once, then reads the provider.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - Accepted payout in provider status Created.
 *
 * Returns:
 *   The outcome of the authoritative read that follows.
 *
 * Errors:
 *   RapydError - Provider read failure.
 */
async function requestSandboxCompletion(ctx: V2Context, row: PayoutRow): Promise<PayoutOutcome> {
  const now = ctx.now();
  const fenced = await ctx.pool.query(`UPDATE v2_usd_payouts SET completion_requested_at = $2, updated_at = $2
    WHERE payout_id = $1 AND state = 'PAYOUT_ACCEPTED' AND completion_requested_at IS NULL`, [row.payout_id, now]);
  if ((fenced.rowCount ?? 0) !== 1) return "UNCHANGED";
  await mark(ctx.pool, row.obligation_id, "SANDBOX_COMPLETION_REQUESTED", now);
  const key = "pbc_" + canonicalDigest({ payout: row.provider_payout_id }).slice(0, 36);
  // The provider's paid amount is in the payout currency: the exact INR paise for an INR payout.
  const due = row.payout_currency === "INR" ? BigInt(row.payout_minor!) : BigInt(row.amount_cents);
  await ctx.settlement!.provider.completeSandboxPayout(row.provider_payout_id!, centsToDecimal(due), key).catch(() => undefined);
  return readAuthoritative(ctx, row.payout_id);
}

/**
 * Sends the one FX confirmation of an INR payout, only after the provider's own record shows economics inside the
 * bounds the sender authorized (exact paise, rate movement, sender amount, fee cap, wallet debit <= maximum). The
 * confirmed terms and debit are committed before the call (the database refuses a debit above the maximum and a second
 * confirmation). Out of bounds: nothing is confirmed (the provider never debits an unconfirmed payout) and the payout
 * needs review.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - INR payout in PAYOUT_ACCEPTED, provider status Confirmation, never confirmed.
 *
 * Returns:
 *   The outcome of the authoritative read that follows, or REVIEW.
 *
 * Errors:
 *   RapydError - Provider read failure (nothing was confirmed).
 */
/**
 * The INR payout's recorded create response, when it can stand in for a provider read before the one FX confirmation:
 * the stored evidence must hash to the stored digest column, reconstruct to exactly the same canonical record (digest
 * equality), name this payout's provider id and still be in status Confirmation. Binding to the payout's request,
 * parties, wallet, amount and economics is checked by the caller (bindingMismatch, inrConfirmationTerms).
 *
 * Inputs:
 *   row - INR payout, never confirmed.
 *
 * Returns:
 *   The reconstructed provider record and when it was recorded, or null.
 *
 * Errors: None.
 */
export function recordedUnconfirmedCreate(row: PayoutRow): { payout: ProviderPayout; recordedAt: Date } | null {
  const evidence = row.last_evidence;
  if (row.payout_currency !== "INR" || (row.confirm_count ?? 0) !== 0 || row.provider_status !== "Confirmation" || evidence == null) return null;
  const { record, digest, readAt } = evidence;
  if (typeof digest !== "string" || typeof readAt !== "string" || record === null || typeof record !== "object" || Array.isArray(record)) return null;
  if (row.last_evidence_sha256 == null || !Buffer.from(row.last_evidence_sha256).equals(sha256(digest))) return null;
  const r = record as Record<string, unknown>;
  const wallets = Array.isArray(r.ewallets) ? r.ewallets.map(String) : [];
  // parseProviderPayout's canonical record keeps ids for parties and the single wallet's amount and percent: undo exactly that.
  const { ewallet_amount: amount, ewallet_percent: percent, beneficiary, sender, ...rest } = r;
  const raw = { ...rest, beneficiary: beneficiary === null ? null : { id: beneficiary }, sender: sender === null ? null : { id: sender },
    ewallets: wallets.length === 1 && amount !== undefined ? [{ ewallet_id: wallets[0], amount, ...(percent === null || percent === undefined ? {} : { percent }) }]
      : wallets.map((id) => ({ ewallet_id: id })) };
  const payout = parseProviderPayout(raw);
  const recordedAt = new Date(readAt);
  if (payout === null || payout.digest !== digest || payout.id !== row.provider_payout_id || payout.status !== "Confirmation" || Number.isNaN(recordedAt.getTime())) return null;
  return { payout, recordedAt };
}

async function confirmInrPayout(ctx: V2Context, row: PayoutRow): Promise<PayoutOutcome> {
  const settlement = ctx.settlement!;
  let found = await settlement.provider.getPayout(row.provider_payout_id!);
  if (found === null) {
    // Not served while unconfirmed (see readAuthoritative): confirm only from the durably recorded, authenticated
    // create response, reconstructed exactly (same canonical digest as stored), and only within the confirmation window.
    const recorded = recordedUnconfirmedCreate(row);
    if (recorded === null) return toReview(ctx, row.payout_id, "PROVIDER_LOST_PAYOUT");
    if (ctx.now().getTime() - recorded.recordedAt.getTime() > INR_CONFIRMATION_WINDOW_MS) return toReview(ctx, row.payout_id, "INR_CONFIRMATION_WINDOW_ELAPSED");
    found = recorded.payout;
  }
  const mismatch = bindingMismatch(row, found);
  if (mismatch !== null) return toReview(ctx, row.payout_id, `PROVIDER_RECORD_MISMATCH:${mismatch}`);
  if (found.status !== "Confirmation") return applyProviderRecord(ctx, row.payout_id, found);
  const checked = inrConfirmationTerms(found, inrBoundsOf(row)!);
  if (!checked.ok) return toReview(ctx, row.payout_id, `INR_${checked.reason}`);
  const now = ctx.now();
  // The fence and its mark commit together, before the call: a crash after it leaves a confirmed-once record that is
  // only ever read again, never re-confirmed.
  const fenced = await withTransaction(ctx.pool, async (client) => {
    const moved = await client.query(
      `UPDATE v2_usd_payouts SET confirm_count = 1, confirm_requested_at = $2, fx_terms = $3, confirmed_debit_cents = $4, updated_at = $2
        WHERE payout_id = $1 AND state = 'PAYOUT_ACCEPTED' AND confirm_count = 0 AND provider_payout_id = $5`,
      [row.payout_id, now, JSON.stringify(checked.terms), checked.terms.debitCents, found.id]);
    if ((moved.rowCount ?? 0) !== 1) return false;
    await mark(client, row.obligation_id, "INR_FX_CONFIRMATION_SENT", now);
    return true;
  });
  if (!fenced) return "UNCHANGED";
  try {
    const confirmed = await settlement.provider.confirmPayout(found.id, inrConfirmationKey(found.id));
    return await applyProviderRecord(ctx, row.payout_id, confirmed);
  } catch {
    // Lost or refused answer: never resent. The next authoritative read decides (an expired or refused confirmation
    // ends as a provider failure, which releases the reservation; nothing was debited).
    return readAuthoritative(ctx, row.payout_id).catch(() => "ACCEPTED" as const);
  }
}

/**
 * One pass of the settlement worker.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Outcome per payout id, or null when settlement is not enabled.
 *
 * Errors: DatabaseError from pg (provider failures are recorded per payout as ERROR).
 */
export async function settleOnce(ctx: V2Context): Promise<Map<string, PayoutOutcome | "ERROR"> | null> {
  if (ctx.settlement == null) return null;
  await releaseUncollectedReservations(ctx);
  await recordPayouts(ctx);
  const open = await ctx.pool.query<{ payout_id: string }>(
    `SELECT payout_id FROM v2_usd_payouts WHERE state IN ('PAYOUT_PENDING', 'SUBMITTED', 'PAYOUT_ACCEPTED', 'RECONCILIATION_REQUIRED')
        AND pool_id = $1 ORDER BY updated_at LIMIT 20`, [ctx.settlement.config.poolId]);
  const outcomes = new Map<string, PayoutOutcome | "ERROR">();
  for (const { payout_id } of open.rows) {
    try {
      outcomes.set(payout_id, await advancePayout(ctx, payout_id));
    } catch {
      outcomes.set(payout_id, "ERROR");
    }
  }
  // Refund obligations owed by payouts that reached a terminal, reconciled state (database only; nothing is sent).
  await recordRefundObligations(ctx);
  return outcomes;
}

export type ReviewResolution = { outcome: "RESOLVED_FAILED" } | { outcome: "REFUSED"; reason: string };

/**
 * Explicit operator reconciliation of a financial review into a verified failure (owner invariant 2026-12-15: a review
 * is never cleared by an ordinary provider status update). Narrow on purpose: only an INR payout that was never
 * confirmed (so the provider debited nothing), whose fresh provider record is terminal-failed and binds exactly to the
 * payout, may be resolved; the reservation is released and the full-refund obligation then follows from PAYOUT_FAILED.
 * Any other review (USD, a confirmed INR payout, an agreeing or pending record) is refused and stays in review.
 *
 * Inputs:
 *   ctx - Service context with settlement (provider reads).
 *   payoutId - Payout in RECONCILIATION_REQUIRED.
 *   resolution - Operator identity and approval reference (recorded with the evidence).
 *
 * Returns: The outcome.
 *
 * Errors: RapydError - Provider read failure (nothing changes); DatabaseError from pg.
 */
export async function resolveReviewAsFailed(ctx: V2Context, payoutId: string,
  resolution: { operator: string; approval: string; ledgerEvidence: string }): Promise<ReviewResolution> {
  if (!/^[a-z][a-z0-9:._-]{1,63}$/.test(resolution.operator) || resolution.approval.trim().length === 0 || resolution.approval.length > 200) {
    return { outcome: "REFUSED", reason: "OPERATOR_OR_APPROVAL_INVALID" };
  }
  // The operator must have checked the funding wallet's ledger (no debit, or none outstanding) and name that evidence.
  if (resolution.ledgerEvidence.trim().length < 8 || resolution.ledgerEvidence.length > 300) return { outcome: "REFUSED", reason: "LEDGER_EVIDENCE_REQUIRED" };
  const first = (await ctx.pool.query<PayoutRow>(`SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [payoutId])).rows[0];
  if (first === undefined) return { outcome: "REFUSED", reason: "UNKNOWN_PAYOUT" };
  if (first.state !== "RECONCILIATION_REQUIRED") return { outcome: "REFUSED", reason: "NOT_IN_REVIEW" };
  if (first.payout_currency !== "INR" || (first.confirm_count ?? 0) !== 0) return { outcome: "REFUSED", reason: "POSSIBLE_PROVIDER_DEBIT" };
  if (first.provider_payout_id === null) return { outcome: "REFUSED", reason: "NO_PROVIDER_PAYOUT_ID" };
  const found = await ctx.settlement!.provider.getPayout(first.provider_payout_id);
  if (found === null) return { outcome: "REFUSED", reason: "PROVIDER_RECORD_MISSING" };
  if (!FAILED_PROVIDER_STATUSES.has(found.status)) return { outcome: "REFUSED", reason: `PROVIDER_NOT_FAILED:${found.status.slice(0, 32)}` };
  // A failed status alone is not refund eligibility: nothing may have been delivered or paid out.
  if ((found.paidCents !== null && found.paidCents !== 0n) || found.paidAt !== null) return { outcome: "REFUSED", reason: "PROVIDER_RECORD_SHOWS_DELIVERY" };
  const now = ctx.now();
  const requestId = (await ctx.pool.query<{ request_id: string }>(`SELECT request_id FROM v2_settlement_obligations WHERE obligation_id = $1`, [first.obligation_id])).rows[0]!.request_id;
  return withTransaction<ReviewResolution>(ctx.pool, async (client) => {
    await lockRequest(client, requestId);
    const row = (await lockOne<PayoutRow>(client, `SELECT * FROM v2_usd_payouts WHERE payout_id = $1 FOR UPDATE`, [payoutId]))!;
    if (row.state !== "RECONCILIATION_REQUIRED" || (row.confirm_count ?? 0) !== 0) return { outcome: "REFUSED", reason: "STATE_CHANGED" };
    const mismatch = bindingMismatch(row, found);
    if (mismatch !== null) return { outcome: "REFUSED", reason: `PROVIDER_RECORD_MISMATCH:${mismatch}` };
    const evidence = { record: found.record, digest: found.digest, readAt: now.toISOString(),
      resolution: { kind: "REVIEW_RESOLVED_AS_FAILED", operator: resolution.operator, approval: resolution.approval, ledgerEvidence: resolution.ledgerEvidence,
        priorReview: row.review_reason, confirmCount: row.confirm_count ?? 0, paidCents: found.paidCents?.toString() ?? null } };
    await client.query(`UPDATE v2_usd_payouts SET state = 'PAYOUT_FAILED', failed_at = $2, failure_code = $3, provider_status = $4, last_evidence = $5,
        last_evidence_sha256 = $6, last_reconciled_at = $2, updated_at = $2 WHERE payout_id = $1 AND state = 'RECONCILIATION_REQUIRED'`,
      [payoutId, now, `PROVIDER_${found.status.toUpperCase()}`.slice(0, 64), found.status, JSON.stringify(evidence), sha256(found.digest)]);
    await client.query(`UPDATE v2_usd_liquidity_reservations SET state = 'RELEASED', release_reason = 'PAYOUT_FAILED_VERIFIED', released_at = $2
      WHERE reservation_id = $1 AND state = 'ACTIVE'`, [row.liquidity_reservation_id, now]);
    await mark(client, row.obligation_id, "PAYOUT_FAILED_OBSERVED", now);
    await bumpRequest(client, requestId, now);
    await mark(client, row.obligation_id, "MERCHANT_PAYOUT_NOTIFIED", ctx.now());
    return { outcome: "RESOLVED_FAILED" };
  });
}
