import type { Client } from "pg";
import type { FastifyReply } from "fastify";
import { V2ValidationError } from "@payblo/shared/v2";

/**
 * Versioned long-polling for status reads (PERF-01 Step 1, B3).
 *
 * A status read may carry `?afterVersion=N&waitMs=M` (M ≤ 25,000). The server answers at once when the subject's
 * version is already above N; otherwise it holds the request until a status event for that subject commits, or until
 * M ms pass, and then answers with the current view (unchanged if nothing happened). Without the parameters a read is
 * exactly what it was.
 *
 * Wake-up: every status event is inserted together with `pg_notify('v2_status', '<stream>:<subject>')` in the same
 * statement, so a notification exists only for a committed event (PostgreSQL delivers NOTIFY at commit and drops it
 * on rollback), on every instance that LISTENs. A held request also re-reads at least every 5 s, so a lost
 * notification (a dropped LISTEN connection) costs latency, never correctness. Waiters register before they read, so
 * a commit between the read and the wait is not missed.
 *
 * Bounds: at most `maxHeld` requests held at once (default 200) and `maxPerSubject` per subject (default 20). Beyond
 * either, the request is answered at once, and the client falls back to interval polling.
 */

export const STATUS_CHANNEL = "v2_status";
export const MAX_WAIT_MS = 25_000;
const RECHECK_MS = 5_000;

export type LongPollParams = { afterVersion: number; waitMs: number };

/**
 * Parses the optional long-poll parameters.
 *
 * Inputs:
 *   query - The request's query object.
 *
 * Returns:
 *   The parameters, or null when neither is present.
 *
 * Errors:
 *   V2ValidationError - When one is present without the other, or either is not a bounded integer.
 */
export function parseLongPoll(query: unknown): LongPollParams | null {
  const q = (query ?? {}) as Record<string, unknown>;
  const after = q.afterVersion;
  const wait = q.waitMs;
  if (after === undefined && wait === undefined) return null;
  const integer = (value: unknown, path: string, max: number) => {
    if (typeof value !== "string" || !/^\d{1,9}$/u.test(value)) throw new V2ValidationError(path, "must be an integer");
    const n = Number(value);
    if (n > max) throw new V2ValidationError(path, `must be at most ${max}`);
    return n;
  };
  return { afterVersion: integer(after, "afterVersion", 1_000_000_000), waitMs: integer(wait, "waitMs", MAX_WAIT_MS) };
}

/**
 * A signal that aborts when the response's connection closes (client gone, or the response finished).
 *
 * Inputs:
 *   reply - Fastify reply.
 *
 * Returns:
 *   The signal.
 *
 * Errors: None.
 */
export function closedSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once("close", () => controller.abort());
  return controller.signal;
}

type Waiter = { resolve: () => void };

/** Process-wide wake-ups keyed by `<stream>:<subject>`. */
export class StatusNotifier {
  readonly #waiters = new Map<string, Set<Waiter>>();
  #held = 0;
  readonly maxHeld: number;
  readonly maxPerSubject: number;
  readonly recheckMs: number;

  constructor(options: { maxHeld?: number; maxPerSubject?: number; recheckMs?: number } = {}) {
    this.maxHeld = options.maxHeld ?? 200;
    this.maxPerSubject = options.maxPerSubject ?? 20;
    this.recheckMs = options.recheckMs ?? RECHECK_MS;
  }

  /** Requests currently held. */
  get held(): number {
    return this.#held;
  }

  readonly #listeners = new Set<(key: string) => void>();

  /** Adds a listener for every committed status key (the payout dispatcher). A throwing listener is ignored. */
  onSignal(listener: (key: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Wakes every request waiting on a subject, and every listener. */
  signal(key: string): void {
    for (const listener of this.#listeners) {
      try {
        listener(key);
      } catch {
        // A listener never affects long-poll wake-ups.
      }
    }
    const set = this.#waiters.get(key);
    if (set === undefined) return;
    this.#waiters.delete(key);
    for (const waiter of set) waiter.resolve();
  }

  /**
   * Reads a view, and when its version is not above `afterVersion`, holds until the subject changes or the wait ends.
   *
   * Inputs:
   *   key - `<stream>:<subject>`.
   *   params - Long-poll parameters.
   *   read - Reads the current view (authorization and all checks run on every read).
   *   versionOf - The view's version.
   *   closed - Aborts when the client goes away.
   *
   * Returns:
   *   The latest view read.
   *
   * Errors:
   *   Whatever `read` throws.
   */
  async hold<T>(key: string, params: LongPollParams, read: () => Promise<T>, versionOf: (view: T) => number, closed: AbortSignal): Promise<T> {
    const deadline = performance.now() + params.waitMs;
    const subjectCount = () => this.#waiters.get(key)?.size ?? 0;
    let holding = false;
    try {
      for (;;) {
        let waiter: Waiter | null = null;
        const woke = new Promise<void>((resolve) => { waiter = { resolve }; });
        const remaining = deadline - performance.now();
        const canHold = remaining > 0 && !closed.aborted && (holding || (this.#held < this.maxHeld && subjectCount() < this.maxPerSubject));
        if (canHold) this.#register(key, waiter!);
        const view = await read();
        if (!canHold || versionOf(view) > params.afterVersion) {
          this.#unregister(key, waiter!);
          return view;
        }
        if (!holding) {
          holding = true;
          this.#held += 1;
        }
        let timer: NodeJS.Timeout | undefined;
        const onClose = () => waiter!.resolve();
        closed.addEventListener("abort", onClose, { once: true });
        await Promise.race([woke, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(this.recheckMs, Math.max(0, deadline - performance.now()))); })]);
        clearTimeout(timer);
        closed.removeEventListener("abort", onClose);
        this.#unregister(key, waiter!);
        if (closed.aborted || deadline - performance.now() <= 0) return await read();
      }
    } finally {
      if (holding) this.#held -= 1;
    }
  }

  #register(key: string, waiter: Waiter): void {
    let set = this.#waiters.get(key);
    if (set === undefined) {
      set = new Set();
      this.#waiters.set(key, set);
    }
    set.add(waiter);
  }

  #unregister(key: string, waiter: Waiter): void {
    const set = this.#waiters.get(key);
    if (set === undefined) return;
    set.delete(waiter);
    if (set.size === 0) this.#waiters.delete(key);
  }
}

/**
 * Listens for committed status events on a dedicated connection and wakes waiters. Reconnects with backoff; while
 * disconnected, held requests still re-read every 5 s.
 *
 * Inputs:
 *   connect - Opens a new dedicated client (not from the pool).
 *   notifier - The notifier to wake.
 *
 * Returns:
 *   A function that stops listening.
 *
 * Errors: None.
 */
export function listenForStatusEvents(connect: () => Promise<Client>, notifier: StatusNotifier): () => void {
  let stopped = false;
  let client: Client | null = null;
  let backoff = 500;
  const start = async () => {
    while (!stopped) {
      try {
        client = await connect();
        client.on("notification", (message) => { if (message.channel === STATUS_CHANNEL && message.payload) notifier.signal(message.payload); });
        const ended = new Promise<void>((resolve) => { client!.once("end", resolve); client!.once("error", () => resolve()); });
        await client.query(`LISTEN ${STATUS_CHANNEL}`);
        backoff = 500;
        await ended;
      } catch {
        // Reconnect below.
      }
      client?.end().catch(() => undefined);
      client = null;
      if (stopped) return;
      await new Promise((resolve) => setTimeout(resolve, backoff).unref());
      backoff = Math.min(backoff * 2, 30_000);
    }
  };
  void start();
  return () => {
    stopped = true;
    client?.end().catch(() => undefined);
  };
}
