import type { Pool, PoolClient } from "pg";
import type { V2Context } from "./context.ts";
import { staticKeysOf } from "./solana/rpc.ts";
import { countTrace, span } from "./trace.ts";

/**
 * Safety for one fee-payer key across deployments, in three layers.
 *
 * 1. Designation (fee-payer-key.ts): the key's binding names the one kind of
 *    runtime, local or hosted, that may sign with it; any other runtime
 *    refuses to start with the key. Moving signing is an operator step:
 *    stop the runtime that signed, then designate the other.
 *
 * 2. Breaker (here): a sponsor-paid transaction on chain, after the
 *    designation time, that this deployment did not record means something
 *    else is signing with the key. Sponsorship stops until an operator
 *    investigates and designates again. This catches a second signer within
 *    about a second of its first confirmed transaction.
 *
 * 3. Budget (here): the key's fees paid on chain in the UTC day count
 *    against the daily budget when larger than this deployment's own record,
 *    so even fees from before the designation are not spent twice.
 *
 * A chain read that fails is treated as "cannot sponsor now"; the approved
 * terms are never switched to customer-paid.
 */

type FeeEntry = { blockTime: number | null; fee: bigint };
type FeeRecord = { signature: string; blockTime: number | null; fee: bigint };

/** Something other than this deployment signed with the fee-payer key. */
export class SponsorConflictError extends Error {
  readonly signatures: string[];

  constructor(signatures: string[]) {
    super(`fee-payer key paid for ${signatures.length} transaction(s) this deployment did not sign`);
    this.name = "SponsorConflictError";
    this.signatures = signatures;
  }
}

const PAGE = 1000;
const MAX_PAGES = 5;
/** Uncached transactions fetched at once. */
const FETCH_CONCURRENCY = 4;
/** A checkpoint older than this is rebuilt by a full scan (bounds the life of anything a fork could have dropped). */
export const FULL_RESCAN_MS = 10 * 60_000;

/**
 * Per-process sponsor history (PERF-01 Step 1, B2). In memory only: a restart starts with a full scan, as before.
 *
 * Invariant: `order` lists, newest first, every signature the key's address history held newer than `horizonSec` at
 * the last refresh, and every one of them is classified (fee payer and fee) in `entries`, except those in
 * `pending` (read, but without a block time yet), which are classified again on every refresh. The newest
 * signature is the checkpoint: a refresh lists only what is newer (`until`), so it classifies exactly the set a full
 * scan would.
 */
type History = {
  order: string[];
  entries: Map<string, FeeEntry>;
  /** Listed and read, but without a block time yet: classified again on every refresh. */
  pending: Map<string, FeeEntry>;
  horizonSec: number;
  /** When the last full scan finished, and when the last refresh finished (ms, ctx clock). */
  fullScanAtMs: number;
  refreshedAtMs: number;
};

const histories = new WeakMap<V2Context, History>();
const inflight = new WeakMap<V2Context, { horizonSec: number; promise: Promise<History> }>();
const reported = new WeakMap<V2Context, Set<string>>();

/**
 * Fees the fee-payer key paid on chain since a time.
 *
 * Inputs:
 *   ctx - Service context with a fee payer.
 *   since - Earliest block time to include.
 *   options - `maxAgeMs`: accept history refreshed at most this long ago without reading the chain. Only for
 *     indicative answers (quote availability); authorization (prepare, submit) always refreshes.
 *
 * Returns:
 *   Signature and fee of each sponsor-paid transaction (fee above zero) at or after `since`, or with no block time yet.
 *
 * Errors:
 *   RpcUnavailableError - If the chain cannot be read.
 *   Error - If a listed transaction is not readable yet, or the history is longer than the scan limit
 *     (the caller treats either as unavailable; nothing is advanced).
 */
export async function sponsorFeesOnChain(ctx: V2Context, since: Date, options: { maxAgeMs?: number } = {}): Promise<FeeRecord[]> {
  return span("sponsor.history", async () => {
    const sinceSec = Math.floor(since.getTime() / 1000);
    const nowMs = ctx.now().getTime();
    const cached = histories.get(ctx);
    if (options.maxAgeMs !== undefined && cached !== undefined && cached.horizonSec <= sinceSec && cached.pending.size === 0 &&
        nowMs - cached.refreshedAtMs <= options.maxAgeMs && nowMs >= cached.refreshedAtMs) {
      countTrace("sponsor.snapshotHits");
      return feesSince(cached, sinceSec);
    }
    return feesSince(await refreshHistory(ctx, sinceSec), sinceSec);
  });
}

/**
 * Reads the history once at startup so the first payment does not pay the full scan. Failures are ignored: the
 * first request then scans, as before.
 *
 * Inputs:
 *   ctx - Service context.
 *   since - Earliest block time to include.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
export async function warmSponsorHistory(ctx: V2Context, since: Date): Promise<void> {
  if (ctx.feePayer === null) return;
  try {
    await refreshHistory(ctx, Math.floor(since.getTime() / 1000));
  } catch {
    // The next request scans.
  }
}

/** Test hook: forgets this process's history, as a restart does. */
export function forgetSponsorHistory(ctx: V2Context): void {
  histories.delete(ctx);
  inflight.delete(ctx);
}

/**
 * Brings the history up to date, sharing one in-flight refresh between concurrent callers.
 *
 * Inputs:
 *   ctx - Service context.
 *   sinceSec - Earliest block time the caller needs.
 *
 * Returns:
 *   The refreshed history, covering at least `sinceSec`.
 *
 * Errors: As sponsorFeesOnChain.
 */
async function refreshHistory(ctx: V2Context, sinceSec: number): Promise<History> {
  for (;;) {
    const running = inflight.get(ctx);
    if (running === undefined) break;
    countTrace("sponsor.joinedRefreshes");
    const history = await running.promise.catch(() => null);
    // A refresh that started before this call is as fresh as a scan issued a moment earlier; it is accepted when it
    // covers the caller's period. Otherwise (or after a failure) the caller refreshes itself.
    if (history !== null && running.horizonSec <= sinceSec) return history;
  }
  const promise = refreshUnshared(ctx, sinceSec);
  const entry = { horizonSec: sinceSec, promise };
  inflight.set(ctx, entry);
  try {
    return await promise;
  } finally {
    if (inflight.get(ctx) === entry) inflight.delete(ctx);
  }
}

/** refreshHistory without sharing. */
async function refreshUnshared(ctx: V2Context, sinceSec: number): Promise<History> {
  const sponsor = ctx.feePayer!.address;
  const nowMs = ctx.now().getTime();
  const current = histories.get(ctx);
  const incremental = current !== undefined && current.order.length > 0 && current.horizonSec <= sinceSec &&
    nowMs - current.fullScanAtMs < FULL_RESCAN_MS && nowMs >= current.fullScanAtMs;
  if (incremental) {
    const listed = await listSignatures(ctx, sponsor, null, current.order[0]!);
    // A checkpoint that the node no longer lists (dropped by a fork, or a node behind it) makes the node list older
    // signatures already known here. The checkpoint is then not trusted: full scan.
    if (listed.every((item) => !current.entries.has(item.signature) && !current.pending.has(item.signature))) {
      const next: History = { ...current, entries: new Map(current.entries), pending: new Map(current.pending) };
      await classify(ctx, next, [...listed.map((item) => item.signature), ...current.pending.keys()]);
      next.order = [...listed.map((item) => item.signature), ...current.order];
      prune(next, sinceSec);
      next.refreshedAtMs = nowMs;
      histories.set(ctx, next);
      return next;
    }
    countTrace("sponsor.checkpointResets");
  }
  countTrace("sponsor.fullScans");
  const listed = await listSignatures(ctx, sponsor, sinceSec, null);
  const next: History = {
    order: listed.map((item) => item.signature),
    // Classifications of known signatures never change (fee payer and fee are fixed once landed), so they are reused.
    entries: new Map(current?.entries ?? []), pending: new Map(),
    horizonSec: sinceSec, fullScanAtMs: nowMs, refreshedAtMs: nowMs,
  };
  // Signatures the list already dates before the horizon are not needed, so they are not fetched.
  next.order = listed.filter((item) => item.blockTime === null || item.blockTime >= sinceSec).map((item) => item.signature);
  await classify(ctx, next, next.order);
  histories.set(ctx, next);
  return next;
}

/**
 * Lists the sponsor's signatures, newest first, paging with `before`.
 *
 * Inputs:
 *   ctx - Service context.
 *   sponsor - Fee-payer address.
 *   sinceSec - Full scan: stop after a page reaching a signature older than this (by the list's block time). Null with `until`.
 *   until - Incremental: list only signatures newer than this one.
 *
 * Returns:
 *   Signatures with the list's block time.
 *
 * Errors:
 *   RpcUnavailableError; Error when more than MAX_PAGES pages would be needed.
 */
async function listSignatures(ctx: V2Context, sponsor: string, sinceSec: number | null, until: string | null) {
  const listed: { signature: string; blockTime: number | null }[] = [];
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { signatures, blockTimes } = await span("sponsor.historyList", () => ctx.rpc.getSignaturesForAddress(sponsor, "confirmed", {
      limit: PAGE, withContextSlot: false, ...(before === undefined ? {} : { before }), ...(until === null ? {} : { until }),
    }));
    countTrace("sponsor.signatures", signatures.length);
    signatures.forEach((signature, index) => listed.push({ signature, blockTime: blockTimes[index] ?? null }));
    const reachedSince = sinceSec !== null && blockTimes.some((time) => time !== null && time < sinceSec);
    if (signatures.length < PAGE || reachedSince) return listed;
    before = signatures.at(-1);
  }
  throw new Error("fee-payer history is longer than the scan limit");
}

/**
 * Classifies signatures not yet known: reads each transaction (a few at a time) and records its fee when the key paid it.
 *
 * Inputs:
 *   ctx - Service context.
 *   history - History being built (mutated).
 *   signatures - Signatures to classify; known ones are skipped.
 *
 * Returns: Nothing.
 *
 * Errors:
 *   RpcUnavailableError; Error if a listed transaction is not readable yet (nothing is recorded as known).
 */
async function classify(ctx: V2Context, history: History, signatures: string[]): Promise<void> {
  const sponsor = ctx.feePayer!.address;
  const todo = [...new Set(signatures)].filter((signature) => !history.entries.has(signature));
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const signature = todo[next++]!;
      countTrace("sponsor.uncachedFetches");
      const tx = await span("sponsor.historyFetch", () => ctx.rpc.getTransaction(signature, "confirmed"));
      // Listed but not yet readable (a moment after confirmation): its fee payer is unknown, so no decision is made
      // now. The caller treats this as "cannot sponsor now" and the next read retries.
      if (tx === null) throw new Error("a fee-payer transaction is not readable yet");
      const payer = staticKeysOf(tx.wireBytes)[0];
      const entry = { blockTime: tx.blockTime, fee: payer === sponsor ? tx.fee : 0n };
      if (tx.blockTime === null) {
        history.pending.set(signature, entry);
      } else {
        history.pending.delete(signature);
        history.entries.set(signature, entry);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, todo.length) }, worker));
}

/**
 * Drops classified signatures older than the horizon once the caller's period has moved past them.
 *
 * Inputs:
 *   history - History (mutated).
 *   sinceSec - The caller's earliest block time.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
function prune(history: History, sinceSec: number): void {
  if (sinceSec <= history.horizonSec) return;
  history.horizonSec = sinceSec;
  history.order = history.order.filter((signature) => {
    const entry = history.entries.get(signature);
    return entry === undefined || entry.blockTime === null || entry.blockTime >= sinceSec;
  });
}

/**
 * The fee-paying records at or after `sinceSec` (or without a block time), newest first.
 *
 * Inputs:
 *   history - History.
 *   sinceSec - Earliest block time.
 *
 * Returns:
 *   Records with a fee above zero.
 *
 * Errors: None.
 */
function feesSince(history: History, sinceSec: number): FeeRecord[] {
  const found: FeeRecord[] = [];
  for (const signature of history.order) {
    const entry = history.entries.get(signature) ?? history.pending.get(signature);
    if (entry === undefined) continue;
    if (entry.blockTime !== null && entry.blockTime < sinceSec) continue;
    if (entry.fee > 0n) found.push({ signature, blockTime: entry.blockTime, fee: entry.fee });
  }
  return found;
}

/**
 * Where the sponsor scan must reach back to for a budget period: the period start, or the designation time if earlier.
 *
 * Inputs:
 *   ctx - Service context with a fee payer.
 *   period - Budget period (`YYYY-MM-DD`, UTC).
 *
 * Returns:
 *   The earliest block time the scan must cover.
 *
 * Errors: None.
 */
export function sponsorScanSince(ctx: V2Context, period: string): Date {
  const periodStart = new Date(`${period}T00:00:00.000Z`);
  const signingSince = ctx.feePayer!.signingSince ?? null;
  return signingSince !== null && signingSince < periodStart ? signingSince : periodStart;
}

/**
 * The period's spending as every deployment sees it, after checking that no
 * other runtime is signing with the key.
 *
 * Inputs:
 *   ctx - Service context with a fee payer.
 *   db - Pool or transaction client.
 *   period - Budget period (`YYYY-MM-DD`, UTC).
 *   localSpent - This deployment's settled spending in the period.
 *   options - `maxAgeMs` for an indicative answer only (see sponsorFeesOnChain).
 *
 * Returns:
 *   Lamports to treat as spent: the larger of `localSpent` and the chain's
 *   record of the key's fees not reserved here.
 *
 * Errors:
 *   SponsorConflictError - If a sponsor-paid transaction after the designation time is unknown here.
 *   RpcUnavailableError or Error - If the chain cannot be read.
 */
export async function sharedSpent(
  ctx: V2Context, db: Pool | PoolClient, period: string, localSpent: bigint, options: { maxAgeMs?: number } = {},
): Promise<bigint> {
  const periodStart = new Date(`${period}T00:00:00.000Z`);
  const signingSince = ctx.feePayer!.signingSince ?? null;
  const entries = await sponsorFeesOnChain(ctx, sponsorScanSince(ctx, period), options);
  const known = entries.length === 0 ? new Map<string, string>() : new Map((await span("sponsor.historyLookup", () => db.query<{ signature: string; state: string }>(
    `SELECT signature, state FROM v2_sponsor_usage WHERE cluster = $1 AND sponsor_address = $2 AND signature = ANY($3::text[])`,
    [ctx.cluster, ctx.feePayer!.address, entries.map((entry) => entry.signature)]))).rows.map((row) => [row.signature, row.state]));

  if (signingSince !== null) {
    const sinceSec = Math.floor(signingSince.getTime() / 1000);
    const foreign = entries.filter((entry) => !known.has(entry.signature) && (entry.blockTime === null || entry.blockTime >= sinceSec));
    if (foreign.length > 0) {
      const signatures = foreign.map((entry) => entry.signature);
      let seen = reported.get(ctx);
      if (seen === undefined) {
        seen = new Set();
        reported.set(ctx, seen);
      }
      const fresh = signatures.filter((signature) => !seen.has(signature));
      if (fresh.length > 0) {
        for (const signature of fresh) seen.add(signature);
        // Operator alert: public signatures only. Sponsorship stays off until the key is designated again.
        process.stdout.write(`${JSON.stringify({ level: 50, service: "v2-sponsor", event: "SPONSOR_KEY_CONFLICT", sponsor: ctx.feePayer!.address, signatures: fresh })}\n`);
      }
      throw new SponsorConflictError(signatures);
    }
  }

  const periodSec = Math.floor(periodStart.getTime() / 1000);
  let onChain = 0n;
  for (const entry of entries) {
    if (entry.blockTime !== null && entry.blockTime < periodSec) continue;
    if (known.get(entry.signature) === "RESERVED") continue;
    onChain += entry.fee;
  }
  return onChain > localSpent ? onChain : localSpent;
}
