import type { ClientDuration, ServerStage } from "@payblo/shared/v2";
import { type DurationBasis, type StoredMark, durationBetween } from "./timings.ts";

/**
 * Latency measurements of individual payments and their summary, computed
 * from latency marks, client timings and (for payments made before the
 * instrumentation existed) the attempt's own timestamps. Pure functions: the
 * report script reads the rows and calls these.
 *
 * Rules (docs/v2/PERFORMANCE.md):
 *   - every value carries its basis; values of different bases are never pooled;
 *   - a missing measurement is null with a reason, never zero;
 *   - confirmation and finality are separate figures.
 */

/** Basis of a reported value. */
export type ReportBasis = DurationBasis | "CLIENT_MONOTONIC" | "LEGACY_WALL_CLOCK" | "LEGACY_UPPER_BOUND";

/** One measurement of one payment. */
export type Measurement =
  | { ms: number; basis: ReportBasis; definition: string; resolutionMs?: number }
  | { ms: null; missing: string; definition: string };

/** The measurements this report produces, in order. */
export const METRICS = {
  WALLET_APPROVAL: "Wallet approval: client WALLET_SIGNING_MS; without it, PREPARE_RETURNED to SUBMIT_RECEIVED as an upper bound (includes review and network)",
  SUBMIT_RECEIVED_TO_RPC_ACCEPTED: "Signed request received to submission: SUBMIT_RECEIVED to RPC_ACCEPTED",
  SIGNED_RECORDED_TO_RPC_ACCEPTED: "Signed bytes committed to RPC acceptance: SIGNED_RECORDED to RPC_ACCEPTED",
  RPC_BROADCAST: "RPC broadcast: BROADCAST_STARTED to RPC_ACCEPTED",
  SUBMISSION_TO_LANDING: "Landing: BROADCAST_STARTED to the landing slot's block time (chain estimate, whole seconds)",
  FIRST_OBSERVED_CONFIRMATION: "First observed confirmation: RPC_ACCEPTED to CONFIRMED_OBSERVED",
  FIRST_OBSERVED_FINALITY: "First observed finality: RPC_ACCEPTED to FINALIZED_OBSERVED",
  MERCHANT_NOTIFICATION: "Merchant notification: SUBMIT_RECEIVED to MERCHANT_NOTIFIED (server)",
  MERCHANT_STATUS_RECEIVED: "Merchant screen received the status: client MERCHANT_STATUS_RECEIVED_MS",
  CUSTOMER_RECEIPT_RENDERED: "Customer receipt rendered: client PAY_TAP_TO_RECEIPT_MS",
  SIGNED_TO_SUBMIT_RESPONSE: "Customer saw the submit response: client SIGNED_TO_SUBMIT_RESPONSE_MS",
} as const;
export type MetricName = keyof typeof METRICS;

/** Attempt timestamps recorded by every version of the service (wall clock). */
export type LegacyRecord = {
  signedAt: Date | null;
  firstSubmittedAt: Date | null;
  confirmedAt: Date | null;
  finalizedAt: Date | null;
  blockTime: Date | null;
};

/** Everything known about one payment. */
export type PaymentTimingInput = {
  marks: Map<ServerStage, StoredMark>;
  client: Map<ClientDuration, number>;
  legacy: LegacyRecord | null;
};

const missing = (definition: string, reason: string): Measurement => ({ ms: null, missing: reason, definition });

/**
 * Measures one payment.
 *
 * Inputs:
 *   input - Marks, client timings and the attempt's timestamps.
 *
 * Returns:
 *   One measurement per metric.
 *
 * Errors: None.
 */
export function measurePayment(input: PaymentTimingInput): Record<MetricName, Measurement> {
  const m = input.marks;
  const instrumented = m.size > 0;
  const between = (name: MetricName, from: ServerStage, to: ServerStage, extra: Partial<{ resolutionMs: number }> = {}): Measurement => {
    const d = durationBetween(m.get(from), m.get(to));
    if (d === null) return missing(METRICS[name], !instrumented ? "NOT_INSTRUMENTED" : `MARK_ABSENT:${m.has(from) ? to : from}`);
    return { ms: d.ms, basis: d.basis, definition: METRICS[name], ...extra };
  };
  const client = (name: MetricName, metric: ClientDuration): Measurement => {
    const v = input.client.get(metric);
    return v === undefined ? missing(METRICS[name], "CLIENT_NOT_REPORTED") : { ms: v, basis: "CLIENT_MONOTONIC", definition: METRICS[name] };
  };
  const legacy = (name: MetricName, from: Date | null | undefined, to: Date | null | undefined, basis: ReportBasis, extra: Partial<{ resolutionMs: number }> = {}): Measurement =>
    from == null || to == null ? missing(METRICS[name], "NOT_RECORDED") : { ms: to.getTime() - from.getTime(), basis, definition: METRICS[name], ...extra };

  const wallet = client("WALLET_APPROVAL", "WALLET_SIGNING_MS");
  const walletApproval = wallet.ms !== null ? wallet : (() => {
    const d = durationBetween(m.get("PREPARE_RETURNED"), m.get("SUBMIT_RECEIVED"));
    return d === null ? wallet : { ms: d.ms, basis: "UPPER_BOUND" as const, definition: METRICS.WALLET_APPROVAL };
  })();

  if (!instrumented && input.legacy !== null) {
    const l = input.legacy;
    const confirmationBasis: ReportBasis = l.confirmedAt !== null && l.finalizedAt !== null && l.confirmedAt.getTime() === l.finalizedAt.getTime()
      ? "LEGACY_UPPER_BOUND" : "LEGACY_WALL_CLOCK";
    return {
      WALLET_APPROVAL: walletApproval,
      SUBMIT_RECEIVED_TO_RPC_ACCEPTED: missing(METRICS.SUBMIT_RECEIVED_TO_RPC_ACCEPTED, "NOT_INSTRUMENTED"),
      SIGNED_RECORDED_TO_RPC_ACCEPTED: legacy("SIGNED_RECORDED_TO_RPC_ACCEPTED", l.signedAt, l.firstSubmittedAt, "LEGACY_WALL_CLOCK"),
      RPC_BROADCAST: missing(METRICS.RPC_BROADCAST, "NOT_INSTRUMENTED"),
      SUBMISSION_TO_LANDING: legacy("SUBMISSION_TO_LANDING", l.firstSubmittedAt, l.blockTime, "ESTIMATED", { resolutionMs: 1000 }),
      FIRST_OBSERVED_CONFIRMATION: legacy("FIRST_OBSERVED_CONFIRMATION", l.firstSubmittedAt, l.confirmedAt, confirmationBasis),
      FIRST_OBSERVED_FINALITY: legacy("FIRST_OBSERVED_FINALITY", l.firstSubmittedAt, l.finalizedAt, "LEGACY_WALL_CLOCK"),
      MERCHANT_NOTIFICATION: missing(METRICS.MERCHANT_NOTIFICATION, "NOT_INSTRUMENTED"),
      MERCHANT_STATUS_RECEIVED: client("MERCHANT_STATUS_RECEIVED", "MERCHANT_STATUS_RECEIVED_MS"),
      CUSTOMER_RECEIPT_RENDERED: client("CUSTOMER_RECEIPT_RENDERED", "PAY_TAP_TO_RECEIPT_MS"),
      SIGNED_TO_SUBMIT_RESPONSE: client("SIGNED_TO_SUBMIT_RESPONSE", "SIGNED_TO_SUBMIT_RESPONSE_MS"),
    };
  }
  return {
    WALLET_APPROVAL: walletApproval,
    SUBMIT_RECEIVED_TO_RPC_ACCEPTED: between("SUBMIT_RECEIVED_TO_RPC_ACCEPTED", "SUBMIT_RECEIVED", "RPC_ACCEPTED"),
    SIGNED_RECORDED_TO_RPC_ACCEPTED: between("SIGNED_RECORDED_TO_RPC_ACCEPTED", "SIGNED_RECORDED", "RPC_ACCEPTED"),
    RPC_BROADCAST: between("RPC_BROADCAST", "BROADCAST_STARTED", "RPC_ACCEPTED"),
    SUBMISSION_TO_LANDING: between("SUBMISSION_TO_LANDING", "BROADCAST_STARTED", "LANDED_ESTIMATED", { resolutionMs: 1000 }),
    FIRST_OBSERVED_CONFIRMATION: between("FIRST_OBSERVED_CONFIRMATION", "RPC_ACCEPTED", "CONFIRMED_OBSERVED"),
    FIRST_OBSERVED_FINALITY: between("FIRST_OBSERVED_FINALITY", "RPC_ACCEPTED", "FINALIZED_OBSERVED"),
    MERCHANT_NOTIFICATION: between("MERCHANT_NOTIFICATION", "SUBMIT_RECEIVED", "MERCHANT_NOTIFIED"),
    MERCHANT_STATUS_RECEIVED: client("MERCHANT_STATUS_RECEIVED", "MERCHANT_STATUS_RECEIVED_MS"),
    CUSTOMER_RECEIPT_RENDERED: client("CUSTOMER_RECEIPT_RENDERED", "PAY_TAP_TO_RECEIPT_MS"),
    SIGNED_TO_SUBMIT_RESPONSE: client("SIGNED_TO_SUBMIT_RESPONSE", "SIGNED_TO_SUBMIT_RESPONSE_MS"),
  };
}

/** Summary of one metric for one basis. */
export type BasisSummary = { basis: ReportBasis; n: number; p50: number; p95: number; max: number; smallSample: boolean };

/** Below this many values a summary is labelled a small sample, not a service level. */
export const SMALL_SAMPLE = 20;

/**
 * Nearest-rank percentile of sorted values.
 *
 * Inputs:
 *   sorted - Ascending values (non-empty).
 *   p - Percentile in (0, 100].
 *
 * Returns:
 *   The value.
 *
 * Errors: None.
 */
export function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1]!;
}

/**
 * Summarises payments metric by metric, one group per basis, with the count
 * of payments that lack the metric.
 *
 * Inputs:
 *   payments - Per-payment measurements.
 *
 * Returns:
 *   For each metric: groups by basis and the missing count with reasons.
 *
 * Errors: None.
 */
export function summarise(payments: Record<MetricName, Measurement>[]): Record<MetricName, { groups: BasisSummary[]; missing: number; missingReasons: Record<string, number> }> {
  const out = {} as Record<MetricName, { groups: BasisSummary[]; missing: number; missingReasons: Record<string, number> }>;
  for (const name of Object.keys(METRICS) as MetricName[]) {
    const byBasis = new Map<ReportBasis, number[]>();
    const reasons: Record<string, number> = {};
    let absent = 0;
    for (const p of payments) {
      const v = p[name];
      if (v.ms === null) {
        absent += 1;
        reasons[v.missing] = (reasons[v.missing] ?? 0) + 1;
      } else {
        byBasis.set(v.basis, [...(byBasis.get(v.basis) ?? []), v.ms]);
      }
    }
    const groups = [...byBasis.entries()].map(([basis, values]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return { basis, n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1)!, smallSample: sorted.length < SMALL_SAMPLE };
    });
    out[name] = { groups, missing: absent, missingReasons: reasons };
  }
  return out;
}
