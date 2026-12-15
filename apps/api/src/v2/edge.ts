import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Edge protection for the v2 API when it is reachable on a public address.
 *
 * Proxy token: browsers talk only to the web app, whose server-side proxy
 * calls this API. When a proxy token is configured, every /v2 request other
 * than the health probes must carry it in `X-Payblo-Proxy-Token`; anything
 * else is refused before any handler runs. The token is compared in
 * constant time and never logged.
 *
 * Rate limits: fixed one-minute windows per client and route group, held in
 * memory (one instance). The client is the address the proxy reports in
 * `X-Payblo-Client-IP` when the proxy token is valid, otherwise the TCP peer.
 */

export const PROXY_TOKEN_HEADER = "x-payblo-proxy-token";
export const CLIENT_IP_HEADER = "x-payblo-client-ip";

export type RateLimits = {
  /** Sign-in challenges and sessions per client per minute. */
  authPerMinute: number;
  /** Public reads without a session (link resolution, status by reference) per client per minute. */
  publicPerMinute: number;
  /** Every other request per client per minute. */
  generalPerMinute: number;
};

export const DEFAULT_RATE_LIMITS: RateLimits = { authPerMinute: 20, publicPerMinute: 120, generalPerMinute: 600 };

/**
 * Digest of a token, so comparisons run on equal-length buffers.
 *
 * Inputs:
 *   value - Token text.
 *
 * Returns:
 *   SHA-256 digest.
 *
 * Errors: None.
 */
function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Builds a constant-time checker for the proxy token.
 *
 * Inputs:
 *   token - Configured token, or null when the check is off.
 *
 * Returns:
 *   A function that is true when the header matches (always true when off).
 *
 * Errors:
 *   Error - If a configured token is shorter than 32 characters.
 */
export function proxyTokenChecker(token: string | null): (header: string | string[] | undefined) => boolean {
  if (token === null) return () => true;
  if (token.length < 32) throw new Error("V2_PROXY_TOKEN must be at least 32 characters");
  const expected = digest(token);
  return (header) => typeof header === "string" && timingSafeEqual(digest(header), expected);
}

/**
 * Route group of a request path for rate limiting.
 *
 * Inputs:
 *   method - HTTP method.
 *   path - Path without query.
 *
 * Returns:
 *   auth, public or general.
 *
 * Errors: None.
 */
export function routeGroup(method: string, path: string): keyof RateLimits {
  if (path.startsWith("/v2/auth/challenges") || (method === "POST" && (path === "/v2/auth/sessions" || path === "/v2/merchant/sessions" ||
      path === "/v2/merchant/wallet-challenges" || path === "/v2/merchant/wallet-sessions"))) return "authPerMinute";
  if (path === "/v2/payment-links/resolve" || path === "/v2/payment-codes/resolve" || /^\/v2\/payment-requests\/by-reference\/[^/]+\/status$/u.test(path)) return "publicPerMinute";
  return "generalPerMinute";
}

/** Fixed-window counters per client and group, with a bounded table. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly limits: RateLimits;
  private readonly maxKeys: number;

  constructor(limits: RateLimits = DEFAULT_RATE_LIMITS, maxKeys = 50_000) {
    this.limits = limits;
    this.maxKeys = maxKeys;
  }

  /**
   * Counts one request and reports whether it is allowed.
   *
   * Inputs:
   *   client - Client address.
   *   group - Route group.
   *   nowMs - Current time in milliseconds.
   *
   * Returns:
   *   True when the request is within its limit.
   *
   * Errors: None.
   */
  allow(client: string, group: keyof RateLimits, nowMs: number): boolean {
    const key = `${group}:${client}`;
    const window = this.windows.get(key);
    if (window === undefined || nowMs - window.start >= 60_000) {
      if (window === undefined && this.windows.size >= this.maxKeys) this.prune(nowMs);
      if (this.windows.size >= this.maxKeys) return false;
      this.windows.set(key, { start: nowMs, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= this.limits[group];
  }

  /**
   * Drops windows that have ended.
   *
   * Inputs:
   *   nowMs - Current time in milliseconds.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  private prune(nowMs: number): void {
    for (const [key, window] of this.windows) if (nowMs - window.start >= 60_000) this.windows.delete(key);
  }
}
