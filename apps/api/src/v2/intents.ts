import { address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { PoolClient } from "pg";
import {
  type CreatePaymentIntent,
  type FundingPreferences,
  type ActivityItem,
  type ActivityPage,
  type IntentState,
  type IntentStatusEvent,
  type ListPaymentIntentsQuery,
  type PaymentIntentPage,
  type PaymentIntentView,
  type TransactionState,
  MAX_SLIPPAGE_BPS,
  INTENT_TTL_SECONDS,
  nextActionFor,
  parseSolanaPayUrl,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, appendStatusEvent, iso, lockOne, newId, randomReference, settlementAsset } from "./context.ts";
import { type RequestRow, merchantStatus } from "./requests.ts";
import { span } from "./trace.ts";
import { remittanceSenderOf } from "./remittances.ts";
import { payoutExecutionOf } from "./settlement/status.ts";

/** A payment intent row. */
export type IntentRow = {
  intent_id: string;
  cluster: string;
  payer_wallet: string;
  kind: "MERCHANT" | "P2P" | "REMITTANCE";
  recipient_source: "PAYMENT_REQUEST" | "SOLANA_PAY_URL" | "WALLET" | "CONTACT" | "FIAT_BENEFICIARY";
  recipient_wallet: string;
  recipient_token_account: string;
  recipient_display_name: string | null;
  payment_request_id: string | null;
  request_single_use: boolean;
  mint: string;
  decimals: number;
  amount_atomic: string;
  reference: string;
  external_references: string[];
  funding_preferences: FundingPreferences;
  state: IntentState;
  version: number;
  selected_quote_id: string | null;
  customer_debit_mint: string | null;
  customer_debit_atomic: string | null;
  failure_code: string | null;
  attempt_count: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
};

/** An attempt (v2_transactions) row, as far as views need it. */
export type AttemptRow = {
  prepared_transaction_id: string;
  intent_id: string;
  attempt_number: number;
  quote_id: string;
  reservation_id: string | null;
  payer_wallet: string;
  fee_payer: string;
  fee_payer_role: "PAYBLO" | "CUSTOMER";
  message_bytes: Buffer;
  message_sha256: Buffer;
  recent_blockhash: string;
  last_valid_block_height: string;
  compute_unit_limit: number;
  compute_unit_price_micro_lamports: string;
  debit_mint: string;
  debit_atomic: string;
  settlement_atomic: string;
  state: TransactionState;
  signature: string | null;
  signed_bytes: Buffer | null;
  /** Addresses of every lookup table the message uses, recorded at preparation (conversion attempts). */
  lookup_tables: Record<string, string[]> | unknown[];
  signed_at: Date | null;
  submit_attempts: number;
  landed_slot: string | null;
  confirmed_at: Date | null;
  finalized_at: Date | null;
  created_at: Date;
};

/**
 * Derives the associated token account of an owner for a mint.
 *
 * Inputs:
 *   owner - Wallet.
 *   mint - Mint.
 *
 * Returns:
 *   The associated token account address.
 *
 * Errors:
 *   Error - If an address is malformed.
 */
export async function associatedTokenAccount(owner: string, mint: string): Promise<string> {
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return String(ata);
}

/**
 * Creates a payment intent with an exact recipient, amount and reference.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   body - Parsed create body.
 *   idempotencyKey - Header value; stored on the intent.
 *
 * Returns:
 *   The intent view.
 *
 * Errors:
 *   V2Error - CLUSTER_MISMATCH, RECIPIENT_INVALID, SELF_PAYMENT, AMOUNT_NOT_ALLOWED,
 *   REQUEST_EXPIRED, REQUEST_CANCELLED, REQUEST_ALREADY_PAID, REQUEST_IN_PROGRESS,
 *   RECIPIENT_TOKEN_ACCOUNT_MISSING, UNSUPPORTED_PAYMENT_URL, FIAT_PAYOUT_DISABLED.
 */
export async function createIntent(ctx: V2Context, principal: SessionPrincipal, body: CreatePaymentIntent, idempotencyKey: string): Promise<PaymentIntentView> {
  if (body.cluster !== principal.cluster) throw new V2Error("CLUSTER_MISMATCH", "This payment is for another network than your session.");
  const asset = settlementAsset(body.cluster);
  const now = ctx.now();

  let recipientWallet: string;
  let request: RequestRow | null = null;
  let externalReferences: string[] = [];
  let displayName: string | null = null;
  let amount: string | null = body.recipientAmount?.kind === "TOKEN" ? body.recipientAmount.amountAtomic : null;

  const source = body.recipient;
  if (source.type === "PAYMENT_REQUEST" || source.type === "SOLANA_PAY_URL") {
    let reference: string | null = source.type === "PAYMENT_REQUEST" ? source.reference : null;
    if (source.type === "SOLANA_PAY_URL") {
      let parsed;
      try {
        parsed = parseSolanaPayUrl(source.url);
      } catch (error) {
        throw new V2Error("UNSUPPORTED_PAYMENT_URL", error instanceof Error ? error.message : "Unsupported payment link.");
      }
      if (parsed.cluster !== body.cluster) throw new V2Error("CLUSTER_MISMATCH", "This code is for another network.");
      const match = await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE reference = ANY($1) AND cluster = $2`,
        [parsed.references, body.cluster]);
      if (match.rows[0] !== undefined) {
        const found = match.rows[0];
        if (found.recipient_wallet !== parsed.recipient || (found.amount_atomic !== null && parsed.amountAtomic !== null && found.amount_atomic !== parsed.amountAtomic)) {
          throw new V2Error("UNSUPPORTED_PAYMENT_URL", "This code does not match the payment request it refers to.");
        }
        reference = found.reference;
      } else {
        recipientWallet = parsed.recipient;
        externalReferences = parsed.references;
        displayName = parsed.label;
        if (parsed.amountAtomic !== null) {
          if (amount !== null && amount !== parsed.amountAtomic) throw new V2Error("AMOUNT_NOT_ALLOWED", "The amount differs from the code.");
          amount = parsed.amountAtomic;
        }
      }
    }
    if (reference !== null) {
      const found = await ctx.pool.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE reference = $1 AND cluster = $2`, [reference, body.cluster]);
      request = found.rows[0] ?? null;
      if (request === null) throw new V2Error("RECIPIENT_INVALID", "This payment request does not exist on this network.");
      await assertRequestPayable(ctx, request);
      recipientWallet = request.recipient_wallet;
      externalReferences = [request.reference];
      displayName = request.label;
      if (request.amount_atomic !== null) {
        if (amount !== null && amount !== request.amount_atomic) throw new V2Error("AMOUNT_NOT_ALLOWED", "This request has a fixed amount.");
        amount = request.amount_atomic;
      }
    }
  } else if (source.type === "WALLET") {
    recipientWallet = source.walletAddress;
  } else if (source.type === "CONTACT") {
    const contact = await ctx.pool.query<{ wallet_address: string; display_name: string }>(
      `SELECT wallet_address, display_name FROM v2_contacts WHERE contact_id = $1 AND owner_wallet = $2 AND cluster = $3 AND deleted_at IS NULL`,
      [source.contactId, principal.walletAddress, principal.cluster]);
    if (contact.rows[0] === undefined) throw new V2Error("RECIPIENT_INVALID", "Contact not found.");
    recipientWallet = contact.rows[0].wallet_address;
    displayName = contact.rows[0].display_name;
  } else {
    throw new V2Error("FIAT_PAYOUT_DISABLED", "Bank payouts are not available.");
  }
  // A remittance request (021) is funded only by its sender, and only as a REMITTANCE intent; a REMITTANCE intent pays
  // nothing else (a direct bank beneficiary stays refused above).
  const remittanceSender = request === null ? null : await remittanceSenderOf(ctx.pool, request.request_id);
  if (remittanceSender !== null) {
    if (body.kind !== "REMITTANCE" || remittanceSender !== principal.walletAddress) {
      throw new V2Error("RECIPIENT_INVALID", "Only the sender can fund this remittance.");
    }
  } else if (body.kind === "REMITTANCE") {
    throw new V2Error("FIAT_PAYOUT_DISABLED", "Bank payouts are not available. Pay in USDC instead.");
  }
  recipientWallet = recipientWallet!;
  if (recipientWallet === principal.walletAddress) throw new V2Error("SELF_PAYMENT", "You cannot pay your own wallet.");
  if (amount === null) throw new V2Error("AMOUNT_NOT_ALLOWED", "Enter the amount to pay.");
  if (body.recipientAmount?.kind === "TOKEN" && body.recipientAmount.mint !== asset.mint) {
    throw new V2Error("UNSUPPORTED_ASSET", "Only USDC can be sent on this network.");
  }

  const recipientTokenAccount = await associatedTokenAccount(recipientWallet, asset.mint);
  const account = await ctx.rpc.getTokenAccount(recipientTokenAccount);
  if (!account.exists || account.mint !== asset.mint || account.owner !== recipientWallet) {
    throw new V2Error("RECIPIENT_TOKEN_ACCOUNT_MISSING", "This recipient cannot receive USDC yet.");
  }

  const preferences: FundingPreferences = body.fundingPreferences ?? {
    eligibleFundingMints: [], preferredFundingMint: null, allowConversion: false, maxSlippageBps: Math.min(50, MAX_SLIPPAGE_BPS),
  };
  const intentId = newId();
  const expiresAt = new Date(now.getTime() + INTENT_TTL_SECONDS * 1000);
  const inserted = await ctx.pool.query<IntentRow>(
    `INSERT INTO v2_payment_intents (
       intent_id, cluster, payer_wallet, kind, recipient_source, recipient_wallet, recipient_token_account, recipient_display_name,
       payment_request_id, request_single_use, mint, decimals, amount_atomic, reference, external_references, funding_preferences,
       state, idempotency_key, created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'CREATED', $17, $18, $18, $19)
     ON CONFLICT (payer_wallet, cluster, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      intentId, body.cluster, principal.walletAddress, body.kind, request === null ? (source.type === "PAYMENT_REQUEST" ? "PAYMENT_REQUEST" : source.type) : "PAYMENT_REQUEST",
      recipientWallet, recipientTokenAccount, displayName, request?.request_id ?? null, request?.usage === "SINGLE_USE", asset.mint, asset.decimals,
      amount, randomReference(), externalReferences, JSON.stringify(preferences), idempotencyKey, now, expiresAt,
    ],
  );
  const row = inserted.rows[0];
  if (row === undefined) {
    const existing = await ctx.pool.query<IntentRow>(`SELECT * FROM v2_payment_intents WHERE payer_wallet = $1 AND cluster = $2 AND idempotency_key = $3`,
      [principal.walletAddress, body.cluster, idempotencyKey]);
    return intentView(ctx, existing.rows[0]!);
  }
  await withTransaction(ctx.pool, (client) => appendStatusEvent(client, "intent", row.intent_id, 1, row.cluster as never,
    { intentId: row.intent_id, state: row.state, version: 1, nextAction: "GET_QUOTES", at: now.toISOString() }, now));
  return intentView(ctx, row);
}

/**
 * Refuses a request that cannot take a new payment.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - The request row.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2Error REQUEST_EXPIRED, REQUEST_CANCELLED, REQUEST_ALREADY_PAID or REQUEST_IN_PROGRESS.
 */
export async function assertRequestPayable(ctx: V2Context, request: RequestRow, client?: PoolClient, intentId?: string): Promise<void> {
  return span("check.requestPayable", () => assertRequestPayableUntimed(ctx, request, client, intentId));
}

/** assertRequestPayable without its trace span. */
async function assertRequestPayableUntimed(ctx: V2Context, request: RequestRow, client?: PoolClient, intentId?: string): Promise<void> {
  if (request.state === "CANCELLED") throw new V2Error("REQUEST_CANCELLED", "The merchant cancelled this request.");
  const db = client ?? await ctx.pool.connect();
  try {
    const status = await merchantStatus(db, request, payoutExecutionOf(ctx));
    const details = { kind: "REQUEST_STATUS" as const, reference: request.reference as never, state: request.state, payment: status.payment, statusVersion: Number(request.status_version) };
    if (request.state === "PAID") throw new V2Error("REQUEST_ALREADY_PAID", "This request is already paid.", details);
    if (request.usage === "SINGLE_USE") {
      const holder = await db.query<{ intent_id: string; state: string }>(
        `SELECT intent_id, state FROM v2_request_reservations WHERE request_id = $1 AND state IN ('ACTIVE', 'SETTLED')`, [request.request_id]);
      const held = holder.rows[0];
      if (held !== undefined && held.state === "SETTLED") throw new V2Error("REQUEST_ALREADY_PAID", "This request is already paid.", details);
      if (held !== undefined && held.intent_id !== intentId) {
        throw new V2Error("REQUEST_IN_PROGRESS", "Someone is already paying this request.", details);
      }
      if (held === undefined && (status.payment === "VERIFICATION_PENDING" || status.payment === "AMOUNT_MISMATCH")) {
        // A transfer outside the checkout is waiting for the merchant's review: never collect again meanwhile.
        throw new V2Error("REQUEST_IN_PROGRESS", "The merchant is checking a payment for this request. Ask them before paying.", details);
      }
    }
    if (request.state === "EXPIRED" || (request.expires_at !== null && request.expires_at.getTime() <= ctx.now().getTime())) {
      throw new V2Error("REQUEST_EXPIRED", "This payment request has expired.");
    }
  } finally {
    if (client === undefined) (db as PoolClient).release();
  }
}

/**
 * Loads an intent owned by the caller.
 *
 * Inputs:
 *   db - Database client.
 *   principal - Caller.
 *   intentId - Intent id.
 *   lock - Take the row lock.
 *
 * Returns:
 *   The row.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown or not the caller's.
 */
export async function ownedIntent(db: PoolClient | V2Context["pool"], principal: SessionPrincipal, intentId: string, lock = false): Promise<IntentRow> {
  const result = await db.query<IntentRow>(
    `SELECT * FROM v2_payment_intents WHERE intent_id = $1 AND payer_wallet = $2 AND cluster = $3${lock ? " FOR UPDATE" : ""}`,
    [intentId, principal.walletAddress, principal.cluster]);
  const row = result.rows[0];
  if (row === undefined) throw new V2Error("NOT_FOUND", "Payment not found.");
  return row;
}

/**
 * Records a change to an intent: increments its version and publishes the event.
 *
 * Inputs:
 *   client - Transaction client holding the intent lock.
 *   intentId - Intent id.
 *   now - Time.
 *   changes - Column updates.
 *   eventDetail - Optional non-sensitive facts added to the published status event (for example the structured reason
 *     and endpoint attribution of a move to REQUIRES_REVIEW). Never addresses, signatures, amounts or keys.
 *
 * Returns:
 *   The updated row.
 *
 * Errors: DatabaseError from pg.
 */
export async function bumpIntent(
  client: PoolClient,
  intentId: string,
  now: Date,
  changes: Partial<Pick<IntentRow, "state" | "selected_quote_id" | "customer_debit_mint" | "customer_debit_atomic" | "failure_code" | "attempt_count">>,
  eventDetail: Record<string, unknown> | null = null,
): Promise<IntentRow> {
  const sets: string[] = ["version = version + 1", "updated_at = GREATEST($2, updated_at)"];
  const params: unknown[] = [intentId, now];
  for (const [column, value] of Object.entries(changes)) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  return span("publish.intentStatus", async () => {
    const result = await client.query<IntentRow>(`UPDATE v2_payment_intents SET ${sets.join(", ")} WHERE intent_id = $1 RETURNING *`, params);
    const row = result.rows[0]!;
    await appendStatusEvent(client, "intent", intentId, row.version, row.cluster as never,
      { intentId, state: row.state, version: row.version, at: now.toISOString(), ...(eventDetail ?? {}) }, now);
    return row;
  });
}

/**
 * Latest attempt of an intent.
 *
 * Inputs:
 *   db - Database client or pool.
 *   intentId - Intent id.
 *
 * Returns:
 *   The attempt row, or null.
 *
 * Errors: DatabaseError from pg.
 */
export async function latestAttempt(db: PoolClient | V2Context["pool"], intentId: string, lock = false): Promise<AttemptRow | null> {
  const result = await db.query<AttemptRow>(
    `SELECT * FROM v2_transactions WHERE intent_id = $1 ORDER BY attempt_number DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [intentId]);
  return result.rows[0] ?? null;
}

/**
 * Builds the intent view from stored records and the chain's block height.
 *
 * Inputs:
 *   ctx - Service context.
 *   row - Intent row.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   RpcUnavailableError - Only when the next action depends on the block height and RPC fails.
 */
export async function intentView(ctx: V2Context, row: IntentRow): Promise<PaymentIntentView> {
  const attempt = await latestAttempt(ctx.pool, row.intent_id);
  const asset = settlementAsset(row.cluster as never);
  const receipt = await ctx.pool.query<{ receipt_id: string; customer_debit_atomic: string }>(
    `SELECT receipt_id, customer_debit_atomic FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE'`, [row.intent_id]);
  const request = row.payment_request_id === null ? null : (await ctx.pool.query<RequestRow>(
    `SELECT * FROM v2_payment_requests WHERE request_id = $1`, [row.payment_request_id])).rows[0] ?? null;
  let blockHeightExpired = false;
  if (row.state === "READY" && attempt !== null && attempt.state === "PREPARED") {
    blockHeightExpired = (await ctx.rpc.getBlockHeight("confirmed")) > BigInt(attempt.last_valid_block_height);
  }
  const activeReceipt = receipt.rows[0] ?? null;
  const confirmedAt = attempt?.confirmed_at ?? null;
  return {
    intentId: row.intent_id as never,
    cluster: row.cluster as never,
    kind: row.kind,
    state: row.state,
    version: row.version,
    nextAction: nextActionFor(row.state, attempt === null ? null : { state: attempt.state, feePayerRole: attempt.fee_payer_role, blockHeightExpired }),
    recipient: {
      walletAddress: row.recipient_wallet as never,
      tokenAccount: row.recipient_token_account as never,
      displayName: row.recipient_display_name,
      source: row.recipient_source,
    },
    paymentRequest: request === null ? null : {
      requestId: request.request_id as never, reference: request.reference as never, purpose: request.purpose, usage: request.usage,
    },
    settlement: { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: row.amount_atomic as never },
    reference: row.reference as never,
    externalReferences: row.external_references as never,
    fundingPreferences: row.funding_preferences,
    selectedQuoteId: row.selected_quote_id as never,
    customerDebit: row.customer_debit_atomic === null ? null : {
      mint: row.customer_debit_mint as never, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: row.customer_debit_atomic as never,
      bound: "EXACT", actualAmountAtomic: (activeReceipt?.customer_debit_atomic ?? null) as never,
    },
    feePayer: attempt === null ? null : { role: attempt.fee_payer_role, address: attempt.fee_payer as never },
    currentAttempt: attempt === null ? null : {
      attemptId: attempt.prepared_transaction_id as never,
      attemptNumber: attempt.attempt_number,
      state: attempt.state,
      feePayerRole: attempt.fee_payer_role,
      independentlyBroadcastable: attempt.fee_payer_role === "CUSTOMER",
      signature: attempt.signature as never,
      lastValidBlockHeight: attempt.last_valid_block_height as never,
      preparedAt: attempt.created_at.toISOString() as never,
      signedAt: iso(attempt.signed_at) as never,
    },
    confirmation: {
      level: row.state === "FINALIZED" ? "FINALIZED" : row.state === "CONFIRMED" ? "CONFIRMED" : "NONE",
      confirmedAt: (row.state === "CONFIRMED" || row.state === "FINALIZED" ? iso(confirmedAt) : null) as never,
      finalizedAt: (row.state === "FINALIZED" ? iso(attempt?.finalized_at ?? null) : null) as never,
    },
    complete: row.state === "FINALIZED",
    receiptId: (row.state === "CONFIRMED" || row.state === "FINALIZED" ? activeReceipt?.receipt_id ?? null : null) as never,
    payout: null,
    failure: row.failure_code === null ? null : { code: row.failure_code, message: failureMessage(row.failure_code) },
    createdAt: row.created_at.toISOString() as never,
    updatedAt: row.updated_at.toISOString() as never,
    expiresAt: row.expires_at.toISOString() as never,
  };
}

/**
 * User-safe text for a stored failure code.
 *
 * Inputs:
 *   code - Failure code.
 *
 * Returns:
 *   Message.
 *
 * Errors: None.
 */
function failureMessage(code: string): string {
  return code === "TRANSACTION_FAILED_ON_CHAIN"
    ? "The payment failed on Solana. No tokens were moved."
    : "The payment did not complete.";
}

/**
 * Reads an intent for its payer.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intentId - Intent id.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2Error NOT_FOUND.
 */
export async function readIntent(ctx: V2Context, principal: SessionPrincipal, intentId: string): Promise<PaymentIntentView> {
  return intentView(ctx, await ownedIntent(ctx.pool, principal, intentId));
}

/** Formats 32 hex digits as a UUID. */
function uuidOfHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The signed-in payer's intents on the session cluster, newest first (M6.4): the authoritative activity a second
 * device recovers from. Each item is the view GET /v2/payment-intents/:id returns. Cursor-paginated on (created_at,
 * intent_id); the cursor is the opaque form of the last item's id, resolved inside the payer's own scope.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer (owner scope).
 *   query - Kind and state filters, cursor and limit.
 *
 * Returns:
 *   One page and the next cursor (null at the end).
 *
 * Errors:
 *   V2Error VALIDATION_FAILED (cursor); RpcUnavailableError only when a READY intent's next action needs the block height.
 */
export async function listIntents(ctx: V2Context, principal: SessionPrincipal, query: ListPaymentIntentsQuery): Promise<PaymentIntentPage> {
  const params: unknown[] = [principal.walletAddress, principal.cluster, query.limit + 1];
  let filter = "";
  if (query.kind !== null) {
    params.push(query.kind);
    filter += ` AND i.kind = $${params.length}`;
  }
  if (query.state !== null) {
    params.push(query.state);
    filter += ` AND i.state = $${params.length}`;
  }
  if (query.cursor !== null) {
    const hex = Buffer.from(query.cursor, "base64url").toString("hex");
    if (!/^[0-9a-f]{32}$/u.test(hex)) throw new V2Error("VALIDATION_FAILED", "The cursor is not valid.", null, "cursor");
    params.push(uuidOfHex(hex));
    filter += ` AND (i.created_at, i.intent_id) < (SELECT p.created_at, p.intent_id FROM v2_payment_intents p
                    WHERE p.intent_id = $${params.length} AND p.payer_wallet = $1 AND p.cluster = $2)`;
  }
  const rows = (await ctx.pool.query<IntentRow>(
    `SELECT i.* FROM v2_payment_intents i WHERE i.payer_wallet = $1 AND i.cluster = $2${filter}
      ORDER BY i.created_at DESC, i.intent_id DESC LIMIT $3`, params)).rows;
  const page = rows.slice(0, query.limit);
  const items: PaymentIntentView[] = [];
  for (const row of page) items.push(await intentView(ctx, row));
  const last = page.at(-1);
  const nextCursor = rows.length > query.limit && last !== undefined ? Buffer.from(last.intent_id.split("-").join(""), "hex").toString("base64url") : null;
  return { items, nextCursor };
}

/**
 * The payer's intent's committed status history, oldest first: every version exactly as published to long-polls.
 * Payloads carry states, versions, times and review reasons with endpoint labels; never addresses, amounts or keys.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer (owner scope).
 *   intentId - Intent.
 *
 * Returns:
 *   Up to 100 events.
 *
 * Errors:
 *   V2Error NOT_FOUND - Unknown, or another payer's.
 */
export async function intentHistory(ctx: V2Context, principal: SessionPrincipal, intentId: string): Promise<{ intentId: string; events: IntentStatusEvent[] }> {
  await ownedIntent(ctx.pool, principal, intentId);
  const rows = (await ctx.pool.query<{ version: string; created_at: Date; payload: Record<string, unknown> }>(
    `SELECT version, created_at, payload FROM v2_status_events WHERE stream = 'intent' AND subject_id = $1 ORDER BY version LIMIT 100`, [intentId])).rows;
  return {
    intentId,
    events: rows.map((r) => ({ version: Number(r.version), at: r.created_at.toISOString(), state: r.payload["state"] as IntentState, status: r.payload })),
  };
}

/**
 * GET /v2/activity as documented in docs/v2/API.md (M6.4): the session wallet's payments with a signed transaction,
 * newest first. SENT: intents it paid (pending ones included). RECEIVED: payments by another wallet into its own payment
 * requests, or sent directly to it (a wallet or contact transfer, with no payment request; FE-M6.4). Amounts, states, signatures and receipts come from stored records only; the cursor is the opaque
 * form of the last item's intent id, resolved inside this wallet's scope.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Session wallet.
 *   query - Direction (null for both), cursor and limit (1..50).
 *
 * Returns:
 *   One page and the next cursor (null at the end).
 *
 * Errors:
 *   V2Error VALIDATION_FAILED (cursor).
 */
export async function listActivity(
  ctx: V2Context, principal: SessionPrincipal, query: { direction: "SENT" | "RECEIVED" | null; cursor: string | null; limit: number },
): Promise<ActivityPage> {
  const params: unknown[] = [principal.walletAddress, principal.cluster, query.limit + 1];
  let cursorFilter = "";
  if (query.cursor !== null) {
    const hex = Buffer.from(query.cursor, "base64url").toString("hex");
    if (!/^[0-9a-f]{32}$/u.test(hex)) throw new V2Error("VALIDATION_FAILED", "The cursor is not valid.", null, "cursor");
    params.push(uuidOfHex(hex));
    cursorFilter = ` AND (a.created_at, a.intent_id) < (SELECT p.created_at, p.intent_id FROM v2_payment_intents p
                     WHERE p.intent_id = $${params.length} AND p.cluster = $2
                       AND (p.payer_wallet = $1 OR (p.payment_request_id IS NULL AND p.recipient_wallet = $1)
                         OR EXISTS (SELECT 1 FROM v2_payment_requests q WHERE q.request_id = p.payment_request_id AND q.recipient_wallet = $1)))`;
  }
  const sent = query.direction !== "RECEIVED";
  const received = query.direction !== "SENT";
  const rows = (await ctx.pool.query<IntentRow & { direction: "SENT" | "RECEIVED"; signature: string; receipt_id: string | null; signed_at: Date | null }>(
    `WITH a AS (
       SELECT i.*, 'SENT'::text AS direction FROM v2_payment_intents i WHERE ${sent ? "TRUE" : "FALSE"} AND i.payer_wallet = $1 AND i.cluster = $2
       UNION ALL
       SELECT i.*, 'RECEIVED'::text FROM v2_payment_intents i JOIN v2_payment_requests r ON r.request_id = i.payment_request_id
        WHERE ${received ? "TRUE" : "FALSE"} AND r.recipient_wallet = $1 AND i.cluster = $2 AND i.payer_wallet <> $1
       UNION ALL
       SELECT i.*, 'RECEIVED'::text FROM v2_payment_intents i
        WHERE ${received ? "TRUE" : "FALSE"} AND i.payment_request_id IS NULL AND i.recipient_wallet = $1 AND i.cluster = $2
          AND i.payer_wallet <> $1)
     SELECT a.*, t.signature, t.signed_at,
            (SELECT rc.receipt_id FROM v2_receipts rc WHERE rc.intent_id = a.intent_id AND rc.status = 'ACTIVE'
              ORDER BY (rc.commitment = 'finalized') DESC LIMIT 1) AS receipt_id
       FROM a JOIN LATERAL (SELECT signature, signed_at FROM v2_transactions WHERE intent_id = a.intent_id AND signature IS NOT NULL
                             ORDER BY attempt_number DESC LIMIT 1) t ON true
      WHERE TRUE${cursorFilter}
      ORDER BY a.created_at DESC, a.intent_id DESC LIMIT $3`, params)).rows;
  const page = rows.slice(0, query.limit);
  const items: ActivityItem[] = page.map((row) => ({
    intentId: row.intent_id as never, kind: row.kind, direction: row.direction,
    counterparty: row.direction === "SENT"
      ? { walletAddress: row.recipient_wallet as never, displayName: row.recipient_display_name ?? null }
      : { walletAddress: row.payer_wallet as never, displayName: null },
    amount: { mint: row.mint as never, symbol: settlementAsset(row.cluster as never).symbol, decimals: row.decimals, amountAtomic: String(row.amount_atomic) as never },
    state: row.state as IntentState, signature: row.signature as never, receiptId: (row.receipt_id ?? null) as never,
    occurredAt: (row.signed_at ?? row.created_at).toISOString() as never,
  }));
  const last = page.at(-1);
  return { items, nextCursor: rows.length > query.limit && last !== undefined ? Buffer.from(last.intent_id.split("-").join(""), "hex").toString("base64url") : null };
}

export { lockOne };
