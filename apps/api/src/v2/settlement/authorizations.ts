import type { PoolClient } from "pg";
import { withTransaction } from "../../db.ts";
import { type V2Context, V2Error, newId } from "../context.ts";
import type { PayoutRow } from "./payouts.ts";

/**
 * Operation-level payout authorization (M6.2.3, migration 022).
 *
 * The aggregate limits (V2_USD_MAX_OUTSTANDING_CENTS, V2_USD_MAX_CUMULATIVE_CENTS) bound how much can move; they cannot
 * say which payout may move. An authorization names exactly one payout and binds the terms it may be sent under:
 * environment, provider, provider beneficiary, currency, maximum amount, the payout's own ACTIVE liquidity reservation,
 * pool, expiry, who authorized it and under which approval, and the execution state it may leave (PAYOUT_PENDING).
 *
 * It is consumed in the same transaction as the single-send fence (payouts.ts send), and migration 022's trigger refuses
 * the PAYOUT_PENDING -> SUBMITTED transition without a matching CONSUMED authorization, so no send path (event
 * dispatch, periodic or recovery worker, manual retry, another instance) can submit an unauthorized payout. Reads,
 * webhooks and reconciliation of submitted payouts are not affected, and nothing here releases a reservation.
 */

export type PayoutAuthorizationRow = {
  authorization_id: string;
  payout_id: string;
  obligation_id: string;
  environment: string;
  provider: string;
  provider_beneficiary_id: string;
  currency: string;
  max_amount_cents: string;
  liquidity_reservation_id: string;
  pool_id: string;
  permitted_state: string;
  authorized_by: string;
  approval_reference: string;
  state: "ACTIVE" | "CONSUMED" | "REVOKED";
  created_at: Date;
  expires_at: Date;
  consumed_at: Date | null;
  revoked_at: Date | null;
  revoke_reason: string | null;
};

/** Why a payout cannot be sent under its authorization right now. */
export type AuthorizationBlock =
  | "NO_AUTHORIZATION"
  | "AUTHORIZATION_EXPIRED"
  | "AUTHORIZATION_CONSUMED"
  | "AUTHORIZATION_WRONG_ENVIRONMENT"
  | "AUTHORIZATION_WRONG_PROVIDER"
  | "AUTHORIZATION_WRONG_BENEFICIARY"
  | "AUTHORIZATION_WRONG_CURRENCY"
  | "AUTHORIZATION_AMOUNT_EXCEEDED"
  | "AUTHORIZATION_WRONG_RESERVATION"
  | "AUTHORIZATION_WRONG_POOL"
  | "AUTHORIZATION_WRONG_STATE"
  | "RESERVATION_NOT_ACTIVE";

/** What an operator authorizes. Every field must equal the payout's own record. */
export type AuthorizationRequest = {
  payoutId: string;
  environment: "SANDBOX";
  provider: "rapyd";
  providerBeneficiaryId: string;
  currency: "USD";
  maxAmountCents: bigint;
  liquidityReservationId: string;
  expiresInSeconds: number;
  authorizedBy: string;
  approvalReference: string;
};

const MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * Compares an authorization with the payout it would release, at a given time.
 *
 * Inputs:
 *   auth - The payout's live authorization, or undefined.
 *   row - The payout.
 *   reservationState - State of the payout's liquidity reservation now.
 *   now - Decision time.
 *
 * Returns:
 *   Null when the payout may be fenced under it, otherwise the first reason it may not.
 *
 * Errors: None.
 */
export function authorizationMismatch(
  auth: PayoutAuthorizationRow | undefined, row: PayoutRow & { environment?: string; provider?: string; currency?: string },
  reservationState: string | null, now: Date,
): AuthorizationBlock | null {
  if (auth === undefined) return "NO_AUTHORIZATION";
  if (auth.state === "CONSUMED") return "AUTHORIZATION_CONSUMED";
  if (auth.state !== "ACTIVE") return "NO_AUTHORIZATION";
  if (auth.expires_at.getTime() <= now.getTime()) return "AUTHORIZATION_EXPIRED";
  if (auth.environment !== (row.environment ?? "SANDBOX")) return "AUTHORIZATION_WRONG_ENVIRONMENT";
  if (auth.provider !== (row.provider ?? "rapyd")) return "AUTHORIZATION_WRONG_PROVIDER";
  if (auth.provider_beneficiary_id !== row.provider_beneficiary_id) return "AUTHORIZATION_WRONG_BENEFICIARY";
  if (auth.currency !== (row.currency ?? "USD")) return "AUTHORIZATION_WRONG_CURRENCY";
  if (BigInt(row.amount_cents) > BigInt(auth.max_amount_cents)) return "AUTHORIZATION_AMOUNT_EXCEEDED";
  if (auth.liquidity_reservation_id !== row.liquidity_reservation_id || auth.obligation_id !== row.obligation_id) return "AUTHORIZATION_WRONG_RESERVATION";
  if (auth.pool_id !== row.pool_id) return "AUTHORIZATION_WRONG_POOL";
  if (auth.permitted_state !== row.state || row.state !== "PAYOUT_PENDING" || row.submit_count !== 0) return "AUTHORIZATION_WRONG_STATE";
  if (reservationState !== "ACTIVE") return "RESERVATION_NOT_ACTIVE";
  return null;
}

async function liveAuthorization(db: V2Context["pool"] | PoolClient, payoutId: string, lock: boolean): Promise<PayoutAuthorizationRow | undefined> {
  return (await db.query<PayoutAuthorizationRow>(
    `SELECT * FROM v2_payout_authorizations WHERE payout_id = $1 AND state IN ('ACTIVE', 'CONSUMED')${lock ? " FOR UPDATE" : ""}`, [payoutId])).rows[0];
}

async function reservationState(db: V2Context["pool"] | PoolClient, reservationId: string, lock: boolean): Promise<string | null> {
  return (await db.query<{ state: string }>(
    `SELECT state FROM v2_usd_liquidity_reservations WHERE reservation_id = $1${lock ? " FOR UPDATE" : ""}`, [reservationId])).rows[0]?.state ?? null;
}

/**
 * Read-only pre-check used before any provider call: whether the payout has a usable authorization now. The fence
 * repeats the check under locks; this one only avoids spending provider requests on a payout that cannot be sent.
 *
 * Inputs:
 *   ctx - Context.
 *   row - The payout.
 *
 * Returns:
 *   Null when authorized now, otherwise the reason.
 *
 * Errors: DatabaseError from pg.
 */
export async function authorizationBlock(ctx: V2Context, row: PayoutRow): Promise<AuthorizationBlock | null> {
  const [auth, reservation] = await Promise.all([liveAuthorization(ctx.pool, row.payout_id, false), reservationState(ctx.pool, row.liquidity_reservation_id, false)]);
  return authorizationMismatch(auth, row, reservation, ctx.now());
}

/**
 * Consumes the payout's authorization inside the caller's fence transaction. The authorization and the reservation are
 * locked, the binding is checked against the locked payout row, and the authorization becomes CONSUMED. The caller then
 * moves the payout to SUBMITTED in the same transaction; migration 022's trigger checks the same binding again.
 *
 * Inputs:
 *   client - The fence transaction.
 *   row - The payout, locked FOR UPDATE by the caller.
 *   now - Fence time.
 *
 * Returns:
 *   Null when consumed, otherwise why the payout may not be fenced (nothing changed).
 *
 * Errors: DatabaseError from pg.
 */
export async function consumeAuthorization(client: PoolClient, row: PayoutRow, now: Date): Promise<AuthorizationBlock | null> {
  const auth = await liveAuthorization(client, row.payout_id, true);
  const reservation = await reservationState(client, row.liquidity_reservation_id, true);
  const blocked = authorizationMismatch(auth, row, reservation, now);
  if (blocked !== null) return blocked;
  await client.query(`UPDATE v2_payout_authorizations SET state = 'CONSUMED', consumed_at = $2 WHERE authorization_id = $1 AND state = 'ACTIVE'`,
    [auth!.authorization_id, now]);
  return null;
}

/**
 * Records an operator's authorization for one PAYOUT_PENDING payout. Refuses unless every bound term equals the payout's
 * own record, its reservation is ACTIVE and it has never been sent, so an authorization can only describe what the
 * payout already is.
 *
 * Inputs:
 *   ctx - Context (pool and clock).
 *   request - What is authorized.
 *
 * Returns:
 *   The authorization row.
 *
 * Errors:
 *   V2Error VALIDATION_FAILED (bad field), NOT_FOUND (no such payout), INVALID_STATE (payout not PAYOUT_PENDING, a live
 *   authorization exists already, or a bound term differs from the payout).
 */
export async function createPayoutAuthorization(ctx: Pick<V2Context, "pool" | "now">, request: AuthorizationRequest): Promise<PayoutAuthorizationRow> {
  if (!/^[a-z][a-z0-9:._-]{1,63}$/.test(request.authorizedBy)) throw new V2Error("VALIDATION_FAILED", "authorizedBy must be a short lowercase identity.", null, "authorizedBy");
  if (request.approvalReference.trim().length === 0 || request.approvalReference.length > 200) throw new V2Error("VALIDATION_FAILED", "approvalReference is required.", null, "approvalReference");
  if (!Number.isInteger(request.expiresInSeconds) || request.expiresInSeconds < 60 || request.expiresInSeconds > MAX_LIFETIME_SECONDS) {
    throw new V2Error("VALIDATION_FAILED", "expiresInSeconds must be between 60 and 86400.", null, "expiresInSeconds");
  }
  if (request.maxAmountCents <= 0n) throw new V2Error("VALIDATION_FAILED", "maxAmountCents must be positive.", null, "maxAmountCents");
  return withTransaction(ctx.pool, async (client) => {
    const row = (await client.query<PayoutRow & { environment: string; provider: string; currency: string }>(
      `SELECT * FROM v2_usd_payouts WHERE payout_id = $1 FOR UPDATE`, [request.payoutId])).rows[0];
    if (row === undefined) throw new V2Error("NOT_FOUND", "Payout not found.");
    const now = ctx.now();
    const draft: PayoutAuthorizationRow = {
      authorization_id: newId(), payout_id: row.payout_id, obligation_id: row.obligation_id, environment: request.environment, provider: request.provider,
      provider_beneficiary_id: request.providerBeneficiaryId, currency: request.currency, max_amount_cents: request.maxAmountCents.toString(),
      liquidity_reservation_id: request.liquidityReservationId, pool_id: row.pool_id, permitted_state: "PAYOUT_PENDING", authorized_by: request.authorizedBy,
      approval_reference: request.approvalReference, state: "ACTIVE", created_at: now, expires_at: new Date(now.getTime() + request.expiresInSeconds * 1000),
      consumed_at: null, revoked_at: null, revoke_reason: null,
    };
    if ((await liveAuthorization(client, row.payout_id, true)) !== undefined) throw new V2Error("INVALID_STATE", "This payout already has a live authorization.");
    const blocked = authorizationMismatch(draft, row, await reservationState(client, row.liquidity_reservation_id, true), now);
    if (blocked !== null) throw new V2Error("INVALID_STATE", `The authorization does not match the payout (${blocked}).`);
    const inserted = (await client.query<PayoutAuthorizationRow>(
      `INSERT INTO v2_payout_authorizations (authorization_id, payout_id, obligation_id, environment, provider, provider_beneficiary_id, currency,
         max_amount_cents, liquidity_reservation_id, pool_id, permitted_state, authorized_by, approval_reference, state, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ACTIVE', $14, $15) RETURNING *`,
      [draft.authorization_id, draft.payout_id, draft.obligation_id, draft.environment, draft.provider, draft.provider_beneficiary_id, draft.currency,
        draft.max_amount_cents, draft.liquidity_reservation_id, draft.pool_id, draft.permitted_state, draft.authorized_by, draft.approval_reference,
        draft.created_at, draft.expires_at])).rows[0]!;
    return inserted;
  });
}

/**
 * Revokes an ACTIVE authorization (no effect on a consumed one: that send already happened and is reconciled by reads).
 *
 * Inputs:
 *   ctx - Context.
 *   authorizationId - Authorization.
 *   reason - Short reason code.
 *
 * Returns:
 *   True when it was ACTIVE and is now REVOKED.
 *
 * Errors: DatabaseError from pg.
 */
export async function revokePayoutAuthorization(ctx: Pick<V2Context, "pool" | "now">, authorizationId: string, reason: string): Promise<boolean> {
  const result = await ctx.pool.query(
    `UPDATE v2_payout_authorizations SET state = 'REVOKED', revoked_at = $2, revoke_reason = $3 WHERE authorization_id = $1 AND state = 'ACTIVE'`,
    [authorizationId, ctx.now(), reason.slice(0, 64)]);
  return (result.rowCount ?? 0) === 1;
}
