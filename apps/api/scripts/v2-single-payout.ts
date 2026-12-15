import { appendFile, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { createPool } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { loadSettlement } from "../src/v2/settlement/config.ts";
import { PgSharedBudget } from "../src/v2/settlement/rate-limit.ts";
import { auditRecord, executeSinglePayout, type SinglePayoutExpectation, verifySinglePayout } from "../src/v2/settlement/single-payout.ts";

/**
 * M6.7-B §E single-payout command (local operator tool; not part of the service image's start path).
 *
 *   verify  --payout <uuid> --request <uuid> --merchant <uuid> --beneficiary <beneficiary_…> --amount-cents <n>
 *           --currency USD --reservation <uuid> --authorization <uuid> --approval "<reference>"   (read-only, no provider call)
 *   execute (same terms) --operator <identity> --confirm-payout <same uuid as --payout> [--complete] [--audit <file>]
 *
 * Environment: DATABASE_URL, V2_CLUSTER=solana-devnet, V2_USD_SETTLEMENT=sandbox, V2_RAPYD_ENVIRONMENT=sandbox and the
 * Sandbox keys and pinned ids the service uses (loadSettlement validates them). It refuses unless
 * V2_SINGLE_PAYOUT_TARGET names the database it may write to (host:port/name) and that matches DATABASE_URL, so it cannot
 * be pointed at another database by mistake. It never enables V2_USD_PAYOUT_EXECUTION for the service and never runs
 * the settlement worker: it advances exactly the named payout. Prints ids, states, amounts and checks only; never a key.
 */

const TERMS = {
  payout: { type: "string" }, request: { type: "string" }, merchant: { type: "string" }, beneficiary: { type: "string" },
  "amount-cents": { type: "string" }, currency: { type: "string" }, reservation: { type: "string" }, authorization: { type: "string" },
  approval: { type: "string" }, operator: { type: "string" }, "confirm-payout": { type: "string" }, complete: { type: "boolean", default: false },
  audit: { type: "string" },
} as const;

/** Inputs: url - Database URL. Returns: host:port/name without credentials. Errors: Invalid URL. */
function databaseTarget(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
}

/**
 * Runs one command.
 *
 * Inputs: process.argv and the environment above.
 *
 * Returns: Nothing; exit code 0 when verified (verify) or when the payout reached a provider-reported state (execute),
 *   2 when refused, 3 when the outcome is still unresolved (rerun to reconcile; it never resends).
 *
 * Errors: Exits 1 with the reason (never a secret).
 */
async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "verify" && command !== "execute") throw new Error("command must be verify or execute");
  const { values } = parseArgs({ args: rest, options: TERMS });
  const url = (process.env.DATABASE_URL ?? "").trim();
  if (url === "") throw new Error("DATABASE_URL is required");
  const target = (process.env.V2_SINGLE_PAYOUT_TARGET ?? "").trim();
  if (target === "" || target !== databaseTarget(url)) throw new Error("V2_SINGLE_PAYOUT_TARGET must name the DATABASE_URL target (host:port/name)");
  if ((process.env.V2_CLUSTER ?? "").trim() !== "solana-devnet") throw new Error("V2_CLUSTER must be solana-devnet (Sandbox settlement only)");
  if (!/^\d{1,9}$/.test(values["amount-cents"] ?? "")) throw new Error("--amount-cents must be an integer");
  const expected: SinglePayoutExpectation = {
    payoutId: values.payout ?? "", requestId: values.request ?? "", merchantId: values.merchant ?? "", providerBeneficiaryId: values.beneficiary ?? "",
    amountCents: BigInt(values["amount-cents"]!), currency: values.currency as "USD", reservationId: values.reservation ?? "",
    authorizationId: values.authorization ?? "", approvalReference: values.approval ?? "",
  };
  if (command === "execute") {
    if (values["confirm-payout"] !== expected.payoutId) throw new Error("execute needs --confirm-payout equal to --payout");
    if (!/^[a-z][a-z0-9:._-]{1,63}$/.test(values.operator ?? "")) throw new Error("--operator must be a short lowercase identity");
  }
  const settlement = await loadSettlement(process.env, "solana-devnet");
  if (settlement === null) throw new Error("V2_USD_SETTLEMENT=sandbox is required");
  const pool = createPool(url, 3);
  try {
    if (settlement.limiter !== undefined && (process.env.V2_RAPYD_SHARED_BUDGET ?? "").trim() !== "off") {
      settlement.limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", `${hostname()}:${process.pid}:single-payout`));
    }
    const ctx = { pool, cluster: "solana-devnet", settlement, now: () => new Date() } as unknown as V2Context;
    const result = command === "verify" ? await verifySinglePayout(ctx, expected) : await executeSinglePayout(ctx, expected, { complete: values.complete });
    if (command === "execute") {
      const file = values.audit ?? "single-payout-audit.jsonl";
      const previous = (await readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).at(-1);
      const { record, sha256 } = auditRecord({ at: new Date().toISOString(), operator: values.operator!, command, host: hostname(), expected, result },
        previous === undefined ? null : (JSON.parse(previous) as { sha256: string }).sha256);
      await appendFile(file, JSON.stringify({ ...record, sha256 }) + "\n", { mode: 0o600 });
    }
    console.log(JSON.stringify(result, (_key, value) => typeof value === "bigint" ? value.toString() : value, 1));
    if (result.mode === "REFUSED") return 2;
    if (command === "verify") return 0;
    const final = (result as { finalState: string | null }).finalState;
    return final === "SUBMITTED" || final === "RECONCILIATION_REQUIRED" ? 3 : 0;
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code)).catch((error: unknown) => {
  console.error(`refused: ${(error as Error).message}`);
  process.exit(1);
});
