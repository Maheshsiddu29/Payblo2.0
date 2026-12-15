import {
  parseAtomicAmount, parseBooleanValue, parseEnumValue, parseIntegerValue, parseIsoTimestamp, parsePublicRequestStatus,
  parseSolanaAddress, parseText, parseTransactionSignature, parseUuid, readResponseObject,
  REQUEST_MIN_TTL_SECONDS, SINGLE_USE_MAX_TTL_SECONDS, readField, parseMerchantSessionView as parseSharedMerchantSessionView,
  type MerchantSessionView as SharedMerchantSessionView,
} from "@payblo/shared/v2";
import { readOptionalPaymentCode } from "./payment-codes.ts";

/** Largest USD bank sandbox invoice and payout, in cents. */
export const USD_SANDBOX_MAX_PAYOUT_CENTS = 450;

/** The only words used for a completed sandbox payout. */
export const SANDBOX_PAYOUT_COMPLETED_TEXT = "Sandbox payout completed — simulated USD delivery, no actual bank credit.";

/** Delivery claim recorded on every settlement receipt. */
export const SANDBOX_DELIVERY_CLAIM = "SIMULATED_NO_BANK_CREDIT" as const;

/** Blockchain collection of the customer's USDC into the settlement collection wallet. */
export const COLLECTION_STATES = [
  "NOT_STARTED", "AWAITING_AUTHORIZATION", "SUBMITTED", "CONFIRMED", "VERIFIED_FINALIZED", "FAILED", "REQUIRES_REVIEW",
] as const;
export type CollectionState = (typeof COLLECTION_STATES)[number];

/** Provider USD payout to the merchant's bank beneficiary. */
export const PAYOUT_STATES = [
  "NOT_CREATED", "PAYOUT_PENDING", "SUBMITTED", "PAYOUT_ACCEPTED", "SANDBOX_COMPLETED", "PAYOUT_FAILED", "RECONCILIATION_REQUIRED",
] as const;
export type UsdPayoutState = (typeof PAYOUT_STATES)[number];

/** Provider-backed USD reserved for one invoice. A database reservation, checked against a provider balance reading. */
export const LIQUIDITY_STATES = ["NOT_RESERVED", "RESERVED", "SETTLED", "RELEASED"] as const;
export type LiquidityState = (typeof LIQUIDITY_STATES)[number];

/** The merchant's combined USD settlement status. */
export const FIAT_SETTLEMENT_STATUSES = [
  "AWAITING_PAYMENT",
  "USD_LIQUIDITY_RESERVED",
  "AWAITING_CUSTOMER_AUTHORIZATION",
  "BLOCKCHAIN_SUBMITTED",
  "BLOCKCHAIN_VERIFIED",
  "PAYOUT_PENDING",
  "PAYOUT_ACCEPTED",
  "SANDBOX_PAYOUT_COMPLETED",
  "PAYOUT_FAILED",
  "RECONCILIATION_REQUIRED",
  "INVOICE_CLOSED",
] as const;
export type FiatSettlementStatus = (typeof FIAT_SETTLEMENT_STATUSES)[number];

/** Merchant-facing text for each status. The completed text is fixed by SANDBOX_PAYOUT_COMPLETED_TEXT. */
const FIAT_SETTLEMENT_STATUS_TEXT: Record<FiatSettlementStatus, string> = {
  AWAITING_PAYMENT: "Waiting for the customer to pay.",
  USD_LIQUIDITY_RESERVED: "Sandbox USD reserved for this invoice.",
  AWAITING_CUSTOMER_AUTHORIZATION: "Sandbox USD reserved. Waiting for the customer to approve in their wallet.",
  BLOCKCHAIN_SUBMITTED: "Customer payment sent on Solana devnet. Waiting for verification.",
  BLOCKCHAIN_VERIFIED: "Customer payment verified at finality on Solana devnet. Sandbox payout is next.",
  PAYOUT_PENDING: "Sandbox USD payout is being created.",
  PAYOUT_ACCEPTED: "Sandbox USD payout accepted by the provider.",
  SANDBOX_PAYOUT_COMPLETED: SANDBOX_PAYOUT_COMPLETED_TEXT,
  PAYOUT_FAILED: "Sandbox USD payout failed. Payblo is reviewing it.",
  RECONCILIATION_REQUIRED: "This settlement needs review before anything else happens.",
  INVOICE_CLOSED: "This invoice closed without payment.",
};

/** PAYOUT_PENDING wording while sandbox payout execution is paused (backend UX-PERF-01 D; matches the shared package). */
export const PAYOUT_HELD_TEXT = "USD payout held — sandbox payout execution is paused. No bank transfer has started.";
/** PAYOUT_PENDING wording once the single create request was sent and its answer is not yet recorded. */
export const PAYOUT_SUBMITTING_TEXT = "Sandbox USD payout request sent to the provider. Waiting for its answer; no bank transfer is confirmed.";

/**
 * Whether a status text is one the API may send for a status. PAYOUT_PENDING has three wordings: being created
 * (execution on, nothing sent), held (execution paused) and submitted (sent, awaiting the provider).
 * Inputs: status - Combined status. text - Server text. Returns: Accepted or not. Errors: None.
 */
export function isSettlementStatusText(status: FiatSettlementStatus, text: string) {
  return text === FIAT_SETTLEMENT_STATUS_TEXT[status] ||
    (status === "PAYOUT_PENDING" && (text === PAYOUT_HELD_TEXT || text === PAYOUT_SUBMITTING_TEXT));
}

/** Merchant session as the web app shows it (Core's view; M6.7 adds access, walletAddress, settlementDestination, collections). */
export type MerchantSessionView = SharedMerchantSessionView;

/** POST /v2/merchant/invoices body. No bank details: the beneficiary is fixed per merchant by the operator. */
export type CreateFiatInvoiceRequest = {
  amountMinor: number;
  label: string;
  message: string | null;
  expiresInSeconds: number;
};


/** Inputs: value - Merchant access token form. Returns: Exchange body. Errors: Invalid token syntax. */
export function parseMerchantSessionRequest({ accessToken }: { accessToken: string }) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(accessToken)) throw new Error("Invalid merchant access token.");
  return { accessToken };
}

/** Inputs: value - Local invoice draft. Returns: Checked fiat invoice body. Errors: Invalid terms. */
export function parseCreateFiatInvoiceRequest(value: Omit<CreateFiatInvoiceRequest, "message">): CreateFiatInvoiceRequest {
  const amountMinor = parseIntegerValue(value.amountMinor, "amountMinor", 1);
  const expiresInSeconds = parseIntegerValue(value.expiresInSeconds, "expiresInSeconds", REQUEST_MIN_TTL_SECONDS);
  if (amountMinor > USD_SANDBOX_MAX_PAYOUT_CENTS || expiresInSeconds > SINGLE_USE_MAX_TTL_SECONDS) throw new Error("Invalid invoice terms.");
  return { amountMinor, label: parseText(value.label, "label", 64), expiresInSeconds, message: null };
}

/** Inputs: value - Optional settlement summary from the API. Returns: Safe sandbox status or null. Errors: Invalid sandbox fields. */
export function parsePublicSettlementSummary(value: unknown) {
  if (value === undefined || value === null) return null;
  const o = readResponseObject(value, "settlement");
  if (o.mode !== "USD_BANK_SANDBOX" || o.environment !== "SANDBOX" || o.simulated !== true) throw new Error("Invalid sandbox settlement.");
  const status = parseEnumValue(o.status, "settlement.status", FIAT_SETTLEMENT_STATUSES);
  const statusText = parseText(o.statusText, "settlement.statusText", 200);
  if (!isSettlementStatusText(status, statusText)) throw new Error("Invalid sandbox status text.");
  return {
    mode: o.mode, environment: o.environment, simulated: o.simulated, status, statusText,
    collection: parseEnumValue(o.collection, "settlement.collection", COLLECTION_STATES),
    payout: parseEnumValue(o.payout, "settlement.payout", PAYOUT_STATES),
  };
}

/** Inputs: value - Public invoice from the API. Returns: Validated payment and optional sandbox status. Errors: Invalid status. */
export function readCheckoutStatus(value: unknown) {
  const o = readResponseObject(value, "");
  const settlement = parsePublicSettlementSummary(o.settlement);
  if (o.purpose !== "REMITTANCE") return { ...parsePublicRequestStatus(o), settlement };
  // Core emits REMITTANCE before the shared read enum includes it. Validate the common fields and retain the wire purpose.
  const common = parsePublicRequestStatus({ ...o, purpose: "MERCHANT" });
  if (common.cluster !== "solana-devnet" || common.usage !== "SINGLE_USE" || common.pricing === null ||
      common.amountAtomic === null || settlement === null ||
      BigInt(common.amountAtomic) !== BigInt(common.pricing.amountMinor) * BigInt(10_000)) {
    throw new Error("Invalid sandbox remittance public status.");
  }
  return { ...common, purpose: "REMITTANCE" as const, settlement };
}

export type CheckoutStatus = ReturnType<typeof readCheckoutStatus>;

/**
 * Parses a merchant session view.
 *
 * Inputs:
 *   value - Response JSON.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2ValidationError - Malformed.
 */
export function parseMerchantSessionView(value: unknown): MerchantSessionView {
  // One parser for Core's view (M6.7 adds the access method, linked wallet, destination and collection availability).
  return parseSharedMerchantSessionView(value);
}



/**
 * Validates the merchant invoice and projects the fields safe to send to the browser.
 * Inputs:
 *   value - Merchant invoice response from the API or same-origin proxy.
 *
 * Returns:
 *   Invoice terms, masked-by-omission beneficiary identity and settlement status.
 *
 * Errors:
 *   Invalid or contradictory settlement terms fail closed.
 */
export function readBankInvoice(value: unknown) {
  const o = readResponseObject(value, "");
  const r = readResponseObject(o.request, "request");
  const publicStatus = r.status === undefined ? r : readResponseObject(r.status, "request.status");
  const collection = readResponseObject(r.collection, "request.collection");
  const status = readCheckoutStatus({ ...publicStatus, safeToCollectAnother: collection.safeToCollectAnother });
  const s = readResponseObject(o.settlement, "settlement");
  const summary = parsePublicSettlementSummary(s);
  const actions = readResponseObject(s.actions, "settlement.actions");
  const amountCents = parseIntegerValue(s.usdAmountCents, "settlement.usdAmountCents", 1);
  const collectionWallet = parseSolanaAddress(s.collectionWallet, "settlement.collectionWallet");
  if (!summary || !isSettlementStatusText(summary.status, summary.statusText) ||
      status.cluster !== "solana-devnet" || status.purpose !== "MERCHANT" || status.usage !== "SINGLE_USE" ||
      status.asset.symbol !== "USDC" || status.asset.decimals !== 6 || !status.amountAtomic ||
      status.amountAtomic !== parseAtomicAmount(s.settlementAtomic, "settlement.settlementAtomic") ||
      amountCents > USD_SANDBOX_MAX_PAYOUT_CENTS || status.pricing?.amountMinor !== String(amountCents) ||
      collectionWallet !== r.recipientWallet) throw new Error("Bank invoice terms do not match.");
  const raw = s.collectionEvidence === null ? null : readResponseObject(s.collectionEvidence, "settlement.collectionEvidence");
  const evidence = raw && {
    signature: parseTransactionSignature(raw.signature, "collectionEvidence.signature"),
    slot: parseAtomicAmount(raw.slot, "collectionEvidence.slot", { allowZero: true }),
    finalizedAt: raw.finalizedAt === null ? null : parseIsoTimestamp(raw.finalizedAt, "collectionEvidence.finalizedAt"),
  };
  return {
    request: {
      ...status, requestId: parseUuid(r.requestId, "request.requestId"), recipientWallet: collectionWallet,
      checkoutUrl: parseText(r.checkoutUrl, "request.checkoutUrl", 600),
      paymentCode: readOptionalPaymentCode(r.paymentCode),
      collection: { safeToCollectAnother: status.safeToCollectAnother },
    },
    settlement: {
      ...summary, obligationId: parseUuid(s.obligationId, "settlement.obligationId"), usdAmountCents: amountCents,
      settlementAtomic: status.amountAtomic, collectionWallet,
      collectionEvidence: evidence,
      actions: {
        cancelInvoice: parseBooleanValue(actions.cancelInvoice, "actions.cancelInvoice"),
        resolveObservedTransfers: parseBooleanValue(actions.resolveObservedTransfers, "actions.resolveObservedTransfers"),
        customerMayPayAgain: parseBooleanValue(actions.customerMayPayAgain, "actions.customerMayPayAgain"),
        payoutRecovery: parseEnumValue(actions.payoutRecovery, "actions.payoutRecovery", ["NONE", "OPERATOR_REVIEW"] as const),
      },
    },
  };
}

export type BankInvoice = ReturnType<typeof readBankInvoice>;

/**
 * Validates the bounded invoice list and strips private upstream fields.
 * Inputs:
 *   value - Merchant invoice list response.
 *
 * Returns:
 *   Recent invoices safe for rendering.
 *
 * Errors:
 *   Invalid list or invoice response.
 */
export function readBankInvoices(value: unknown) {
  const o = readResponseObject(value, "");
  if (!Array.isArray(o.items) || o.items.length > 50) throw new Error("Invalid bank invoice list.");
  return { items: o.items.map(readBankInvoice) };
}

/**
 * Reads only the evidence required to display the combined sandbox receipt.
 * Inputs:
 *   value - Combined receipt from the API or frontend proxy.
 *
 * Returns:
 *   Verified collection reference and simulated payout facts.
 *
 * Errors:
 *   Invalid evidence or a delivery claim other than simulated sandbox completion.
 */
export function readBankReceipt(value: unknown) {
  const o = readResponseObject(value, "");
  const c = readResponseObject(o.collection, "collection");
  const p = readResponseObject(o.payout, "payout");
  if (o.deliveryClaim !== SANDBOX_DELIVERY_CLAIM || o.statusText !== SANDBOX_PAYOUT_COMPLETED_TEXT ||
      c.cluster !== "solana-devnet" || p.provider !== "rapyd" || p.environment !== "SANDBOX" || p.providerStatus !== "Completed") {
    throw new Error("Invalid sandbox receipt.");
  }
  const amountCents = parseIntegerValue(p.amountCents, "payout.amountCents", 1);
  if (amountCents > USD_SANDBOX_MAX_PAYOUT_CENTS) throw new Error("Invalid payout amount.");
  // Explicit currency (same rule as parseSettlementReceiptView): only USD; an older API that omits it meant USD cents.
  if (p.currency !== undefined && p.currency !== "USD") throw new Error("Invalid payout currency.");
  const currency = "USD" as const;
  return {
    settlementReceiptId: parseUuid(o.settlementReceiptId, "settlementReceiptId"),
    obligationId: parseUuid(o.obligationId, "obligationId"),
    collection: {
      cluster: "solana-devnet" as const,
      signature: parseTransactionSignature(c.signature, "collection.signature"),
      slot: parseAtomicAmount(c.slot, "collection.slot", { allowZero: true }),
      finalizedAt: parseIsoTimestamp(c.finalizedAt, "collection.finalizedAt"),
      collectionWallet: parseSolanaAddress(c.collectionWallet, "collection.collectionWallet"),
      amountReceivedAtomic: parseAtomicAmount(c.amountReceivedAtomic, "collection.amountReceivedAtomic"),
    },
    payout: { provider: p.provider, environment: p.environment, providerStatus: p.providerStatus,
      paidAt: p.paidAt === null ? null : parseIsoTimestamp(p.paidAt, "payout.paidAt"), amountCents, currency },
    deliveryClaim: o.deliveryClaim,
    statusText: o.statusText,
    createdAt: parseIsoTimestamp(o.createdAt, "createdAt"),
  };
}
