import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import type { PersistenceConfig } from "../src/config.ts";
import { MigrationNotApprovedError, createPool, parseMigrationApprovals, runMigrations } from "../src/db.ts";
import { JobKind, JobState, claimJob, enqueueJob, readJob } from "../src/jobs.ts";
import { type JobHandler, runOnce } from "../src/worker.ts";

/**
 * Rollout safety for Payblo 2.0 on a database that already runs the earlier
 * system: the migration gate, migration compatibility with existing rows, and
 * earlier and new workers sharing one jobs table.
 *
 * Needs a scratch database in TEST_DATABASE_URL. Each case uses its own
 * schema and drops it.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the rollout suite cannot run" : false;
const MIGRATIONS_DIR = join(import.meta.dirname, "..", "src", "migrations");
const V2_MIGRATION = "014_v2_payments.sql";
const SETTLEMENT_MIGRATION = "015_v2_usd_settlement.sql";
const LENDING_MIGRATION = "016_v2_lending.sql";
const PAYMENT_CODES_MIGRATION = "017_v2_payment_codes.sql";
const LATENCY_MIGRATION = "018_v2_latency_instrumentation.sql";
const INTEGRITY_MIGRATION = "019_v2_operation_integrity.sql";
const RECIPIENTS_MIGRATION = "020_v2_remittance_recipients.sql";
const REMITTANCE_SETTLEMENT_MIGRATION = "021_v2_remittance_settlement.sql";
const PAYOUT_AUTHORIZATION_MIGRATION = "022_v2_payout_authorizations.sql";
const BENEFICIARY_REGISTRATION_MIGRATION = "023_v2_beneficiary_registrations.sql";
const PRICE_PROTECTION_MIGRATION = "024_v2_price_protection.sql";
const MERCHANT_WALLET_ACCESS_MIGRATION = "025_v2_merchant_wallet_access.sql";
const INR_REMITTANCE_MIGRATION = "026_v2_inr_remittance.sql";
const CUSTOMER_REFUNDS_MIGRATION = "027_v2_customer_refunds.sql";
const V2_MIGRATIONS = [V2_MIGRATION, SETTLEMENT_MIGRATION, LENDING_MIGRATION, PAYMENT_CODES_MIGRATION, LATENCY_MIGRATION, INTEGRITY_MIGRATION, RECIPIENTS_MIGRATION,
  REMITTANCE_SETTLEMENT_MIGRATION, PAYOUT_AUTHORIZATION_MIGRATION, BENEFICIARY_REGISTRATION_MIGRATION, PRICE_PROTECTION_MIGRATION, MERCHANT_WALLET_ACCESS_MIGRATION, INR_REMITTANCE_MIGRATION, CUSTOMER_REFUNDS_MIGRATION];
const V2_KIND = "V2_RECONCILE_TRANSACTION";
const LEGACY_KINDS = Object.values(JobKind);

/** Only the lease length is read by the worker in these cases. */
const WORKER_CONFIG = { jobLeaseSeconds: 30 } as PersistenceConfig;

const schemas: string[] = [];
let admin: Pool;

/**
 * Creates an empty schema and a pool bound to it.
 *
 * Inputs: none.
 *
 * Returns:
 *   A pool whose search path is the new schema.
 *
 * Errors:
 *   DatabaseError codes if the scratch database refuses the schema.
 */
async function freshSchema(): Promise<Pool> {
  const schema = `payblo_rollout_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  schemas.push(schema);
  return createPool(TEST_DATABASE_URL, 12, schema);
}

/**
 * Applies the earlier migrations 001 to 013 directly, the way an existing
 * deployment already holds them, and records them as applied.
 *
 * Inputs:
 *   pool - Pool bound to an empty schema.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Whatever PostgreSQL raises for the SQL.
 */
async function applyEarlierMigrations(pool: Pool): Promise<void> {
  await pool.query("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql") && name < "014").sort();
  assert.equal(files.length, 13);
  for (const name of files) {
    await pool.query(await readFile(join(MIGRATIONS_DIR, name), "utf8"));
    await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
  }
}

/**
 * Describes every column of every table outside the v2 prefix.
 *
 * Inputs:
 *   pool - Pool bound to the schema under test.
 *
 * Returns:
 *   One line per column: table, column, type, nullability and default.
 *
 * Errors:
 *   Whatever PostgreSQL raises.
 */
async function earlierSchemaShape(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ line: string }>(
    `SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '') AS line
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name NOT LIKE 'v2\\_%'
      ORDER BY table_name, ordinal_position`,
  );
  return result.rows.map((row) => row.line);
}

describe("v2 rollout safety", { skip }, () => {
  before(() => {
    admin = createPool(TEST_DATABASE_URL, 2);
  });

  after(async () => {
    for (const schema of schemas) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
    await admin.end();
  });

  it("parses approvals strictly", () => {
    assert.deepEqual([...parseMigrationApprovals(undefined)], []);
    assert.deepEqual([...parseMigrationApprovals(" 014_v2_payments.sql , ")], [V2_MIGRATION]);
    assert.throws(() => parseMigrationApprovals("014"), Error);
    assert.throws(() => parseMigrationApprovals("../014_v2_payments.sql"), Error);
  });

  it("refuses an unapproved gated migration and applies nothing", async () => {
    const pool = await freshSchema();
    try {
      await assert.rejects(
        () => runMigrations(pool, { mode: "gated", approved: new Set() }),
        (error: unknown) => error instanceof MigrationNotApprovedError && error.pending.includes(V2_MIGRATION),
      );
      const recorded = await pool.query("SELECT count(*)::int AS count FROM schema_migrations");
      assert.equal(recorded.rows[0].count, 0);
    } finally {
      await pool.end();
    }
  });

  it("applies an approved migration once and is a no-op afterwards", async () => {
    const pool = await freshSchema();
    try {
      const applied = await runMigrations(pool, { mode: "gated", approved: new Set(V2_MIGRATIONS) });
      assert.deepEqual(applied.slice(-V2_MIGRATIONS.length), V2_MIGRATIONS);
      assert.deepEqual(await runMigrations(pool, { mode: "gated", approved: new Set() }), []);
    } finally {
      await pool.end();
    }
  });

  it("refuses to start with the settlement migration pending when only 014 is approved", async () => {
    const pool = await freshSchema();
    try {
      await assert.rejects(
        () => runMigrations(pool, { mode: "gated", approved: new Set([V2_MIGRATION]) }),
        (error: unknown) => error instanceof MigrationNotApprovedError && error.pending.includes(SETTLEMENT_MIGRATION) && !error.pending.includes(V2_MIGRATION),
      );
      const tables = await pool.query("SELECT to_regclass('v2_payment_intents') AS v2, to_regclass('v2_usd_payouts') AS usd");
      assert.equal(tables.rows[0].v2, null);
      assert.equal(tables.rows[0].usd, null);
    } finally {
      await pool.end();
    }
  });

  it("refuses to start, applying nothing, until lending 016, payment codes 017, latency 018, integrity 019, recipients 020, remittance 021, payout authorization 022, beneficiary registration 023, price protection 024 and merchant wallet access 025 are each approved", async () => {
    const pool = await freshSchema();
    try {
      const gated = [LENDING_MIGRATION, PAYMENT_CODES_MIGRATION, LATENCY_MIGRATION, INTEGRITY_MIGRATION, RECIPIENTS_MIGRATION, REMITTANCE_SETTLEMENT_MIGRATION,
        PAYOUT_AUTHORIZATION_MIGRATION, BENEFICIARY_REGISTRATION_MIGRATION, PRICE_PROTECTION_MIGRATION, MERCHANT_WALLET_ACCESS_MIGRATION, INR_REMITTANCE_MIGRATION, CUSTOMER_REFUNDS_MIGRATION];
      await assert.rejects(
        () => runMigrations(pool, { mode: "gated", approved: new Set([V2_MIGRATION, SETTLEMENT_MIGRATION]) }),
        (error: unknown) => error instanceof MigrationNotApprovedError && JSON.stringify(error.pending) === JSON.stringify(gated),
      );
      for (const missing of gated) {
        await assert.rejects(
          () => runMigrations(pool, { mode: "gated", approved: new Set(V2_MIGRATIONS.filter((name) => name !== missing)) }),
          (error: unknown) => error instanceof MigrationNotApprovedError && error.pending.length === 1 && error.pending[0] === missing,
          `${missing} alone unapproved`,
        );
      }
      const tables = await pool.query("SELECT to_regclass('v2_payment_intents') AS v2, to_regclass('v2_lend_positions') AS positions, to_regclass('v2_payment_codes') AS codes");
      assert.deepEqual([tables.rows[0].v2, tables.rows[0].positions, tables.rows[0].codes], [null, null, null], "nothing is applied while any approval is missing");
      await runMigrations(pool, { mode: "gated", approved: new Set(V2_MIGRATIONS) });
      // Only this test's schema: other test files create and drop schemas concurrently.
      const check = await pool.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'v2_funding_quotes_route_check'
        AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`);
      assert.match(check.rows[0].d, /JUPITER_LEND_BORROW/);
    } finally {
      await pool.end();
    }
  });

  it("adds the v2 schema to an existing deployment without changing earlier tables or rows", async () => {
    const pool = await freshSchema();
    try {
      await applyEarlierMigrations(pool);
      const { jobId } = await enqueueJob(pool, { kind: JobKind.OBSERVE_ORDER, dedupeKey: `earlier:${randomBytes(4).toString("hex")}` });
      const shapeBefore = await earlierSchemaShape(pool);

      await assert.rejects(() => runMigrations(pool, { mode: "gated", approved: new Set() }), MigrationNotApprovedError);
      const tablesWhileBlocked = await pool.query("SELECT to_regclass('v2_payment_intents') AS table");
      assert.equal(tablesWhileBlocked.rows[0].table, null);

      assert.deepEqual(await runMigrations(pool, { mode: "gated", approved: new Set(V2_MIGRATIONS) }), V2_MIGRATIONS);
      assert.deepEqual(await earlierSchemaShape(pool), shapeBefore);
      assert.equal((await readJob(pool, jobId))?.state, JobState.PENDING);
      const claimed = await claimJob(pool, "earlier-worker", 30, LEGACY_KINDS);
      assert.equal(claimed?.jobId, jobId);
    } finally {
      await pool.end();
    }
  });

  it("keeps earlier and v2 workers on their own jobs when they run concurrently", async () => {
    const pool = await freshSchema();
    try {
      await runMigrations(pool, { mode: "local-scratch" });
      const earlierJobs: string[] = [];
      const v2Jobs: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        earlierJobs.push((await enqueueJob(pool, { kind: JobKind.OBSERVE_ORDER, dedupeKey: `observe:${index}` })).jobId);
        v2Jobs.push((await enqueueJob(pool, { kind: V2_KIND, dedupeKey: `v2:reconcile:${index}` })).jobId);
      }

      const handledBy = new Map<string, string[]>();
      /**
       * Builds a handler that records which worker type ran a job.
       *
       * Inputs:
       *   workerType - Label recorded per job.
       *
       * Returns:
       *   A handler that only records.
       *
       * Errors: None.
       */
      const recordAs = (workerType: string): JobHandler => async (job) => {
        handledBy.set(job.jobId, [...(handledBy.get(job.jobId) ?? []), workerType]);
      };
      const earlierHandlers = Object.fromEntries(LEGACY_KINDS.map((kind) => [kind, recordAs("earlier")]));
      const v2Handlers = { [V2_KIND]: recordAs("v2") };

      /**
       * Runs one worker until it finds nothing it supports.
       *
       * Inputs:
       *   handlers - The worker's handler registry.
       *   workerId - Lease owner label.
       *
       * Returns: nothing.
       *
       * Errors:
       *   AssertionError - If a pass fails a job.
       */
      const drain = async (handlers: Record<string, JobHandler>, workerId: string): Promise<void> => {
        for (;;) {
          const tick = await runOnce({ pool, config: WORKER_CONFIG, handlers, workerId });
          assert.notEqual(tick.outcome, "failed", JSON.stringify(tick));
          if (tick.outcome === "idle") {
            return;
          }
        }
      };
      await Promise.all([
        drain(earlierHandlers, "earlier-1"), drain(earlierHandlers, "earlier-2"), drain(earlierHandlers, "earlier-3"),
        drain(v2Handlers, "v2-1"), drain(v2Handlers, "v2-2"), drain(v2Handlers, "v2-3"),
      ]);

      for (const jobId of earlierJobs) {
        assert.deepEqual(handledBy.get(jobId), ["earlier"], `earlier job ${jobId}`);
      }
      for (const jobId of v2Jobs) {
        assert.deepEqual(handledBy.get(jobId), ["v2"], `v2 job ${jobId}`);
        const job = await readJob(pool, jobId);
        assert.equal(job?.state, JobState.DONE);
        assert.equal(job?.attemptsMade, 1);
      }
    } finally {
      await pool.end();
    }
  });

  it("leaves a v2 job untouched when only earlier workers run", async () => {
    const pool = await freshSchema();
    try {
      await runMigrations(pool, { mode: "local-scratch" });
      const { jobId } = await enqueueJob(pool, { kind: V2_KIND, dedupeKey: "v2:reconcile:only" });
      const tick = await runOnce({
        pool, config: WORKER_CONFIG, workerId: "earlier-only",
        handlers: Object.fromEntries(LEGACY_KINDS.map((kind) => [kind, async () => undefined])),
      });
      assert.equal(tick.outcome, "idle");
      const job = await readJob(pool, jobId);
      assert.equal(job?.state, JobState.PENDING);
      assert.equal(job?.attemptsMade, 0);
    } finally {
      await pool.end();
    }
  });

  it("hands one job to exactly one of many concurrent claimers", async () => {
    const pool = await freshSchema();
    try {
      await runMigrations(pool, { mode: "local-scratch" });
      const { jobId } = await enqueueJob(pool, { kind: V2_KIND, dedupeKey: "v2:reconcile:contended" });
      const claims = await Promise.all(
        Array.from({ length: 8 }, (_, index) => claimJob(pool, `claimer-${index}`, 30, [V2_KIND])),
      );
      const winners = claims.filter((claim) => claim !== null);
      assert.equal(winners.length, 1);
      assert.equal(winners[0]?.jobId, jobId);
      assert.equal(await claimJob(pool, "late", 30, []), null);
    } finally {
      await pool.end();
    }
  });
});
