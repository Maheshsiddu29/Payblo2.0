import { isIP } from "node:net";

/**
 * Reads the client address from an ingress known to replace incoming values.
 * Inputs:
 *   headers - Incoming request headers.
 *   env - Server runtime settings selecting the trusted ingress.
 *
 * Returns:
 *   A bare IP literal or undefined to let the API use the TCP peer.
 *
 * Errors:
 *   None.
 */
export function trustedClientIp(headers: Headers, env: Record<string, string | undefined>): string | undefined {
  const source = env.PAYBLO_V2_CLIENT_IP_SOURCE;
  const value = source === "northflank"
    ? headers.get("x-envoy-external-address")
    : source === undefined && env.VERCEL === "1" ? headers.get("x-vercel-forwarded-for") : null;
  return value && !value.includes("%") && isIP(value) !== 0 ? value : undefined;
}

const UUID = "[0-9a-f-]{36}";
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
/** Status reads that may be held until their version changes (backend PERF-01 B3). */
export const LONG_POLL = new RegExp(`^(payment-intents/${UUID}|payment-requests/by-reference/${BASE58}{32,44}/status|merchant/invoices/${UUID})$`);
/** The longest hold the web app asks for; the API allows 25 s. */
const MAX_WAIT_MS = 20_000;

/**
 * Whether the proxy forwards holds. PAYBLO_V2_LONG_POLL=off turns every held read into a plain read, which the web
 * app detects (an unchanged answer at once) and answers by reading at intervals: an operator switch for the Hobby
 * function budget that needs no frontend change. Any other value, or none, leaves holds on.
 * Inputs: setting - PAYBLO_V2_LONG_POLL. Returns: Enabled or not. Errors: None.
 */
export function longPollEnabled(setting: string | undefined): boolean {
  return setting?.trim().toLowerCase() !== "off";
}

/**
 * The long-poll parameters of a status read, or null when absent or malformed (then the read is a plain read).
 * Only these two bounded values are ever forwarded upstream.
 * Inputs: params - Query parameters. Returns: Bounded parameters or null. Errors: None.
 */
export function longPollOf(params: URLSearchParams, setting: string | undefined = undefined): { afterVersion: number; waitMs: number } | null {
  if (!longPollEnabled(setting)) return null;
  const after = params.get("afterVersion"), wait = params.get("waitMs");
  if (after === null || wait === null || !/^\d{1,9}$/.test(after) || !/^\d{1,5}$/.test(wait)) return null;
  return { afterVersion: Number(after), waitMs: Math.min(Number(wait), MAX_WAIT_MS) };
}
