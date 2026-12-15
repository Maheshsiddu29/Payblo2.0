import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createPool, DatabaseError, MIGRATION_LIMITS, runMigrations } from "../src/db.ts";

/**
 * The migration runner's lock and statement limits (M6.5 release blocker).
 *
 * A pending file that needs ACCESS EXCLUSIVE on a table a live transaction is
 * writing must fail within the lock limit, roll back whole and record
 * nothing, instead of queueing (and making every later request queue behind
 * it). The pooled connection must come back with the server's own settings.
 */
const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();
const MIGRATIONS_DIR = join(import.meta.dirname, "..", "src", "migrations");

/**
 * Reads the names recorded in schema_migrations.
 *
 * Inputs:
 *   pool - Pool bound to the test schema.
 *
 * Returns:
 *   Recorded file names, sorted.
 *
 * Errors:
 *   DatabaseError - If the query fails.
 */
async function recorded(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
  return result.rows.map((row) => row.name);
}

describe(
  "migration runner lock and statement limits",
  { skip: testDatabaseUrl === "" ? "TEST_DATABASE_URL is not set" : false },
  () => {
    const schema = `mig_limits_${randomBytes(6).toString("hex")}`;
    let admin: Pool;
    let pool: Pool;
    let writer: Pool;
    let defaults: { lock: string; statement: string };

    before(async () => {
      admin = createPool(testDatabaseUrl, 2);
      await admin.query(`CREATE SCHEMA ${schema}`);
      // One connection, so every check below sees the runner's own session.
      pool = createPool(testDatabaseUrl, 1, schema);
      writer = createPool(testDatabaseUrl, 1, schema);
      const lock = await pool.query<{ lock_timeout: string }>("SHOW lock_timeout");
      const statement = await pool.query<{ statement_timeout: string }>("SHOW statement_timeout");
      defaults = { lock: lock.rows[0]!.lock_timeout, statement: statement.rows[0]!.statement_timeout };
      // Bring the schema to 001-002 by hand, recorded the way the runner records them.
      await pool.query(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      for (const name of ["001_init.sql", "002_chain_cursor.sql"]) {
        await pool.query(await readFile(join(MIGRATIONS_DIR, name), "utf8"));
        await pool.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      }
    });

    after(async () => {
      await pool?.end();
      await writer?.end();
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin?.end();
    });

    it("defaults are bounded", () => {
      assert.equal(MIGRATION_LIMITS.lockTimeoutMs, 5_000);
      assert.equal(MIGRATION_LIMITS.statementTimeoutMs, 120_000);
    });

    it("refuses limits that are not positive integers", async () => {
      await assert.rejects(runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 0, statementTimeoutMs: 1 }), /positive integers/);
      await assert.rejects(runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 1.5, statementTimeoutMs: 1 }), /positive integers/);
      assert.deepEqual(await recorded(pool), ["001_init.sql", "002_chain_cursor.sql"]);
    });

    it("a file blocked by a live write fails within the lock limit, applies nothing and resets the session", async () => {
      const held: PoolClient = await writer.connect();
      try {
        await held.query("BEGIN");
        // An in-flight write on jobs; 003 needs ACCESS EXCLUSIVE on jobs.
        await held.query("LOCK TABLE jobs IN ROW EXCLUSIVE MODE");
        const started = Date.now();
        await assert.rejects(
          runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 300, statementTimeoutMs: 120_000 }),
          (error: unknown) => {
            assert.ok(error instanceof DatabaseError);
            assert.match(error.message, /Migration 003_claim_fencing\.sql failed/);
            assert.equal((error.cause as { code?: string }).code, "55P03");
            return true;
          },
        );
        // Includes any wait for another test file's migrations (the advisory lock is database-wide);
        // the runner before this change never returned here at all.
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 60_000, `failed after ${elapsed} ms`);
      } finally {
        await held.query("ROLLBACK");
        held.release();
      }
      assert.deepEqual(await recorded(pool), ["001_init.sql", "002_chain_cursor.sql"]);
      const column = await pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'jobs' AND column_name = 'claim_token'",
        [schema],
      );
      assert.equal(column.rowCount, 0, "nothing of 003 may remain");
      const lock = await pool.query<{ lock_timeout: string }>("SHOW lock_timeout");
      const statement = await pool.query<{ statement_timeout: string }>("SHOW statement_timeout");
      assert.equal(lock.rows[0]!.lock_timeout, defaults.lock);
      assert.equal(statement.rows[0]!.statement_timeout, defaults.statement);
    });

    it("a statement over the statement limit fails and the file rolls back", async () => {
      const held: PoolClient = await writer.connect();
      try {
        await held.query("BEGIN");
        await held.query("LOCK TABLE jobs IN ROW EXCLUSIVE MODE");
        await assert.rejects(
          runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 60_000, statementTimeoutMs: 300 }),
          (error: unknown) => {
            assert.ok(error instanceof DatabaseError);
            assert.equal((error.cause as { code?: string }).code, "57014");
            return true;
          },
        );
      } finally {
        await held.query("ROLLBACK");
        held.release();
      }
      assert.deepEqual(await recorded(pool), ["001_init.sql", "002_chain_cursor.sql"]);
    });

    it("once the write ends, the same runner applies the rest with the defaults and resets the session", async () => {
      const applied = await runMigrations(pool, { mode: "local-scratch" });
      assert.equal(applied[0], "003_claim_fencing.sql");
      assert.ok(applied.includes("024_v2_price_protection.sql"));
      const lock = await pool.query<{ lock_timeout: string }>("SHOW lock_timeout");
      assert.equal(lock.rows[0]!.lock_timeout, defaults.lock);
    });

    it("waiting for another process's migrations is bounded by the statement limit, not the lock limit", async () => {
      const held: PoolClient = await writer.connect();
      try {
        // The runner's database-wide advisory lock (MIGRATION_LOCK_ID), held as another starting process would.
        await held.query("SELECT pg_advisory_lock(8741221)");
        const waiting = runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 100, statementTimeoutMs: 120_000 });
        await new Promise((resolve) => setTimeout(resolve, 600));
        await held.query("SELECT pg_advisory_unlock(8741221)");
        assert.deepEqual(await waiting, [], "waited past the lock limit, then found the schema current");
        await held.query("SELECT pg_advisory_lock(8741221)");
        await assert.rejects(
          runMigrations(pool, { mode: "local-scratch" }, { lockTimeoutMs: 100, statementTimeoutMs: 300 }),
          (error: unknown) => {
            assert.ok(error instanceof DatabaseError);
            assert.equal((error.cause as { code?: string }).code, "57014");
            return true;
          },
        );
      } finally {
        await held.query("SELECT pg_advisory_unlock_all()");
        held.release();
      }
    });
  },
);
