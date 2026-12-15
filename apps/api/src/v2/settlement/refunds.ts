import { createHash } from "node:crypto";
import { getAddressDecoder, getTransactionDecoder } from "@solana/kit";
import { NOMINAL_USD_CONVENTION, NOMINAL_USD_CONVENTION_VERSION } from "@payblo/shared/v2";
import { withTransaction } from "../../db.ts";
import { type V2Context, V2Error, lockOne, newId, settlementAsset } from "../context.ts";
import { associatedTokenAccount } from "../intents.ts";
import type { SolanaRpcPort } from "../solana/rpc.ts";
import { type FeePayerKeyPair, buildPaymentTransaction, cosignAsFeePayer } from "../solana/payment-tx.ts";
import { canonicalDigest } from "./rapyd-usd.ts";

/**
 * Customer refunds for fiat settlement and remittance (Phase I, migration 027).
 *
 * Policy (owner decision 2026-12-15): Payblo's Phase I service fee is zero, and the INR rate-protection and provider-fee
 * allowances are maximum authorizations, never earned fees. After authoritative provider reconciliation the unused part
 * is owed back to the customer; a definitively failed payout with no provider debit owes back the whole collection.
 *
 * Conversion rule (explicit, not "USDC = USD"): the customer paid USDC under the request's accepted settlement convention
 * (NOMINAL_USD_1_TO_1_USDC, version recorded): 1 USD cent of authorization = 10,000 atomic USDC (6 decimals). A refund is
 * computed in that same convention, so it is exact integer arithmetic with no rounding: unused cents x 10,000. A request
 * under any other convention, or a collection that is not exactly the authorized cents x 10,000, gets no automatic
 * obligation (fail closed; it needs review).
 *
 * Execution is never automatic: the hosted service only records obligations. A refund is sent by the operator tool
 * (scripts/v2-refund.ts) after an individual authorization, signed locally with the collection wallet's key, one
 * attempt at a time, recorded before it is sent and finalized only on verified balance changes at finalized commitment.
 */

export type RefundReason = "UNUSED_FX_ALLOWANCE" | "PAYOUT_FAILED";
export type RefundState = "OWED" | "AUTHORIZED" | "SUBMITTED" | "FINALIZED";

export type RefundRow = {
  refund_id: string; obligation_id: string; request_id: string; collection_receipt_id: string; payout_id: string; cluster: string; mint: string;
  source_wallet: string; source_token_account: string; destination_wallet: string; destination_token_account: string; amount_atomic: string;
  reason: RefundReason; basis: Record<string, unknown>; reference: string; state: RefundState; authorized_by: string | null;
  approval_reference: string | null; authorized_at: Date | null; authorization_expires_at: Date | null; finalized_attempt_id: string | null;
  signature: string | null; slot: string | null; finalized_at: Date | null; created_at: Date; updated_at: Date;
};

type Candidate = {
  payout_id: string; obligation_id: string; request_id: string; collection_receipt_id: string; payout_state: string; payout_currency: string;
  provider_payout_id: string | null; confirm_count: number; confirmed_debit_cents: string | null; usd_amount_cents: string; mint: string;
  cluster: string; collection_wallet: string; receipt_token_account: string; amount_received_atomic: string; payer_wallet: string;
  settlement_convention: string | null; convention_version: string | null;
};

/** A deterministic on-chain reference for a refund: 32 bytes derived from its id, as a Solana address. */
export function refundReference(refundId: string): string {
  return getAddressDecoder().decode(createHash("sha256").update(`payblo:v2:customer-refund:${refundId}`).digest());
}

/**
 * The refund a terminal payout owes, or why none is recorded automatically.
 *
 * Inputs: c - The payout with its obligation, collection receipt, payer and request convention.
 * Returns: { reason, amount, basis } or { none } with a reason code.
 * Errors: None.
 */
export function refundOwed(c: Candidate): { reason: RefundReason; amountAtomic: bigint; basis: Record<string, unknown> } | { none: string } {
  const collected = BigInt(c.amount_received_atomic);
  const authorizedCents = BigInt(c.usd_amount_cents);
  if (c.settlement_convention !== NOMINAL_USD_CONVENTION || c.convention_version !== NOMINAL_USD_CONVENTION_VERSION) return { none: "CONVENTION_UNSUPPORTED" };
  if (collected !== authorizedCents * 10_000n) return { none: "COLLECTION_NOT_EXACT" };
  const common = { convention: NOMINAL_USD_CONVENTION, conventionVersion: NOMINAL_USD_CONVENTION_VERSION, atomicPerCent: "10000",
    collectedAtomic: collected.toString(), authorizedCents: authorizedCents.toString(), payoutId: c.payout_id, payoutState: c.payout_state };
  if (c.payout_state === "SANDBOX_COMPLETED") {
    if (c.payout_currency !== "INR" || c.confirmed_debit_cents === null) return { none: "NO_ALLOWANCE" };
    const debit = BigInt(c.confirmed_debit_cents);
    if (debit > authorizedCents) return { none: "DEBIT_ABOVE_AUTHORIZED" };
    const unused = authorizedCents - debit;
    if (unused === 0n) return { none: "NOTHING_UNUSED" };
    return { reason: "UNUSED_FX_ALLOWANCE", amountAtomic: unused * 10_000n,
      basis: { ...common, reconciledProviderDebitCents: debit.toString(), finalCustomerCostCents: debit.toString(), unusedCents: unused.toString(), paybloFeeCents: "0" } };
  }
  if (c.payout_state === "PAYOUT_FAILED") {
    // Only a failure the provider never debited is refunded in full automatically: rejected before any provider payout
    // existed, or an INR payout that was never confirmed (an unconfirmed payout debits nothing). Any other failure may
    // have moved or returned provider funds: it needs reconciliation of debits, returns and disclosed costs first.
    const noDebit = c.provider_payout_id === null || (c.payout_currency === "INR" && c.confirm_count === 0);
    if (!noDebit) return { none: "FAILED_PAYOUT_NEEDS_RECONCILIATION" };
    return { reason: "PAYOUT_FAILED", amountAtomic: collected,
      basis: { ...common, reconciledProviderDebitCents: "0", finalCustomerCostCents: "0", nonrefundableCostCents: "0", paybloFeeCents: "0" } };
  }
  return { none: "PAYOUT_NOT_TERMINAL" };
}

const CANDIDATES = `
  SELECT p.payout_id, p.obligation_id, o.request_id, p.collection_receipt_id, p.state AS payout_state, p.payout_currency, p.provider_payout_id,
         p.confirm_count, p.confirmed_debit_cents::text, o.usd_amount_cents::text, o.mint, o.cluster, o.collection_wallet,
         r.recipient_token_account AS receipt_token_account, r.amount_received_atomic::text, i.payer_wallet, q.settlement_convention, q.convention_version
    FROM v2_usd_payouts p
    JOIN v2_settlement_obligations o ON o.obligation_id = p.obligation_id
    JOIN v2_receipts r ON r.receipt_id = p.collection_receipt_id AND r.status = 'ACTIVE' AND r.commitment = 'finalized'
    JOIN v2_payment_intents i ON i.intent_id = r.intent_id
    JOIN v2_payment_requests q ON q.request_id = o.request_id AND q.paid_intent_id = r.intent_id
   WHERE o.cluster = $1 AND p.state IN ('SANDBOX_COMPLETED', 'PAYOUT_FAILED')
     AND NOT EXISTS (SELECT 1 FROM v2_customer_refunds f WHERE f.obligation_id = p.obligation_id)
   ORDER BY p.updated_at LIMIT 50`;

/**
 * Records the refund obligations that terminal, reconciled payouts owe (database only; nothing is sent).
 *
 * Inputs: ctx - Service context.
 * Returns: Obligations recorded now.
 * Errors: DatabaseError from pg.
 */
export async function recordRefundObligations(ctx: V2Context): Promise<number> {
  const rows = (await ctx.pool.query<Candidate>(CANDIDATES, [ctx.cluster])).rows;
  let recorded = 0;
  for (const c of rows) {
    const owed = refundOwed(c);
    if ("none" in owed) continue;
    const id = newId();
    const now = ctx.now();
    const destinationTokenAccount = await associatedTokenAccount(c.payer_wallet, c.mint);
    const inserted = await ctx.pool.query(
      `INSERT INTO v2_customer_refunds (refund_id, obligation_id, request_id, collection_receipt_id, payout_id, cluster, mint, source_wallet,
         source_token_account, destination_wallet, destination_token_account, amount_atomic, reason, basis, basis_sha256, reference, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'OWED', $17, $17)
       ON CONFLICT (obligation_id, reason) DO NOTHING`,
      [id, c.obligation_id, c.request_id, c.collection_receipt_id, c.payout_id, c.cluster, c.mint, c.collection_wallet, c.receipt_token_account,
        c.payer_wallet, destinationTokenAccount, owed.amountAtomic.toString(), owed.reason, JSON.stringify(owed.basis),
        Buffer.from(canonicalDigest(owed.basis), "hex"), refundReference(id), now]);
    recorded += inserted.rowCount ?? 0;
  }
  return recorded;
}

/** The refund status a customer sees (never another wallet's). */
export type RefundView = {
  refundId: string; reason: RefundReason; state: RefundState; amountAtomic: string; mint: string; destinationWallet: string;
  signature: string | null; finalizedAt: string | null; basis: Record<string, unknown>;
};

export function refundView(row: RefundRow): RefundView {
  return { refundId: row.refund_id, reason: row.reason, state: row.state, amountAtomic: String(row.amount_atomic), mint: row.mint,
    destinationWallet: row.destination_wallet, signature: row.signature, finalizedAt: row.finalized_at?.toISOString() ?? null, basis: row.basis };
}

/** Refunds owed against a settlement obligation (at most one per reason). */
export async function refundsForObligation(db: V2Context["pool"], obligationId: string): Promise<RefundRow[]> {
  return (await db.query<RefundRow>(`SELECT * FROM v2_customer_refunds WHERE obligation_id = $1 ORDER BY created_at`, [obligationId])).rows;
}

/**
 * Records one individual authorization for a refund. The operator states the exact amount and destination it approves;
 * any difference refuses.
 *
 * Errors: V2Error NOT_FOUND, INVALID_STATE, VALIDATION_FAILED.
 */
export async function authorizeRefund(ctx: V2Context, refundId: string, input: { by: string; approval: string; amountAtomic: string;
  destinationWallet: string; expiresInSeconds: number }): Promise<RefundRow> {
  if (input.expiresInSeconds < 60 || input.expiresInSeconds > 86_400) throw new V2Error("VALIDATION_FAILED", "Authorization lasts 1 minute to 24 hours.");
  return withTransaction(ctx.pool, async (client) => {
    const row = await lockOne<RefundRow>(client, `SELECT * FROM v2_customer_refunds WHERE refund_id = $1 FOR UPDATE`, [refundId]);
    if (row === null) throw new V2Error("NOT_FOUND", "Refund not found.");
    if (row.state !== "OWED") throw new V2Error("INVALID_STATE", `Refund is ${row.state}.`);
    if (String(row.amount_atomic) !== input.amountAtomic || row.destination_wallet !== input.destinationWallet) {
      throw new V2Error("VALIDATION_FAILED", "The approved amount or destination differs from the refund obligation.");
    }
    const now = ctx.now();
    return (await client.query<RefundRow>(
      `UPDATE v2_customer_refunds SET state = 'AUTHORIZED', authorized_by = $2, approval_reference = $3, authorized_at = $4,
         authorization_expires_at = $5, updated_at = $4 WHERE refund_id = $1 RETURNING *`,
      [refundId, input.by, input.approval, now, new Date(now.getTime() + input.expiresInSeconds * 1000)])).rows[0]!;
  });
}

export type RefundOutcome = "FINALIZED" | "PENDING" | "RETURNED_UNRESOLVED" | "REFUSED";

/**
 * Sends one authorized refund: checks the chain (source holds the amount in the mint, destination is the payer's own
 * token account for the mint, the signer is the collection wallet), records the signed attempt, then sends it once.
 *
 * Inputs: ctx - Context. refundId - Refund. signer - The collection wallet key (local operator only). rpc - Devnet RPC.
 * Returns: The outcome after one reconciliation read, and the reason when refused.
 * Errors: RpcUnavailableError for reads before anything is recorded (nothing sent).
 */
export async function executeRefund(ctx: V2Context, refundId: string, signer: { address: string; keyPair: FeePayerKeyPair }, rpc: SolanaRpcPort):
  Promise<{ outcome: RefundOutcome; reason?: string; signature?: string }> {
  const row = (await ctx.pool.query<RefundRow>(`SELECT * FROM v2_customer_refunds WHERE refund_id = $1`, [refundId])).rows[0];
  if (row === undefined) return { outcome: "REFUSED", reason: "NOT_FOUND" };
  if (row.state !== "AUTHORIZED") return { outcome: "REFUSED", reason: `STATE_${row.state}` };
  if (row.authorization_expires_at === null || row.authorization_expires_at.getTime() <= ctx.now().getTime()) return { outcome: "REFUSED", reason: "AUTHORIZATION_EXPIRED" };
  if (signer.address !== row.source_wallet) return { outcome: "REFUSED", reason: "SIGNER_NOT_COLLECTION_WALLET" };
  const amount = BigInt(row.amount_atomic);
  const [source, destination, lamports] = await Promise.all([rpc.getTokenAccount(row.source_token_account), rpc.getTokenAccount(row.destination_token_account),
    rpc.getLamports(row.source_wallet)]);
  if (settlementAsset(ctx.cluster).mint !== row.mint) return { outcome: "REFUSED", reason: "MINT_NOT_SETTLEMENT_ASSET" };
  if (!source.exists || source.mint !== row.mint || source.owner !== row.source_wallet || source.amount < amount) return { outcome: "REFUSED", reason: "SOURCE_INSUFFICIENT" };
  if (!destination.exists || destination.mint !== row.mint || destination.owner !== row.destination_wallet) return { outcome: "REFUSED", reason: "DESTINATION_ACCOUNT_INVALID" };
  if (lamports.lamports < 10_000n) return { outcome: "REFUSED", reason: "FEE_LAMPORTS_INSUFFICIENT" };
  const { blockhash, lastValidBlockHeight } = await rpc.getLatestBlockhash();
  const built = buildPaymentTransaction({ feePayer: row.source_wallet, customer: row.source_wallet, customerTokenAccount: row.source_token_account,
    recipientTokenAccount: row.destination_token_account, mint: row.mint, decimals: settlementAsset(ctx.cluster).decimals, amount, references: [row.reference], blockhash,
    lastValidBlockHeight, computeUnitLimit: 40_000, computeUnitPriceMicroLamports: 0n });
  const { wireBytes, signature } = await cosignAsFeePayer(getTransactionDecoder().decode(built.unsignedWire) as never, signer.keyPair);
  // Recorded before the send: one attempt in flight (unique index), state AUTHORIZED -> SUBMITTED under the row lock.
  const fenced = await withTransaction(ctx.pool, async (client) => {
    const locked = await lockOne<RefundRow>(client, `SELECT * FROM v2_customer_refunds WHERE refund_id = $1 FOR UPDATE`, [refundId]);
    if (locked === null || locked.state !== "AUTHORIZED") return false;
    const now = ctx.now();
    await client.query(`INSERT INTO v2_customer_refund_attempts (attempt_id, refund_id, signature, message_sha256, last_valid_block_height, outcome, created_at)
      VALUES ($1, $2, $3, $4, $5, 'PENDING', $6)`, [newId(), refundId, signature, built.messageSha256, lastValidBlockHeight.toString(), now]);
    await client.query(`UPDATE v2_customer_refunds SET state = 'SUBMITTED', updated_at = $2 WHERE refund_id = $1`, [refundId, now]);
    return true;
  });
  if (!fenced) return { outcome: "REFUSED", reason: "LOST_FENCE" };
  await rpc.sendRaw(wireBytes).catch(() => undefined); // an unanswered send is resolved only from the chain, never resent
  return { ...(await reconcileRefund(ctx, refundId, rpc)), signature };
}

/**
 * Resolves a submitted refund's attempt from the chain: FINALIZED with verified balance changes (source -amount,
 * destination +amount, same mint, no error); FAILED (landed with an error) or EXPIRED (blockhash expired and never
 * seen) return the refund to AUTHORIZED (authorization still valid) or OWED; otherwise it stays PENDING.
 *
 * Errors: RpcUnavailableError (nothing changed).
 */
export async function reconcileRefund(ctx: V2Context, refundId: string, rpc: SolanaRpcPort): Promise<{ outcome: RefundOutcome; reason?: string }> {
  const row = (await ctx.pool.query<RefundRow>(`SELECT * FROM v2_customer_refunds WHERE refund_id = $1`, [refundId])).rows[0];
  if (row === undefined) return { outcome: "REFUSED", reason: "NOT_FOUND" };
  if (row.state === "FINALIZED") return { outcome: "FINALIZED" };
  const attempt = (await ctx.pool.query<{ attempt_id: string; signature: string; last_valid_block_height: string }>(
    `SELECT attempt_id, signature, last_valid_block_height FROM v2_customer_refund_attempts WHERE refund_id = $1 AND outcome = 'PENDING'`, [refundId])).rows[0];
  if (attempt === undefined) return { outcome: "REFUSED", reason: "NO_PENDING_ATTEMPT" };
  const landed = await rpc.getTransaction(attempt.signature, "finalized");
  const now = ctx.now();
  const unresolved = async (outcome: "FAILED" | "EXPIRED", code: string) => {
    await withTransaction(ctx.pool, async (client) => {
      await client.query(`UPDATE v2_customer_refund_attempts SET outcome = $2, failure_code = $3, resolved_at = $4 WHERE attempt_id = $1 AND outcome = 'PENDING'`,
        [attempt.attempt_id, outcome, code, now]);
      const back = row.authorization_expires_at !== null && row.authorization_expires_at.getTime() > now.getTime() ? "AUTHORIZED" : "OWED";
      await client.query(`UPDATE v2_customer_refunds SET state = $2, updated_at = $3 WHERE refund_id = $1 AND state = 'SUBMITTED'`, [refundId, back, now]);
    });
    return { outcome: "RETURNED_UNRESOLVED" as const, reason: code };
  };
  if (landed !== null) {
    if (landed.err !== null) return unresolved("FAILED", "LANDED_WITH_ERROR");
    const amount = BigInt(row.amount_atomic);
    const change = (account: string) => landed.tokenBalances.find((b) => b.account === account && b.mint === row.mint);
    const src = change(row.source_token_account);
    const dst = change(row.destination_token_account);
    if (src === undefined || dst === undefined || src.pre - src.post !== amount || dst.post - dst.pre !== amount) {
      // Landed but not the expected movement: never marked refunded; left pending for review.
      return { outcome: "PENDING", reason: "BALANCE_CHANGE_MISMATCH" };
    }
    const evidence = { slot: landed.slot.toString(), source: { pre: src.pre.toString(), post: src.post.toString() },
      destination: { pre: dst.pre.toString(), post: dst.post.toString() }, mint: row.mint, commitment: "finalized" };
    await withTransaction(ctx.pool, async (client) => {
      await client.query(`UPDATE v2_customer_refund_attempts SET outcome = 'FINALIZED', slot = $2, evidence = $3, resolved_at = $4 WHERE attempt_id = $1 AND outcome = 'PENDING'`,
        [attempt.attempt_id, landed.slot.toString(), JSON.stringify(evidence), now]);
      await client.query(`UPDATE v2_customer_refunds SET state = 'FINALIZED', finalized_attempt_id = $2, signature = $3, slot = $4, finalized_at = $5, updated_at = $5
        WHERE refund_id = $1 AND state = 'SUBMITTED'`, [refundId, attempt.attempt_id, attempt.signature, landed.slot.toString(), now]);
    });
    return { outcome: "FINALIZED" };
  }
  const status = await rpc.getSignatureStatus(attempt.signature);
  if (status === null && (await rpc.getBlockHeight("finalized")) > BigInt(attempt.last_valid_block_height)) return unresolved("EXPIRED", "BLOCKHASH_EXPIRED");
  return { outcome: "PENDING" };
}
