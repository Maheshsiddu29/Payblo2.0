import type { V2Context } from "./context.ts";
import { type LandedTransaction, type SolanaRpcPort, RpcUnavailableError } from "./solana/rpc.ts";

/**
 * Per-endpoint finality evidence for settlement verification (P0 settlement acceleration).
 *
 * Every verifier endpoint is read on its own, so one slow or rate-limited endpoint never discards what another has
 * already answered, and an endpoint that already returned a transaction at finalized is never asked again:
 *
 * - **Finalized evidence is cached.** A transaction an endpoint returned at finalized commitment cannot change, so the
 *   answer is kept (per context, signature and endpoint label) and reused by every later pass and every trigger. An
 *   absent answer (null) and a failed read are never cached: they are asked again.
 * - **Reads are deduplicated.** Concurrent requests for the same signature on the same endpoint share one RPC call.
 * - **Genesis is read once per endpoint** and reused for the CLUSTER_GENESIS receipt check (a cluster's genesis hash
 *   never changes). It is re-read in the background every GENESIS_REFRESH_MS, so a repointed URL is still noticed.
 *
 * None of this decides anything: reconcile.ts still requires finalized evidence from every verifier and every receipt
 * check to pass before anything is recorded.
 */

/** One endpoint's answer to "is this signature finalized?". */
export type EndpointEvidence =
  | { endpoint: string; status: "FOUND"; landed: LandedTransaction }
  | { endpoint: string; status: "ABSENT" }
  | { endpoint: string; status: "UNAVAILABLE"; error: RpcUnavailableError };

/** Entries kept per context before the oldest are dropped (a bound, not a correctness limit: a dropped entry is re-read). */
const MAX_CACHED_SIGNATURES = 20_000;
/** How long a genesis reading is used before it is refreshed in the background. */
export const GENESIS_REFRESH_MS = 10 * 60_000;

type Store = {
  found: Map<string, Map<string, LandedTransaction>>;
  inflight: Map<string, Promise<LandedTransaction | null>>;
  /** First time (ctx.now ms) a signature was found final on some verifier while another had not answered with it. */
  partialSince: Map<string, number>;
};
const stores = new WeakMap<V2Context, Store>();

/**
 * The evidence store of a context.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Its store, created on first use.
 *
 * Errors: None.
 */
function storeOf(ctx: V2Context): Store {
  let store = stores.get(ctx);
  if (store === undefined) {
    store = { found: new Map(), inflight: new Map(), partialSince: new Map() };
    stores.set(ctx, store);
  }
  return store;
}

/**
 * Reads one endpoint's finalized view of a signature, reusing cached evidence and sharing in-flight reads.
 *
 * Inputs:
 *   ctx - Service context (scopes the cache).
 *   rpc - One verifier endpoint (never the failover port).
 *   signature - Transaction signature.
 *
 * Returns:
 *   FOUND with the landed transaction, ABSENT when the endpoint answered null, or UNAVAILABLE with the classified error.
 *
 * Errors:
 *   Any non-RPC error (a programming error) is rethrown.
 */
export async function finalizedEvidence(ctx: V2Context, rpc: SolanaRpcPort, signature: string): Promise<EndpointEvidence> {
  const store = storeOf(ctx);
  const cached = store.found.get(signature)?.get(rpc.label);
  if (cached !== undefined) return { endpoint: rpc.label, status: "FOUND", landed: cached };
  const key = `${signature}|${rpc.label}`;
  let read = store.inflight.get(key);
  if (read === undefined) {
    read = rpc.getTransaction(signature, "finalized").finally(() => store.inflight.delete(key));
    store.inflight.set(key, read);
  }
  try {
    const landed = await read;
    if (landed === null) return { endpoint: rpc.label, status: "ABSENT" };
    let perEndpoint = store.found.get(signature);
    if (perEndpoint === undefined) {
      if (store.found.size >= MAX_CACHED_SIGNATURES) store.found.delete(store.found.keys().next().value!);
      perEndpoint = new Map();
      store.found.set(signature, perEndpoint);
    }
    perEndpoint.set(rpc.label, landed);
    return { endpoint: rpc.label, status: "FOUND", landed };
  } catch (error) {
    if (error instanceof RpcUnavailableError) return { endpoint: rpc.label, status: "UNAVAILABLE", error };
    throw error;
  }
}

/**
 * Whether an endpoint already holds cached finalized evidence for a signature (no RPC call).
 *
 * Inputs:
 *   ctx - Service context.
 *   label - Endpoint label.
 *   signature - Signature.
 *
 * Returns:
 *   True when cached.
 *
 * Errors: None.
 */
export function hasFinalizedEvidence(ctx: V2Context, label: string, signature: string): boolean {
  return storeOf(ctx).found.get(signature)?.has(label) === true;
}

/**
 * Records, once, when a signature was first found final on some verifiers but not yet on all, and returns that time.
 *
 * Inputs:
 *   ctx - Service context (its clock).
 *   signature - Signature.
 *
 * Returns:
 *   The first such time, in ctx.now() milliseconds.
 *
 * Errors: None.
 */
export function partialFinalitySince(ctx: V2Context, signature: string): number {
  const store = storeOf(ctx);
  const existing = store.partialSince.get(signature);
  if (existing !== undefined) return existing;
  const now = ctx.now().getTime();
  if (store.partialSince.size >= MAX_CACHED_SIGNATURES) store.partialSince.delete(store.partialSince.keys().next().value!);
  store.partialSince.set(signature, now);
  return now;
}

/**
 * Drops everything kept for a signature once its attempt reached a terminal state.
 *
 * Inputs:
 *   ctx - Service context.
 *   signature - Signature.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
export function forgetEvidence(ctx: V2Context, signature: string): void {
  const store = storeOf(ctx);
  store.found.delete(signature);
  store.partialSince.delete(signature);
}

type GenesisEntry = { value: string; readAtMs: number; refreshing: boolean };
const genesisByPort = new WeakMap<SolanaRpcPort, GenesisEntry>();

/**
 * The genesis hash an endpoint reports, read once and reused. After GENESIS_REFRESH_MS the cached value is still
 * returned (a cluster's genesis never changes) while one background read refreshes it; a refresh that reports another
 * value replaces it, so the next receipt check from that endpoint fails CLUSTER_GENESIS.
 *
 * Inputs:
 *   rpc - Endpoint.
 *   nowMs - Monotonic milliseconds (tests replace it).
 *
 * Returns:
 *   The genesis hash.
 *
 * Errors:
 *   RpcUnavailableError - Only when nothing is cached yet and the read fails.
 */
export async function endpointGenesis(rpc: SolanaRpcPort, nowMs: () => number = () => performance.now()): Promise<string> {
  const entry = genesisByPort.get(rpc);
  if (entry === undefined) {
    const value = await rpc.getGenesisHash();
    genesisByPort.set(rpc, { value, readAtMs: nowMs(), refreshing: false });
    return value;
  }
  if (nowMs() - entry.readAtMs >= GENESIS_REFRESH_MS && !entry.refreshing) {
    entry.refreshing = true;
    void rpc.getGenesisHash().then((value) => {
      entry.value = value;
      entry.readAtMs = nowMs();
    }, () => undefined).finally(() => { entry.refreshing = false; });
  }
  return entry.value;
}
