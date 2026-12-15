"use client";

import type { PaymentIntentView } from "@payblo/shared/v2";
import { PAYOUT_HELD_TEXT, type CheckoutStatus } from "./bank-service.ts";
import { useEffect, useState } from "react";
import { ServiceError } from "./service.ts";
import { browserPollEnvironment, HELD_PAYOUT_INTERVAL_MS, startStatusPoll } from "./poll-core.ts";

/** How long the web app asks the server to hold a status read. */
export const HOLD_MS = 20_000;

/** Inputs: value - Validated intent. Returns: Intent version. Errors: None. */
export const versionOf = (value: Pick<PaymentIntentView, "version">) => value.version;
/** Inputs: value - Validated intent. Returns: Milliseconds before the next read. Errors: None. */
export const intentInterval = (value: Pick<PaymentIntentView, "state" | "nextAction">) =>
  value.state === "REQUIRES_REVIEW" ? HELD_PAYOUT_INTERVAL_MS : value.nextAction === "NONE" ? Infinity : 2000;

/** Inputs: status - Public invoice. Returns: Server status version. Errors: None. */
export const requestVersion = (status: CheckoutStatus) => status.statusVersion;
/** Inputs: status - Public invoice. Returns: Milliseconds before another read. Errors: None. */
export const requestInterval = (status: CheckoutStatus) => status.state === "OPEN" ? 3500
  : status.state === "PAID" && status.settlement && !["SANDBOX_PAYOUT_COMPLETED", "PAYOUT_FAILED"].includes(status.settlement.status)
    // A held payout waits for an operator, not for the chain or the provider: read it slowly and never hold it.
    ? status.settlement.statusText === PAYOUT_HELD_TEXT || status.settlement.status === "RECONCILIATION_REQUIRED" ? HELD_PAYOUT_INTERVAL_MS : 3500 : Infinity;

/** Inputs: afterVersion - Version already seen, or none. Returns: The long-poll query, or nothing. Errors: None. */
export const held = (afterVersion?: number) => afterVersion === undefined ? "" : `?afterVersion=${afterVersion}&waitMs=${HOLD_MS}`;



/**
 * Polls one resource at a time and discards stale versions and late results. Held reads (long-polling) are used
 * only while visible, recently active and not already held elsewhere in this tab or browser; see poll-core.ts.
 * Inputs: id - Wallet-scoped resource key. read - Snapshot request. version - Version accessor. interval - Next delay
 *   (Infinity once terminal). heldRead - Read held until the version passes afterVersion, if the resource supports it.
 * Returns: Latest accepted value and any read failure.
 * Errors: Transient errors are exposed and retried with backoff.
 */
export function useVersionedPoll<T>(id: string | null, read: (signal: AbortSignal) => Promise<T>,
  version: (value: T) => number, interval: (value: T) => number,
  heldRead?: (signal: AbortSignal, afterVersion: number) => Promise<T>) {
  const [entry, setEntry] = useState<{ id: string; value: T } | null>(null);
  const [failure, setFailure] = useState<{ id: string; error: unknown } | null>(null);
  useEffect(() => {
    if (!id) return;
    const poll = startStatusPoll({
      read, heldRead, version, interval,
      onValue: (value) => setEntry((previous) => previous?.id === id && version(previous.value) >= version(value) ? previous : { id, value }),
      onError: (error) => setFailure(error === null ? null : { id, error }),
      retryAfterMs: (error) => error instanceof ServiceError ? error.retryAfterSeconds * 1000 : 0,
    }, browserPollEnvironment());
    return poll.stop;
  }, [id, read, version, interval, heldRead]);
  return { value: entry?.id === id ? entry.value : null, error: failure?.id === id ? failure.error : null };
}
