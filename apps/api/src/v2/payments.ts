import type { PoolClient } from "pg";
import {
  type AtomicAmount,
  type PreparedTransactionView,
  type PrepareRequest,
  type SponsorRequest,
  type SubmitResponse,
  attemptCanStillLand,
  checkSignedSimulation,
  evaluateSponsorship,
  insufficientFundsDetails,
  lamportLiabilities,
  worstCaseFeeLamports,
  WRAPPED_SOL_MINT,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, lockOne, newId, settlementAsset, sha256 } from "./context.ts";
import {
  type AttemptRow,
  type IntentRow,
  assertRequestPayable,
  associatedTokenAccount,
  bumpIntent,
  latestAttempt,
  ownedIntent,
} from "./intents.ts";
import { periodStart, sponsorAvailable } from "./quotes.ts";
import { sharedSpent } from "./sponsor-ledger.ts";
import { countTrace, currentTrace, span, spanSync } from "./trace.ts";
import { type RequestRow, bumpRequest, lockRequest } from "./requests.ts";
import { type ClockReading, readClocks, recordMarksLater } from "./timings.ts";
import { preflightLiquidity, reserveLiquidity } from "./settlement/liquidity.ts";
import { consistentSimulation } from "./snapshot.ts";
import { prepareConversion, submitConversion } from "./conversion-payments.ts";
import { prepareBorrow, submitBorrow } from "./lending-payments.ts";

/**
 * The funding route of an attempt's quote.
 *
 * Inputs:
 *   ctx - Context.
 *   quoteId - Quote id.
 *
 * Returns:
 *   The route.
 *
 * Errors: DatabaseError from pg.
 */
export async function attemptRoute(ctx: V2Context, quoteId: string): Promise<string> {
  return (await ctx.pool.query<{ route: string }>(`SELECT route FROM v2_funding_quotes WHERE quote_id = $1`, [quoteId])).rows[0]!.route;
}
import {
  analysePaymentMessage,
  buildPaymentTransaction,
  assertNotExecutable,
  cosignAsFeePayer,
  decodeWireTransaction,
  transactionSignatureOf,
  verifyAllSignatures,
  verifyMessageSignature,
  withFeePayerSignatureWithheld,
} from "./solana/payment-tx.ts";

/**
 * Prepare and submit. Prepare reserves a single-use invoice before it issues
 * any signable transaction. Submit verifies the exact message and the
 * customer's signature, revalidates the policy and the reservation,
 * simulates the identical message with the fee payer's signature withheld
 * (so nothing executable leaves the process), lets Payblo sign last,
 * verifies every signature locally, records the signed bytes in one
 * database transaction that rechecks every lock-protected condition, reads
 * the record back, and only then broadcasts the recorded bytes.
 */

type QuoteRow = {
  quote_id: string;
  intent_id: string;
  route: "DIRECT" | "JUPITER_V2_EXACT_IN" | "JUPITER_LEND_BORROW";
  availability: "AVAILABLE" | "UNAVAILABLE";
  debit_mint: string;
  debit_atomic: string | null;
  settlement_atomic: string;
  fee_payer: "PAYBLO" | "CUSTOMER" | null;
  payblo_max_fee_lamports: string | null;
  compute_unit_limit: number | null;
  compute_unit_price_micro_lamports: string | null;
  expires_at: Date | null;
};

/**
 * The value of a settled promise, or its error thrown.
 *
 * Inputs:
 *   result - From Promise.allSettled.
 *
 * Returns:
 *   The fulfilled value.
 *
 * Errors:
 *   Whatever the promise rejected with.
 */
function settled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

/** Lifetime of a blockhash in blocks, used only to estimate a wall-clock expiry. */
const MS_PER_BLOCK_ESTIMATE = 400;

/**
 * Prepares the exact transaction for a quote.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intentId - Intent id.
 *   request - Parsed body.
 *
 * Returns:
 *   The prepared transaction view.
 *
 * Errors:
 *   V2Error - FORBIDDEN, QUOTE_EXPIRED, QUOTE_UNAVAILABLE, INSUFFICIENT_FUNDS, SIMULATION_FAILED,
 *   REQUEST_*, OUTCOME_PENDING, DUPLICATE_PAYMENT, SPONSOR_UNAVAILABLE, INVALID_STATE, INTENT_EXPIRED.
 */
export async function prepareTransaction(ctx: V2Context, principal: SessionPrincipal, intentId: string, request: PrepareRequest): Promise<PreparedTransactionView> {
  if (request.payerWallet !== principal.walletAddress) throw new V2Error("FORBIDDEN", "This payment must be prepared for the signed-in wallet.");
  const checksStart = currentTrace()?.now();
  const intent = await ownedIntent(ctx.pool, principal, intentId);
  const now = ctx.now();
  assertPreparable(intent, now);
  const quote = (await ctx.pool.query<QuoteRow>(`SELECT * FROM v2_funding_quotes WHERE quote_id = $1 AND intent_id = $2`, [request.quoteId, intentId])).rows[0];
  if (quote === undefined) throw new V2Error("NOT_FOUND", "Quote not found.");
  if (quote.availability !== "AVAILABLE" || !["DIRECT", "JUPITER_V2_EXACT_IN", "JUPITER_LEND_BORROW"].includes(quote.route) || quote.fee_payer === null || quote.debit_atomic === null) {
    throw new V2Error("QUOTE_UNAVAILABLE", "This funding option is not available.");
  }
  if (quote.expires_at === null || quote.expires_at.getTime() <= now.getTime()) throw new V2Error("QUOTE_EXPIRED", "This quote has expired. Get a new quote.");
  if (quote.route === "JUPITER_V2_EXACT_IN") await enforcePriceProtection(ctx, quote.quote_id, request.acceptPriceDeviation ?? null, now);
  if (quote.route === "JUPITER_V2_EXACT_IN" || quote.route === "JUPITER_LEND_BORROW") {
    await assertNoLiveAttempt(ctx.pool as never, intentId);
    if (intent.payment_request_id !== null) {
      const requestRow = (await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!;
      await assertRequestPayable(ctx, requestRow, undefined, intentId);
    }
    // A USD bank invoice needs free provider-backed sandbox USD before anything signable is built.
    const obligation = await preflightLiquidity(ctx, intent.payment_request_id);
    const full = (await ctx.pool.query(`SELECT * FROM v2_funding_quotes WHERE quote_id = $1`, [quote.quote_id])).rows[0];
    // Borrowing is executed only because the customer selected this exact quote.
    return quote.route === "JUPITER_LEND_BORROW" ? prepareBorrow(ctx, principal, intent, full, obligation, now) : prepareConversion(ctx, principal, intent, full, obligation, now);
  }

  const asset = settlementAsset(intent.cluster as never);
  const payment = BigInt(intent.amount_atomic);
  const customerAta = await associatedTokenAccount(intent.payer_wallet, asset.mint);
  const feePayerRole = quote.fee_payer;
  // Independent checks and reads run together (PERF-01 B2). None of them writes payment state; each result is then
  // evaluated in the original order, so the first failure reported is the one reported before.
  const [liveAttempt, payable, liquidity, sponsor, reads] = await Promise.allSettled([
    assertNoLiveAttempt(ctx.pool as never, intentId),
    intent.payment_request_id === null ? Promise.resolve() : (async () => {
      const requestRow = (await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!;
      await assertRequestPayable(ctx, requestRow, undefined, intentId);
    })(),
    // A USD bank invoice needs free provider-backed sandbox USD before anything signable is built.
    span("prepare.liquidityPreflight", () => preflightLiquidity(ctx, intent.payment_request_id)),
    feePayerRole !== "PAYBLO" || ctx.feePayer === null ? Promise.resolve(ctx.feePayer !== null) : span("prepare.sponsorAvailable", () => sponsorAvailable(ctx,
      worstCaseFeeLamports(2, quote.compute_unit_limit ?? ctx.config.computeUnitLimit, BigInt(quote.compute_unit_price_micro_lamports ?? ctx.config.computeUnitPriceMicroLamports)))),
    span("prepare.reads", () => Promise.all([
      ctx.rpc.getTokenAccount(customerAta),
      ctx.rpc.getTokenAccount(intent.recipient_token_account),
      ctx.rpc.getLamports(intent.payer_wallet),
      ctx.rpc.getLatestBlockhash(),
    ])),
  ]);
  settled(liveAttempt);
  settled(payable);
  if (checksStart !== undefined) currentTrace()!.add("prepare.checks", currentTrace()!.now() - checksStart);
  const obligation = settled(liquidity);
  // The approved terms say Payblo pays the fee. If that is no longer possible, refuse: never switch the
  // fee payer, or any other term, behind the customer's back. The customer re-quotes and approves anew.
  if (feePayerRole === "PAYBLO" && (ctx.feePayer === null || !settled(sponsor))) {
    throw new V2Error("SPONSOR_UNAVAILABLE", "Payblo cannot cover the network fee right now. Get new quotes to see your options.");
  }
  const feePayer = feePayerRole === "PAYBLO" ? ctx.feePayer!.address : intent.payer_wallet;
  const cuLimit = quote.compute_unit_limit ?? ctx.config.computeUnitLimit;
  const cuPrice = BigInt(quote.compute_unit_price_micro_lamports ?? ctx.config.computeUnitPriceMicroLamports);
  const signatureCount = feePayerRole === "PAYBLO" ? 2 : 1;
  const worstFee = worstCaseFeeLamports(signatureCount, cuLimit, cuPrice);

  const [customerToken, recipientToken, lamports, blockhash] = settled(reads);
  const shortfall = insufficientFundsDetails(customerToken.slot.toString() as AtomicAmount, [
    { balance: "TOKEN", mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, requiredAtomic: payment.toString() as never,
      availableAtomic: (customerToken.exists ? customerToken.amount : 0n).toString() as never },
    ...(feePayerRole === "CUSTOMER" ? [{ balance: "LAMPORTS" as const, mint: null, symbol: "SOL", decimals: 9,
      requiredAtomic: worstFee.toString() as never, availableAtomic: lamports.lamports.toString() as never }] : []),
  ]);
  if (shortfall !== null) throw new V2Error("INSUFFICIENT_FUNDS", "Your balance is below what this payment needs.", shortfall);
  if (!recipientToken.exists || recipientToken.owner !== intent.recipient_wallet || recipientToken.mint !== asset.mint) {
    throw new V2Error("RECIPIENT_TOKEN_ACCOUNT_MISSING", "This recipient cannot receive USDC yet.");
  }

  const built = spanSync("prepare.build", () => buildPaymentTransaction({
    feePayer, customer: intent.payer_wallet, customerTokenAccount: customerAta, recipientTokenAccount: intent.recipient_token_account,
    mint: asset.mint, decimals: asset.decimals, amount: payment, references: [intent.reference, ...intent.external_references],
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight,
    computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice,
  }));
  // The balance checks above decide what the customer is told; the deltas below are compared only within one chain state.
  const snapshot = await span("prepare.simulation", () => consistentSimulation(ctx, built.unsignedWire, {
    sigVerify: false, tokenAccounts: [customerAta, intent.recipient_token_account], lamportAccounts: [],
  }));
  const simulation = snapshot.simulation;
  const customerAfter = simulation.tokenAmounts.get(customerAta);
  const recipientAfter = simulation.tokenAmounts.get(intent.recipient_token_account);
  const customerAt = snapshot.tokens.get(customerAta)!;
  const recipientAt = snapshot.tokens.get(intent.recipient_token_account)!;
  if (simulation.err !== null || customerAfter === null || customerAfter === undefined || recipientAfter === null || recipientAfter === undefined ||
      customerAt.amount - customerAfter !== payment || recipientAfter - recipientAt.amount !== payment) {
    throw new V2Error("SIMULATION_FAILED", "This payment would fail on Solana, so nothing was prepared.");
  }

  const attemptId = newId();
  // Display only (the wall-clock expiry estimate), so it is read while the attempt commits rather than after.
  const heightRead = span("prepare.blockHeight", () => ctx.rpc.getBlockHeight("confirmed").catch(() => blockhash.lastValidBlockHeight - 150n));
  const { updated, attemptNumber } = await span("prepare.commit", () => withTransaction(ctx.pool, async (client) => {
    let reservationId: string | null = null;
    if (intent.payment_request_id !== null) {
      const requestRow = await lockRequest(client, intent.payment_request_id);
      await assertRequestPayable(ctx, requestRow!, client, intentId);
      if (requestRow!.usage === "SINGLE_USE") reservationId = await reserveRequest(client, requestRow!, intent, now);
    }
    const locked = await ownedIntent(client, principal, intentId, true);
    assertPreparable(locked, now);
    const previous = await latestAttempt(client, intentId, true);
    if (previous !== null && previous.state === "PREPARED" && previous.fee_payer_role === "PAYBLO") {
      await client.query(
        `UPDATE v2_transactions SET state = 'ABANDONED', non_inclusion_proof = $2, updated_at = $3 WHERE prepared_transaction_id = $1`,
        [previous.prepared_transaction_id, JSON.stringify({ kind: "NEVER_COSIGNED", replacedBy: attemptId }), now]);
    } else if (previous !== null && attemptCanStillLand(previous.state, previous.fee_payer_role)) {
      throw liveAttemptError(previous);
    }
    const attemptNumber = locked.attempt_count + 1;
    await client.query(
      `INSERT INTO v2_transactions (
         prepared_transaction_id, intent_id, attempt_number, quote_id, cluster, reservation_id, payer_wallet, fee_payer, fee_payer_role,
         message_bytes, message_sha256, recent_blockhash, last_valid_block_height, compute_unit_limit, compute_unit_price_micro_lamports,
         debit_mint, debit_atomic, settlement_atomic, simulation, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'PREPARED', $20, $20)`,
      [attemptId, intentId, attemptNumber, quote.quote_id, intent.cluster, reservationId, intent.payer_wallet, feePayer, feePayerRole,
        built.messageBytes, built.messageSha256, blockhash.blockhash, blockhash.lastValidBlockHeight.toString(), cuLimit, cuPrice.toString(),
        asset.mint, payment.toString(), payment.toString(),
        JSON.stringify({ unitsConsumed: simulation.unitsConsumed, slot: simulation.slot.toString(), signaturesVerified: false }), now]);
    if (obligation !== null) {
      // Same transaction as the attempt: if the USD cannot be reserved, nothing is prepared.
      await span("prepare.liquidityReserve", () => reserveLiquidity(ctx, client, {
        obligation, intent, requestReservationId: reservationId, attemptId, debitMint: asset.mint, debitAtomic: payment, now,
      }));
    }
    const updated = await bumpIntent(client, intentId, now, {
      state: "READY", selected_quote_id: quote.quote_id, customer_debit_mint: asset.mint, customer_debit_atomic: payment.toString(), attempt_count: attemptNumber,
    });
    if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
    return { updated, attemptNumber };
  }));

  const zero = "0" as AtomicAmount;
  const liabilities = feePayerRole === "PAYBLO"
    ? lamportLiabilities({ networkFeePayer: "PAYBLO", signatureFeeLamports: zero, priorityFeeLamports: zero, rentNonRecoverableLamports: zero, rentRecoverableLamports: zero })
    : lamportLiabilities({ networkFeePayer: "CUSTOMER", signatureFeeLamports: "5000" as never, priorityFeeLamports: (worstFee - 5000n).toString() as never,
        rentNonRecoverableLamports: zero, rentRecoverableLamports: zero });
  const amount = { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: payment.toString() as AtomicAmount };
  const feePayerView = { role: feePayerRole, address: feePayer as never };
  const currentHeight = await heightRead;
  const remainingBlocks = blockhash.lastValidBlockHeight > currentHeight ? blockhash.lastValidBlockHeight - currentHeight : 0n;
  return {
    preparedTransactionId: attemptId as never,
    attemptNumber,
    intentId: intentId as never,
    intentVersion: updated.version,
    quoteId: quote.quote_id as never,
    cluster: intent.cluster as never,
    transaction: Buffer.from(built.unsignedWire).toString("base64"),
    messageSha256: built.messageSha256.toString("hex"),
    feePayer: feePayerView,
    signers: [
      { address: intent.payer_wallet as never, role: "CUSTOMER", signedBy: "WALLET" },
      ...(feePayerRole === "PAYBLO" ? [{ address: feePayer as never, role: "PAYBLO" as const, signedBy: "SERVER_AT_SUBMIT" as const }] : []),
    ],
    validity: {
      recentBlockhash: blockhash.blockhash as never,
      lastValidBlockHeight: blockhash.lastValidBlockHeight.toString() as never,
      estimatedExpiresAt: new Date(now.getTime() + Number(remainingBlocks) * MS_PER_BLOCK_ESTIMATE).toISOString() as never,
      quoteExpiresAt: quote.expires_at.toISOString() as never,
      independentlyBroadcastable: feePayerRole === "CUSTOMER",
    },
    simulation: { unitsConsumed: simulation.unitsConsumed, slot: simulation.slot.toString() as never, signaturesVerified: false },
    terms: {
      route: "DIRECT", fundingInput: amount, settlement: amount, conversion: null, feePayer: feePayerView,
      lamportLiabilities: liabilities, fundingLamports: zero, customerLamportsRequired: liabilities.totalLamports,
      paybloMaxFeeLamports: (feePayerRole === "PAYBLO" ? worstFee : 0n).toString() as never,
      computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice.toString() as never,
    },
    review: {
      recipientWallet: intent.recipient_wallet as never, recipientTokenAccount: intent.recipient_token_account as never,
      settlement: amount, customerDebit: { ...amount, bound: "EXACT" }, feePayer: feePayerView,
      customerNetworkFeeLamports: (feePayerRole === "PAYBLO" ? 0n : worstFee).toString() as never, conversion: null,
      references: [intent.reference, ...intent.external_references] as never,
    },
  };
}

/**
 * Refuses an intent that cannot be prepared.
 *
 * Inputs:
 *   intent - Intent row.
 *   now - Time.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2Error INVALID_STATE or INTENT_EXPIRED.
 */
export function assertPreparable(intent: IntentRow, now: Date): void {
  if (!["QUOTED", "READY"].includes(intent.state)) throw new V2Error("INVALID_STATE", "This payment cannot be prepared now.");
  if (intent.expires_at.getTime() <= now.getTime()) throw new V2Error("INTENT_EXPIRED", "This payment expired. Start again.");
}

/**
 * Refuses preparation while an attempt that Payblo cannot cancel may still land.
 *
 * Inputs:
 *   db - Database client.
 *   intentId - Intent id.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2Error OUTCOME_PENDING or DUPLICATE_PAYMENT.
 */
export async function assertNoLiveAttempt(db: PoolClient, intentId: string): Promise<void> {
  const attempt = await latestAttempt(db, intentId);
  if (attempt !== null && attemptCanStillLand(attempt.state, attempt.fee_payer_role) &&
      !(attempt.state === "PREPARED" && attempt.fee_payer_role === "PAYBLO")) {
    throw liveAttemptError(attempt);
  }
}

/**
 * The error for an attempt that blocks a new one.
 *
 * Inputs:
 *   attempt - The blocking attempt.
 *
 * Returns:
 *   OUTCOME_PENDING for an unsigned customer-paid attempt, else DUPLICATE_PAYMENT.
 *
 * Errors: None.
 */
export function liveAttemptError(attempt: AttemptRow): V2Error {
  return attempt.state === "PREPARED"
    ? new V2Error("OUTCOME_PENDING", "An earlier payment attempt may still be sent by your wallet. Try again shortly.", { kind: "RETRY_AFTER", retryAfterSeconds: 30 })
    : new V2Error("DUPLICATE_PAYMENT", "This payment was already signed. Follow it instead of signing again.");
}

/**
 * Takes or confirms this intent's reservation of a single-use request. The
 * caller holds the request row lock.
 *
 * Inputs:
 *   client - Transaction client.
 *   request - Locked request row.
 *   intent - Intent.
 *   now - Time.
 *
 * Returns:
 *   The reservation id.
 *
 * Errors:
 *   V2Error REQUEST_IN_PROGRESS when the partial unique index rejects a second reservation.
 */
export async function reserveRequest(client: PoolClient, request: RequestRow, intent: IntentRow, now: Date): Promise<string> {
  const existing = await client.query<{ reservation_id: string }>(
    `SELECT reservation_id FROM v2_request_reservations WHERE request_id = $1 AND intent_id = $2 AND state = 'ACTIVE'`,
    [request.request_id, intent.intent_id]);
  if (existing.rows[0] !== undefined) return existing.rows[0].reservation_id;
  const reservationId = newId();
  await client.query(
    `INSERT INTO v2_request_reservations (reservation_id, request_id, cluster, intent_id, payer_wallet, state, created_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
    [reservationId, request.request_id, request.cluster, intent.intent_id, intent.payer_wallet, now]);
  return reservationId;
}

/**
 * Verifies, simulates with the fee payer's signature withheld, co-signs (when Payblo pays), records,
 * confirms the record and broadcasts the recorded bytes.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intentId - Intent id.
 *   preparedTransactionId - Attempt id.
 *   signedBytes - Wire bytes from the wallet.
 *
 * Returns:
 *   The submit response (SIGNED or SUBMITTED).
 *
 * Errors:
 *   V2Error - TRANSACTION_MISMATCH, SIGNER_MISMATCH, TRANSACTION_EXPIRED, PREPARED_TRANSACTION_SUPERSEDED,
 *   REQUEST_IN_PROGRESS, REQUEST_ALREADY_PAID, SPONSOR_POLICY_REJECTED, SPONSOR_UNAVAILABLE,
 *   SIMULATION_FAILED, DUPLICATE_PAYMENT, INVALID_STATE, NOT_FOUND, RPC_UNAVAILABLE, INTERNAL_ERROR (the record
 *   could not be confirmed: nothing was sent from this request).
 */
export async function submitTransaction(
  ctx: V2Context,
  principal: SessionPrincipal,
  intentId: string,
  preparedTransactionId: string,
  signedBytes: Uint8Array,
  received: ClockReading | null = null,
): Promise<SubmitResponse> {
  const { intent, attempt } = await span("submit.load", async () => {
    const intent = await ownedIntent(ctx.pool, principal, intentId);
    const attempt = (await ctx.pool.query<AttemptRow>(
      `SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1 AND intent_id = $2`, [preparedTransactionId, intentId])).rows[0];
    return { intent, attempt };
  });
  if (attempt === undefined) throw new V2Error("NOT_FOUND", "Prepared transaction not found.");
  const localStart = currentTrace()?.now();

  // 1-2. Exact message and exact signature set.
  let decoded;
  try {
    decoded = decodeWireTransaction(signedBytes);
  } catch {
    throw new V2Error("TRANSACTION_MISMATCH", "These bytes are not the prepared transaction. Nothing was sent.");
  }
  if (!Buffer.from(decoded.messageBytes).equals(attempt.message_bytes)) {
    throw new V2Error("TRANSACTION_MISMATCH", "Your wallet changed this payment, so it was not sent.");
  }
  // A SOL-funded conversion has its own shape, signer set and checks; it is never co-signed by Payblo.
  if (attempt.debit_mint === WRAPPED_SOL_MINT) {
    return (await attemptRoute(ctx, attempt.quote_id)) === "JUPITER_LEND_BORROW"
      ? submitBorrow(ctx, principal, intent, attempt, decoded, signedBytes, received)
      : submitConversion(ctx, principal, intent, attempt, decoded, signedBytes, received);
  }
  const facts = analysePaymentMessage(decoded.messageBytes);
  const customerSignature = decoded.signatures.get(intent.payer_wallet) ?? null;
  const otherSigned = [...decoded.signatures.entries()].some(([signer, value]) => signer !== intent.payer_wallet && value !== null);
  if (customerSignature === null || otherSigned || facts.signers.length !== (attempt.fee_payer_role === "PAYBLO" ? 2 : 1) ||
      !(await verifyMessageSignature(intent.payer_wallet, customerSignature, decoded.messageBytes))) {
    throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or unexpected. Nothing was sent.");
  }
  // The message is the prepared one, so these already hold; they are checked again as the facts the payment rests on.
  if (facts.feePayer !== attempt.fee_payer || facts.recentBlockhash !== attempt.recent_blockhash ||
      facts.transfer.destination !== intent.recipient_token_account || facts.transfer.mint !== attempt.debit_mint ||
      facts.transfer.amount !== BigInt(attempt.debit_atomic) || facts.transfer.authority !== intent.payer_wallet) {
    throw new V2Error("TRANSACTION_MISMATCH", "These bytes are not the prepared transaction. Nothing was sent.");
  }
  if (localStart !== undefined) currentTrace()!.add("submit.localVerify", currentTrace()!.now() - localStart);

  // A retry of bytes already recorded returns the recorded signature.
  if (attempt.signed_bytes !== null) return recordedResponse(ctx, intentId, attempt, intent.payer_wallet, customerSignature);
  if (attempt.state !== "PREPARED") {
    throw attempt.state === "ABANDONED"
      ? new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.")
      : new V2Error("DUPLICATE_PAYMENT", "This payment was already signed. Follow it instead of signing again.");
  }

  // 3-4. Independent read-only checks run together (PERF-01 B2) and are evaluated in the original order, so the
  // first failure reported is the one reported before: still the open attempt, still within its block height, the
  // invoice reservation still held, then the fee-payer policy inputs. Nothing is signed before all of them pass.
  const sponsoring = attempt.fee_payer_role === "PAYBLO" && ctx.feePayer !== null && facts.feePayer === ctx.feePayer.address;
  const [latestRead, heightRead, reservationRead, spentRead, recipientRead] = await Promise.allSettled([
    span("submit.latestAttempt", () => latestAttempt(ctx.pool, intentId)),
    span("submit.blockHeight", () => ctx.rpc.getBlockHeight("confirmed")),
    intent.payment_request_id === null ? Promise.resolve() : span("submit.reservationCheck", async () => {
      const request = (await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!;
      await assertReservationHeld(ctx, request, intentId, null);
    }),
    sponsoring ? span("submit.sponsorHistory", () => sharedSpent(ctx, ctx.pool, periodStart(ctx.now()), 0n)) : Promise.resolve(0n),
    sponsoring ? span("submit.recipientRead", () => ctx.rpc.getTokenAccount(intent.recipient_token_account)) : Promise.resolve(null),
  ]);
  if (settled(latestRead)?.prepared_transaction_id !== preparedTransactionId) {
    throw new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.");
  }
  if (settled(heightRead) > BigInt(attempt.last_valid_block_height)) {
    throw new V2Error("TRANSACTION_EXPIRED", "This payment expired before it was sent. Prepare it again.");
  }
  settled(reservationRead);
  let reserveLamports = 0n;
  let chainSpent = 0n;
  if (attempt.fee_payer_role === "PAYBLO") {
    if (!sponsoring) {
      throw new V2Error("SPONSOR_UNAVAILABLE", "Payblo cannot cover the network fee right now.");
    }
    if (spentRead.status === "rejected") {
      throw new V2Error("SPONSOR_UNAVAILABLE", "Payblo cannot cover the network fee right now. Nothing was sent.");
    }
    chainSpent = spentRead.value;
    const recipient = settled(recipientRead)!;
    const decision = await span("submit.sponsorDecision", async () =>
      evaluateSponsorship(await sponsorRequest(ctx, intent, facts, recipient.exists, null, chainSpent), ctx.config.sponsorLimits));
    if (!decision.eligible) throw sponsorError(decision.reason);
    reserveLamports = decision.reserveLamports;
  }

  // 5-6. Pre-sponsorship simulation (D1): the identical message, the customer's authorization, and the fee payer's
  // signature withheld, so the bytes cannot execute wherever they are sent. Signature verification is off (every
  // signature is verified locally instead, below) and the blockhash is not replaced. Infrastructure failures may fail
  // over to the other endpoint; an execution error is an answer and refuses the payment with nothing recorded or sent.
  const customerAta = facts.transfer.source;
  const feePayerAddress = facts.feePayer;
  const simulatedBytes = withFeePayerSignatureWithheld(decoded.transaction);
  const snapshot = await span("submit.simulation", () => consistentSimulation(ctx, simulatedBytes, {
    sigVerify: false, tokenAccounts: [customerAta, intent.recipient_token_account], lamportAccounts: [feePayerAddress],
  }));
  const preSponsorSimulation = snapshot.simulation;
  const deltas = {
    feePayerLamportDelta: (preSponsorSimulation.lamports.get(feePayerAddress) ?? 0n) - snapshot.lamports.get(feePayerAddress)!,
    recipientDeltaAtomic: (preSponsorSimulation.tokenAmounts.get(intent.recipient_token_account) ?? 0n) - snapshot.tokens.get(intent.recipient_token_account)!.amount,
    customerDeltaAtomic: (preSponsorSimulation.tokenAmounts.get(customerAta) ?? 0n) - snapshot.tokens.get(customerAta)!.amount,
  };
  const simulationCheck = checkSignedSimulation({
    // The customer's signature was verified locally above; Payblo's is verified locally after it signs, before recording.
    signaturesVerified: true,
    succeeded: preSponsorSimulation.err === null,
    ...deltas,
  }, {
    reserveLamports: attempt.fee_payer_role === "PAYBLO" ? reserveLamports : worstCaseFeeLamports(1, attempt.compute_unit_limit, BigInt(attempt.compute_unit_price_micro_lamports)),
    paymentAtomic: BigInt(attempt.settlement_atomic),
    debitAtomic: BigInt(attempt.debit_atomic),
  });
  if (simulationCheck !== null) {
    // A concurrent submit of the same attempt may have recorded and landed it meanwhile.
    const current = (await ctx.pool.query<AttemptRow>(`SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1`, [preparedTransactionId])).rows[0]!;
    if (current.signed_bytes !== null) return recordedResponse(ctx, intentId, current, intent.payer_wallet, customerSignature);
    throw new V2Error("SIMULATION_FAILED", "This payment would fail on Solana, so it was not sent.");
  }

  // 7-8. Payblo signs last, in memory. 9. Every required signature is verified locally against the exact prepared message.
  let wireBytes: Uint8Array;
  let signature: string;
  if (attempt.fee_payer_role === "PAYBLO") {
    ({ wireBytes, signature } = await span("submit.cosign", () => cosignAsFeePayer(decoded.transaction, ctx.feePayer!.keyPair)));
  } else {
    wireBytes = signedBytes;
    signature = transactionSignatureOf(signedBytes);
  }
  const verifiedSigners = await span("submit.verifySignatures", () => verifyAllSignatures(wireBytes, attempt.message_bytes));
  if (verifiedSigners === null) {
    throw attempt.fee_payer_role === "PAYBLO"
      ? new V2Error("SPONSOR_UNAVAILABLE", "Payblo cannot cover the network fee right now. Nothing was sent.")
      : new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or unexpected. Nothing was sent.");
  }
  const provenance = preRecordProvenance({
    feePayerRole: attempt.fee_payer_role, messageSha256: attempt.message_sha256, simulatedBytes, simulation: preSponsorSimulation,
    accountsSlot: snapshot.tokens.get(customerAta)!.slot, signers: verifiedSigners,
    extra: {
      feePayerLamportDelta: deltas.feePayerLamportDelta.toString(),
      recipientDeltaAtomic: deltas.recipientDeltaAtomic.toString(),
      customerDeltaAtomic: deltas.customerDeltaAtomic.toString(),
    },
  });


  // 10. Record the exact signed bytes, the signature, the sponsor reservation and the simulation provenance in one
  // transaction that rechecks every lock-protected condition.
  const now = ctx.now();
  let alreadyRecorded: AttemptRow | null = null;
  let updated: IntentRow | null = null;
  let commitError: unknown = null;
  try {
    updated = await span("submit.commit", () => withTransaction(ctx.pool, async (client) => {
      if (intent.payment_request_id !== null) {
        const request = await lockRequest(client, intent.payment_request_id);
        await assertReservationHeld(ctx, request!, intentId, client);
      }
      const lockedIntent = await ownedIntent(client, principal, intentId, true);
      const lockedAttempt = await lockOne<AttemptRow>(client, `SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1 FOR UPDATE`, [preparedTransactionId]);
      if (lockedAttempt !== null && lockedAttempt.signed_bytes !== null) {
        alreadyRecorded = lockedAttempt;
        return lockedIntent;
      }
      if (lockedAttempt === null || lockedAttempt.state !== "PREPARED") {
        throw new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.");
      }
      if (lockedIntent.state !== "READY") throw new V2Error("INVALID_STATE", "This payment can no longer be submitted.");
      if (attempt.fee_payer_role === "PAYBLO") {
        await span("submit.sponsorReserve", () => reserveSponsorFee(ctx, client, intent, facts, preparedTransactionId, signature, reserveLamports, now, chainSpent));
      }
      await client.query(
        `UPDATE v2_transactions SET state = 'SIGNED', signature = $2, signed_bytes = $3, signed_at = $4, signed_simulation = $5, updated_at = $4
          WHERE prepared_transaction_id = $1`,
        [preparedTransactionId, signature, Buffer.from(wireBytes), now, JSON.stringify(provenance)]);
      const bumped = await bumpIntent(client, intentId, now, { state: "PROCESSING" });
      if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
      return bumped;
    }));
  } catch (error) {
    // A refusal decided inside the transaction rolled it back: nothing was recorded or sent.
    if (error instanceof V2Error) throw error;
    // Anything else (a lost COMMIT answer, a dropped connection) leaves the outcome to the record itself.
    commitError = error;
  }
  if (alreadyRecorded !== null) return recordedResponse(ctx, intentId, alreadyRecorded, intent.payer_wallet, customerSignature);

  // 11. Confirm the commit by reading the record back. The bytes broadcast are the bytes read from it, never the ones in memory.
  const recorded = await confirmRecord(ctx, preparedTransactionId, wireBytes, commitError);
  if (recorded.ours === false) return recordedResponse(ctx, intentId, recorded.row, intent.payer_wallet, customerSignature);
  const version = updated?.version ?? (await ctx.pool.query<{ version: number }>(`SELECT version FROM v2_payment_intents WHERE intent_id = $1`, [intentId])).rows[0]!.version;

  const signedRecorded = readClocks(ctx);
  // Everything up to the commit, before broadcast: the signed-transaction verification path.
  const signedSummary = currentTrace()?.summary();
  // 12. Broadcast only the committed record's bytes, with the node's standard preflight on.
  const state = await broadcastRecorded(ctx, preparedTransactionId, new Uint8Array(recorded.row.signed_bytes!), { intentId, cluster: intent.cluster });
  const timing = { intentId, cluster: intent.cluster, attemptId: preparedTransactionId };
  recordMarksLater(ctx.pool, [
    ...(received === null ? [] : [{ ...timing, stage: "SUBMIT_RECEIVED" as const, reading: received, quality: "OBSERVED" as const }]),
    { ...timing, stage: "SIGNED_RECORDED", reading: signedRecorded, quality: "OBSERVED", ...(signedSummary === undefined ? {} : { detail: signedSummary }) },
  ]);
  return { intentId: intentId as never, preparedTransactionId: preparedTransactionId as never, signature: recorded.row.signature as never, state, intentVersion: version };
}

/**
 * D1 step 11 for every route: confirms a commit by reading the attempt back, so only recorded bytes are broadcast.
 * A refusal decided inside the transaction never reaches here (the caller rethrows V2Error); any other commit error
 * (a lost COMMIT answer, a dropped connection) is settled by what the row holds.
 *
 * Inputs:
 *   ctx - Service context.
 *   attemptId - Attempt id.
 *   wireBytes - The signed bytes this request tried to record.
 *   commitError - The non-V2Error the commit threw, or null.
 *
 * Returns:
 *   The recorded row, and whether it holds exactly these bytes (false: another request recorded other bytes).
 *
 * Errors:
 *   V2Error INTERNAL_ERROR - Neither the commit nor the record can be confirmed, or nothing was recorded. Nothing is sent.
 *   The commit error itself when the row shows nothing recorded.
 */
export async function confirmRecord(
  ctx: V2Context, attemptId: string, wireBytes: Uint8Array, commitError: unknown,
): Promise<{ row: AttemptRow; ours: boolean }> {
  const row = await span("submit.confirmRecord", () => ctx.pool.query<AttemptRow>(
    `SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1`, [attemptId])).then((r) => r.rows[0] ?? null, () => null);
  if (row === null) {
    // If the record exists, reconciliation broadcasts it, and a retry of these bytes returns its signature.
    throw new V2Error("INTERNAL_ERROR", "Your payment could not be confirmed as recorded, so it was not sent from here. Check its status before trying again.");
  }
  if (row.signed_bytes === null) {
    if (commitError !== null) throw commitError;
    throw new V2Error("INTERNAL_ERROR", "Your payment was not recorded, so it was not sent.");
  }
  return { row, ours: Buffer.from(row.signed_bytes).equals(Buffer.from(wireBytes)) };
}

/**
 * The genuine provenance of the pre-record simulation that admitted signed bytes (D1): what was simulated, how,
 * where and at which slot, and which signatures were verified locally. Stored once in `signed_simulation`.
 *
 * Inputs:
 *   input.feePayerRole - PAYBLO (stage PRE_SPONSORSHIP) or CUSTOMER (stage PRE_RECORD).
 *   input.messageSha256 - The prepared message's hash.
 *   input.simulatedBytes - The exact bytes simulated (fee payer signature withheld).
 *   input.simulation - The simulation result.
 *   input.accountsSlot - Slot of the balance snapshot.
 *   input.signers - Signers verified locally.
 *   input.extra - Route-specific measured facts (strings).
 *
 * Returns:
 *   The JSON object to store.
 *
 * Errors: None.
 */
export function preRecordProvenance(input: {
  feePayerRole: string; messageSha256: Buffer; simulatedBytes: Uint8Array; simulation: { slot: bigint; unitsConsumed: number; endpoint?: string };
  accountsSlot: bigint; signers: string[]; extra: Record<string, string>;
}): Record<string, unknown> {
  return {
    stage: input.feePayerRole === "PAYBLO" ? "PRE_SPONSORSHIP" : "PRE_RECORD",
    messageSha256: input.messageSha256.toString("hex"),
    simulatedBytesSha256: sha256(input.simulatedBytes).toString("hex"),
    feePayerSignature: "WITHHELD",
    sigVerify: false,
    replaceRecentBlockhash: false,
    signaturesVerified: false,
    localSignatureVerification: { algorithm: "ed25519", signers: input.signers, result: "ALL_VALID" },
    endpoint: input.simulation.endpoint ?? null,
    slot: input.simulation.slot.toString(),
    contextSlot: input.simulation.slot.toString(),
    accountsSlot: input.accountsSlot.toString(),
    unitsConsumed: input.simulation.unitsConsumed,
    err: null,
    ...input.extra,
  };
}

/**
 * The response for a submit of an attempt whose signed bytes are already
 * recorded: the recorded signature when the customer signature is the same,
 * otherwise DUPLICATE_PAYMENT. Nothing is co-signed or sent again here.
 *
 * Inputs:
 *   ctx - Service context.
 *   intentId - Intent id.
 *   attempt - Attempt with recorded bytes.
 *   payer - Customer wallet.
 *   customerSignature - Signature in the submitted bytes.
 *
 * Returns:
 *   The submit response.
 *
 * Errors:
 *   V2Error DUPLICATE_PAYMENT for different signed bytes.
 */
export async function recordedResponse(
  ctx: V2Context,
  intentId: string,
  attempt: AttemptRow,
  payer: string,
  customerSignature: Uint8Array,
): Promise<SubmitResponse> {
  const stored = decodeWireTransaction(attempt.signed_bytes!).signatures.get(payer);
  if (stored === null || stored === undefined || !Buffer.from(stored).equals(customerSignature)) {
    throw new V2Error("DUPLICATE_PAYMENT", "This payment was already signed. Follow it instead of signing again.");
  }
  const intent = (await ctx.pool.query<{ version: number }>(`SELECT version FROM v2_payment_intents WHERE intent_id = $1`, [intentId])).rows[0]!;
  return {
    intentId: intentId as never, preparedTransactionId: attempt.prepared_transaction_id as never, signature: attempt.signature as never,
    state: attempt.state, intentVersion: intent.version,
  };
}

/**
 * Sends recorded bytes and marks the attempt SUBMITTED when RPC accepts.
 *
 * Inputs:
 *   ctx - Service context.
 *   attemptId - Attempt id.
 *   wireBytes - Recorded signed bytes.
 *
 * Returns:
 *   SUBMITTED when accepted, SIGNED when RPC did not answer (reconciliation continues).
 *
 * Errors: None.
 */
export async function broadcastRecorded(
  ctx: V2Context, attemptId: string, wireBytes: Uint8Array, timing: { intentId: string; cluster: string } | null = null,
): Promise<"SIGNED" | "SUBMITTED"> {
  // The bytes are durably recorded (every caller passes the committed record's bytes): observe the signature on every
  // verifier now, before the broadcast, so a transaction that finalizes before a subscription is acknowledged is still
  // caught. Observation only; every decision stays in reconcileAttempt.
  const signature = transactionSignatureOf(wireBytes);
  ctx.finalityWatch?.watch(attemptId, signature);
  const started = readClocks(ctx);
  const mark = (stage: "BROADCAST_STARTED" | "RPC_ACCEPTED", reading: ClockReading) => ({
    intentId: timing!.intentId, cluster: timing!.cluster, attemptId, stage, reading, quality: "OBSERVED" as const, rpcLabel: ctx.rpc.label,
  });
  try {
    await span("broadcast.send", () => ctx.rpc.sendRaw(wireBytes));
  } catch {
    if (timing !== null) recordMarksLater(ctx.pool, [mark("BROADCAST_STARTED", started)]);
    await ctx.pool.query(`UPDATE v2_transactions SET submit_attempts = submit_attempts + 1, last_submitted_at = $2 WHERE prepared_transaction_id = $1`,
      [attemptId, ctx.now()]);
    return "SIGNED";
  }
  ctx.finalityWatch?.accepted?.(signature);
  if (timing !== null) recordMarksLater(ctx.pool, [mark("BROADCAST_STARTED", started), mark("RPC_ACCEPTED", readClocks(ctx))]);
  const recordStart = currentTrace()?.now();
  const now = ctx.now();
  const result = await ctx.pool.query(
    `UPDATE v2_transactions SET state = CASE WHEN state = 'SIGNED' THEN 'SUBMITTED' ELSE state END,
            submit_attempts = submit_attempts + 1, first_submitted_at = COALESCE(first_submitted_at, $2), last_submitted_at = $2, updated_at = $2
      WHERE prepared_transaction_id = $1 RETURNING state`,
    [attemptId, now]);
  if (recordStart !== undefined) currentTrace()!.add("broadcast.record", currentTrace()!.now() - recordStart);
  return result.rows[0]?.state === "SIGNED" ? "SIGNED" : "SUBMITTED";
}

/**
 * Requires the request open and held by this intent's ACTIVE reservation.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Request row (locked when client is given).
 *   intentId - Submitting intent.
 *   client - Transaction client, or null for an unlocked pre-check.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2Error REQUEST_IN_PROGRESS or REQUEST_ALREADY_PAID.
 */
export async function assertReservationHeld(ctx: V2Context, request: RequestRow, intentId: string, client: PoolClient | null): Promise<void> {
  if (request.usage !== "SINGLE_USE") return;
  const db = client ?? ctx.pool;
  const holder = await span("check.reservation", () => db.query<{ intent_id: string; state: string }>(
    `SELECT intent_id, state FROM v2_request_reservations WHERE request_id = $1 AND state IN ('ACTIVE', 'SETTLED')`, [request.request_id]));
  const held = holder.rows[0];
  const details = { kind: "REQUEST_STATUS" as const, reference: request.reference as never, state: request.state,
    payment: (held?.state === "SETTLED" || request.state === "PAID" ? "FINALIZED" : held === undefined ? "NONE" : "PROCESSING") as never,
    statusVersion: Number(request.status_version) };
  if (request.state === "PAID" || held?.state === "SETTLED") throw new V2Error("REQUEST_ALREADY_PAID", "This request is already paid.", details);
  if (request.state !== "OPEN" || held === undefined || held.intent_id !== intentId) {
    throw new V2Error("REQUEST_IN_PROGRESS", "Someone else is paying this request, so your payment was not sent.", details);
  }
}

/**
 * Builds the facts the fee-payer policy needs.
 *
 * Inputs:
 *   ctx - Service context.
 *   intent - Intent.
 *   facts - Decoded message.
 *   recipientExists - Whether the recipient token account exists.
 *   client - Transaction client holding the wallet lock, or null for a pre-check.
 *   chainSpent - The key's fees in the period as every deployment sees them (sharedSpent).
 *
 * Returns:
 *   The sponsor request.
 *
 * Errors: DatabaseError from pg.
 */
async function sponsorRequest(
  ctx: V2Context,
  intent: IntentRow,
  facts: ReturnType<typeof analysePaymentMessage>,
  recipientExists: boolean,
  client: PoolClient | null,
  chainSpent: bigint,
): Promise<SponsorRequest> {
  const db = client ?? ctx.pool;
  const now = ctx.now();
  const usage = await db.query<{ hour: string; day: string }>(
    `SELECT COALESCE(SUM(CASE WHEN u.created_at > $3 THEN (CASE WHEN t.state = 'FAILED' THEN 2 ELSE 1 END) END), 0) AS hour,
            COALESCE(SUM(CASE WHEN t.state = 'FAILED' THEN 2 ELSE 1 END), 0) AS day
       FROM v2_sponsor_usage u JOIN v2_transactions t ON t.prepared_transaction_id = u.prepared_transaction_id
      WHERE u.cluster = $1 AND u.payer_wallet = $2 AND u.created_at > $4 AND u.state <> 'RELEASED'`,
    [ctx.cluster, intent.payer_wallet, new Date(now.getTime() - 3_600_000), new Date(now.getTime() - 86_400_000)]);
  const budget = await db.query<{ limit_lamports: string; reserved_lamports: string; spent_lamports: string; disabled: boolean }>(
    `SELECT limit_lamports, reserved_lamports, spent_lamports, disabled FROM v2_sponsor_budgets
      WHERE cluster = $1 AND sponsor_address = $2 AND period_start = $3::date`,
    [ctx.cluster, ctx.feePayer!.address, periodStart(now)]);
  const b = budget.rows[0];
  // Spending by any deployment that shares this key counts against the budget. The chain total is read
  // before any lock is taken and compared here with this deployment's own settled spending.
  const localSpent = BigInt(b?.spent_lamports ?? "0");
  const spent = chainSpent > localSpent ? chainSpent : localSpent;
  const asset = settlementAsset(intent.cluster as never);
  return {
    route: "DIRECT",
    debitMint: facts.transfer.mint,
    settlementMint: asset.mint,
    signatureCount: facts.signers.length,
    feePayerIsPayblo: facts.feePayer === ctx.feePayer!.address,
    programIds: facts.programIds,
    instructionCount: facts.instructionCount,
    feePayerUsedElsewhere: facts.feePayerUsedElsewhere,
    usesLookupTables: facts.usesLookupTables,
    recipientTokenAccountExists: recipientExists,
    computeUnitLimit: facts.computeUnitLimit,
    computeUnitPriceMicroLamports: facts.computeUnitPriceMicroLamports,
    walletSponsoredLastHour: Number(usage.rows[0]?.hour ?? 0),
    walletSponsoredLastDay: Number(usage.rows[0]?.day ?? 0),
    budget: b === undefined
      ? { limitLamports: ctx.config.dailyBudgetLamports, reservedLamports: 0n, spentLamports: spent, disabled: false }
      : { limitLamports: BigInt(b.limit_lamports), reservedLamports: BigInt(b.reserved_lamports), spentLamports: spent, disabled: b.disabled },
  };
}

/**
 * Re-evaluates the policy under the per-wallet lock and the budget row lock,
 * reserves the worst-case fee and records the usage. Runs inside the
 * transaction that records the signed bytes.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Transaction client.
 *   intent - Intent.
 *   facts - Decoded message.
 *   attemptId - Attempt id.
 *   signature - Transaction signature.
 *   reserveLamports - Worst-case fee.
 *   now - Time.
 *   chainSpent - The key's fees in the period as every deployment sees them, read before the locks.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2Error SPONSOR_UNAVAILABLE or SPONSOR_POLICY_REJECTED.
 */
async function reserveSponsorFee(
  ctx: V2Context,
  client: PoolClient,
  intent: IntentRow,
  facts: ReturnType<typeof analysePaymentMessage>,
  attemptId: string,
  signature: string,
  reserveLamports: bigint,
  now: Date,
  chainSpent: bigint,
): Promise<void> {
  const feePayer = ctx.feePayer!.address;
  const period = periodStart(now);
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`v2-sponsor:${ctx.cluster}:${intent.payer_wallet}`]);
  await client.query(
    `INSERT INTO v2_sponsor_budgets (cluster, sponsor_address, period_start, limit_lamports, updated_at)
     VALUES ($1, $2, $3::date, $4, $5) ON CONFLICT DO NOTHING`,
    [ctx.cluster, feePayer, period, ctx.config.dailyBudgetLamports.toString(), now]);
  await client.query(`SELECT 1 FROM v2_sponsor_budgets WHERE cluster = $1 AND sponsor_address = $2 AND period_start = $3::date FOR UPDATE`,
    [ctx.cluster, feePayer, period]);
  const decision = evaluateSponsorship(await sponsorRequest(ctx, intent, facts, true, client, chainSpent), ctx.config.sponsorLimits);
  if (!decision.eligible) throw sponsorError(decision.reason);
  if (decision.reserveLamports !== reserveLamports) throw new V2Error("SPONSOR_POLICY_REJECTED", "The fee changed. Nothing was sent.");
  await client.query(
    `UPDATE v2_sponsor_budgets SET reserved_lamports = reserved_lamports + $4, transaction_count = transaction_count + 1, updated_at = $5
      WHERE cluster = $1 AND sponsor_address = $2 AND period_start = $3::date`,
    [ctx.cluster, feePayer, period, reserveLamports.toString(), now]);
  await client.query(
    `INSERT INTO v2_sponsor_usage (usage_id, cluster, sponsor_address, period_start, prepared_transaction_id, signature, payer_wallet,
       reserved_lamports, state, created_at)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, 'RESERVED', $9)`,
    [newId(), ctx.cluster, feePayer, period, attemptId, signature, intent.payer_wallet, reserveLamports.toString(), now]);
}

/**
 * Maps a policy refusal to its error code.
 *
 * Inputs:
 *   reason - Refusal reason.
 *
 * Returns:
 *   SPONSOR_UNAVAILABLE for capacity reasons, else SPONSOR_POLICY_REJECTED.
 *
 * Errors: None.
 */
function sponsorError(reason: string): V2Error {
  const capacity = ["WALLET_HOURLY_CAP", "WALLET_DAILY_CAP", "SPONSOR_DISABLED", "DAILY_BUDGET_EXHAUSTED"].includes(reason);
  return capacity
    ? new V2Error("SPONSOR_UNAVAILABLE", "Payblo cannot cover the network fee right now. Nothing was sent.")
    : new V2Error("SPONSOR_POLICY_REJECTED", "This transaction does not meet Payblo's fee policy. Nothing was sent.");
}

/**
 * Enforces a conversion quote's stored execution price protection (M6.2.5) before anything signable is built. Prepare
 * then builds from the stored provider build, re-verifying its input and guaranteed minimum output, so the executed terms
 * are exactly the evaluated ones; final transaction effects are still verified after signing, as before.
 *
 * Inputs:
 *   ctx - Context.
 *   quoteId - The selected conversion quote.
 *   accept - The customer's explicit acceptance, or null.
 *   now - Prepare time.
 *
 * Returns: Nothing when the quote may be prepared (an acceptance is recorded once).
 *
 * Errors:
 *   V2Error PRICE_PROTECTION_REJECTED (no stored evaluation, or REJECTED), REQUOTE_REQUIRED, PRICE_DEVIATION_ACCEPTANCE_REQUIRED
 *   (missing or mismatched acceptance).
 */
async function enforcePriceProtection(ctx: V2Context, quoteId: string, accept: { worstCaseAdverseBps: number } | null, now: Date): Promise<void> {
  const row = (await ctx.pool.query<{ decision: string | null; protection: { deviation?: { worstCaseAdverseBps?: number | null }; execution?: { minimumOutputAtomic?: string } } | null;
    minimum: string | null; accepted_bps: number | null }>(
    `SELECT price_protection_decision AS decision, price_protection AS protection, swap_minimum_output_atomic::text AS minimum,
            price_deviation_accepted_bps AS accepted_bps FROM v2_funding_quotes WHERE quote_id = $1`, [quoteId])).rows[0];
  // Fail closed: a conversion quote without a stored evaluation is never executable.
  if (row === undefined || row.decision === null || row.protection === null) {
    throw new V2Error("PRICE_PROTECTION_REJECTED", "This conversion could not be checked against the market price. Get a new quote.");
  }
  if (row.protection.execution?.minimumOutputAtomic !== row.minimum) throw new V2Error("REQUOTE_REQUIRED", "The quoted terms changed. Get a new quote.");
  if (row.decision === "REJECTED") throw new V2Error("PRICE_PROTECTION_REJECTED", "This conversion's price is too far from the market price.");
  if (row.decision === "REQUOTE_REQUIRED") throw new V2Error("REQUOTE_REQUIRED", "The price moved. Get a new quote.");
  if (row.decision === "ACCEPTANCE_REQUIRED") {
    const worst = row.protection.deviation?.worstCaseAdverseBps ?? null;
    if (accept === null || worst === null || accept.worstCaseAdverseBps !== worst) {
      throw new V2Error("PRICE_DEVIATION_ACCEPTANCE_REQUIRED", "Confirm the price difference shown for this conversion to continue.");
    }
    if (row.accepted_bps === null) {
      await ctx.pool.query(`UPDATE v2_funding_quotes SET price_deviation_accepted_at = $2, price_deviation_accepted_bps = $3
        WHERE quote_id = $1 AND price_deviation_accepted_at IS NULL`, [quoteId, now, worst]);
    }
  }
}
