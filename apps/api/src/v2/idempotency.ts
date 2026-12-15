import type { PoolClient } from "pg";
import { ERROR_CATALOGUE } from "@payblo/shared/v2";
import { type V2Context, V2Error, sha256 } from "./context.ts";

/**
 * Idempotency keys for v2 mutations. One record per (wallet, cluster,
 * operation, key). A retry with the same body replays the stored response;
 * the same key with another body is refused; a retry while the first request
 * is running is told to wait. Retryable failures are not stored, so a retry
 * can succeed.
 */

export type WalletIdempotencyScope = {
  walletAddress: string;
  cluster: string;
  operation: "CREATE_REQUEST" | "CANCEL_REQUEST" | "CREATE_INTENT" | "PREPARE" | "SUBMIT" | "CANCEL_INTENT" | "CREATE_CONTACT" | "RESOLVE_OBSERVED_TRANSFER"
    | "LEND_REPAY_PREPARE" | "LEND_REPAY_SUBMIT" | "CREATE_RECIPIENT" | "UPDATE_RECIPIENT" | "REVOKE_RECIPIENT" | "CREATE_REMITTANCE";
  key: string;
};

export type IdempotencyScope = WalletIdempotencyScope | {
  /** A USD bank merchant, who has no wallet: records go to v2_merchant_idempotency_records. */
  merchantId: string;
  cluster: string;
  operation: "CREATE_FIAT_INVOICE" | "CANCEL_FIAT_INVOICE" | "RESOLVE_OBSERVED_TRANSFER";
  key: string;
};

export type StoredResponse = { status: number; body: unknown; replayed: boolean };

/**
 * Binds the resource a creating mutation made to its idempotency record, inside the creating transaction (migration
 * 019). Call it with the transaction's client before it commits. If the record is gone or already names a resource
 * (a concurrent takeover), it throws IDEMPOTENCY_IN_PROGRESS and the creating transaction rolls back, so one key never
 * creates two resources.
 */
export type IdempotencyBinding = { bind(client: PoolClient, resourceId: string): Promise<void> };

/** Rebuilds the answer for a resource that was created and bound, but whose response was never stored. */
export type IdempotencyReplay = (resourceId: string) => Promise<{ status: number; body: unknown }>;

/** A binding that binds nothing: for work with no resource to bind, or callers outside the HTTP routes. */
export const NO_BINDING: IdempotencyBinding = { bind: async () => undefined };

/** How many times a vanished record (inserted, conflicted, then deleted by a failing first request) is retried. */
const MAX_RECORD_RACES = 3;

/** An unfinished record older than this is assumed abandoned by a crashed request. */
const ABANDONED_AFTER_MS = 120_000;

/**
 * Serialises a value with sorted object keys, so equal bodies hash equally.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   Canonical JSON text.
 *
 * Errors: None.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Runs a mutation once per idempotency key.
 *
 * A creating mutation binds its new resource to the record in its own transaction (`binding.bind`). Then a crash or a
 * lost store between that commit and the stored response no longer lets a retry create a second resource: a retry
 * that finds a bound, unanswered record answers with `replay(resourceId)` at once, instead of waiting for the
 * abandonment window and running the mutation again.
 *
 * Inputs:
 *   ctx - Service context.
 *   scope - Owner, cluster, operation and key.
 *   body - Parsed request body (and path parameters) that define "the same request".
 *   work - The mutation. Returns status and body; throws V2Error for client errors.
 *   replay - Rebuilds the answer for a bound resource (required for work that binds).
 *
 * Returns:
 *   The response, and whether it was replayed.
 *
 * Errors:
 *   V2Error IDEMPOTENCY_KEY_REUSED, IDEMPOTENCY_IN_PROGRESS, or whatever work throws.
 */
export async function runIdempotent(
  ctx: V2Context,
  scope: IdempotencyScope,
  body: unknown,
  work: (binding: IdempotencyBinding) => Promise<{ status: number; body: unknown }>,
  replay?: IdempotencyReplay,
  races = 0,
): Promise<StoredResponse> {
  const requestHash = sha256(canonicalJson(body));
  // Constant SQL fragments, chosen by the scope's kind; never built from input.
  const merchant = "merchantId" in scope;
  const table = merchant ? "v2_merchant_idempotency_records" : "v2_idempotency_records";
  const owner = merchant ? "merchant_id = $1 AND $2::text IS NOT NULL" : "wallet_address = $1 AND cluster = $2";
  const keyParams = [merchant ? scope.merchantId : scope.walletAddress, scope.cluster, scope.operation, scope.key];
  const inserted = await ctx.pool.query(
    merchant
      ? `INSERT INTO v2_merchant_idempotency_records (merchant_id, operation, idempotency_key, request_hash, created_at)
         SELECT $1, $3, $4, $5, $6 WHERE $2::text IS NOT NULL ON CONFLICT DO NOTHING`
      : `INSERT INTO v2_idempotency_records (wallet_address, cluster, operation, idempotency_key, request_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [...keyParams, requestHash, ctx.now()],
  );
  if (inserted.rowCount === 0) {
    const existing = await ctx.pool.query<{ request_hash: Buffer; response_status: number | null; response_body: unknown; created_at: Date; resource_id: string | null }>(
      `SELECT request_hash, response_status, response_body, created_at, resource_id FROM ${table}
        WHERE ${owner} AND operation = $3 AND idempotency_key = $4`,
      keyParams,
    );
    const row = existing.rows[0];
    if (row === undefined) {
      // Inserted by a first request that then failed retryably and forgot it: try again, a bounded number of times.
      if (races >= MAX_RECORD_RACES) throw new V2Error("IDEMPOTENCY_IN_PROGRESS", "The first request with this key is still running.");
      return runIdempotent(ctx, scope, body, work, replay, races + 1);
    }
    if (!row.request_hash.equals(requestHash)) {
      throw new V2Error("IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used for a different request.");
    }
    if (row.response_status !== null) {
      return { status: row.response_status, body: row.response_body, replayed: true };
    }
    if (row.resource_id !== null && replay !== undefined) {
      // Created and committed, response not stored yet (still being answered, lost, or the process died): the same
      // resource is the answer. Storing it is first-writer-wins, so the original request's own store cannot differ.
      const answer = await replay(row.resource_id);
      await ctx.pool.query(
        `UPDATE ${table} SET response_status = $5, response_body = $6, completed_at = $7
          WHERE ${owner} AND operation = $3 AND idempotency_key = $4 AND response_status IS NULL`,
        [...keyParams, answer.status, JSON.stringify(answer.body), ctx.now()]);
      return { ...answer, replayed: true };
    }
    if (ctx.now().getTime() - row.created_at.getTime() < ABANDONED_AFTER_MS) {
      throw new V2Error("IDEMPOTENCY_IN_PROGRESS", "The first request with this key is still running.");
    }
    const taken = await ctx.pool.query(
      `UPDATE ${table} SET created_at = $5
        WHERE ${owner} AND operation = $3 AND idempotency_key = $4
          AND response_status IS NULL AND created_at = $6`,
      [...keyParams, ctx.now(), row.created_at],
    );
    if (taken.rowCount === 0) {
      throw new V2Error("IDEMPOTENCY_IN_PROGRESS", "The first request with this key is still running.");
    }
  }
  // First writer wins: a replay may already have answered for a bound resource.
  const store = (status: number, responseBody: unknown) => ctx.pool.query(
    `UPDATE ${table} SET response_status = $5, response_body = $6, completed_at = $7
      WHERE ${owner} AND operation = $3 AND idempotency_key = $4 AND response_status IS NULL`,
    [...keyParams, status, JSON.stringify(responseBody), ctx.now()],
  );
  const binding: IdempotencyBinding = {
    async bind(client, resourceId) {
      const done = await client.query(
        `UPDATE ${table} SET resource_id = $5
          WHERE ${owner} AND operation = $3 AND idempotency_key = $4 AND response_status IS NULL AND resource_id IS NULL`,
        [...keyParams, resourceId]);
      if ((done.rowCount ?? 0) !== 1) throw new V2Error("IDEMPOTENCY_IN_PROGRESS", "The first request with this key is still running.");
    },
  };
  // Never forgets a record whose resource was created: that record is how a retry finds the resource again.
  const forget = () => ctx.pool.query(
    `DELETE FROM ${table}
      WHERE ${owner} AND operation = $3 AND idempotency_key = $4 AND response_status IS NULL AND resource_id IS NULL`,
    keyParams,
  );
  const boundResource = async (): Promise<string | null> => (await ctx.pool.query<{ resource_id: string | null }>(
    `SELECT resource_id FROM ${table} WHERE ${owner} AND operation = $3 AND idempotency_key = $4 AND response_status IS NULL`, keyParams,
  )).rows[0]?.resource_id ?? null;
  let result: { status: number; body: unknown };
  try {
    result = await work(binding);
  } catch (error) {
    // A failure inside the creating transaction rolled the binding back with it. A failure after the commit (reading
    // the new resource back, say) leaves it bound: the resource exists, so it is the answer, not the error.
    const resourceId = replay === undefined ? null : await boundResource().catch(() => null);
    if (resourceId !== null) {
      const answer = await replay!(resourceId);
      await store(answer.status, answer.body);
      return { ...answer, replayed: false };
    }
    if (error instanceof V2Error && !ERROR_CATALOGUE[error.code].retryable) {
      const response = error.toResponse("stored");
      await store(response.status, response.body);
    } else {
      await forget();
    }
    throw error;
  }
  // The work committed. A failure to store the answer must not forget the record: a forgotten record lets a retry run
  // the work again. Left unanswered, a bound record is replayed on retry, and an unbound one waits for abandonment.
  await store(result.status, result.body);
  return { ...result, replayed: false };
}
