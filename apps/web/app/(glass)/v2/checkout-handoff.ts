import type { CheckoutStatus } from "./bank-service.ts";

/**
 * Reads the checkout can reuse instead of repeating them (UX-PERF-01 C1). In memory only, so they survive client-side
 * navigation and nothing else. Neither is ever used to authorize anything: quotes, prepare and submit stay
 * authoritative on the server.
 *
 * - Handed-off invoice status: the public status the six-digit code lookup just returned, used once, at most 5 s old,
 *   as the checkout's first status instead of reading it again.
 * - Funding snapshot: the wallet's balances for display, keyed by cluster and wallet, at most 30 s old, cleared on
 *   wallet change, sign-out, payment completion and invoice closure.
 */

const HANDOFF_MS = 5_000;
const SNAPSHOT_MS = 30_000;
const handoffs = new Map<string, { at: number; status: CheckoutStatus }>();
const snapshots = new Map<string, { at: number; value: unknown }>();

/** Inputs: status - Invoice status just read with the code. Returns: Nothing. Errors: None. */
export function handOffStatus(status: CheckoutStatus) {
  handoffs.set(`${status.cluster}:${status.reference}`, { at: performance.now(), status });
}

/** Inputs: reference, cluster - The checkout's binding. Returns: A fresh handed-off status once, or null. Errors: None. */
export function takeHandedOffStatus(reference: string, cluster: string): CheckoutStatus | null {
  const key = `${cluster}:${reference}`;
  const entry = handoffs.get(key);
  handoffs.delete(key);
  return entry && performance.now() - entry.at <= HANDOFF_MS ? entry.status : null;
}

/** Inputs: cluster, wallet - Owner. Returns: Snapshot key. Errors: None. */
export const fundingKey = (cluster: string, wallet: string) => `${cluster}:${wallet}`;

/** Inputs: key - Wallet key. Returns: Balances read in the last 30 s, or null. Errors: None. */
export function readFundingSnapshot<T>(key: string): T | null {
  const entry = snapshots.get(key);
  if (!entry) return null;
  if (performance.now() - entry.at > SNAPSHOT_MS) {
    snapshots.delete(key);
    return null;
  }
  return entry.value as T;
}

/** Inputs: key - Wallet key. value - Balances. Returns: Nothing. Errors: None. */
export function writeFundingSnapshot(key: string, value: unknown) {
  snapshots.set(key, { at: performance.now(), value });
}

const clearedListeners = new Set<(key: string | undefined) => void>();

/**
 * Inputs: listener - Called with the cleared wallet key (undefined: all). Returns: Unsubscribe. Errors: None.
 * M6.7 §B: lets a mounted balance read again when a payment completes, the wallet changes or the user signs out.
 */
export function onFundingSnapshotCleared(listener: (key: string | undefined) => void) {
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

/** Inputs: key - One wallet, or all when absent. Returns: Nothing. Errors: None. */
export function clearFundingSnapshot(key?: string) {
  if (key === undefined) snapshots.clear();
  else snapshots.delete(key);
  for (const listener of clearedListeners) listener(key);
}

/** Inputs: key - Wallet key. Returns: Age in ms of the snapshot, or null. Errors: None. */
export function fundingSnapshotAge(key: string): number | null {
  const entry = snapshots.get(key);
  return entry ? performance.now() - entry.at : null;
}
