import type { PoolClient } from "pg";
import { type ObservedTransferClassification } from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, sha256 } from "./context.ts";
import { associatedTokenAccount } from "./intents.ts";
import { type RequestRow, bumpRequest, lockRequest } from "./requests.ts";
import { decodeWireTransaction, transactionSignatureOf } from "./solana/payment-tx.ts";
import { RpcUnavailableError, type SolanaRpcPort } from "./solana/rpc.ts";

/**
 * Detection of transfers that carry a payment request's reference but were
 * not built by Payblo's checkout. Payblo cannot prevent such transfers; it
 * records and classifies them for the merchant. A detected transfer never
 * marks a request paid and never settles a reservation.
 *
 * Only finalized transactions are recorded, so a rolled-back transfer is
 * never reported.
 */

/** Closed requests are still scanned for late transfers for this long. */
const LATE_SCAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How often the periodic scanner re-lists a request (M6.7-C S1). OPEN requests every pass, because an unresolved outside
 * transfer on an open invoice blocks cancellation and is shown to the merchant at once. A closed request can only gain an
 * informational late or duplicate record (nothing is paid, settled or released from it), so it is re-listed every 5 min
 * for its first day and every 60 min until the 7-day window ends.
 */
export const SCAN_TIERS = { recentClosedMs: 5 * 60_000, olderClosedMs: 60 * 60_000, recentWindowMs: 24 * 60 * 60_000 } as const;

/** Pass period of the server's scanner timer; half of it is the scheduling slack for closed tiers. */
export const SCAN_PASS_MS = 30_000;

export type ObservedScannerOptions = {
  /** Minimum spacing between this scanner's RPC requests (S3). Default 250 ms: at most 4 requests per second. */
  minRequestSpacingMs?: number;
  /** Pause after a rate-limited answer (S4). Default 10 s. */
  rateLimitBackoffMs?: number;
  /** Requests listed per pass at most (OPEN requests are never dropped for it). Default 100. */
  maxRequestsPerPass?: number;
  /** Monotonic milliseconds for pacing. Tests replace it. */
  monotonicMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Re-list interval of a request (M6.7-C S1).
 *
 * Inputs:
 *   request - State and last change of the request (a closed request's last change is when it closed, or a later
 *     recorded transfer, which only makes it scanned more often).
 *   nowMs - Current time.
 *
 * Returns:
 *   0 for an OPEN request (every pass), otherwise the closed tier's interval in milliseconds.
 *
 * Errors: None.
 */
export function scanIntervalMs(request: Pick<RequestRow, "state" | "updated_at">, nowMs: number): number {
  if (request.state === "OPEN") return 0;
  return nowMs - request.updated_at.getTime() < SCAN_TIERS.recentWindowMs ? SCAN_TIERS.recentClosedMs : SCAN_TIERS.olderClosedMs;
}

/**
 * The server's periodic observed-transfer scanner (M6.7-C Phase 1): tiered re-listing (S1), no context-slot read (S2),
 * paced background requests (S3) and back-off instead of fail-over on a rate limit (S4).
 *
 * State is in memory: after a restart every request in the window is due again and is listed within a few passes (OPEN
 * first, then the closed requests most overdue), so a transfer that arrived while the process was down is still found.
 * A request is marked listed only after its pass succeeded; a failed or throttled request stays due and is retried.
 * Passes never overlap. Classification and recording are scanRequest's, unchanged.
 *
 * Inputs:
 *   ctx - Service context.
 *   options - Pacing and budget (defaults for the hosted service).
 *
 * Returns:
 *   pass() - One pass: the transfers recorded, or null when a previous pass is still running. lastListed - read-only view
 *   for tests.
 *
 * Errors: None from pass(): failures are retried next pass.
 */
export function createObservedScanner(ctx: V2Context, options: ObservedScannerOptions = {}) {
  const spacing = options.minRequestSpacingMs ?? 250;
  const backoffMs = options.rateLimitBackoffMs ?? 10_000;
  const budget = options.maxRequestsPerPass ?? 100;
  const monotonic = options.monotonicMs ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lastListed = new Map<string, number>();
  let running = false;
  let pausedUntil = -Infinity;
  let nextRequestAt = -Infinity;

  /** Waits for this scanner's next request slot (S3). */
  const pace = async () => {
    const now = monotonic();
    const at = Math.max(now, nextRequestAt);
    nextRequestAt = at + spacing;
    if (at > now) await sleep(at - now);
  };

  async function pass(): Promise<ObservedRecord[] | null> {
    if (running) return null;
    running = true;
    try {
      const nowMs = ctx.now().getTime();
      if (nowMs < pausedUntil) return [];
      const candidates = (await ctx.pool.query<RequestRow>(
        `SELECT * FROM v2_payment_requests
          WHERE cluster = $1 AND (state = 'OPEN' OR updated_at > $2)
          ORDER BY (state = 'OPEN') DESC, updated_at DESC LIMIT 2000`,
        [ctx.cluster, new Date(nowMs - LATE_SCAN_WINDOW_MS)])).rows;
      const present = new Set(candidates.map((row) => row.request_id));
      for (const id of lastListed.keys()) if (!present.has(id)) lastListed.delete(id);
      const open = candidates.filter((row) => row.state === "OPEN");
      const overdue = (row: RequestRow) => {
        const last = lastListed.get(row.request_id);
        return last === undefined ? Infinity : nowMs - last - scanIntervalMs(row, nowMs);
      };
      const closed = candidates.filter((row) => row.state !== "OPEN" && overdue(row) >= -SCAN_PASS_MS / 2)
        .sort((a, b) => overdue(b) - overdue(a)).slice(0, Math.max(0, budget - open.length));
      const rpc = ctx.rpc.background ?? ctx.rpc;
      const recorded: ObservedRecord[] = [];
      for (const request of [...open, ...closed]) {
        try {
          recorded.push(...await scanRequest(ctx, request, rpc, pace));
          lastListed.set(request.request_id, nowMs);
        } catch (error) {
          // A rate limit ends the pass and pauses the scanner (S4); anything else is retried next pass. Nothing is concluded.
          if (error instanceof RpcUnavailableError && error.category === "RATE_LIMITED") {
            pausedUntil = ctx.now().getTime() + backoffMs;
            break;
          }
        }
      }
      return recorded;
    } finally {
      running = false;
    }
  }

  return { pass, lastListed: lastListed as ReadonlyMap<string, number> };
}

export type ObservedRecord = {
  signature: string;
  classification: ObservedTransferClassification;
  amountAtomic: bigint;
};

/**
 * Classifies one finalized transfer against its request.
 *
 * Inputs:
 *   request - The request, as stored now.
 *   credit - Amount credited to the merchant's settlement account, or 0n.
 *   blockTimeMs - Block time of the transfer, or null.
 *   alreadyMatched - Whether the request was already paid, settled, or matched by an earlier observed transfer.
 *
 * Returns:
 *   The classification.
 *
 * Errors: None.
 */
export function classifyObservedTransfer(
  request: Pick<RequestRow, "usage" | "amount_atomic" | "state" | "expires_at" | "updated_at">,
  credit: bigint,
  blockTimeMs: number | null,
  alreadyMatched: boolean,
): ObservedTransferClassification {
  if (credit <= 0n) return "NEEDS_REVIEW";
  if (request.usage === "SINGLE_USE" && alreadyMatched) return "DUPLICATE";
  if (request.state === "EXPIRED" || request.state === "CANCELLED") {
    const closedAt = request.state === "EXPIRED" && request.expires_at !== null ? request.expires_at.getTime() : request.updated_at.getTime();
    if (blockTimeMs === null || blockTimeMs >= closedAt) return "LATE";
  }
  if (request.amount_atomic !== null && credit !== BigInt(request.amount_atomic)) return "AMOUNT_MISMATCH";
  return "EXTERNAL_MATCH";
}

/**
 * Scans requests for finalized transfers with their reference that Payblo
 * did not build, and records them. One full, unpaced pass over every request
 * in the window (the pre-M6.7-C behaviour): the reference the tiered server
 * scanner (createObservedScanner) is tested against, and for operator use.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   The transfers recorded in this pass.
 *
 * Errors: None for a single request: failures are skipped and retried next pass.
 */
export async function scanObservedTransfers(ctx: V2Context): Promise<ObservedRecord[]> {
  const now = ctx.now();
  const requests = await ctx.pool.query<RequestRow>(
    `SELECT * FROM v2_payment_requests
      WHERE cluster = $1 AND (state = 'OPEN' OR updated_at > $2)
      ORDER BY updated_at DESC LIMIT 200`,
    [ctx.cluster, new Date(now.getTime() - LATE_SCAN_WINDOW_MS)]);
  const recorded: ObservedRecord[] = [];
  for (const request of requests.rows) {
    try {
      recorded.push(...await scanRequest(ctx, request, ctx.rpc, async () => undefined));
    } catch {
      // RPC or database failure: retried on the next pass. Nothing is concluded from it.
    }
  }
  return recorded;
}

/**
 * Scans one request.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Request row.
 *   rpc - Port for this scan's reads (the background view for the periodic scanner).
 *   pace - Awaited before each RPC request.
 *
 * Returns:
 *   Newly recorded transfers.
 *
 * Errors: RpcUnavailableError, DatabaseError.
 */
async function scanRequest(ctx: V2Context, request: RequestRow, rpc: SolanaRpcPort, pace: () => Promise<void>): Promise<ObservedRecord[]> {
  await pace();
  // S2: the list's context slot is not used here, so it is not read (it was a second request per list).
  const found = await rpc.getSignaturesForAddress(request.reference, "finalized", { withContextSlot: false });
  if (found.signatures.length === 0) return [];
  const known = await ctx.pool.query<{ signature: string | null; message_sha256: Buffer }>(
    `SELECT t.signature, t.message_sha256 FROM v2_transactions t JOIN v2_payment_intents i ON i.intent_id = t.intent_id
      WHERE i.payment_request_id = $1`, [request.request_id]);
  const ownSignatures = new Set(known.rows.map((row) => row.signature).filter((s): s is string => s !== null));
  const ownMessages = known.rows.map((row) => row.message_sha256);
  const seen = new Set((await ctx.pool.query<{ signature: string }>(
    `SELECT signature FROM v2_observed_transfers WHERE request_id = $1`, [request.request_id])).rows.map((row) => row.signature));
  const merchantAccount = await associatedTokenAccount(request.recipient_wallet, request.mint);
  const recorded: ObservedRecord[] = [];

  for (const signature of [...found.signatures].reverse()) {
    if (ownSignatures.has(signature) || seen.has(signature)) continue;
    await pace();
    const landed = await rpc.getTransaction(signature, "finalized");
    if (landed === null || landed.err !== null) continue;
    const messageHash = sha256(decodeWireTransaction(landed.wireBytes).messageBytes);
    if (ownMessages.some((hash) => hash.equals(messageHash)) || transactionSignatureOf(landed.wireBytes) !== signature) continue;
    const credited = landed.tokenBalances.find((b) => b.account === merchantAccount && b.mint === request.mint);
    const credit = credited === undefined ? 0n : credited.post - credited.pre;
    const sender = landed.tokenBalances.find((b) => b.mint === request.mint && b.post < b.pre && b.owner !== request.recipient_wallet);
    const record = await withTransaction(ctx.pool, async (client) => {
      const locked = (await lockRequest(client, request.request_id))!;
      const matched = await client.query(
        `SELECT 1 FROM v2_request_reservations WHERE request_id = $1 AND state = 'SETTLED'
          UNION ALL SELECT 1 FROM v2_observed_transfers WHERE request_id = $1 AND classification = 'EXTERNAL_MATCH' LIMIT 1`,
        [request.request_id]);
      const classification = classifyObservedTransfer(locked, credit > 0n ? credit : 0n,
        landed.blockTime === null ? null : landed.blockTime * 1000, locked.state === "PAID" || (matched.rowCount ?? 0) > 0);
      const inserted = await client.query(
        `INSERT INTO v2_observed_transfers (signature, request_id, cluster, classification, mint, amount_atomic, sender_wallet,
           block_time, commitment, slot, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'finalized', $9, $10) ON CONFLICT DO NOTHING`,
        [signature, request.request_id, request.cluster, classification, request.mint, (credit > 0n ? credit : 0n).toString(),
          sender?.owner ?? null, landed.blockTime === null ? null : new Date(landed.blockTime * 1000), landed.slot.toString(), ctx.now()]);
      if ((inserted.rowCount ?? 0) === 0) return null;
      await bumpRequest(client, request.request_id, ctx.now());
      return { signature, classification, amountAtomic: credit > 0n ? credit : 0n };
    });
    if (record !== null) recorded.push(record);
  }
  return recorded;
}

/**
 * Marks an observed transfer handled by the merchant (refunded or accepted
 * off-platform). This never marks the request paid.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Request owner.
 *   requestId - Request id.
 *   signature - Transfer signature.
 *
 * Returns:
 *   The resolution time.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown request or transfer, or not the caller's.
 */
export async function resolveObservedTransfer(ctx: V2Context, principal: SessionPrincipal, requestId: string, signature: string): Promise<{ resolvedAt: string }> {
  return withTransaction(ctx.pool, async (client) => {
    const request = await lockRequest(client, requestId);
    if (request === null || request.recipient_wallet !== principal.walletAddress || request.cluster !== principal.cluster) {
      throw new V2Error("NOT_FOUND", "Payment request not found.");
    }
    // A USD bank invoice is resolved by its merchant, never by the settlement collection wallet.
    if (((await client.query(`SELECT 1 FROM v2_settlement_obligations WHERE request_id = $1`, [requestId])).rowCount ?? 0) > 0) {
      throw new V2Error("NOT_FOUND", "Payment request not found.");
    }
    return resolveLockedTransfer(ctx, client, requestId, signature);
  });
}

/**
 * Marks an observed transfer resolved on a request the caller is authorised for and has locked.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Transaction holding the request lock.
 *   requestId - Request id.
 *   signature - Transfer signature.
 *
 * Returns:
 *   The resolution time.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown transfer for this request.
 */
export async function resolveLockedTransfer(ctx: V2Context, client: PoolClient, requestId: string, signature: string): Promise<{ resolvedAt: string }> {
  {
    const now = ctx.now();
    const updated = await client.query<{ resolved_at: Date }>(
      `UPDATE v2_observed_transfers SET resolved_at = COALESCE(resolved_at, $3) WHERE request_id = $1 AND signature = $2 RETURNING resolved_at`,
      [requestId, signature, now]);
    if (updated.rows[0] === undefined) throw new V2Error("NOT_FOUND", "Transfer not found for this request.");
    await bumpRequest(client, requestId, now);
    return { resolvedAt: updated.rows[0].resolved_at.toISOString() };
  }
}
