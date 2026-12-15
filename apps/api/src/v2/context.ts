import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  type ApiErrorBody,
  type Cluster,
  type ErrorCode,
  type ErrorDetails,
  type SponsorLimits,
  type UsdPricingPolicy,
  CLUSTER_PROFILES,
  buildApiError,
  encodeBase58,
} from "@payblo/shared/v2";
import type { SolanaRpcPort } from "./solana/rpc.ts";
import type { FeePayerKeyPair } from "./solana/payment-tx.ts";
import type { PriceSource } from "./market/coingecko.ts";
import type { SettlementPort } from "./settlement/config.ts";
import type { FinalityWatch } from "./finality-watch.ts";
import type { SettlementLogEvent } from "./reconcile.ts";
import type { StatusNotifier } from "./long-poll.ts";
import type { ConversionConfig, JupiterPort } from "./conversion.ts";
import type { LendPort, LendingConfig } from "./lending.ts";
import type { SmartFundingConfig } from "./smart-funding.ts";

/**
 * Everything a v2 service needs, passed explicitly so tests can replace the
 * clock, the ledger and the market data.
 */
export type V2Context = {
  pool: Pool;
  cluster: Cluster;
  /** Primary RPC: reads, simulation, broadcast. */
  rpc: SolanaRpcPort;
  /** Independently configured endpoints used to verify finality and non-inclusion. Includes rpc. */
  verifierRpcs: SolanaRpcPort[];
  prices: PriceSource;
  /** Execution price protection policy (M6.2.5); the candidate policy when absent. */
  priceProtectionPolicy?: import("@payblo/shared/v2").PriceProtectionPolicy;
  /** Payblo's fee payer for this cluster, or null when no key is configured (fees are then customer-paid). */
  feePayer: { address: string; keyPair: FeePayerKeyPair; signingSince?: Date | null } | null;
  config: V2Config;
  now: () => Date;
  /** Jupiter routing for SOL funding, and its policy. Conversion is off unless conversion.enabled. */
  jupiter?: JupiterPort | null;
  conversion?: ConversionConfig;
  /** Jupiter Lend for borrow-to-spend, and its policy. Off unless lending.enabled. */
  lend?: LendPort | null;
  lending?: LendingConfig;
  /** USD bank sandbox settlement, or absent/null when it is not enabled. Direct USDC never needs it. */
  settlement?: SettlementPort | null;
  /** Sender-owned remittance recipients (M6.3): off unless enabled with a qualified provider adapter. */
  recipients?: import("./remittance-recipients.ts").RecipientsConfig | null;
  /**
   * Genesis hash accepted in place of the cluster profile's. Only for a
   * loopback local validator in tests; never set in a deployed server.
   */
  expectedGenesisOverride?: string;
  /** Payment code candidates, 0..999999. Absent: cryptographically random. Tests replace it to force collisions. */
  paymentCodeSource?: () => number;
  /** Monotonic clock in nanoseconds for latency marks. Absent: process.hrtime.bigint. Tests replace it. */
  monotonicNs?: () => bigint;
  /** Smart Funding advisor (JEV) for quote recommendations; absent: deterministic recommendations only. */
  smartFunding?: SmartFundingConfig;
  /** Wakes held status reads (long-poll.ts); absent: status reads answer at once, as before. */
  statusNotifier?: StatusNotifier | null;
  /** Event-driven payout dispatcher (settlement/dispatcher.ts), when settlement is enabled. Webhooks and tests use it. */
  payoutDispatcher?: import("./settlement/dispatcher.ts").PayoutDispatcher | null;
  /** Event-driven settlement observer after durable signing (finality-watch.ts); absent: the 2 s loop alone. */
  finalityWatch?: FinalityWatch | null;
  /** Structured settlement log: pending and review reasons with endpoint labels (reconcile.ts). Absent: silent. */
  settlementLog?: ((event: SettlementLogEvent) => void) | null;
};

import type { RateLimits } from "./edge.ts";

export type V2Config = {
  /** Web origin, e.g. https://pay.example.com. Used for checkout links, sign-in and the Origin check. */
  webOrigin: string;
  domain: string;
  sponsorLimits: SponsorLimits;
  /** Daily lamport budget of the fee payer. */
  dailyBudgetLamports: bigint;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  usdPricing: UsdPricingPolicy;
  /** How long after confirmation finality must be seen before the confirmation is treated as disappeared. */
  finalityGraceMs: number;
  /** Shared secret the web app's proxy sends on every request; off when absent (local tests only). */
  proxyToken?: string | null;
  /** Per-client request limits; off when absent (local tests only). */
  rateLimits?: RateLimits | null;
};

/** A request failed in a way the client can act on. Carries a stable code. */
export class V2Error extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetails | null;
  readonly field: string | null;

  constructor(code: ErrorCode, message: string, details: ErrorDetails | null = null, field: string | null = null) {
    super(message);
    this.name = "V2Error";
    this.code = code;
    this.details = details;
    this.field = field;
  }

  /**
   * The response this error maps to.
   *
   * Inputs:
   *   traceId - Request trace id.
   *
   * Returns:
   *   HTTP status and body.
   *
   * Errors: None.
   */
  toResponse(traceId: string): { status: number; body: ApiErrorBody } {
    return buildApiError(this.code, this.message, traceId, this.field, this.details);
  }
}

/**
 * Locks a v2 row inside a transaction and returns it, or null.
 *
 * Inputs:
 *   client - Transaction client.
 *   sql - SELECT ... FOR UPDATE statement.
 *   params - Parameters.
 *
 * Returns:
 *   The first row, or null.
 *
 * Errors:
 *   DatabaseError from pg.
 */
export async function lockOne<T extends object>(client: PoolClient, sql: string, params: unknown[]): Promise<T | null> {
  const result = await client.query<T>(sql, params);
  return result.rows[0] ?? null;
}

/**
 * Creates a random 32-byte base58 reference.
 *
 * Inputs: none.
 *
 * Returns:
 *   An unpredictable Solana address-shaped reference.
 *
 * Errors: None.
 */
export function randomReference(): string {
  return encodeBase58(randomBytes(32));
}

/**
 * SHA-256 of a string or bytes.
 *
 * Inputs:
 *   value - Input.
 *
 * Returns:
 *   The digest.
 *
 * Errors: None.
 */
export function sha256(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

/** New random UUID (v4, lowercase). */
export const newId = (): string => randomUUID();

/**
 * The settlement asset (USDC) of the context's cluster.
 *
 * Inputs:
 *   cluster - Cluster.
 *
 * Returns:
 *   The asset.
 *
 * Errors: None.
 */
export function settlementAsset(cluster: Cluster) {
  return CLUSTER_PROFILES[cluster].settlementAssets[0]!;
}

/**
 * Formats a database timestamp as the API's ISO form.
 *
 * Inputs:
 *   value - Date from pg, or null.
 *
 * Returns:
 *   `YYYY-MM-DDTHH:MM:SS.sssZ` or null.
 *
 * Errors: None.
 */
export function iso(value: Date | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toISOString();
}

/**
 * Appends a status event and returns its version. Callers pass the version
 * they just wrote to the subject row.
 *
 * Inputs:
 *   client - Transaction client.
 *   stream - "intent" or "request".
 *   subjectId - Intent or request id.
 *   version - The subject's new version.
 *   cluster - Cluster.
 *   payload - Event body.
 *   at - Time.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DatabaseError from pg, including a duplicate version.
 */
export async function appendStatusEvent(
  client: PoolClient,
  stream: "intent" | "request" | "lend_operation",
  subjectId: string,
  version: number,
  cluster: Cluster,
  payload: unknown,
  at: Date,
): Promise<void> {
  // One statement: the event and its wake-up for long-polling readers (long-poll.ts). PostgreSQL delivers the
  // notification only if this transaction commits.
  await client.query(
    `WITH woken AS (SELECT pg_notify('v2_status', $7))
     INSERT INTO v2_status_events (stream, subject_id, version, cluster, payload, created_at)
     SELECT $1, $2, $3, $4, $5, $6 FROM woken`,
    [stream, subjectId, version, cluster, JSON.stringify(payload), at, `${stream}:${subjectId}`],
  );
}
