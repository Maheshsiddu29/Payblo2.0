import { appendFile } from "node:fs/promises";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { createPool } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { loadSettlement } from "../src/v2/settlement/config.ts";
import { resolveReviewAsFailed } from "../src/v2/settlement/payouts.ts";

/**
 * Payout review operator tool. Local operator use only; the service never runs it. A payout in RECONCILIATION_REQUIRED
 * leaves review only through an explicit command like this one (owner invariant 2026-12-15).
 *
 *   list                                                                 payouts in review (read-only)
 *   resolve-failed --payout <uuid> --confirm-payout <same uuid> --operator <identity> --approval "<reference>" --ledger-evidence "<wallet ledger read showing no debit>" [--audit <file>]
 *       one provider read; resolves only a never-confirmed INR payout whose provider record is terminal-failed and binds
 *       exactly; anything else is refused and stays in review
 *
 * Environment: DATABASE_URL, V2_PAYOUT_REVIEW_TARGET (host:port/name, must equal DATABASE_URL's), V2_CLUSTER=solana-devnet,
 * V2_USD_SETTLEMENT=sandbox and its provider settings (for the read). Exit: 0 done, 2 refused.
 */
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  payout: { type: "string" }, "confirm-payout": { type: "string" }, operator: { type: "string" }, approval: { type: "string" }, "ledger-evidence": { type: "string" }, audit: { type: "string" },
} });

async function main(): Promise<number> {
  const command = positionals[0];
  const url = (process.env.DATABASE_URL ?? "").trim();
  const parsed = new URL(url);
  if ((process.env.V2_PAYOUT_REVIEW_TARGET ?? "") !== `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`) throw new Error("V2_PAYOUT_REVIEW_TARGET must name the DATABASE_URL target");
  if ((process.env.V2_CLUSTER ?? "") !== "solana-devnet") throw new Error("V2_CLUSTER must be solana-devnet");
  const pool = createPool(url, 3);
  try {
    if (command === "list") {
      const rows = (await pool.query(`SELECT payout_id, payout_currency, amount_cents::text, payout_minor::text, state, review_reason, provider_status, confirm_count, updated_at
        FROM v2_usd_payouts WHERE state = 'RECONCILIATION_REQUIRED' ORDER BY updated_at`)).rows;
      console.log(JSON.stringify(rows, null, 1));
      return 0;
    }
    if (command !== "resolve-failed") throw new Error("command must be list or resolve-failed");
    if (values["confirm-payout"] !== values.payout) throw new Error("resolve-failed needs --confirm-payout equal to --payout");
    const settlement = await loadSettlement(process.env, "solana-devnet");
    if (settlement === null) throw new Error("V2_USD_SETTLEMENT=sandbox is required for the provider read");
    const ctx = { pool, cluster: "solana-devnet", settlement, now: () => new Date() } as unknown as V2Context;
    const result = await resolveReviewAsFailed(ctx, values.payout ?? "", { operator: values.operator ?? "", approval: values.approval ?? "", ledgerEvidence: values["ledger-evidence"] ?? "" });
    await appendFile(values.audit ?? "payout-review-audit.jsonl", JSON.stringify({ at: new Date().toISOString(), host: hostname(), command,
      payout: values.payout, operator: values.operator, approval: values.approval, result }) + "\n", { mode: 0o600 });
    console.log(JSON.stringify(result, null, 1));
    return result.outcome === "RESOLVED_FAILED" ? 0 : 2;
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code)).catch((error: unknown) => {
  console.error(`refused: ${(error as Error).message}`);
  process.exit(1);
});
