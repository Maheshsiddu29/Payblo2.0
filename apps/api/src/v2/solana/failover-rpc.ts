import { countTrace } from "../trace.ts";
import { assertNotExecutable } from "./payment-tx.ts";
import { type SolanaRpcPort, RpcUnavailableError } from "./rpc.ts";

/**
 * Bounded read-only failover over the configured RPC endpoints (PERF-01 Step 1, B1).
 *
 * The primary port the payment engine uses for reads, simulation and broadcast. Each endpoint keeps its own
 * deadline (createKitRpc); this layer decides where a request goes and whether it may be tried again:
 *
 * - **Read-only calls** (account, balance, block height, blockhash, signature list, signature status, transaction,
 *   genesis, and the simulation of unsigned bytes) are tried at most twice: once on the preferred endpoint and once
 *   on the other. With one endpoint the second try is the same endpoint after a short pause. A deterministic refusal
 *   (REJECTED) is never tried again: another node would answer the same.
 * - **Simulations only ever carry non-executable bytes** (D1): the fee payer's signature slot must be empty, so
 *   nothing sent for simulation can land. Bytes with a fee payer signature are refused before any endpoint is
 *   called (assertNotExecutable). Executable bytes leave the process only through sendRaw, which the engine calls
 *   with bytes read back from the committed record. Because nothing simulated can execute, a simulation is a read
 *   and fails over like one. A simulation snapshot (accounts plus simulation) always runs as a unit on one endpoint.
 *   A simulation that ran and reported an execution error is an answer, not a failure: it is never failed over.
 * - **A broadcast is never retried or failed over.** It goes once to the primary endpoint. If its outcome is
 *   unknown (timeout, transport failure), the attempt stays SIGNED and is reconciled before anything replaces it.
 * - **Finality verification does not use this port.** `ctx.verifierRpcs` holds the raw per-endpoint ports, so
 *   each endpoint is read independently and no endpoint is ever counted twice.
 * - After the primary fails with TIMEOUT, RATE_LIMITED or TRANSPORT, reads prefer the other endpoint for a short
 *   cool-down, so a degraded primary does not cost a deadline on every call. Broadcast always uses the primary.
 * - **Inconsistent snapshots.** Some providers serve one request's account read and its simulation from different
 *   nodes, so the two answers reflect different slots (measured 2026-12-14: Helius mainnet 14 of 15 pairs one or two
 *   slots apart; PublicNode 0 of 15). The caller refuses such a snapshot and asks again. When the primary returns
 *   one, snapshots prefer the other endpoint for the cool-down. The snapshot still runs as a unit on one endpoint,
 *   and the caller's same-slot requirement is unchanged.
 *
 * The port's label is the primary's, which latency marks record; the trace records the endpoint that served each call.
 */

export type FailoverEvent = {
  service: "v2-rpc";
  /** RPC_BACKOFF: a background read was rate limited and handed back to its caller, which waits (M6.7-C S4). */
  event: "RPC_FAILOVER" | "RPC_RETRY" | "RPC_BACKOFF";
  method: string | null;
  from: string;
  to: string;
  category: string;
  httpStatus: number | null;
  rpcCode: number | null;
};

export type FailoverOptions = {
  /** How long reads prefer the other endpoint after a primary failure. Default 15 s. */
  cooldownMs?: number;
  /** Pause before retrying the same endpoint when only one is configured. Default 200 ms. */
  sameEndpointBackoffMs?: number;
  /** Monotonic milliseconds. Tests replace it. */
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Sanitized operational log. Default: one JSON line on stdout, at most one per method, endpoint and category per 10 s. */
  log?: (event: FailoverEvent) => void;
};

/** Categories that put the primary in cool-down. */
const DEGRADED = new Set(["TIMEOUT", "RATE_LIMITED", "TRANSPORT"]);

/**
 * Builds the failover port.
 *
 * Inputs:
 *   endpoints - The configured endpoints, primary first. Labels must be distinct.
 *   options - Timing and logging.
 *
 * Returns:
 *   A port with the primary's label.
 *
 * Errors:
 *   Error - If no endpoint is given or two share a label.
 */
export function createFailoverRpc(endpoints: readonly SolanaRpcPort[], options: FailoverOptions = {}): SolanaRpcPort {
  if (endpoints.length === 0) throw new Error("at least one RPC endpoint is required");
  if (new Set(endpoints.map((port) => port.label)).size !== endpoints.length) throw new Error("RPC endpoint labels must be distinct");
  const primary = endpoints[0]!;
  const secondary = endpoints[1] ?? null;
  const cooldownMs = options.cooldownMs ?? 15_000;
  const backoffMs = options.sameEndpointBackoffMs ?? 200;
  const nowMs = options.nowMs ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? defaultLog();
  let primaryDegradedUntil = -Infinity;
  let snapshotPreferSecondaryUntil = -Infinity;

  /** The two tries for a read, preferred endpoint first. */
  const plan = (): [SolanaRpcPort, SolanaRpcPort] => {
    if (secondary === null) return [primary, primary];
    return nowMs() < primaryDegradedUntil ? [secondary, primary] : [primary, secondary];
  };

  async function read<T>(call: (port: SolanaRpcPort) => Promise<T>, background = false): Promise<T> {
    const [first, second] = plan();
    try {
      const result = await call(first);
      if (first === primary) primaryDegradedUntil = -Infinity;
      return result;
    } catch (error) {
      if (!(error instanceof RpcUnavailableError) || !error.retryable) throw error;
      if (first === primary && DEGRADED.has(error.category)) primaryDegradedUntil = nowMs() + cooldownMs;
      // M6.7-C S4: a throttled background read is not repeated on the other endpoint (that doubled every 429); its caller
      // backs off. The cool-down above still steers payment-path reads away from the throttled primary.
      if (background && error.category === "RATE_LIMITED") {
        countTrace("rpc.backgroundBackoffs");
        log({ service: "v2-rpc", event: "RPC_BACKOFF", method: error.method, from: first.label, to: first.label,
          category: error.category, httpStatus: error.httpStatus, rpcCode: error.rpcCode });
        throw error;
      }
      const sameEndpoint = second === first;
      countTrace(sameEndpoint ? "rpc.retries" : "rpc.failovers");
      log({
        service: "v2-rpc", event: sameEndpoint ? "RPC_RETRY" : "RPC_FAILOVER", method: error.method, from: first.label, to: second.label,
        category: error.category, httpStatus: error.httpStatus, rpcCode: error.rpcCode,
      });
      if (sameEndpoint) await sleep(backoffMs);
      const result = await call(second);
      // The preferred secondary failed and the primary answered: stop preferring the secondary.
      if (second === primary) primaryDegradedUntil = -Infinity;
      return result;
    }
  }

  const port: SolanaRpcPort = {
    label: primary.label,
    getGenesisHash: () => read((port) => port.getGenesisHash()),
    getLatestBlockhash: () => read((port) => port.getLatestBlockhash()),
    getBlockHeight: (commitment) => read((port) => port.getBlockHeight(commitment)),
    getLamports: (account) => read((port) => port.getLamports(account)),
    getTokenAccount: (account) => read((port) => port.getTokenAccount(account)),
    getRentExemption: (space) => read((port) => port.getRentExemption(space)),
    simulate: async (wireBytes, simulation) => {
      assertNotExecutable(wireBytes);
      return read((port) => port.simulate(wireBytes, simulation));
    },
    // The account snapshot and its simulation are one unit on one endpoint: their slots can only match there.
    snapshotSimulation: async (wireBytes, simulation) => {
      assertNotExecutable(wireBytes);
      if (secondary !== null && nowMs() < snapshotPreferSecondaryUntil) {
        // Same bounded two tries, the secondary first: an unavailable secondary still falls back to the primary.
        try {
          return await secondary.snapshotSimulation(wireBytes, simulation);
        } catch (error) {
          if (!(error instanceof RpcUnavailableError) || !error.retryable) throw error;
          countTrace("rpc.failovers");
          log({ service: "v2-rpc", event: "RPC_FAILOVER", method: error.method, from: secondary.label, to: primary.label,
            category: error.category, httpStatus: error.httpStatus, rpcCode: error.rpcCode });
          return primary.snapshotSimulation(wireBytes, simulation);
        }
      }
      let served: SolanaRpcPort | null = null;
      const snapshot = await read((port) => { served = port; return port.snapshotSimulation(wireBytes, simulation); });
      if (secondary !== null && served === primary && !snapshotSlotsAgree(snapshot)) {
        snapshotPreferSecondaryUntil = nowMs() + cooldownMs;
        countTrace("rpc.snapshotSlotMismatch");
      }
      return snapshot;
    },
    sendRaw: (wireBytes) => primary.sendRaw(wireBytes),
    getSignatureStatus: (signature) => read((port) => port.getSignatureStatus(signature)),
    getSignatureStatuses: (signatures) => read((port) => port.getSignatureStatuses(signatures)),
    getTransaction: (signature, commitment) => read((port) => port.getTransaction(signature, commitment)),
    getSignaturesForAddress: (account, commitment, list) => read((port) => port.getSignaturesForAddress(account, commitment, list)),
  };
  // Background view (observed-transfer scanner): same endpoints and cool-down state; reads never fail over on a 429.
  const background: SolanaRpcPort = {
    ...port,
    getTransaction: (signature, commitment) => read((p) => p.getTransaction(signature, commitment), true),
    getSignaturesForAddress: (account, commitment, list) => read((p) => p.getSignaturesForAddress(account, commitment, list), true),
  };
  return { ...port, background };
}

/**
 * The default log: one JSON line per method, endpoint pair and category at most every 10 s.
 *
 * Inputs: None.
 *
 * Returns:
 *   The log function.
 *
 * Errors: None.
 */
function defaultLog(): (event: FailoverEvent) => void {
  const last = new Map<string, number>();
  return (event) => {
    const key = `${event.event}|${event.method}|${event.from}|${event.to}|${event.category}`;
    const now = performance.now();
    if ((last.get(key) ?? -Infinity) > now - 10_000) return;
    last.set(key, now);
    // M6.7-C S6: each line carries its time, so hosted throttling can be correlated per second.
    process.stdout.write(`${JSON.stringify({ level: 40, time: new Date().toISOString(), ...event })}\n`);
  };
}

/**
 * Whether a snapshot's account read and simulation reflect one slot, the condition `consistentSimulation` requires.
 *
 * Inputs:
 *   snapshot - A snapshotSimulation answer.
 *
 * Returns: True when every read reports the simulation's slot.
 *
 * Errors: None.
 */
export function snapshotSlotsAgree(snapshot: Awaited<ReturnType<SolanaRpcPort["snapshotSimulation"]>>): boolean {
  return snapshot.accountsSlot === snapshot.simulation.slot && snapshot.tokens.every((read) => read.slot === snapshot.simulation.slot);
}
