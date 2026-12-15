import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { createPool, runMigrations } from "../src/db.ts";
import { startWorker, LEASE_SWEEP_INTERVAL_MS } from "../src/worker.ts";
import {
  JobState,
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  markEffectStarted,
  readJob,
  recoverExpiredLeases,
  JobKind,
} from "../src/jobs.ts";

/** Every job kind the legacy worker handles. Claims are filtered to these. */
const LEGACY_TEST_KINDS = Object.values(JobKind);

const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();

/**
 * Returns the claim token of a job a test has just claimed.
 *
 * Inputs:
 *   job - A job returned by claimJob, or null.
 *
 * Returns:
 *   The claim token.
 *
 * Errors:
 *   AssertionError - If the job is missing or carries no token, which would
 *   mean a fenced test ran without a fence.
 */
function tokenOf(job: { claimToken: string | null } | null): string {
  assert.ok(job !== null, "expected a claimed job");
  assert.ok(job.claimToken !== null, "a claimed job must carry its claim token");
  return job.claimToken;
}

/**
 * Makes a claim's lease expire now, as a crashed or stalled worker leaves it.
 *
 * Inputs:
 *   pool - Pool the test writes through.
 *   jobId - Job whose lease should lapse.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DatabaseError - If the update fails.
 */
async function expireLease(pool: Pool, jobId: string): Promise<void> {
  // Only a claimed job holds a lease. Writing one onto an unclaimed row would
  // violate jobs_lease_matches_state, so this is a no-op on anything else.
  await pool.query(
    `UPDATE jobs SET lease_expires_at = now() - interval '1 second'
      WHERE job_id = $1::bigint AND state = 'CLAIMED'`,
    [jobId],
  );
}

describe(
  "claim fencing (EX03-01)",
  {
    skip:
      testDatabaseUrl === ""
        ? "TEST_DATABASE_URL is not set, so the fencing suite cannot run"
        : false,
  },
  () => {
    let pool: Pool;
    let schema: string;

    before(async () => {
      schema = `payblo_fence_${randomBytes(6).toString("hex")}`;
      const setup = createPool(testDatabaseUrl, 2);
      await setup.query(`CREATE SCHEMA ${schema}`);
      await setup.end();
      pool = createPool(testDatabaseUrl, 8, schema);
      await runMigrations(pool, { mode: "local-scratch" });
    });

    after(async () => {
      await pool.end();
      const teardown = createPool(testDatabaseUrl, 2);
      await teardown.query(`DROP SCHEMA ${schema} CASCADE`);
      await teardown.end();
    });

    /**
     * Enqueues a fresh job so each test owns its own row.
     *
     * Inputs:
     *   kind - Job kind to enqueue.
     *
     * Returns:
     *   The new job id.
     *
     * Errors:
     *   DatabaseError - If the insert fails.
     */
    async function freshJob(kind: string): Promise<string> {
      const { jobId } = await enqueueJob(pool, {
        kind,
        dedupeKey: `${kind}:${randomBytes(8).toString("hex")}`,
        maxAttempts: 5,
      });
      return jobId;
    }

    it("gives every claim its own token", async () => {
      const jobId = await freshJob("OBSERVE_ORDER");
      const first = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      assert.equal(first?.jobId, jobId);
      assert.ok(first?.claimToken);
      await expireLease(pool, jobId);
      await recoverExpiredLeases(pool);
      const second = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      assert.equal(second?.jobId, jobId);
      assert.notEqual(second?.claimToken, first?.claimToken);
    });

    it("lets two workers race for one job after lease expiry and only one start the effect", async () => {
      const jobId = await freshJob("START_PAYOUT");
      const stale = await claimJob(pool, "worker-stale", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, jobId);
      await recoverExpiredLeases(pool);
      const fresh = await claimJob(pool, "worker-fresh", 30, LEGACY_TEST_KINDS);
      assert.equal(fresh?.jobId, jobId);

      // The stale worker wakes up and tries to begin the effect. Its claim is
      // no longer current, so it must not be granted permission.
      assert.equal(await markEffectStarted(pool, jobId, tokenOf(stale)), false);
      // The current claim gets exactly one permission.
      assert.equal(await markEffectStarted(pool, jobId, tokenOf(fresh)), true);
      // And it is not granted again, so a second call cannot reopen the effect.
      assert.equal(await markEffectStarted(pool, jobId, tokenOf(fresh)), false);
    });

    it("refuses a stale worker's completion after its job was re-claimed", async () => {
      const jobId = await freshJob("OBSERVE_ORDER");
      const stale = await claimJob(pool, "worker-stale", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, jobId);
      await recoverExpiredLeases(pool);
      const fresh = await claimJob(pool, "worker-fresh", 30, LEGACY_TEST_KINDS);

      assert.equal(await completeJob(pool, jobId, tokenOf(stale)), false);
      // The job must still be held by the current claim, untouched.
      const job = await readJob(pool, jobId);
      assert.equal(job?.state, JobState.CLAIMED);
      assert.equal(await completeJob(pool, jobId, tokenOf(fresh)), true);
    });

    it("refuses a stale worker's failure after its job was re-claimed", async () => {
      const jobId = await freshJob("OBSERVE_ORDER");
      const stale = await claimJob(pool, "worker-stale", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, jobId);
      await recoverExpiredLeases(pool);
      const fresh = await claimJob(pool, "worker-fresh", 30, LEGACY_TEST_KINDS);

      const before = await readJob(pool, jobId);
      await assert.rejects(() => failJob(pool, jobId, tokenOf(stale), "stale failure"));
      const job = await readJob(pool, jobId);
      assert.equal(job?.state, JobState.CLAIMED);
      assert.equal(job?.lastError, before?.lastError);
      assert.notEqual(job?.lastError, "stale failure");
      await failJob(pool, jobId, tokenOf(fresh), "current failure");
    });

    it("refuses a second claim's completion made with the first claim's token", async () => {
      const jobId = await freshJob("OBSERVE_ORDER");
      const first = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, jobId);
      await recoverExpiredLeases(pool);
      const second = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      assert.equal(second?.jobId, jobId);

      // The same worker reclaiming the job must not be able to act on its old
      // claim. A worker identity is not a claim.
      assert.equal(await completeJob(pool, jobId, tokenOf(first)), false);
      assert.equal(await completeJob(pool, jobId, tokenOf(second)), true);
    });

    it("grants an effect permission only once across repeated calls", async () => {
      const jobId = await freshJob("START_PAYOUT");
      const claimed = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => markEffectStarted(pool, jobId, tokenOf(claimed))),
      );
      assert.equal(results.filter(Boolean).length, 1);
    });

    it("refuses to start an effect once the lease has lapsed, even for the same token", async () => {
      const jobId = await freshJob("START_PAYOUT");
      const claimed = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, jobId);
      assert.equal(await markEffectStarted(pool, jobId, tokenOf(claimed)), false);
      const job = await readJob(pool, jobId);
      assert.equal(job?.effectStarted, false);
    });

    it("quarantines an ambiguous external execution rather than resending it", async () => {
      const jobId = await freshJob("START_PAYOUT");
      const claimed = await claimJob(pool, "worker-died", 30, LEGACY_TEST_KINDS);
      assert.equal(await markEffectStarted(pool, jobId, tokenOf(claimed)), true);
      await expireLease(pool, jobId);
      const recovered = await recoverExpiredLeases(pool);
      assert.ok(recovered.quarantined >= 1);
      assert.equal((await readJob(pool, jobId))?.state, JobState.NEEDS_RECONCILIATION);
      // Nothing may claim it again: a second payout is the failure this prevents.
      // claimJob takes the oldest runnable job in the whole table, and earlier
      // tests leave runnable jobs behind, so the claim is checked by identity,
      // not by asserting the queue is empty.
      const next = await claimJob(pool, "worker-b", 30, LEGACY_TEST_KINDS);
      assert.notEqual(next?.jobId, jobId);
      assert.equal((await readJob(pool, jobId))?.state, JobState.NEEDS_RECONCILIATION);
    });

    it("recovers an expired lease while the queue is continuously busy", async () => {
      // Recovery used to run only at startup. A lapsed claim stays CLAIMED, and
      // claimJob selects only PENDING, so under steady load it was stranded.
      const stranded = await freshJob("OBSERVE_ORDER");
      await claimJob(pool, "worker-gone", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, stranded);

      for (let i = 0; i < 3; i += 1) {
        const busy = await freshJob("OBSERVE_ORDER");
        const c = await claimJob(pool, "worker-busy", 30, LEGACY_TEST_KINDS);
        assert.ok(c?.jobId !== undefined);
        await completeJob(pool, c!.jobId, tokenOf(c));
        void busy;
      }

      const recovered = await recoverExpiredLeases(pool);
      assert.ok(recovered.returnedToPending >= 1);
      assert.equal((await readJob(pool, stranded))?.state, JobState.PENDING);
    });

    it("the running worker sweeps an expired lease while the queue never goes idle", async () => {
      // The loop used to sweep only when a pass found nothing to do. A busy
      // queue never does, so this proves the sweep happens on its own cadence.
      const stranded = await freshJob("OBSERVE_ORDER");
      await claimJob(pool, "worker-gone", 30, LEGACY_TEST_KINDS);
      await expireLease(pool, stranded);

      // Keep the queue busy: a fresh runnable job is always available, so
      // runOnce never returns "idle".
      const handlers = {
        OBSERVE_ORDER: async () => {
          await freshJob("OBSERVE_ORDER");
        },
      };
      const seenIdle = { value: false };
      const worker = startWorker(
        {
          pool,
          config: { jobLeaseSeconds: 30 } as never,
          handlers,
          workerId: "busy-worker",
        },
        5,
        (tick) => {
          if (tick.outcome === "idle") seenIdle.value = true;
        },
      );

      // Recovery returns the job to PENDING, and a running worker then claims
      // and completes it. So the proof is that it reaches DONE at all: a job
      // left stranded in CLAIMED would never get there while the queue is busy.
      const deadline = Date.now() + LEASE_SWEEP_INTERVAL_MS * 3;
      let finished = false;
      while (Date.now() < deadline && !finished) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        finished = (await readJob(pool, stranded))?.state === JobState.DONE;
      }
      await worker.stop();

      assert.equal(seenIdle.value, false, "the queue must stay busy for this to mean anything");
      assert.equal(
        finished,
        true,
        "the stranded lease was never swept while busy; the job never completed",
      );
    });
  },
);
