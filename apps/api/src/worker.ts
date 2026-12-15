import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PersistenceConfig } from "./config.ts";
import {
  type Job,
  type JobState,
  claimJob,
  completeJob,
  failJob,
  markEffectStarted,
  recoverExpiredLeases,
  redactError,
} from "./jobs.ts";

/**
 * What a handler is given when it runs.
 *
 * beginEffect is the safety gate. A handler that touches a chain or a payout
 * provider must call it first and must stop if it returns false, because a
 * false result means this worker no longer holds the lease and another worker
 * may already be on the job.
 */
/**
 * How often expired leases are swept, in milliseconds.
 *
 * Short enough that a stranded job waits seconds, not until a restart. Long
 * enough that the sweep does not add a query to every single pass of a busy
 * queue.
 */
export const LEASE_SWEEP_INTERVAL_MS = 5_000;

export type HandlerContext = {
  pool: Pool;
  config: PersistenceConfig;
  beginEffect: () => Promise<boolean>;
};

export type JobHandler = (job: Job, context: HandlerContext) => Promise<void>;

export type WorkerDeps = {
  pool: Pool;
  config: PersistenceConfig;
  /** Handler per job kind. The worker claims only these kinds. */
  handlers: Readonly<Record<string, JobHandler>>;
  /** Identifies this worker on the rows it claims. Defaults to a random id. */
  workerId?: string;
};

/** What one pass of the worker did. */
export type WorkerTick =
  | { outcome: "idle" }
  | { outcome: "completed"; jobId: string; kind: string }
  | { outcome: "failed"; jobId: string; kind: string; state: JobState; reason: string };

/**
 * Returns jobs stranded by a previous process.
 *
 * Call this when the worker starts. A job whose effect never began runs
 * again. A job that had already started an external effect is quarantined,
 * because this process cannot know whether the payout or the transaction went
 * through, and resending it could pay twice.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   returnedToPending - Jobs that will run again.
 *   quarantined - Jobs now waiting for reconciliation.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function recoverOnStart(
  pool: Pool,
): Promise<{ returnedToPending: number; quarantined: number }> {
  return recoverExpiredLeases(pool);
}

/**
 * Claims at most one job and runs its handler to completion.
 *
 * A handler that throws never decides its own retry. failJob applies the rule:
 * if the effect had started, the job is quarantined rather than retried.
 *
 * Inputs:
 *   deps.pool - Open connection pool.
 *   deps.config - Persistence settings, for the lease length.
 *   deps.handlers - Handler per job kind.
 *   deps.workerId - Identifier recorded on the claimed row.
 *
 * Returns:
 *   What the pass did. "idle" when no job was runnable.
 *
 * Errors:
 *   Error - If completing or failing the job did not update a row, which means
 *   the lease was lost while the handler ran. The job is left for lease
 *   recovery rather than forced into a state this worker no longer owns.
 */
export async function runOnce(deps: WorkerDeps): Promise<WorkerTick> {
  const workerId = deps.workerId ?? randomUUID();
  const claimed = await claimJob(deps.pool, workerId, deps.config.jobLeaseSeconds, Object.keys(deps.handlers));
  if (claimed === null) {
    return { outcome: "idle" };
  }
  // A job returned by claimJob always holds the token of its claim. Anything
  // else would mean the row was not claimed, and proceeding would act with no
  // fence at all, so it is refused rather than passed through as undefined.
  if (claimed.claimToken === null) {
    throw new Error(`Job ${claimed.jobId} came back from claimJob without a claim token`);
  }
  const job = { ...claimed, claimToken: claimed.claimToken };

  const handler = deps.handlers[job.kind];
  if (handler === undefined) {
    const reason = `No handler is registered for job kind ${job.kind}`;
    const state = await failJob(deps.pool, job.jobId, job.claimToken, reason);
    return { outcome: "failed", jobId: job.jobId, kind: job.kind, state, reason };
  }

  const context: HandlerContext = {
    pool: deps.pool,
    config: deps.config,
    beginEffect: () => markEffectStarted(deps.pool, job.jobId, job.claimToken),
  };

  try {
    await handler(job, context);
  } catch (error) {
    const reason = redactError(error);
    const state = await failJob(deps.pool, job.jobId, job.claimToken, reason);
    return { outcome: "failed", jobId: job.jobId, kind: job.kind, state, reason };
  }

  const completed = await completeJob(deps.pool, job.jobId, job.claimToken);
  if (!completed) {
    throw new Error(
      `Job ${job.jobId} could not be completed because the lease was no longer held`,
    );
  }
  return { outcome: "completed", jobId: job.jobId, kind: job.kind };
}

/**
 * Runs the worker until it is stopped.
 *
 * The loop recovers stranded jobs once at startup, then drains the queue and
 * sleeps when it is empty. Lease recovery runs again on every idle pass, so a
 * worker that died mid-job is cleaned up by whichever worker is still alive.
 *
 * Inputs:
 *   deps - Pool, settings and handlers.
 *   pollIntervalMs - How long to sleep when the queue is empty. Defaults to 500.
 *   onTick - Called after each pass. Use it to log or to count.
 *
 * Returns:
 *   stop - Resolves once the current pass has finished and the loop has ended.
 *
 * Errors: None. A failure inside a pass is reported through onTick and the
 * loop continues, because one bad job must not stop the queue.
 */
export function startWorker(
  deps: WorkerDeps,
  pollIntervalMs = 500,
  onTick?: (tick: WorkerTick | { outcome: "error"; reason: string }) => void,
): { stop: () => Promise<void> } {
  let running = true;
  let settled: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    settled = resolve;
  });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      // A pending timer must not hold the process open during shutdown.
      timer.unref();
    });

  const loop = async (): Promise<void> => {
    try {
      await recoverOnStart(deps.pool);
    } catch (error) {
      onTick?.({ outcome: "error", reason: redactError(error) });
    }

    // Recovery is swept on a fixed cadence, not only when the queue goes idle.
    // Recovering only on idle stranded expired leases for as long as the queue
    // stayed busy, and a busy queue is the one that accumulates them.
    let lastSweep = 0;
    while (running) {
      try {
        const now = Date.now();
        if (now - lastSweep >= LEASE_SWEEP_INTERVAL_MS) {
          lastSweep = now;
          await recoverExpiredLeases(deps.pool);
        }
        const tick = await runOnce(deps);
        onTick?.(tick);
        if (tick.outcome === "idle") {
          await sleep(pollIntervalMs);
        }
      } catch (error) {
        onTick?.({ outcome: "error", reason: redactError(error) });
        await sleep(pollIntervalMs);
      }
    }
    settled();
  };

  void loop();

  return {
    stop: async (): Promise<void> => {
      running = false;
      await finished;
    },
  };
}
