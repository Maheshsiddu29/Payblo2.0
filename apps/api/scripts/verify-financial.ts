import { spawnSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";

/**
 * Financial verification: runs the settlement economics, confirmation, recovery and fencing suites
 * against a real PostgreSQL database. It fails when TEST_DATABASE_URL is missing or unreachable, and
 * when any test fails, is skipped, is cancelled or is marked todo. A skipped suite never counts as a pass.
 */
const SUITES = [
  "rapyd-pricing.test.ts",
  "rapyd.test.ts",
  "payout-handlers.test.ts",
  "fencing.test.ts",
  "persistence.test.ts",
  "migration-safety.test.ts",
  "outbox.test.ts",
  "chain.test.ts",
];

/**
 * Stops the run with a reason. Inputs: message - Why verification failed. Returns: Never. Errors: None.
 */
function fail(message: string): never {
  console.error("FINANCIAL VERIFICATION FAILED: " + message);
  process.exit(1);
}

/**
 * Checks the database, runs the suites and enforces the zero-skip rule.
 * Inputs: None. Returns: Nothing; exits 0 only when every listed test ran and passed.
 * Errors: None; failures exit with status 1.
 */
async function main(): Promise<void> {
  const url = (process.env.TEST_DATABASE_URL ?? "").trim();
  if (url === "") fail("TEST_DATABASE_URL is not set. The recovery and fencing suites need a real PostgreSQL database.");
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } catch {
    fail("TEST_DATABASE_URL did not accept a connection.");
  } finally {
    await client.end().catch(() => undefined);
  }
  const testDir = join(import.meta.dirname, "..", "test");
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...SUITES.map((file) => join(testDir, file))], {
    env: process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const output = (run.stdout ?? "") + (run.stderr ?? "");
  const count = (name: string): number | null => {
    const match = new RegExp("^# " + name + " (\\d+)$", "m").exec(output);
    return match === null ? null : Number(match[1]);
  };
  const totals = { tests: count("tests"), pass: count("pass"), fail: count("fail"), cancelled: count("cancelled"),
    skipped: count("skipped"), todo: count("todo") };
  // A skipped describe block is not counted in "# skipped", so directive lines are checked as well.
  const flagged = output.split("\n").filter((line) => /^\s*not ok |^\s*(?:not )?ok \d+ .*# (?:SKIP|TODO)/i.test(line));
  for (const line of flagged) console.error(line);
  console.log(`suites ${SUITES.length}: tests ${totals.tests} pass ${totals.pass} fail ${totals.fail} ` +
    `skipped ${totals.skipped} todo ${totals.todo} cancelled ${totals.cancelled}`);
  if (Object.values(totals).some((value) => value === null)) fail("the test runner did not report complete totals.");
  if (run.status !== 0 || totals.fail !== 0 || totals.cancelled !== 0) fail("a test failed or was cancelled.");
  if (totals.skipped !== 0 || totals.todo !== 0 || flagged.some((line) => /# (?:SKIP|TODO)/i.test(line))) {
    fail("a test or suite was skipped or left todo; skipped tests are not passes.");
  }
  if (totals.pass === 0 || totals.pass !== totals.tests) fail("not every test ran and passed.");
  console.log("FINANCIAL VERIFICATION PASSED against PostgreSQL.");
}

await main();
