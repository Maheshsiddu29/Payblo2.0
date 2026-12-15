import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import {
  type PaymentCode,
  type PaymentCodeResolution,
  type ResolvePaymentCodeRequest,
  PAYMENT_CODE_LENGTH,
  PAYMENT_CODE_POLICY,
  buildCheckoutUrl,
} from "@payblo/shared/v2";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, newId } from "./context.ts";
import { type RequestRow, merchantStatus, publicStatusOf } from "./requests.ts";
import { payoutExecutionOf } from "./settlement/status.ts";

/**
 * Six-digit payment codes: allocation inside invoice creation, the
 * failed-guess guard, and resolution to the invoice's checkout link.
 *
 * A code is a lookup shortcut, never a credential: resolving one creates no
 * intent, reservation, quote or attempt, and reveals only the public status
 * that anyone holding the checkout link already sees. The code is never
 * logged, never put in a URL and never echoed in an error.
 */

/** Source of candidate codes, 0..999999. Tests replace it to force collisions. */
export type CodeSource = () => number;

/** Cryptographically random code source. */
export const randomCodeSource: CodeSource = () => randomInt(0, PAYMENT_CODE_POLICY.space);

/** Single uniform message for every miss, so a miss reveals nothing. */
const NOT_FOUND_MESSAGE = "No open invoice has this code. Check the code with the merchant.";

/**
 * Allocates a code for a new single-use request, inside the transaction that
 * creates it. A colliding draw is retried with a fresh random code; a code
 * whose holder is past its quarantine is retired and reused.
 *
 * Inputs:
 *   client - The invoice-creating transaction.
 *   row - The new request (SINGLE_USE, with an expiry).
 *   now - Creation time.
 *   source - Candidate source.
 *
 * Returns:
 *   The allocated code.
 *
 * Errors:
 *   V2Error PAYMENT_CODE_UNAVAILABLE - Capacity reached or every draw collided; the caller's transaction must roll back.
 */
export async function allocatePaymentCode(client: PoolClient, row: RequestRow, now: Date, source: CodeSource): Promise<PaymentCode> {
  if (row.expires_at === null) throw new Error("allocatePaymentCode needs a request with an expiry");
  const live = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM v2_payment_codes WHERE retired_at IS NULL AND expires_at > $1`, [now]);
  if (Number(live.rows[0]!.n) >= PAYMENT_CODE_POLICY.maxLiveCodes) {
    throw new V2Error("PAYMENT_CODE_UNAVAILABLE", "Payblo cannot issue a payment code right now. Try again shortly.");
  }
  const reusableAfter = new Date(row.expires_at.getTime() + PAYMENT_CODE_POLICY.quarantineSeconds * 1000);
  for (let attempt = 0; attempt < PAYMENT_CODE_POLICY.maxAllocationAttempts; attempt += 1) {
    const code = String(source()).padStart(PAYMENT_CODE_LENGTH, "0");
    if (!/^[0-9]{6}$/u.test(code)) throw new Error("code source returned a value outside 0..999999");
    // Retire the previous holder only once its quarantine is over; the CHECK on retired_at enforces the same rule.
    await client.query(
      `UPDATE v2_payment_codes SET retired_at = $2 WHERE code = $1 AND retired_at IS NULL AND reusable_after <= $2`, [code, now]);
    const inserted = await client.query(
      `INSERT INTO v2_payment_codes (code_id, code, request_id, cluster, issued_at, expires_at, reusable_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (code) WHERE retired_at IS NULL DO NOTHING
       RETURNING code`,
      [newId(), code, row.request_id, row.cluster, now, row.expires_at, reusableAfter]);
    if (inserted.rowCount === 1) return code as PaymentCode;
  }
  throw new V2Error("PAYMENT_CODE_UNAVAILABLE", "Payblo cannot issue a payment code right now. Try again shortly.");
}

/**
 * SQL expression for a request's live code, for SELECTs over
 * v2_payment_requests aliased as `r`. Null unless the request is OPEN, not
 * expired at `$now` and holds an unretired code.
 */
export function liveCodeColumn(nowParam: string): string {
  return `(SELECT c.code FROM v2_payment_codes c WHERE c.request_id = r.request_id AND c.retired_at IS NULL
             AND r.state = 'OPEN' AND r.expires_at > ${nowParam}) AS payment_code`;
}

/** Shared counter for keys that arrive while a table is full. */
const OVERFLOW_KEY = "\u0000overflow";

/** One fixed window of counted failures. */
type Window = { start: number; count: number };

/**
 * Counts failed code lookups per wallet, per client address and across the
 * service, in fixed windows. A lookup is refused while any of the three is
 * exhausted. Successes never reset a counter, so known codes cannot be
 * interleaved to keep guessing. In memory, like the edge rate limiter: one
 * instance. More instances would need shared counters.
 */
export class PaymentCodeGuard {
  private readonly wallets = new Map<string, Window>();
  private readonly clients = new Map<string, Window>();
  private global: Window = { start: 0, count: 0 };
  private readonly windowMs = PAYMENT_CODE_POLICY.failureWindowSeconds * 1000;
  private readonly maxKeys: number;

  constructor(maxKeys = 50_000) {
    this.maxKeys = maxKeys;
  }

  /**
   * Seconds until a lookup by this wallet and client is allowed again, or 0 when it is allowed now.
   *
   * Inputs:
   *   wallet - Session wallet.
   *   client - Client address.
   *   nowMs - Monotonic or wall time in ms (consistent per instance).
   *
   * Returns:
   *   Seconds to wait; 0 means go ahead.
   *
   * Errors: None.
   */
  retryAfterSeconds(wallet: string, client: string, nowMs: number): number {
    const waits = [
      this.wait(this.windowOf(this.wallets, wallet), PAYMENT_CODE_POLICY.maxFailuresPerWallet, nowMs),
      this.wait(this.windowOf(this.clients, client), PAYMENT_CODE_POLICY.maxFailuresPerClient, nowMs),
      this.wait(this.global, PAYMENT_CODE_POLICY.maxFailuresGlobal, nowMs),
    ];
    return Math.max(...waits);
  }

  /**
   * Records one failed lookup against the wallet, the client and the service.
   *
   * Inputs:
   *   wallet - Session wallet.
   *   client - Client address.
   *   nowMs - Time in ms.
   *
   * Returns: Nothing.
   *
   * Errors: None.
   */
  recordFailure(wallet: string, client: string, nowMs: number): void {
    this.bump(this.wallets, wallet, nowMs);
    this.bump(this.clients, client, nowMs);
    if (nowMs - this.global.start >= this.windowMs) this.global = { start: nowMs, count: 0 };
    this.global.count += 1;
  }

  private wait(window: Window | undefined, max: number, nowMs: number): number {
    if (window === undefined || nowMs - window.start >= this.windowMs || window.count < max) return 0;
    return Math.max(1, Math.ceil((window.start + this.windowMs - nowMs) / 1000));
  }

  /** A key's window; while the table is full, keys it does not hold share the overflow window (fail closed). */
  private windowOf(map: Map<string, Window>, key: string): Window | undefined {
    return map.get(key) ?? (map.size >= this.maxKeys ? map.get(OVERFLOW_KEY) : undefined);
  }

  private bump(map: Map<string, Window>, key: string, nowMs: number): void {
    let k = key;
    if (!map.has(k) && map.size >= this.maxKeys) {
      for (const [old, w] of map) if (nowMs - w.start >= this.windowMs) map.delete(old);
      // Still full: count under one shared overflow key rather than forgetting failures.
      if (map.size >= this.maxKeys) k = OVERFLOW_KEY;
    }
    const window = map.get(k);
    if (window === undefined || nowMs - window.start >= this.windowMs) map.set(k, { start: nowMs, count: 1 });
    else window.count += 1;
  }
}

/**
 * Resolves a code to its invoice's checkout link and public status. Creates
 * nothing and changes nothing but the failure counters.
 *
 * Inputs:
 *   ctx - Service context.
 *   guard - The failed-lookup guard of this instance.
 *   principal - Signed-in caller.
 *   client - Client address (the proxy-reported one when trusted).
 *   body - Parsed request.
 *   nowMs - Time in ms for the guard windows.
 *
 * Returns:
 *   The resolution.
 *
 * Errors:
 *   V2Error CLUSTER_MISMATCH - The body names another network than the session.
 *   V2Error PAYMENT_CODE_ATTEMPTS_EXCEEDED - A failure limit is exhausted (details.retryAfterSeconds).
 *   V2Error PAYMENT_CODE_NOT_FOUND - Unknown, expired, paid, cancelled or other-cluster code.
 */
export async function resolvePaymentCode(
  ctx: V2Context, guard: PaymentCodeGuard, principal: SessionPrincipal, client: string, body: ResolvePaymentCodeRequest, nowMs: number,
): Promise<PaymentCodeResolution> {
  if (body.cluster !== principal.cluster) {
    throw new V2Error("CLUSTER_MISMATCH", "This code lookup is for another network than your session.");
  }
  const wait = guard.retryAfterSeconds(principal.walletAddress, client, nowMs);
  if (wait > 0) {
    throw new V2Error("PAYMENT_CODE_ATTEMPTS_EXCEEDED", "Too many incorrect codes. Wait before trying again, or scan the QR code.",
      { kind: "RETRY_AFTER", retryAfterSeconds: wait });
  }
  const now = ctx.now();
  const db = await ctx.pool.connect();
  try {
    const found = await db.query<RequestRow>(
      `SELECT r.* FROM v2_payment_codes c JOIN v2_payment_requests r ON r.request_id = c.request_id
        WHERE c.code = $1 AND c.retired_at IS NULL AND c.cluster = $2 AND r.cluster = $2
          AND r.state = 'OPEN' AND r.expires_at > $3`,
      [body.code, principal.cluster, now]);
    const row = found.rows[0];
    if (row === undefined) {
      guard.recordFailure(principal.walletAddress, client, nowMs);
      throw new V2Error("PAYMENT_CODE_NOT_FOUND", NOT_FOUND_MESSAGE);
    }
    const status = publicStatusOf(row, await merchantStatus(db, row, payoutExecutionOf(ctx)));
    return { checkoutUrl: buildCheckoutUrl(ctx.config.webOrigin, row.reference as never), status };
  } finally {
    db.release();
  }
}
