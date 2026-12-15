import type { PoolClient } from "pg";
import {
  type ReceiptCheck,
  type ReleaseReason,
  type TransactionState,
  CLUSTER_PROFILES,
  RECEIPT_CHECK_NAMES,
  WRAPPED_SOL_MINT,
  assertAttemptTransition,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import { type V2Context, lockOne, newId, sha256, settlementAsset } from "./context.ts";
import { type AttemptRow, type IntentRow, bumpIntent } from "./intents.ts";
import { bumpRequest, lockRequest } from "./requests.ts";
import { type ClockReading, type Mark, RECONCILE_POLL_MS, readClocks, recordExecutionOutcome, recordMarks } from "./timings.ts";
import { broadcastRecorded } from "./payments.ts";
import { analysePaymentMessage, decodeWireTransaction, transactionSignatureOf } from "./solana/payment-tx.ts";
import { analyseConversionMessage } from "./solana/conversion-tx.ts";
import { conversionAccounts } from "./conversion.ts";
import { analyseLendMessage } from "./lending.ts";
import { recordBorrowPosition, verifyBorrowPosition } from "./lending-positions.ts";
import { attemptRoute } from "./payments.ts";
import type { LandedTransaction, SolanaRpcPort } from "./solana/rpc.ts";
import { type EndpointEvidence, endpointGenesis, finalizedEvidence, forgetEvidence, partialFinalitySince } from "./finality-evidence.ts";
import { countTrace, currentTrace, runTraced, span } from "./trace.ts";

/**
 * Settlement verification. Every outcome is read from the chain and checked
 * by the server: confirmation at confirmed commitment, finality at finalized
 * commitment on every configured verifier, a disappearing confirmation, and
 * the non-inclusion proofs that alone may end an attempt. A missing RPC
 * record is never, on its own, taken as proof that a payment did not happen.
 */

export type ReconcileOutcome =
  | "CONFIRMED" | "FINALIZED" | "FAILED" | "DROPPED" | "ABANDONED" | "REQUIRES_REVIEW" | "REBROADCAST" | "WAITING";

/**
 * Why an attempt is still waiting. None of these is a review: the attempt stays SIGNED, SUBMITTED or CONFIRMED and the
 * payment is shown as processing (never as paid).
 * - AWAITING_FINALITY: no verifier returns the transaction at finalized yet.
 * - AWAITING_VERIFIER: some verifiers return it at finalized, at least one other does not yet (an endpoint lagging).
 * - RPC_UNAVAILABLE: at least one verifier could not be read (timeout, rate limit, transport); retried with backoff.
 */
export type PendingReason = "AWAITING_FINALITY" | "AWAITING_VERIFIER" | "RPC_UNAVAILABLE";

/**
 * Why an attempt moved to REQUIRES_REVIEW (stored in the intent status event and logged, with endpoint labels):
 * - ENDPOINT_DISAGREEMENT: a verifier returned the transaction at finalized and another still did not, past the grace period.
 * - CONFLICTING_EVIDENCE: verifiers returned different finalized content (bytes, slot or success) for the same signature.
 * - TRANSACTION_MISMATCH: the transaction landed but a receipt check failed (amount, recipient, mint, message, ...).
 * - CONFIRMATION_DISAPPEARED: confirmed, then not found at finalized on every verifier within the grace period.
 * - SIGNATURE_SEEN_AFTER_CUTOFF: past its last valid block height, a verifier still reports the signature while it is unproven.
 */
export type ReviewReason =
  | "ENDPOINT_DISAGREEMENT" | "CONFLICTING_EVIDENCE" | "TRANSACTION_MISMATCH" | "CONFIRMATION_DISAPPEARED" | "SIGNATURE_SEEN_AFTER_CUTOFF";

/** What each verifier answered, for attribution (labels and categories only; never URLs, addresses or bytes). */
export type EndpointAttribution = { endpoint: string; evidence: "FOUND" | "ABSENT" | "UNAVAILABLE"; category?: string };

/** The receipt invalidation reason (schema vocabulary) each review reason is stored under. */
const INVALIDATION_REASON: Record<ReviewReason, "NOT_FOUND_AT_FINALIZED" | "RPC_DISAGREEMENT" | "CHECK_FAILED_AT_FINALIZED"> = {
  ENDPOINT_DISAGREEMENT: "RPC_DISAGREEMENT",
  CONFLICTING_EVIDENCE: "RPC_DISAGREEMENT",
  SIGNATURE_SEEN_AFTER_CUTOFF: "RPC_DISAGREEMENT",
  TRANSACTION_MISMATCH: "CHECK_FAILED_AT_FINALIZED",
  CONFIRMATION_DISAPPEARED: "NOT_FOUND_AT_FINALIZED",
};

/** The structured settlement log line: labels, reason codes and attempt ids only. */
export type SettlementLogEvent = {
  service: "v2-settlement";
  event: "PENDING" | "REQUIRES_REVIEW";
  reason: PendingReason | ReviewReason;
  attemptId: string;
  endpoints: EndpointAttribution[];
};

/**
 * Labels and categories of a set of endpoint answers.
 *
 * Inputs:
 *   evidence - Per-endpoint answers.
 *
 * Returns:
 *   Attribution entries.
 *
 * Errors: None.
 */
function attributionOf(evidence: EndpointEvidence[]): EndpointAttribution[] {
  return evidence.map((e) => e.status === "UNAVAILABLE"
    ? { endpoint: e.endpoint, evidence: e.status, category: e.error.category }
    : { endpoint: e.endpoint, evidence: e.status });
}

/** Last pending reason logged per attempt, so a reason is logged when it changes, not on every pass. */
const lastPending = new WeakMap<V2Context, Map<string, string>>();

/**
 * Notes why an attempt is still waiting: logged once per change of reason. Telemetry only.
 *
 * Inputs:
 *   ctx - Service context.
 *   attemptId - Attempt id.
 *   reason - Pending reason.
 *   evidence - Per-endpoint answers.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
function notePending(ctx: V2Context, attemptId: string, reason: PendingReason, evidence: EndpointEvidence[]): void {
  let seen = lastPending.get(ctx);
  if (seen === undefined) {
    seen = new Map();
    lastPending.set(ctx, seen);
  }
  const endpoints = attributionOf(evidence);
  const key = `${reason}|${endpoints.map((e) => `${e.endpoint}:${e.evidence}`).join(",")}`;
  if (seen.get(attemptId) === key) return;
  if (seen.size > 10_000) seen.clear();
  seen.set(attemptId, key);
  ctx.settlementLog?.({ service: "v2-settlement", event: "PENDING", reason, attemptId, endpoints });
}

/** Facts a receipt records, derived from the landed transaction. */
type Verified = {
  checks: ReceiptCheck[];
  passed: boolean;
  signature: string;
  amountReceived: bigint;
  customerDebit: bigint;
  references: string[];
  feePayer: string;
  /** Conversion only: the funding mint, the swap's actual output and the surplus left with the customer. */
  conversion?: { debitMint: string; swapOutput: bigint; surplus: bigint };
};

/**
 * Runs every receipt check on a landed transaction.
 *
 * Inputs:
 *   ctx - Service context.
 *   rpc - Endpoint the transaction was read from.
 *   attempt - The attempt.
 *   intent - Its intent.
 *   landed - The landed transaction.
 *
 * Returns:
 *   The checks and the facts for the receipt.
 *
 * Errors: RpcUnavailableError when the genesis read fails.
 */
async function verifyLanded(ctx: V2Context, rpc: SolanaRpcPort, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction): Promise<Verified> {
  if (attempt.debit_mint === WRAPPED_SOL_MINT) {
    return (await attemptRoute(ctx, attempt.quote_id)) === "JUPITER_LEND_BORROW"
      ? verifyLandedBorrow(ctx, rpc, attempt, intent, landed)
      : verifyLandedConversion(ctx, rpc, attempt, intent, landed);
  }
  const decoded = decodeWireTransaction(landed.wireBytes);
  const facts = analysePaymentMessageSafe(decoded.messageBytes);
  const signature = transactionSignatureOf(landed.wireBytes);
  const asset = settlementAsset(intent.cluster as never);
  const recipient = landed.tokenBalances.find((b) => b.account === intent.recipient_token_account);
  const customer = facts === null ? undefined : landed.tokenBalances.find((b) => b.account === facts.transfer.source);
  const expectedReferences = [intent.reference, ...intent.external_references];
  const amountReceived = recipient === undefined ? 0n : recipient.post - recipient.pre;
  const customerDebit = customer === undefined ? 0n : customer.pre - customer.post;
  const genesis = await endpointGenesis(rpc);
  const results: Record<ReceiptCheck["name"], boolean> = {
    CLUSTER_GENESIS: genesis === CLUSTER_PROFILES[intent.cluster as never as keyof typeof CLUSTER_PROFILES].genesisHash || genesis === ctx.expectedGenesisOverride,
    TRANSACTION_SUCCEEDED: landed.err === null,
    SIGNATURE_MATCHES_RECORD: attempt.signature === null || attempt.signature === signature,
    MESSAGE_MATCHES_PREPARED: sha256(decoded.messageBytes).equals(attempt.message_sha256),
    FEE_PAYER_MATCHES: facts !== null && facts.feePayer === attempt.fee_payer,
    RECIPIENT_TOKEN_ACCOUNT: facts !== null && facts.transfer.destination === intent.recipient_token_account && recipient?.owner === intent.recipient_wallet,
    MINT: recipient?.mint === asset.mint && facts?.transfer.mint === asset.mint,
    AMOUNT_RECEIVED: amountReceived === BigInt(attempt.settlement_atomic),
    REFERENCES_PRESENT: facts !== null && expectedReferences.every((r) => facts.transfer.references.includes(r)),
    DEBIT_EXACT: customerDebit === BigInt(attempt.debit_atomic),
  };
  const checks = RECEIPT_CHECK_NAMES.map((name) => ({ name, passed: results[name] }));
  return {
    checks, passed: checks.every((c) => c.passed), signature, amountReceived, customerDebit, references: expectedReferences,
    feePayer: facts?.feePayer ?? attempt.fee_payer,
  };
}

/**
 * Verifies a landed SOL-to-USDC conversion: the exact swap input, the exact
 * settlement credit to the recipient, a swap output at or above the minimum
 * decoded from the message, and a customer USDC balance that did not fall.
 *
 * Inputs:
 *   ctx, rpc, attempt, intent, landed - As for verifyLanded.
 *
 * Returns:
 *   The checks and the facts the receipt records, including swap output and surplus.
 *
 * Errors: RpcUnavailableError.
 */
async function verifyLandedConversion(ctx: V2Context, rpc: SolanaRpcPort, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction): Promise<Verified> {
  const decoded = decodeWireTransaction(landed.wireBytes);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  let facts: ReturnType<typeof analyseConversionMessage> | null = null;
  try {
    facts = analyseConversionMessage(decoded.messageBytes, attempt.lookup_tables as Record<string, string[]>, accounts);
  } catch {
    facts = null;
  }
  const signature = transactionSignatureOf(landed.wireBytes);
  const asset = settlementAsset(intent.cluster as never);
  const recipient = landed.tokenBalances.find((b) => b.account === intent.recipient_token_account);
  const customer = landed.tokenBalances.find((b) => b.account === accounts.customerUsdcAccount);
  const expectedReferences = [intent.reference, ...intent.external_references];
  const amountReceived = recipient === undefined ? 0n : recipient.post - recipient.pre;
  const surplus = customer === undefined ? 0n : customer.post - customer.pre;
  const swapOutput = surplus + amountReceived;
  const genesis = await endpointGenesis(rpc);
  const results: Record<ReceiptCheck["name"], boolean> = {
    CLUSTER_GENESIS: genesis === CLUSTER_PROFILES[intent.cluster as never as keyof typeof CLUSTER_PROFILES].genesisHash || genesis === ctx.expectedGenesisOverride,
    TRANSACTION_SUCCEEDED: landed.err === null,
    SIGNATURE_MATCHES_RECORD: attempt.signature === null || attempt.signature === signature,
    MESSAGE_MATCHES_PREPARED: sha256(decoded.messageBytes).equals(attempt.message_sha256),
    FEE_PAYER_MATCHES: facts !== null && facts.feePayer === attempt.fee_payer,
    RECIPIENT_TOKEN_ACCOUNT: facts !== null && facts.transfer.destination === intent.recipient_token_account && recipient?.owner === intent.recipient_wallet,
    MINT: recipient?.mint === asset.mint && facts?.transfer.mint === asset.mint,
    AMOUNT_RECEIVED: amountReceived === BigInt(attempt.settlement_atomic),
    REFERENCES_PRESENT: facts !== null && expectedReferences.every((r) => facts!.transfer.references.includes(r)),
    // For a conversion: exactly the quoted SOL input was swapped, and the output met the enforced minimum, so the customer's USDC did not fall.
    DEBIT_EXACT: facts !== null && facts.swap.inAmount === BigInt(attempt.debit_atomic) && surplus >= 0n && swapOutput >= facts.swap.minimumOutput,
  };
  const checks = RECEIPT_CHECK_NAMES.map((name) => ({ name, passed: results[name] }));
  return {
    checks, passed: checks.every((c) => c.passed), signature, amountReceived, customerDebit: BigInt(attempt.debit_atomic), references: expectedReferences,
    feePayer: facts?.feePayer ?? attempt.fee_payer, conversion: { debitMint: WRAPPED_SOL_MINT, swapOutput, surplus },
  };
}

/**
 * Verifies a landed borrow-to-spend payment: exactly the quoted collateral
 * deposited, exactly the payment borrowed and transferred to the recipient,
 * and the customer's USDC unchanged (the loan paid the merchant).
 *
 * Inputs:
 *   ctx, rpc, attempt, intent, landed - As for verifyLanded.
 *
 * Returns:
 *   The checks and facts for the receipt.
 *
 * Errors: RpcUnavailableError.
 */
async function verifyLandedBorrow(ctx: V2Context, rpc: SolanaRpcPort, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction): Promise<Verified> {
  const decoded = decodeWireTransaction(landed.wireBytes);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const vaultId = Number((attempt as unknown as { simulation: { vaultId?: number } }).simulation?.vaultId ?? 1);
  let facts: ReturnType<typeof analyseLendMessage> | null = null;
  try {
    facts = analyseLendMessage(decoded.messageBytes, attempt.lookup_tables as Record<string, string[]>, { ...accounts, vaultId });
  } catch {
    facts = null;
  }
  const signature = transactionSignatureOf(landed.wireBytes);
  const asset = settlementAsset(intent.cluster as never);
  const recipient = landed.tokenBalances.find((b) => b.account === intent.recipient_token_account);
  const customer = landed.tokenBalances.find((b) => b.account === accounts.customerUsdcAccount);
  const expectedReferences = [intent.reference, ...intent.external_references];
  const amountReceived = recipient === undefined ? 0n : recipient.post - recipient.pre;
  const customerChange = customer === undefined ? 0n : customer.post - customer.pre;
  const genesis = await endpointGenesis(rpc);
  const results: Record<ReceiptCheck["name"], boolean> = {
    CLUSTER_GENESIS: genesis === CLUSTER_PROFILES[intent.cluster as never as keyof typeof CLUSTER_PROFILES].genesisHash || genesis === ctx.expectedGenesisOverride,
    TRANSACTION_SUCCEEDED: landed.err === null,
    SIGNATURE_MATCHES_RECORD: attempt.signature === null || attempt.signature === signature,
    MESSAGE_MATCHES_PREPARED: sha256(decoded.messageBytes).equals(attempt.message_sha256),
    FEE_PAYER_MATCHES: facts !== null && facts.feePayer === attempt.fee_payer,
    RECIPIENT_TOKEN_ACCOUNT: facts !== null && facts.transfer.destination === intent.recipient_token_account && recipient?.owner === intent.recipient_wallet,
    MINT: recipient?.mint === asset.mint && facts?.transfer.mint === asset.mint,
    AMOUNT_RECEIVED: amountReceived === BigInt(attempt.settlement_atomic),
    REFERENCES_PRESENT: facts !== null && expectedReferences.every((r) => facts!.transfer.references.includes(r)),
    // For a borrow: exactly the quoted collateral (plus its rounding) deposited, exactly the payment borrowed, and the customer's USDC unchanged.
    DEBIT_EXACT: facts !== null && facts.newCollateral + 1n === BigInt(attempt.debit_atomic) && facts.newDebt === BigInt(attempt.settlement_atomic) && customerChange === 0n,
  };
  const checks = RECEIPT_CHECK_NAMES.map((name) => ({ name, passed: results[name] }));
  return {
    checks, passed: checks.every((c) => c.passed), signature, amountReceived, customerDebit: BigInt(attempt.debit_atomic), references: expectedReferences,
    feePayer: facts?.feePayer ?? attempt.fee_payer, conversion: { debitMint: WRAPPED_SOL_MINT, swapOutput: amountReceived, surplus: 0n },
  };
}

/**
 * Decodes a landed message, or returns null when it is not a payment shape.
 *
 * Inputs:
 *   messageBytes - Message bytes.
 *
 * Returns:
 *   Facts or null.
 *
 * Errors: None.
 */
function analysePaymentMessageSafe(messageBytes: Uint8Array) {
  try {
    return analysePaymentMessage(messageBytes);
  } catch {
    return null;
  }
}

/**
 * Reconciles one unresolved attempt. Safe to run concurrently and repeatedly:
 * every write rechecks the state under row locks.
 *
 * Inputs:
 *   ctx - Service context.
 *   attemptId - Attempt id.
 *
 * Returns:
 *   What happened.
 *
 * Errors: RpcUnavailableError, DatabaseError.
 */
export async function reconcileAttempt(
  ctx: V2Context, attemptId: string, options: { pollIntervalMs?: number; rerunIfBusy?: boolean } = {},
): Promise<ReconcileOutcome> {
  // One pass per attempt at a time in this process: the 2 s loop, the settlement observer and notifications never
  // overlap on the same attempt (every write would still be rechecked under row locks; this only avoids duplicate
  // reads). A trigger that arrives during a pass (rerunIfBusy: new evidence from an endpoint) is not dropped: the
  // running pass makes one more pass when it ends, so evidence that arrived mid-pass is used at once.
  let state = reconciling.get(ctx);
  if (state === undefined) {
    state = { running: new Set(), rerun: new Set() };
    reconciling.set(ctx, state);
  }
  if (state.running.has(attemptId)) {
    if (options.rerunIfBusy === true) state.rerun.add(attemptId);
    return "WAITING";
  }
  state.running.add(attemptId);
  try {
    let outcome: ReconcileOutcome;
    let passes = 0;
    do {
      state.rerun.delete(attemptId);
      outcome = await reconcileAttemptUnguarded(ctx, attemptId, options.pollIntervalMs ?? RECONCILE_POLL_MS);
      passes += 1;
    } while (state.rerun.has(attemptId) && (outcome === "WAITING" || outcome === "CONFIRMED") && passes < 3);
    return outcome;
  } finally {
    state.running.delete(attemptId);
    state.rerun.delete(attemptId);
  }
}

const reconciling = new WeakMap<V2Context, { running: Set<string>; rerun: Set<string> }>();

/** reconcileAttempt without the per-attempt guard. */
async function reconcileAttemptUnguarded(ctx: V2Context, attemptId: string, pollIntervalMs: number): Promise<ReconcileOutcome> {
  const attempt = (await ctx.pool.query<AttemptRow>(`SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1`, [attemptId])).rows[0];
  if (attempt === undefined) return "WAITING";
  const intent = (await ctx.pool.query<IntentRow>(`SELECT * FROM v2_payment_intents WHERE intent_id = $1`, [attempt.intent_id])).rows[0]!;

  if (attempt.state === "PREPARED") {
    return attempt.fee_payer_role === "PAYBLO" ? abandonUnsigned(ctx, attempt, intent) : reconcileCustomerPrepared(ctx, attempt, intent);
  }
  // Already settled by another pass or worker: report the state, so a watcher can stop.
  if (["FINALIZED", "FAILED", "DROPPED", "ABANDONED"].includes(attempt.state)) return attempt.state as ReconcileOutcome;
  if (!["SIGNED", "SUBMITTED", "UNKNOWN", "CONFIRMED", "REQUIRES_REVIEW"].includes(attempt.state) || attempt.signature === null) return "WAITING";
  return reconcileSigned(ctx, attempt, intent, attempt.signature, pollIntervalMs);
}

/**
 * Follows an attempt with a known signature.
 *
 * Inputs:
 *   ctx - Service context.
 *   attempt - Attempt.
 *   intent - Intent.
 *   signature - Transaction signature.
 *
 * Returns:
 *   The outcome.
 *
 * Errors: RpcUnavailableError, DatabaseError.
 */
async function reconcileSigned(ctx: V2Context, attempt: AttemptRow, intent: IntentRow, signature: string, pollIntervalMs = RECONCILE_POLL_MS): Promise<ReconcileOutcome> {
  // Telemetry: how many passes this process has made over the attempt, so a report can see poll quantization.
  const pass = (passesByAttempt.get(attempt.prepared_transaction_id) ?? 0) + 1;
  passesByAttempt.set(attempt.prepared_transaction_id, pass);
  countTrace("finality.passes", pass);
  // Finality first: every verifier is read on its own, concurrently. Evidence an endpoint already returned at finalized
  // is reused (it cannot change), so only endpoints that have not answered with the transaction are asked again, and
  // one slow or failing endpoint never discards another's answer (finality-evidence.ts).
  const evidence = await span("finality.finalizedReads", () => Promise.all(ctx.verifierRpcs.map((rpc) => finalizedEvidence(ctx, rpc, signature))));
  // The instant every verifier's finalized read had returned: the first observation of finality.
  const finalSeen = readClocks(ctx);
  const found = evidence.filter((e): e is Extract<EndpointEvidence, { status: "FOUND" }> => e.status === "FOUND");
  const unavailable = evidence.filter((e) => e.status === "UNAVAILABLE");
  if (found.length === ctx.verifierRpcs.length) {
    // Every verifier returned it at finalized. They must agree on what landed before any check is trusted.
    if (!sameLanding(found.map((e) => e.landed))) return moveToReview(ctx, attempt, intent, "CONFLICTING_EVIDENCE", attributionOf(evidence));
    const verifications = await span("finality.verify", () => Promise.all(ctx.verifierRpcs.map((rpc, i) => verifyLanded(ctx, rpc, attempt, intent, found[i]!.landed))));
    const first = found[0]!.landed;
    if (first.err !== null) {
      const outcome = await recordFailure(ctx, attempt, intent, first, signature);
      if (outcome === "FAILED") forgetEvidence(ctx, signature);
      return outcome;
    }
    if (verifications.every((v) => v.passed)) {
      const outcome = await span("finality.record", () => recordFinalized(ctx, attempt, intent, first, verifications[0]!));
      if (outcome === "FINALIZED") {
        await markLanding(ctx, attempt, intent, first, finalSeen, "finalized", pollIntervalMs);
        passesByAttempt.delete(attempt.prepared_transaction_id);
        forgetEvidence(ctx, signature);
      }
      return outcome;
    }
    return moveToReview(ctx, attempt, intent, "TRANSACTION_MISMATCH", attributionOf(evidence));
  }
  if (found.length > 0) {
    // Some verifiers return it at finalized, at least one does not yet. With fast finality this is normally one endpoint
    // lagging (observed on mainnet: TX-A), so it is a pending state, not a review: nothing is FINALIZED until every
    // verifier returns it. If the landed transaction already passes every receipt check, the attempt is recorded as
    // CONFIRMED (never paid) from that evidence. A verifier that still does not return it after the grace period is
    // an endpoint disagreement and goes to review.
    if (found.some((e) => !sameLanding([found[0]!.landed, e.landed]))) {
      return moveToReview(ctx, attempt, intent, "CONFLICTING_EVIDENCE", attributionOf(evidence));
    }
    const absent = evidence.some((e) => e.status === "ABSENT");
    notePending(ctx, attempt.prepared_transaction_id, absent ? "AWAITING_VERIFIER" : "RPC_UNAVAILABLE", evidence);
    const first = found[0]!.landed;
    let outcome: ReconcileOutcome = "WAITING";
    // A failure is recorded only once every verifier returns it at finalized.
    if (first.err === null && ["PREPARED", "SIGNED", "SUBMITTED", "UNKNOWN"].includes(attempt.state)) {
      const rpc = ctx.verifierRpcs.find((port) => port.label === found[0]!.endpoint)!;
      const verified = await span("finality.verify", () => verifyLanded(ctx, rpc, attempt, intent, first));
      if (!verified.passed) return moveToReview(ctx, attempt, intent, "TRANSACTION_MISMATCH", attributionOf(evidence));
      outcome = await span("finality.record", () => recordConfirmed(ctx, attempt, intent, first, verified));
      if (outcome === "CONFIRMED") await markLanding(ctx, attempt, intent, first, finalSeen, "confirmed", pollIntervalMs, [rpc.label]);
    }
    if (absent && attempt.state !== "REQUIRES_REVIEW") {
      // Grace from the recorded confirmation when there is one (survives a restart), else from the first partial sighting.
      const since = attempt.confirmed_at?.getTime() ?? partialFinalitySince(ctx, signature);
      if (ctx.now().getTime() - since >= ctx.config.finalityGraceMs) {
        const fresh = (await ctx.pool.query<AttemptRow>(`SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1`, [attempt.prepared_transaction_id])).rows[0]!;
        return moveToReview(ctx, fresh, intent, "ENDPOINT_DISAGREEMENT", attributionOf(evidence));
      }
    }
    return outcome;
  }
  if (unavailable.length === evidence.length) {
    // No verifier could be read: nothing can be concluded, and nothing may be rebroadcast or proven absent on that basis.
    notePending(ctx, attempt.prepared_transaction_id, "RPC_UNAVAILABLE", evidence);
    throw (unavailable[0] as Extract<EndpointEvidence, { status: "UNAVAILABLE" }>).error;
  }
  notePending(ctx, attempt.prepared_transaction_id, unavailable.length > 0 ? "RPC_UNAVAILABLE" : "AWAITING_FINALITY", evidence);
  // A confirmation is judged disappeared only on answers from every verifier, never while one cannot be read.
  if (attempt.state === "CONFIRMED" && unavailable.length > 0) return "WAITING";

  const confirmed = await span("finality.confirmedRead", () => ctx.rpc.getTransaction(signature, "confirmed"));
  const confirmedSeen = readClocks(ctx);
  if (confirmed !== null) {
    // A failure is recorded only once it is final.
    if (confirmed.err !== null) return "WAITING";
    if (attempt.state === "CONFIRMED") return checkFinalityGrace(ctx, attempt, intent);
    const verified = await span("finality.verify", () => verifyLanded(ctx, ctx.rpc, attempt, intent, confirmed));
    if (!verified.passed) return moveToReview(ctx, attempt, intent, "TRANSACTION_MISMATCH", [{ endpoint: ctx.rpc.label, evidence: "FOUND" }]);
    const outcome = await span("finality.record", () => recordConfirmed(ctx, attempt, intent, confirmed, verified));
    if (outcome === "CONFIRMED") await markLanding(ctx, attempt, intent, confirmed, confirmedSeen, "confirmed", pollIntervalMs);
    return outcome;
  }

  if (attempt.state === "CONFIRMED") return checkFinalityGrace(ctx, attempt, intent);

  // Not found anywhere yet. Rebroadcast while it can still land; prove non-inclusion only after the cutoff.
  const finalizedHeight = await span("finality.heightChecks", () => ctx.rpc.getBlockHeight("finalized"));
  if (finalizedHeight <= BigInt(attempt.last_valid_block_height)) {
    const confirmedHeight = await ctx.rpc.getBlockHeight("confirmed");
    if (attempt.signed_bytes !== null && confirmedHeight <= BigInt(attempt.last_valid_block_height)) {
      await broadcastRecorded(ctx, attempt.prepared_transaction_id, new Uint8Array(attempt.signed_bytes), { intentId: intent.intent_id, cluster: intent.cluster });
      return "REBROADCAST";
    }
    return "WAITING";
  }
  const proof = await proveSignatureAbsent(ctx, signature, attempt);
  if (proof === "DISAGREE") return moveToReview(ctx, attempt, intent, "SIGNATURE_SEEN_AFTER_CUTOFF", ctx.verifierRpcs.map((rpc) => ({ endpoint: rpc.label, evidence: "ABSENT" as const })));
  if (proof === null) return "WAITING";
  const dropped = await endAttempt(ctx, attempt, intent, "DROPPED", proof, "PROVEN_NOT_LANDED");
  if (dropped === "DROPPED") forgetEvidence(ctx, signature);
  return dropped;
}

/**
 * Records the latency marks of a confirmation or finalization that was just
 * committed, then (at finality) the execution outcome. Telemetry only: it
 * never throws and never changes payment state.
 *
 * At finality, confirmation is marked too, as an UPPER_BOUND: when finality
 * is the first thing seen, confirmation happened no later than that but was
 * never observed on its own. An earlier OBSERVED confirmation mark wins,
 * because the first mark per stage is kept.
 *
 * Inputs:
 *   ctx - Service context.
 *   attempt, intent - The attempt and intent.
 *   landed - The transaction as read.
 *   seen - Clock reading taken when the read returned.
 *   commitment - What was just recorded.
 *   pollIntervalMs - The interval of the check that observed it (the bound on "first observed").
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
async function markLanding(
  ctx: V2Context, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction, seen: ClockReading, commitment: "confirmed" | "finalized",
  pollIntervalMs = RECONCILE_POLL_MS, confirmedEndpoints: string[] | null = null,
): Promise<void> {
  const committed = readClocks(ctx);
  const base = { intentId: intent.intent_id, cluster: intent.cluster, attemptId: attempt.prepared_transaction_id };
  const endpoints = commitment === "finalized" ? ctx.verifierRpcs.map((rpc) => rpc.label) : (confirmedEndpoints ?? [ctx.rpc.label]);
  // Per-endpoint first finality observations (settlement observer), relative to RPC acceptance.
  const observations = commitment === "finalized" ? ctx.finalityWatch?.observations?.(attempt.signature ?? "") ?? null : null;
  const marks: Mark[] = [];
  if (commitment === "finalized") {
    marks.push({ ...base, stage: "FINALIZED_OBSERVED", reading: seen, quality: "OBSERVED",
      detail: { endpoints, pollIntervalMs, ...(observations === null || observations.length === 0 ? {} : { endpointObservations: observations }) } });
    marks.push({ ...base, stage: "CONFIRMED_OBSERVED", reading: seen, quality: "UPPER_BOUND", detail: { firstSeenCommitment: "finalized", endpoints, pollIntervalMs } });
  } else {
    marks.push({ ...base, stage: "CONFIRMED_OBSERVED", reading: seen, quality: "OBSERVED", detail: { firstSeenCommitment: "confirmed", endpoints, pollIntervalMs } });
  }
  // The pass that observed and recorded this commitment: reads, verification, the receipt and the status publication.
  const passSummary = currentTrace()?.summary();
  marks.push({ ...base, stage: "RECEIPT_VERIFIED", reading: committed, quality: "OBSERVED", detail: { commitment, ...(passSummary ?? {}) } });
  if (landed.blockTime !== null) {
    marks.push({ ...base, stage: "LANDED_ESTIMATED", reading: null, at: new Date(landed.blockTime * 1000), quality: "ESTIMATED",
      detail: { slot: landed.slot.toString(), resolutionMs: 1000 } });
  }
  if (intent.payment_request_id !== null) {
    // The merchant-visible status changed in the transaction that just committed: that commit is the notification.
    const version = (await ctx.pool.query<{ status_version: string }>(`SELECT status_version FROM v2_payment_requests WHERE request_id = $1`,
      [intent.payment_request_id]).catch(() => ({ rows: [] as { status_version: string }[] }))).rows[0];
    marks.push({ ...base, stage: "MERCHANT_NOTIFIED", reading: committed, quality: "OBSERVED",
      detail: { payment: commitment === "finalized" ? "FINALIZED" : "CONFIRMED", ...(version === undefined ? {} : { statusVersion: Number(version.status_version) }) } });
  }
  await recordMarks(ctx.pool, marks);
  if (commitment === "finalized") await recordExecutionOutcome(ctx.pool, intent.intent_id);
}

/**
 * Proves a signed transaction can never land: the finalized block height is
 * past its last valid height, and every verifier reports no status and no
 * finalized transaction.
 *
 * Inputs:
 *   ctx - Service context.
 *   signature - Signature.
 *   attempt - Attempt.
 *
 * Returns:
 *   The proof, "DISAGREE" when a verifier sees it, or null when it cannot be proven yet.
 *
 * Errors: RpcUnavailableError.
 */
async function proveSignatureAbsent(ctx: V2Context, signature: string, attempt: AttemptRow): Promise<Record<string, unknown> | "DISAGREE" | null> {
  const reads = await Promise.all(ctx.verifierRpcs.map(async (rpc) => ({
    label: rpc.label,
    finalizedHeight: (await rpc.getBlockHeight("finalized")).toString(),
    status: await rpc.getSignatureStatus(signature),
    transaction: await rpc.getTransaction(signature, "finalized"),
  })));
  const weakMode = ctx.verifierRpcs.length < 2;
  const cutoff = BigInt(attempt.last_valid_block_height) + (weakMode ? WEAK_MODE_EXTRA_BLOCKS : 0n);
  if (reads.some((r) => BigInt(r.finalizedHeight) <= cutoff)) return null;
  const seen = reads.filter((r) => r.status !== null || r.transaction !== null);
  if (seen.length > 0) return "DISAGREE";
  if (weakMode && !confirmAbsenceTwice(ctx, attempt.prepared_transaction_id)) return null;
  return {
    kind: "SIGNATURE_ABSENT_AFTER_CUTOFF",
    lastValidBlockHeight: attempt.last_valid_block_height,
    weakMode,
    reads: reads.map((r) => ({ endpoint: r.label, finalizedHeight: r.finalizedHeight, status: null, transaction: null })),
    provedAt: ctx.now().toISOString(),
  };
}

/** Extra blocks past lastValidBlockHeight required when only one RPC endpoint can be consulted. */
const WEAK_MODE_EXTRA_BLOCKS = 150n;
/** Gap between the two absent reads required when only one RPC endpoint can be consulted. */
const WEAK_MODE_SECOND_READ_MS = 30_000;
/** First absent read per attempt, per running process. A restart only restarts the wait, never shortens it. */
const firstAbsentReads = new WeakMap<V2Context, Map<string, number>>();

/**
 * Single-endpoint mode: absence counts only when seen twice, at least 30
 * seconds apart, by this process.
 *
 * Inputs:
 *   ctx - Service context.
 *   attemptId - Attempt id.
 *
 * Returns:
 *   True on the second qualifying read.
 *
 * Errors: None.
 */
function confirmAbsenceTwice(ctx: V2Context, attemptId: string): boolean {
  let reads = firstAbsentReads.get(ctx);
  if (reads === undefined) {
    reads = new Map();
    firstAbsentReads.set(ctx, reads);
  }
  const first = reads.get(attemptId);
  const now = ctx.now().getTime();
  if (first === undefined) {
    reads.set(attemptId, now);
    return false;
  }
  return now - first >= WEAK_MODE_SECOND_READ_MS;
}

/**
 * A Payblo-paid prepared attempt cannot land without Payblo's signature. It
 * is abandoned once its block height passes, releasing the invoice.
 *
 * Inputs:
 *   ctx - Service context.
 *   attempt - Prepared attempt.
 *   intent - Intent.
 *
 * Returns:
 *   ABANDONED or WAITING.
 *
 * Errors: RpcUnavailableError, DatabaseError.
 */
async function abandonUnsigned(ctx: V2Context, attempt: AttemptRow, intent: IntentRow): Promise<ReconcileOutcome> {
  const height = await ctx.rpc.getBlockHeight("confirmed");
  if (height <= BigInt(attempt.last_valid_block_height)) return "WAITING";
  return endAttempt(ctx, attempt, intent, "ABANDONED",
    { kind: "NEVER_COSIGNED", blockHeight: height.toString(), lastValidBlockHeight: attempt.last_valid_block_height }, "NOT_AUTHORISED");
}

/**
 * A customer-paid prepared attempt may have been broadcast by the wallet. It
 * is looked for by the intent reference; once its block height has passed
 * and no verifier finds it, it is abandoned with proof.
 *
 * Inputs:
 *   ctx - Service context.
 *   attempt - Prepared attempt.
 *   intent - Intent.
 *
 * Returns:
 *   The outcome.
 *
 * Errors: RpcUnavailableError, DatabaseError.
 */
async function reconcileCustomerPrepared(ctx: V2Context, attempt: AttemptRow, intent: IntentRow): Promise<ReconcileOutcome> {
  const found = await ctx.rpc.getSignaturesForAddress(intent.reference, "confirmed");
  for (const signature of found.signatures) {
    const landed = await ctx.rpc.getTransaction(signature, "confirmed");
    if (landed !== null && sha256(decodeWireTransaction(landed.wireBytes).messageBytes).equals(attempt.message_sha256)) {
      return reconcileSigned(ctx, attempt, intent, signature);
    }
  }
  const finalizedHeight = await ctx.rpc.getBlockHeight("finalized");
  if (finalizedHeight <= BigInt(attempt.last_valid_block_height)) return "WAITING";
  const reads = await Promise.all(ctx.verifierRpcs.map(async (rpc) => ({
    label: rpc.label, height: await rpc.getBlockHeight("finalized"), found: await rpc.getSignaturesForAddress(intent.reference, "finalized"),
  })));
  const weakMode = ctx.verifierRpcs.length < 2;
  const cutoff = BigInt(attempt.last_valid_block_height) + (weakMode ? WEAK_MODE_EXTRA_BLOCKS : 0n);
  if (reads.some((r) => r.height <= cutoff)) return "WAITING";
  if (reads.some((r) => r.found.signatures.length > 0)) return "WAITING";
  if (weakMode && !confirmAbsenceTwice(ctx, attempt.prepared_transaction_id)) return "WAITING";
  return endAttempt(ctx, attempt, intent, "ABANDONED", {
    kind: "REFERENCE_ABSENT_AFTER_CUTOFF", reference: intent.reference, lastValidBlockHeight: attempt.last_valid_block_height,
    weakMode: ctx.verifierRpcs.length < 2,
    reads: reads.map((r) => ({ endpoint: r.label, finalizedHeight: r.height.toString(), contextSlot: r.found.contextSlot!.toString(), signatures: 0 })),
    provedAt: ctx.now().toISOString(),
  }, "PROVEN_NOT_LANDED");
}

/**
 * Locks request, intent and attempt (in that order) and returns the fresh attempt.
 *
 * Inputs:
 *   client - Transaction client.
 *   intent - Intent.
 *   attemptId - Attempt id.
 *
 * Returns:
 *   The locked attempt and intent.
 *
 * Errors: DatabaseError.
 */
async function lockChain(client: PoolClient, intent: IntentRow, attemptId: string): Promise<{ attempt: AttemptRow; intent: IntentRow }> {
  if (intent.payment_request_id !== null) await lockRequest(client, intent.payment_request_id);
  const lockedIntent = (await lockOne<IntentRow>(client, `SELECT * FROM v2_payment_intents WHERE intent_id = $1 FOR UPDATE`, [intent.intent_id]))!;
  const lockedAttempt = (await lockOne<AttemptRow>(client, `SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1 FOR UPDATE`, [attemptId]))!;
  return { attempt: lockedAttempt, intent: lockedIntent };
}

/**
 * Moves an attempt along the state machine, or returns false when another
 * writer already moved it.
 *
 * Inputs:
 *   client - Transaction client.
 *   attempt - Locked attempt.
 *   to - Target state.
 *   columns - Extra column values.
 *   now - Time.
 *
 * Returns:
 *   True when written.
 *
 * Errors: InvalidTransitionError for a disallowed move; DatabaseError.
 */
async function moveAttempt(client: PoolClient, attempt: AttemptRow, to: TransactionState, columns: Record<string, unknown>, now: Date): Promise<boolean> {
  if (attempt.state === to) return false;
  assertAttemptTransition(attempt.state, to, attempt.fee_payer_role);
  const sets = ["state = $2", "updated_at = $3"];
  const params: unknown[] = [attempt.prepared_transaction_id, to, now];
  for (const [column, value] of Object.entries(columns)) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  await client.query(`UPDATE v2_transactions SET ${sets.join(", ")} WHERE prepared_transaction_id = $1`, params);
  return true;
}

/**
 * Writes the confirmed receipt and moves the attempt and intent to CONFIRMED.
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *   landed - Transaction at confirmed commitment.
 *   verified - Passed checks.
 *
 * Returns:
 *   CONFIRMED or WAITING.
 *
 * Errors: DatabaseError.
 */
async function recordConfirmed(ctx: V2Context, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction, verified: Verified): Promise<ReconcileOutcome> {
  const now = ctx.now();
  return withTransaction(ctx.pool, async (client) => {
    const locked = await lockChain(client, intent, attempt.prepared_transaction_id);
    if (!["PREPARED", "SIGNED", "SUBMITTED", "UNKNOWN", "REQUIRES_REVIEW"].includes(locked.attempt.state)) return "WAITING";
    await moveAttempt(client, locked.attempt, "CONFIRMED", {
      signature: verified.signature, landed_slot: landed.slot.toString(), confirmed_at: now,
    }, now);
    await insertReceipt(client, locked.attempt, locked.intent, landed, verified, "confirmed", now);
    await bumpIntent(client, intent.intent_id, now, { state: "CONFIRMED" });
    if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
    return "CONFIRMED";
  });
}

/**
 * Inserts a receipt, superseding the active one when there is one.
 *
 * Inputs:
 *   client - Transaction client.
 *   attempt, intent - Locked rows.
 *   landed - Landed transaction.
 *   verified - Checks and facts.
 *   commitment - confirmed or finalized.
 *   now - Time.
 *
 * Returns:
 *   The new receipt id.
 *
 * Errors: DatabaseError.
 */
async function insertReceipt(
  client: PoolClient,
  attempt: AttemptRow,
  intent: IntentRow,
  landed: LandedTransaction,
  verified: Verified,
  commitment: "confirmed" | "finalized",
  now: Date,
): Promise<string> {
  const receiptId = newId();
  await client.query(`UPDATE v2_receipts SET status = 'SUPERSEDED', superseded_by = $2 WHERE intent_id = $1 AND status = 'ACTIVE'`,
    [intent.intent_id, receiptId]);
  const asset = settlementAsset(intent.cluster as never);
  const confirmedAt = attempt.confirmed_at ?? now;
  await client.query(
    `INSERT INTO v2_receipts (receipt_id, intent_id, prepared_transaction_id, cluster, signature, status, slot, block_time, commitment,
       fee_payer, fee_payer_role, fee_lamports, recipient_wallet, recipient_token_account, mint, amount_received_atomic,
       customer_debit_mint, customer_debit_atomic, references_found, checks, confirmed_at, finalized_at, created_at,
       swap_output_atomic, surplus_to_customer_atomic)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $22, $16, $17, $18, $19, $20, $21, $23, $24)`,
    [receiptId, intent.intent_id, attempt.prepared_transaction_id, intent.cluster, verified.signature, landed.slot.toString(),
      landed.blockTime === null ? null : new Date(landed.blockTime * 1000), commitment, verified.feePayer, attempt.fee_payer_role,
      landed.fee.toString(), intent.recipient_wallet, intent.recipient_token_account, asset.mint, verified.amountReceived.toString(),
      verified.customerDebit.toString(), verified.references, JSON.stringify(verified.checks), confirmedAt,
      commitment === "finalized" ? now : null, now, verified.conversion?.debitMint ?? asset.mint,
      verified.conversion?.swapOutput.toString() ?? null, verified.conversion?.surplus.toString() ?? null]);
  return receiptId;
}

/**
 * Finalizes: finalized receipt, attempt and intent FINALIZED, reservation
 * SETTLED, request PAID, fee charged.
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *   landed - Transaction at finalized commitment.
 *   verified - Passed checks.
 *
 * Returns:
 *   FINALIZED or WAITING.
 *
 * Errors: DatabaseError.
 */
async function recordFinalized(ctx: V2Context, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction, verified: Verified): Promise<ReconcileOutcome> {
  const borrow = attempt.debit_mint === WRAPPED_SOL_MINT && (await attemptRoute(ctx, attempt.quote_id)) === "JUPITER_LEND_BORROW";
  const outcome = await finalizeRecord(ctx, attempt, intent, landed, verified, borrow);
  // The position is read back from the protocol after the commit; a failure leaves it unverified and is retried on every read.
  if (outcome === "FINALIZED" && borrow) await verifyBorrowPosition(ctx, attempt, intent);
  return outcome;
}

async function finalizeRecord(ctx: V2Context, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction, verified: Verified, borrow: boolean): Promise<ReconcileOutcome> {
  const now = ctx.now();
  return withTransaction(ctx.pool, async (client) => {
    const locked = await lockChain(client, intent, attempt.prepared_transaction_id);
    if (locked.attempt.state === "FINALIZED" || !["PREPARED", "SIGNED", "SUBMITTED", "UNKNOWN", "CONFIRMED", "REQUIRES_REVIEW"].includes(locked.attempt.state)) return "WAITING";
    await moveAttempt(client, locked.attempt, "FINALIZED", {
      signature: verified.signature, landed_slot: locked.attempt.landed_slot ?? landed.slot.toString(),
      confirmed_at: locked.attempt.confirmed_at ?? now, finalized_at: now,
    }, now);
    await insertReceipt(client, { ...locked.attempt, confirmed_at: locked.attempt.confirmed_at ?? now }, locked.intent, landed, verified, "finalized", now);
    await chargeFee(client, attempt.prepared_transaction_id, landed.fee, now);
    await bumpIntent(client, intent.intent_id, now, { state: "FINALIZED" });
    if (borrow) await recordBorrowPosition(client, locked.attempt, locked.intent, now);
    if (intent.payment_request_id !== null) {
      const reservation = await client.query(`UPDATE v2_request_reservations SET state = 'SETTLED', settled_at = $2
        WHERE intent_id = $1 AND state = 'ACTIVE' RETURNING reservation_id`, [intent.intent_id, now]);
      const usage = (await client.query<{ usage: string }>(`SELECT usage FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!.usage;
      await bumpRequest(client, intent.payment_request_id, now, usage === "SINGLE_USE" && (reservation.rowCount ?? 0) > 0
        ? { state: "PAID", paidIntentId: intent.intent_id } : {});
    }
    return "FINALIZED";
  });
}

/**
 * Records a verified on-chain failure: attempt and intent FAILED, fee
 * charged, reservation released (VERIFIED_FAILURE).
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *   landed - The failed transaction at finalized commitment.
 *   signature - Its signature.
 *
 * Returns:
 *   FAILED or WAITING.
 *
 * Errors: DatabaseError.
 */
async function recordFailure(ctx: V2Context, attempt: AttemptRow, intent: IntentRow, landed: LandedTransaction, signature: string): Promise<ReconcileOutcome> {
  const now = ctx.now();
  return withTransaction(ctx.pool, async (client) => {
    const locked = await lockChain(client, intent, attempt.prepared_transaction_id);
    if (!["PREPARED", "SIGNED", "SUBMITTED", "UNKNOWN", "REQUIRES_REVIEW"].includes(locked.attempt.state)) return "WAITING";
    await moveAttempt(client, locked.attempt, "FAILED", { signature, landed_slot: landed.slot.toString(), chain_error: JSON.stringify(landed.err, (_k, v) => typeof v === "bigint" ? v.toString() : v) }, now);
    await chargeFee(client, attempt.prepared_transaction_id, landed.fee, now);
    await bumpIntent(client, intent.intent_id, now, { state: "FAILED", failure_code: "TRANSACTION_FAILED_ON_CHAIN" });
    await releaseReservation(client, intent, "VERIFIED_FAILURE", now);
    return "FAILED";
  });
}

/**
 * Invalidates the active receipt and moves the attempt and intent to
 * REQUIRES_REVIEW. The reservation stays ACTIVE. The structured reason and
 * the endpoint attribution are stored in the intent's status event (and the
 * receipt's invalidation reason in the schema's vocabulary), and logged.
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *   reason - Why.
 *   endpoints - What each verifier answered.
 *
 * Returns:
 *   REQUIRES_REVIEW or WAITING.
 *
 * Errors: DatabaseError.
 */
async function moveToReview(
  ctx: V2Context,
  attempt: AttemptRow,
  intent: IntentRow,
  reason: ReviewReason,
  endpoints: EndpointAttribution[],
): Promise<ReconcileOutcome> {
  const now = ctx.now();
  const outcome = await withTransaction(ctx.pool, async (client): Promise<ReconcileOutcome> => {
    const locked = await lockChain(client, intent, attempt.prepared_transaction_id);
    if (!["CONFIRMED", "UNKNOWN", "PREPARED"].includes(locked.attempt.state) &&
        !(["SIGNED", "SUBMITTED"].includes(locked.attempt.state))) return "WAITING";
    const target: TransactionState = locked.attempt.state === "SIGNED" || locked.attempt.state === "SUBMITTED" ? "UNKNOWN" : "REQUIRES_REVIEW";
    await moveAttempt(client, locked.attempt, target, {}, now);
    if (target === "UNKNOWN") {
      await client.query(`UPDATE v2_transactions SET state = 'REQUIRES_REVIEW', updated_at = $2 WHERE prepared_transaction_id = $1`,
        [attempt.prepared_transaction_id, now]);
    }
    await client.query(`UPDATE v2_receipts SET status = 'INVALIDATED', invalidated_at = $2, invalidation_reason = $3
      WHERE intent_id = $1 AND status = 'ACTIVE'`, [intent.intent_id, now, INVALIDATION_REASON[reason]]);
    await bumpIntent(client, intent.intent_id, now, { state: "REQUIRES_REVIEW" }, { review: { reason, endpoints } });
    if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
    return "REQUIRES_REVIEW";
  });
  if (outcome === "REQUIRES_REVIEW") {
    ctx.settlementLog?.({ service: "v2-settlement", event: "REQUIRES_REVIEW", reason, attemptId: attempt.prepared_transaction_id, endpoints });
  }
  return outcome;
}

/**
 * Whether every endpoint describes the same landed transaction: same slot, same success or failure, same wire bytes.
 *
 * Inputs:
 *   landed - Transactions read from different endpoints for one signature.
 *
 * Returns:
 *   True when they agree.
 *
 * Errors: None.
 */
function sameLanding(landed: LandedTransaction[]): boolean {
  const [first, ...rest] = landed;
  if (first === undefined) return true;
  const bytes = Buffer.from(first.wireBytes);
  return rest.every((other) => other.slot === first.slot && (other.err === null) === (first.err === null) && bytes.equals(Buffer.from(other.wireBytes)));
}

/**
 * A confirmed transaction not seen at finalized within the grace period is a
 * disappearing confirmation.
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *
 * Returns:
 *   REQUIRES_REVIEW or WAITING.
 *
 * Errors: DatabaseError.
 */
async function checkFinalityGrace(ctx: V2Context, attempt: AttemptRow, intent: IntentRow): Promise<ReconcileOutcome> {
  if (attempt.confirmed_at === null || ctx.now().getTime() - attempt.confirmed_at.getTime() < ctx.config.finalityGraceMs) return "WAITING";
  return moveToReview(ctx, attempt, intent, "CONFIRMATION_DISAPPEARED", ctx.verifierRpcs.map((rpc) => ({ endpoint: rpc.label, evidence: "ABSENT" as const })));
}

/**
 * Ends an attempt that is proven unable to land: stores the proof, releases
 * the fee reservation and the invoice reservation, and returns the intent to
 * QUOTED (or EXPIRED past its expiry).
 *
 * Inputs:
 *   ctx, attempt, intent - As above.
 *   to - DROPPED or ABANDONED.
 *   proof - Non-inclusion proof.
 *   releaseReason - Reservation release reason.
 *
 * Returns:
 *   The outcome, or WAITING when another writer moved it.
 *
 * Errors: DatabaseError.
 */
async function endAttempt(
  ctx: V2Context,
  attempt: AttemptRow,
  intent: IntentRow,
  to: "DROPPED" | "ABANDONED",
  proof: Record<string, unknown>,
  releaseReason: ReleaseReason,
): Promise<ReconcileOutcome> {
  const now = ctx.now();
  return withTransaction(ctx.pool, async (client) => {
    const locked = await lockChain(client, intent, attempt.prepared_transaction_id);
    if (locked.attempt.state !== attempt.state) return "WAITING";
    await moveAttempt(client, locked.attempt, to, { non_inclusion_proof: JSON.stringify(proof) }, now);
    await client.query(`UPDATE v2_sponsor_budgets b SET reserved_lamports = b.reserved_lamports - u.reserved_lamports, updated_at = $2
        FROM v2_sponsor_usage u WHERE u.prepared_transaction_id = $1 AND u.state = 'RESERVED'
         AND b.cluster = u.cluster AND b.sponsor_address = u.sponsor_address AND b.period_start = u.period_start`,
      [attempt.prepared_transaction_id, now]);
    await client.query(`UPDATE v2_sponsor_usage SET state = 'RELEASED', settled_at = $2 WHERE prepared_transaction_id = $1 AND state = 'RESERVED'`,
      [attempt.prepared_transaction_id, now]);
    const latest = (await client.query<{ prepared_transaction_id: string }>(
      `SELECT prepared_transaction_id FROM v2_transactions WHERE intent_id = $1 ORDER BY attempt_number DESC LIMIT 1`, [intent.intent_id])).rows[0];
    if (latest?.prepared_transaction_id === attempt.prepared_transaction_id &&
        ["READY", "PROCESSING", "REQUIRES_REVIEW"].includes(locked.intent.state)) {
      const expired = locked.intent.expires_at.getTime() <= now.getTime();
      await bumpIntent(client, intent.intent_id, now, { state: expired ? "EXPIRED" : "QUOTED" });
      await releaseReservation(client, intent, releaseReason, now);
    }
    return to;
  });
}

/**
 * Releases the intent's ACTIVE reservation and publishes the request change;
 * an expired request then moves to EXPIRED.
 *
 * Inputs:
 *   client - Transaction client holding the request lock.
 *   intent - Intent.
 *   reason - Release reason.
 *   now - Time.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError.
 */
async function releaseReservation(client: PoolClient, intent: IntentRow, reason: ReleaseReason, now: Date): Promise<void> {
  if (intent.payment_request_id === null) return;
  await client.query(`UPDATE v2_request_reservations SET state = 'RELEASED', release_reason = $2, released_at = $3
    WHERE intent_id = $1 AND state = 'ACTIVE'`, [intent.intent_id, reason, now]);
  const request = (await client.query<{ state: string; expires_at: Date | null }>(
    `SELECT state, expires_at FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!;
  const expire = request.state === "OPEN" && request.expires_at !== null && request.expires_at.getTime() <= now.getTime();
  await bumpRequest(client, intent.payment_request_id, now, expire ? { state: "EXPIRED" } : {});
}

/**
 * Moves the fee reservation to CHARGED with the actual fee.
 *
 * Inputs:
 *   client - Transaction client.
 *   attemptId - Attempt id.
 *   fee - meta.fee.
 *   now - Time.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError.
 */
async function chargeFee(client: PoolClient, attemptId: string, fee: bigint, now: Date): Promise<void> {
  const usage = (await client.query<{ reserved_lamports: string }>(
    `SELECT reserved_lamports FROM v2_sponsor_usage WHERE prepared_transaction_id = $1 AND state = 'RESERVED' FOR UPDATE`, [attemptId])).rows[0];
  if (usage === undefined) return;
  const charged = fee < BigInt(usage.reserved_lamports) ? fee : BigInt(usage.reserved_lamports);
  await client.query(`UPDATE v2_sponsor_budgets b SET reserved_lamports = b.reserved_lamports - u.reserved_lamports,
       spent_lamports = b.spent_lamports + $2, updated_at = $3
      FROM v2_sponsor_usage u WHERE u.prepared_transaction_id = $1 AND u.state = 'RESERVED'
       AND b.cluster = u.cluster AND b.sponsor_address = u.sponsor_address AND b.period_start = u.period_start`,
    [attemptId, charged.toString(), now]);
  await client.query(`UPDATE v2_sponsor_usage SET state = 'CHARGED', charged_lamports = $2, settled_at = $3 WHERE prepared_transaction_id = $1`,
    [attemptId, charged.toString(), now]);
}

/** Attempts reconciled at once by one pass of the loop. */
export const RECONCILE_CONCURRENCY = 8;

/** Reconciliation passes per attempt in this process (telemetry only; cleared at finality). */
const passesByAttempt = new Map<string, number>();

/**
 * Reconciles every unresolved attempt of the cluster once.
 *
 * Inputs:
 *   ctx - Service context.
 *
 * Returns:
 *   Outcome per attempt id.
 *
 * Errors: None: a failing attempt is skipped and retried on the next pass.
 */
export async function reconcileOnce(ctx: V2Context): Promise<Map<string, ReconcileOutcome | "ERROR">> {
  const pending = await ctx.pool.query<{ prepared_transaction_id: string }>(
    `SELECT prepared_transaction_id FROM v2_transactions
      WHERE cluster = $1 AND state IN ('PREPARED', 'SIGNED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED', 'REQUIRES_REVIEW')
      ORDER BY last_valid_block_height LIMIT 200`, [ctx.cluster]);
  const outcomes = new Map<string, ReconcileOutcome | "ERROR">();
  // Attempts are independent: a bounded number run at once, so one attempt waiting on a slow endpoint does not hold
  // up the rest of the pass (each attempt's writes are still serialized under its row locks).
  const queue = pending.rows.map((row) => row.prepared_transaction_id);
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        outcomes.set(id, (await runTraced(() => reconcileAttempt(ctx, id))).result);
      } catch {
        outcomes.set(id, "ERROR");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, queue.length) }, worker));
  return outcomes;
}
