/**
 * Status polling without React (UX-PERF-01 D2): one read at a time per resource, versioned, and a server hold
 * (long-poll) only while it is worth its cost.
 *
 * A held read keeps a Vercel function instance busy for the whole wait, and on the Hobby plan the instance's
 * provisioned memory is billed (against a hard 360 GB-hour monthly allowance that pauses the project when
 * exceeded) for as long as any request on it is in flight. So a hold is asked for only when all of these are true:
 *   - the page is visible (a hidden tab aborts its read and stops until it is visible again);
 *   - the resource is expected to change soon (its interval is at most HOLDABLE_INTERVAL_MS);
 *   - something happened recently: the poll started, the version changed, the tab became visible or the viewer
 *     interacted within HOLD_WINDOW_MS;
 *   - this tab, and with Web Locks this browser, has no other held read in flight (one per viewer);
 *   - this poll has held for less than HOLD_BUDGET_MS in total;
 *   - holds were not suspended: a hold answered at once without a change (an API or proxy that does not hold, or
 *     one at its connection cap) or a failed hold suspends holding for HOLD_RETRY_MS, then it is tried again.
 * Otherwise it reads at the resource's own interval, slowed to at least IDLE_INTERVAL_MS once idle. Failures back
 * off exponentially with jitter up to MAX_BACKOFF_MS, honouring Retry-After. A terminal resource (interval
 * Infinity) stops polling and releases everything.
 */

/** How long after the last change or interaction the poll may hold reads. */
export const HOLD_WINDOW_MS = 180_000;
/**
 * The most time one poll (one resource on one screen) spends held in total. Beyond it the resource is read at
 * intervals only, so a screen left open and in use all day cannot keep a function instance busy all day.
 */
export const HOLD_BUDGET_MS = 600_000;
/** How long holding stays suspended after a hold that did not hold or failed. */
export const HOLD_RETRY_MS = 60_000;
/** A hold answered faster than this with no change means the server did not hold. */
export const MIN_HOLD_MS = 1_000;
/** Resources read less often than this (a held payout, say) are never held: nothing is expected to change soon. */
export const HOLDABLE_INTERVAL_MS = 5_000;
/** How often a held USD payout (waiting for an operator) is read. */
export const HELD_PAYOUT_INTERVAL_MS = 30_000;
/** The slowest interval an idle, non-terminal resource is read at. */
export const IDLE_INTERVAL_MS = 10_000;
/** First and largest failure backoff. */
export const FIRST_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;

/** Runs a held read only when no other held read is in flight; otherwise runs the plain read. */
export type HoldLease = { run<T>(held: () => Promise<T>, plain: () => Promise<T>): Promise<T> };

/** Everything the poller needs from its surroundings (a browser by default; fakes in tests). */
export type PollEnvironment = {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  hidden(): boolean;
  /** Subscribes to visibility changes. Returns: Unsubscribe. */
  onVisibility(callback: () => void): () => void;
  /** Subscribes to viewer interaction. Returns: Unsubscribe. */
  onActivity(callback: () => void): () => void;
  lease: HoldLease;
  random(): number;
};

export type PollOptions<T> = {
  read: (signal: AbortSignal) => Promise<T>;
  heldRead?: (signal: AbortSignal, afterVersion: number) => Promise<T>;
  version: (value: T) => number;
  interval: (value: T) => number;
  onValue: (value: T) => void;
  onError: (error: unknown | null) => void;
  /** Milliseconds a failure asks to wait (Retry-After), or 0. */
  retryAfterMs?: (error: unknown) => number;
};

/** Counters a test or a benchmark can read. */
export type PollStats = { reads: number; heldReads: number; failures: number; aborted: number };

/**
 * Starts polling one resource.
 *
 * Inputs:
 *   options - Reads, version and interval accessors, and callbacks.
 *   env - Clock, timers, visibility, activity, hold lease and randomness.
 *
 * Returns:
 *   stop (aborts the read in flight and cancels everything) and live counters.
 *
 * Errors: None (read failures go to onError and are retried with backoff).
 */
export function startStatusPoll<T>(options: PollOptions<T>, env: PollEnvironment): { stop: () => void; stats: PollStats } {
  const stats: PollStats = { reads: 0, heldReads: 0, failures: 0, aborted: 0 };
  let latest: T | null = null;
  let stopped = false;
  let inFlight: AbortController | null = null;
  let timer: unknown = null;
  let failures = 0;
  let lastActivity = env.now();
  let holdSuspendedUntil = 0;
  let idleScheduled = false;
  let heldMs = 0;

  const clear = () => {
    if (timer !== null) env.clearTimer(timer);
    timer = null;
  };
  const schedule = (ms: number, idle = false) => {
    clear();
    idleScheduled = idle;
    timer = env.setTimer(() => { timer = null; void tick(); }, ms);
  };
  const canHold = () => options.heldRead !== undefined && latest !== null && env.now() >= holdSuspendedUntil &&
    env.now() - lastActivity < HOLD_WINDOW_MS && options.interval(latest) <= HOLDABLE_INTERVAL_MS && heldMs < HOLD_BUDGET_MS;

  async function tick(): Promise<void> {
    if (stopped || inFlight !== null) return;
    if (env.hidden()) return; // Resumed by the visibility listener.
    const controller = new AbortController();
    inFlight = controller;
    const holdFrom = canHold() ? options.version(latest!) : null;
    const started = env.now();
    let heldAnswer = false;
    let leaseRefused = false;
    try {
      stats.reads += 1;
      let value: T;
      if (holdFrom === null) {
        value = await options.read(controller.signal);
      } else {
        value = await env.lease.run(async () => {
          heldAnswer = true;
          stats.heldReads += 1;
          const heldFrom = env.now();
          try {
            return await options.heldRead!(controller.signal, holdFrom);
          } finally {
            heldMs += env.now() - heldFrom;
          }
        }, () => {
          leaseRefused = true;
          if (controller.signal.aborted) throw controller.signal.reason;
          return options.read(controller.signal);
        }).catch((error: unknown) => {
          if (controller.signal.aborted) throw error;
          holdSuspendedUntil = env.now() + HOLD_RETRY_MS;
          heldAnswer = false;
          // The connection itself failed (fetch rejects with TypeError: offline, or the page is unloading): a plain
          // read now would fail the same way, so back off instead. A server that answered the hold with an error
          // (it or its proxy does not support holding) is read plainly at once.
          if (error instanceof TypeError) throw error;
          return options.read(controller.signal);
        });
      }
      if (controller.signal.aborted || stopped) return;
      const changed = latest === null || options.version(value) > options.version(latest);
      if (heldAnswer && !changed && env.now() - started < MIN_HOLD_MS) holdSuspendedUntil = env.now() + HOLD_RETRY_MS;
      if (changed) {
        if (latest !== null) lastActivity = env.now();
        latest = value;
        options.onValue(value);
      }
      failures = 0;
      options.onError(null);
      const next = options.interval(latest!);
      if (!Number.isFinite(next)) return; // Terminal: nothing more to read.
      // Hold the next read at once, unless the lease refused this one (another held read is in flight for this
      // viewer): then wait the interval like any plain read.
      if (!leaseRefused && canHold()) schedule(0);
      else {
        const idle = env.now() - lastActivity >= HOLD_WINDOW_MS;
        schedule(idle ? Math.max(next, IDLE_INTERVAL_MS) : next, idle);
      }
    } catch (error) {
      if (controller.signal.aborted || stopped) {
        stats.aborted += 1;
        return;
      }
      stats.failures += 1;
      failures += 1;
      options.onError(error);
      const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1));
      // Full jitter in the upper half, so many viewers recovering together do not arrive together.
      const jittered = backoff / 2 + env.random() * backoff / 2;
      schedule(Math.max(jittered, options.retryAfterMs?.(error) ?? 0));
    } finally {
      if (inFlight === controller) inFlight = null;
    }
  }

  const unsubscribeVisibility = env.onVisibility(() => {
    if (stopped) return;
    if (env.hidden()) {
      clear();
      inFlight?.abort();
      return;
    }
    lastActivity = env.now();
    if (inFlight === null && latest !== null && !Number.isFinite(options.interval(latest))) return;
    clear();
    void tick();
  });
  const unsubscribeActivity = env.onActivity(() => {
    if (stopped) return;
    const wasIdle = env.now() - lastActivity >= HOLD_WINDOW_MS;
    lastActivity = env.now();
    // Waiting out a slowed idle interval: read now, and hold again from here.
    if (wasIdle && idleScheduled && inFlight === null) {
      clear();
      void tick();
    }
  });

  void tick();
  return {
    stats,
    stop() {
      stopped = true;
      clear();
      inFlight?.abort();
      unsubscribeVisibility();
      unsubscribeActivity();
    },
  };
}

let tabHolding = false;

/**
 * The hold lease of this tab: at most one held read in flight per tab, and, where the browser has Web Locks, per
 * browser profile across tabs (a second tab reads plainly instead of holding a second connection).
 *
 * Inputs: None. Returns: A lease. Errors: None.
 */
export function browserHoldLease(): HoldLease {
  return {
    async run<T>(held: () => Promise<T>, plain: () => Promise<T>): Promise<T> {
      if (tabHolding) return plain();
      tabHolding = true;
      try {
        const locks = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
        if (locks === undefined) return await held();
        // The lock callback never rejects: a failed or cancelled held read (a closing page, a dropped connection) is
        // carried out and rethrown here, so no engine can report it as an unhandled rejection of the lock's promise.
        let outcome: { ok: true; value: T } | { ok: false; error: unknown } | null = null;
        await locks.request("payblo-v2-status-hold", { ifAvailable: true }, async (lock) => {
          if (lock === null) return;
          try {
            outcome = { ok: true, value: await held() };
          } catch (error) {
            outcome = { ok: false, error };
          }
        });
        const settled = outcome as { ok: true; value: T } | { ok: false; error: unknown } | null;
        if (settled === null) return await plain();
        if (!settled.ok) throw settled.error;
        return settled.value;
      } finally {
        tabHolding = false;
      }
    },
  };
}

/**
 * The browser environment for startStatusPoll.
 *
 * Inputs: None. Returns: Environment backed by document, window timers and performance.now. Errors: None.
 */
export function browserPollEnvironment(): PollEnvironment {
  const listen = (target: EventTarget, events: string[], callback: () => void) => {
    for (const event of events) target.addEventListener(event, callback, { passive: true });
    return () => { for (const event of events) target.removeEventListener(event, callback); };
  };
  // Leaving the page (navigation, reload, close) fires beforeunload and pagehide before visibilitychange, and the
  // browser cancels loads in between: treat leaving as hidden at once, so no read starts or stays in flight while the
  // page is torn down. pageshow undoes it (back-forward cache); a page still alive a second after beforeunload (its
  // unload was cancelled) resumes.
  let leaving = false;
  return {
    now: () => performance.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    hidden: () => leaving || document.visibilityState === "hidden",
    onVisibility: (callback) => {
      const offDocument = listen(document, ["visibilitychange"], callback);
      const offHide = listen(window, ["pagehide"], () => { leaving = true; callback(); });
      const offBefore = listen(window, ["beforeunload"], () => {
        leaving = true;
        callback();
        setTimeout(() => { leaving = false; callback(); }, 1_000);
      });
      const offShow = listen(window, ["pageshow"], () => { leaving = false; callback(); });
      return () => { offDocument(); offHide(); offBefore(); offShow(); };
    },
    onActivity: (callback) => listen(window, ["pointerdown", "keydown", "focus"], callback),
    lease: browserHoldLease(),
    random: Math.random,
  };
}
