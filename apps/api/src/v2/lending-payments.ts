import {
  type AtomicAmount,
  LEND_DISCLOSURE,
  type LendTerms,
  type PreparedTransactionView,
  type SubmitResponse,
  WRAPPED_SOL_MINT,
  attemptCanStillLand,
  insufficientFundsDetails,
  lamportLiabilities,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, lockOne, newId, settlementAsset } from "./context.ts";
import { conversionAccounts } from "./conversion.ts";
import { type AttemptRow, type IntentRow, assertRequestPayable, bumpIntent, latestAttempt, ownedIntent } from "./intents.ts";
import { type LendMessageFacts, analyseLendMessage, buildLendTransaction, checkLendSimulation } from "./lending.ts";
import type { JupiterInstruction } from "./solana/conversion-tx.ts";
import { assertPreparable, assertReservationHeld, broadcastRecorded, confirmRecord, liveAttemptError, preRecordProvenance, recordedResponse, reserveRequest } from "./payments.ts";
import { type ClockReading, readClocks, recordMarksLater } from "./timings.ts";
import { type RequestRow, bumpRequest, lockRequest } from "./requests.ts";
import { reserveLiquidity } from "./settlement/liquidity.ts";
import type { ObligationRow } from "./settlement/status.ts";
import { consistentSimulation } from "./snapshot.ts";
import { type DecodedTransaction, transactionSignatureOf, verifyAllSignatures, verifyMessageSignature, withFeePayerSignatureWithheld } from "./solana/payment-tx.ts";

/**
 * Preparation and submission of a borrow-to-spend payment. The customer is the
 * only signer and pays every fee and rent; the transaction deposits exactly
 * the quoted collateral, borrows exactly the payment and transfers exactly the
 * payment to the intent's recipient, so direct USDC and USD bank obligations
 * are served the same way.
 */

type BorrowQuoteRow = {
  quote_id: string;
  debit_atomic: string;
  compute_unit_limit: number;
  compute_unit_price_micro_lamports: string;
  signature_fee_lamports: string;
  priority_fee_lamports: string;
  rent_nonrecoverable_lamports: string;
  rent_recoverable_lamports: string;
  customer_lamports_required: string;
  expires_at: Date;
  provider_response: { terms: LendTerms; lendInstructions: JupiterInstruction[]; lookupTables: Record<string, string[]>; wsolExists: boolean; usdcAccountExists: boolean };
};

const MS_PER_BLOCK_ESTIMATE = 400;

/**
 * The fee and rent bound a borrow simulation may show besides the collateral.
 *
 * Inputs:
 *   quote - The stored quote.
 *
 * Returns:
 *   Lamports.
 *
 * Errors: None.
 */
function otherLamportsBound(quote: BorrowQuoteRow): bigint {
  return BigInt(quote.signature_fee_lamports) + BigInt(quote.priority_fee_lamports) + BigInt(quote.rent_nonrecoverable_lamports);
}

/**
 * Prepares the exact borrow-to-spend transaction for a quote the customer selected.
 *
 * Inputs:
 *   ctx, principal, intent, quote, obligation, now - As for prepareConversion.
 *
 * Returns:
 *   The prepared transaction view.
 *
 * Errors:
 *   V2Error QUOTE_UNAVAILABLE (lending disabled, wallet or position changed), INSUFFICIENT_FUNDS, RECIPIENT_TOKEN_ACCOUNT_MISSING,
 *   SIMULATION_FAILED, OUTCOME_PENDING, DUPLICATE_PAYMENT, REQUEST_*, SETTLEMENT_*.
 */
export async function prepareBorrow(
  ctx: V2Context, principal: SessionPrincipal, intent: IntentRow, quote: BorrowQuoteRow, obligation: ObligationRow | null, now: Date,
): Promise<PreparedTransactionView> {
  if (ctx.lending?.enabled !== true || ctx.lend == null) throw new V2Error("QUOTE_UNAVAILABLE", "Borrowing is not enabled.");
  const asset = settlementAsset(intent.cluster as never);
  const payment = BigInt(intent.amount_atomic);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const { terms, lendInstructions, lookupTables, wsolExists } = quote.provider_response;
  const collateral = BigInt(terms.collateralAtomic);
  const [wsol, recipient, lamports, blockhash, positions] = await Promise.all([
    ctx.rpc.getTokenAccount(accounts.wsolAccount), ctx.rpc.getTokenAccount(intent.recipient_token_account), ctx.rpc.getLamports(intent.payer_wallet),
    ctx.rpc.getLatestBlockhash(), ctx.lend.getPositions(accounts.customer),
  ]);
  const position = positions.find((p) => p.vaultId === terms.vaultId && !p.isLiquidated) ?? null;
  if (wsol.exists !== wsolExists || (position?.id ?? null) !== terms.positionId) {
    throw new V2Error("QUOTE_UNAVAILABLE", "Your wallet or lending position changed since this quote. Get a new quote.");
  }
  if (!recipient.exists || recipient.owner !== intent.recipient_wallet || recipient.mint !== asset.mint) {
    throw new V2Error("RECIPIENT_TOKEN_ACCOUNT_MISSING", "This recipient cannot receive USDC yet.");
  }
  const required = BigInt(quote.customer_lamports_required);
  const shortfall = insufficientFundsDetails(lamports.slot.toString() as AtomicAmount, [{ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9,
    requiredAtomic: required.toString() as never, availableAtomic: lamports.lamports.toString() as never }]);
  if (shortfall !== null) throw new V2Error("INSUFFICIENT_FUNDS", "Your SOL balance is below what borrowing needs.", shortfall);
  const references = [intent.reference, ...intent.external_references];
  const cuLimit = quote.compute_unit_limit;
  const cuPrice = BigInt(quote.compute_unit_price_micro_lamports);
  const built = buildLendTransaction({
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, references, collateral, wsolExists, lendInstructions, lookupTables,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice,
  });
  let facts: LendMessageFacts;
  try {
    facts = analyseLendMessage(built.messageBytes, lookupTables, { ...accounts, vaultId: terms.vaultId });
  } catch {
    throw new V2Error("QUOTE_UNAVAILABLE", "The borrowing transaction falls outside what Payblo verifies. Get a new quote.");
  }
  if (built.unsignedWire.length > 1232 || facts.newCollateral !== collateral || facts.newDebt !== payment || facts.transfer.amount !== payment ||
      facts.transfer.destination !== intent.recipient_token_account) {
    throw new V2Error("QUOTE_UNAVAILABLE", "The borrowing terms changed. Get a new quote.");
  }
  const snapshot = await consistentSimulation(ctx, built.unsignedWire, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, intent.recipient_token_account, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const checked = checkLendSimulation(snapshot, { accounts, recipientTokenAccount: intent.recipient_token_account, payment, collateral, wsolExists,
    maxOtherLamports: otherLamportsBound(quote) });
  if (!checked.ok) throw new V2Error("SIMULATION_FAILED", "This payment would fail on Solana, so nothing was prepared.");

  const attemptId = newId();
  const { updated, attemptNumber } = await withTransaction(ctx.pool, async (client) => {
    let reservationId: string | null = null;
    if (intent.payment_request_id !== null) {
      const requestRow = await lockRequest(client, intent.payment_request_id) as RequestRow;
      await assertRequestPayable(ctx, requestRow, client, intent.intent_id);
      if (requestRow.usage === "SINGLE_USE") reservationId = await reserveRequest(client, requestRow, intent, now);
    }
    const locked = await ownedIntent(client, principal, intent.intent_id, true);
    assertPreparable(locked, now);
    const previous = await latestAttempt(client, intent.intent_id, true);
    if (previous !== null && previous.state === "PREPARED" && previous.fee_payer_role === "PAYBLO") {
      await client.query(`UPDATE v2_transactions SET state = 'ABANDONED', non_inclusion_proof = $2, updated_at = $3 WHERE prepared_transaction_id = $1`,
        [previous.prepared_transaction_id, JSON.stringify({ kind: "NEVER_COSIGNED", replacedBy: attemptId }), now]);
    } else if (previous !== null && attemptCanStillLand(previous.state, previous.fee_payer_role)) {
      throw liveAttemptError(previous);
    }
    const attemptNumber = locked.attempt_count + 1;
    const debit = collateral + BigInt(terms.roundingLamports);
    await client.query(
      `INSERT INTO v2_transactions (
         prepared_transaction_id, intent_id, attempt_number, quote_id, cluster, reservation_id, payer_wallet, fee_payer, fee_payer_role,
         message_bytes, message_sha256, recent_blockhash, last_valid_block_height, compute_unit_limit, compute_unit_price_micro_lamports,
         lookup_tables, debit_mint, debit_atomic, settlement_atomic, simulation, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'CUSTOMER', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'PREPARED', $19, $19)`,
      [attemptId, intent.intent_id, attemptNumber, quote.quote_id, intent.cluster, reservationId, intent.payer_wallet, built.messageBytes, built.messageSha256,
        blockhash.blockhash, blockhash.lastValidBlockHeight.toString(), cuLimit, cuPrice.toString(), JSON.stringify(lookupTables), WRAPPED_SOL_MINT,
        debit.toString(), payment.toString(),
        JSON.stringify({ route: "JUPITER_LEND_BORROW", unitsConsumed: snapshot.simulation.unitsConsumed, slot: snapshot.simulation.slot.toString(), signaturesVerified: false,
          otherLamports: checked.otherLamports.toString(), vaultId: terms.vaultId, positionId: facts.openedPositionId ?? terms.positionId }), now]);
    if (obligation !== null) {
      await reserveLiquidity(ctx, client, { obligation, intent, requestReservationId: reservationId, attemptId, debitMint: WRAPPED_SOL_MINT, debitAtomic: debit,
        settlementAtomic: payment, now });
    }
    const updated = await bumpIntent(client, intent.intent_id, now, {
      state: "READY", selected_quote_id: quote.quote_id, customer_debit_mint: WRAPPED_SOL_MINT, customer_debit_atomic: debit.toString(), attempt_count: attemptNumber,
    });
    if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
    return { updated, attemptNumber };
  });

  const liabilities = lamportLiabilities({
    networkFeePayer: "CUSTOMER", signatureFeeLamports: quote.signature_fee_lamports as never, priorityFeeLamports: quote.priority_fee_lamports as never,
    rentNonRecoverableLamports: quote.rent_nonrecoverable_lamports as never, rentRecoverableLamports: quote.rent_recoverable_lamports as never,
  });
  const settlement = { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: payment.toString() as AtomicAmount };
  const fundingInput = { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: quote.debit_atomic as AtomicAmount };
  const feePayerView = { role: "CUSTOMER" as const, address: intent.payer_wallet as never };
  const currentHeight = await ctx.rpc.getBlockHeight("confirmed").catch(() => blockhash.lastValidBlockHeight - 150n);
  const remaining = blockhash.lastValidBlockHeight > currentHeight ? blockhash.lastValidBlockHeight - currentHeight : 0n;
  return {
    preparedTransactionId: attemptId as never, attemptNumber, intentId: intent.intent_id as never, intentVersion: updated.version, quoteId: quote.quote_id as never,
    cluster: intent.cluster as never, transaction: Buffer.from(built.unsignedWire).toString("base64"), messageSha256: built.messageSha256.toString("hex"),
    feePayer: feePayerView, signers: [{ address: intent.payer_wallet as never, role: "CUSTOMER", signedBy: "WALLET" }],
    validity: {
      recentBlockhash: blockhash.blockhash as never, lastValidBlockHeight: blockhash.lastValidBlockHeight.toString() as never,
      estimatedExpiresAt: new Date(now.getTime() + Number(remaining) * MS_PER_BLOCK_ESTIMATE).toISOString() as never,
      quoteExpiresAt: quote.expires_at.toISOString() as never, independentlyBroadcastable: true,
    },
    simulation: { unitsConsumed: snapshot.simulation.unitsConsumed, slot: snapshot.simulation.slot.toString() as never, signaturesVerified: false },
    terms: {
      route: "JUPITER_LEND_BORROW", fundingInput, settlement, conversion: null, borrow: terms, feePayer: feePayerView, lamportLiabilities: liabilities,
      fundingLamports: fundingInput.amountAtomic, customerLamportsRequired: quote.customer_lamports_required as never, paybloMaxFeeLamports: "0" as never,
      computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice.toString() as never,
    },
    review: {
      recipientWallet: intent.recipient_wallet as never, recipientTokenAccount: intent.recipient_token_account as never, settlement,
      customerDebit: { ...fundingInput, bound: "EXACT" }, feePayer: feePayerView,
      customerNetworkFeeLamports: (BigInt(quote.signature_fee_lamports) + BigInt(quote.priority_fee_lamports)).toString() as never,
      conversion: null, references: references as never,
      borrow: { maxDebtAtomic: terms.maxDebtAtomic, collateralAtomic: terms.collateralAtomic, liquidationSolUsdMicros: terms.liquidationSolUsdMicros, disclosure: LEND_DISCLOSURE },
    },
  };
}

/**
 * Verifies, records and broadcasts a signed borrow-to-spend transaction.
 *
 * Inputs:
 *   ctx, principal, intent, attempt, decoded, signedBytes - As for submitConversion.
 *
 * Returns:
 *   The submit response.
 *
 * Errors:
 *   V2Error SIGNER_MISMATCH, TRANSACTION_EXPIRED, PREPARED_TRANSACTION_SUPERSEDED, DUPLICATE_PAYMENT, SIMULATION_FAILED, REQUEST_*.
 */
export async function submitBorrow(
  ctx: V2Context, principal: SessionPrincipal, intent: IntentRow, attempt: AttemptRow, decoded: DecodedTransaction, signedBytes: Uint8Array,
  received: ClockReading | null = null,
): Promise<SubmitResponse> {
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const quote = (await ctx.pool.query<BorrowQuoteRow>(`SELECT * FROM v2_funding_quotes WHERE quote_id = $1`, [attempt.quote_id])).rows[0]!;
  const terms = quote.provider_response.terms;
  const facts = analyseLendMessage(decoded.messageBytes, attempt.lookup_tables as Record<string, string[]>, { ...accounts, vaultId: terms.vaultId });
  const customerSignature = decoded.signatures.get(intent.payer_wallet) ?? null;
  const otherSigned = [...decoded.signatures.entries()].some(([signer, value]) => signer !== intent.payer_wallet && value !== null);
  if (customerSignature === null || otherSigned || !(await verifyMessageSignature(intent.payer_wallet, customerSignature, decoded.messageBytes))) {
    throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or unexpected. Nothing was sent.");
  }
  if (attempt.signed_bytes !== null) return recordedResponse(ctx, intent.intent_id, attempt, intent.payer_wallet, customerSignature);
  if (attempt.state !== "PREPARED") {
    throw attempt.state === "ABANDONED"
      ? new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.")
      : new V2Error("DUPLICATE_PAYMENT", "This payment was already signed. Follow it instead of signing again.");
  }
  if ((await latestAttempt(ctx.pool, intent.intent_id))?.prepared_transaction_id !== attempt.prepared_transaction_id) {
    throw new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.");
  }
  if ((await ctx.rpc.getBlockHeight("confirmed")) > BigInt(attempt.last_valid_block_height)) {
    throw new V2Error("TRANSACTION_EXPIRED", "This payment expired before it was sent. Prepare it again.");
  }
  if (intent.payment_request_id !== null) {
    const request = (await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [intent.payment_request_id])).rows[0]!;
    await assertReservationHeld(ctx, request, intent.intent_id, null);
  }
  // D1: the identical message with the customer's (fee payer) signature withheld, so nothing executable leaves the
  // process before it is recorded. Infrastructure failures may fail over; an execution error refuses.
  const simulatedBytes = withFeePayerSignatureWithheld(decoded.transaction);
  const snapshot = await consistentSimulation(ctx, simulatedBytes, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, intent.recipient_token_account, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const checked = checkLendSimulation(snapshot, { accounts, recipientTokenAccount: intent.recipient_token_account, payment: BigInt(attempt.settlement_atomic),
    collateral: facts.newCollateral, wsolExists: !facts.createsWsolAccount, maxOtherLamports: otherLamportsBound(quote) });
  if (!checked.ok) {
    const current = (await ctx.pool.query<AttemptRow>(`SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1`, [attempt.prepared_transaction_id])).rows[0]!;
    if (current.signed_bytes !== null) return recordedResponse(ctx, intent.intent_id, current, intent.payer_wallet, customerSignature);
    throw new V2Error("SIMULATION_FAILED", "This payment would fail on Solana, so it was not sent.");
  }
  // Every required signature, verified locally against the exact prepared message.
  const verifiedSigners = await verifyAllSignatures(signedBytes, attempt.message_bytes);
  if (verifiedSigners === null) throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or unexpected. Nothing was sent.");
  const signature = transactionSignatureOf(signedBytes);
  const now = ctx.now();
  let alreadyRecorded: AttemptRow | null = null;
  let commitError: unknown = null;
  let updated: IntentRow | null = null;
  try {
    updated = await withTransaction(ctx.pool, async (client) => {
      if (intent.payment_request_id !== null) {
        const request = await lockRequest(client, intent.payment_request_id);
        await assertReservationHeld(ctx, request!, intent.intent_id, client);
      }
      const lockedIntent = await ownedIntent(client, principal, intent.intent_id, true);
      const lockedAttempt = await lockOne<AttemptRow>(client, `SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1 FOR UPDATE`, [attempt.prepared_transaction_id]);
      if (lockedAttempt !== null && lockedAttempt.signed_bytes !== null) {
        alreadyRecorded = lockedAttempt;
        return lockedIntent;
      }
      if (lockedAttempt === null || lockedAttempt.state !== "PREPARED") throw new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.");
      if (lockedIntent.state !== "READY") throw new V2Error("INVALID_STATE", "This payment can no longer be submitted.");
      await client.query(
        `UPDATE v2_transactions SET state = 'SIGNED', signature = $2, signed_bytes = $3, signed_at = $4, signed_simulation = $5, updated_at = $4 WHERE prepared_transaction_id = $1`,
        [attempt.prepared_transaction_id, signature, Buffer.from(signedBytes), now,
          JSON.stringify(preRecordProvenance({ feePayerRole: attempt.fee_payer_role, messageSha256: attempt.message_sha256, simulatedBytes,
            simulation: snapshot.simulation, accountsSlot: snapshot.simulation.slot, signers: verifiedSigners,
            extra: { otherLamports: checked.otherLamports.toString() } }))]);
      const bumped = await bumpIntent(client, intent.intent_id, now, { state: "PROCESSING" });
      if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
      return bumped;
    });
  } catch (error) {
    if (error instanceof V2Error) throw error;
    commitError = error;
  }
  if (alreadyRecorded !== null) return recordedResponse(ctx, intent.intent_id, alreadyRecorded, intent.payer_wallet, customerSignature);
  // Confirm the record; broadcast only the bytes read from it.
  const recorded = await confirmRecord(ctx, attempt.prepared_transaction_id, signedBytes, commitError);
  if (!recorded.ours) return recordedResponse(ctx, intent.intent_id, recorded.row, intent.payer_wallet, customerSignature);
  const version = updated?.version ?? (await ctx.pool.query<{ version: number }>(`SELECT version FROM v2_payment_intents WHERE intent_id = $1`, [intent.intent_id])).rows[0]!.version;
  // Same latency marks as a direct payment (docs/v2/PERFORMANCE.md): arrival, commit of the signed bytes, broadcast.
  const signedRecorded = readClocks(ctx);
  const state = await broadcastRecorded(ctx, attempt.prepared_transaction_id, new Uint8Array(recorded.row.signed_bytes!), { intentId: intent.intent_id, cluster: intent.cluster });
  const timing = { intentId: intent.intent_id, cluster: intent.cluster, attemptId: attempt.prepared_transaction_id };
  recordMarksLater(ctx.pool, [
    ...(received === null ? [] : [{ ...timing, stage: "SUBMIT_RECEIVED" as const, reading: received, quality: "OBSERVED" as const }]),
    { ...timing, stage: "SIGNED_RECORDED", reading: signedRecorded, quality: "OBSERVED" },
  ]);
  return { intentId: intent.intent_id as never, preparedTransactionId: attempt.prepared_transaction_id as never, signature: signature as never, state, intentVersion: version };
}
