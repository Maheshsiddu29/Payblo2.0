import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { createPool } from "../src/db.ts";

/**
 * Migration 003_claim_fencing against a database that already has CLAIMED
 * jobs, including one whose external effect has already started.
 *
 * This is deliberately not exercised through runMigrations: that helper
 * applies every outstanding file in one call, so testing migration 003 in
 * isolation against a pre-seeded jobs table means applying 001 and 002
 * directly first, seeding rows by hand the way a live system would already
 * hold them, and only then running 003 on its own.
 */
const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();
const MIGRATIONS_DIR = join(import.meta.dirname, "..", "src", "migrations");

/**
 * Reads one migration file's SQL text.
 *
 * Inputs:
 *   name - File name under src/migrations.
 *
 * Returns:
 *   The file's contents.
 *
 * Errors:
 *   Error - If the file cannot be read.
 */
async function migrationSql(name: string): Promise<string> {
  return readFile(join(MIGRATIONS_DIR, name), "utf8");
}

/**
 * Inserts a jobs row directly, at the column set 001_init.sql and
 * 002_chain_cursor.sql define, with no claim_token column: migration 003 has
 * not run yet in these tests.
 *
 * Inputs:
 *   pool - Pool connected to the pre-003 schema.
 *   state - PENDING or CLAIMED.
 *   effectStarted - True to also set effect_started_at.
 *
 * Returns:
 *   The new job id.
 *
 * Errors:
 *   DatabaseError - If the insert fails.
 */
async function insertPre003Job(
  pool: Pool,
  state: "PENDING" | "CLAIMED",
  effectStarted: boolean,
): Promise<string> {
  const leased = state === "CLAIMED";
  const result = await pool.query<{ job_id: string }>(
    `INSERT INTO jobs (kind, dedupe_key, state, lease_owner, lease_expires_at, effect_started_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING job_id::text AS job_id`,
    [
      "START_PAYOUT",
      `pre003:${randomBytes(8).toString("hex")}`,
      state,
      leased ? "worker-before-upgrade" : null,
      leased ? new Date(Date.now() + 60_000) : null,
      effectStarted ? new Date() : null,
    ],
  );
  return result.rows[0]!.job_id;
}

describe(
  "migration 003 against a database with existing claimed jobs",
  {
    skip:
      testDatabaseUrl === ""
        ? "TEST_DATABASE_URL is not set, so the migration-safety suite cannot run"
        : false,
  },
  () => {
    let pool: Pool;
    let schema: string;

    before(async () => {
      schema = `payblo_migsafe_${randomBytes(6).toString("hex")}`;
      const setup = createPool(testDatabaseUrl, 2);
      await setup.query(`CREATE SCHEMA ${schema}`);
      await setup.end();
      pool = createPool(testDatabaseUrl, 4, schema);
      await pool.query(await migrationSql("001_init.sql"));
      await pool.query(await migrationSql("002_chain_cursor.sql"));
    });

    after(async () => {
      await pool.end();
      const teardown = createPool(testDatabaseUrl, 2);
      await teardown.query(`DROP SCHEMA ${schema} CASCADE`);
      await teardown.end();
    });

    it("refuses to run while a claimed job's effect has already started", async () => {
      await insertPre003Job(pool, "PENDING", false);
      const started = await insertPre003Job(pool, "CLAIMED", true);
      const sql = await migrationSql("003_claim_fencing.sql");

      await assert.rejects(() => pool.query(sql), /drained queue/);

      // The refusal must not have touched the schema or the row: no partial
      // ALTER, and the effect-started job is exactly as it was, never
      // silently moved toward being replayed. information_schema.columns
      // lists every schema visible to this role, not only the one on this
      // pool's search_path, so the lookup is qualified by schema name:
      // other suites running concurrently against the same database already
      // have their own post-003 jobs table.
      const columns = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'jobs' AND column_name = 'claim_token'`,
        [schema],
      );
      assert.equal(columns.rowCount, 0);
      const row = await pool.query<{ state: string }>(
        "SELECT state FROM jobs WHERE job_id = $1::bigint",
        [started],
      );
      assert.equal(row.rows[0]?.state, "CLAIMED");

      // This suite's remaining tests share this schema and expect to start
      // from a drained queue; leaving this CLAIMED row behind would make the
      // next migration attempt fail for a reason this test did not create.
      await pool.query("DELETE FROM jobs WHERE job_id = ANY($1::bigint[])", [
        [started],
      ]);
    });

    it("refuses to run while a claimed job's effect has not started either", async () => {
      // Not just the started case: a worker could call markEffectStarted at
      // the exact moment of migration, a race this check cannot see, so any
      // CLAIMED row blocks it, not only the ones already known to be unsafe.
      const claimed = await insertPre003Job(pool, "CLAIMED", false);
      const sql = await migrationSql("003_claim_fencing.sql");

      await assert.rejects(() => pool.query(sql), /drained queue/);

      const row = await pool.query<{ state: string }>(
        "SELECT state FROM jobs WHERE job_id = $1::bigint",
        [claimed],
      );
      assert.equal(row.rows[0]?.state, "CLAIMED");

      // Same reason as the previous test: leave the schema drained for the
      // one that follows.
      await pool.query("DELETE FROM jobs WHERE job_id = $1::bigint", [claimed]);
    });

    it("succeeds once the queue is drained, and fences the claim that follows", async () => {
      const stranded = await insertPre003Job(pool, "CLAIMED", true);

      // The drain procedure migration 003 requires: a stopped worker fleet's
      // lease recovery returns a not-yet-started claim to PENDING and
      // quarantines a started one, exactly as recoverExpiredLeases does after
      // the upgrade. Done here with the pre-003 column set, since claim_token
      // does not exist until the migration below runs.
      await pool.query(
        `UPDATE jobs
            SET state = 'NEEDS_RECONCILIATION', lease_owner = NULL, lease_expires_at = NULL
          WHERE job_id = $1::bigint`,
        [stranded],
      );

      await pool.query(await migrationSql("003_claim_fencing.sql"));

      const columns = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'jobs' AND column_name = 'claim_token'`,
        [schema],
      );
      assert.equal(columns.rowCount, 1);

      // The new constraint is live: a CLAIMED row without a claim_token is
      // rejected, which is the exact gap this migration closes.
      await assert.rejects(
        () =>
          pool.query(
            `INSERT INTO jobs (kind, dedupe_key, state, lease_owner, lease_expires_at)
             VALUES ('START_PAYOUT', $1, 'CLAIMED', 'worker-x', now() + interval '30 seconds')`,
            [`post003:${randomBytes(8).toString("hex")}`],
          ),
        /jobs_lease_matches_state/,
      );
    });
    it("migration 004 refuses legacy order projections without deleting their data", async () => {
      const intentId = `0x${randomBytes(32).toString("hex")}`;
      const orderId = `0x${randomBytes(32).toString("hex")}`;
      const owner = `0x${"11".repeat(20)}`;
      const asset = `0x${"22".repeat(20)}`;
      const vault = `0x${"33".repeat(20)}`;
      const txHash = `0x${randomBytes(32).toString("hex")}`;
      await pool.query(`INSERT INTO intents (
        intent_id, owner_id, owner_address, idempotency_key, request_digest,
        recipient_commitment, recipient_ciphertext, recipient_iv, recipient_tag, recipient_salt,
        settlement_asset, max_debit_usdc, max_fee_usdc, min_inr_paise, risk_preference, deadline_seconds
      ) VALUES ($1, 'legacy', $2, 'legacy', $1, $1, $3, $4, $5, $1, $6, 100, 1, 1, 'BALANCED', 4000000000)`,
      [intentId, owner, randomBytes(16), randomBytes(12), randomBytes(16), asset]);
      await pool.query(`INSERT INTO orders (order_id, intent_id, owner_address, state, chain_id, vault_address)
        VALUES ($1,$2,$3,'LOCKED',296,$4)`, [orderId, intentId, owner, vault]);
      await pool.query(`INSERT INTO chain_receipts (chain_id, tx_hash, log_index, order_id, kind)
        VALUES (296,$1,0,$2,'OrderCreated')`, [txHash, orderId]);
      const sql = await migrationSql("004_monotonic_projection.sql");
      await assert.rejects(() => pool.query(sql), /fresh pre-deployment projection/);
      assert.equal((await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [orderId])).rowCount, 1);
      assert.equal((await pool.query("SELECT 1 FROM chain_receipts WHERE tx_hash = $1", [txHash])).rowCount, 1);
      const columns = await pool.query(`SELECT 1 FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'orders' AND column_name = 'last_block_number'`, [schema]);
      assert.equal(columns.rowCount, 0);
    });
  },
);
