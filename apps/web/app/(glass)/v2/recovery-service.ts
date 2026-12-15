import { IntentKind, IntentState, parseAtomicAmount, parseEnumValue, parseIntegerValue, parseIsoTimestamp, parsePaymentIntentView, parsePayerRecoveryView, parseVerifiedReceipt,
  parseSolanaAddress, parseText, parseTransactionSignature, parseUuid, readNullable, readResponseArray, readResponseObject, type PaymentIntentView } from "@payblo/shared/v2";

/** Inputs: value - Core payer history page. Returns: Bound intent views and opaque continuation cursor. Errors: Malformed page or cursor. */
export function readIntentPage(value: unknown) {
  const data = readResponseObject(value, "activity");
  const cursor = data.nextCursor;
  if (cursor !== null && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(cursor))) throw new Error("Invalid activity cursor.");
  return { items: readResponseArray(data.items, "items", 50, readBoundIntent), nextCursor: cursor };
}

const REVIEW_TEXT: Record<string, string> = {
  ENDPOINT_DISAGREEMENT: "Solana verifiers disagree about the transaction.",
  CONFLICTING_EVIDENCE: "Payblo found conflicting evidence about this transaction.",
  TRANSACTION_MISMATCH: "The transaction did not match the approved payment terms.",
  CONFIRMATION_DISAPPEARED: "A previous network confirmation could no longer be verified.",
  SIGNATURE_SEEN_AFTER_CUTOFF: "A transaction appeared after its expected deadline.",
};

/** Inputs: value - Core's committed intent events. Returns: Verified status timeline with safe review wording. Errors: Malformed or unordered events. */
export function readIntentEvents(value: unknown) {
  const data = readResponseObject(value, "history");
  let previous = 0;
  const events = readResponseArray(data.events, "events", 100, (entry, path) => {
    const item = readResponseObject(entry, path);
    const version = parseIntegerValue(item.version, path + ".version", 1);
    if (version <= previous) throw new Error("Unordered activity events.");
    previous = version;
    const status = readResponseObject(item.status, "status");
    const reason = (status.review as { reason?: unknown } | undefined)?.reason;
    return { version, at: parseIsoTimestamp(item.at, "at"), state: parseEnumValue(item.state, "state", Object.values(IntentState)),
      review: typeof reason === "string" && Object.hasOwn(REVIEW_TEXT, reason) ? REVIEW_TEXT[reason] : null };
  });
  return { intentId: parseUuid(data.intentId, "intentId"), events };
}

export const REPAYMENT_STATES = ["PREPARED", "SUBMITTED", "CONFIRMED", "FINALIZED", "FAILED", "EXPIRED"] as const;
const EXPIRY_REASONS = ["BLOCKHASH_EXPIRED_UNSIGNED", "BLOCKHASH_EXPIRED_NOT_LANDED"] as const;

/** Inputs: value - A Core repayment history item. Returns: Operation identity, committed state and safe signature metadata. Errors: Incomplete or inconsistent state. */
export function readRepaymentItem(value: unknown) {
  const item = readResponseObject(value, "repayment");
  const state = parseEnumValue(item.state, "state", REPAYMENT_STATES);
  const signature = readNullable(item, "signature", "", parseTransactionSignature);
  const expiredReason = readNullable(item, "expiredReason", "", (v, p) => parseEnumValue(v, p, EXPIRY_REASONS));
  if ((state === "EXPIRED") !== (expiredReason !== null) ||
      signature === null && state !== "EXPIRED" && state !== "PREPARED") throw new Error("Inconsistent repayment evidence.");
  return {
    operationId: parseUuid(item.operationId, "operationId"), vaultId: parseIntegerValue(item.vaultId, "vaultId", 1),
    positionId: parseIntegerValue(item.positionId, "positionId", 1), state, signature, expiredReason,
    statusVersion: parseIntegerValue(item.statusVersion, "statusVersion", 1), updatedAt: parseIsoTimestamp(item.updatedAt, "updatedAt"),
  };
}

/** Inputs: value - Core's wallet-scoped repayment list. Returns: Recent operations, without raw transaction bytes. Errors: Invalid response. */
export function readRepaymentList(value: unknown) {
  return { items: readResponseArray(readResponseObject(value, "").items, "items", 20, readRepaymentItem) };
}

/** Inputs: intent - Server-owned payment. Returns: A neutral kind label suitable before receipt or payout lookup. Errors: None. */
export function intentKindLabel(intent: BoundIntent) {
  if (intent.kind === "REMITTANCE") return "Bank remittance";
  if (intent.paymentRequest) return intent.paymentRequest.purpose === "MERCHANT" ? "Merchant invoice" : "Payment request";
  return "Wallet transfer";
}

/** Inputs: value - Authenticated received activity page. Returns: Receipt identities and verified display terms. Errors: Malformed page or mismatched direction. */
export function readReceivedActivity(value: unknown) {
  const data = readResponseObject(value, "activity");
  const cursor = data.nextCursor;
  if (cursor !== null && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(cursor))) throw new Error("Invalid activity cursor.");
  const items = readResponseArray(data.items, "items", 50, (entry, path) => {
    const item = readResponseObject(entry, path);
    const counterparty = readResponseObject(item.counterparty, path + ".counterparty");
    const amount = readResponseObject(item.amount, path + ".amount");
    const decimals = parseIntegerValue(amount.decimals, "amount.decimals", 0);
    if (item.direction !== "RECEIVED" || decimals > 18) throw new Error("Unexpected activity direction or token scale.");
    return { intentId: parseUuid(item.intentId, "intentId"), kind: parseEnumValue(item.kind, "kind", Object.values(IntentKind)),
      state: parseEnumValue(item.state, "state", Object.values(IntentState)),
      displayName: readNullable(counterparty, "displayName", "counterparty", (value, field) => parseText(value, field, 64)),
      address: parseSolanaAddress(counterparty.walletAddress, "counterparty.walletAddress"),
      amount: { mint: parseSolanaAddress(amount.mint, "amount.mint"), symbol: parseText(amount.symbol, "amount.symbol", 16),
        decimals,
        amountAtomic: parseAtomicAmount(amount.amountAtomic, "amount.amountAtomic") }, occurredAt: parseIsoTimestamp(item.occurredAt, "occurredAt"),
      receiptId: readNullable(item, "receiptId", "", parseUuid) };
  });
  return { items, nextCursor: cursor };
}

export type BoundIntent = Omit<PaymentIntentView, "paymentRequest"> & {
  paymentRequest: PaymentIntentView["paymentRequest"] | {
    requestId: NonNullable<PaymentIntentView["paymentRequest"]>["requestId"];
    reference: NonNullable<PaymentIntentView["paymentRequest"]>["reference"];
    purpose: "REMITTANCE";
    usage: "SINGLE_USE";
  };
};

/** Inputs: value - Authoritative intent. Returns: A validated payment with Core's remittance purpose preserved. Errors: Unbound terms or malformed state. */
export function readBoundIntent(value: unknown): BoundIntent {
  const raw = readResponseObject(value, "intent");
  if (raw.kind !== "REMITTANCE") return parsePaymentIntentView(raw);
  const request = readResponseObject(raw.paymentRequest, "paymentRequest");
  if (request.purpose !== "REMITTANCE" || request.usage !== "SINGLE_USE") throw new Error("Invalid remittance request.");
  // The shared parser still validates all intent fields. Decode the new read-side discriminator here.
  const common = parsePaymentIntentView({ ...raw, paymentRequest: null });
  if (common.cluster !== "solana-devnet" || common.recipient.source !== "PAYMENT_REQUEST") {
    throw new Error("Invalid sandbox remittance intent.");
  }
  return { ...common, paymentRequest: { requestId: parseUuid(request.requestId, "requestId"),
    reference: parseSolanaAddress(request.reference, "reference"), purpose: "REMITTANCE", usage: "SINGLE_USE" } };
}

/** Inputs: value - Core payer recovery by reference. Returns: The original bound intent and matching active receipt. Errors: Invalid scope or receipt binding. */
export function readBoundPayerRecovery(value: unknown) {
  const raw = readResponseObject(value, "recovery");
  if (readResponseObject(raw.intent, "intent").kind !== "REMITTANCE") return parsePayerRecoveryView(raw);
  const intent = readBoundIntent(raw.intent);
  const receipt = readNullable(raw, "receipt", "", parseVerifiedReceipt);
  if (receipt && receipt.intentId !== intent.intentId) throw new Error("Receipt belongs to another payment.");
  return { intent, receipt, reference: parseSolanaAddress(raw.reference, "reference") };
}
