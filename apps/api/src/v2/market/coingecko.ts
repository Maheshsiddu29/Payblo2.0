import {
  type Cluster,
  type DecimalString,
  type IsoTimestamp,
  type ReferencePrice,
  CLUSTER_PROFILES,
  MARKET_DATA_MAX_AGE_SECONDS,
  WRAPPED_SOL_MINT,
  parseDecimalString,
} from "@payblo/shared/v2";

/**
 * CoinGecko reference prices for Smart Funding comparisons and the USD
 * invoice guard. CoinGecko never sets an execution amount or bound.
 *
 * Every request passes, in order: the cache, request coalescing, the daily
 * request budget, the per-minute rate limit, then fetch with a timeout. The
 * API key is sent only in the documented header, never in a URL or a log.
 * Retries are bounded: HTTP 429 (Retry-After honoured up to a cap), 408, 5xx,
 * timeouts and network errors are retried with full jitter; 401/403 and
 * other 4xx are not. Any failure yields no price, never a guessed one.
 */

/** CoinGecko asset ids Payblo values. */
export const ASSET_KEYS = { USDC: "usd-coin", SOL: "solana" } as const;

/**
 * Exact mint-to-market mapping per cluster. A mint not listed has no
 * reference price. Devnet USDC is a test token with no market of its own; it
 * is valued at the USDC reference price, and devnet figures are labelled as
 * test-network values by the clients.
 */
export const MARKET_ASSETS: Readonly<Record<Cluster, Readonly<Record<string, { assetKey: string; symbol: string }>>>> = {
  "solana-devnet": {
    [CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint]: { assetKey: ASSET_KEYS.USDC, symbol: "USDC" },
    [WRAPPED_SOL_MINT]: { assetKey: ASSET_KEYS.SOL, symbol: "SOL" },
  },
  "solana-mainnet": {
    [CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint]: { assetKey: ASSET_KEYS.USDC, symbol: "USDC" },
    [WRAPPED_SOL_MINT]: { assetKey: ASSET_KEYS.SOL, symbol: "SOL" },
  },
};

/**
 * The CoinGecko asset id for a mint on a cluster.
 *
 * Inputs:
 *   cluster - Cluster.
 *   mint - Mint address.
 *
 * Returns:
 *   The asset id, or null for an unmapped mint.
 *
 * Errors: None.
 */
export function marketKeyForMint(cluster: Cluster, mint: string): string | null {
  return MARKET_ASSETS[cluster][mint]?.assetKey ?? null;
}

export interface PriceSource {
  /**
   * Reads reference prices by CoinGecko asset id.
   *
   * Inputs:
   *   keys - Asset ids.
   *   now - Quote time, used to mark stale prices.
   *
   * Returns:
   *   A price per key CoinGecko returned. Missing keys are absent, never guessed.
   *
   * Errors: None: an outage returns an empty map.
   */
  read(keys: readonly string[], now: Date): Promise<Map<string, ReferencePrice>>;
}

/** An API key that cannot be printed by accident. */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The only way to read the value. Used solely where the header is built. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }
}

/**
 * Removes a key value, and anything shaped like a CoinGecko key parameter,
 * from text before it is logged.
 *
 * Inputs:
 *   text - Text.
 *   secret - Key, or null.
 *
 * Returns:
 *   Redacted text.
 *
 * Errors: None.
 */
export function redact(text: string, secret: Secret | null): string {
  let result = text.replace(/(x_cg_(?:pro|demo)_api_key=)[^&\s]+/gi, "$1[redacted]").replace(/CG-[A-Za-z0-9]{10,}/g, "[redacted]");
  if (secret !== null && secret.reveal().length > 0) result = result.split(secret.reveal()).join("[redacted]");
  return result;
}

export type CoinGeckoPlan = "pro" | "demo" | "public";

export type CoinGeckoConfig = {
  plan: CoinGeckoPlan;
  apiKey: Secret | null;
  timeoutMs: number;
  /** Attempts per request, including the first. */
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  /** A Retry-After longer than this is not waited for: the request fails instead. */
  maxRetryAfterMs: number;
  requestsPerMinute: number;
  /** Requests per UTC day, counting attempts. */
  dailyBudget: number;
  /** How long a fetched price is served from cache. */
  cacheTtlMs: number;
  /** Observations older than this are stale. */
  maxAgeSeconds: number;
  /** Observations dated further than this in the future are not trusted. */
  maxFutureSkewMs: number;
};

/**
 * Builds the client configuration from the environment. Without a key the
 * public API is used with conservative limits.
 *
 * Inputs:
 *   env - Environment: COINGECKO_API_KEY, COINGECKO_API_PLAN (pro or demo),
 *   COINGECKO_REQUESTS_PER_MINUTE, COINGECKO_DAILY_BUDGET.
 *
 * Returns:
 *   The configuration.
 *
 * Errors:
 *   Error - If a key is set without a valid plan.
 */
export function loadCoinGeckoConfig(env: NodeJS.ProcessEnv): CoinGeckoConfig {
  const key = (env.COINGECKO_API_KEY ?? "").trim();
  const planText = (env.COINGECKO_API_PLAN ?? "").trim();
  if (key.length > 0 && planText !== "pro" && planText !== "demo") {
    throw new Error("COINGECKO_API_PLAN must be pro or demo when COINGECKO_API_KEY is set");
  }
  const plan: CoinGeckoPlan = key.length === 0 ? "public" : planText as CoinGeckoPlan;
  const defaultRate = plan === "pro" ? 250 : plan === "demo" ? 30 : 10;
  return {
    plan,
    apiKey: key.length === 0 ? null : new Secret(key),
    timeoutMs: 3_000,
    maxAttempts: 3,
    backoffBaseMs: 250,
    backoffCapMs: 2_000,
    maxRetryAfterMs: 5_000,
    requestsPerMinute: Number(env.COINGECKO_REQUESTS_PER_MINUTE ?? defaultRate),
    dailyBudget: Number(env.COINGECKO_DAILY_BUDGET ?? (plan === "pro" ? 20_000 : 2_000)),
    cacheTtlMs: 20_000,
    maxAgeSeconds: MARKET_DATA_MAX_AGE_SECONDS,
    maxFutureSkewMs: 30_000,
  };
}

/**
 * Converts a JSON number price to a canonical decimal string without an exponent.
 *
 * Inputs:
 *   value - Price as parsed by JSON.
 *
 * Returns:
 *   The decimal, or null when not a positive finite number.
 *
 * Errors: None.
 */
export function priceToDecimal(value: unknown): DecimalString | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  let text = value.toString();
  if (/e/i.test(text)) text = value.toFixed(18);
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  try {
    return parseDecimalString(text, "price");
  } catch {
    return null;
  }
}

/**
 * Parses Retry-After (seconds or HTTP date) into milliseconds.
 *
 * Inputs:
 *   value - Header value or null.
 *   nowMs - Current time.
 *
 * Returns:
 *   Milliseconds, or null when absent or unreadable.
 *
 * Errors: None.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

export type ClientDeps = {
  fetch: typeof fetch;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: (event: { level: "info" | "warn" | "error"; event: string; [key: string]: unknown }) => void;
};

/** Health counters, for readiness and operations. Never contains the key. */
export type CoinGeckoHealth = {
  plan: CoinGeckoPlan;
  requestsToday: number;
  dailyBudget: number;
  lastSuccessAt: string | null;
  lastFailure: { at: string; kind: string } | null;
};

type Observation = { usd: DecimalString; observedAtMs: number; fetchedAtMs: number; cachedUntilMs: number };

/** One failed attempt, classified for the retry policy. */
class RequestFailure extends Error {
  readonly kind: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(kind: string, retryable: boolean, retryAfterMs: number | null = null) {
    super(kind);
    this.kind = kind;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The production CoinGecko client. */
export class CoinGeckoClient implements PriceSource {
  readonly #config: CoinGeckoConfig;
  readonly #deps: ClientDeps;
  readonly #cache = new Map<string, Observation>();
  readonly #inflight = new Map<string, Promise<Map<string, Observation>>>();
  #minuteWindowStart = 0;
  #minuteCount = 0;
  #day = "";
  #dayCount = 0;
  #lastSuccessAt: number | null = null;
  #lastFailure: { at: number; kind: string } | null = null;

  constructor(config: CoinGeckoConfig, deps: Partial<ClientDeps> = {}) {
    this.#config = config;
    this.#deps = {
      fetch: deps.fetch ?? fetch,
      nowMs: deps.nowMs ?? Date.now,
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      random: deps.random ?? Math.random,
      log: deps.log ?? (() => undefined),
    };
  }

  /**
   * Current counters.
   *
   * Inputs: none.
   *
   * Returns:
   *   Plan, request counts and last success and failure.
   *
   * Errors: None.
   */
  health(): CoinGeckoHealth {
    return {
      plan: this.#config.plan,
      requestsToday: this.#dayCount,
      dailyBudget: this.#config.dailyBudget,
      lastSuccessAt: this.#lastSuccessAt === null ? null : new Date(this.#lastSuccessAt).toISOString(),
      lastFailure: this.#lastFailure === null ? null : { at: new Date(this.#lastFailure.at).toISOString(), kind: this.#lastFailure.kind },
    };
  }

  async read(keys: readonly string[], now: Date): Promise<Map<string, ReferencePrice>> {
    const unique = [...new Set(keys)].sort();
    const nowMs = this.#deps.nowMs();
    const missing = unique.filter((key) => (this.#cache.get(key)?.cachedUntilMs ?? 0) <= nowMs);
    if (missing.length > 0) {
      try {
        const fetched = await this.#coalesced(`simple:${missing.join(",")}`, () => this.#fetchSimple(missing));
        for (const [key, observation] of fetched) this.#cache.set(key, observation);
      } catch {
        // Logged already. Older cached observations are still returned below, marked stale by age.
      }
    }
    return this.#collect(unique, now);
  }

  /**
   * Reads mainnet token prices by mint, for eligible assets CoinGecko lists
   * by contract address. Unknown mints are absent.
   *
   * Inputs:
   *   mints - Mint addresses.
   *   now - Quote time.
   *
   * Returns:
   *   Price per mint, keyed by `solana:<mint>`.
   *
   * Errors: None.
   */
  async readTokenPrices(mints: readonly string[], now: Date): Promise<Map<string, ReferencePrice>> {
    const keys = [...new Set(mints)].sort().map((mint) => `solana:${mint}`);
    const nowMs = this.#deps.nowMs();
    const missing = keys.filter((key) => (this.#cache.get(key)?.cachedUntilMs ?? 0) <= nowMs).map((key) => key.slice(7));
    if (missing.length > 0) {
      try {
        const fetched = await this.#coalesced(`token:${missing.join(",")}`, () => this.#fetchTokenPrices(missing));
        for (const [key, observation] of fetched) this.#cache.set(key, observation);
      } catch {
        // Logged already.
      }
    }
    return this.#collect(keys, now);
  }

  #collect(keys: string[], now: Date): Map<string, ReferencePrice> {
    const prices = new Map<string, ReferencePrice>();
    for (const key of keys) {
      const observation = this.#cache.get(key);
      if (observation !== undefined) prices.set(key, this.#toReference(key, observation, now));
    }
    return prices;
  }

  #toReference(key: string, observation: Observation, now: Date): ReferencePrice {
    const age = now.getTime() - observation.observedAtMs;
    const stale = age > this.#config.maxAgeSeconds * 1000 || age < -this.#config.maxFutureSkewMs;
    const mint = key.startsWith("solana:") ? key.slice(7) : key === ASSET_KEYS.SOL ? WRAPPED_SOL_MINT : null;
    return {
      source: "coingecko",
      assetKey: key,
      mint: mint as ReferencePrice["mint"],
      usdPrice: observation.usd,
      observedAt: new Date(observation.observedAtMs).toISOString() as IsoTimestamp,
      fetchedAt: new Date(observation.fetchedAtMs).toISOString() as IsoTimestamp,
      stale,
    };
  }

  #coalesced(id: string, work: () => Promise<Map<string, Observation>>): Promise<Map<string, Observation>> {
    const existing = this.#inflight.get(id);
    if (existing !== undefined) return existing;
    const promise = work().finally(() => this.#inflight.delete(id));
    this.#inflight.set(id, promise);
    return promise;
  }

  #base(): string {
    return this.#config.plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  }

  async #fetchSimple(keys: string[]): Promise<Map<string, Observation>> {
    const path = `/simple/price?ids=${encodeURIComponent(keys.join(","))}&vs_currencies=usd&include_last_updated_at=true&precision=full`;
    return this.#observations(await this.#get(path, "simple/price"), keys, (key) => key);
  }

  async #fetchTokenPrices(mints: string[]): Promise<Map<string, Observation>> {
    const path = `/simple/token_price/solana?contract_addresses=${encodeURIComponent(mints.join(","))}&vs_currencies=usd&include_last_updated_at=true&precision=full`;
    return this.#observations(await this.#get(path, "simple/token_price"), mints, (mint) => `solana:${mint}`);
  }

  #observations(body: unknown, ids: string[], keyOf: (id: string) => string): Map<string, Observation> {
    const result = new Map<string, Observation>();
    if (typeof body !== "object" || body === null) return result;
    const fetchedAtMs = this.#deps.nowMs();
    for (const id of ids) {
      const entry = (body as Record<string, { usd?: unknown; last_updated_at?: unknown } | undefined>)[id];
      const usd = priceToDecimal(entry?.usd);
      const updated = entry?.last_updated_at;
      if (usd === null || typeof updated !== "number" || !Number.isSafeInteger(updated) || updated <= 0) continue;
      result.set(keyOf(id), { usd, observedAtMs: updated * 1000, fetchedAtMs, cachedUntilMs: fetchedAtMs + this.#config.cacheTtlMs });
    }
    return result;
  }

  #takeBudget(): void {
    const nowMs = this.#deps.nowMs();
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== this.#day) {
      this.#day = day;
      this.#dayCount = 0;
    }
    if (this.#dayCount >= this.#config.dailyBudget) throw new RequestFailure("BUDGET_EXHAUSTED", false);
    if (nowMs - this.#minuteWindowStart >= 60_000) {
      this.#minuteWindowStart = nowMs;
      this.#minuteCount = 0;
    }
    // A payment never waits on the market-data rate limit: it proceeds without a reference price.
    if (this.#minuteCount >= this.#config.requestsPerMinute) throw new RequestFailure("RATE_LIMITED_LOCALLY", false);
    this.#minuteCount += 1;
    this.#dayCount += 1;
  }

  async #get(path: string, endpoint: string): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        this.#takeBudget();
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The timer wins even if a fetch implementation ignores the abort signal.
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new RequestFailure("TIMEOUT", true));
          }, this.#config.timeoutMs);
        });
        let response: Response;
        try {
          const headers: Record<string, string> = { accept: "application/json" };
          if (this.#config.apiKey !== null) {
            headers[this.#config.plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = this.#config.apiKey.reveal();
          }
          response = await Promise.race([this.#deps.fetch(`${this.#base()}${path}`, { headers, signal: controller.signal }), timeout]);
        } catch (error) {
          if (error instanceof RequestFailure) throw error;
          throw new RequestFailure(controller.signal.aborted ? "TIMEOUT" : "NETWORK", true);
        } finally {
          clearTimeout(timer);
        }
        if (response.status === 401 || response.status === 403) throw new RequestFailure("AUTH", false);
        if (response.status === 429) {
          throw new RequestFailure("RATE_LIMITED", true, parseRetryAfter(response.headers.get("retry-after"), this.#deps.nowMs()));
        }
        if (response.status === 408 || response.status >= 500) throw new RequestFailure(`HTTP_${response.status}`, true);
        if (!response.ok) throw new RequestFailure(`HTTP_${response.status}`, false);
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new RequestFailure("MALFORMED_BODY", false);
        }
        this.#lastSuccessAt = this.#deps.nowMs();
        this.#deps.log({ level: "info", event: "coingecko.success", endpoint, attempt });
        return body;
      } catch (error) {
        const failure = error instanceof RequestFailure ? error : new RequestFailure("UNEXPECTED", false);
        this.#lastFailure = { at: this.#deps.nowMs(), kind: failure.kind };
        this.#deps.log({ level: failure.retryable ? "warn" : "error", event: "coingecko.failure", endpoint, attempt,
          kind: failure.kind, message: redact(String((error as Error)?.message ?? error), this.#config.apiKey) });
        if (!failure.retryable || attempt >= this.#config.maxAttempts) throw failure;
        if (failure.retryAfterMs !== null && failure.retryAfterMs > this.#config.maxRetryAfterMs) throw failure;
        const backoff = this.#deps.random() * Math.min(this.#config.backoffCapMs, this.#config.backoffBaseMs * 2 ** (attempt - 1));
        await this.#deps.sleep(Math.max(backoff, failure.retryAfterMs ?? 0));
      }
    }
  }
}

/**
 * Creates the production price source.
 *
 * Inputs:
 *   config - Client configuration.
 *   deps - Optional injected dependencies.
 *
 * Returns:
 *   The client.
 *
 * Errors: None.
 */
export function createCoinGeckoSource(config: CoinGeckoConfig, deps: Partial<ClientDeps> = {}): CoinGeckoClient {
  return new CoinGeckoClient(config, deps);
}
