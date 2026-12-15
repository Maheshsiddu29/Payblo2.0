import type { V2Context } from "../context.ts";
import { type PayoutOutcome, advancePayout, recordPayoutForRequest } from "./payouts.ts";

/**
 * Event-driven payout dispatch (P0-3).
 *
 * The finalized collection commits the ACTIVE finalized receipt and the request's PAID state in one transaction, and
 * that transaction's status event carries `pg_notify('v2_status', 'request:<id>')` in the same statement
 * (context.ts appendStatusEvent): the notification exists only if the commit happened. Every instance LISTENs
 * (long-poll.ts) and hands each `request:` key to `wake`, which at once:
 *
 *   1. records the payout for that request's obligation (the same transaction as the periodic path: request lock,
 *      finalized receipt, active USD reservation, exact-collection checks, unique per obligation);
 *   2. advances it once if it is PAYOUT_PENDING: the execution switch, a reference lookup, fresh liquidity and payee
 *      checks, the provider request budget, the single-send fence, then the one create call;
 *   3. once more if the provider accepted it and sandbox completion is enabled (still one completion call ever).
 *
 * The notification is only a wake-up. The durable record of outstanding work is the PAID request plus its obligation
 * without a payout, and every unresolved payout row; the periodic worker (settleOnce) still finds both, so a lost
 * notification, a crash or a refused budget costs latency, never a payout. Duplicate wake-ups are absorbed: one run
 * per request at a time in this process, and across processes the payout's unique constraint and the send fence.
 * Later provider states come from webhooks (authoritative reads) and the recovery worker, not from here, so a burst
 * of status events never turns into provider calls.
 */

export type DispatchTiming = {
  requestId: string;
  payoutId: string | null;
  /** performance.now() when the wake-up reached the dispatcher. */
  wokenAtMs: number;
  /** Milliseconds from the wake-up to the payout row being present. */
  recordedAfterMs: number | null;
  /** Milliseconds from the wake-up to the end of the first advance. */
  advancedAfterMs: number | null;
  outcome: PayoutOutcome | "NOT_DUE" | "ERROR" | "NOT_PENDING";
  recordedNow: boolean;
};

export type PayoutDispatcher = {
  /** Wakes dispatch for one request (idempotent). Resolves when this wake-up's run ends. */
  wake(requestId: string): Promise<void>;
  /** Status-notifier listener: passes `request:<id>` keys to wake. */
  onStatusKey(key: string): void;
  /** Recent dispatch timings, newest last (bounded). */
  timings(): readonly DispatchTiming[];
  /** Runs still in progress (tests and shutdown). */
  idle(): Promise<void>;
};

const REQUEST_KEY = /^request:([0-9a-f-]{36})$/;

/**
 * Creates the dispatcher.
 *
 * Inputs:
 *   ctx - Service context with settlement.
 *   options - keep: timings kept (default 200); nowMs: clock for timings.
 *
 * Returns:
 *   The dispatcher.
 *
 * Errors: None (each run catches its own failure; the recovery worker retries).
 */
export function createPayoutDispatcher(ctx: V2Context, options: { keep?: number; nowMs?: () => number } = {}): PayoutDispatcher {
  const keep = options.keep ?? 200;
  const nowMs = options.nowMs ?? (() => performance.now());
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const recent: DispatchTiming[] = [];

  const record = (timing: DispatchTiming) => {
    recent.push(timing);
    if (recent.length > keep) recent.shift();
  };

  async function runOnce(requestId: string): Promise<void> {
    const wokenAtMs = nowMs();
    const timing: DispatchTiming = { requestId, payoutId: null, wokenAtMs, recordedAfterMs: null, advancedAfterMs: null, outcome: "NOT_DUE", recordedNow: false };
    try {
      if (ctx.settlement == null) return;
      const payout = await recordPayoutForRequest(ctx, requestId);
      if (payout === null) return;
      timing.payoutId = payout.payoutId;
      timing.recordedNow = payout.recordedNow;
      timing.recordedAfterMs = nowMs() - wokenAtMs;
      if (payout.state !== "PAYOUT_PENDING") {
        timing.outcome = "NOT_PENDING";
        return;
      }
      const limiter = ctx.settlement.limiter;
      const advance = () => advancePayout(ctx, payout.payoutId);
      let outcome = limiter === undefined ? await advance() : await limiter.withPriority("payout", advance);
      timing.advancedAfterMs = nowMs() - wokenAtMs;
      if (outcome === "ACCEPTED" && ctx.settlement.config.sandboxCompletion) {
        outcome = limiter === undefined ? await advance() : await limiter.withPriority("payout", advance);
      }
      timing.outcome = outcome;
    } catch {
      timing.outcome = "ERROR";
    } finally {
      if (timing.outcome !== "NOT_DUE") record(timing);
    }
  }

  function wake(requestId: string): Promise<void> {
    const current = running.get(requestId);
    if (current !== undefined) {
      // A wake-up during a run is answered by one more run afterwards, never by a parallel one.
      again.add(requestId);
      return current;
    }
    const run = (async () => {
      do {
        again.delete(requestId);
        await runOnce(requestId);
      } while (again.has(requestId));
    })().finally(() => running.delete(requestId));
    running.set(requestId, run);
    return run;
  }

  return {
    wake,
    onStatusKey(key) {
      const match = REQUEST_KEY.exec(key);
      if (match !== null && ctx.settlement != null) void wake(match[1]!);
    },
    timings: () => recent,
    async idle() {
      while (running.size > 0) await Promise.all([...running.values()]);
    },
  };
}
