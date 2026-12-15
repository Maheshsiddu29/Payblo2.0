import {
  type AtomicAmount,
  type PreparedTransactionView,
  type SubmitResponse,
  WRAPPED_SOL_MINT,
  insufficientFundsDetails,
  lamportLiabilities,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, lockOne, newId, settlementAsset } from "./context.ts";
import {
  type JupiterBuild,
  checkConversionSimulation,
  composeConversion,
  conversionAccounts,
} from "./conversion.ts";
import { type AttemptRow, type IntentRow, assertRequestPayable, bumpIntent, latestAttempt, ownedIntent } from "./intents.ts";
import { assertPreparable, assertReservationHeld, broadcastRecorded, confirmRecord, liveAttemptError, preRecordProvenance, recordedResponse, reserveRequest } from "./payments.ts";
import { type ClockReading, readClocks, recordMarksLater } from "./timings.ts";
import { type RequestRow, bumpRequest, lockRequest } from "./requests.ts";
import { reserveLiquidity } from "./settlement/liquidity.ts";
import type { ObligationRow } from "./settlement/status.ts";
import { consistentSimulation } from "./snapshot.ts";
import { TOKEN_ACCOUNT_RENT_LAMPORTS, analyseConversionMessage } from "./solana/conversion-tx.ts";
import { type DecodedTransaction, transactionSignatureOf, verifyAllSignatures, verifyMessageSignature, withFeePayerSignatureWithheld } from "./solana/payment-tx.ts";
import { attemptCanStillLand } from "@payblo/shared/v2";

/**
 * Preparation and submission of an atomic SOL-to-USDC payment. The customer
 * pays every fee and any rent and is the only signer; Payblo's fee payer never
 * appears. The settlement transfer is exactly the intent's amount to its
 * recipient token account, so direct USDC and USD bank obligations are served
 * the same way.
 */

type ConversionQuoteRow = {
  quote_id: string;
  debit_atomic: string;
  settlement_atomic: string;
  swap_minimum_output_atomic: string;
  swap_expected_output_atomic: string;
  slippage_bps: number;
  compute_unit_limit: number;
  compute_unit_price_micro_lamports: string;
  signature_fee_lamports: string;
  priority_fee_lamports: string;
  rent_nonrecoverable_lamports: string;
  rent_recoverable_lamports: string;
  customer_lamports_required: string;
  expires_at: Date;
  provider_response: { build: JupiterBuild; wsolExists: boolean; usdcAccountExists: boolean };
};

const MS_PER_BLOCK_ESTIMATE = 400;

/**
 * Prepares the exact conversion transaction for a quote.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intent - Owned intent (state checked by the caller).
 *   quote - The available conversion quote.
 *   obligation - The invoice's USD bank obligation, or null.
 *   now - Time.
 *
 * Returns:
 *   The prepared transaction view.
 *
 * Errors:
 *   V2Error QUOTE_UNAVAILABLE (conversion disabled or the wallet changed since quoting), INSUFFICIENT_FUNDS,
 *   RECIPIENT_TOKEN_ACCOUNT_MISSING, SIMULATION_FAILED, OUTCOME_PENDING, DUPLICATE_PAYMENT, REQUEST_*, SETTLEMENT_*.
 */
export async function prepareConversion(
  ctx: V2Context, principal: SessionPrincipal, intent: IntentRow, quote: ConversionQuoteRow, obligation: ObligationRow | null, now: Date,
): Promise<PreparedTransactionView> {
  if (ctx.conversion?.enabled !== true) throw new V2Error("QUOTE_UNAVAILABLE", "SOL funding is not enabled.");
  const asset = settlementAsset(intent.cluster as never);
  const payment = BigInt(intent.amount_atomic);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const { build, wsolExists, usdcAccountExists } = quote.provider_response;
  const [wsol, usdc, recipient, lamports, blockhash] = await Promise.all([
    ctx.rpc.getTokenAccount(accounts.wsolAccount), ctx.rpc.getTokenAccount(accounts.customerUsdcAccount),
    ctx.rpc.getTokenAccount(intent.recipient_token_account), ctx.rpc.getLamports(intent.payer_wallet), ctx.rpc.getLatestBlockhash(),
  ]);
  if (wsol.exists !== wsolExists || usdc.exists !== usdcAccountExists) {
    throw new V2Error("QUOTE_UNAVAILABLE", "Your wallet's accounts changed since this quote. Get a new quote.");
  }
  if (!recipient.exists || recipient.owner !== intent.recipient_wallet || recipient.mint !== asset.mint) {
    throw new V2Error("RECIPIENT_TOKEN_ACCOUNT_MISSING", "This recipient cannot receive USDC yet.");
  }
  const required = BigInt(quote.customer_lamports_required);
  const shortfall = insufficientFundsDetails(lamports.slot.toString() as AtomicAmount, [{ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9,
    requiredAtomic: required.toString() as never, availableAtomic: lamports.lamports.toString() as never }]);
  if (shortfall !== null) throw new V2Error("INSUFFICIENT_FUNDS", "Your SOL balance is below what this payment needs.", shortfall);
  const references = [intent.reference, ...intent.external_references];
  const cuLimit = quote.compute_unit_limit;
  const cuPrice = BigInt(quote.compute_unit_price_micro_lamports);
  const composed = composeConversion(build, {
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, references, wsolExists,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice,
  });
  if (composed.facts.swap.inAmount !== BigInt(quote.debit_atomic) || composed.facts.swap.minimumOutput !== BigInt(quote.swap_minimum_output_atomic)) {
    throw new V2Error("QUOTE_UNAVAILABLE", "The conversion terms changed. Get a new quote.");
  }
  const snapshot = await consistentSimulation(ctx, composed.built.unsignedWire, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, intent.recipient_token_account, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const feeBound = BigInt(quote.signature_fee_lamports) + BigInt(quote.priority_fee_lamports);
  const checked = checkConversionSimulation(snapshot, {
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, minimumOutput: composed.facts.swap.minimumOutput,
    inAmount: composed.facts.swap.inAmount, maxFeeLamports: feeBound, maxRentLamports: BigInt(quote.rent_nonrecoverable_lamports), wsolExists,
  });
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
    await client.query(
      `INSERT INTO v2_transactions (
         prepared_transaction_id, intent_id, attempt_number, quote_id, cluster, reservation_id, payer_wallet, fee_payer, fee_payer_role,
         message_bytes, message_sha256, recent_blockhash, last_valid_block_height, compute_unit_limit, compute_unit_price_micro_lamports,
         lookup_tables, debit_mint, debit_atomic, settlement_atomic, simulation, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'CUSTOMER', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'PREPARED', $19, $19)`,
      [attemptId, intent.intent_id, attemptNumber, quote.quote_id, intent.cluster, reservationId, intent.payer_wallet,
        composed.built.messageBytes, composed.built.messageSha256, blockhash.blockhash, blockhash.lastValidBlockHeight.toString(), cuLimit, cuPrice.toString(),
        JSON.stringify(composed.lookupTables), WRAPPED_SOL_MINT, composed.facts.swap.inAmount.toString(), payment.toString(),
        JSON.stringify({ unitsConsumed: checked.unitsConsumed, slot: snapshot.simulation.slot.toString(), signaturesVerified: false,
          swapOutput: checked.swapOutput.toString(), surplus: checked.surplus.toString(), lamportDelta: checked.lamportDelta.toString() }), now]);
    if (obligation !== null) {
      await reserveLiquidity(ctx, client, { obligation, intent, requestReservationId: reservationId, attemptId, debitMint: WRAPPED_SOL_MINT,
        debitAtomic: composed.facts.swap.inAmount, settlementAtomic: payment, now });
    }
    const updated = await bumpIntent(client, intent.intent_id, now, {
      state: "READY", selected_quote_id: quote.quote_id, customer_debit_mint: WRAPPED_SOL_MINT,
      customer_debit_atomic: composed.facts.swap.inAmount.toString(), attempt_count: attemptNumber,
    });
    if (intent.payment_request_id !== null) await bumpRequest(client, intent.payment_request_id, now);
    return { updated, attemptNumber };
  });

  const liabilities = lamportLiabilities({
    networkFeePayer: "CUSTOMER", signatureFeeLamports: quote.signature_fee_lamports as never, priorityFeeLamports: quote.priority_fee_lamports as never,
    rentNonRecoverableLamports: quote.rent_nonrecoverable_lamports as never, rentRecoverableLamports: quote.rent_recoverable_lamports as never,
  });
  const settlement = { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: payment.toString() as AtomicAmount };
  const fundingInput = { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: composed.facts.swap.inAmount.toString() as AtomicAmount };
  const minimum = composed.facts.swap.minimumOutput;
  const expected = BigInt(quote.swap_expected_output_atomic);
  const feePayerView = { role: "CUSTOMER" as const, address: intent.payer_wallet as never };
  const currentHeight = await ctx.rpc.getBlockHeight("confirmed").catch(() => blockhash.lastValidBlockHeight - 150n);
  const remaining = blockhash.lastValidBlockHeight > currentHeight ? blockhash.lastValidBlockHeight - currentHeight : 0n;
  return {
    preparedTransactionId: attemptId as never, attemptNumber, intentId: intent.intent_id as never, intentVersion: updated.version,
    quoteId: quote.quote_id as never, cluster: intent.cluster as never,
    transaction: Buffer.from(composed.built.unsignedWire).toString("base64"), messageSha256: composed.built.messageSha256.toString("hex"),
    feePayer: feePayerView,
    signers: [{ address: intent.payer_wallet as never, role: "CUSTOMER", signedBy: "WALLET" }],
    validity: {
      recentBlockhash: blockhash.blockhash as never, lastValidBlockHeight: blockhash.lastValidBlockHeight.toString() as never,
      estimatedExpiresAt: new Date(now.getTime() + Number(remaining) * MS_PER_BLOCK_ESTIMATE).toISOString() as never,
      quoteExpiresAt: quote.expires_at.toISOString() as never, independentlyBroadcastable: true,
    },
    simulation: { unitsConsumed: checked.unitsConsumed, slot: snapshot.simulation.slot.toString() as never, signaturesVerified: false },
    terms: {
      route: "JUPITER_V2_EXACT_IN", fundingInput, settlement,
      conversion: {
        expectedOutputAtomic: expected.toString() as never, minimumOutputAtomic: minimum.toString() as never,
        expectedSurplusAtomic: (expected - payment).toString() as never, minimumSurplusAtomic: (minimum - payment).toString() as never,
        surplusRecipient: "CUSTOMER", slippageBps: composed.facts.swap.slippageBps,
      },
      feePayer: feePayerView, lamportLiabilities: liabilities, fundingLamports: fundingInput.amountAtomic,
      customerLamportsRequired: quote.customer_lamports_required as never, paybloMaxFeeLamports: "0" as never,
      computeUnitLimit: cuLimit, computeUnitPriceMicroLamports: cuPrice.toString() as never,
    },
    review: {
      recipientWallet: intent.recipient_wallet as never, recipientTokenAccount: intent.recipient_token_account as never, settlement,
      customerDebit: { ...fundingInput, bound: "EXACT" }, feePayer: feePayerView,
      customerNetworkFeeLamports: (BigInt(quote.signature_fee_lamports) + BigInt(quote.priority_fee_lamports)).toString() as never,
      conversion: { expectedSurplusAtomic: (expected - payment).toString() as never, minimumSurplusAtomic: (minimum - payment).toString() as never, surplusRecipient: "CUSTOMER" },
      references: references as never,
    },
  };
}

/**
 * Verifies, records and broadcasts a signed conversion. Nothing is co-signed:
 * the customer's signature alone makes it valid.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intent - Owned intent.
 *   attempt - The prepared attempt (message already matched byte for byte by the caller).
 *   decoded - Decoded signed transaction.
 *   signedBytes - Wire bytes from the wallet.
 *
 * Returns:
 *   The submit response.
 *
 * Errors:
 *   V2Error SIGNER_MISMATCH, TRANSACTION_EXPIRED, PREPARED_TRANSACTION_SUPERSEDED, DUPLICATE_PAYMENT, SIMULATION_FAILED, REQUEST_*.
 */
export async function submitConversion(
  ctx: V2Context, principal: SessionPrincipal, intent: IntentRow, attempt: AttemptRow, decoded: DecodedTransaction, signedBytes: Uint8Array,
  received: ClockReading | null = null,
): Promise<SubmitResponse> {
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const facts = analyseConversionMessage(decoded.messageBytes, attempt.lookup_tables as Record<string, string[]>, accounts);
  const customerSignature = decoded.signatures.get(intent.payer_wallet) ?? null;
  const otherSigned = [...decoded.signatures.entries()].some(([signer, value]) => signer !== intent.payer_wallet && value !== null);
  if (customerSignature === null || otherSigned || facts.signers.length !== 1 ||
      !(await verifyMessageSignature(intent.payer_wallet, customerSignature, decoded.messageBytes))) {
    throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or unexpected. Nothing was sent.");
  }
  if (attempt.signed_bytes !== null) return recordedResponse(ctx, intent.intent_id, attempt, intent.payer_wallet, customerSignature);
  if (attempt.state !== "PREPARED") {
    throw attempt.state === "ABANDONED"
      ? new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.")
      : new V2Error("DUPLICATE_PAYMENT", "This payment was already signed. Follow it instead of signing again.");
  }
  const latest = await latestAttempt(ctx.pool, intent.intent_id);
  if (latest?.prepared_transaction_id !== attempt.prepared_transaction_id) {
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
  const checked = checkConversionSimulation(snapshot, {
    accounts, recipientTokenAccount: intent.recipient_token_account, payment: BigInt(attempt.settlement_atomic), minimumOutput: facts.swap.minimumOutput,
    inAmount: facts.swap.inAmount, maxFeeLamports: 5_000n + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n,
    maxRentLamports: facts.createsUsdcAccount ? TOKEN_ACCOUNT_RENT_LAMPORTS : 0n, wsolExists: !facts.createsWsolAccount,
  });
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
      if (lockedAttempt === null || lockedAttempt.state !== "PREPARED") {
        throw new V2Error("PREPARED_TRANSACTION_SUPERSEDED", "This prepared payment was replaced. Nothing was sent.");
      }
      if (lockedIntent.state !== "READY") throw new V2Error("INVALID_STATE", "This payment can no longer be submitted.");
      await client.query(
        `UPDATE v2_transactions SET state = 'SIGNED', signature = $2, signed_bytes = $3, signed_at = $4, signed_simulation = $5, updated_at = $4
          WHERE prepared_transaction_id = $1`,
        [attempt.prepared_transaction_id, signature, Buffer.from(signedBytes), now,
          JSON.stringify(preRecordProvenance({ feePayerRole: attempt.fee_payer_role, messageSha256: attempt.message_sha256, simulatedBytes,
            simulation: { ...snapshot.simulation, unitsConsumed: checked.unitsConsumed }, accountsSlot: snapshot.simulation.slot, signers: verifiedSigners,
            extra: { swapOutput: checked.swapOutput.toString(), surplus: checked.surplus.toString() } }))]);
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
