import type { Pool, PoolClient } from "pg";
import { type Bytes32, amountFromDecimalString, parseBytes32 } from "@payblo/shared";
import { isUniqueViolation } from "./intents.ts";

/**
 * Work the worker can be asked to do.
 *
 * OBSERVE_ORDER only reads chain state, so it is always safe to retry.
 * START_PAYOUT, RECONCILE_ATTEMPT and PUBLISH_RECEIPT reach an external
 * system; their handlers are registered by the payout and receipt modules.
 */
export const JobKind = {
  OBSERVE_ORDER: "OBSERVE_ORDER",
  START_PAYOUT: "START_PAYOUT",
  RECONCILE_ATTEMPT: "RECONCILE_ATTEMPT",
  PUBLISH_RECEIPT: "PUBLISH_RECEIPT",
} as const;

export type JobKind = (typeof JobKind)[keyof typeof JobKind];

export const JobState = {
  PENDING: "PENDING",
  CLAIMED: "CLAIMED",
  DONE: "DONE",
  FAILED: "FAILED",
  NEEDS_RECONCILIATION: "NEEDS_RECONCILIATION",
} as const;

export type JobState = (typeof JobState)[keyof typeof JobState];

export type Job = {
  /** Fences the current claim. Null unless the job is CLAIMED. */
  claimToken: string | null;
  /** BIGSERIAL, kept as a string so a large id never loses precision. */
  jobId: string;
  kind: string;
  dedupeKey: string;
  orderId: Bytes32 | null;
  intentId: Bytes32 | null;
  attemptNumber: bigint | null;
  state: JobState;
  attemptsMade: number;
  maxAttempts: number;
  effectStarted: boolean;
  lastError: string | null;
};

/** Longest wait between retries, in seconds. */
const MAX_BACKOFF_SECONDS = 60;

/** Characters allowed in a stored error. Keeps a stack trace or a secret out. */
const MAX_ERROR_LENGTH = 500;

const JOB_COLUMNS = `
  job_id::text AS job_id, kind, dedupe_key, order_id, intent_id,
  attempt_number::text AS attempt_number, state, attempts_made, max_attempts,
  (effect_started_at IS NOT NULL) AS effect_started, last_error,
  claim_token::text AS claim_token
`;

/**
 * Maps a jobs row to the worker's view of it.
 *
 * Inputs:
 *   row - One row selected with JOB_COLUMNS.
 *
 * Returns:
 *   The job. attemptNumber is a bigint because it mirrors a uint256 on chain.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If a stored id is not 32 bytes of hex.
 *   ProtocolError AMOUNT_FORMAT - If the attempt number is not canonical.
 */
function rowToJob(row: {
  job_id: string;
  kind: string;
  dedupe_key: string;
  order_id: string | null;
  intent_id: string | null;
  attempt_number: string | null;
  state: string;
  attempts_made: number;
  max_attempts: number;
  effect_started: boolean;
  last_error: string | null;
  claim_token: string | null;
}): Job {

  return {
    jobId: row.job_id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    orderId: row.order_id === null ? null : parseBytes32(row.order_id),
    intentId: row.intent_id === null ? null : parseBytes32(row.intent_id),
    attemptNumber:
      row.attempt_number === null ? null : amountFromDecimalString(row.attempt_number),
    state: row.state as JobState,
    attemptsMade: row.attempts_made,
    maxAttempts: row.max_attempts,
    effectStarted: row.effect_started,
    lastError: row.last_error,
    // Present only while the job is CLAIMED; null for every other state.
    claimToken: row.claim_token,
  };
}

/**
 * Shortens and flattens a failure reason before it is stored.
 *
 * Only the error's message is kept, never a stack trace, a connection string,
 * or a recipient identifier. Callers must already have redacted anything
 * sensitive; this is the second line of defence, not the first.
 *
 * Inputs:
 *   error - Whatever the handler threw.
 *
 * Returns:
 *   A single-line reason of at most 500 characters.
 *
 * Errors: None.
 */
export function redactError(error: unknown): string {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : "Unknown handler failure";
  return message.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH);
}

/**
 * Adds a job unless one with the same dedupe key already exists.
 *
 * The dedupe key is the logical identity of the effect, such as the order and
 * attempt a payout belongs to. Enqueueing the same work twice must not create
 * two payouts, so a repeat is reported rather than inserted.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   job.kind - One of JobKind, or another kind a handler is registered for.
 *   job.dedupeKey - Logical identity of this effect.
 *   job.orderId - Order the job belongs to, when one exists on chain.
 *   job.intentId - Intent the job belongs to.
 *   job.attemptNumber - Settlement attempt, when the job is attempt-scoped.
 *   job.maxAttempts - Claim budget before the job is marked FAILED.
 *
 * Returns:
 *   jobId - Id of the new or existing job.
 *   created - False when a job with that dedupe key was already queued.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function enqueueJob(
  client: Pool | PoolClient,
  job: {
    kind: string;
    dedupeKey: string;
    orderId?: Bytes32 | null;
    intentId?: Bytes32 | null;
    attemptNumber?: bigint | null;
    maxAttempts?: number;
  },
): Promise<{ jobId: string; created: boolean }> {
  try {
    const inserted = await client.query<{ job_id: string }>(
      `INSERT INTO jobs (kind, dedupe_key, order_id, intent_id, attempt_number, max_attempts)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, 5))
       RETURNING job_id::text AS job_id`,
      [
        job.kind,
        job.dedupeKey,
        job.orderId ?? null,
        job.intentId ?? null,
        job.attemptNumber === undefined || job.attemptNumber === null
          ? null
          : job.attemptNumber.toString(),
        job.maxAttempts ?? null,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) {
      throw new Error("Insert returned no job id");
    }
    return { jobId: row.job_id, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    const existing = await client.query<{ job_id: string }>(
      "SELECT job_id::text AS job_id FROM jobs WHERE dedupe_key = $1",
      [job.dedupeKey],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      throw error;
    }
    return { jobId: row.job_id, created: false };
  }
}

/**
 * Takes the next runnable job and holds it under a lease.
 *
 * SKIP LOCKED means two workers never take the same row, so running more than
 * one worker is safe. The claim counts against the job's attempt budget, so a
 * handler that crashes the process cannot be retried forever.
 *
 * Only jobs whose kind the caller supports are considered, inside the same
 * atomic statement. A worker that does not know a kind therefore never
 * claims it: the job stays PENDING, with no attempt used, until a worker that
 * supports it runs. This lets workers of different versions share one table.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   leaseOwner - Identifier of this worker, recorded on the row.
 *   leaseSeconds - How long this worker may hold the job.
 *   kinds - Job kinds this worker has handlers for. Empty claims nothing.
 *
 * Returns:
 *   The claimed job, or null when no supported job is runnable.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function claimJob(
  pool: Pool,
  leaseOwner: string,
  leaseSeconds: number,
  kinds: readonly string[],
): Promise<Job | null> {
  if (kinds.length === 0) {
    return null;
  }
  const result = await pool.query(
    `UPDATE jobs
        SET state = 'CLAIMED',
            lease_owner = $1,
            lease_expires_at = now() + make_interval(secs => $2::double precision),
            claim_token = gen_random_uuid(),
            attempts_made = attempts_made + 1,
            updated_at = now()
      WHERE job_id = (
        SELECT job_id
          FROM jobs
         WHERE state = 'PENDING'
           AND run_after <= now()
           AND kind = ANY($3::text[])
         ORDER BY run_after, job_id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING ${JOB_COLUMNS}`,
    [leaseOwner, leaseSeconds, [...kinds]],
  );
  const row = result.rows[0];
  return row === undefined ? null : rowToJob(row);
}

/**
 * Records that an external effect is about to be attempted.
 *
 * This must be called immediately before the handler touches a chain or a
 * payout provider, and it must be committed first. Once this is set, the job
 * is never handed back to a worker automatically: if the lease expires, the
 * effect may already have moved money, so the job is quarantined for
 * reconciliation instead of resent.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   jobId - Job being started.
 *
 * Returns:
 *   True when the row was updated. False when the job was not CLAIMED, which
 *   means the lease was lost and the handler must not proceed.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function markEffectStarted(
  pool: Pool,
  jobId: string,
  claimToken: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE jobs
        SET effect_started_at = now(),
            updated_at = now()
      WHERE job_id = $1::bigint
        AND claim_token = $2::uuid
        AND state = 'CLAIMED'
        AND lease_expires_at > now()
        AND effect_started_at IS NULL`,
    [jobId, claimToken],
  );
  return result.rowCount === 1;
}

/**
 * Marks a job finished and releases its lease.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   jobId - Job that succeeded.
 *
 * Returns:
 *   True when the job moved to DONE.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function completeJob(
  pool: Pool,
  jobId: string,
  claimToken: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE jobs
        SET state = 'DONE', lease_owner = NULL, lease_expires_at = NULL,
            claim_token = NULL, last_error = NULL, updated_at = now()
      WHERE job_id = $1::bigint
        AND claim_token = $2::uuid
        AND state = 'CLAIMED'`,
    [jobId, claimToken],
  );
  return result.rowCount === 1;
}

/**
 * Records a handler failure and decides whether the job may run again.
 *
 * A job whose effect already started is never retried, whatever the error
 * was, because a second run could duplicate a payout. It becomes
 * NEEDS_RECONCILIATION so the true outcome is established first. A job that
 * failed before its effect started is retried with exponential backoff until
 * its attempt budget runs out.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   jobId - Job that failed.
 *   reason - Redacted, single-line failure reason.
 *
 * Returns:
 *   The state the job moved to.
 *
 * Errors:
 *   Error - If the job was not CLAIMED, so there was no lease to end.
 */
export async function failJob(
  pool: Pool,
  jobId: string,
  claimToken: string,
  reason: string,
): Promise<JobState> {
  const result = await pool.query<{ state: string }>(
    `UPDATE jobs
        SET state = CASE
              WHEN effect_started_at IS NOT NULL THEN 'NEEDS_RECONCILIATION'
              WHEN attempts_made >= max_attempts THEN 'FAILED'
              ELSE 'PENDING'
            END,
            run_after = CASE
              WHEN effect_started_at IS NULL AND attempts_made < max_attempts
                THEN now() + make_interval(
                  secs => least($3::double precision, power(2, attempts_made))
                )
              ELSE run_after
            END,
            lease_owner = NULL,
            lease_expires_at = NULL,
            claim_token = NULL,
            last_error = $2,
            updated_at = now()
      WHERE job_id = $1::bigint
        AND claim_token = $4::uuid
        AND state = 'CLAIMED'
      RETURNING state`,
    [jobId, reason.slice(0, MAX_ERROR_LENGTH), MAX_BACKOFF_SECONDS, claimToken],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`Job ${jobId} is not held by this claim, so it cannot be failed`);
  }
  return row.state as JobState;
}

/**
 * Recovers jobs whose lease expired, which is what a restart leaves behind.
 *
 * This is the restart path. A job that never started its effect goes back to
 * PENDING and runs again. A job that did start one is quarantined as
 * NEEDS_RECONCILIATION and is not resent, because the worker died without
 * learning whether the payout or the transaction went through.
 *
 * Safe to call repeatedly, and safe to call while other workers run.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   returnedToPending - Jobs that can run again.
 *   quarantined - Jobs now awaiting reconciliation.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function recoverExpiredLeases(
  pool: Pool,
): Promise<{ returnedToPending: number; quarantined: number }> {
  const result = await pool.query<{ state: string }>(
    `UPDATE jobs
        SET state = CASE
              WHEN effect_started_at IS NOT NULL THEN 'NEEDS_RECONCILIATION'
              ELSE 'PENDING'
            END,
            lease_owner = NULL,
            lease_expires_at = NULL,
            claim_token = NULL,
            last_error = COALESCE(last_error, 'Lease expired before the job finished'),
            updated_at = now()
      WHERE state = 'CLAIMED' AND lease_expires_at <= now()
      RETURNING state`,
    [],
  );

  let returnedToPending = 0;
  let quarantined = 0;
  for (const row of result.rows) {
    if (row.state === JobState.NEEDS_RECONCILIATION) {
      quarantined += 1;
    } else {
      returnedToPending += 1;
    }
  }
  return { returnedToPending, quarantined };
}

/**
 * Closes a quarantined job once its real outcome has been established.
 *
 * Reconciliation is a deliberate step: something has to read the provider or
 * the chain and decide what actually happened. Only then may the job be
 * closed. This never puts the job back to PENDING, so nothing is resent by
 * accident.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   jobId - Job in NEEDS_RECONCILIATION.
 *   outcome - DONE when the effect completed, FAILED when it did not.
 *   reason - Redacted note recording what was found.
 *
 * Returns:
 *   True when the job was quarantined and has now been closed.
 *
 * Errors:
 *   Error - If outcome is not DONE or FAILED.
 */
export async function resolveReconciliation(
  pool: Pool,
  jobId: string,
  outcome: "DONE" | "FAILED",
  reason: string,
): Promise<boolean> {
  if (outcome !== "DONE" && outcome !== "FAILED") {
    throw new Error("Reconciliation outcome must be DONE or FAILED");
  }
  const result = await pool.query(
    `UPDATE jobs
        SET state = $2, last_error = $3, updated_at = now()
      WHERE job_id = $1::bigint AND state = 'NEEDS_RECONCILIATION'`,
    [jobId, outcome, reason.slice(0, MAX_ERROR_LENGTH)],
  );
  return result.rowCount === 1;
}

/**
 * Reads one job by id.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   jobId - Job to read.
 *
 * Returns:
 *   The job, or null when no such row exists.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function readJob(
  client: Pool | PoolClient,
  jobId: string,
): Promise<Job | null> {
  const result = await client.query(
    `SELECT ${JOB_COLUMNS} FROM jobs WHERE job_id = $1::bigint`,
    [jobId],
  );
  const row = result.rows[0];
  return row === undefined ? null : rowToJob(row);
}

/**
 * Counts jobs in each state, for the readiness probe and for operators.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   A count per state. States with no rows are absent.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function countJobsByState(pool: Pool): Promise<Record<string, number>> {
  const result = await pool.query<{ state: string; total: string }>(
    "SELECT state, count(*)::text AS total FROM jobs GROUP BY state",
  );
  const counts: Record<string, number> = {};
  for (const row of result.rows) {
    counts[row.state] = Number(row.total);
  }
  return counts;
}
