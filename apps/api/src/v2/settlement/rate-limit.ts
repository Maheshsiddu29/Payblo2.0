import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool } from "pg";
import { RapydError } from "../../providers/rapyd.ts";

/**
 * Provider request budget for one payout provider account (Rapyd), shared by every caller in the process.
 *
 * Rapyd publishes its limits per 5-minute window, not per second: Sandbox 100 requests, Production 2,000, and 100
 * for certain sensitive endpoints in Production (docs.rapyd.net/en/request-rate-limits.html, read 2026-12-14). The
 * budget here is a sliding window with headroom below that limit, and two priority classes:
 *
 * - `payout`: the event-driven dispatcher, the one create call, webhook-triggered authoritative reads and the sandbox
 *   completion call. It may use the whole budget and waits (bounded) for room.
 * - `background`: the periodic recovery worker and the liquidity refresh. It never takes the last `reserve` slots and
 *   never waits: without room it is refused and simply runs again on the next pass.
 *
 * A 429 pauses every class: for Retry-After when the provider sends it, otherwise exponential backoff with full
 * jitter (capped). A refused acquisition throws RapydError("unavailable") before anything is sent, which every caller
 * already treats as "try later". The create call is never refused once its fence has committed: `reserveCreate`
 * takes its slot before the fence (payouts.ts), and the transport then lets exactly that one create through.
 */

export type ProviderPriority = "payout" | "background";

/**
 * A request budget shared by every instance that calls the same provider account (M6.5). The in-process window alone
 * let N instances spend N budgets against one provider quota.
 */
export interface SharedBudgetStore {
  /** Takes one slot when the shared window has room for `limit` and no pause is in force; else ms until there may be room. */
  take(priority: ProviderPriority, limit: number, windowMs: number): Promise<number>;
  /** Records a provider answer: a 429 pauses every instance for `pauseMs`; anything else clears the 429 streak. */
  observe(status: number, pauseMs: number | null): Promise<void>;
}

/**
 * PostgreSQL implementation (migration 019): slots in v2_provider_request_slots, the pause in v2_provider_budget_state,
 * each decision under a transaction-scoped advisory lock on (provider, environment) and timed by the database clock, so
 * instances with skewed clocks still count one window.
 */
export class PgSharedBudget implements SharedBudgetStore {
  readonly #pool: Pool;
  readonly #provider: "rapyd";
  readonly #environment: "SANDBOX" | "PRODUCTION";
  readonly #instanceId: string;

  constructor(pool: Pool, provider: "rapyd", environment: "SANDBOX" | "PRODUCTION", instanceId: string) {
    this.#pool = pool;
    this.#provider = provider;
    this.#environment = environment;
    this.#instanceId = instanceId.slice(0, 64);
  }

  async take(priority: ProviderPriority, limit: number, windowMs: number): Promise<number> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`v2-provider-budget:${this.#provider}:${this.#environment}`]);
      const key = [this.#provider, this.#environment];
      await client.query(`DELETE FROM v2_provider_request_slots WHERE provider = $1 AND environment = $2 AND taken_at <= clock_timestamp() - make_interval(secs => $3::float8 / 1000)`,
        [...key, windowMs]);
      const state = (await client.query<{ pause_ms: string | null; used: string }>(
        `SELECT GREATEST(0, EXTRACT(EPOCH FROM (s.paused_until - clock_timestamp())) * 1000)::bigint::text AS pause_ms,
                (SELECT count(*) FROM v2_provider_request_slots WHERE provider = $1 AND environment = $2)::text AS used
           FROM (SELECT 1) one LEFT JOIN v2_provider_budget_state s ON s.provider = $1 AND s.environment = $2`, key)).rows[0]!;
      const pause = Number(state.pause_ms ?? "0");
      const used = Number(state.used);
      if (pause > 0) {
        await client.query("COMMIT");
        return pause;
      }
      if (used < limit) {
        await client.query(`INSERT INTO v2_provider_request_slots (provider, environment, priority, taken_at, instance_id) VALUES ($1, $2, $3, clock_timestamp(), $4)`,
          [...key, priority, this.#instanceId]);
        await client.query("COMMIT");
        return 0;
      }
      // Room opens when enough of the oldest slots leave the window.
      const oldest = (await client.query<{ wait_ms: string }>(
        `SELECT GREATEST(1, EXTRACT(EPOCH FROM (taken_at + make_interval(secs => $3::float8 / 1000) - clock_timestamp())) * 1000)::bigint::text AS wait_ms
           FROM v2_provider_request_slots WHERE provider = $1 AND environment = $2 ORDER BY taken_at, slot_id OFFSET $4 LIMIT 1`,
        [...key, windowMs, used - limit])).rows[0];
      await client.query("COMMIT");
      return Number(oldest?.wait_ms ?? "1");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async observe(status: number, pauseMs: number | null): Promise<void> {
    if (status === 429 && pauseMs !== null) {
      await this.#pool.query(
        `INSERT INTO v2_provider_budget_state (provider, environment, paused_until, consecutive_429, updated_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3::float8 / 1000), 1, clock_timestamp())
         ON CONFLICT (provider, environment) DO UPDATE
           SET paused_until = GREATEST(COALESCE(v2_provider_budget_state.paused_until, EXCLUDED.paused_until), EXCLUDED.paused_until),
               consecutive_429 = v2_provider_budget_state.consecutive_429 + 1, updated_at = EXCLUDED.updated_at`,
        [this.#provider, this.#environment, pauseMs]);
      return;
    }
    await this.#pool.query(`UPDATE v2_provider_budget_state SET consecutive_429 = 0, updated_at = clock_timestamp() WHERE provider = $1 AND environment = $2 AND consecutive_429 <> 0`,
      [this.#provider, this.#environment]);
  }
}

export type RateLimitOptions = {
  /** Requests allowed per window. Default 90 (Rapyd Sandbox publishes 100 per 5 minutes). */
  budget?: number;
  /** Window length. Default 300,000 ms. */
  windowMs?: number;
  /** Slots only the payout class may use. Default 30. */
  reserve?: number;
  /** Longest a payout-class call waits for room. Default 10,000 ms. */
  maxWaitMs?: number;
  /** Backoff after a 429 without Retry-After: base and cap. Defaults 1,000 ms and 60,000 ms. */
  backoffBaseMs?: number;
  backoffCapMs?: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

export type RateLimitStats = {
  used: number; budget: number; reserve: number; pausedForMs: number; refused: number; waitedMs: number; rateLimited: number;
};

export class ProviderRateLimiter {
  readonly budget: number;
  readonly windowMs: number;
  readonly reserve: number;
  readonly maxWaitMs: number;
  readonly #backoffBaseMs: number;
  readonly #backoffCapMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly #stamps: number[] = [];
  readonly #priority = new AsyncLocalStorage<ProviderPriority>();
  #shared: SharedBudgetStore | null = null;
  #pausedUntil = -Infinity;
  #consecutive429 = 0;
  #reservedCreates = 0;
  #refused = 0;
  #waitedMs = 0;
  #rateLimited = 0;

  constructor(options: RateLimitOptions = {}) {
    this.budget = options.budget ?? 90;
    this.windowMs = options.windowMs ?? 300_000;
    this.reserve = Math.min(options.reserve ?? 30, this.budget - 1);
    this.maxWaitMs = options.maxWaitMs ?? 10_000;
    this.#backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.#backoffCapMs = options.backoffCapMs ?? 60_000;
    this.#now = options.nowMs ?? (() => performance.now());
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = options.random ?? Math.random;
    if (!(this.budget > 0) || !(this.windowMs > 0)) throw new Error("rate limit budget and window must be positive");
  }

  /** Counts every slot in a budget shared with the other instances from now on (server start, after migrations). */
  useShared(store: SharedBudgetStore): void {
    this.#shared = store;
  }

  /** Runs `fn` with every provider call inside it counted in `priority`. */
  withPriority<T>(priority: ProviderPriority, fn: () => Promise<T>): Promise<T> {
    return this.#priority.run(priority, fn);
  }

  /** The priority of the calling context (payout unless set). */
  get priority(): ProviderPriority {
    return this.#priority.getStore() ?? "payout";
  }

  #prune(now: number): void {
    while (this.#stamps.length > 0 && now - this.#stamps[0]! >= this.windowMs) this.#stamps.shift();
  }

  /** Milliseconds until a call of this priority could run now (0 = now; Infinity = background refused). */
  #delay(priority: ProviderPriority, now: number): number {
    this.#prune(now);
    const pause = Math.max(0, this.#pausedUntil - now);
    const limit = priority === "payout" ? this.budget : this.budget - this.reserve;
    if (this.#stamps.length < limit) return pause;
    // Room opens when enough of the oldest stamps leave the window.
    const oldest = this.#stamps[this.#stamps.length - limit]!;
    return Math.max(pause, oldest + this.windowMs - now);
  }

  /**
   * Takes one slot for a provider call, waiting (payout class, bounded) or refusing (background, or past maxWaitMs).
   *
   * Errors:
   *   RapydError("unavailable", code PROVIDER_RATE_LIMITED) - No room; nothing was sent.
   */
  async acquire(priority: ProviderPriority = this.priority, maxWaitMs = priority === "payout" ? this.maxWaitMs : 0): Promise<number> {
    const started = this.#now();
    for (;;) {
      const now = this.#now();
      let delay = this.#delay(priority, now);
      if (delay === 0 && this.#shared !== null) {
        // The local window is a fast pre-check; the shared window across instances decides.
        delay = await this.#shared.take(priority, priority === "payout" ? this.budget : this.budget - this.reserve, this.windowMs);
      }
      if (delay === 0) {
        this.#stamps.push(now);
        const waited = now - started;
        this.#waitedMs += waited;
        return waited;
      }
      if (now - started + delay > maxWaitMs) {
        this.#refused += 1;
        throw new RapydError("unavailable", "Provider request budget exhausted; nothing was sent", "PROVIDER_RATE_LIMITED");
      }
      await this.#sleep(Math.min(delay, 1_000));
    }
  }

  /** Takes the create call's slot before its fence commits; the transport then passes that one create without waiting. */
  async reserveCreate(maxWaitMs = this.maxWaitMs): Promise<number> {
    const waited = await this.acquire("payout", maxWaitMs);
    this.#reservedCreates += 1;
    return waited;
  }

  /** Consumes a reserved create slot, if any. */
  takeReservedCreate(): boolean {
    if (this.#reservedCreates === 0) return false;
    this.#reservedCreates -= 1;
    return true;
  }

  /** Records the provider's answer: a 429 pauses every class; anything else resets the backoff. */
  observe(status: number, retryAfter: string | null): void {
    if (status !== 429) {
      if (this.#consecutive429 !== 0) void this.#shared?.observe(status, null).catch(() => undefined);
      this.#consecutive429 = 0;
      return;
    }
    this.#rateLimited += 1;
    this.#consecutive429 += 1;
    const now = this.#now();
    const seconds = retryAfter !== null && /^\d{1,5}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1000 : null;
    const dated = seconds === null && retryAfter !== null && Number.isFinite(Date.parse(retryAfter)) ? Math.max(0, Date.parse(retryAfter) - Date.now()) : null;
    const backoff = this.#random() * Math.min(this.#backoffCapMs, this.#backoffBaseMs * 2 ** (this.#consecutive429 - 1));
    const pauseMs = Math.min(seconds ?? dated ?? backoff, this.#backoffCapMs * 5);
    this.#pausedUntil = Math.max(this.#pausedUntil, now + pauseMs);
    // Every instance pauses, not only this one. A failure to record it costs only the shared pause, never a send.
    void this.#shared?.observe(status, pauseMs).catch(() => undefined);
  }

  stats(): RateLimitStats {
    const now = this.#now();
    this.#prune(now);
    return { used: this.#stamps.length, budget: this.budget, reserve: this.reserve, pausedForMs: Math.max(0, this.#pausedUntil - now),
      refused: this.#refused, waitedMs: this.#waitedMs, rateLimited: this.#rateLimited };
  }
}

/** Whether a request is the payout create call (POST /v1/payouts exactly). */
export function isCreateCall(url: string, method: string): boolean {
  return method.toUpperCase() === "POST" && new URL(url).pathname === "/v1/payouts";
}

/**
 * Wraps the provider transport: every call takes a slot first (the create uses the one reserved before its fence)
 * and every answer is observed for 429 and Retry-After. The response itself is returned unchanged, so the existing
 * classification decides what a 429 means (a create stays SUBMITTED and is only ever looked up, never re-sent).
 *
 * Inputs:
 *   limiter - The shared limiter.
 *   transport - The underlying fetch.
 *
 * Returns:
 *   A fetch with the same signature.
 *
 * Errors:
 *   RapydError PROVIDER_RATE_LIMITED - No room for a non-create call; nothing was sent.
 */
export function rateLimitedTransport(limiter: ProviderRateLimiter, transport: typeof fetch = fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
    // A fenced create always goes out: it either used its reserved slot or waits without a deadline.
    if (isCreateCall(url, method)) {
      if (!limiter.takeReservedCreate()) await limiter.acquire("payout", Number.POSITIVE_INFINITY);
    } else {
      await limiter.acquire();
    }
    const response = await transport(input, init);
    limiter.observe(response.status, response.headers.get("retry-after"));
    return response;
  }) as typeof fetch;
}

/**
 * Reads the limiter settings from the environment.
 *
 * Inputs:
 *   env - V2_RAPYD_RATE_BUDGET, V2_RAPYD_RATE_WINDOW_MS, V2_RAPYD_RATE_RESERVE (all optional).
 *
 * Returns:
 *   Options.
 *
 * Errors:
 *   Error - A value that is not a positive integer.
 */
export function rateLimitOptionsFrom(env: NodeJS.ProcessEnv): RateLimitOptions {
  const read = (name: string): number | undefined => {
    const raw = (env[name] ?? "").trim();
    if (raw === "") return undefined;
    if (!/^[1-9]\d{0,8}$/.test(raw)) throw new Error(`${name} must be a positive integer`);
    return Number(raw);
  };
  return { budget: read("V2_RAPYD_RATE_BUDGET"), windowMs: read("V2_RAPYD_RATE_WINDOW_MS"), reserve: read("V2_RAPYD_RATE_RESERVE") };
}
