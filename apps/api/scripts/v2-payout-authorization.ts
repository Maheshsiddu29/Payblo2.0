import { parseArgs } from "node:util";
import { createPool } from "../src/db.ts";
import { V2Error } from "../src/v2/context.ts";
import { createPayoutAuthorization, revokePayoutAuthorization } from "../src/v2/settlement/authorizations.ts";

/**
 * Operator tool for operation-level payout authorizations (M6.2.3, migration 022). Reads DATABASE_URL.
 *
 *   show   --payout <uuid>                     the payout's terms and every authorization it has had (read-only)
 *   create --payout <uuid> --beneficiary <id> --max-cents <n> --reservation <uuid> --expires-in <seconds>
 *          --by <identity> --approval <reference> --confirm
 *                                              authorizes exactly that payout; refused unless every term equals the
 *                                              payout's own record (environment SANDBOX, provider rapyd, currency USD)
 *   revoke --authorization <uuid> --reason <code> --confirm
 *
 * Prints ids, states, amounts and provider references only. Creating an authorization does not send anything: the
 * execution switch, liquidity, provider checks and the single-send fence still apply.
 */

/**
 * Runs one command.
 *
 * Inputs: process.argv and DATABASE_URL.
 *
 * Returns: Nothing; exits non-zero on refusal.
 *
 * Errors: Exits 1 with the refusal reason (never a secret).
 */
async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({ args: rest, options: {
    payout: { type: "string" }, beneficiary: { type: "string" }, "max-cents": { type: "string" }, reservation: { type: "string" },
    "expires-in": { type: "string" }, by: { type: "string" }, approval: { type: "string" }, authorization: { type: "string" }, reason: { type: "string" },
    confirm: { type: "boolean", default: false },
  } });
  const url = (process.env.DATABASE_URL ?? "").trim();
  if (url === "") throw new Error("DATABASE_URL is required");
  const pool = createPool(url, 2);
  const ctx = { pool, now: () => new Date() };
  try {
    if (command === "show") {
      const payout = (await pool.query(`SELECT payout_id, obligation_id, state, submit_count, amount_cents, currency, environment, provider, provider_beneficiary_id,
          liquidity_reservation_id, pool_id, merchant_reference, created_at FROM v2_usd_payouts WHERE payout_id = $1`, [values.payout])).rows[0];
      const authorizations = (await pool.query(`SELECT authorization_id, state, max_amount_cents, provider_beneficiary_id, liquidity_reservation_id, authorized_by,
          approval_reference, created_at, expires_at, consumed_at, revoked_at, revoke_reason FROM v2_payout_authorizations WHERE payout_id = $1 ORDER BY created_at`,
        [values.payout])).rows;
      console.log(JSON.stringify({ payout: payout ?? null, authorizations }, null, 1));
      return;
    }
    if (!values.confirm) throw new Error(`${command ?? "(none)"} changes the database: add --confirm`);
    if (command === "create") {
      if (!/^\d{1,9}$/.test(values["max-cents"] ?? "") || !/^\d{1,6}$/.test(values["expires-in"] ?? "")) throw new Error("--max-cents and --expires-in must be integers");
      const created = await createPayoutAuthorization(ctx, {
        payoutId: values.payout ?? "", environment: "SANDBOX", provider: "rapyd", providerBeneficiaryId: values.beneficiary ?? "", currency: "USD",
        maxAmountCents: BigInt(values["max-cents"]!), liquidityReservationId: values.reservation ?? "", expiresInSeconds: Number(values["expires-in"]),
        authorizedBy: values.by ?? "", approvalReference: values.approval ?? "",
      });
      console.log(JSON.stringify({ authorizationId: created.authorization_id, payoutId: created.payout_id, state: created.state, expiresAt: created.expires_at }));
      return;
    }
    if (command === "revoke") {
      console.log(JSON.stringify({ revoked: await revokePayoutAuthorization(ctx, values.authorization ?? "", values.reason ?? "OPERATOR_REVOKED") }));
      return;
    }
    throw new Error("command must be show, create or revoke");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof V2Error ? `refused: ${error.code} ${error.message}` : `refused: ${(error as Error).message}`);
  process.exit(1);
});
