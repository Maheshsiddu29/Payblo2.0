import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../../db.ts";
import { type V2Context, V2Error, lockOne, newId } from "../context.ts";
import { bumpRequest } from "../requests.ts";
import type { SettlementPort } from "./config.ts";
import { FAILED_PROVIDER_STATUSES, canonicalDigest } from "./rapyd-usd.ts";
import { type ObligationRow, obligationOf } from "./status.ts";
import { span } from "../trace.ts";

/**
 * Provider-backed USD liquidity for USD bank invoices.
 *
 * A reservation is a database fact, checked against a recent provider reading
 * of the pinned funding wallet. It is never treated as provider-verified
 * liquidity on its own: a payout re-reads the provider before it is sent.
 *
 * Every reservation and payout in this database locks the pool row, so two
 * runtimes on one database cannot both spend the same balance. A runtime on
 * another database (or the legacy worker) is caught at the provider: any
 * payout from the pinned wallet that this database did not create counts
 * against the balance while unresolved, and once the pool exists it trips
 * the breaker, which stops new reservations and payouts until an operator
 * clears it.
 */

export type PoolRow = {
  pool_id: string;
  provider_wallet_id: string;
  observed_available_cents: string | null;
  observed_foreign_pending_cents: string | null;
  observed_at: Date | null;
  observation_sha256: Buffer | null;
  breaker_reason: string | null;
  breaker_at: Date | null;
  created_at: Date;
};

/**
 * Creates the pool row for the pinned wallet if it does not exist.
 *
 * Inputs:
 *   db - Pool or transaction client.
 *   settlement - Settlement port.
 *   now - Time.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError from pg.
 */
export async function ensurePool(db: Pool | PoolClient, settlement: SettlementPort, now: Date): Promise<void> {
  // No conflict target on purpose (M6.2 root cause): the row is unique on pool_id AND provider_wallet_id. With
  // `ON CONFLICT (pool_id)` two first-time inserts racing for the same pool arbitrate only on pool_id, so the loser
  // failed on the wallet index (23505, v2_usd_liquidity_pools_provider_wallet_id_key) and the invoice request
  // answered 500. A CHECK pins pool_id = 'rapyd-sandbox:' || provider_wallet_id, so either conflict is this same row.
  await db.query(
    `INSERT INTO v2_usd_liquidity_pools (pool_id, provider, environment, provider_wallet_id, currency, created_at, updated_at)
     VALUES ($1, 'rapyd', 'SANDBOX', $2, 'USD', $3, $3) ON CONFLICT DO NOTHING`,
    [settlement.config.poolId, settlement.config.pinned.walletId, now]);
}

/**
 * Reads the pinned wallet's USD balance and recent payouts from the provider
 * and records the observation on the pool row. Trips the breaker when a
 * payout from the pinned wallet appears that this database did not create.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *
 * Returns:
 *   The updated pool row.
 *
 * Errors:
 *   RapydError - Provider read failure (the previous observation stays and ages out).
 */
export async function observeLiquidity(ctx: V2Context): Promise<PoolRow> {
  return span("liquidity.observe", () => observeLiquidityUntimed(ctx));
}

/** observeLiquidity without its trace span. */
async function observeLiquidityUntimed(ctx: V2Context): Promise<PoolRow> {
  const settlement = ctx.settlement!;
  const now = ctx.now();
  await ensurePool(ctx.pool, settlement, now);
  const [wallet, payouts] = await Promise.all([
    span("liquidity.rapydWallet", () => settlement.provider.readWalletUsd(settlement.config.pinned.walletId)),
    span("liquidity.rapydPayouts", () => settlement.provider.listRecentPayouts()),
  ]);
  const ours = new Set((await ctx.pool.query<{ merchant_reference: string }>(
    `SELECT merchant_reference FROM v2_usd_payouts WHERE pool_id = $1`, [settlement.config.poolId])).rows.map((r) => r.merchant_reference));
  const pool = (await ctx.pool.query<PoolRow>(`SELECT * FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [settlement.config.poolId])).rows[0]!;
  const fromWallet = payouts.filter((p) => p.walletIds.includes(settlement.config.pinned.walletId) && !ours.has(p.merchantReference));
  // Unresolved payouts someone else made from this wallet count against it at their USD debit. One whose USD debit
  // cannot be read is not guessed at: it trips the breaker.
  const unresolved = fromWallet.filter((p) => p.status !== "Completed" && !FAILED_PROVIDER_STATUSES.has(p.status));
  const unreadable = unresolved.find((p) => p.senderCurrency !== "USD" || p.senderAmountCents === null);
  const foreignPending = unresolved.reduce((sum, p) => sum + (p.senderAmountCents ?? 0n), 0n);
  const poolSince = Math.floor(pool.created_at.getTime() / 1000);
  const foreignSince = fromWallet.find((p) => p.createdAt !== null && p.createdAt >= poolSince);
  const breaker = foreignSince !== undefined ? `FOREIGN_PAYOUT_FROM_POOL_WALLET:${foreignSince.id}`
    : unreadable !== undefined ? `FOREIGN_PAYOUT_WITHOUT_USD_DEBIT:${unreadable.id}` : null;
  const digest = Buffer.from(canonicalDigest({ wallet: wallet.digest, payouts: payouts.map((p) => p.digest), observedAt: now.toISOString() }), "hex");
  const updated = await ctx.pool.query<PoolRow>(
    `UPDATE v2_usd_liquidity_pools
        SET observed_available_cents = $2, observed_foreign_pending_cents = $3, observed_at = $4, observation_sha256 = $5, updated_at = $4,
            breaker_reason = COALESCE(breaker_reason, $6), breaker_at = CASE WHEN breaker_reason IS NULL AND $6::text IS NOT NULL THEN $4 ELSE breaker_at END
      WHERE pool_id = $1 RETURNING *`,
    [settlement.config.poolId, wallet.availableCents.toString(), foreignPending.toString(), now, digest,
      breaker]);
  return updated.rows[0]!;
}

/**
 * Sum of USD this database has committed from the pool: every ACTIVE
 * reservation, which covers each unresolved payout too, since a payout's
 * reservation stays active until the provider shows a final outcome.
 *
 * Inputs:
 *   client - Client holding the pool lock.
 *   poolId - Pool.
 *
 * Returns:
 *   Committed cents and cumulative cents (active plus settled).
 *
 * Errors: DatabaseError from pg.
 */
async function committedCents(client: PoolClient, poolId: string): Promise<{ committed: bigint; cumulative: bigint }> {
  const row = (await client.query<{ committed: string; cumulative: string }>(
    `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE state = 'ACTIVE'), 0)::text AS committed,
            COALESCE(SUM(amount_cents) FILTER (WHERE state IN ('ACTIVE', 'SETTLED')), 0)::text AS cumulative
       FROM v2_usd_liquidity_reservations WHERE pool_id = $1`, [poolId])).rows[0]!;
  return { committed: BigInt(row.committed), cumulative: BigInt(row.cumulative) };
}

/**
 * Before any expensive preparation: refuses early when a USD bank invoice
 * cannot be reserved, refreshing a stale provider observation first.
 *
 * Inputs:
 *   ctx - Service context.
 *   requestId - The intent's payment request, or null.
 *
 * Returns:
 *   The obligation, or null for a direct USDC payment.
 *
 * Errors:
 *   V2Error SETTLEMENT_UNAVAILABLE - Settlement not configured, breaker tripped or provider unreadable.
 *   V2Error SETTLEMENT_LIQUIDITY_UNAVAILABLE - Not enough free sandbox USD or an exposure limit reached.
 */
export async function preflightLiquidity(ctx: V2Context, requestId: string | null): Promise<ObligationRow | null> {
  if (requestId === null) return null;
  const client = await ctx.pool.connect();
  let obligation: ObligationRow | null;
  try {
    obligation = await obligationOf(client, requestId);
  } finally {
    client.release();
  }
  if (obligation === null) return null;
  const settlement = ctx.settlement;
  if (settlement == null || settlement.config.poolId !== obligation.pool_id) {
    throw new V2Error("SETTLEMENT_UNAVAILABLE", "USD settlement is not available right now. Nothing was prepared.");
  }
  const pool = (await ctx.pool.query<PoolRow>(`SELECT * FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [obligation.pool_id])).rows[0];
  if (pool === undefined || pool.observed_at === null || ctx.now().getTime() - pool.observed_at.getTime() > settlement.config.observationMaxAgeMs / 2) {
    try {
      await observeLiquidity(ctx);
    } catch {
      throw new V2Error("SETTLEMENT_UNAVAILABLE", "The sandbox payout provider could not be read. Nothing was prepared.");
    }
  }
  await withTransaction(ctx.pool, async (tx) => {
    await checkCapacity(ctx, tx, obligation, false);
  });
  return obligation;
}

/**
 * Advisory capacity check before a USD bank invoice is created (PERF-01 B4): the same limits and freshness rule as
 * prepare, without the pool lock, refreshing the observation when it is older than half the maximum age. It only
 * avoids creating an invoice that could not be paid now; the authoritative check and the reservation stay at prepare,
 * under the pool lock, so two invoices may both pass here while only one can be prepared.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *   usdAmountCents - The invoice amount.
 *
 * Returns: Nothing.
 *
 * Errors:
 *   V2Error SETTLEMENT_UNAVAILABLE or SETTLEMENT_LIQUIDITY_UNAVAILABLE (nothing was created).
 */
export async function advisoryCapacityCheck(ctx: V2Context, usdAmountCents: bigint): Promise<void> {
  const settlement = ctx.settlement!;
  const pool = (await ctx.pool.query<PoolRow>(`SELECT observed_at FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [settlement.config.poolId])).rows[0];
  if (pool === undefined || pool.observed_at === null || ctx.now().getTime() - pool.observed_at.getTime() > settlement.config.observationMaxAgeMs / 2) {
    try {
      await observeLiquidity(ctx);
    } catch {
      throw new V2Error("SETTLEMENT_UNAVAILABLE", "The sandbox payout provider could not be read. No invoice was created.");
    }
  }
  const client = await ctx.pool.connect();
  try {
    await checkCapacity(ctx, client, { pool_id: settlement.config.poolId, usd_amount_cents: usdAmountCents.toString() } as ObligationRow, false);
  } catch (error) {
    if (error instanceof V2Error && error.code === "SETTLEMENT_LIQUIDITY_UNAVAILABLE") {
      throw new V2Error("SETTLEMENT_LIQUIDITY_UNAVAILABLE", "Not enough sandbox USD is free for a new invoice right now. No invoice was created.");
    }
    throw error;
  } finally {
    client.release();
  }
}

/** Background refresh keeps the observation this fresh while it may be needed (PERF-01 B3). */
export const BACKGROUND_OBSERVATION_AGE_MS = 20_000;

/**
 * Refreshes the provider observation in the background while a USD bank invoice is open or USD is reserved, so
 * prepare rarely reads Rapyd inline. Nothing here reserves or relaxes anything: prepare still refreshes inline when
 * the observation is older than half the maximum age, and checkCapacity still refuses one older than the maximum.
 * With no open invoice and no active reservation, no provider call is made.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Whether a refresh was made.
 *
 * Errors:
 *   RapydError or DatabaseError (the caller ignores them; the observation then ages out and prepare refreshes).
 */
export async function refreshLiquidityInBackground(ctx: V2Context): Promise<boolean> {
  const settlement = ctx.settlement;
  if (settlement == null) return false;
  const now = ctx.now();
  const needed = await ctx.pool.query<{ needed: boolean; observed_at: Date | null }>(
    `SELECT (EXISTS (SELECT 1 FROM v2_settlement_obligations o JOIN v2_payment_requests r ON r.request_id = o.request_id
                      WHERE o.pool_id = $1 AND r.state = 'OPEN' AND r.expires_at > $2)
          OR EXISTS (SELECT 1 FROM v2_usd_liquidity_reservations WHERE pool_id = $1 AND state = 'ACTIVE')) AS needed,
            (SELECT observed_at FROM v2_usd_liquidity_pools WHERE pool_id = $1) AS observed_at`,
    [settlement.config.poolId, now]);
  const row = needed.rows[0]!;
  if (!row.needed) return false;
  if (row.observed_at !== null && now.getTime() - row.observed_at.getTime() <= BACKGROUND_OBSERVATION_AGE_MS) return false;
  await observeLiquidity(ctx);
  return true;
}

/**
 * Checks the pool, under its lock, for room to reserve this obligation.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Transaction client.
 *   obligation - Obligation.
 *   lock - Take the pool row lock.
 *
 * Returns:
 *   The pool row and the figures checked.
 *
 * Errors:
 *   V2Error SETTLEMENT_UNAVAILABLE or SETTLEMENT_LIQUIDITY_UNAVAILABLE.
 */
async function checkCapacity(ctx: V2Context, client: PoolClient, obligation: ObligationRow, lock: boolean) {
  return span("liquidity.capacity", () => checkCapacityUntimed(ctx, client, obligation, lock));
}

/** checkCapacity without its trace span. */
async function checkCapacityUntimed(ctx: V2Context, client: PoolClient, obligation: ObligationRow, lock: boolean) {
  const settlement = ctx.settlement!;
  const pool = await lockOne<PoolRow>(client, `SELECT * FROM v2_usd_liquidity_pools WHERE pool_id = $1${lock ? " FOR UPDATE" : ""}`, [obligation.pool_id]);
  if (pool === null || pool.breaker_reason !== null) {
    throw new V2Error("SETTLEMENT_UNAVAILABLE", "USD settlement is paused for review. Nothing was prepared.");
  }
  if (pool.observed_at === null || pool.observed_available_cents === null || pool.observation_sha256 === null ||
      ctx.now().getTime() - pool.observed_at.getTime() > settlement.config.observationMaxAgeMs) {
    throw new V2Error("SETTLEMENT_UNAVAILABLE", "The sandbox payout balance is not current. Try again.");
  }
  const amount = BigInt(obligation.usd_amount_cents);
  const { committed, cumulative } = await committedCents(client, obligation.pool_id);
  const available = BigInt(pool.observed_available_cents) - BigInt(pool.observed_foreign_pending_cents ?? "0");
  const { limits } = settlement.config;
  if (amount > limits.maxPayoutCents || committed + amount > available || committed + amount > limits.maxOutstandingCents ||
      cumulative + amount > limits.maxCumulativeCents) {
    throw new V2Error("SETTLEMENT_LIQUIDITY_UNAVAILABLE", "Not enough sandbox USD is free for this invoice right now. Nothing was prepared.");
  }
  return { pool, amount, committed, available };
}

/**
 * Reserves USD for an obligation inside the prepare transaction, after the
 * attempt row is written and before anything is returned for signing. If it
 * throws, the whole preparation rolls back.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - The prepare transaction (holding the request and intent locks).
 *   input - Obligation, intent, request reservation, attempt and exact debit.
 *
 * Returns:
 *   The reservation id.
 *
 * Errors:
 *   V2Error SETTLEMENT_UNAVAILABLE, SETTLEMENT_LIQUIDITY_UNAVAILABLE, or RECIPIENT_INVALID when the intent does
 *   not pay the obligation's collection wallet the exact amount.
 */
export async function reserveLiquidity(ctx: V2Context, client: PoolClient, input: {
  obligation: ObligationRow;
  intent: { intent_id: string; cluster: string; recipient_wallet: string; recipient_token_account: string; amount_atomic: string; mint: string };
  requestReservationId: string | null;
  attemptId: string;
  /** Exact customer-authorised debit: USDC for direct funding, SOL lamports for a conversion. Recorded, not compared with the obligation. */
  debitMint: string;
  debitAtomic: bigint;
  /** Exact USDC the attempt transfers to the collection wallet. Must equal the obligation. */
  settlementAtomic?: bigint;
  now: Date;
}): Promise<string> {
  const { obligation: o, intent } = input;
  const settlement = input.settlementAtomic ?? input.debitAtomic;
  if (input.requestReservationId === null || intent.cluster !== o.cluster || intent.recipient_wallet !== o.collection_wallet ||
      intent.recipient_token_account !== o.collection_token_account || intent.mint !== o.mint ||
      (input.settlementAtomic === undefined && input.debitMint !== o.mint) || input.debitAtomic <= 0n ||
      BigInt(intent.amount_atomic) !== BigInt(o.settlement_atomic) || settlement !== BigInt(o.settlement_atomic)) {
    throw new V2Error("RECIPIENT_INVALID", "This payment does not match the invoice's settlement terms. Nothing was prepared.");
  }
  if (ctx.settlement == null || ctx.settlement.config.poolId !== o.pool_id) {
    throw new V2Error("SETTLEMENT_UNAVAILABLE", "USD settlement is not available right now. Nothing was prepared.");
  }
  // A Payblo-paid attempt this preparation just abandoned (never co-signed) cannot land: its reservation is released with that proof.
  const live = await client.query<{ reservation_id: string; intent_id: string; attempt_state: string }>(
    `SELECT u.reservation_id, u.intent_id, t.state AS attempt_state FROM v2_usd_liquidity_reservations u
       JOIN v2_transactions t ON t.prepared_transaction_id = u.prepared_transaction_id
      WHERE u.obligation_id = $1 AND u.state IN ('ACTIVE', 'SETTLED') FOR UPDATE OF u`, [o.obligation_id]);
  for (const row of live.rows) {
    if (row.intent_id === intent.intent_id && (row.attempt_state === "ABANDONED" || row.attempt_state === "DROPPED")) {
      await client.query(`UPDATE v2_usd_liquidity_reservations SET state = 'RELEASED', release_reason = $2, released_at = $3 WHERE reservation_id = $1`,
        [row.reservation_id, row.attempt_state === "ABANDONED" ? "NOT_AUTHORISED" : "PROVEN_NOT_LANDED", input.now]);
    } else {
      throw new V2Error("REQUEST_IN_PROGRESS", "Another payment holds this invoice's settlement. Nothing was prepared.");
    }
  }
  const { pool, amount, committed, available } = await checkCapacity(ctx, client, o, true);
  const reservationId = newId();
  await client.query(
    `INSERT INTO v2_usd_liquidity_reservations (reservation_id, pool_id, obligation_id, cluster, intent_id, request_reservation_id, prepared_transaction_id,
       amount_cents, debit_mint, debit_atomic, observation_sha256, observed_available_cents, committed_cents_before, state, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ACTIVE', $14)`,
    [reservationId, pool.pool_id, o.obligation_id, o.cluster, intent.intent_id, input.requestReservationId, input.attemptId, amount.toString(),
      input.debitMint, input.debitAtomic.toString(), pool.observation_sha256, available.toString(), committed.toString(), input.now]);
  return reservationId;
}

/**
 * Releases USD reservations whose collection is proven not to happen: the
 * single-use request reservation they back was released (that release
 * already requires proof the attempt cannot land, or a verified failure), and
 * no payout was ever recorded.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Number released.
 *
 * Errors: DatabaseError from pg.
 */
export async function releaseUncollectedReservations(ctx: V2Context): Promise<number> {
  const due = await ctx.pool.query<{ reservation_id: string; release_reason: string; request_id: string }>(
    `SELECT u.reservation_id, r.release_reason, r.request_id FROM v2_usd_liquidity_reservations u
       JOIN v2_request_reservations r ON r.reservation_id = u.request_reservation_id
      WHERE u.state = 'ACTIVE' AND r.state = 'RELEASED' AND u.cluster = $1
        AND NOT EXISTS (SELECT 1 FROM v2_usd_payouts p WHERE p.liquidity_reservation_id = u.reservation_id)
      LIMIT 100`, [ctx.cluster]);
  let released = 0;
  for (const row of due.rows) {
    const done = await withTransaction(ctx.pool, async (client) => {
      await client.query(`SELECT 1 FROM v2_payment_requests WHERE request_id = $1 FOR UPDATE`, [row.request_id]);
      const result = await client.query(
        `UPDATE v2_usd_liquidity_reservations SET state = 'RELEASED', release_reason = $2, released_at = $3
          WHERE reservation_id = $1 AND state = 'ACTIVE'
            AND NOT EXISTS (SELECT 1 FROM v2_usd_payouts p WHERE p.liquidity_reservation_id = $1)`,
        [row.reservation_id, row.release_reason, ctx.now()]);
      if ((result.rowCount ?? 0) > 0) await bumpRequest(client, row.request_id, ctx.now());
      return (result.rowCount ?? 0) > 0;
    });
    if (done) released += 1;
  }
  return released;
}
