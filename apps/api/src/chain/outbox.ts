import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { type Bytes32, parseBytes32 } from "@payblo/shared";

/**
 * Outbox bookkeeping for messages to publish after an effect is confirmed,
 * such as a redacted HCS decision receipt.
 *
 * This module is transport bookkeeping only: enqueue, claim, and record the
 * outcome. Submitting to Hedera Consensus Service is chain/hcs.ts, which
 * server.ts registers as the PUBLISH_RECEIPT handler only when an HCS
 * operator and topic are configured.
 */

/** One row of the outbox table. */
export type OutboxMessage = {
  outboxId: string;
  topic: string;
  receiptId: Bytes32;
  payload: unknown;
  payloadDigest: Bytes32;
  state: "PENDING" | "PUBLISHED" | "FAILED";
  attemptsMade: number;
  publishedRef: string | null;
  lastError: string | null;
};

type OutboxRow = {
  outbox_id: string;
  topic: string;
  receipt_id: string;
  payload: unknown;
  payload_digest: string;
  state: string;
  attempts_made: number;
  published_ref: string | null;
  last_error: string | null;
};

/**
 * Turns a database row into an OutboxMessage.
 *
 * Inputs:
 *   row - Raw row from the outbox table.
 *
 * Returns:
 *   The typed message.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If a stored hash is malformed, which would
 *   mean something else wrote to this table outside these functions.
 */
function rowToMessage(row: OutboxRow): OutboxMessage {
  const state = row.state;
  if (state !== "PENDING" && state !== "PUBLISHED" && state !== "FAILED") {
    throw new TypeError(`Unknown outbox state ${state}`);
  }
  return {
    outboxId: row.outbox_id,
    topic: row.topic,
    receiptId: parseBytes32(row.receipt_id as Bytes32),
    payload: row.payload,
    payloadDigest: parseBytes32(row.payload_digest as Bytes32),
    state,
    attemptsMade: row.attempts_made,
    publishedRef: row.published_ref,
    lastError: row.last_error,
  };
}

/**
 * Hashes a payload deterministically, independent of key insertion order.
 *
 * JSON.stringify on its own would let two calls with the same logical
 * payload produce two different digests, which would make the duplicate
 * check below unreliable. Object keys are sorted recursively before
 * hashing; array order is kept, because array order is meaningful.
 *
 * Inputs:
 *   value - Any JSON-serializable value.
 *
 * Returns:
 *   The value, with every object's keys sorted.
 *
 * Errors: None.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes the payload digest stored alongside an outbox row.
 *
 * Inputs:
 *   payload - The message payload.
 *
 * Returns:
 *   SHA-256 of the canonicalized payload, as a 32-byte hex string.
 *
 * Errors: None.
 */
export function payloadDigestOf(payload: unknown): Bytes32 {
  const canonical = JSON.stringify(canonicalize(payload));
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return parseBytes32(`0x${digest}` as Bytes32);
}

/** Raised when a receipt id is reused with a different payload. */
export class ReceiptPayloadMismatchError extends Error {
  constructor(receiptId: Bytes32) {
    super(`Receipt ${receiptId} was already queued with a different payload`);
    this.name = "ReceiptPayloadMismatchError";
  }
}

/**
 * Queues a message for publication, or returns the one already queued.
 *
 * receiptId is the idempotency key: enqueueing the same id twice with the
 * same payload returns the original row rather than creating a second one,
 * so a retried caller (a job re-run after a crash, for instance) cannot
 * queue a duplicate publication. The same id with a different payload is
 * refused outright, since silently keeping the first payload would hide a
 * real bug in whatever built the second one.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   topic - Destination topic name. Opaque to this module.
 *   receiptId - Unique id of the thing being published.
 *   payload - JSON-serializable message body. Never put a secret, private
 *   key, or raw recipient identifier in it; this module does not redact.
 *
 * Returns:
 *   outboxId - Row id, new or existing.
 *   alreadyQueued - True when a matching row already existed.
 *
 * Errors:
 *   ReceiptPayloadMismatchError - If receiptId was queued before with a
 *   different payload.
 *   DatabaseError - If the insert or lookup fails for another reason.
 */
export async function enqueueReceipt(
  client: Pool | PoolClient,
  topic: string,
  receiptId: Bytes32,
  payload: unknown,
): Promise<{ outboxId: string; alreadyQueued: boolean }> {
  const digest = payloadDigestOf(payload);
  const inserted = await client.query<{ outbox_id: string }>(
    `INSERT INTO outbox (topic, receipt_id, payload, payload_digest)
     VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (receipt_id) DO NOTHING
     RETURNING outbox_id`,
    [topic, receiptId, JSON.stringify(payload), digest],
  );
  const insertedRow = inserted.rows[0];
  if (insertedRow !== undefined) {
    return { outboxId: insertedRow.outbox_id, alreadyQueued: false };
  }

  const existing = await client.query<{ outbox_id: string; payload_digest: string }>(
    `SELECT outbox_id, payload_digest FROM outbox WHERE receipt_id = $1`,
    [receiptId],
  );
  const existingRow = existing.rows[0];
  if (existingRow === undefined) {
    // The conflicting row was deleted between the insert and this select.
    // Nothing deletes from this table today, so this is a bug, not a race
    // to paper over.
    throw new TypeError(`Outbox row for receipt ${receiptId} vanished after conflict`);
  }
  if (existingRow.payload_digest !== digest) {
    throw new ReceiptPayloadMismatchError(receiptId);
  }
  return { outboxId: existingRow.outbox_id, alreadyQueued: true };
}

const OUTBOX_COLUMNS =
  "outbox_id, topic, receipt_id, payload, payload_digest, state, attempts_made, published_ref, last_error";

/**
 * Claims one pending message for publication.
 *
 * Locks the row with FOR UPDATE SKIP LOCKED, the same idiom claimJob uses
 * for the jobs table, so two workers draining the outbox at once each get a
 * different row instead of racing on one. The row's state does not change
 * here: the caller moves it to PUBLISHED or FAILED once the real attempt is
 * known, inside the same transaction that holds this lock.
 *
 * Inputs:
 *   client - Transaction client. Must be inside an open transaction for the
 *   lock to hold past this call.
 *
 * Returns:
 *   The oldest pending message, or null when none is pending.
 *
 * Errors:
 *   DatabaseError - If the query fails.
 */
export async function claimNextPendingReceipt(
  client: PoolClient,
): Promise<OutboxMessage | null> {
  const result = await client.query<OutboxRow>(
    `SELECT ${OUTBOX_COLUMNS} FROM outbox
      WHERE outbox_id = (
        SELECT outbox_id FROM outbox
         WHERE state = 'PENDING'
         ORDER BY outbox_id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )`,
  );
  const row = result.rows[0];
  return row === undefined ? null : rowToMessage(row);
}

/**
 * Records that a message was actually published.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   outboxId - Row to update.
 *   publishedRef - Where it was published, such as an HCS topic sequence
 *   number or explorer link. Never a value this module invented.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DatabaseError - If the update fails.
 */
export async function markReceiptPublished(
  client: Pool | PoolClient,
  outboxId: string,
  publishedRef: string,
): Promise<void> {
  await client.query(
    `UPDATE outbox
        SET state = 'PUBLISHED', published_ref = $2, last_error = NULL, updated_at = now()
      WHERE outbox_id = $1::bigint`,
    [outboxId, publishedRef],
  );
}

/** A failure reason longer than this is truncated before it is stored. */
const MAX_ERROR_LENGTH = 200;

/**
 * Records that a publish attempt failed, for retry on a later pass.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   outboxId - Row to update.
 *   reason - Short, redacted description. Never a secret, key, or raw
 *   recipient identifier; this module stores it verbatim and does not
 *   redact for the caller.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DatabaseError - If the update fails.
 */
export async function markReceiptFailed(
  client: Pool | PoolClient,
  outboxId: string,
  reason: string,
): Promise<void> {
  const trimmed =
    reason.length > MAX_ERROR_LENGTH ? `${reason.slice(0, MAX_ERROR_LENGTH)}…` : reason;
  await client.query(
    `UPDATE outbox
        SET attempts_made = attempts_made + 1, last_error = $2, updated_at = now()
      WHERE outbox_id = $1::bigint`,
    [outboxId, trimmed],
  );
}

/**
 * Reads one outbox message by its receipt id.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   receiptId - Receipt id the message was queued under.
 *
 * Returns:
 *   The message, or null when none was queued.
 *
 * Errors:
 *   DatabaseError - If the query fails.
 */
export async function readReceipt(client: Pool | PoolClient, receiptId: Bytes32): Promise<OutboxMessage | null> {
  const result = await client.query<OutboxRow>(`SELECT ${OUTBOX_COLUMNS} FROM outbox WHERE receipt_id = $1`, [receiptId]);
  const row = result.rows[0];
  return row === undefined ? null : rowToMessage(row);
}

/**
 * Gives up on a message after repeated publish failures, so one poisoned
 * row cannot be retried forever. It stays in the table, FAILED, with its
 * last error, for an operator to inspect; nothing deletes it.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   outboxId - Row to give up on.
 *   reason - Last failure, truncated like markReceiptFailed's.
 *
 * Returns: nothing.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function markReceiptAbandoned(
  client: Pool | PoolClient,
  outboxId: string,
  reason: string,
): Promise<void> {
  const trimmed =
    reason.length > MAX_ERROR_LENGTH ? `${reason.slice(0, MAX_ERROR_LENGTH)}…` : reason;
  await client.query(
    `UPDATE outbox
        SET state = 'FAILED', attempts_made = attempts_made + 1, last_error = $2, updated_at = now()
      WHERE outbox_id = $1::bigint`,
    [outboxId, trimmed],
  );
}
