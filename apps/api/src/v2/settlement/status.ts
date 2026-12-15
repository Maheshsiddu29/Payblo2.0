import type { PoolClient } from "pg";
import {
  type CollectionState,
  type FiatSettlementFacts,
  type LiquidityState,
  type PublicSettlementSummary,
  type UsdPayoutState,
  deriveFiatSettlementStatus,
} from "@payblo/shared/v2";

/**
 * Reads the three independent settlement facts (USD liquidity, blockchain
 * collection, bank payout) of a USD bank invoice and derives its combined
 * status. Direct USDC invoices have no obligation and get null.
 */

export type ObligationRow = {
  obligation_id: string;
  request_id: string;
  cluster: string;
  /** Null for a remittance obligation (021). */
  merchant_id: string | null;
  beneficiary_id: string | null;
  /** MERCHANT_BENEFICIARY (the verified merchant account) or REMITTANCE_RECIPIENT (a sender-owned recipient, 021). */
  payee_kind?: "MERCHANT_BENEFICIARY" | "REMITTANCE_RECIPIENT";
  sender_wallet?: string | null;
  remittance_recipient_id?: string | null;
  remittance_quote_id?: string | null;
  /** 026: USD (default) or INR. For INR, payout_minor is the exact paise and usd_amount_cents the maximum USD debit. */
  payout_currency?: "USD" | "INR";
  payout_minor?: string | null;
  settlement_mode: "USD_BANK_SANDBOX";
  environment: "SANDBOX";
  provider: "rapyd";
  pool_id: string;
  collection_wallet: string;
  collection_token_account: string;
  mint: string;
  usd_amount_cents: string;
  settlement_atomic: string;
  terms: Record<string, unknown>;
  terms_sha256: Buffer;
  created_at: Date;
};

export type SettlementFactsRow = {
  liquidity: LiquidityState;
  liquidityAmountCents: number;
  collection: CollectionState;
  payout: UsdPayoutState;
  attemptId: string | null;
};

const ATTEMPT_TO_COLLECTION: Record<string, CollectionState> = {
  PREPARED: "AWAITING_AUTHORIZATION",
  SIGNED: "SUBMITTED",
  SUBMITTED: "SUBMITTED",
  UNKNOWN: "SUBMITTED",
  CONFIRMED: "CONFIRMED",
  FINALIZED: "VERIFIED_FINALIZED",
  FAILED: "FAILED",
  REQUIRES_REVIEW: "REQUIRES_REVIEW",
  ABANDONED: "NOT_STARTED",
  DROPPED: "NOT_STARTED",
};

/**
 * The obligation of a request, or null for a direct USDC request.
 *
 * Inputs:
 *   client - Database client.
 *   requestId - Request id.
 *
 * Returns:
 *   The obligation or null.
 *
 * Errors: DatabaseError from pg.
 */
export async function obligationOf(client: PoolClient, requestId: string): Promise<ObligationRow | null> {
  return (await client.query<ObligationRow>(`SELECT * FROM v2_settlement_obligations WHERE request_id = $1`, [requestId])).rows[0] ?? null;
}

/**
 * Reads liquidity, collection and payout facts of an obligation.
 *
 * Inputs:
 *   client - Database client.
 *   obligation - The obligation.
 *   requestState - Its request's state.
 *
 * Returns:
 *   The facts.
 *
 * Errors: DatabaseError from pg.
 */
export async function settlementFacts(client: PoolClient, obligation: ObligationRow, requestState: string): Promise<SettlementFactsRow> {
  const reservation = (await client.query<{ state: "ACTIVE" | "SETTLED" | "RELEASED"; amount_cents: string; prepared_transaction_id: string; attempt_state: string | null }>(
    `SELECT u.state, u.amount_cents, u.prepared_transaction_id, t.state AS attempt_state
       FROM v2_usd_liquidity_reservations u LEFT JOIN v2_transactions t ON t.prepared_transaction_id = u.prepared_transaction_id
      WHERE u.obligation_id = $1 ORDER BY (u.state IN ('ACTIVE', 'SETTLED')) DESC, u.created_at DESC LIMIT 1`,
    [obligation.obligation_id])).rows[0];
  const payout = (await client.query<{ state: UsdPayoutState }>(`SELECT state FROM v2_usd_payouts WHERE obligation_id = $1`, [obligation.obligation_id])).rows[0];
  return deriveSettlementFacts(reservation, payout?.state, requestState);
}

/**
 * Settlement facts from the obligation's preferred USD reservation (ACTIVE or SETTLED first, then newest) and its
 * payout state. Shared by the single read (settlementFacts) and the set-based merchant list.
 *
 * Inputs:
 *   reservation - The reservation with its attempt's state, or undefined.
 *   payoutState - The payout's state, or undefined.
 *   requestState - The request's state.
 *
 * Returns:
 *   The facts.
 *
 * Errors: None.
 */
export function deriveSettlementFacts(
  reservation: { state: "ACTIVE" | "SETTLED" | "RELEASED"; amount_cents: string; prepared_transaction_id: string; attempt_state: string | null } | undefined,
  payoutState: UsdPayoutState | undefined,
  requestState: string,
): SettlementFactsRow {
  const liquidity: LiquidityState = reservation === undefined ? "NOT_RESERVED"
    : reservation.state === "ACTIVE" ? "RESERVED" : reservation.state;
  let collection: CollectionState = reservation?.attempt_state == null ? "NOT_STARTED" : ATTEMPT_TO_COLLECTION[reservation.attempt_state] ?? "REQUIRES_REVIEW";
  if (requestState === "PAID") collection = "VERIFIED_FINALIZED";
  return {
    liquidity,
    liquidityAmountCents: reservation === undefined ? 0 : Number(reservation.amount_cents),
    collection,
    payout: payoutState ?? "NOT_CREATED",
    attemptId: reservation?.prepared_transaction_id ?? null,
  };
}

/**
 * The public, bank-detail-free settlement summary of a request.
 *
 * Inputs:
 *   client - Database client.
 *   row - The request (its id and state).
 *
 * Returns:
 *   The summary, or null for a direct USDC request.
 *
 * Errors: DatabaseError from pg.
 */
export async function publicSettlementSummary(
  client: PoolClient, row: { request_id: string; state: string }, payoutExecution?: boolean,
): Promise<PublicSettlementSummary | null> {
  const obligation = await obligationOf(client, row.request_id);
  if (obligation === null) return null;
  const facts = await settlementFacts(client, obligation, row.state);
  return summaryOf(row.state as FiatSettlementFacts["requestState"], facts, payoutExecution);
}

/**
 * Whether sandbox payout execution is on, for status wording; undefined without USD settlement.
 *
 * Inputs:
 *   ctx - Anything with the optional settlement port.
 *
 * Returns:
 *   The switch, or undefined.
 *
 * Errors: None.
 */
export function payoutExecutionOf(ctx: { settlement?: { config: { payoutExecution: boolean } } | null }): boolean | undefined {
  return ctx.settlement == null ? undefined : ctx.settlement.config.payoutExecution;
}

/**
 * Builds the summary from facts.
 *
 * Inputs:
 *   requestState - Request state.
 *   facts - Settlement facts.
 *   payoutExecution - The execution switch, for wording a held payout; absent: switch-independent text.
 *
 * Returns:
 *   The public summary.
 *
 * Errors: None.
 */
export function summaryOf(requestState: FiatSettlementFacts["requestState"], facts: SettlementFactsRow, payoutExecution?: boolean): PublicSettlementSummary {
  const derived = deriveFiatSettlementStatus({
    requestState, liquidity: facts.liquidity, collection: facts.collection, payout: facts.payout,
    ...(payoutExecution === undefined ? {} : { payoutExecution }),
  });
  return {
    mode: "USD_BANK_SANDBOX", environment: "SANDBOX", status: derived.status, statusText: derived.statusText,
    collection: facts.collection, payout: facts.payout, simulated: true,
  };
}
