import { createHash } from "node:crypto";
import type { V2Context } from "../context.ts";
import { authorizationMismatch, type PayoutAuthorizationRow } from "./authorizations.ts";
import { advancePayout, collectionMismatch, payeeOf, type PayoutOutcome, type PayoutRow } from "./payouts.ts";
import { canonicalDigest, centsToDecimal, USD_PAYOUT_METHOD, usdMerchantReference } from "./rapyd-usd.ts";
import type { ObligationRow } from "./status.ts";

/**
 * M6.7-B §E: execute exactly one existing, verified, operator-authorized sandbox payout, with global payout execution
 * left off. The running service keeps V2_USD_PAYOUT_EXECUTION disabled; this module enables execution only inside a
 * private copy of the settlement configuration, for one payout id, and calls only advancePayout for that id (never
 * settleOnce, recordPayouts or the dispatcher), so no other payout can move.
 *
 * Every expected term is supplied by the operator and must equal the database's own record before anything is sent:
 * payout, request, merchant, provider beneficiary, amount, currency, liquidity reservation, the operation-level
 * authorization (migration 022) and its approval reference. The finalized customer collection is re-verified with the
 * same check the payout recorder used. Durable idempotency is the authorization id: the single-send fence consumes it
 * (and migration 022's trigger refuses the send without it), migration 015 limits submit_count to 1, and a second run
 * for the same authorization finds the payout already past PAYOUT_PENDING and only reads the provider. An unanswered
 * create stays SUBMITTED and is resolved by reference lookups and reads, never by a resend.
 */

/** What the operator expects to pay. Every field is required and compared exactly. */
export type SinglePayoutExpectation = {
  payoutId: string;
  requestId: string;
  merchantId: string;
  providerBeneficiaryId: string;
  amountCents: bigint;
  currency: "USD";
  reservationId: string;
  authorizationId: string;
  approvalReference: string;
};

export type SinglePayoutCheck = { name: string; ok: boolean; detail: string };

export type SinglePayoutVerification = {
  /** EXECUTE: may be sent now. RECONCILE: already sent under this authorization, reads only. REFUSED: nothing happens. */
  mode: "EXECUTE" | "RECONCILE" | "REFUSED";
  checks: SinglePayoutCheck[];
  payoutState: string | null;
};

export type SinglePayoutResult = SinglePayoutVerification & {
  outcomes: PayoutOutcome[];
  finalState: string | null;
  providerPayoutId: string | null;
  providerStatus: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Checks every expected term against the database, without any provider call and without changing anything.
 *
 * Inputs:
 *   ctx - Context with settlement configured (sandbox).
 *   expected - The operator's expected terms.
 *
 * Returns:
 *   The mode and every check with its result. Any failed check makes the mode REFUSED.
 *
 * Errors: DatabaseError from pg.
 */
export async function verifySinglePayout(ctx: V2Context, expected: SinglePayoutExpectation): Promise<SinglePayoutVerification> {
  const checks: SinglePayoutCheck[] = [];
  const check = (name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); return ok; };
  const refused = (state: string | null = null): SinglePayoutVerification => ({ mode: "REFUSED", checks, payoutState: state });

  // Complete, well-formed input first: an incomplete expectation is refused before any read.
  const complete = [expected.payoutId, expected.requestId, expected.merchantId, expected.reservationId, expected.authorizationId].every((v) => UUID.test(v ?? "")) &&
    /^beneficiary_[0-9a-f]{32}$/.test(expected.providerBeneficiaryId ?? "") && expected.currency === "USD" &&
    typeof expected.amountCents === "bigint" && expected.amountCents > 0n && (expected.approvalReference ?? "").trim().length > 0;
  if (!check("INPUT_COMPLETE", complete, complete ? "every expected term given" : "missing or malformed expected term")) return refused();

  const settlement = ctx.settlement;
  if (!check("SANDBOX_ENVIRONMENT", settlement != null && ctx.cluster === "solana-devnet", `cluster ${ctx.cluster}, settlement ${settlement == null ? "off" : "sandbox"}`)) return refused();

  const payouts = (await ctx.pool.query<PayoutRow & { environment: string; provider: string; currency: string; payout_method: string }>(
    `SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [expected.payoutId])).rows;
  if (!check("PAYOUT_EXISTS", payouts.length === 1, `${payouts.length} payout row(s)`)) return refused();
  const payout = payouts[0]!;
  const obligation = (await ctx.pool.query<ObligationRow & { merchant_id: string; beneficiary_id: string; environment: string; provider: string; usd_amount_cents: string }>(
    `SELECT * FROM v2_settlement_obligations WHERE obligation_id = $1`, [payout.obligation_id])).rows[0];
  if (!check("OBLIGATION_OF_REQUEST", obligation !== undefined && obligation.request_id === expected.requestId,
    obligation === undefined ? "no obligation" : `obligation request ${obligation.request_id}`)) return refused(payout.state);
  const forRequest = Number((await ctx.pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM v2_usd_payouts p JOIN v2_settlement_obligations o ON o.obligation_id = p.obligation_id WHERE o.request_id = $1`,
    [expected.requestId])).rows[0]!.n);
  check("EXACTLY_ONE_PAYOUT_FOR_REQUEST", forRequest === 1, `${forRequest} payout(s) for the request`);

  check("SANDBOX_RECORD", payout.environment === "SANDBOX" && payout.provider === "rapyd" && obligation!.environment === "SANDBOX" &&
    obligation!.provider === "rapyd" && payout.pool_id === settlement!.config.poolId && obligation!.pool_id === payout.pool_id,
    `payout ${payout.environment}/${payout.provider}, pool ${payout.pool_id}`);

  // Finalized customer collection: the request is paid by the intent holding its settled reservation, and the payout's
  // receipt is that intent's ACTIVE finalized receipt with the obligation's exact wallet, token account, mint and amount.
  const request = (await ctx.pool.query<{ state: string }>(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [expected.requestId])).rows[0];
  const paid = (await ctx.pool.query<{ intent_id: string }>(
    `SELECT intent_id FROM v2_request_reservations WHERE request_id = $1 AND state = 'SETTLED'`, [expected.requestId])).rows;
  const receipt = (await ctx.pool.query(`SELECT * FROM v2_receipts WHERE receipt_id = $1`, [payout.collection_receipt_id])).rows[0];
  const collection = receipt === undefined ? "NO_RECEIPT" : collectionMismatch(obligation!, receipt, paid.length === 1 ? paid[0]!.intent_id : null);
  check("COLLECTION_FINALIZED", request?.state === "PAID" && paid.length === 1 && collection === null,
    `request ${request?.state ?? "missing"}, settled reservations ${paid.length}, collection ${collection ?? "matches"}`);

  const merchant = (await ctx.pool.query<{ disabled_at: Date | null }>(`SELECT disabled_at FROM v2_merchants WHERE merchant_id = $1`, [obligation!.merchant_id])).rows[0];
  check("MERCHANT", obligation!.merchant_id === expected.merchantId && merchant !== undefined && merchant.disabled_at === null,
    `obligation merchant ${obligation!.merchant_id}${merchant?.disabled_at ? " (disabled)" : ""}`);

  // Destination: a merchant payout (never a remittance recipient here) to the pinned, operator-verified beneficiary the
  // obligation was created for, and the payout's frozen request names exactly it.
  const payee = payeeOf(obligation!, settlement!.config.pinned.beneficiaryId);
  const beneficiary = (await ctx.pool.query<{ provider_beneficiary_id: string; state: string; merchant_id: string }>(
    `SELECT provider_beneficiary_id, state, merchant_id FROM v2_bank_beneficiaries WHERE beneficiary_id = $1`, [obligation!.beneficiary_id])).rows[0];
  check("DESTINATION", payee.kind === "MERCHANT_BENEFICIARY" && payout.provider_beneficiary_id === expected.providerBeneficiaryId &&
    payee.beneficiaryId === expected.providerBeneficiaryId && beneficiary?.provider_beneficiary_id === expected.providerBeneficiaryId &&
    beneficiary.state === "ACTIVE" && beneficiary.merchant_id === expected.merchantId && payout.request_body.beneficiary === expected.providerBeneficiaryId,
    `${payee.kind}, payout ${payout.provider_beneficiary_id}, merchant beneficiary ${beneficiary?.provider_beneficiary_id ?? "missing"} (${beneficiary?.state ?? "-"})`);

  const body = payout.request_body as Record<string, unknown>;
  check("AMOUNT_AND_CURRENCY", BigInt(payout.amount_cents) === expected.amountCents && BigInt(obligation!.usd_amount_cents) === expected.amountCents &&
    payout.currency === "USD" && body.payout_amount === centsToDecimal(expected.amountCents) && body.payout_currency === "USD" &&
    body.payout_method_type === USD_PAYOUT_METHOD && body.merchant_reference_id === payout.merchant_reference &&
    payout.merchant_reference === usdMerchantReference(payout.obligation_id) && canonicalDigest(body) === payout.request_sha256.toString("hex"),
    `payout ${payout.amount_cents}¢ ${payout.currency}, obligation ${obligation!.usd_amount_cents}¢, body ${String(body.payout_amount)} ${String(body.payout_currency)}`);

  const reservation = (await ctx.pool.query<{ state: string; amount_cents: string; obligation_id: string; pool_id: string }>(
    `SELECT state, amount_cents, obligation_id, pool_id FROM v2_usd_liquidity_reservations WHERE reservation_id = $1`, [payout.liquidity_reservation_id])).rows[0];
  const sent = payout.state !== "PAYOUT_PENDING";
  check("RESERVATION", payout.liquidity_reservation_id === expected.reservationId && reservation !== undefined &&
    reservation.obligation_id === payout.obligation_id && reservation.pool_id === payout.pool_id && BigInt(reservation.amount_cents) === expected.amountCents &&
    (sent || reservation.state === "ACTIVE"), `reservation ${payout.liquidity_reservation_id} ${reservation?.state ?? "missing"} ${reservation?.amount_cents ?? "-"}¢`);

  const auth = (await ctx.pool.query<PayoutAuthorizationRow>(
    `SELECT * FROM v2_payout_authorizations WHERE payout_id = $1 AND state IN ('ACTIVE', 'CONSUMED')`, [payout.payout_id])).rows[0];
  const binding = auth?.authorization_id === expected.authorizationId && auth.approval_reference === expected.approvalReference;
  if (!sent) {
    const blocked = authorizationMismatch(auth, payout, reservation?.state ?? null, ctx.now());
    check("AUTHORIZATION", binding && blocked === null, auth === undefined ? "no live authorization" : `${auth.state} ${auth.authorization_id}: ${blocked ?? "matches"}`);
    check("NEVER_SUBMITTED", payout.submit_count === 0, `submit_count ${payout.submit_count}`);
  } else {
    // Already sent: only under this very authorization, consumed by the fence. Reads only from here on.
    check("AUTHORIZATION", binding && auth.state === "CONSUMED", auth === undefined ? "no consumed authorization" : `${auth.state} ${auth.authorization_id}`);
    check("RECONCILABLE_STATE", ["SUBMITTED", "PAYOUT_ACCEPTED", "RECONCILIATION_REQUIRED", "SANDBOX_COMPLETED", "PAYOUT_FAILED"].includes(payout.state),
      `state ${payout.state}`);
  }
  if (checks.some((c) => !c.ok)) return refused(payout.state);
  return { mode: sent ? "RECONCILE" : "EXECUTE", checks, payoutState: payout.state };
}

/**
 * Verifies, then sends (at most once) or reconciles exactly the expected payout.
 *
 * Inputs:
 *   ctx - Context with settlement (its configuration is never modified).
 *   expected - The operator's expected terms.
 *   options - complete: request sandbox completion after acceptance (once). reads: provider reads after an unanswered
 *     create. pauseMs and sleep: wait between those reads.
 *
 * Returns:
 *   The verification, every outcome and the payout's final recorded state.
 *
 * Errors: DatabaseError; a provider read failure ends the run with the payout as recorded (rerun to reconcile).
 */
export async function executeSinglePayout(ctx: V2Context, expected: SinglePayoutExpectation,
  options: { complete?: boolean; reads?: number; pauseMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<SinglePayoutResult> {
  const verification = await verifySinglePayout(ctx, expected);
  const result: SinglePayoutResult = { ...verification, outcomes: [], finalState: verification.payoutState, providerPayoutId: null, providerStatus: null };
  if (verification.mode === "REFUSED") return result;
  // Execution for this payout only, in a private copy of the settlement configuration; the shared one is untouched.
  const settlement = ctx.settlement!;
  const scoped: V2Context = { ...ctx, settlement: { ...settlement, config: { ...settlement.config,
    payoutExecution: verification.mode === "EXECUTE", sandboxCompletion: options.complete === true } } };
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  let outcome = await advancePayout(scoped, expected.payoutId);
  result.outcomes.push(outcome);
  // An unanswered create (or an accepted payout awaiting completion) is followed by reads only; never a resend.
  for (let read = 0; read < (options.reads ?? 3) && (outcome === "SUBMITTED" || outcome === "WAITING" ||
      (outcome === "ACCEPTED" && options.complete === true)); read++) {
    await sleep(options.pauseMs ?? 2000);
    const reconcile: V2Context = { ...scoped, settlement: { ...scoped.settlement!, config: { ...scoped.settlement!.config, payoutExecution: false } } };
    outcome = await advancePayout(reconcile, expected.payoutId);
    result.outcomes.push(outcome);
  }
  const row = (await ctx.pool.query<PayoutRow>(`SELECT * FROM v2_usd_payouts WHERE payout_id = $1`, [expected.payoutId])).rows[0]!;
  result.finalState = row.state;
  result.providerPayoutId = row.provider_payout_id;
  result.providerStatus = row.provider_status;
  return result;
}

/**
 * The audit record of one run: inputs, every check, outcomes and the previous record's digest (a hash chain), with
 * no secret. Appended by the command line to an append-only file.
 *
 * Inputs: run - Identity and result. previousSha256 - Digest of the previous record, or null. Returns: The record and its digest.
 * Errors: None.
 */
export function auditRecord(run: { at: string; operator: string; command: string; host: string; expected: SinglePayoutExpectation; result: SinglePayoutResult | SinglePayoutVerification },
  previousSha256: string | null): { record: Record<string, unknown>; sha256: string } {
  const record = { ...run, expected: { ...run.expected, amountCents: run.expected.amountCents.toString() }, previousSha256 };
  return { record, sha256: createHash("sha256").update(JSON.stringify(record)).digest("hex") };
}
