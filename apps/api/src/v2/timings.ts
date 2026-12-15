import { randomUUID } from "node:crypto";
import { redactSecrets } from "./redact.ts";
import type { Pool } from "pg";
import type { ClientTimings, ServerStage, TimingQuality } from "@payblo/shared/v2";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error } from "./context.ts";
import { type SpanSummary, validateTraceDetail } from "./trace.ts";

/**
 * Latency marks for payment stages (docs/v2/PERFORMANCE.md).
 *
 * Every server mark carries the wall-clock time and a monotonic reading from
 * this process. A duration between two marks of the same process is computed
 * from the monotonic readings, so clock adjustments cannot distort it; marks
 * from different processes (for example, across a restart) can only be
 * compared by wall clock, and reports say so.
 *
 * Telemetry never affects a payment:
 *   - marks are written with the pool, after the payment's transaction commits,
 *     never inside it (a failed insert would abort the transaction);
 *   - every write error is swallowed after a log line without payment data;
 *   - the first mark per (intent, stage) wins and marks are append-only.
 *
 * `detail` may hold only the keys in DETAIL_KEYS: no wallet addresses,
 * signatures, references, tokens or keys ever enter telemetry.
 */

/** Identity of this process for monotonic comparisons. */
export const PROCESS_ID = randomUUID();

/** How often the reconciler polls (server.ts); bounds every "first observed" time. */
export const RECONCILE_POLL_MS = 2_000;

/** A reading of both clocks at one instant. */
export type ClockReading = { at: Date; monotonicNs: bigint };

/** Non-sensitive facts a mark may carry. */
export type MarkDetail = {
  /** Commitment at which the transaction was first seen ("confirmed" or "finalized"). */
  firstSeenCommitment?: "confirmed" | "finalized";
  /** RPC endpoint labels involved (labels only, never URLs). */
  endpoints?: string[];
  /** Polling interval that bounds the observation, in ms. */
  pollIntervalMs?: number;
  /** Landing slot, as a decimal string. */
  slot?: string;
  /** Resolution of a chain-sourced time, in ms. */
  resolutionMs?: number;
  /** Request status version the merchant can read. */
  statusVersion?: number;
  /** Merchant-visible payment status at notification. */
  payment?: "CONFIRMED" | "FINALIZED";
  /** Receipt commitment at verification. */
  commitment?: "confirmed" | "finalized";
  /** Critical-path step timings (trace.ts): fixed step names → [total ms, count, max ms]. */
  spans?: Record<string, SpanSummary>;
  /** Critical-path counters (trace.ts): fixed names → counts. */
  counts?: Record<string, number>;
  /** Per-endpoint first finalized observation (settlement observer): endpoint label, path, ms after RPC acceptance. */
  endpointObservations?: { endpoint: string; via: "ws" | "poll" | "read"; msAfterBroadcast: number }[];
};

const DETAIL_KEYS: ReadonlySet<string> = new Set(["firstSeenCommitment", "endpoints", "pollIntervalMs", "slot", "resolutionMs", "statusVersion", "payment", "commitment",
  "spans", "counts", "endpointObservations"]);

/**
 * Reads the wall clock and the monotonic clock together.
 *
 * Inputs:
 *   ctx - Service context (its clocks can be replaced in tests).
 *
 * Returns:
 *   The reading.
 *
 * Errors: None.
 */
export function readClocks(ctx: Pick<V2Context, "now" | "monotonicNs">): ClockReading {
  return { at: ctx.now(), monotonicNs: (ctx.monotonicNs ?? process.hrtime.bigint)() };
}

/** One mark to record. */
export type Mark = {
  intentId: string;
  cluster: string;
  stage: ServerStage;
  /** Server marks: the reading. Chain marks: null, with `at` from the chain. */
  reading: ClockReading | null;
  at?: Date;
  quality: TimingQuality;
  attemptId?: string | null;
  rpcLabel?: string | null;
  detail?: MarkDetail;
};

/**
 * Records marks, first per stage wins. Never throws.
 *
 * Inputs:
 *   pool - Connection pool (never a transaction client).
 *   marks - Marks to record.
 *
 * Returns: Nothing.
 *
 * Errors: None (failures are logged without payment data and dropped).
 */
export async function recordMarks(pool: Pool, marks: Mark[]): Promise<void> {
  for (const mark of marks) {
    try {
      const detail = mark.detail ?? {};
      for (const key of Object.keys(detail)) {
        if (!DETAIL_KEYS.has(key)) throw new Error(`latency detail key ${key} is not allowed`);
      }
      validateTraceDetail(detail.spans, detail.counts);
      for (const o of detail.endpointObservations ?? []) {
        // Labels, path and a duration only: never a URL or any payment data.
        if (!/^[a-z0-9-]{1,16}$/u.test(o.endpoint) || !["ws", "poll", "read"].includes(o.via) || !Number.isFinite(o.msAfterBroadcast) || o.msAfterBroadcast < 0) {
          throw new Error("endpoint observation is malformed");
        }
      }
      const server = mark.reading !== null;
      if (server && mark.quality === "ESTIMATED") throw new Error("a server mark cannot be ESTIMATED");
      if (!server && (mark.quality !== "ESTIMATED" || mark.at === undefined)) throw new Error("a chain mark must be ESTIMATED with a time");
      await pool.query(
        `INSERT INTO v2_latency_marks (intent_id, cluster, stage, at, rpc_label, quality, source, process_id, monotonic_ns, prepared_transaction_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (intent_id, stage) DO NOTHING`,
        [mark.intentId, mark.cluster, mark.stage, server ? mark.reading!.at : mark.at, mark.rpcLabel ?? null, mark.quality,
          server ? "SERVER" : "CHAIN", server ? PROCESS_ID : null, server ? mark.reading!.monotonicNs.toString() : null,
          mark.attemptId ?? null, JSON.stringify(detail)]);
    } catch (error) {
      // Stage and error class only: no intent data, addresses or signatures.
      console.warn(`latency mark ${mark.stage} not recorded: ${redactSecrets((error as Error).message).slice(0, 120)}`);
    }
  }
}

const pending = new Set<Promise<void>>();

/**
 * Records marks in the background, so a customer-facing response never waits
 * for telemetry. The readings were taken before this call, so the delay does
 * not affect the measurement.
 *
 * Inputs:
 *   pool - Connection pool.
 *   marks - Marks to record.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
export function recordMarksLater(pool: Pool, marks: Mark[]): void {
  const write = recordMarks(pool, marks).finally(() => pending.delete(write));
  pending.add(write);
}

/**
 * Waits for background mark writes (tests and shutdown).
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
export async function flushMarks(): Promise<void> {
  await Promise.all([...pending]);
}

/** A stored mark, as reports and outcomes read it. */
export type StoredMark = {
  stage: ServerStage;
  at: Date;
  quality: TimingQuality;
  source: "SERVER" | "CHAIN";
  process_id: string | null;
  monotonic_ns: string | null;
  detail: MarkDetail;
};

/** Basis of a computed duration. */
export type DurationBasis = "MONOTONIC" | "WALL_CLOCK" | "UPPER_BOUND" | "ESTIMATED";

/**
 * Duration from one mark to another, with the basis that makes it honest.
 *   - Both server marks, same process: MONOTONIC (or UPPER_BOUND if either is an upper bound).
 *   - Server marks of different processes: WALL_CLOCK (or UPPER_BOUND).
 *   - Either mark chain-sourced: ESTIMATED.
 * Missing marks give null: never zero.
 *
 * Inputs:
 *   from, to - Marks, or undefined when absent.
 *
 * Returns:
 *   Milliseconds (may be fractional) and basis, or null.
 *
 * Errors: None.
 */
export function durationBetween(from: StoredMark | undefined, to: StoredMark | undefined): { ms: number; basis: DurationBasis } | null {
  if (from === undefined || to === undefined) return null;
  const bound = from.quality === "UPPER_BOUND" || to.quality === "UPPER_BOUND";
  if (from.source === "CHAIN" || to.source === "CHAIN") return { ms: to.at.getTime() - from.at.getTime(), basis: "ESTIMATED" };
  if (from.process_id !== null && from.process_id === to.process_id && from.monotonic_ns !== null && to.monotonic_ns !== null) {
    const ms = Number(BigInt(to.monotonic_ns) - BigInt(from.monotonic_ns)) / 1e6;
    return { ms, basis: bound ? "UPPER_BOUND" : "MONOTONIC" };
  }
  return { ms: to.at.getTime() - from.at.getTime(), basis: bound ? "UPPER_BOUND" : "WALL_CLOCK" };
}

/**
 * Writes the execution outcome of a finalized payment from its marks. Each
 * duration is stored only when it is monotonic and observed; otherwise the
 * column stays NULL (never zero). Never throws.
 *
 * Inputs:
 *   pool - Connection pool.
 *   intentId - Finalized intent.
 *
 * Returns: Nothing.
 *
 * Errors: None (failures are logged and dropped).
 */
export async function recordExecutionOutcome(pool: Pool, intentId: string): Promise<void> {
  try {
    // The route is the selected quote's (direct, SOL conversion or borrow-to-spend), never assumed.
    // Unique on intent_id and receipt_id (one finalized receipt per intent): two finalizers racing must both land on
    // DO NOTHING, so the insert names no conflict target (a target arbitrates one index only; M6.2).
    const facts = (await pool.query<{ cluster: string; receipt_id: string; mint: string; quoted: string; actual: string; fee: string; route: string }>(
      `SELECT i.cluster, r.receipt_id, r.customer_debit_mint AS mint, i.customer_debit_atomic AS quoted, r.customer_debit_atomic AS actual, r.fee_lamports AS fee, q.route
         FROM v2_payment_intents i JOIN v2_receipts r ON r.intent_id = i.intent_id AND r.status = 'ACTIVE' AND r.commitment = 'finalized'
         JOIN v2_funding_quotes q ON q.quote_id = i.selected_quote_id
        WHERE i.intent_id = $1 AND i.state = 'FINALIZED'`, [intentId])).rows[0];
    if (facts === undefined) return;
    const marks = await readMarks(pool, intentId);
    const monotonic = (from: ServerStage, to: ServerStage): number | null => {
      const d = durationBetween(marks.get(from), marks.get(to));
      return d !== null && d.basis === "MONOTONIC" && d.ms >= 0 ? Math.round(d.ms) : null;
    };
    await pool.query(
      `INSERT INTO v2_execution_outcomes (intent_id, cluster, receipt_id, route, funding_mint, quoted_debit_atomic, actual_debit_atomic, fee_lamports,
         signed_to_submitted_ms, signed_to_confirmed_ms, signed_to_finalized_ms, recorded_at)
       VALUES ($1, $2, $3, $11, $4, $5, $6, $7, $8, $9, $10, now())
       ON CONFLICT DO NOTHING`,
      [intentId, facts.cluster, facts.receipt_id, facts.mint, facts.quoted, facts.actual, facts.fee,
        monotonic("SIGNED_RECORDED", "RPC_ACCEPTED"), monotonic("SIGNED_RECORDED", "CONFIRMED_OBSERVED"), monotonic("SIGNED_RECORDED", "FINALIZED_OBSERVED"),
        facts.route]);
  } catch (error) {
    console.warn(`execution outcome not recorded: ${redactSecrets((error as Error).message).slice(0, 120)}`);
  }
}

/**
 * Reads an intent's marks by stage.
 *
 * Inputs:
 *   pool - Connection pool.
 *   intentId - Intent.
 *
 * Returns:
 *   Marks keyed by stage.
 *
 * Errors: DatabaseError from pg.
 */
export async function readMarks(pool: Pool, intentId: string): Promise<Map<ServerStage, StoredMark>> {
  const rows = (await pool.query<StoredMark>(
    `SELECT stage, at, quality, source, process_id, monotonic_ns::text AS monotonic_ns, detail FROM v2_latency_marks WHERE intent_id = $1`, [intentId])).rows;
  return new Map(rows.map((row) => [row.stage, row]));
}

/** The only client metric the merchant (the intent's recipient) may report; every other one is the payer's. */
const RECIPIENT_METRIC = "MERCHANT_STATUS_RECEIVED_MS";

/**
 * Stores client-measured durations (browser monotonic clock) for an intent.
 * The payer reports customer metrics; the recipient reports only
 * MERCHANT_STATUS_RECEIVED_MS. The first report of a metric wins, so a retry
 * is harmless. Values are kept apart from server marks in every report.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Signed-in wallet.
 *   intentId - Intent.
 *   timings - Parsed durations (0..600000 ms each).
 *
 * Returns: Nothing.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown intent, another cluster, or the caller is neither payer nor recipient.
 *   V2Error FORBIDDEN - A metric the caller's role may not report.
 */
export async function recordClientTimings(ctx: V2Context, principal: SessionPrincipal, intentId: string, timings: ClientTimings): Promise<void> {
  const intent = (await ctx.pool.query<{ payer_wallet: string; recipient_wallet: string; cluster: string }>(
    `SELECT payer_wallet, recipient_wallet, cluster FROM v2_payment_intents WHERE intent_id = $1 AND cluster = $2`, [intentId, principal.cluster])).rows[0];
  const role = intent === undefined ? null : intent.payer_wallet === principal.walletAddress ? "PAYER" : intent.recipient_wallet === principal.walletAddress ? "RECIPIENT" : null;
  if (intent === undefined || role === null) throw new V2Error("NOT_FOUND", "Payment not found.");
  const metrics = Object.keys(timings.durations);
  if (metrics.some((metric) => (metric === RECIPIENT_METRIC) !== (role === "RECIPIENT"))) {
    throw new V2Error("FORBIDDEN", role === "RECIPIENT" ? "The merchant can report only when it received the payment status." : "Only the merchant can report when it received the payment status.");
  }
  const now = ctx.now();
  for (const metric of metrics) {
    await ctx.pool.query(
      `INSERT INTO v2_client_timings (intent_id, cluster, metric, duration_ms, reported_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (intent_id, metric) DO NOTHING`,
      [intentId, intent.cluster, metric, timings.durations[metric as keyof ClientTimings["durations"]], now]);
  }
}
