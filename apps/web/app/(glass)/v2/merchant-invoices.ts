import {
  buildCheckoutUrl, parsePublicRequestStatus, parseSolanaAddress, parseText, parseUuid, readResponseObject,
  settlementAssetFor, type PublicRequestStatus,
} from "@payblo/shared/v2";
import { PAYOUT_HELD_TEXT, PAYOUT_SUBMITTING_TEXT, readBankInvoice, readBankInvoices, SANDBOX_PAYOUT_COMPLETED_TEXT, type BankInvoice } from "./bank-service.ts";
import { readOptionalPaymentCode } from "./payment-codes.ts";
import { api } from "./service.ts";
import { HOLD_MS } from "./poll.ts";

export type OwnerInvoice = ReturnType<typeof readOwnerInvoice>;
export type MerchantInvoice = { mode: "USDC"; request: OwnerInvoice } | ({ mode: "USD_BANK_SANDBOX" } & BankInvoice);
export type MerchantAccount =
  | { mode: "USDC"; cluster: OwnerInvoice["cluster"]; owner: OwnerInvoice["recipientWallet"] }
  | { mode: "USD_BANK_SANDBOX"; cluster: "solana-devnet"; owner: string };

export const BANK_INVOICES = "merchant/invoices";
export const DIRECT_INVOICES = "payment-requests";

/** Inputs: value - Owner request response. Returns: Validated invoice terms and code. Errors: Invalid response. */
export function readOwnerInvoice(value: unknown) {
  const o = readResponseObject(value, "");
  const collection = readResponseObject(o.collection, "collection");
  const status = parsePublicRequestStatus({ ...o, safeToCollectAnother: collection.safeToCollectAnother });
  const ownerAsset = readResponseObject(o.asset, "asset");
  const asset = settlementAssetFor(status.cluster, parseSolanaAddress(ownerAsset.mint, "asset.mint"));
  if (!asset || asset.symbol !== status.asset.symbol || asset.decimals !== status.asset.decimals)
    throw new Error("Invoice settlement asset mismatch.");
  return {
    ...status, asset, requestId: parseUuid(o.requestId, "requestId"),
    recipientWallet: parseSolanaAddress(o.recipientWallet, "recipientWallet"),
    checkoutUrl: parseText(o.checkoutUrl, "checkoutUrl", 300),
    paymentCode: readOptionalPaymentCode(o.paymentCode),
  };
}

/** Inputs: value - Wallet request page. Returns: Validated requests and continuation. Errors: Invalid page or cursor. */
export function readInvoicePage(value: unknown) {
  const o = readResponseObject(value, "");
  if (!Array.isArray(o.items) || o.items.length > 50) throw new Error("Invalid invoice list.");
  const nextCursor = o.nextCursor;
  if (nextCursor !== null && (typeof nextCursor !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(nextCursor))) throw new Error("Invalid invoice cursor.");
  return { items: o.items.map(readOwnerInvoice), nextCursor };
}

type CustomerPayment = Pick<PublicRequestStatus, "payment" | "state" | "expiresAt" | "safeToCollectAnother">;
type BankCollection = Pick<BankInvoice["settlement"], "collection" | "payout"> &
  { actions: Pick<BankInvoice["settlement"]["actions"], "resolveObservedTransfers"> };

const CUSTOMER_PAYMENT_LABELS: Record<CustomerPayment["payment"], string> = {
  NONE: "Awaiting customer payment",
  RESERVED: "Waiting for customer approval",
  PROCESSING: "Verifying customer payment",
  VERIFICATION_PENDING: "Customer payment needs verification",
  CONFIRMED: "Customer payment confirmed · finality pending",
  FINALIZED: "Customer payment finalized",
  FAILED: "Customer payment failed",
  AMOUNT_MISMATCH: "Customer payment amount needs review",
};

/**
 * Identifies an invoice to recover before creating a different invoice.
 * Inputs: request - Current owner status. settlement - Bank collection facts when present. now - Current time in milliseconds.
 * Returns: Whether collection can still take place or needs verification.
 * Errors: None.
 */
export function isActiveMerchantInvoice(request: CustomerPayment, settlement?: BankCollection, now = Date.now()) {
  if (request.payment === "FINALIZED") return false;
  if (settlement && (settlement.actions.resolveObservedTransfers || settlement.payout !== "NOT_CREATED" ||
      ["SUBMITTED", "CONFIRMED", "VERIFIED_FINALIZED", "REQUIRES_REVIEW"].includes(settlement.collection))) return true;
  if (!request.safeToCollectAnother) return true;
  return request.state === "OPEN" && (!request.expiresAt || Date.parse(request.expiresAt) > now);
}

/** Inputs: invoice - Owner invoice. Returns: Whether the collection must be recovered. Errors: None. */
export function needsRecovery(invoice: MerchantInvoice) {
  return isActiveMerchantInvoice(invoice.request, invoice.mode === "USD_BANK_SANDBOX" ? invoice.settlement : undefined);
}

/**
 * M6.7-B: the most invoices the merchant screen keeps watching at once. More can exist (Core does not limit them); the
 * rest are still listed with their last read status and are read again on any list refresh.
 */
export const WATCHED_INVOICE_LIMIT = 10;

/**
 * M6.7-B §C: one merchant-facing phase per invoice, from Core's status alone. "CHECKING" is the uncertain phase: an
 * approved payment that Payblo has not yet proven landed or failed, so no other payment may be asked for this sale.
 */
export type InvoicePhase = "AWAITING" | "AUTHORIZING" | "CHECKING" | "CONFIRMED" | "PAID" | "FAILED" | "REVIEW" | "CANCELLED" | "EXPIRED";

/** Inputs: invoice - Owner invoice. now - Current time. Returns: The invoice's phase. Errors: None. */
export function invoicePhase(invoice: MerchantInvoice, now = Date.now()): InvoicePhase {
  const { request } = invoice;
  const settlement = invoice.mode === "USD_BANK_SANDBOX" ? invoice.settlement : null;
  if (request.payment === "FINALIZED") return "PAID";
  if (request.payment === "CONFIRMED") return "CONFIRMED";
  if (request.payment === "PROCESSING" || request.payment === "VERIFICATION_PENDING") return "CHECKING";
  if (request.payment === "RESERVED") return "AUTHORIZING";
  if (request.payment === "AMOUNT_MISMATCH" || settlement?.collection === "REQUIRES_REVIEW" || settlement?.actions.resolveObservedTransfers) return "REVIEW";
  if (request.state === "CANCELLED") return "CANCELLED";
  if (request.state === "EXPIRED" || request.expiresAt !== null && Date.parse(request.expiresAt) <= now) return request.safeToCollectAnother ? "EXPIRED" : "CHECKING";
  if (request.payment === "FAILED") return "FAILED";
  return request.safeToCollectAnother ? "AWAITING" : "CHECKING";
}

/** Short status for an invoice row. Tones reuse the existing chip tones. */
export const INVOICE_PHASE_TEXT: Record<InvoicePhase, { label: string; tone: "info" | "success" | "warning" | "muted" }> = {
  AWAITING: { label: "Awaiting payment", tone: "info" },
  AUTHORIZING: { label: "Customer approving", tone: "info" },
  CHECKING: { label: "Checking payment", tone: "warning" },
  CONFIRMED: { label: "Confirmed · finality pending", tone: "info" },
  PAID: { label: "Paid", tone: "success" },
  FAILED: { label: "Payment failed", tone: "warning" },
  REVIEW: { label: "Needs review", tone: "warning" },
  CANCELLED: { label: "Cancelled", tone: "muted" },
  EXPIRED: { label: "Expired", tone: "muted" },
};

type AttemptFacts = { intentState: string; attemptState: string; signature: string | null; createdAt: string;
  reservation: { state: string; releaseReason: string | null } };

/**
 * M6.7-B §C: what happened to the latest released attempt on an invoice that is open again, from Core's reconciliation
 * view. "DECLINED": the customer's own intent was cancelled before Payblo signed anything (Core cancels a payer's intent
 * only when no attempt can land: never co-signed by Payblo, or no attempt at all). "NOT_COMPLETED": released for another
 * proven reason (unsigned past its block height, proven not landed). Null while the latest attempt is not released.
 * Inputs: attempts - Reconciliation attempts. Returns: The outcome. Errors: None.
 */
export function releasedAttemptOutcome(attempts: readonly AttemptFacts[]): "DECLINED" | "NOT_COMPLETED" | null {
  const latest = [...attempts].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!latest || latest.reservation.state !== "RELEASED") return null;
  return latest.intentState === "CANCELLED" && latest.attemptState === "ABANDONED" && latest.signature === null &&
    latest.reservation.releaseReason === "NOT_AUTHORISED" ? "DECLINED" : "NOT_COMPLETED";
}

/** Text for a released attempt on an invoice that is open again. */
export const RELEASED_ATTEMPT_TEXT = {
  DECLINED: "The customer declined in their wallet. Nothing was sent, and this invoice is open again.",
  NOT_COMPLETED: "The last payment attempt did not complete. Nothing was collected, and this invoice is open again.",
} as const;

/** Inputs: invoice - Owner invoice. Returns: Whether to refresh the settlement detail after collection finishes. Errors: None. */
export function needsSettlementFollowUp(invoice: MerchantInvoice) {
  return invoice.mode === "USD_BANK_SANDBOX" && (invoice.settlement.actions.resolveObservedTransfers ||
    (invoice.request.payment === "FINALIZED" && invoice.settlement.payout !== "SANDBOX_COMPLETED"));
}

/** Inputs: invoice - Owner invoice. Returns: Whether it belongs in transaction history. Errors: None. */
export function showsInHistory(invoice: MerchantInvoice) {
  return !needsRecovery(invoice) || invoice.request.payment === "CONFIRMED" ||
    (invoice.mode === "USD_BANK_SANDBOX" && (invoice.settlement.collection === "CONFIRMED" ||
      invoice.settlement.actions.resolveObservedTransfers || invoice.settlement.payout !== "NOT_CREATED" ||
      invoice.settlement.status === "RECONCILIATION_REQUIRED"));
}

/** Inputs: request - Merchant request status. Returns: The customer payment label, with safe closure where applicable. Errors: None. */
export function customerPaymentLabel(request: CustomerPayment) {
  if (request.safeToCollectAnother && (request.payment === "NONE" || request.payment === "FAILED")) {
    if (request.state === "CANCELLED") return "Invoice cancelled";
    if (request.state === "EXPIRED" || request.expiresAt && Date.parse(request.expiresAt) <= Date.now()) return "Invoice expired";
  }
  return CUSTOMER_PAYMENT_LABELS[request.payment];
}

/** Inputs: request - Merchant request status. settlement - Optional USD bank settlement. Returns: The USD payout status. Errors: None. */
export function usdSettlementLabel(request: CustomerPayment,
  settlement?: Pick<BankInvoice["settlement"], "collection" | "payout" | "status"> & { statusText?: string }) {
  if (!settlement) return "Direct USDC settlement";
  if (settlement.payout === "SANDBOX_COMPLETED") return SANDBOX_PAYOUT_COMPLETED_TEXT;
  if (settlement.payout === "PAYOUT_FAILED") return "Sandbox USD payout failed";
  if (settlement.status === "RECONCILIATION_REQUIRED" ||
      settlement.payout === "RECONCILIATION_REQUIRED" || settlement.collection === "REQUIRES_REVIEW") return "Settlement requires review";
  if (settlement.payout === "PAYOUT_ACCEPTED") return "USD payout pending · accepted by sandbox provider";
  // Held (never sent) and sent-to-provider are different facts; neither is a bank transfer.
  if (settlement.payout === "SUBMITTED" || settlement.statusText === PAYOUT_SUBMITTING_TEXT) return "USD payout submitted · awaiting sandbox provider";
  if (settlement.payout === "PAYOUT_PENDING" && settlement.statusText === PAYOUT_HELD_TEXT) return "USD payout held";
  if (request.payment === "FINALIZED" || settlement.collection === "VERIFIED_FINALIZED" || settlement.payout !== "NOT_CREATED") {
    return "USD payout pending";
  }
  if (settlement.status === "INVOICE_CLOSED") return "No USD payout";
  return "USD payout starts after payment finalizes";
}

/** Inputs: invoice - Parsed invoice. account - Authenticated principal. origin - Payblo web origin. Returns: Bound invoice. Errors: Invoice does not match. */
function bindInvoice(invoice: MerchantInvoice, account: MerchantAccount, origin: string) {
  const { request } = invoice;
  if (invoice.mode !== account.mode || request.cluster !== account.cluster || request.purpose !== "MERCHANT" ||
      request.usage !== "SINGLE_USE" || request.checkoutUrl !== buildCheckoutUrl(origin, request.reference) ||
      (account.mode === "USDC" && request.recipientWallet !== account.owner)) throw new Error("Invoice binding mismatch.");
  return invoice;
}

/** Inputs: account - Authenticated principal. origin - Payblo web origin. signal - Cancels the read. Returns: Bank recent invoices or paginated direct invoices. Errors: Read or binding failure. */
export async function listMerchantInvoices(account: MerchantAccount, origin: string, signal: AbortSignal) {
  if (account.mode === "USD_BANK_SANDBOX") {
    const { items } = await api(BANK_INVOICES, readBankInvoices, { signal });
    return items.map((item) => bindInvoice({ mode: "USD_BANK_SANDBOX", ...item }, account, origin));
  }
  const items: MerchantInvoice[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    const page = await api(`${DIRECT_INVOICES}?${query}`, readInvoicePage, { signal });
    for (const request of page.items) {
      if (request.purpose === "MERCHANT" && request.usage === "SINGLE_USE") {
        items.push(bindInvoice({ mode: "USDC", request }, account, origin));
      }
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("Invoice cursor did not advance.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

/** Inputs: account - Authenticated principal. requestId - Owner invoice id. origin - Payblo web origin. signal - Cancels the read. Returns: Bound invoice. Errors: Read or binding failure. */
export async function readMerchantInvoice(account: MerchantAccount, requestId: string, origin: string, signal: AbortSignal, afterVersion?: number) {
  const held = afterVersion === undefined ? "" : `?afterVersion=${afterVersion}&waitMs=${HOLD_MS}`;
  const invoice = account.mode === "USD_BANK_SANDBOX"
    ? { mode: "USD_BANK_SANDBOX" as const, ...await api(`${BANK_INVOICES}/${requestId}${held}`, readBankInvoice, { signal }) }
    : { mode: "USDC" as const, request: await api(`${DIRECT_INVOICES}/${requestId}`, readOwnerInvoice, { signal }) };
  if (invoice.request.requestId !== requestId) throw new Error("Invoice identifier mismatch.");
  return bindInvoice(invoice, account, origin);
}

/** Inputs: account - Invoice owner. Returns: The existing account-scoped creation journal key. Errors: None. */
export function creationKey(account: MerchantAccount) {
  return account.mode === "USD_BANK_SANDBOX"
    ? `payblo-v2:bank-invoice:${account.owner}` : `payblo-v2:issue:${account.cluster}:${account.owner}`;
}

/** Inputs: draft - Stored idempotency record, including legacy records. Returns: Validated key and original body. Errors: Invalid journal. */
export function parseCreationJournal(draft: string) {
  const value = readResponseObject(JSON.parse(draft), "");
  const body = value.body ?? value.text;
  if (typeof body !== "string") throw new Error("Invalid payment creation journal.");
  return { key: parseUuid(value.key, "key"), body };
}

/** The merchant history views, each a filter over Core's own invoice records. */
export const MERCHANT_HISTORY_VIEWS = {
  ALL: "All invoices",
  RECEIVED: "Received payments",
  PENDING_COLLECTION: "Pending collections",
  VERIFIED_COLLECTION: "Verified crypto collections",
  PENDING_SETTLEMENT: "Pending settlement",
  PROVIDER_SETTLEMENT: "Provider-reported settlement",
  FAILED_OR_HELD: "Failed or held",
} as const;
export type MerchantHistoryView = keyof typeof MERCHANT_HISTORY_VIEWS;

/**
 * The history views an invoice belongs to, from its Core status alone.
 * Inputs: invoice - Owner invoice. now - Current time in milliseconds. Returns: Every view that lists it. Errors: None.
 */
export function merchantHistoryViews(invoice: MerchantInvoice, now = Date.now()): Set<MerchantHistoryView> {
  const { request } = invoice;
  const views = new Set<MerchantHistoryView>(["ALL"]);
  const open = request.state === "OPEN" && (!request.expiresAt || Date.parse(request.expiresAt) > now);
  if (request.payment === "CONFIRMED" || request.payment === "FINALIZED") views.add("RECEIVED");
  if (request.payment === "FINALIZED") views.add("VERIFIED_COLLECTION");
  if (request.payment === "PROCESSING" || request.payment === "VERIFICATION_PENDING" || request.payment === "CONFIRMED" ||
      open && (request.payment === "NONE" || request.payment === "RESERVED")) views.add("PENDING_COLLECTION");
  if (request.payment === "FAILED" || request.payment === "AMOUNT_MISMATCH") views.add("FAILED_OR_HELD");
  if (invoice.mode === "USD_BANK_SANDBOX") {
    const { settlement } = invoice;
    if (settlement.payout === "PAYOUT_ACCEPTED" || settlement.payout === "SANDBOX_COMPLETED") views.add("PROVIDER_SETTLEMENT");
    if (settlement.payout === "PAYOUT_FAILED" || settlement.payout === "RECONCILIATION_REQUIRED" || settlement.collection === "REQUIRES_REVIEW" ||
        settlement.status === "RECONCILIATION_REQUIRED" || settlement.statusText === PAYOUT_HELD_TEXT) views.add("FAILED_OR_HELD");
    else if ((request.payment === "FINALIZED" || settlement.collection === "VERIFIED_FINALIZED") &&
        (settlement.payout === "NOT_CREATED" || settlement.payout === "PAYOUT_PENDING" || settlement.payout === "SUBMITTED")) views.add("PENDING_SETTLEMENT");
  }
  return views;
}

/** Sums one unit's amounts. */
type Total = { count: number; amount: bigint };
export type SalesSummary = { unit: "USD_CENTS" | "USDC_ATOMIC"; today: Total; week: Total; all: Total; invoices: number };

/**
 * Verified sales from Core's invoice records: finalized customer payments, counted by when the invoice last changed,
 * in the unit the invoices are priced in (USD cents when every finalized invoice is USD-priced, otherwise USDC).
 * Inputs: invoices - Owner invoices. now - Current time in milliseconds. Returns: Totals for today, the last 7 days and every listed invoice. Errors: None.
 */
export function salesSummary(invoices: readonly MerchantInvoice[], now = Date.now()): SalesSummary {
  const sold = invoices.filter((invoice) => invoice.request.payment === "FINALIZED");
  const unit = sold.length > 0 && sold.every((invoice) => invoice.request.pricing) ? "USD_CENTS" : "USDC_ATOMIC";
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const empty = (): Total => ({ count: 0, amount: BigInt(0) });
  const summary: SalesSummary = { unit, today: empty(), week: empty(), all: empty(), invoices: invoices.length };
  for (const invoice of sold) {
    const { request } = invoice;
    const amount = BigInt(unit === "USD_CENTS" ? request.pricing!.amountMinor : request.amountAtomic ?? "0");
    const at = Date.parse(invoice.mode === "USD_BANK_SANDBOX" ? invoice.settlement.collectionEvidence?.finalizedAt ?? request.updatedAt : request.updatedAt);
    for (const [key, included] of [["all", true], ["week", at >= now - 7 * 86_400_000], ["today", at >= start.getTime()]] as const) {
      if (!included) continue;
      summary[key].count += 1;
      summary[key].amount += amount;
    }
  }
  return summary;
}

export type SettlementSummary = { pendingCents: bigint; pendingCount: number; heldCount: number; reportedCents: bigint; reportedCount: number; failedCount: number };

/**
 * Sandbox USD settlement position from Core's invoice records: what is verified and waiting for payout, held, reported
 * by the sandbox provider, or failed. It is not a bank balance and nothing in it can be withdrawn.
 * Inputs: invoices - Owner invoices. Returns: Counts and USD cents. Errors: None.
 */
export function settlementSummary(invoices: readonly MerchantInvoice[]): SettlementSummary {
  const out: SettlementSummary = { pendingCents: BigInt(0), pendingCount: 0, heldCount: 0, reportedCents: BigInt(0), reportedCount: 0, failedCount: 0 };
  for (const invoice of invoices) {
    if (invoice.mode !== "USD_BANK_SANDBOX" || !invoice.request.pricing) continue;
    const views = merchantHistoryViews(invoice);
    const cents = BigInt(invoice.request.pricing.amountMinor);
    if (views.has("PROVIDER_SETTLEMENT")) { out.reportedCents += cents; out.reportedCount += 1; }
    else if (views.has("PENDING_SETTLEMENT")) { out.pendingCents += cents; out.pendingCount += 1; }
    if (invoice.settlement.statusText === PAYOUT_HELD_TEXT) out.heldCount += 1;
    if (invoice.settlement.payout === "PAYOUT_FAILED") out.failedCount += 1;
  }
  return out;
}
