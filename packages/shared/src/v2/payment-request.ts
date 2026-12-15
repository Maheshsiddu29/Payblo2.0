import {
  type AtomicAmount,
  type IsoTimestamp,
  type JsonObject,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  atomicToDecimal,
  decimalToAtomic,
  parseAtomicAmount,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseSolanaAddress,
  parseText,
  parseTransactionSignature,
  parseUuid,
  readEnum,
  readField,
  readNullable,
  readObject,
  readOptional,
  readResponseArray,
  readResponseObject,
  readSmallInteger,
  readString,
} from "./codec.ts";
import type { PaymentCode } from "./payment-code.ts";
import {
  type Cluster,
  type SettlementAsset,
  CLUSTERS,
  clusterOfSettlementMint,
  parseCluster,
  settlementAssetFor,
} from "./network.ts";
import {
  NOMINAL_USD_CONVENTION,
  type UsdPricingRequest,
  type UsdPricingView,
  parseUsdPricingRequest,
  usdMinorToUsdcAtomic,
} from "./pricing.ts";
import type { IntentState, TransactionState } from "./state-machine.ts";
import { type PublicSettlementSummary, parsePublicSettlementSummary } from "./settlement.ts";

/** Longest lifetime of a single-use (dynamic) request: 24 hours. */
export const SINGLE_USE_MAX_TTL_SECONDS = 24 * 60 * 60;
/** Shortest lifetime of any expiring request. */
export const REQUEST_MIN_TTL_SECONDS = 60;
/** Longest lifetime of a reusable (static) request: 365 days. */
export const REUSABLE_MAX_TTL_SECONDS = 365 * 24 * 60 * 60;
/** Most Solana Pay references accepted from a scanned URL. */
export const MAX_URL_REFERENCES = 4;

export const RequestPurpose = { MERCHANT: "MERCHANT", PERSONAL: "PERSONAL" } as const;
export type RequestPurpose = (typeof RequestPurpose)[keyof typeof RequestPurpose];

/** SINGLE_USE is a dynamic QR for one payment; REUSABLE is a static QR. */
export const RequestUsage = { SINGLE_USE: "SINGLE_USE", REUSABLE: "REUSABLE" } as const;
export type RequestUsage = (typeof RequestUsage)[keyof typeof RequestUsage];

export const AmountMode = { FIXED: "FIXED", PAYER_ENTERED: "PAYER_ENTERED" } as const;
export type AmountMode = (typeof AmountMode)[keyof typeof AmountMode];

/**
 * Lifecycle of the request itself. A single-use request becomes PAID only
 * when its payment is finalized. A request with an unresolved payment
 * (an ACTIVE reservation) can be neither cancelled nor expired.
 */
export const PaymentRequestState = {
  OPEN: "OPEN",
  PAID: "PAID",
  EXPIRED: "EXPIRED",
  CANCELLED: "CANCELLED",
} as const;
export type PaymentRequestState = (typeof PaymentRequestState)[keyof typeof PaymentRequestState];

export const PAYMENT_REQUEST_STATES: readonly PaymentRequestState[] = Object.values(PaymentRequestState);

/**
 * What the merchant should believe about payment for a request. Derived
 * only from the authoritative payment (the request's ACTIVE or SETTLED
 * reservation) and from verified on-chain observations, never from the
 * newest intent, a client timer or a missing response. See
 * deriveMerchantPaymentStatus.
 */
export const MerchantPaymentStatus = {
  /** No payment holds the request. */
  NONE: "NONE",
  /** A customer holds the request with a prepared transaction and is signing. Nothing has moved. */
  RESERVED: "RESERVED",
  /** A signed transaction is recorded and may land. Nothing is confirmed. */
  PROCESSING: "PROCESSING",
  /** Chain evidence is incomplete or contradictory, for example a confirmation that disappeared. Do not hand over goods or ask for another payment. */
  VERIFICATION_PENDING: "VERIFICATION_PENDING",
  /** Verified at confirmed commitment. Show "Payment confirmed". Finality pending. */
  CONFIRMED: "CONFIRMED",
  /** Verified at finalized commitment. Complete. */
  FINALIZED: "FINALIZED",
  /** The last attempt landed with an execution error, verified on chain. Nothing moved; collecting again is safe. */
  FAILED: "FAILED",
  /** A transfer carrying this request's reference landed with a different amount. Needs the merchant to resolve it. */
  AMOUNT_MISMATCH: "AMOUNT_MISMATCH",
} as const;
export type MerchantPaymentStatus = (typeof MerchantPaymentStatus)[keyof typeof MerchantPaymentStatus];
export const MERCHANT_PAYMENT_STATUSES: readonly MerchantPaymentStatus[] = Object.values(MerchantPaymentStatus);

/** Why collecting another payment is or is not safe. */
export const CollectionReason = {
  NO_PAYMENT: "NO_PAYMENT",
  PREVIOUS_ATTEMPTS_CANNOT_LAND: "PREVIOUS_ATTEMPTS_CANNOT_LAND",
  VERIFIED_FAILURE: "VERIFIED_FAILURE",
  PAYMENT_IN_PROGRESS: "PAYMENT_IN_PROGRESS",
  VERIFICATION_PENDING: "VERIFICATION_PENDING",
  CONFIRMED_AWAITING_FINALITY: "CONFIRMED_AWAITING_FINALITY",
  ALREADY_PAID: "ALREADY_PAID",
  AMOUNT_MISMATCH_UNRESOLVED: "AMOUNT_MISMATCH_UNRESOLVED",
  /** A transfer carrying this request's reference arrived outside the checkout and is not yet resolved by the merchant. */
  EXTERNAL_TRANSFER_UNRESOLVED: "EXTERNAL_TRANSFER_UNRESOLVED",
} as const;
export type CollectionReason = (typeof CollectionReason)[keyof typeof CollectionReason];

/**
 * Whether the merchant may safely ask this customer, or another, for a new
 * payment for the same sale. False whenever an earlier payment has landed
 * or could still land.
 */
export type CollectionSafety = { safeToCollectAnother: boolean; reason: CollectionReason };

/** Reservation of a single-use request by one intent. */
export const ReservationState = {
  /** Held. The intent's attempts may still land. */
  ACTIVE: "ACTIVE",
  /** The intent's payment is finalized. Permanent. */
  SETTLED: "SETTLED",
  /** Every attempt is proven unable to land, or landed with a verified failure. */
  RELEASED: "RELEASED",
} as const;
export type ReservationState = (typeof ReservationState)[keyof typeof ReservationState];

/** Why a reservation was released. */
export const ReleaseReason = {
  /** Unsigned by Payblo and past its block height, or the intent was cancelled before Payblo co-signed. */
  NOT_AUTHORISED: "NOT_AUTHORISED",
  /** Proven not to have landed (see STATE_MACHINE.md). */
  PROVEN_NOT_LANDED: "PROVEN_NOT_LANDED",
  /** Landed with an execution error; verified. */
  VERIFIED_FAILURE: "VERIFIED_FAILURE",
} as const;
export type ReleaseReason = (typeof ReleaseReason)[keyof typeof ReleaseReason];

/**
 * POST /v2/payment-requests body. The recipient is always the authenticated
 * wallet: a request cannot name somebody else as the payee.
 */
export type CreatePaymentRequest = {
  cluster: Cluster;
  purpose: RequestPurpose;
  usage: RequestUsage;
  amountMode: AmountMode;
  /**
   * Exact settlement in atomic units of mint. Required for a FIXED
   * token-priced request. Must be omitted (or null) for PAYER_ENTERED and for
   * a USD-priced request, whose settlement the server derives from `pricing`.
   */
  amountAtomic: AtomicAmount | null;
  /** USD price and accepted settlement convention, or null for a request priced in the token itself. */
  pricing: UsdPricingRequest | null;
  mint: SolanaAddress;
  /** Shown to the payer, e.g. the shop name. Public. */
  label: string;
  /** Shown to the payer, e.g. "Order 1042". Public. No personal data. */
  message: string | null;
  /** Required for SINGLE_USE. Null for a REUSABLE request means no expiry. */
  expiresInSeconds: number | null;
};

/** Owner view of a payment request. */
export type PaymentRequestView = {
  requestId: Uuid;
  /** Unpredictable 32-byte reference. Also the public lookup key and the checkout link id. */
  reference: SolanaAddress;
  cluster: Cluster;
  purpose: RequestPurpose;
  usage: RequestUsage;
  amountMode: AmountMode;
  recipientWallet: SolanaAddress;
  asset: SettlementAsset;
  /** Exact settlement in atomic units. Null only for PAYER_ENTERED. */
  amountAtomic: AtomicAmount | null;
  /** USD price and convention for a USD invoice, else null. */
  pricing: UsdPricingView | null;
  label: string;
  message: string | null;
  state: PaymentRequestState;
  /** Authoritative payment status. See MerchantPaymentStatus. */
  payment: MerchantPaymentStatus;
  collection: CollectionSafety;
  /** Increases by one on every change to the request or its authoritative payment. Never decreases. */
  statusVersion: number;
  /** Payblo-managed HTTPS checkout link. This is what the QR code encodes. */
  checkoutUrl: string;
  /**
   * Standard Solana Pay transfer-request URL, for wallets that cannot open the
   * checkout link. Null for SINGLE_USE requests: a raw transfer cannot be
   * reserved, so single-use invoices are paid only through the checkout.
   */
  solanaPayUrl: string | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  expiresAt: IsoTimestamp | null;
  /** Intent whose finalized payment settled a SINGLE_USE request. */
  paidIntentId: Uuid | null;
  /**
   * Six-digit code of an OPEN single-use request that has not expired, shown
   * next to its QR code. Null when the request is reusable, paid, cancelled or
   * expired, or was created before codes existed. Owner views only.
   */
  paymentCode: PaymentCode | null;
};

/**
 * Public, privacy-safe status for the merchant's customer-facing screen. No
 * wallet addresses, signatures, intent ids or payer data.
 */
export type PublicRequestStatus = {
  reference: SolanaAddress;
  cluster: Cluster;
  purpose: RequestPurpose;
  usage: RequestUsage;
  state: PaymentRequestState;
  payment: MerchantPaymentStatus;
  safeToCollectAnother: boolean;
  statusVersion: number;
  asset: { symbol: string; decimals: number };
  amountAtomic: AtomicAmount | null;
  pricing: { currency: "USD"; amountMinor: AtomicAmount; convention: typeof NOMINAL_USD_CONVENTION } | null;
  label: string;
  expiresAt: IsoTimestamp | null;
  updatedAt: IsoTimestamp;
  /** USD bank settlement summary; absent or null for a direct USDC invoice. Never carries bank details. */
  settlement?: PublicSettlementSummary | null;
};

/** One Payblo payment attempt for a request, as the merchant reconciles it. */
export type ReconciledAttempt = {
  intentId: Uuid;
  /** The prepared transaction this row describes. */
  attemptId: Uuid;
  payerWallet: SolanaAddress;
  intentState: IntentState;
  attemptState: TransactionState;
  reservation: { reservationId: Uuid; state: ReservationState; releaseReason: ReleaseReason | null };
  /** Known once Payblo co-signs, or once the attempt is observed on chain. */
  signature: TransactionSignature | null;
  /** Current active receipt, if any. */
  receiptId: Uuid | null;
  amountReceivedAtomic: AtomicAmount | null;
  confirmedAt: IsoTimestamp | null;
  finalizedAt: IsoTimestamp | null;
  failureCode: string | null;
  createdAt: IsoTimestamp;
};

/**
 * How an observed transfer relates to its request:
 *   EXTERNAL_MATCH  - exact amount to the merchant's account, but sent outside the checkout;
 *   AMOUNT_MISMATCH - credited the merchant's account with a different amount;
 *   DUPLICATE       - arrived after the request was already paid or matched;
 *   LATE            - arrived after the request expired or was cancelled;
 *   NEEDS_REVIEW    - carries the reference but did not credit the merchant's settlement account.
 * None of them ever marks a request paid.
 */
export const OBSERVED_TRANSFER_CLASSIFICATIONS = ["EXTERNAL_MATCH", "AMOUNT_MISMATCH", "DUPLICATE", "LATE", "NEEDS_REVIEW"] as const;
export type ObservedTransferClassification = (typeof OBSERVED_TRANSFER_CLASSIFICATIONS)[number];

/** A transfer carrying the request's reference that Payblo did not build. */
export type ObservedTransfer = {
  signature: TransactionSignature;
  classification: ObservedTransferClassification;
  mint: SolanaAddress;
  amountAtomic: AtomicAmount;
  commitment: "confirmed" | "finalized";
  slot: AtomicAmount;
  observedAt: IsoTimestamp;
  /** Set when the merchant marks it handled (refunded or accepted off-platform). */
  resolvedAt: IsoTimestamp | null;
};

/** GET /v2/payment-requests/:requestId/reconciliation response. Owner only. */
export type MerchantReconciliationView = {
  request: PaymentRequestView;
  /** The attempt that holds or settled the request, or null. */
  authoritativeAttempt: ReconciledAttempt | null;
  /** Every Payblo attempt for the request, newest first, at most 50. */
  attempts: ReconciledAttempt[];
  /** Transfers seen on chain with the request's reference that Payblo did not build. */
  observedTransfers: ObservedTransfer[];
};

/** A Solana Pay transfer request decoded from a QR code or link. */
export type ParsedTransferRequest = {
  recipient: SolanaAddress;
  /** Cluster implied by the mint. A URL itself carries no cluster. */
  cluster: Cluster;
  asset: SettlementAsset;
  /** Null when the payer must enter the amount. */
  amountAtomic: AtomicAmount | null;
  references: SolanaAddress[];
  label: string | null;
  message: string | null;
};

/**
 * Parses and cross-checks the create-request body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If a field is malformed, the mint is not a settlement
 *   asset on the cluster, or the usage, amount mode, amount and expiry rules
 *   disagree (see docs/v2/API.md).
 */
export function parseCreatePaymentRequest(value: unknown): CreatePaymentRequest {
  const body = readObject(value, "", [
    "cluster", "purpose", "usage", "amountMode", "amountAtomic", "mint", "label", "message", "expiresInSeconds", "pricing",
  ]);
  const cluster = parseCluster(body["cluster"], "cluster");
  const mint = parseSolanaAddress(body["mint"], "mint");
  if (settlementAssetFor(cluster, mint) === null) {
    throw new V2ValidationError("mint", "is not a settlement asset on this cluster");
  }
  const usage = readEnum(body, "usage", "", Object.values(RequestUsage));
  const amountMode = readEnum(body, "amountMode", "", Object.values(AmountMode));
  const amountAtomic = readOptional(body, "amountAtomic", () => parseAtomicAmount(body["amountAtomic"], "amountAtomic"));
  const expiresInSeconds = readOptional(body, "expiresInSeconds", () =>
    readSmallInteger(body, "expiresInSeconds", "", REQUEST_MIN_TTL_SECONDS, REUSABLE_MAX_TTL_SECONDS),
  );

  const pricing = readOptional(body, "pricing", () => parseUsdPricingRequest(body["pricing"], "pricing"));
  if (pricing !== null) {
    if (amountMode !== AmountMode.FIXED) {
      throw new V2ValidationError("amountMode", "must be FIXED for a USD-priced request");
    }
    if (amountAtomic !== null) {
      throw new V2ValidationError("amountAtomic", "must be omitted for a USD-priced request; the settlement is derived from pricing");
    }
    if (settlementAssetFor(cluster, mint)?.symbol !== "USDC") {
      throw new V2ValidationError("mint", "must be USDC for a USD-priced request");
    }
  } else if (amountMode === AmountMode.FIXED && amountAtomic === null) {
    throw new V2ValidationError("amountAtomic", "is required when amountMode is FIXED");
  }
  if (amountMode === AmountMode.PAYER_ENTERED && amountAtomic !== null) {
    throw new V2ValidationError("amountAtomic", "must be absent when amountMode is PAYER_ENTERED");
  }
  if (usage === RequestUsage.SINGLE_USE) {
    if (amountMode !== AmountMode.FIXED) {
      throw new V2ValidationError("amountMode", "must be FIXED for a SINGLE_USE request");
    }
    if (expiresInSeconds === null || expiresInSeconds > SINGLE_USE_MAX_TTL_SECONDS) {
      throw new V2ValidationError("expiresInSeconds", `is required for SINGLE_USE and at most ${SINGLE_USE_MAX_TTL_SECONDS}`);
    }
  }

  return {
    cluster,
    purpose: readEnum(body, "purpose", "", Object.values(RequestPurpose)),
    usage,
    amountMode,
    amountAtomic,
    mint,
    label: readString(body, "label", "", { maxLength: 64 }),
    message: readOptional(body, "message", () => readString(body, "message", "", { maxLength: 140 })),
    expiresInSeconds,
    pricing,
  };
}

/**
 * The exact settlement amount of a parsed create-request body.
 *
 * Inputs:
 *   request - Parsed body.
 *
 * Returns:
 *   The token amount given, the USDC amount derived from a USD price, or
 *   null for a payer-entered request.
 *
 * Errors: None.
 */
export function settlementAmountOf(request: CreatePaymentRequest): AtomicAmount | null {
  if (request.pricing !== null) {
    return usdMinorToUsdcAtomic(request.pricing.amountMinor);
  }
  return request.amountAtomic;
}

/**
 * Builds the Solana Pay transfer-request URL for a payment request.
 *
 * Inputs:
 *   request.recipientWallet - Wallet that receives the tokens.
 *   request.asset - Settlement asset; its mint becomes `spl-token`.
 *   request.amountAtomic - Fixed amount, or null to let the payer enter it.
 *   request.reference - Unique reference the payment transaction must carry.
 *   request.label - Payee label.
 *   request.message - Optional payment description.
 *
 * Returns:
 *   `solana:<recipient>?amount=<decimal>&spl-token=<mint>&reference=<ref>&label=...&message=...`.
 *   No memo is ever added: memos are public and permanent.
 *
 * Errors: None for values produced by the parsers.
 */
export function buildSolanaPayUrl(request: {
  recipientWallet: SolanaAddress;
  asset: SettlementAsset;
  amountAtomic: AtomicAmount | null;
  reference: SolanaAddress;
  label: string;
  message: string | null;
}): string {
  const parts: string[] = [];
  if (request.amountAtomic !== null) {
    parts.push(`amount=${atomicToDecimal(request.amountAtomic, request.asset.decimals)}`);
  }
  parts.push(`spl-token=${request.asset.mint}`);
  parts.push(`reference=${request.reference}`);
  parts.push(`label=${encodeURIComponent(request.label)}`);
  if (request.message !== null) {
    parts.push(`message=${encodeURIComponent(request.message)}`);
  }
  return `solana:${request.recipientWallet}?${parts.join("&")}`;
}

/**
 * Decodes a scanned or pasted Solana Pay transfer request. Anything Payblo
 * cannot pay exactly as written is refused rather than adapted: transaction
 * requests (`solana:https://...`), native SOL transfers, memos, unknown
 * parameters, repeated parameters and mints that are not a settlement asset.
 *
 * Inputs:
 *   url - Untrusted text from a QR code, link or clipboard.
 *
 * Returns:
 *   The transfer request, with the cluster derived from the mint.
 *
 * Errors:
 *   V2ValidationError - With path `url` and a reason the UI can show.
 */
export function parseSolanaPayUrl(url: string): ParsedTransferRequest {
  if (typeof url !== "string" || url.length > 2048 || !url.startsWith("solana:")) {
    throw new V2ValidationError("url", "is not a Solana Pay link");
  }
  const body = url.slice("solana:".length);
  const queryStart = body.indexOf("?");
  const target = queryStart === -1 ? body : body.slice(0, queryStart);
  const query = queryStart === -1 ? "" : body.slice(queryStart + 1);

  if (/^https?(:|%3A)/i.test(target)) {
    throw new V2ValidationError("url", "is a transaction request, which Payblo does not execute");
  }
  const recipient = parseSolanaAddress(target, "url");

  const params = new URLSearchParams(query);
  const allowed = new Set(["amount", "spl-token", "reference", "label", "message", "memo"]);
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.has(key)) {
      throw new V2ValidationError("url", `has an unsupported parameter: ${key.slice(0, 32)}`);
    }
    if (key !== "reference" && seen.has(key)) {
      throw new V2ValidationError("url", `repeats the ${key} parameter`);
    }
    seen.add(key);
  }
  if (params.has("memo")) {
    throw new V2ValidationError("url", "carries a memo, which Payblo does not attach to payments");
  }
  const mintText = params.get("spl-token");
  if (mintText === null) {
    throw new V2ValidationError("url", "requests native SOL; only stablecoin requests are supported");
  }
  const mint = parseSolanaAddress(mintText, "url");
  const cluster = clusterOfSettlementMint(mint);
  const asset = cluster === null ? null : settlementAssetFor(cluster, mint);
  if (cluster === null || asset === null) {
    throw new V2ValidationError("url", "requests a token Payblo does not settle in");
  }

  const amountText = params.get("amount");
  const amountAtomic = amountText === null ? null : decimalToAtomic(amountText, asset.decimals, "url");

  const references = params.getAll("reference").map((reference) => parseSolanaAddress(reference, "url"));
  if (references.length > MAX_URL_REFERENCES) {
    throw new V2ValidationError("url", `has more than ${MAX_URL_REFERENCES} references`);
  }
  if (new Set(references).size !== references.length) {
    throw new V2ValidationError("url", "repeats a reference");
  }

  return {
    recipient,
    cluster,
    asset,
    amountAtomic,
    references,
    label: readUrlText(params.get("label"), 64),
    message: readUrlText(params.get("message"), 140),
  };
}

/**
 * Validates a free-text URL parameter for display.
 *
 * Inputs:
 *   value - Decoded parameter, or null when absent.
 *   maxLength - Longest accepted length.
 *
 * Returns:
 *   The text, or null when absent.
 *
 * Errors:
 *   V2ValidationError - If too long or holding control characters.
 */
function readUrlText(value: string | null, maxLength: number): string | null {
  if (value === null) {
    return null;
  }
  return readString({ value }, "value", "url", { maxLength, minLength: 0 }) || null;
}


// ---------------------------------------------------------------------------
// Payblo checkout links
// ---------------------------------------------------------------------------

/** Path under the web origin that opens the managed checkout for a reference. */
export const CHECKOUT_PATH_PREFIX = "/pay/";

/**
 * Validates a configured web origin for checkout links.
 *
 * Inputs:
 *   origin - Configured origin, such as `https://pay.example.com`.
 *
 * Returns:
 *   The origin, normalised by URL parsing.
 *
 * Errors:
 *   V2ValidationError - If not an https origin (http is accepted only for
 *   localhost) or if it carries a path, query or fragment.
 */
export function parseCheckoutOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new V2ValidationError("checkoutOrigin", "must be an absolute URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.pathname !== "/" || url.search !== "" ||
      url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new V2ValidationError("checkoutOrigin", "must be an https origin with no path");
  }
  return url.origin;
}

/**
 * Builds the Payblo-managed HTTPS checkout link a QR code encodes.
 *
 * Inputs:
 *   origin - Configured web origin.
 *   reference - Request reference.
 *
 * Returns:
 *   `<origin>/pay/<reference>`.
 *
 * Errors:
 *   V2ValidationError - If the origin is not acceptable.
 */
export function buildCheckoutUrl(origin: string, reference: SolanaAddress): string {
  return `${parseCheckoutOrigin(origin)}${CHECKOUT_PATH_PREFIX}${reference}`;
}

/** A scanned or pasted link, classified. */
export type ParsedPaymentLink =
  | { kind: "PAYBLO_CHECKOUT"; reference: SolanaAddress }
  | { kind: "SOLANA_PAY"; transfer: ParsedTransferRequest };

/**
 * Classifies a scanned or pasted payment link. A Payblo checkout link is
 * accepted only on the configured origin, so a lookalike domain is never
 * treated as Payblo's.
 *
 * Inputs:
 *   text - Untrusted text from a QR code, link or clipboard.
 *   checkoutOrigin - Configured web origin.
 *
 * Returns:
 *   The checkout reference, or the decoded Solana Pay transfer request.
 *
 * Errors:
 *   V2ValidationError - With path `url`, if the text is neither.
 */
export function parsePaymentLink(text: string, checkoutOrigin: string): ParsedPaymentLink {
  if (typeof text !== "string" || text.length > 2048) {
    throw new V2ValidationError("url", "is not a payment link");
  }
  if (text.startsWith("solana:")) {
    return { kind: "SOLANA_PAY", transfer: parseSolanaPayUrl(text) };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new V2ValidationError("url", "is not a payment link");
  }
  if (url.origin !== parseCheckoutOrigin(checkoutOrigin) || !url.pathname.startsWith(CHECKOUT_PATH_PREFIX) ||
      url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new V2ValidationError("url", "is not a Payblo checkout link");
  }
  return { kind: "PAYBLO_CHECKOUT", reference: parseSolanaAddress(url.pathname.slice(CHECKOUT_PATH_PREFIX.length), "url") };
}

/** POST /v2/payment-links/resolve body. */
export type ResolvePaymentLinkRequest = { url: string };

/** POST /v2/payment-links/resolve response. */
export type PaymentLinkResolution = {
  /** PAYBLO_REQUEST when the link is a Payblo checkout link, or a Solana Pay URL whose reference matches a Payblo request. */
  source: "PAYBLO_REQUEST" | "EXTERNAL_SOLANA_PAY";
  cluster: Cluster;
  recipientWallet: SolanaAddress;
  asset: SettlementAsset;
  /** Exact settlement in atomic units, or null when the payer must enter it. */
  amountAtomic: AtomicAmount | null;
  amountEditable: boolean;
  label: string | null;
  message: string | null;
  /** Solana Pay references copied from an external URL. Empty for a Payblo request. */
  externalReferences: SolanaAddress[];
  /** Present when source is PAYBLO_REQUEST. */
  request: {
    reference: SolanaAddress;
    purpose: RequestPurpose;
    usage: RequestUsage;
    state: PaymentRequestState;
    payment: MerchantPaymentStatus;
    statusVersion: number;
    expiresAt: IsoTimestamp | null;
    pricing: PublicRequestStatus["pricing"];
  } | null;
};

/**
 * Parses the resolve body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
export function parseResolvePaymentLinkRequest(value: unknown): ResolvePaymentLinkRequest {
  const body = readObject(value, "", ["url"]);
  return { url: readString(body, "url", "", { maxLength: 2048 }) };
}

// ---------------------------------------------------------------------------
// Merchant status derivation
// ---------------------------------------------------------------------------

/** Facts the merchant status is derived from. All come from stored, verified records. */
export type MerchantStatusInput = {
  usage: RequestUsage;
  requestState: PaymentRequestState;
  /**
   * SINGLE_USE: the ACTIVE or SETTLED reservation, or when there is none the
   * most recently released one, with its current attempt state. Null when
   * the request was never reserved.
   */
  reservation: { state: ReservationState; attemptState: TransactionState | null; releaseReason: ReleaseReason | null } | null;
  /** REUSABLE: state of the newest attempt that was ever signed or seen on chain, or null. */
  latestSignedAttemptState: TransactionState | null;
  /** True when a transfer with this reference landed with a different amount and is not yet resolved. */
  unresolvedAmountMismatch: boolean;
  /** True when an exact-amount or unclassifiable transfer with this reference arrived outside the checkout and is not yet resolved. */
  unresolvedExternalTransfer?: boolean;
};

/**
 * Derives the authoritative merchant payment status and whether collecting
 * another payment is safe. Abandoned and never-signed attempts never
 * determine the status; neither does any client-side signal.
 *
 * Inputs:
 *   input - Stored facts.
 *
 * Returns:
 *   payment - The status to show.
 *   collection - Whether asking for another payment is safe, and why.
 *
 * Errors: None.
 */
export function deriveMerchantPaymentStatus(input: MerchantStatusInput): { payment: MerchantPaymentStatus; collection: CollectionSafety } {
  const unsafe = (payment: MerchantPaymentStatus, reason: CollectionReason) => ({ payment, collection: { safeToCollectAnother: false, reason } });
  const safe = (payment: MerchantPaymentStatus, reason: CollectionReason) => ({ payment, collection: { safeToCollectAnother: true, reason } });

  if (input.requestState === "PAID" || input.reservation?.state === "SETTLED") {
    return unsafe("FINALIZED", "ALREADY_PAID");
  }
  const live = input.usage === "SINGLE_USE"
    ? (input.reservation?.state === "ACTIVE" ? input.reservation.attemptState ?? "REQUIRES_REVIEW" : null)
    : input.latestSignedAttemptState;
  if (live !== null) {
    switch (live) {
      case "PREPARED":
        return unsafe("RESERVED", "PAYMENT_IN_PROGRESS");
      case "SIGNED":
      case "SUBMITTED":
      case "UNKNOWN":
        return unsafe("PROCESSING", "PAYMENT_IN_PROGRESS");
      case "CONFIRMED":
        return unsafe("CONFIRMED", "CONFIRMED_AWAITING_FINALITY");
      case "FINALIZED":
        return unsafe("FINALIZED", "ALREADY_PAID");
      case "FAILED":
        if (input.usage === "REUSABLE" && !input.unresolvedAmountMismatch) {
          return safe("FAILED", "VERIFIED_FAILURE");
        }
        break;
      case "DROPPED":
      case "ABANDONED":
        if (input.usage === "REUSABLE" && !input.unresolvedAmountMismatch) {
          return safe("NONE", "PREVIOUS_ATTEMPTS_CANNOT_LAND");
        }
        break;
      case "REQUIRES_REVIEW":
        break;
    }
    if (input.usage === "SINGLE_USE" || live === "REQUIRES_REVIEW") {
      return unsafe("VERIFICATION_PENDING", "VERIFICATION_PENDING");
    }
  }
  if (input.unresolvedAmountMismatch) {
    return unsafe("AMOUNT_MISMATCH", "AMOUNT_MISMATCH_UNRESOLVED");
  }
  if (input.unresolvedExternalTransfer === true) {
    // Funds may already have reached the merchant outside the checkout: never ask for them again until resolved.
    return unsafe("VERIFICATION_PENDING", "EXTERNAL_TRANSFER_UNRESOLVED");
  }
  if (input.reservation?.state === "RELEASED") {
    return input.reservation.releaseReason === "VERIFIED_FAILURE"
      ? safe("FAILED", "VERIFIED_FAILURE")
      : safe("NONE", "PREVIOUS_ATTEMPTS_CANNOT_LAND");
  }
  return safe("NONE", "NO_PAYMENT");
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

/**
 * Parses a settlement asset in a response and checks it is a known
 * settlement asset of the cluster, with matching decimals and program.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   cluster - Cluster of the enclosing record.
 *
 * Returns:
 *   The asset.
 *
 * Errors:
 *   V2ValidationError - If malformed or not this cluster's settlement asset.
 */
export function parseSettlementAssetResponse(value: unknown, path: string, cluster: Cluster): SettlementAsset {
  const object = readResponseObject(value, path);
  const mint = readField(object, "mint", path, parseSolanaAddress);
  const known = settlementAssetFor(cluster, mint);
  if (known === null || object["decimals"] !== known.decimals || object["symbol"] !== known.symbol ||
      object["tokenProgram"] !== known.tokenProgram) {
    throw new V2ValidationError(path, "is not this cluster's settlement asset");
  }
  return known;
}

/**
 * Parses the public pricing summary.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The summary.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
function parsePublicPricing(value: unknown, path: string): NonNullable<PublicRequestStatus["pricing"]> {
  const object = readResponseObject(value, path);
  return {
    currency: readField(object, "currency", path, (v, p) => parseEnumValue(v, p, ["USD"] as const)),
    amountMinor: readField(object, "amountMinor", path, (v, p) => parseAtomicAmount(v, p)),
    convention: readField(object, "convention", path, (v, p) => parseEnumValue(v, p, [NOMINAL_USD_CONVENTION] as const)),
  };
}

/**
 * Validates GET /v2/payment-requests/by-reference/:reference/status, and the
 * body of each `request.updated` event.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The status.
 *
 * Errors:
 *   V2ValidationError - If a field is missing or malformed, or the payment
 *   status contradicts the request state.
 */
export function parsePublicRequestStatus(value: unknown): PublicRequestStatus {
  const o = readResponseObject(value, "");
  const state = readField(o, "state", "", (v, p) => parseEnumValue(v, p, PAYMENT_REQUEST_STATES));
  const payment = readField(o, "payment", "", (v, p) => parseEnumValue(v, p, MERCHANT_PAYMENT_STATUSES));
  if (state === "PAID" && payment !== "FINALIZED") {
    throw new V2ValidationError("payment", "must be FINALIZED for a PAID request");
  }
  const asset = readField(o, "asset", "", readResponseObject);
  return {
    reference: readField(o, "reference", "", parseSolanaAddress),
    cluster: readField(o, "cluster", "", (v, p) => parseEnumValue(v, p, CLUSTERS)),
    purpose: readField(o, "purpose", "", (v, p) => parseEnumValue(v, p, Object.values(RequestPurpose))),
    usage: readField(o, "usage", "", (v, p) => parseEnumValue(v, p, Object.values(RequestUsage))),
    state,
    payment,
    safeToCollectAnother: readField(o, "safeToCollectAnother", "", parseBooleanValue),
    statusVersion: readField(o, "statusVersion", "", (v, p) => parseIntegerValue(v, p, 1)),
    asset: {
      symbol: readField(asset, "symbol", "asset", (v, p) => parseText(v, p, 16)),
      decimals: readField(asset, "decimals", "asset", (v, p) => parseIntegerValue(v, p)),
    },
    amountAtomic: readNullable(o, "amountAtomic", "", (v, p) => parseAtomicAmount(v, p)),
    pricing: readNullable(o, "pricing", "", parsePublicPricing),
    label: readField(o, "label", "", (v, p) => parseText(v, p, 64)),
    expiresAt: readNullable(o, "expiresAt", "", parseIsoTimestamp),
    updatedAt: readField(o, "updatedAt", "", parseIsoTimestamp),
    settlement: parsePublicSettlementSummary(o["settlement"]),
  };
}

/**
 * Validates POST /v2/payment-links/resolve. The client must show these
 * values, not what it decoded from the QR code itself.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The resolution.
 *
 * Errors:
 *   V2ValidationError - If malformed, the asset is not the cluster's
 *   settlement asset, or a Payblo request's fields are inconsistent.
 */
export function parsePaymentLinkResolution(value: unknown): PaymentLinkResolution {
  const o = readResponseObject(value, "");
  const source = readField(o, "source", "", (v, p) => parseEnumValue(v, p, ["PAYBLO_REQUEST", "EXTERNAL_SOLANA_PAY"] as const));
  const cluster = readField(o, "cluster", "", (v, p) => parseEnumValue(v, p, CLUSTERS));
  const request = readNullable(o, "request", "", (v, p) => {
    const r: JsonObject = readResponseObject(v, p);
    return {
      reference: readField(r, "reference", p, parseSolanaAddress),
      purpose: readField(r, "purpose", p, (x, q) => parseEnumValue(x, q, Object.values(RequestPurpose))),
      usage: readField(r, "usage", p, (x, q) => parseEnumValue(x, q, Object.values(RequestUsage))),
      state: readField(r, "state", p, (x, q) => parseEnumValue(x, q, PAYMENT_REQUEST_STATES)),
      payment: readField(r, "payment", p, (x, q) => parseEnumValue(x, q, MERCHANT_PAYMENT_STATUSES)),
      statusVersion: readField(r, "statusVersion", p, (x, q) => parseIntegerValue(x, q, 1)),
      expiresAt: readNullable(r, "expiresAt", p, parseIsoTimestamp),
      pricing: readNullable(r, "pricing", p, parsePublicPricing),
    };
  });
  if ((source === "PAYBLO_REQUEST") !== (request !== null)) {
    throw new V2ValidationError("request", "must be present exactly when source is PAYBLO_REQUEST");
  }
  const amountAtomic = readNullable(o, "amountAtomic", "", (v, p) => parseAtomicAmount(v, p));
  const amountEditable = readField(o, "amountEditable", "", parseBooleanValue);
  if (amountEditable !== (amountAtomic === null)) {
    throw new V2ValidationError("amountEditable", "must be true exactly when amountAtomic is null");
  }
  return {
    source,
    cluster,
    recipientWallet: readField(o, "recipientWallet", "", parseSolanaAddress),
    asset: readField(o, "asset", "", (v, p) => parseSettlementAssetResponse(v, p, cluster)),
    amountAtomic,
    amountEditable,
    label: readNullable(o, "label", "", (v, p) => parseText(v, p, 64)),
    message: readNullable(o, "message", "", (v, p) => parseText(v, p, 140)),
    externalReferences: readField(o, "externalReferences", "", (v, p) =>
      readResponseArray(v, p, MAX_URL_REFERENCES, parseSolanaAddress)),
    request,
  };
}

/**
 * Validates one attempt row of a reconciliation view.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The attempt.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
function parseReconciledAttempt(value: unknown, path: string): ReconciledAttempt {
  const o = readResponseObject(value, path);
  const reservation = readField(o, "reservation", path, readResponseObject);
  const rpath = `${path}.reservation`;
  return {
    intentId: readField(o, "intentId", path, parseUuid),
    attemptId: readField(o, "attemptId", path, parseUuid),
    payerWallet: readField(o, "payerWallet", path, parseSolanaAddress),
    intentState: readField(o, "intentState", path, (v, p) => parseText(v, p, 32)) as IntentState,
    attemptState: readField(o, "attemptState", path, (v, p) => parseText(v, p, 32)) as TransactionState,
    reservation: {
      reservationId: readField(reservation, "reservationId", rpath, parseUuid),
      state: readField(reservation, "state", rpath, (v, p) => parseEnumValue(v, p, Object.values(ReservationState))),
      releaseReason: readNullable(reservation, "releaseReason", rpath, (v, p) => parseEnumValue(v, p, Object.values(ReleaseReason))),
    },
    signature: readNullable(o, "signature", path, parseTransactionSignature),
    receiptId: readNullable(o, "receiptId", path, parseUuid),
    amountReceivedAtomic: readNullable(o, "amountReceivedAtomic", path, (v, p) => parseAtomicAmount(v, p)),
    confirmedAt: readNullable(o, "confirmedAt", path, parseIsoTimestamp),
    finalizedAt: readNullable(o, "finalizedAt", path, parseIsoTimestamp),
    failureCode: readNullable(o, "failureCode", path, (v, p) => parseText(v, p, 64)),
    createdAt: readField(o, "createdAt", path, parseIsoTimestamp),
  };
}

/**
 * Validates the merchant-critical parts of GET
 * /v2/payment-requests/:requestId/reconciliation: the request's status
 * fields, the authoritative attempt and the observed transfers.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The status facts the merchant UI may act on.
 *
 * Errors:
 *   V2ValidationError - If malformed or self-contradictory.
 */
export function parseMerchantReconciliation(value: unknown): {
  status: PublicRequestStatus;
  collection: CollectionSafety;
  authoritativeAttempt: ReconciledAttempt | null;
  attempts: ReconciledAttempt[];
  observedTransfers: ObservedTransfer[];
} {
  const o = readResponseObject(value, "");
  const request = readField(o, "request", "", readResponseObject);
  const collectionObject = readField(request, "collection", "request", readResponseObject);
  const collection: CollectionSafety = {
    safeToCollectAnother: readField(collectionObject, "safeToCollectAnother", "request.collection", parseBooleanValue),
    reason: readField(collectionObject, "reason", "request.collection", (v, p) => parseEnumValue(v, p, Object.values(CollectionReason))),
  };
  const pricing = readNullable(request, "pricing", "request", readResponseObject);
  const status = parsePublicRequestStatus({
    ...request,
    safeToCollectAnother: collection.safeToCollectAnother,
    pricing: pricing === null ? null : { currency: pricing["currency"], amountMinor: pricing["amountMinor"], convention: pricing["convention"] },
  });
  const authoritativeAttempt = readNullable(o, "authoritativeAttempt", "", parseReconciledAttempt);
  if ((status.payment === "NONE" || status.payment === "FAILED") && authoritativeAttempt !== null &&
      authoritativeAttempt.reservation.state === "ACTIVE") {
    throw new V2ValidationError("authoritativeAttempt", "an active reservation cannot coexist with payment NONE or FAILED");
  }
  if (collection.safeToCollectAnother && !["NONE", "FAILED"].includes(status.payment)) {
    throw new V2ValidationError("request.collection", "collecting again is never safe while a payment is open or settled");
  }
  return {
    status,
    collection,
    authoritativeAttempt,
    attempts: readField(o, "attempts", "", (v, p) => readResponseArray(v, p, 50, parseReconciledAttempt)),
    observedTransfers: readField(o, "observedTransfers", "", (v, p) =>
      readResponseArray(v, p, 50, (item, itemPath) => {
        const t = readResponseObject(item, itemPath);
        const classification = readField(t, "classification", itemPath, (x, q) => parseEnumValue(x, q, OBSERVED_TRANSFER_CLASSIFICATIONS));
        // NEEDS_REVIEW is a transfer that carried the reference but credited the merchant nothing: exactly zero. Every other class credited something.
        const amountAtomic = readField(t, "amountAtomic", itemPath, (x, q) => parseAtomicAmount(x, q, { allowZero: classification === "NEEDS_REVIEW" }));
        if (classification === "NEEDS_REVIEW" && amountAtomic !== "0") {
          throw new V2ValidationError(`${itemPath}.amountAtomic`, "must be 0 for NEEDS_REVIEW");
        }
        return {
          signature: readField(t, "signature", itemPath, parseTransactionSignature),
          classification,
          mint: readField(t, "mint", itemPath, parseSolanaAddress),
          amountAtomic,
          commitment: readField(t, "commitment", itemPath, (x, q) => parseEnumValue(x, q, ["confirmed", "finalized"] as const)),
          slot: readField(t, "slot", itemPath, (x, q) => parseAtomicAmount(x, q, { allowZero: true })),
          observedAt: readField(t, "observedAt", itemPath, parseIsoTimestamp),
          resolvedAt: readNullable(t, "resolvedAt", itemPath, parseIsoTimestamp),
        };
      })),
  };
}
