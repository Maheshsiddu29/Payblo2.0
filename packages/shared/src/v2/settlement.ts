import {
  type IsoTimestamp,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseSolanaAddress,
  parseText,
  parseTransactionSignature,
  parseUuid,
  readField,
  readNullable,
  readObject,
  readOptional,
  readResponseObject,
  readSmallInteger,
  readString,
} from "./codec.ts";
import { type PaymentCode, readOptionalPaymentCode } from "./payment-code.ts";
import { type PublicRequestStatus, REQUEST_MIN_TTL_SECONDS, SINGLE_USE_MAX_TTL_SECONDS, parsePublicRequestStatus } from "./payment-request.ts";

/**
 * Settlement modes and the USD bank settlement contract.
 *
 * DIRECT_USDC: the customer's USDC lands in the merchant's own wallet. This
 * is the existing flow and is unchanged.
 *
 * USD_BANK_SANDBOX: the merchant has no wallet. The customer's USDC lands in
 * Payblo's settlement collection wallet; once that collection is verified at
 * finalized commitment, a Rapyd Sandbox USD payout is made to the merchant's
 * registered bank beneficiary. Sandbox completion is simulated: it is never a
 * bank credit, and nothing in this contract can say otherwise.
 *
 * Blockchain collection and the bank payout are separate state machines. The
 * merchant's combined status is derived from both and from the USD liquidity
 * reservation, by deriveFiatSettlementStatus below.
 */

export const SettlementMode = { DIRECT_USDC: "DIRECT_USDC", USD_BANK_SANDBOX: "USD_BANK_SANDBOX" } as const;
export type SettlementMode = (typeof SettlementMode)[keyof typeof SettlementMode];
export const SETTLEMENT_MODES = Object.values(SettlementMode);

/** Execution environment of a USD bank settlement. Production is not representable. */
export const SETTLEMENT_ENVIRONMENT = "SANDBOX" as const;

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
export const FIAT_SETTLEMENT_STATUS_TEXT: Record<FiatSettlementStatus, string> = {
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

/**
 * PAYOUT_PENDING text while sandbox payout execution is switched off: the payout is recorded and held, and nothing
 * has been sent to the provider (UX-PERF-01 D).
 */
export const PAYOUT_HELD_TEXT = "USD payout held — sandbox payout execution is paused. No bank transfer has started.";
/** PAYOUT_PENDING text once the single create request has been sent and its answer is not yet recorded. */
export const PAYOUT_SUBMITTING_TEXT = "Sandbox USD payout request sent to the provider. Waiting for its answer; no bank transfer is confirmed.";

/** Inputs to the combined status: three independent facts and the request state. */
export type FiatSettlementFacts = {
  requestState: "OPEN" | "PAID" | "EXPIRED" | "CANCELLED";
  liquidity: LiquidityState;
  collection: CollectionState;
  payout: UsdPayoutState;
  /**
   * Whether sandbox payout execution is switched on. When false, a recorded payout that has not been sent reads as
   * held. Absent: the text does not depend on the switch (older callers).
   */
  payoutExecution?: boolean;
};

/**
 * Derives the merchant's combined status. The payout dominates once it
 * exists; before that, collection; before that, liquidity.
 *
 * Inputs:
 *   facts - Request state, liquidity, collection and payout states.
 *
 * Returns:
 *   The status and its merchant-facing text.
 *
 * Errors: None.
 */
export function deriveFiatSettlementStatus(facts: FiatSettlementFacts): { status: FiatSettlementStatus; statusText: string } {
  const status = ((): FiatSettlementStatus => {
    switch (facts.payout) {
      case "SANDBOX_COMPLETED": return "SANDBOX_PAYOUT_COMPLETED";
      case "PAYOUT_FAILED": return "PAYOUT_FAILED";
      case "RECONCILIATION_REQUIRED": return "RECONCILIATION_REQUIRED";
      case "PAYOUT_ACCEPTED": return "PAYOUT_ACCEPTED";
      case "PAYOUT_PENDING":
      case "SUBMITTED": return "PAYOUT_PENDING";
      case "NOT_CREATED": break;
    }
    if (facts.collection === "VERIFIED_FINALIZED") return "BLOCKCHAIN_VERIFIED";
    if (facts.collection === "REQUIRES_REVIEW") return "RECONCILIATION_REQUIRED";
    if (facts.collection === "SUBMITTED" || facts.collection === "CONFIRMED") return "BLOCKCHAIN_SUBMITTED";
    if (facts.liquidity === "RESERVED") return facts.collection === "AWAITING_AUTHORIZATION" ? "AWAITING_CUSTOMER_AUTHORIZATION" : "USD_LIQUIDITY_RESERVED";
    if (facts.requestState === "EXPIRED" || facts.requestState === "CANCELLED") return "INVOICE_CLOSED";
    return "AWAITING_PAYMENT";
  })();
  // The same status, worded by what actually happened: held (never sent) or sent and awaiting the provider's answer.
  if (status === "PAYOUT_PENDING" && facts.payout === "SUBMITTED") return { status, statusText: PAYOUT_SUBMITTING_TEXT };
  if (status === "PAYOUT_PENDING" && facts.payoutExecution === false) return { status, statusText: PAYOUT_HELD_TEXT };
  return { status, statusText: FIAT_SETTLEMENT_STATUS_TEXT[status] };
}

/**
 * Public, privacy-safe settlement summary on the invoice status. It never
 * carries a bank name, account number, beneficiary id or provider id.
 */
export type PublicSettlementSummary = {
  mode: typeof SettlementMode.USD_BANK_SANDBOX;
  environment: typeof SETTLEMENT_ENVIRONMENT;
  status: FiatSettlementStatus;
  statusText: string;
  collection: CollectionState;
  payout: UsdPayoutState;
  /** Always true: sandbox payouts are simulated. */
  simulated: true;
};

/** The merchant's own view of one invoice's settlement. */
export type MerchantSettlementView = PublicSettlementSummary & {
  obligationId: Uuid;
  usdAmountCents: number;
  /** Exact USDC (atomic) the customer authorises, by the nominal 1 USD = 1 USDC convention. */
  settlementAtomic: string;
  collectionWallet: SolanaAddress;
  termsSha256: string;
  beneficiary: { displayName: string; accountLast4: string; payoutMethod: "us_standard_ach_bank"; provider: "rapyd"; environment: "SANDBOX" };
  liquidity: { state: LiquidityState; amountCents: number };
  collectionEvidence: { signature: TransactionSignature; slot: string; finalizedAt: IsoTimestamp | null } | null;
  payoutEvidence: {
    providerPayoutId: string | null;
    providerStatus: string | null;
    acceptedAt: IsoTimestamp | null;
    completedAt: IsoTimestamp | null;
    failureCode: string | null;
    deliveryClaim: typeof SANDBOX_DELIVERY_CLAIM;
  } | null;
  /**
   * What the server permits now. The UI offers only these. A payout problem never
   * permits another customer payment: `customerMayPayAgain` is false once collection started.
   */
  actions: {
    cancelInvoice: boolean;
    resolveObservedTransfers: boolean;
    customerMayPayAgain: boolean;
    /** Failed or unresolved payouts are handled by Payblo's operator, not by the merchant or the customer. */
    payoutRecovery: "NONE" | "OPERATOR_REVIEW";
  };
};

/** GET /v2/merchant/invoices/:requestId and the create response. */
export type FiatInvoiceView = {
  request: {
    requestId: Uuid;
    reference: SolanaAddress;
    /** The QR content. */
    checkoutUrl: string;
    /** The settlement collection wallet; never a merchant wallet. */
    recipientWallet: SolanaAddress;
    status: PublicRequestStatus;
    /** Six-digit code shown next to the QR code while the invoice is open; null otherwise. */
    paymentCode: PaymentCode | null;
  };
  settlement: MerchantSettlementView;
};

/** Combined blockchain and sandbox payout receipt. */
export type SettlementReceiptView = {
  settlementReceiptId: Uuid;
  obligationId: Uuid;
  collection: { cluster: "solana-devnet"; signature: TransactionSignature; slot: string; finalizedAt: IsoTimestamp; collectionWallet: SolanaAddress; amountReceivedAtomic: string };
  /** `currency` is the payout's currency, explicit alongside `amountCents` (USD cents). */
  payout: { provider: "rapyd"; environment: "SANDBOX"; providerPayoutId: string; providerStatus: "Completed"; paidAt: IsoTimestamp | null; amountCents: number; currency: "USD" };
  deliveryClaim: typeof SANDBOX_DELIVERY_CLAIM;
  statusText: typeof SANDBOX_PAYOUT_COMPLETED_TEXT;
  evidenceSha256: string;
  createdAt: IsoTimestamp;
};

/** POST /v2/merchant/sessions body. The access token is sent only in the body, never in a URL. */
export type MerchantSessionRequest = { accessToken: string };

/** How a merchant session was opened (M6.7): a linked wallet's signature, or the operator-issued access token (legacy). */
export type MerchantAccessMethod = "WALLET" | "ACCESS_TOKEN";

/** The settlement destination the operator verified for the merchant. Last four digits only; never an account number. */
export type MerchantSettlementDestination = {
  kind: "US_BANK_ACH";
  environment: "SANDBOX";
  displayName: string;
  accountLast4: string;
};

/**
 * Whether Core accepts a new USD collection for this merchant now (M6.7), and why.
 *   AVAILABLE                 payouts run (subject to authorization and caps)
 *   PAYOUTS_PAUSED_HELD_TEST  payouts are paused and the operator explicitly authorized held-payment test collections
 *   PAYOUTS_PAUSED            payouts are paused: new collections are refused
 *   NO_VERIFIED_DESTINATION   no operator-verified bank destination
 *   SETTLEMENT_UNAVAILABLE    USD bank settlement is not configured on this server
 */
export const MERCHANT_COLLECTION_REASONS = ["AVAILABLE", "PAYOUTS_PAUSED_HELD_TEST", "PAYOUTS_PAUSED", "NO_VERIFIED_DESTINATION", "SETTLEMENT_UNAVAILABLE"] as const;
export type MerchantCollectionReason = (typeof MERCHANT_COLLECTION_REASONS)[number];
export type MerchantCollectionAvailability = { accepting: boolean; reason: MerchantCollectionReason };

/** Merchant session as the web app shows it. The session token itself goes only into an HttpOnly cookie. */
export type MerchantSessionView = {
  sessionId: Uuid;
  merchantId: Uuid;
  displayName: string;
  settlementMode: typeof SettlementMode.USD_BANK_SANDBOX;
  cluster: "solana-devnet";
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  /** M6.7; absent from earlier servers. */
  access?: MerchantAccessMethod;
  /** The linked wallet that opened a WALLET session; null for an access-token session. M6.7; absent from earlier servers. */
  walletAddress?: SolanaAddress | null;
  /** M6.7; absent from earlier servers. */
  settlementDestination?: MerchantSettlementDestination | null;
  /** M6.7; absent from earlier servers. */
  collections?: MerchantCollectionAvailability;
};

/** POST /v2/merchant/invoices body. No bank details: the beneficiary is fixed per merchant by the operator. */
export type CreateFiatInvoiceRequest = {
  amountMinor: number;
  label: string;
  message: string | null;
  expiresInSeconds: number;
};

const ACCESS_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Parses POST /v2/merchant/sessions.
 *
 * Inputs:
 *   value - JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - Unknown field or malformed token.
 */
export function parseMerchantSessionRequest(value: unknown): MerchantSessionRequest {
  const body = readObject(value, "", ["accessToken"]);
  return { accessToken: readString(body, "accessToken", "", { maxLength: 43, minLength: 43, pattern: ACCESS_TOKEN }) };
}

/**
 * Parses POST /v2/merchant/invoices. Bank and beneficiary fields are not
 * recognised, so an invoice can never change where the money goes.
 *
 * Inputs:
 *   value - JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - Unknown field, amount outside 1..450 cents, bad label or expiry.
 */
export function parseCreateFiatInvoiceRequest(value: unknown): CreateFiatInvoiceRequest {
  const body = readObject(value, "", ["amountMinor", "label", "message", "expiresInSeconds"]);
  return {
    amountMinor: readSmallInteger(body, "amountMinor", "", 1, USD_SANDBOX_MAX_PAYOUT_CENTS),
    label: readString(body, "label", "", { maxLength: 64 }),
    message: readOptional(body, "message", () => readString(body, "message", "", { maxLength: 140 })),
    expiresInSeconds: readSmallInteger(body, "expiresInSeconds", "", REQUEST_MIN_TTL_SECONDS, SINGLE_USE_MAX_TTL_SECONDS),
  };
}

/**
 * Parses the optional public settlement summary. Absent or null for direct USDC invoices.
 *
 * Inputs:
 *   value - The `settlement` field of a public status, or undefined.
 *
 * Returns:
 *   The summary or null.
 *
 * Errors:
 *   V2ValidationError - Malformed, or a summary that is not marked simulated.
 */
export function parsePublicSettlementSummary(value: unknown): PublicSettlementSummary | null {
  if (value === undefined || value === null) return null;
  const o = readResponseObject(value, "settlement");
  const simulated = readField(o, "simulated", "settlement", parseBooleanValue);
  if (!simulated) throw new V2ValidationError("settlement.simulated", "must be true for a sandbox settlement");
  return {
    mode: readField(o, "mode", "settlement", (v, p) => parseEnumValue(v, p, [SettlementMode.USD_BANK_SANDBOX] as const)),
    environment: readField(o, "environment", "settlement", (v, p) => parseEnumValue(v, p, [SETTLEMENT_ENVIRONMENT] as const)),
    status: readField(o, "status", "settlement", (v, p) => parseEnumValue(v, p, FIAT_SETTLEMENT_STATUSES)),
    statusText: readField(o, "statusText", "settlement", (v, p) => parseText(v, p, 200)),
    collection: readField(o, "collection", "settlement", (v, p) => parseEnumValue(v, p, COLLECTION_STATES)),
    payout: readField(o, "payout", "settlement", (v, p) => parseEnumValue(v, p, PAYOUT_STATES)),
    simulated: true,
  };
}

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
  const o = readResponseObject(value, "");
  return {
    sessionId: readField(o, "sessionId", "", parseUuid),
    merchantId: readField(o, "merchantId", "", parseUuid),
    displayName: readField(o, "displayName", "", (v, p) => parseText(v, p, 64)),
    settlementMode: readField(o, "settlementMode", "", (v, p) => parseEnumValue(v, p, [SettlementMode.USD_BANK_SANDBOX] as const)),
    cluster: readField(o, "cluster", "", (v, p) => parseEnumValue(v, p, ["solana-devnet"] as const)),
    createdAt: readField(o, "createdAt", "", parseIsoTimestamp),
    expiresAt: readField(o, "expiresAt", "", parseIsoTimestamp),
    // M6.7 fields: optional so a view from an earlier server still parses (deployment order backend first, and back).
    ...("access" in o ? { access: readField(o, "access", "", (v, p) => parseEnumValue(v, p, ["WALLET", "ACCESS_TOKEN"] as const)) } : {}),
    ...("walletAddress" in o ? { walletAddress: readNullable(o, "walletAddress", "", parseSolanaAddress) } : {}),
    ...("settlementDestination" in o ? { settlementDestination: readNullable(o, "settlementDestination", "", (v, p) => {
      const d = readResponseObject(v, p);
      const last4 = readField(d, "accountLast4", p, (x, q) => parseText(x, q, 4));
      if (!/^[0-9]{4}$/.test(last4)) throw new V2ValidationError(`${p}.accountLast4`, "must be four digits");
      return {
        kind: readField(d, "kind", p, (x, q) => parseEnumValue(x, q, ["US_BANK_ACH"] as const)),
        environment: readField(d, "environment", p, (x, q) => parseEnumValue(x, q, ["SANDBOX"] as const)),
        displayName: readField(d, "displayName", p, (x, q) => parseText(x, q, 100)),
        accountLast4: last4,
      };
    }) } : {}),
    ...("collections" in o ? { collections: readField(o, "collections", "", (v, p) => {
      const c = readResponseObject(v, p);
      return {
        accepting: readField(c, "accepting", p, parseBooleanValue),
        reason: readField(c, "reason", p, (x, q) => parseEnumValue(x, q, MERCHANT_COLLECTION_REASONS)),
      };
    }) } : {}),
  };
}

/**
 * Parses a merchant settlement view.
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
export function parseMerchantSettlementView(value: unknown): MerchantSettlementView {
  const summary = parsePublicSettlementSummary(value);
  if (summary === null) throw new V2ValidationError("settlement", "is required");
  const o = readResponseObject(value, "settlement");
  const b = readField(o, "beneficiary", "settlement", readResponseObject);
  const l = readField(o, "liquidity", "settlement", readResponseObject);
  return {
    ...summary,
    obligationId: readField(o, "obligationId", "settlement", parseUuid),
    usdAmountCents: readField(o, "usdAmountCents", "settlement", (v, p) => parseIntegerValue(v, p, 1)),
    settlementAtomic: readField(o, "settlementAtomic", "settlement", (v, p) => parseText(v, p, 20)),
    collectionWallet: readField(o, "collectionWallet", "settlement", parseSolanaAddress),
    termsSha256: readField(o, "termsSha256", "settlement", (v, p) => parseText(v, p, 64)),
    beneficiary: {
      displayName: readField(b, "displayName", "settlement.beneficiary", (v, p) => parseText(v, p, 100)),
      accountLast4: readField(b, "accountLast4", "settlement.beneficiary", (v, p) => parseText(v, p, 4)),
      payoutMethod: "us_standard_ach_bank", provider: "rapyd", environment: "SANDBOX",
    },
    liquidity: {
      state: readField(l, "state", "settlement.liquidity", (v, p) => parseEnumValue(v, p, LIQUIDITY_STATES)),
      amountCents: readField(l, "amountCents", "settlement.liquidity", (v, p) => parseIntegerValue(v, p, 0)),
    },
    collectionEvidence: readNullable(o, "collectionEvidence", "settlement", (v, p) => {
      const c = readResponseObject(v, p);
      return {
        signature: readField(c, "signature", p, parseTransactionSignature),
        slot: readField(c, "slot", p, (x, q) => parseText(x, q, 20)),
        finalizedAt: readNullable(c, "finalizedAt", p, parseIsoTimestamp),
      };
    }),
    actions: ((): MerchantSettlementView["actions"] => {
      const a = readField(o, "actions", "settlement", readResponseObject);
      return {
        cancelInvoice: readField(a, "cancelInvoice", "settlement.actions", parseBooleanValue),
        resolveObservedTransfers: readField(a, "resolveObservedTransfers", "settlement.actions", parseBooleanValue),
        customerMayPayAgain: readField(a, "customerMayPayAgain", "settlement.actions", parseBooleanValue),
        payoutRecovery: readField(a, "payoutRecovery", "settlement.actions", (v, p) => parseEnumValue(v, p, ["NONE", "OPERATOR_REVIEW"] as const)),
      };
    })(),
    payoutEvidence: readNullable(o, "payoutEvidence", "settlement", (v, p) => {
      const e = readResponseObject(v, p);
      return {
        providerPayoutId: readNullable(e, "providerPayoutId", p, (x, q) => parseText(x, q, 64)),
        providerStatus: readNullable(e, "providerStatus", p, (x, q) => parseText(x, q, 32)),
        acceptedAt: readNullable(e, "acceptedAt", p, parseIsoTimestamp),
        completedAt: readNullable(e, "completedAt", p, parseIsoTimestamp),
        failureCode: readNullable(e, "failureCode", p, (x, q) => parseText(x, q, 64)),
        deliveryClaim: readField(e, "deliveryClaim", p, (x, q) => parseEnumValue(x, q, [SANDBOX_DELIVERY_CLAIM] as const)),
      };
    }),
  };
}

/**
 * Validates a USD bank invoice view and the bindings between its request and
 * its settlement: the request pays the collection wallet, exactly the
 * obligation's USDC, priced at the obligation's cents, on devnet.
 *
 * Inputs:
 *   value - Response JSON.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2ValidationError - Malformed, or request and settlement disagree.
 */
export function parseFiatInvoiceView(value: unknown): FiatInvoiceView {
  const o = readResponseObject(value, "");
  const r = readField(o, "request", "", readResponseObject);
  const collection = readField(r, "collection", "request", readResponseObject);
  const pricing = readNullable(r, "pricing", "request", readResponseObject);
  const status = parsePublicRequestStatus({
    ...r,
    safeToCollectAnother: readField(collection, "safeToCollectAnother", "request.collection", parseBooleanValue),
    pricing: pricing === null ? null : { currency: pricing["currency"], amountMinor: pricing["amountMinor"], convention: pricing["convention"] },
  });
  const settlement = parseMerchantSettlementView(readField(o, "settlement", "", (v) => v));
  const request = {
    requestId: readField(r, "requestId", "request", parseUuid),
    reference: status.reference,
    checkoutUrl: readField(r, "checkoutUrl", "request", (v, p) => parseText(v, p, 300)),
    recipientWallet: readField(r, "recipientWallet", "request", parseSolanaAddress),
    status,
    paymentCode: readOptionalPaymentCode(r, "request"),
  };
  if (request.recipientWallet !== settlement.collectionWallet) throw new V2ValidationError("request.recipientWallet", "must be the settlement collection wallet");
  if (status.cluster !== "solana-devnet" || status.usage !== "SINGLE_USE" || status.purpose !== "MERCHANT") {
    throw new V2ValidationError("request", "must be a single-use devnet merchant invoice");
  }
  if (status.amountAtomic !== settlement.settlementAtomic || status.pricing === null || Number(status.pricing.amountMinor) !== settlement.usdAmountCents) {
    throw new V2ValidationError("request.amountAtomic", "must equal the settlement obligation");
  }
  if (!request.checkoutUrl.endsWith(`/pay/${status.reference}`)) throw new V2ValidationError("request.checkoutUrl", "must open this invoice's reference");
  if (settlement.actions.customerMayPayAgain && settlement.collection !== "NOT_STARTED" && settlement.collection !== "FAILED") {
    throw new V2ValidationError("settlement.actions.customerMayPayAgain", "cannot be true once collection has started");
  }
  return { request, settlement };
}

/**
 * Validates a combined settlement receipt. It must describe a finalized devnet
 * collection and a completed Rapyd Sandbox payout, and say so without claiming
 * a bank credit.
 *
 * Inputs:
 *   value - Response JSON.
 *
 * Returns:
 *   The receipt.
 *
 * Errors:
 *   V2ValidationError - Malformed, not sandbox, not completed, or claiming delivery.
 */
export function parseSettlementReceiptView(value: unknown): SettlementReceiptView {
  const o = readResponseObject(value, "");
  const c = readField(o, "collection", "", readResponseObject);
  const p = readField(o, "payout", "", readResponseObject);
  const amount = readField(c, "amountReceivedAtomic", "collection", (v, q) => parseText(v, q, 20));
  if (!/^[1-9][0-9]{0,19}$/.test(amount)) throw new V2ValidationError("collection.amountReceivedAtomic", "must be a positive integer string");
  return {
    settlementReceiptId: readField(o, "settlementReceiptId", "", parseUuid),
    obligationId: readField(o, "obligationId", "", parseUuid),
    collection: {
      cluster: readField(c, "cluster", "collection", (v, q) => parseEnumValue(v, q, ["solana-devnet"] as const)),
      signature: readField(c, "signature", "collection", parseTransactionSignature),
      slot: readField(c, "slot", "collection", (v, q) => parseText(v, q, 20)),
      finalizedAt: readField(c, "finalizedAt", "collection", parseIsoTimestamp),
      collectionWallet: readField(c, "collectionWallet", "collection", parseSolanaAddress),
      amountReceivedAtomic: amount,
    },
    payout: {
      provider: readField(p, "provider", "payout", (v, q) => parseEnumValue(v, q, ["rapyd"] as const)),
      environment: readField(p, "environment", "payout", (v, q) => parseEnumValue(v, q, [SETTLEMENT_ENVIRONMENT] as const)),
      providerPayoutId: readField(p, "providerPayoutId", "payout", (v, q) => parseText(v, q, 64)),
      providerStatus: readField(p, "providerStatus", "payout", (v, q) => parseEnumValue(v, q, ["Completed"] as const)),
      paidAt: readNullable(p, "paidAt", "payout", parseIsoTimestamp),
      amountCents: readField(p, "amountCents", "payout", (v, q) => parseIntegerValue(v, q, 1)),
      // Present from this contract version on, and then only "USD". An API that predates the field always meant USD
      // cents (the receipt exists only for USD bank sandbox settlement), so absence reads as USD; any other value is refused.
      currency: p["currency"] === undefined ? "USD" : readField(p, "currency", "payout", (v, q) => parseEnumValue(v, q, ["USD"] as const)),
    },
    deliveryClaim: readField(o, "deliveryClaim", "", (v, q) => parseEnumValue(v, q, [SANDBOX_DELIVERY_CLAIM] as const)),
    statusText: readField(o, "statusText", "", (v, q) => parseEnumValue(v, q, [SANDBOX_PAYOUT_COMPLETED_TEXT] as const)),
    evidenceSha256: readField(o, "evidenceSha256", "", (v, q) => {
      const text = parseText(v, q, 64);
      if (!/^[0-9a-f]{64}$/.test(text)) throw new V2ValidationError(q, "must be a SHA-256 hex digest");
      return text;
    }),
    createdAt: readField(o, "createdAt", "", parseIsoTimestamp),
  };
}
