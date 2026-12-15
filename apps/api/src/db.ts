import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import type { Pool, PoolClient } from "pg";

const { Pool: PgPool } = pg;

/** Where the ordered .sql files live, relative to this module. */
const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

/**
 * Advisory lock id for schema migration. Two API processes starting at the
 * same time must not apply the same file twice.
 */
const MIGRATION_LOCK_ID = 8_741_221;

/**
 * Raised when the database is unreachable or a statement fails.
 *
 * This is deliberately distinct from ProtocolError in packages/shared: a
 * protocol rejection means the request was invalid, while this means the
 * infrastructure did not answer. Callers must not convert one into the other.
 *
 * Inputs:
 *   message - What failed. Must not include a connection string or a secret.
 *   cause - The underlying driver error, kept for logs.
 *
 * Returns:
 *   An Error named DatabaseError.
 *
 * Errors: None.
 */
export class DatabaseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "DatabaseError";
  }
}

/**
 * Opens a connection pool. No query is sent until the pool is first used.
 *
 * Inputs:
 *   databaseUrl - PostgreSQL connection string. Never logged.
 *   maxConnections - Upper bound on pooled connections. Defaults to 10.
 *   searchPath - Schema every connection uses. Omit for the server default.
 *   The test suite passes a schema of its own so a run cannot touch tables it
 *   did not create.
 *
 * Returns:
 *   A pool the caller must close with pool.end().
 *
 * Errors:
 *   Error - If searchPath is not a plain identifier. It is interpolated into a
 *   connection option rather than bound as a parameter, so it is checked here.
 */
export function createPool(
  databaseUrl: string,
  maxConnections = 10,
  searchPath?: string,
): Pool {
  if (searchPath !== undefined && !/^[a-z_][a-z0-9_]*$/.test(searchPath)) {
    throw new Error("searchPath must be a lowercase identifier");
  }
  return new PgPool({
    connectionString: databaseUrl,
    max: maxConnections,
    ...(searchPath === undefined ? {} : { options: `-c search_path=${searchPath}` }),
    // A stuck connection must not hold a worker forever.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

/**
 * Confirms the database answers a trivial query.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   true when the query succeeded.
 *
 * Errors:
 *   DatabaseError - If the database did not answer.
 */
export async function pingDatabase(pool: Pool): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (error) {
    throw new DatabaseError("Database did not answer", error);
  }
}

/**
 * Runs a callback inside one transaction and commits only if it returns.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   work - Receives a client bound to the open transaction. Every statement
 *   the callback runs must use that client, or it will not be in the
 *   transaction.
 *
 * Returns:
 *   Whatever the callback returned.
 *
 * Errors:
 *   DatabaseError - If a connection could not be acquired, or if the rollback
 *   itself failed. An error thrown by the callback is rolled back and
 *   re-thrown unchanged, so a ProtocolError stays a ProtocolError.
 */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new DatabaseError("Could not acquire a database connection", error);
  }

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new DatabaseError("Rollback failed after an error", rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Lists the migration file names in the order they must be applied.
 *
 * Inputs: none. Reads the migrations directory beside this module.
 *
 * Returns:
 *   File names sorted by their numeric prefix.
 *
 * Errors:
 *   DatabaseError - If the migrations directory cannot be read.
 */
async function listMigrationFiles(): Promise<string[]> {
  try {
    const entries = await readdir(MIGRATIONS_DIR);
    return entries.filter((name) => name.endsWith(".sql")).sort();
  } catch (error) {
    throw new DatabaseError("Could not read the migrations directory", error);
  }
}

/**
 * Migrations numbered from here on are gated: a deployed process applies one
 * only when its exact file name is listed in DATABASE_MIGRATIONS_APPROVED.
 * Earlier files are the established baseline and apply as before.
 */
export const FIRST_GATED_MIGRATION = 14;

/**
 * Bounds on every statement the migration runner sends.
 *
 * lockTimeoutMs - Longest wait for any lock (5 s). Every hosted migration
 * applied in under 0.1 s on a copy of hosted data, and the release procedure
 * pauses the service first, so a longer wait means another session holds a
 * conflicting lock and the file must not queue behind it.
 * statementTimeoutMs - Longest single statement, including the wait for
 * another starting process's migration advisory lock (120 s).
 */
export interface MigrationLimits {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

/** Default migration limits. See MigrationLimits. */
export const MIGRATION_LIMITS: MigrationLimits = Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 120_000 });

/**
 * How runMigrations decides what it may apply.
 *
 * local-scratch applies everything. Use it only for a disposable test or
 * development database. gated applies a gated migration only when it is in
 * the approved set, and is what every deployed process uses.
 */
export type MigrationRollout =
  | { mode: "local-scratch" }
  | { mode: "gated"; approved: ReadonlySet<string> };

/**
 * Raised when a deployed process finds a gated migration nobody approved.
 *
 * Inputs:
 *   pending - File names that are pending and not approved.
 *
 * Returns:
 *   A DatabaseError naming the files.
 *
 * Errors: None.
 */
export class MigrationNotApprovedError extends DatabaseError {
  readonly pending: readonly string[];

  constructor(pending: readonly string[]) {
    super(
      `Migrations need explicit approval before this environment applies them: ${pending.join(", ")}. ` +
        "Add the exact file names to DATABASE_MIGRATIONS_APPROVED after review.",
    );
    this.name = "MigrationNotApprovedError";
    this.pending = pending;
  }
}

/**
 * Parses the DATABASE_MIGRATIONS_APPROVED setting.
 *
 * Inputs:
 *   value - Comma-separated migration file names, or undefined when unset.
 *
 * Returns:
 *   The approved names. Empty when unset or blank.
 *
 * Errors:
 *   Error - If an entry is not a migration file name such as 014_v2_payments.sql.
 */
export function parseMigrationApprovals(value: string | undefined): ReadonlySet<string> {
  const names = (value ?? "").split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  for (const name of names) {
    if (!/^[0-9]{3}_[a-z0-9_]+\.sql$/.test(name)) {
      throw new Error("DATABASE_MIGRATIONS_APPROVED must list migration file names such as 014_v2_payments.sql");
    }
  }
  return new Set(names);
}

/**
 * Reports whether a migration file is at or after the gate.
 *
 * Inputs:
 *   name - Migration file name with a three-digit prefix.
 *
 * Returns:
 *   True when the file needs approval in gated mode.
 *
 * Errors: None.
 */
function isGated(name: string): boolean {
  return Number.parseInt(name.slice(0, 3), 10) >= FIRST_GATED_MIGRATION;
}

/**
 * Applies every migration that has not been recorded yet and that the
 * rollout mode allows.
 *
 * Each file runs inside its own transaction together with the row that
 * records it, so a failure leaves neither a half-applied schema nor a
 * recorded migration. A session advisory lock serializes concurrent starts.
 * In gated mode every pending file is checked before any is applied, so an
 * unapproved file stops the whole run and leaves the schema unchanged.
 *
 * Every statement the runner sends is bounded: statement_timeout stops a
 * file, or the wait for another starting process's migration advisory lock,
 * from running unbounded; and once the advisory lock is held, lock_timeout
 * stops a file from queueing behind a live transaction (and from making every
 * later request queue behind its own ACCESS EXCLUSIVE request). A file that hits either limit rolls
 * back whole, nothing of it is recorded, and the process fails to start, so
 * the next start retries it. The settings are session-level on the one
 * migration connection and are reset before it returns to the pool.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   rollout - local-scratch for a disposable database; gated with the
 *   approved file names for every deployed environment.
 *   limits - Optional lock and statement limits in milliseconds. Defaults to
 *   MIGRATION_LIMITS. Each must be a positive integer.
 *
 * Returns:
 *   The names of the migrations applied by this call. Empty when the schema
 *   was already current.
 *
 * Errors:
 *   MigrationNotApprovedError - In gated mode, if a pending gated file is not
 *   approved. Nothing is applied.
 *   DatabaseError - If the lock could not be taken, a limit was reached or a
 *   migration failed. The failing file name is included; the SQL text is not.
 *   Error - If a limit is not a positive integer.
 */
export async function runMigrations(
  pool: Pool,
  rollout: MigrationRollout,
  limits: MigrationLimits = MIGRATION_LIMITS,
): Promise<string[]> {
  for (const value of [limits.lockTimeoutMs, limits.statementTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("Migration limits must be positive integers of milliseconds");
    }
  }
  const files = await listMigrationFiles();
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new DatabaseError("Could not acquire a connection for migration", error);
  }

  const applied: string[] = [];
  try {
    // Integers checked above; SET does not take bind parameters. Waiting for
    // another starting process to finish its migrations is bounded only by
    // the statement limit; once this process holds the migration lock, every
    // table lock it waits for is bounded by the lock limit too.
    await client.query(`SET statement_timeout = ${limits.statementTimeoutMs}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       TEXT        PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(`SET lock_timeout = ${limits.lockTimeoutMs}`);

    const recorded = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const appliedNames = new Set(recorded.rows.map((row) => row.name));
    if (rollout.mode === "gated") {
      const unapproved = files.filter(
        (name) => !appliedNames.has(name) && isGated(name) && !rollout.approved.has(name),
      );
      if (unapproved.length > 0) {
        throw new MigrationNotApprovedError(unapproved);
      }
    }

    for (const name of files) {
      const existing = await client.query(
        "SELECT 1 FROM schema_migrations WHERE name = $1",
        [name],
      );
      if (existing.rowCount !== 0) {
        continue;
      }

      const sql = await readFile(join(MIGRATIONS_DIR, name), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new DatabaseError(`Migration ${name} failed`, error);
      }
    }
    return applied;
  } catch (error) {
    if (error instanceof DatabaseError) {
      throw error;
    }
    throw new DatabaseError("Migration could not run", error);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
    } catch {
      // The lock is released when the session ends, so a failure here cannot
      // strand the schema. Nothing to recover.
    }
    let reset = true;
    try {
      await client.query("RESET lock_timeout");
      await client.query("RESET statement_timeout");
    } catch {
      reset = false;
    }
    // A connection whose limits could not be reset must not serve requests.
    client.release(reset ? undefined : true);
  }
}

/**
 * Reports whether the schema is current, for the readiness probe.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   ready - True when the database answers and no migration is outstanding.
 *   pendingMigrations - Names still to apply.
 *
 * Errors:
 *   DatabaseError - If the database did not answer.
 */
export async function checkSchemaCurrent(
  pool: Pool,
): Promise<{ ready: boolean; pendingMigrations: string[] }> {
  const files = await listMigrationFiles();
  let appliedNames: string[];
  try {
    const result = await pool.query<{ name: string }>("SELECT name FROM schema_migrations");
    appliedNames = result.rows.map((row) => row.name);
  } catch (error) {
    throw new DatabaseError("Could not read applied migrations", error);
  }

  const pendingMigrations = files.filter((name) => !appliedNames.includes(name));
  return { ready: pendingMigrations.length === 0, pendingMigrations };
}

/**
 * Takes a transaction-scoped advisory lock for one owner.
 *
 * Daily spend is checked and then written in the same transaction. Without
 * this lock two concurrent requests could each read a spend total that leaves
 * room, and both commit, pushing the owner over the cap.
 *
 * Inputs:
 *   client - Client inside an open transaction.
 *   ownerId - Authenticated owner the lock applies to.
 *
 * Returns: nothing. The lock releases when the transaction ends.
 *
 * Errors:
 *   DatabaseError - If the lock could not be taken.
 */
export async function lockOwner(client: PoolClient, ownerId: string): Promise<void> {
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ownerId]);
  } catch (error) {
    throw new DatabaseError("Could not lock the owner for a spend check", error);
  }
}
