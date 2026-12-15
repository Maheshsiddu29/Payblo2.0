import type { PoolClient } from "pg";
import { NOMINAL_USD_CONVENTION, NOMINAL_USD_CONVENTION_VERSION, type PublicSettlementSummary } from "@payblo/shared/v2";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, iso, newId, settlementAsset } from "./context.ts";
import { RECIPIENT_CHECK_MAX_AGE_MS, reconcileRecipient } from "./beneficiary-registration.ts";
import { type IdempotencyBinding, NO_BINDING } from "./idempotency.ts";
import { remittanceUnavailableReason } from "./remittance-recipients.ts";
import { associatedTokenAccount } from "./intents.ts";
import { type RemittanceQuote, type RemittanceState, quoteRemittance, remittanceStateOf } from "./remittance.ts";
import { type RequestRow, insertPaymentRequest, liveCodeOf } from "./requests.ts";
import { advisoryCapacityCheck, ensurePool } from "./settlement/liquidity.ts";
import { canonicalDigest } from "./settlement/rapyd-usd.ts";
import { INR_PAYOUT_METHOD, INR_QUOTE_KIND, inrExecutable } from "./settlement/inr.ts";
import { type RefundRow, type RefundView, refundView } from "./settlement/refunds.ts";
import { type ObligationRow, payoutExecutionOf, settlementFacts, summaryOf } from "./settlement/status.ts";

/**
 * Remittance to a saved, sender-owned recipient over the ONE existing settlement path (M6.1-B, migration 021).
 *
 * quote (bound to one owned, verified recipient; expiring; single use)
 *   → remittance = a REMITTANCE payment request into the collection wallet + its obligation, whose immutable terms
 *     freeze the recipient's provider beneficiary
 *   → the sender alone pays it through the existing intent / quote / prepare / D1 submit
 *   → the existing finalized receipt, USD reservation, payout row, single-send fence, webhooks and reconciliation;
 *     the payout's destination is read from the frozen terms, and preflight fails closed on any change.
 *
 * Sandbox and devnet only. Off unless saved recipients are available AND V2_REMITTANCE_PAYOUTS=sandbox: Payblo never
 * accepts funds for a payout path that is switched off. No recipient detail reaches JEV or any public status.
 */

export const REMITTANCE_QUOTE_TTL_MS = 120_000;

type QuoteRow = {
  quote_id: string; owner_wallet: string; cluster: string; recipient_id: string; provider_beneficiary_id: string; recipient_version: number;
  country: string; currency: string; delivery_method: string; recipient_minor: string; collection_atomic: string;
  created_at: Date; expires_at: Date; consumed_at: Date | null; consumed_request_id: string | null;
  kind: string; usd_debit_max_cents: string | null; usd_conversion_cents: string | null; rate_protection_cents: string | null;
  provider_fee_max_cents: string | null; fx_reference_rate: string | null; fx_max_move_bps: number | null; fx_observed_at: Date | null;
};

type RecipientRow = {
  recipient_id: string; owner_wallet: string; cluster: string; country: string; currency: string; delivery_method: string;
  provider_beneficiary_id: string | null; display_name: string; account_last4: string; verification_state: string;
  verified_at: Date | null; revoked_at: Date | null; version: number;
};

export type RecipientQuote = RemittanceQuote & {
  recipient: { recipientId: string; displayName: string; accountLast4: string; verified: boolean };
  /** Present only when the quote is executable in Sandbox: bind it with POST /v2/remittances before it expires. */
  quoteId: string | null;
  expiresAt: string | null;
};

export type RemittanceView = {
  remittanceId: string;
  reference: string;
  paymentCode: string | null;
  environment: "SANDBOX";
  state: RemittanceState;
  /** What the sender pays (USD cents, settled as USDC); for INR also the maximum treasury debit. */
  amount: { currency: "USD"; minor: string; collectionUsdcAtomic: string };
  /** What the recipient is paid, exactly (USD cents or INR paise). */
  recipientAmount: { currency: "USD" | "INR"; minor: string };
  /** INR only: the authorized breakdown (USD cents) and the reference rate. */
  inr: { referenceRate: string; conversionMinor: string; rateProtectionMinor: string; providerFeeMaxMinor: string; maxRateMoveBps: number;
    residualPolicy: "RETURNED_TO_CUSTOMER" } | null;
  /**
   * Distinct cost figures (USD cents): the estimate and maxima at authorization, the provider debit once reconciled, the
   * customer's final cost (= reconciled debit; Payblo fee 0), and what is owed back. Null until known.
   */
  costs: { estimatedConversionMinor: string | null; maxCollectionMinor: string; reconciledProviderDebitMinor: string | null;
    finalCustomerCostMinor: string | null; refundOwedMinor: string | null; paybloFeeMinor: "0" };
  /** The customer refund for this remittance, if one is owed (migration 027). */
  refund: RefundView | null;
  recipient: { recipientId: string; displayName: string; accountLast4: string };
  quoteId: string;
  settlement: PublicSettlementSummary;
  createdAt: string;
  expiresAt: string | null;
};


/**
 * A remittance quote for one of the caller's recipients. Executable (and stored, with an id and a 120 s expiry) only
 * when the corridor and amount are supported, the recipient is active and provider-verified, and remittance payouts
 * are enabled; otherwise every reason is listed and nothing is stored.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   input - Country, currency, amount in minor units, recipient id.
 *
 * Returns:
 *   The quote.
 *
 * Errors:
 *   V2Error NOT_FOUND (unknown or another wallet's recipient), VALIDATION_FAILED (corridor differs from the recipient's).
 */
export async function quoteForRecipient(
  ctx: V2Context, principal: SessionPrincipal, input: { country: string; currency: string; recipientMinor: string; recipientId: string },
): Promise<RecipientQuote> {
  const recipient = (await ctx.pool.query<RecipientRow>(
    `SELECT * FROM v2_remittance_recipients WHERE recipient_id = $1 AND owner_wallet = $2 AND cluster = $3`,
    [input.recipientId, principal.walletAddress, principal.cluster])).rows[0];
  if (recipient === undefined) throw new V2Error("NOT_FOUND", "Recipient not found.");
  if (recipient.country !== input.country.toUpperCase() || recipient.currency !== input.currency.toUpperCase()) {
    throw new V2Error("VALIDATION_FAILED", "The quote's country and currency must match the recipient's.", null, "recipientId");
  }
  if (recipient.revoked_at !== null) throw new V2Error("INVALID_STATE", "This recipient was removed.");
  // The provider's record must still be what was registered (M6.2.2): re-read it when the last check is stale.
  let providerState = (recipient as { provider_state?: string }).provider_state ?? "IN_SYNC";
  const checkedAt = (recipient as { provider_checked_at?: Date | null }).provider_checked_at ?? null;
  if (providerState === "IN_SYNC" && recipient.provider_beneficiary_id !== null && ctx.recipients?.provider != null &&
      (checkedAt === null || ctx.now().getTime() - checkedAt.getTime() > RECIPIENT_CHECK_MAX_AGE_MS)) {
    try {
      providerState = await reconcileRecipient(ctx, recipient.recipient_id);
    } catch {
      providerState = "PROVIDER_UNVERIFIED";
    }
  }
  const base = await quoteRemittance(ctx, input);
  const blocked = new Set(base.blockedReasons);
  const reason = remittanceUnavailableReason(ctx);
  if (reason !== null) blocked.add(reason);
  if (recipient.verification_state !== "VERIFIED" || recipient.provider_beneficiary_id === null) blocked.add("RECIPIENT_NOT_VERIFIED");
  if (providerState !== "IN_SYNC") blocked.add(providerState === "PROVIDER_MISSING" ? "RECIPIENT_PROVIDER_MISSING"
    : providerState === "PROVIDER_CHANGED" ? "RECIPIENT_PROVIDER_CHANGED" : "RECIPIENT_PROVIDER_UNVERIFIED");
  const summary = { recipientId: recipient.recipient_id, displayName: recipient.display_name, accountLast4: recipient.account_last4,
    verified: recipient.verification_state === "VERIFIED" };
  const inr = base.kind === INR_QUOTE_KIND ? base.inr : null;
  const executable = base.executable && (base.kind === "NOMINAL_USD_1_TO_1_USDC" || inr !== null) && reason === null && summary.verified && providerState === "IN_SYNC";
  if (!executable) return { ...base, executable: false, validUntil: null, blockedReasons: [...blocked], recipient: summary, quoteId: null, expiresAt: null };
  const now = ctx.now();
  const quoteId = newId();
  const expiresAt = new Date(now.getTime() + REMITTANCE_QUOTE_TTL_MS);
  if (inr === null) {
    await ctx.pool.query(
      `INSERT INTO v2_remittance_quotes (quote_id, cluster, owner_wallet, recipient_id, provider_beneficiary_id, recipient_version, country, currency,
         delivery_method, environment, recipient_minor, collection_atomic, kind, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'US', 'USD', 'us_standard_ach_bank', 'SANDBOX', $7, $8, 'NOMINAL_USD_1_TO_1_USDC', $9, $10)`,
      [quoteId, principal.cluster, principal.walletAddress, recipient.recipient_id, recipient.provider_beneficiary_id, recipient.version,
        base.recipientAmount.minor, base.collectionUsdcAtomic, now, expiresAt]);
  } else {
    // 026: the quote freezes the provider indication and the bounds; 026's CHECK requires total = parts and atomic = total * 10_000.
    await ctx.pool.query(
      `INSERT INTO v2_remittance_quotes (quote_id, cluster, owner_wallet, recipient_id, provider_beneficiary_id, recipient_version, country, currency,
         delivery_method, environment, recipient_minor, collection_atomic, kind, created_at, expires_at, usd_debit_max_cents, usd_conversion_cents,
         rate_protection_cents, provider_fee_max_cents, fx_reference_rate, fx_max_move_bps, fx_observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'INR', 'in_ach_bank', 'SANDBOX', $7, $8, 'INR_FX_BOUNDED_USD_DEBIT', $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [quoteId, principal.cluster, principal.walletAddress, recipient.recipient_id, recipient.provider_beneficiary_id, recipient.version,
        base.recipientAmount.minor, base.collectionUsdcAtomic, now, expiresAt, inr.totalMinor, inr.conversionMinor, inr.rateProtectionMinor,
        inr.providerFeeMaxMinor, inr.referenceRate, inr.maxRateMoveBps, new Date(inr.observedAt)]);
  }
  return { ...base, executable: true, validUntil: expiresAt.toISOString(), blockedReasons: [...blocked], recipient: summary, quoteId, expiresAt: expiresAt.toISOString() };
}

/**
 * Binds an executable quote to a remittance: a single-use USD-priced REMITTANCE request into the settlement collection
 * wallet and its obligation, created with the quote's consumption in one transaction. The obligation freezes the
 * recipient's provider beneficiary, corridor, method, last four digits and name as authorized.
 *
 * Inputs:
 *   ctx, principal - The sender.
 *   quoteId - From quoteForRecipient.
 *   binding - Idempotency binding (crash-safe creation).
 *
 * Returns:
 *   The remittance.
 *
 * Errors:
 *   V2Error FIAT_PAYOUT_DISABLED (unavailable), NOT_FOUND (unknown or another wallet's quote), QUOTE_EXPIRED,
 *   INVALID_STATE (quote already used, recipient removed or changed since the quote), RECIPIENT_INVALID (not verified),
 *   SETTLEMENT_LIQUIDITY_UNAVAILABLE / SETTLEMENT_UNAVAILABLE (nothing created).
 */
export async function createRemittance(ctx: V2Context, principal: SessionPrincipal, quoteId: string, binding: IdempotencyBinding = NO_BINDING): Promise<RemittanceView> {
  const reason = remittanceUnavailableReason(ctx);
  if (reason !== null) throw new V2Error("FIAT_PAYOUT_DISABLED", "Remittance to saved recipients is not available.");
  const settlement = ctx.settlement!;
  const peek = (await ctx.pool.query<QuoteRow>(`SELECT * FROM v2_remittance_quotes WHERE quote_id = $1 AND owner_wallet = $2 AND cluster = $3`,
    [quoteId, principal.walletAddress, principal.cluster])).rows[0];
  if (peek === undefined) throw new V2Error("NOT_FOUND", "Quote not found.");
  const now = ctx.now();
  if (peek.expires_at.getTime() <= now.getTime()) throw new V2Error("QUOTE_EXPIRED", "This quote has expired. Get a new quote.");
  const asset = settlementAsset(ctx.cluster);
  const collectionWallet = settlement.config.collectionWallet;
  const collectionTokenAccount = await associatedTokenAccount(collectionWallet, asset.mint);
  await ensurePool(ctx.pool, settlement, now);
  // The USD the sender pays: the recipient amount for USD; for INR (026) the authorized maximum debit.
  const isInr = peek.kind === INR_QUOTE_KIND;
  if (isInr && !inrExecutable(settlement.config.inr)) throw new V2Error("FIAT_PAYOUT_DISABLED", "INR remittance is not available.");
  const usdCents = BigInt(isInr ? peek.usd_debit_max_cents! : peek.recipient_minor);
  await advisoryCapacityCheck(ctx, usdCents);
  const { row } = await insertPaymentRequest(ctx, collectionWallet, {
    cluster: ctx.cluster, purpose: "REMITTANCE" as never, usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic: null, mint: asset.mint as never,
    label: "Payblo remittance", message: null, expiresInSeconds: 900,
    pricing: { currency: "USD", amountMinor: usdCents.toString() as never, convention: NOMINAL_USD_CONVENTION, acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION },
  }, async (client, request) => {
    // Every check under lock, in the creating transaction: two requests racing for one quote create one remittance.
    const quote = (await client.query<QuoteRow>(`SELECT * FROM v2_remittance_quotes WHERE quote_id = $1 AND owner_wallet = $2 AND cluster = $3 FOR UPDATE`,
      [quoteId, principal.walletAddress, principal.cluster])).rows[0]!;
    if (quote.consumed_at !== null) throw new V2Error("INVALID_STATE", "This quote was already used.");
    if (quote.expires_at.getTime() <= now.getTime()) throw new V2Error("QUOTE_EXPIRED", "This quote has expired. Get a new quote.");
    const recipient = (await client.query<RecipientRow>(`SELECT * FROM v2_remittance_recipients WHERE recipient_id = $1 FOR SHARE`, [quote.recipient_id])).rows[0];
    if (recipient === undefined || recipient.owner_wallet !== principal.walletAddress || recipient.cluster !== principal.cluster) {
      throw new V2Error("NOT_FOUND", "Recipient not found.");
    }
    if (recipient.revoked_at !== null) throw new V2Error("INVALID_STATE", "This recipient was removed.");
    if (recipient.verification_state !== "VERIFIED" || recipient.provider_beneficiary_id === null) throw new V2Error("RECIPIENT_INVALID", "This recipient is not verified.");
    if (((recipient as { provider_state?: string }).provider_state ?? "IN_SYNC") !== "IN_SYNC") {
      throw new V2Error("RECIPIENT_INVALID", "This recipient's bank record changed at the bank partner. Add the recipient again.");
    }
    if (recipient.provider_beneficiary_id !== quote.provider_beneficiary_id || recipient.version !== quote.recipient_version) {
      throw new V2Error("INVALID_STATE", "This recipient changed after the quote. Get a new quote.");
    }
    const corridorOk = isInr ? recipient.country === "IN" && recipient.currency === "INR" && recipient.delivery_method === INR_PAYOUT_METHOD
      : recipient.country === "US" && recipient.currency === "USD" && recipient.delivery_method === "us_standard_ach_bank";
    if (!corridorOk || recipient.country !== quote.country || recipient.currency !== quote.currency) {
      throw new V2Error("VALIDATION_FAILED", "This corridor is not supported.", null, "corridor");
    }
    const cents = usdCents;
    const inrTerms = isInr ? { paise: String(quote.recipient_minor), referenceRate: quote.fx_reference_rate!, maxMoveBps: quote.fx_max_move_bps!,
      conversionCents: String(quote.usd_conversion_cents), rateProtectionCents: String(quote.rate_protection_cents), providerFeeMaxCents: String(quote.provider_fee_max_cents),
      maxDebitCents: cents.toString(), observedAt: iso(quote.fx_observed_at), residualPolicy: "RETURNED_TO_CUSTOMER" } : null;
    const terms = {
      version: 1, settlementMode: "USD_BANK_SANDBOX", environment: "SANDBOX", provider: "rapyd", cluster: ctx.cluster,
      requestId: request.request_id, reference: request.reference, payeeKind: "REMITTANCE_RECIPIENT", senderWallet: principal.walletAddress,
      payee: { recipientId: recipient.recipient_id, providerBeneficiaryId: recipient.provider_beneficiary_id, country: recipient.country,
        currency: recipient.currency, deliveryMethod: recipient.delivery_method, entityType: "individual", accountLast4: recipient.account_last4,
        displayName: recipient.display_name, recipientVersion: recipient.version, verifiedAt: iso(recipient.verified_at) },
      quoteId: quote.quote_id, poolId: settlement.config.poolId, collectionWallet, collectionTokenAccount, mint: asset.mint,
      usdAmountCents: cents.toString(), settlementAtomic: (cents * 10_000n).toString(), convention: NOMINAL_USD_CONVENTION,
      expiresAt: iso(request.expires_at), createdAt: now.toISOString(),
      ...(inrTerms !== null ? { payoutCurrency: "INR", inr: inrTerms } : {}),
    };
    await client.query(
      `INSERT INTO v2_settlement_obligations (obligation_id, request_id, cluster, merchant_id, beneficiary_id, settlement_mode, environment, provider, pool_id,
         collection_wallet, collection_token_account, mint, usd_amount_cents, settlement_atomic, terms, terms_sha256, created_at,
         payee_kind, sender_wallet, remittance_recipient_id, remittance_quote_id, payout_currency, payout_minor)
       VALUES ($1, $2, $3, NULL, NULL, 'USD_BANK_SANDBOX', 'SANDBOX', 'rapyd', $4, $5, $6, $7, $8, $9, $10, $11, $12, 'REMITTANCE_RECIPIENT', $13, $14, $15, $16, $17)`,
      [newId(), request.request_id, ctx.cluster, settlement.config.poolId, collectionWallet, collectionTokenAccount, asset.mint, cents.toString(),
        (cents * 10_000n).toString(), JSON.stringify(terms), Buffer.from(canonicalDigest(terms), "hex"), now, principal.walletAddress,
        recipient.recipient_id, quote.quote_id, isInr ? "INR" : "USD", isInr ? String(quote.recipient_minor) : null]);
    const consumed = await client.query(`UPDATE v2_remittance_quotes SET consumed_at = $2, consumed_request_id = $3 WHERE quote_id = $1 AND consumed_at IS NULL`,
      [quote.quote_id, now, request.request_id]);
    if ((consumed.rowCount ?? 0) !== 1) throw new V2Error("INVALID_STATE", "This quote was already used.");
  }, binding);
  return readRemittance(ctx, principal, row.request_id);
}

/** The sender's remittance obligation for a request, or NOT_FOUND. */
async function ownedRemittance(client: PoolClient, principal: SessionPrincipal, requestId: string): Promise<{ obligation: ObligationRow; request: RequestRow }> {
  const obligation = (await client.query<ObligationRow>(
    `SELECT * FROM v2_settlement_obligations WHERE request_id = $1 AND payee_kind = 'REMITTANCE_RECIPIENT' AND sender_wallet = $2 AND cluster = $3`,
    [requestId, principal.walletAddress, principal.cluster])).rows[0];
  if (obligation === undefined) throw new V2Error("NOT_FOUND", "Remittance not found.");
  const request = (await client.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [requestId])).rows[0]!;
  return { obligation, request };
}

async function view(ctx: V2Context, client: PoolClient, obligation: ObligationRow, request: RequestRow): Promise<RemittanceView> {
  const payout = (await client.query<{ state: string; payout_currency: string; confirmed_debit_cents: string | null }>(
    `SELECT state, payout_currency, confirmed_debit_cents::text FROM v2_usd_payouts WHERE obligation_id = $1`, [obligation.obligation_id])).rows[0];
  const refundRow = (await client.query<RefundRow>(`SELECT * FROM v2_customer_refunds WHERE obligation_id = $1 ORDER BY created_at LIMIT 1`,
    [obligation.obligation_id])).rows[0];
  const facts = await settlementFacts(client, obligation, request.state);
  const execution = payoutExecutionOf(ctx) ?? false;
  const settlement = summaryOf(request.state as never, facts, execution);
  const payee = (obligation.terms as { payee: { recipientId: string; displayName: string; accountLast4: string } }).payee;
  const inr = (obligation.terms as { inr?: { referenceRate: string; conversionCents: string; rateProtectionCents: string; providerFeeMaxCents: string; maxMoveBps: number } }).inr;
  const isInr = obligation.payout_currency === "INR" && inr !== undefined;
  return {
    remittanceId: request.request_id, reference: request.reference, paymentCode: await liveCodeOf(client, request.request_id), environment: "SANDBOX",
    state: remittanceStateOf(settlement.status, execution),
    amount: { currency: "USD", minor: String(obligation.usd_amount_cents), collectionUsdcAtomic: String(obligation.settlement_atomic) },
    recipientAmount: isInr ? { currency: "INR", minor: String(obligation.payout_minor) } : { currency: "USD", minor: String(obligation.usd_amount_cents) },
    inr: isInr ? { referenceRate: inr.referenceRate, conversionMinor: inr.conversionCents, rateProtectionMinor: inr.rateProtectionCents,
      providerFeeMaxMinor: inr.providerFeeMaxCents, maxRateMoveBps: inr.maxMoveBps, residualPolicy: "RETURNED_TO_CUSTOMER" } : null,
    costs: costsOf(obligation, payout, refundRow),
    refund: refundRow === undefined ? null : refundView(refundRow),
    recipient: { recipientId: payee.recipientId, displayName: payee.displayName, accountLast4: payee.accountLast4 },
    quoteId: obligation.remittance_quote_id!, settlement, createdAt: obligation.created_at.toISOString(), expiresAt: iso(request.expires_at),
  };
}

/**
 * One of the sender's remittances, with its settlement state derived from the same facts as a merchant invoice.
 * The recipient shown is the snapshot authorized at creation, not the saved recipient as it is now.
 *
 * Errors: V2Error NOT_FOUND (unknown, or another wallet's).
 */
export async function readRemittance(ctx: V2Context, principal: SessionPrincipal, remittanceId: string): Promise<RemittanceView> {
  const client = await ctx.pool.connect();
  try {
    const { obligation, request } = await ownedRemittance(client, principal, remittanceId);
    return await view(ctx, client, obligation, request);
  } finally {
    client.release();
  }
}

/**
 * The sender's remittances, newest first (≤ 50).
 *
 * Errors: DatabaseError from pg.
 */
export async function listRemittances(ctx: V2Context, principal: SessionPrincipal): Promise<{ items: RemittanceView[] }> {
  const client = await ctx.pool.connect();
  try {
    const rows = (await client.query<ObligationRow>(
      `SELECT * FROM v2_settlement_obligations WHERE payee_kind = 'REMITTANCE_RECIPIENT' AND sender_wallet = $1 AND cluster = $2
        ORDER BY created_at DESC LIMIT 50`, [principal.walletAddress, principal.cluster])).rows;
    const items: RemittanceView[] = [];
    for (const obligation of rows) {
      const request = (await client.query<RequestRow>(`SELECT * FROM v2_payment_requests WHERE request_id = $1`, [obligation.request_id])).rows[0]!;
      items.push(await view(ctx, client, obligation, request));
    }
    return { items };
  } finally {
    client.release();
  }
}

/**
 * Whether a payment request is a remittance, and whose: only its sender may fund it (createIntent).
 *
 * Errors: DatabaseError from pg.
 */
export async function remittanceSenderOf(db: V2Context["pool"] | PoolClient, requestId: string): Promise<string | null> {
  return (await db.query<{ sender_wallet: string }>(
    `SELECT sender_wallet FROM v2_settlement_obligations WHERE request_id = $1 AND payee_kind = 'REMITTANCE_RECIPIENT'`, [requestId])).rows[0]?.sender_wallet ?? null;
}

/**
 * The remittance's cost figures in USD cents. Reconciled figures appear only from authoritative provider state: an INR
 * payout's confirmed debit once SANDBOX_COMPLETED; a USD payout's amount once completed; zero for a failure never debited.
 *
 * Errors: None.
 */
function costsOf(obligation: ObligationRow, payout: { state: string; payout_currency: string; confirmed_debit_cents: string | null } | undefined,
  refund: RefundRow | undefined): RemittanceView["costs"] {
  const inr = (obligation.terms as { inr?: { conversionCents?: string } }).inr;
  const max = String(obligation.usd_amount_cents);
  let reconciled: string | null = null;
  if (payout?.state === "SANDBOX_COMPLETED") reconciled = payout.payout_currency === "INR" ? payout.confirmed_debit_cents : max;
  if (payout?.state === "PAYOUT_FAILED" && refund?.reason === "PAYOUT_FAILED") reconciled = "0";
  const owed = refund === undefined ? (reconciled === null ? null : (BigInt(max) - BigInt(reconciled)).toString())
    : (BigInt(refund.amount_atomic) / 10_000n).toString();
  return { estimatedConversionMinor: inr?.conversionCents ?? max, maxCollectionMinor: max, reconciledProviderDebitMinor: reconciled,
    finalCustomerCostMinor: reconciled, refundOwedMinor: owed, paybloFeeMinor: "0" };
}
