import type { V2Context } from "./context.ts";
import { reconcileAttempt } from "./reconcile.ts";
import { finalizedEvidence, hasFinalizedEvidence } from "./finality-evidence.ts";
import { type SolanaRpcPort, RpcUnavailableError } from "./solana/rpc.ts";
import { createSolanaRpcSubscriptions, type Signature } from "@solana/kit";

/**
 * Event-driven settlement observer (P0 settlement acceleration). One shared path for every route that broadcasts
 * through broadcastRecorded: direct USDC, sponsored, Jupiter conversion and Jupiter Lend borrow-to-pay.
 *
 * When it starts: as soon as the signed bytes are durably recorded, before they are broadcast (broadcastRecorded),
 * so a transaction that lands and finalizes faster than a subscription is acknowledged is still caught.
 *
 * What it does, per verifier endpoint and independently of the others:
 *   - a WebSocket signatureSubscribe at finalized commitment (optional; one pooled connection per endpoint);
 *   - after each subscription is acknowledged, an immediate status read (catch-up), because a notification for a
 *     transaction that finalized before the subscription existed is not guaranteed (measured: one provider notifies,
 *     the others do not), and a notification can race the client's own acknowledgement handling;
 *   - batched getSignatureStatuses polling as the fallback: one request per endpoint per tick covers every watched
 *     signature that is due (400 ms while young, then 1 s, then 2 s), with per-endpoint backoff and jitter after a
 *     timeout, transport failure or rate limit;
 *   - the moment an endpoint reports the signature finalized (by either path), one getTransaction at finalized on that
 *     endpoint (deduplicated and cached: finality-evidence.ts), then the authoritative check.
 *
 * What it never does: decide. A notification or a status only triggers reconcileAttempt, which requires finalized
 * evidence from every verifier and every receipt check before recording anything. It never broadcasts, never builds a
 * replacement and never writes payment state itself. The 2 s reconcile loop stays the fallback for anything it
 * misses (a watch that ran out, an overflow, every restart before recovery).
 */

/** Something that reports a signature reaching finalized commitment on one endpoint (a WebSocket subscription). */
export type SignatureSubscriber = {
  /** The verifier endpoint label this subscriber watches (rpc-1, rpc-2, ...). */
  readonly label: string;
  /**
   * Subscribes at finalized commitment. Calls `onAck` once the endpoint acknowledged the subscription, `onNotify`
   * when it reports the signature finalized, and `onEnd` when the subscription ended without a notification (socket
   * closed, refused or failed). Stops silently when `signal` aborts.
   */
  subscribe(signature: string, handlers: { onAck(): void; onNotify(): void; onEnd(): void }, signal: AbortSignal): void;
};

/**
 * One endpoint's first report that a signature is finalized: by its WebSocket, by its status poll, or (when its status
 * reads fail or lag) by reading the finalized transaction itself after another endpoint reported finality.
 */
export type EndpointObservation = { endpoint: string; via: "ws" | "poll" | "read"; msAfterBroadcast: number };

/** Health of one endpoint, as the observer saw it. */
export type EndpointHealth = {
  endpoint: string;
  state: "HEALTHY" | "BACKING_OFF";
  consecutiveFailures: number;
  lastFailure: string | null;
  statusRequests: number;
  statusFailures: number;
  rateLimited: number;
  evidenceReads: number;
  notifications: number;
  resubscribes: number;
};

export type ObserverStats = {
  watched: number;
  checksRunning: number;
  checksQueued: number;
  checks: number;
  duplicateTriggers: number;
  overflow: number;
  endpoints: EndpointHealth[];
};

export type FinalityWatch = {
  /** Starts observing a signature whose signed bytes are durably recorded. Idempotent per signature. */
  watch(attemptId: string, signature: string): void;
  /** Marks the moment RPC accepted the broadcast (the reference for per-endpoint observation times). */
  accepted?(signature: string): void;
  /** Per-endpoint first finalized observations of a watched (or just finished) signature. */
  observations?(signature: string): EndpointObservation[];
  /** Watches every unresolved signed attempt of the cluster (after a restart). Returns how many. */
  recover?(): Promise<number>;
  stats?(): ObserverStats;
  /** Signatures currently watched. */
  size(): number;
  /** Stops every timer and subscription (shutdown, tests). */
  stop(): void;
};

export type FinalityWatchOptions = {
  /** Fallback poll interval while a signature is young (default 400 ms). Older signatures are polled less often. */
  intervalMs?: number;
  /** Bound on poll rounds per signature (tests); the production bound is `maxWatchMs`. */
  maxChecks?: number;
  /** How long a signature is watched before the 2 s loop alone continues (default 150 s, past blockhash expiry). */
  maxWatchMs?: number;
  /** Endpoints to observe (default: ctx.verifierRpcs, each on its own). */
  endpoints?: readonly SolanaRpcPort[];
  subscribers?: readonly SignatureSubscriber[];
  /** Authoritative checks running at once (default 16); more wait in a queue (backpressure). */
  maxConcurrentChecks?: number;
  /** Signatures watched at once (default 10,000); beyond, the 2 s loop covers them. */
  maxWatched?: number;
  /** Status batch size (getSignatureStatuses accepts at most 256). */
  batchSize?: number;
  /** Monotonic milliseconds, timers and randomness; tests replace them. */
  nowMs?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  random?: () => number;
};

type PerEndpoint = {
  finalAtMs: number | null;
  via: "ws" | "poll" | "read" | null;
  /** Direct finalized-transaction reads made because another endpoint reported finality first (bounded). */
  probes: number;
  probeTimer: boolean;
  nextStatusDueMs: number;
  subscribed: boolean;
  resubscribes: number;
  evidencePending: boolean;
  evidenceRetries: number;
  confirmedTriggered: boolean;
};

type Watched = {
  attemptId: string;
  signature: string;
  startedMs: number;
  acceptedMs: number | null;
  rounds: number;
  /** Checks that ended in an error (database or RPC), for the bounded retry. */
  checkErrors: number;
  abort: AbortController;
  endpoints: Map<string, PerEndpoint>;
};

type Health = Omit<EndpointHealth, "state"> & { backoffUntilMs: number };

/**
 * Poll interval for a signature of a given age.
 *
 * Inputs:
 *   baseMs - Interval while young.
 *   ageMs - Milliseconds since the watch started.
 *
 * Returns:
 *   The interval in ms.
 *
 * Errors: None.
 */
function dueInterval(baseMs: number, ageMs: number): number {
  if (ageMs < 10_000) return baseMs;
  if (ageMs < 60_000) return Math.max(baseMs, 1_000);
  return Math.max(baseMs, 2_000);
}

/**
 * Creates the observer for a context.
 *
 * Inputs:
 *   ctx - Service context (verifier endpoints; reconcileAttempt for every decision).
 *   options - Intervals, bounds, subscribers and clocks.
 *
 * Returns:
 *   The observer.
 *
 * Errors: None. Failed reads back off and are retried; the 2 s loop covers everything else.
 */
export function createFinalityWatch(ctx: V2Context, options: FinalityWatchOptions = {}): FinalityWatch {
  const intervalMs = options.intervalMs ?? 400;
  const maxChecks = options.maxChecks ?? Number.POSITIVE_INFINITY;
  const maxWatchMs = options.maxWatchMs ?? 150_000;
  const maxConcurrentChecks = options.maxConcurrentChecks ?? 16;
  const maxWatched = options.maxWatched ?? 10_000;
  const batchSize = Math.min(options.batchSize ?? 256, 256);
  const nowMs = options.nowMs ?? (() => performance.now());
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return { cancel: () => clearTimeout(handle) };
  });
  const endpoints = options.endpoints ?? ctx.verifierRpcs;
  const subscribers = new Map((options.subscribers ?? []).map((s) => [s.label, s]));
  const watched = new Map<string, Watched>();
  const finishedObservations = new Map<string, EndpointObservation[]>();
  const health = new Map<string, Health>(endpoints.map((port) => [port.label, {
    endpoint: port.label, consecutiveFailures: 0, lastFailure: null, statusRequests: 0, statusFailures: 0, rateLimited: 0,
    evidenceReads: 0, notifications: 0, resubscribes: 0, backoffUntilMs: -Infinity,
  }]));
  const counters = { checks: 0, duplicateTriggers: 0, overflow: 0 };
  let timer: { cancel(): void } | null = null;
  const polling = new Set<string>();
  let stopped = false;

  // Bounded authoritative checks: at most maxConcurrentChecks at once, one queued entry per attempt.
  let checksRunning = 0;
  const checkQueue: Watched[] = [];
  const queued = new Set<string>();

  /** Notes an endpoint failure and backs it off (exponential, equal jitter; a rate limit starts higher). */
  const recordFailure = (label: string, error: unknown) => {
    const h = health.get(label)!;
    h.consecutiveFailures += 1;
    const category = error instanceof RpcUnavailableError ? error.category : "UNKNOWN";
    h.lastFailure = category;
    if (category === "RATE_LIMITED") h.rateLimited += 1;
    const base = category === "RATE_LIMITED" ? 1_000 : 250;
    const ceiling = Math.min(base * 2 ** Math.min(h.consecutiveFailures - 1, 5), 8_000);
    h.backoffUntilMs = nowMs() + ceiling / 2 + random() * (ceiling / 2);
  };
  /** Notes an endpoint success: clears its backoff. */
  const recordSuccess = (label: string) => {
    const h = health.get(label)!;
    h.consecutiveFailures = 0;
    h.backoffUntilMs = -Infinity;
  };

  /** Per-endpoint first finalized observations of an entry, relative to RPC acceptance (or the watch start). */
  const observationsOf = (entry: Watched): EndpointObservation[] => {
    const reference = entry.acceptedMs ?? entry.startedMs;
    return [...entry.endpoints.entries()]
      .filter(([, e]) => e.finalAtMs !== null)
      .map(([endpoint, e]) => ({ endpoint, via: e.via!, msAfterBroadcast: Math.max(0, Math.round(e.finalAtMs! - reference)) }))
      .sort((a, b) => a.msAfterBroadcast - b.msAfterBroadcast);
  };

  /** Stops watching a signature; keeps its observations for the latency marks. */
  const drop = (signature: string) => {
    const entry = watched.get(signature);
    if (entry === undefined) return;
    entry.abort.abort();
    watched.delete(signature);
    finishedObservations.set(signature, observationsOf(entry));
    if (finishedObservations.size > 1_000) finishedObservations.delete(finishedObservations.keys().next().value!);
  };

  /** Starts queued checks up to the concurrency bound. */
  const pumpChecks = () => {
    while (checksRunning < maxConcurrentChecks && checkQueue.length > 0) {
      const entry = checkQueue.shift()!;
      queued.delete(entry.signature);
      checksRunning += 1;
      counters.checks += 1;
      void reconcileAttempt(ctx, entry.attemptId, { pollIntervalMs: intervalMs, rerunIfBusy: true })
        .catch(() => "ERROR" as const)
        .then((outcome) => {
          if (["FINALIZED", "FAILED", "DROPPED", "ABANDONED", "REQUIRES_REVIEW"].includes(outcome)) {
            drop(entry.signature);
          } else if (watched.has(entry.signature)) {
            probeLagging(entry);
          }
          if (outcome === "ERROR" && watched.has(entry.signature) && entry.checkErrors < 20) {
            // A failed check (a receipt write that did not commit, an endpoint failing mid-check) is retried with
            // backoff and jitter: every endpoint may already have reported, so no new report would trigger it.
            entry.checkErrors += 1;
            const ceiling = Math.min(250 * 2 ** Math.min(entry.checkErrors - 1, 4), 4_000);
            setTimer(() => requestCheck(entry), ceiling / 2 + random() * (ceiling / 2));
          }
        })
        .finally(() => {
          checksRunning -= 1;
          pumpChecks();
        });
    }
  };

  /** Queues the authoritative check for an attempt (deduplicated while queued). */
  const requestCheck = (entry: Watched) => {
    if (!watched.has(entry.signature)) return;
    if (queued.has(entry.signature)) {
      counters.duplicateTriggers += 1;
      return;
    }
    queued.add(entry.signature);
    checkQueue.push(entry);
    pumpChecks();
  };

  /**
   * After a check that could not finish (some verifier has not answered with the transaction), reads the finalized
   * transaction directly on every endpoint that has not reported finality, with backoff: an endpoint whose status reads
   * fail or lag may already serve the transaction. Only once some endpoint has reported finality; bounded per endpoint.
   */
  const probeLagging = (entry: Watched, immediate = false) => {
    const anyFinal = [...entry.endpoints.values()].some((e) => e.finalAtMs !== null);
    if (!anyFinal) return;
    for (const port of endpoints) {
      const state = entry.endpoints.get(port.label)!;
      if (state.finalAtMs !== null || state.probeTimer || state.probes >= 40) continue;
      state.probeTimer = true;
      const backoff = health.get(port.label)!.backoffUntilMs - nowMs();
      const delay = Math.max(immediate && state.probes === 0 ? 0 : intervalMs, backoff);
      setTimer(() => {
        state.probeTimer = false;
        if (!watched.has(entry.signature) || state.finalAtMs !== null) return;
        state.probes += 1;
        health.get(port.label)!.evidenceReads += 1;
        void finalizedEvidence(ctx, port, entry.signature).then((evidence) => {
          if (!watched.has(entry.signature)) return;
          if (evidence.status === "FOUND") {
            recordSuccess(port.label);
            if (state.finalAtMs === null) {
              state.finalAtMs = nowMs();
              state.via = "read";
            }
            requestCheck(entry);
          } else {
            if (evidence.status === "UNAVAILABLE") recordFailure(port.label, evidence.error);
            probeLagging(entry);
          }
        }, () => probeLagging(entry));
      }, delay);
    }
  };

  /** Reads one endpoint's finalized evidence after it reported finality, then requests the check. */
  const fetchEvidence = (entry: Watched, port: SolanaRpcPort) => {
    const state = entry.endpoints.get(port.label)!;
    if (!watched.has(entry.signature) || state.evidencePending) return;
    if (hasFinalizedEvidence(ctx, port.label, entry.signature)) {
      requestCheck(entry);
      return;
    }
    state.evidencePending = true;
    health.get(port.label)!.evidenceReads += 1;
    void finalizedEvidence(ctx, port, entry.signature).then((evidence) => {
      state.evidencePending = false;
      if (!watched.has(entry.signature)) return;
      if (evidence.status === "FOUND") {
        recordSuccess(port.label);
        requestCheck(entry);
      } else if (evidence.status === "ABSENT") {
        // Reported finalized, transaction not readable yet on this endpoint: read again shortly (bounded).
        recordSuccess(port.label);
        if (state.evidenceRetries < 20) {
          state.evidenceRetries += 1;
          setTimer(() => fetchEvidence(entry, port), 250);
        }
      } else {
        recordFailure(port.label, evidence.error);
        setTimer(() => fetchEvidence(entry, port), Math.max(250, health.get(port.label)!.backoffUntilMs - nowMs()));
      }
    }, () => { state.evidencePending = false; });
  };

  /** An endpoint reported the signature finalized (the first report per endpoint counts; later ones are duplicates). */
  const onFinal = (entry: Watched, label: string, via: "ws" | "poll") => {
    const state = entry.endpoints.get(label);
    if (state === undefined || !watched.has(entry.signature)) return;
    if (state.finalAtMs !== null) {
      counters.duplicateTriggers += 1;
      return;
    }
    state.finalAtMs = nowMs();
    state.via = via;
    fetchEvidence(entry, endpoints.find((port) => port.label === label)!);
    // The first report of finality: start reading the other endpoints' finalized transaction at once instead of waiting
    // for their own status reads (a slow endpoint's transaction read is then on the critical path only once).
    probeLagging(entry, true);
  };

  /** Subscribes one endpoint's WebSocket for an entry; resubscribes with backoff when the subscription ends. */
  const subscribe = (entry: Watched, label: string) => {
    const subscriber = subscribers.get(label);
    const state = entry.endpoints.get(label);
    if (subscriber === undefined || state === undefined || entry.abort.signal.aborted) return;
    try {
      subscriber.subscribe(entry.signature, {
        onAck: () => {
          state.subscribed = true;
          // Catch-up: the signature may have finalized before this subscription existed.
          state.nextStatusDueMs = nowMs();
          schedule(0);
        },
        onNotify: () => {
          health.get(label)!.notifications += 1;
          onFinal(entry, label, "ws");
        },
        onEnd: () => {
          state.subscribed = false;
          if (entry.abort.signal.aborted || state.finalAtMs !== null || !watched.has(entry.signature)) return;
          // Reconnect and resubscribe with backoff and jitter; poll at once meanwhile.
          state.resubscribes += 1;
          health.get(label)!.resubscribes += 1;
          state.nextStatusDueMs = nowMs();
          schedule(0);
          const ceiling = Math.min(250 * 2 ** Math.min(state.resubscribes - 1, 5), 8_000);
          setTimer(() => subscribe(entry, label), ceiling / 2 + random() * (ceiling / 2));
        },
      }, entry.abort.signal);
    } catch {
      // A subscription that cannot start changes nothing: polling covers it.
    }
  };

  /** One status poll on one endpoint for every due signature, in batches. */
  const pollEndpoint = async (port: SolanaRpcPort) => {
    const h = health.get(port.label)!;
    const now = nowMs();
    if (now < h.backoffUntilMs) return;
    const due = [...watched.values()].filter((entry) => {
      const state = entry.endpoints.get(port.label)!;
      // Everything due before the next round is read now, so one request per endpoint per round covers it.
      return state.finalAtMs === null && state.nextStatusDueMs <= now + intervalMs;
    });
    for (let start = 0; start < due.length; start += batchSize) {
      const batch = due.slice(start, start + batchSize);
      h.statusRequests += 1;
      let statuses;
      try {
        statuses = await port.getSignatureStatuses(batch.map((entry) => entry.signature));
        recordSuccess(port.label);
      } catch (error) {
        h.statusFailures += 1;
        recordFailure(port.label, error);
        return;
      }
      const after = nowMs();
      batch.forEach((entry, index) => {
        const state = entry.endpoints.get(port.label)!;
        state.nextStatusDueMs = after + dueInterval(intervalMs, after - entry.startedMs);
        const status = statuses[index] ?? null;
        if (status === null) return;
        if (status.confirmationStatus === "finalized") {
          onFinal(entry, port.label, "poll");
        } else if ((status.confirmationStatus === "confirmed" || status.err !== null) && !state.confirmedTriggered) {
          // Where finalized trails confirmed, a confirmation can already be recorded (never as paid).
          state.confirmedTriggered = true;
          requestCheck(entry);
        }
      });
    }
  };

  /** One round: expire old watches, poll every endpoint that is not already polling. */
  const tick = async () => {
    const now = nowMs();
    for (const entry of [...watched.values()]) {
      if (now - entry.startedMs >= maxWatchMs || entry.rounds >= maxChecks) drop(entry.signature);
    }
    await Promise.all(endpoints.map(async (port) => {
      if (polling.has(port.label)) return;
      polling.add(port.label);
      try {
        await pollEndpoint(port);
      } finally {
        polling.delete(port.label);
      }
    }));
    for (const entry of watched.values()) entry.rounds += 1;
  };

  /** Schedules the next round; delay 0 brings a pending round forward (catch-up). */
  const schedule = (delayMs = intervalMs) => {
    if (stopped || watched.size === 0) return;
    if (timer !== null) {
      if (delayMs > 0) return;
      timer.cancel();
    }
    timer = setTimer(() => {
      timer = null;
      void tick().finally(() => schedule());
    }, delayMs);
  };

  /** Starts observing a signature (idempotent; bounded). */
  const watch = (attemptId: string, signature: string) => {
    if (stopped) return;
    if (watched.has(signature)) {
      counters.duplicateTriggers += 1;
      return;
    }
    if (watched.size >= maxWatched) {
      counters.overflow += 1;
      return;
    }
    const startedMs = nowMs();
    const entry: Watched = {
      attemptId, signature, startedMs, acceptedMs: null, rounds: 0, checkErrors: 0, abort: new AbortController(),
      endpoints: new Map(endpoints.map((port) => [port.label, {
        finalAtMs: null, via: null, probes: 0, probeTimer: false, nextStatusDueMs: startedMs, subscribed: false, resubscribes: 0,
        evidencePending: false, evidenceRetries: 0, confirmedTriggered: false,
      }])),
    };
    watched.set(signature, entry);
    finishedObservations.delete(signature);
    for (const label of subscribers.keys()) subscribe(entry, label);
    schedule(0);
  };

  return {
    watch,
    accepted(signature) {
      const entry = watched.get(signature);
      if (entry !== undefined && entry.acceptedMs === null) entry.acceptedMs = nowMs();
    },
    observations(signature) {
      const entry = watched.get(signature);
      return entry === undefined ? finishedObservations.get(signature) ?? [] : observationsOf(entry);
    },
    async recover() {
      const rows = await ctx.pool.query<{ prepared_transaction_id: string; signature: string }>(
        `SELECT prepared_transaction_id, signature FROM v2_transactions
          WHERE cluster = $1 AND signature IS NOT NULL AND state IN ('SIGNED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED')
          ORDER BY updated_at DESC LIMIT $2`, [ctx.cluster, maxWatched]);
      for (const row of rows.rows) watch(row.prepared_transaction_id, row.signature);
      return rows.rows.length;
    },
    stats() {
      const now = nowMs();
      return {
        watched: watched.size, checksRunning, checksQueued: checkQueue.length, ...counters,
        endpoints: [...health.values()].map(({ backoffUntilMs, ...h }) => ({ ...h, state: now < backoffUntilMs ? "BACKING_OFF" as const : "HEALTHY" as const })),
      };
    },
    size: () => watched.size,
    stop() {
      stopped = true;
      timer?.cancel();
      timer = null;
      for (const signature of [...watched.keys()]) drop(signature);
      checkQueue.length = 0;
      queued.clear();
    },
  };
}

/**
 * A subscriber over one endpoint's WebSocket: signatureSubscribe at finalized commitment. Solana Kit pools the
 * connection (subscriptions share one socket, kept alive with pings); after the socket drops, every open subscription
 * ends (onEnd) and the observer resubscribes, which opens a new connection. Nothing is logged.
 *
 * Inputs:
 *   wsUrl - WebSocket URL (kept private).
 *   label - Verifier endpoint label this socket belongs to.
 *
 * Returns:
 *   The subscriber.
 *
 * Errors: None.
 */
export function createKitSignatureSubscriber(wsUrl: string, label: string): SignatureSubscriber {
  const subscriptions = createSolanaRpcSubscriptions(wsUrl);
  return {
    label,
    subscribe(signature, handlers, signal) {
      void (async () => {
        try {
          const notifications = await subscriptions.signatureNotifications(signature as Signature, { commitment: "finalized" }).subscribe({ abortSignal: signal });
          handlers.onAck();
          for await (const _ of notifications) {
            handlers.onNotify();
            return;
          }
          if (!signal.aborted) handlers.onEnd();
        } catch {
          // Closed, refused or failed: the observer resubscribes and polls meanwhile. An abort is the observer's own stop.
          if (!signal.aborted) handlers.onEnd();
        }
      })();
    },
  };
}

/**
 * The WebSocket URL of an HTTP RPC URL (same host, path and query).
 *
 * Inputs:
 *   httpUrl - RPC URL.
 *
 * Returns:
 *   ws:// or wss:// URL.
 *
 * Errors:
 *   TypeError - If the URL is not http(s).
 */
export function webSocketUrlOf(httpUrl: string): string {
  const url = new URL(httpUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("RPC URL must be http(s)");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
