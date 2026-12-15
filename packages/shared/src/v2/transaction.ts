import {
  type AtomicAmount,
  type IsoTimestamp,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  parseAtomicAmount,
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
  readResponseArray,
  readResponseObject,
} from "./codec.ts";
import { type LamportLiabilities, parseLamportLiabilities } from "./economics.ts";
import { CLUSTERS, type Cluster } from "./network.ts";
import {
  type ConfirmationView,
  type CustomerDebitView,
  type FeePayerView,
  type PaymentIntentView,
  type TokenAmountView,
  parseConfirmationView,
  parsePaymentIntentView,
  parseFeePayerView,
  parseIntentTokenAmount,
} from "./payment-intent.ts";
import { FundingRoute } from "./quote.ts";
import { TransactionState } from "./state-machine.ts";
import { LEND_DISCLOSURE, type LendTerms, parseLendTerms } from "./lending.ts";

/** Largest serialized Solana transaction (one IPv6 MTU packet), in bytes. */
export const MAX_TRANSACTION_BYTES = 1232;

/** POST /v2/payment-intents/:intentId/prepare body. Requires an Idempotency-Key header. */
export type PrepareRequest = {
  quoteId: Uuid;
  /** Must equal the session wallet. Repeated so a stale tab cannot prepare for another wallet. */
  payerWallet: SolanaAddress;
  /**
   * M6.2.5: the customer's explicit acceptance of a conversion whose price protection decision is ACCEPTANCE_REQUIRED.
   * It must repeat the quote's worst-case adverse deviation exactly, so an acceptance can never cover other terms.
   * Omitted (null) otherwise.
   */
  acceptPriceDeviation?: { worstCaseAdverseBps: number } | null;
};

/**
 * The exact executable terms of a prepared transaction, restated from the
 * server's records and from the decoded message. Nothing here is an
 * estimate except the conversion's expected output and surplus, which are
 * labelled as such.
 */
export type ExecutionTerms = {
  route: FundingRoute;
  /** Exact funding input debited from the customer. For SOL funding this is the swap input only. */
  fundingInput: TokenAmountView;
  /** Exact amount the merchant receives, in the settlement asset. */
  settlement: TokenAmountView;
  /** Present for a conversion. Surplus above the payment stays with the customer. */
  conversion: {
    expectedOutputAtomic: AtomicAmount;
    /** Enforced by the swap instruction in this exact message. */
    minimumOutputAtomic: AtomicAmount;
    expectedSurplusAtomic: AtomicAmount;
    minimumSurplusAtomic: AtomicAmount;
    surplusRecipient: "CUSTOMER";
    slippageBps: number;
  } | null;
  /** Present exactly for borrow-to-spend: the loan this message opens or extends. */
  borrow?: LendTerms | null;
  /** The fee payer this message actually names. */
  feePayer: FeePayerView;
  /** Lamports the customer can lose besides the SOL principal (fees and rent). */
  lamportLiabilities: LamportLiabilities;
  /** SOL principal for SOL funding, "0" otherwise. Separate from lamportLiabilities. */
  fundingLamports: AtomicAmount;
  /** fundingLamports + lamportLiabilities.totalLamports. */
  customerLamportsRequired: AtomicAmount;
  /** Most Payblo's fee payer can spend. "0" when the customer pays. */
  paybloMaxFeeLamports: AtomicAmount;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: AtomicAmount;
};

/** When the prepared transaction can execute, and whether anyone but Payblo could broadcast it. */
export type ExecutionValidity = {
  recentBlockhash: string;
  /** Block height after which the transaction can never land. Authoritative. */
  lastValidBlockHeight: AtomicAmount;
  /** Wall-clock estimate of lastValidBlockHeight. Advisory only: never infer non-payment from it. */
  estimatedExpiresAt: IsoTimestamp;
  /** The quote's own deadline. Prepare never issues a transaction for an expired quote. */
  quoteExpiresAt: IsoTimestamp;
  /** True when the customer pays the fee, so their signature alone makes the transaction valid. */
  independentlyBroadcastable: boolean;
};

/**
 * What the customer is about to sign, restated from the server's own records.
 * The review screen shows these values, not earlier client state.
 */
export type TransactionReview = {
  recipientWallet: SolanaAddress;
  recipientTokenAccount: SolanaAddress;
  /** Actual settlement asset and the exact amount the recipient receives. */
  settlement: TokenAmountView;
  /** Exact amount taken from the customer, in the funding asset. */
  customerDebit: TokenAmountView & { bound: "EXACT" };
  feePayer: FeePayerView;
  /** Lamports the customer's wallet pays in network fees: zero when Payblo pays. */
  customerNetworkFeeLamports: AtomicAmount;
  /** Present for a conversion. Surplus above the payment stays with the customer. */
  conversion: {
    expectedSurplusAtomic: AtomicAmount;
    minimumSurplusAtomic: AtomicAmount;
    surplusRecipient: "CUSTOMER";
  } | null;
  /** Present exactly for borrow-to-spend: debt, collateral, liquidation price and the disclosure the wallet must show. */
  borrow?: { maxDebtAtomic: AtomicAmount; collateralAtomic: AtomicAmount; liquidationSolUsdMicros: AtomicAmount; disclosure: string } | null;
  references: SolanaAddress[];
};

/** POST /v2/payment-intents/:intentId/prepare response. */
export type PreparedTransactionView = {
  /** Attempt id. */
  preparedTransactionId: Uuid;
  attemptNumber: number;
  intentId: Uuid;
  /** Intent version after preparation. */
  intentVersion: number;
  quoteId: Uuid;
  cluster: Cluster;
  /** Base64 serialized versioned transaction with empty signature slots. */
  transaction: string;
  /** Lowercase hex SHA-256 of the serialized message. The signed bytes must carry exactly this message. */
  messageSha256: string;
  feePayer: FeePayerView;
  /**
   * Every signer, in signing order. The wallet signs the CUSTOMER slot
   * only. When Payblo pays the fee, its PAYBLO slot is signed last, by the
   * server at submit, after every check has passed.
   */
  signers: { address: SolanaAddress; role: "CUSTOMER" | "PAYBLO"; signedBy: "WALLET" | "SERVER_AT_SUBMIT" }[];
  validity: ExecutionValidity;
  /** Pre-authorisation simulation of the exact message, without signatures. */
  simulation: { unitsConsumed: number; slot: AtomicAmount; signaturesVerified: false };
  terms: ExecutionTerms;
  review: TransactionReview;
};

/** POST /v2/payment-intents/:intentId/submit body. Requires an Idempotency-Key header. */
export type SubmitRequest = {
  preparedTransactionId: Uuid;
  /** Base64 serialized transaction as returned by the wallet's signTransaction. */
  signedTransaction: string;
};

/** POST /v2/payment-intents/:intentId/submit response (202). */
export type SubmitResponse = {
  intentId: Uuid;
  preparedTransactionId: Uuid;
  /** The transaction id: the first (fee payer's) signature. Recorded before broadcast. */
  signature: TransactionSignature;
  /** SIGNED or SUBMITTED. Neither is a confirmation. */
  state: TransactionState;
  /** Intent version after the signed bytes were recorded. */
  intentVersion: number;
};

/** A named check performed on the landed transaction. */
export type ReceiptCheck = {
  name:
    | "CLUSTER_GENESIS"
    | "TRANSACTION_SUCCEEDED"
    | "SIGNATURE_MATCHES_RECORD"
    | "MESSAGE_MATCHES_PREPARED"
    | "RECIPIENT_TOKEN_ACCOUNT"
    | "MINT"
    | "AMOUNT_RECEIVED"
    | "REFERENCES_PRESENT"
    | "DEBIT_EXACT"
    | "FEE_PAYER_MATCHES";
  passed: boolean;
};

export const RECEIPT_CHECK_NAMES: readonly ReceiptCheck["name"][] = [
  "CLUSTER_GENESIS", "TRANSACTION_SUCCEEDED", "SIGNATURE_MATCHES_RECORD", "MESSAGE_MATCHES_PREPARED",
  "RECIPIENT_TOKEN_ACCOUNT", "MINT", "AMOUNT_RECEIVED", "REFERENCES_PRESENT", "DEBIT_EXACT", "FEE_PAYER_MATCHES",
];

/**
 * A verified receipt for one attempt at one commitment level. Receipts are
 * never edited: finality writes a new FINALIZED receipt that supersedes the
 * confirmed one, and a confirmation that disappears marks its receipt
 * INVALIDATED. Exactly one receipt per intent is ACTIVE at a time, or none.
 */
export type VerifiedReceipt = {
  receiptId: Uuid;
  intentId: Uuid;
  /** The attempt (prepared transaction) this receipt verifies. */
  attemptId: Uuid;
  cluster: Cluster;
  status: "ACTIVE" | "SUPERSEDED" | "INVALIDATED";
  /** The receipt that replaced this one, for SUPERSEDED. */
  supersededBy: Uuid | null;
  invalidation: { reason: "NOT_FOUND_AT_FINALIZED" | "RPC_DISAGREEMENT" | "CHECK_FAILED_AT_FINALIZED"; at: IsoTimestamp } | null;
  commitment: "confirmed" | "finalized";
  signature: TransactionSignature;
  slot: AtomicAmount;
  blockTime: IsoTimestamp | null;
  confirmation: ConfirmationView;
  /** True only for an ACTIVE finalized receipt. */
  complete: boolean;
  /** The fee payer the landed message names, and the fee it actually paid (meta.fee). */
  feePayer: FeePayerView;
  feeLamports: AtomicAmount;
  recipientWallet: SolanaAddress;
  recipientTokenAccount: SolanaAddress;
  /** Settlement asset and amount credited, from the recipient account's balance change. */
  settlement: TokenAmountView;
  /** Customer debit actually observed, from the customer's balance change in the funding asset. */
  customerDebit: CustomerDebitView;
  /** For a conversion: the swap's actual output and the surplus left with the customer. */
  conversion: { actualOutputAtomic: AtomicAmount; surplusToCustomerAtomic: AtomicAmount } | null;
  /** For borrow-to-spend: the position, the collateral deposited and the amount borrowed (the debt also accrues interest). Null otherwise. */
  borrow?: { vaultId: number; positionId: number | null; collateralLamports: AtomicAmount; borrowedAtomic: AtomicAmount } | null;
  references: SolanaAddress[];
  checks: ReceiptCheck[];
};

/** GET /v2/payment-intents/:intentId/receipts response: every receipt of every attempt, newest first. */
export type ReceiptHistory = { intentId: Uuid; items: VerifiedReceipt[] };

/**
 * Parses the prepare body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If a field is missing, unknown or malformed.
 */
export function parsePrepareRequest(value: unknown): PrepareRequest {
  const body = readObject(value, "", ["quoteId", "payerWallet", "acceptPriceDeviation"]);
  const accept = body["acceptPriceDeviation"];
  let acceptPriceDeviation: PrepareRequest["acceptPriceDeviation"] = null;
  if (accept !== undefined && accept !== null) {
    const a = readObject(accept, "acceptPriceDeviation", ["worstCaseAdverseBps"]);
    const bps = a["worstCaseAdverseBps"];
    if (typeof bps !== "number" || !Number.isInteger(bps) || bps < -100_000 || bps > 100_000) {
      throw new V2ValidationError("acceptPriceDeviation.worstCaseAdverseBps", "must be the quote's worst-case adverse deviation in basis points");
    }
    acceptPriceDeviation = { worstCaseAdverseBps: bps };
  }
  return {
    quoteId: parseUuid(body["quoteId"], "quoteId"),
    payerWallet: parseSolanaAddress(body["payerWallet"], "payerWallet"),
    acceptPriceDeviation,
  };
}

/**
 * Parses the submit body and decodes the signed transaction bytes.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request, plus the decoded bytes for the server's byte-for-byte check.
 *
 * Errors:
 *   V2ValidationError - If malformed, not canonical base64, or larger than a
 *   Solana transaction can be.
 */
export function parseSubmitRequest(value: unknown): SubmitRequest & { signedBytes: Uint8Array } {
  const body = readObject(value, "", ["preparedTransactionId", "signedTransaction"]);
  const signedTransaction = body["signedTransaction"];
  const signedBytes = decodeCanonicalBase64(signedTransaction, "signedTransaction");
  if (signedBytes.length === 0 || signedBytes.length > MAX_TRANSACTION_BYTES) {
    throw new V2ValidationError("signedTransaction", `must decode to 1 to ${MAX_TRANSACTION_BYTES} bytes`);
  }
  return {
    preparedTransactionId: parseUuid(body["preparedTransactionId"], "preparedTransactionId"),
    signedTransaction: signedTransaction as string,
    signedBytes,
  };
}

/**
 * Decodes standard padded base64, rejecting any other spelling of the bytes.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The decoded bytes.
 *
 * Errors:
 *   V2ValidationError - If not a string of canonical padded base64.
 */
export function decodeCanonicalBase64(value: unknown, path: string): Uint8Array {
  if (typeof value !== "string" || value.length > 2000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new V2ValidationError(path, "must be padded base64");
  }
  // atob and btoa exist in browsers and Node, so the frontend can share this check.
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  if (btoa(String.fromCharCode(...bytes)) !== value) {
    throw new V2ValidationError(path, "must be canonical base64");
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

const atomicOrZero = (value: unknown, path: string) => parseAtomicAmount(value, path, { allowZero: true });

/**
 * Validates a prepare response and that the review restates the terms: the
 * same recipient amount, the same exact debit, the same fee payer and the
 * same customer fee, and that the wallet is asked to sign only the customer
 * slot while Payblo signs last.
 *
 * Inputs:
 *   value - Parsed JSON.
 *   expectedPayer - The connected wallet. The CUSTOMER signer must be this wallet.
 *
 * Returns:
 *   The prepared transaction.
 *
 * Errors:
 *   V2ValidationError - If malformed or inconsistent.
 */
export function parsePreparedTransactionView(value: unknown, expectedPayer: SolanaAddress): PreparedTransactionView {
  const o = readResponseObject(value, "");
  const validityObject = readField(o, "validity", "", readResponseObject);
  const simulation = readField(o, "simulation", "", readResponseObject);
  const t = readField(o, "terms", "", readResponseObject);
  const r = readField(o, "review", "", readResponseObject);
  const terms: ExecutionTerms = {
    route: readField(t, "route", "terms", (v, p) => parseEnumValue(v, p, Object.values(FundingRoute))),
    fundingInput: readField(t, "fundingInput", "terms", parseIntentTokenAmount),
    settlement: readField(t, "settlement", "terms", parseIntentTokenAmount),
    conversion: readNullable(t, "conversion", "terms", (v, p) => {
      const c = readResponseObject(v, p);
      return {
        expectedOutputAtomic: readField(c, "expectedOutputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        minimumOutputAtomic: readField(c, "minimumOutputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        expectedSurplusAtomic: readField(c, "expectedSurplusAtomic", p, atomicOrZero),
        minimumSurplusAtomic: readField(c, "minimumSurplusAtomic", p, atomicOrZero),
        surplusRecipient: readField(c, "surplusRecipient", p, (x, q) => parseEnumValue(x, q, ["CUSTOMER"] as const)),
        slippageBps: readField(c, "slippageBps", p, (x, q) => parseIntegerValue(x, q)),
      };
    }),
    borrow: t["borrow"] === undefined || t["borrow"] === null ? null : parseLendTerms(t["borrow"], "terms.borrow"),
    feePayer: readField(t, "feePayer", "terms", parseFeePayerView),
    lamportLiabilities: readField(t, "lamportLiabilities", "terms", parseLamportLiabilities),
    fundingLamports: readField(t, "fundingLamports", "terms", atomicOrZero),
    customerLamportsRequired: readField(t, "customerLamportsRequired", "terms", atomicOrZero),
    paybloMaxFeeLamports: readField(t, "paybloMaxFeeLamports", "terms", atomicOrZero),
    computeUnitLimit: readField(t, "computeUnitLimit", "terms", (v, p) => parseIntegerValue(v, p, 1)),
    computeUnitPriceMicroLamports: readField(t, "computeUnitPriceMicroLamports", "terms", atomicOrZero),
  };
  const reviewDebit = readField(r, "customerDebit", "review", readResponseObject);
  const reviewConversion = readNullable(r, "conversion", "review", readResponseObject);
  const review: TransactionReview = {
    recipientWallet: readField(r, "recipientWallet", "review", parseSolanaAddress),
    recipientTokenAccount: readField(r, "recipientTokenAccount", "review", parseSolanaAddress),
    settlement: readField(r, "settlement", "review", parseIntentTokenAmount),
    customerDebit: {
      ...parseIntentTokenAmount(reviewDebit, "review.customerDebit"),
      bound: readField(reviewDebit, "bound", "review.customerDebit", (v, p) => parseEnumValue(v, p, ["EXACT"] as const)),
    },
    feePayer: readField(r, "feePayer", "review", parseFeePayerView),
    customerNetworkFeeLamports: readField(r, "customerNetworkFeeLamports", "review", atomicOrZero),
    conversion: reviewConversion === null ? null : {
      expectedSurplusAtomic: readField(reviewConversion, "expectedSurplusAtomic", "review.conversion", atomicOrZero),
      minimumSurplusAtomic: readField(reviewConversion, "minimumSurplusAtomic", "review.conversion", atomicOrZero),
      surplusRecipient: readField(reviewConversion, "surplusRecipient", "review.conversion", (v, p) => parseEnumValue(v, p, ["CUSTOMER"] as const)),
    },
    borrow: r["borrow"] === undefined || r["borrow"] === null ? null : (() => {
      const b = readResponseObject(r["borrow"], "review.borrow");
      return {
        maxDebtAtomic: readField(b, "maxDebtAtomic", "review.borrow", (x, q) => parseAtomicAmount(x, q)),
        collateralAtomic: readField(b, "collateralAtomic", "review.borrow", (x, q) => parseAtomicAmount(x, q)),
        liquidationSolUsdMicros: readField(b, "liquidationSolUsdMicros", "review.borrow", (x, q) => parseAtomicAmount(x, q)),
        disclosure: readField(b, "disclosure", "review.borrow", (x, q) => parseText(x, q, 1000)),
      };
    })(),
    references: readField(r, "references", "review", (v, p) => readResponseArray(v, p, 5, parseSolanaAddress)),
  };
  const feePayer = readField(o, "feePayer", "", parseFeePayerView);
  const signers = readField(o, "signers", "", (v, p) => readResponseArray(v, p, 2, (item, q) => {
    const s = readResponseObject(item, q);
    return {
      address: readField(s, "address", q, parseSolanaAddress),
      role: readField(s, "role", q, (x, y) => parseEnumValue(x, y, ["CUSTOMER", "PAYBLO"] as const)),
      signedBy: readField(s, "signedBy", q, (x, y) => parseEnumValue(x, y, ["WALLET", "SERVER_AT_SUBMIT"] as const)),
    };
  }));
  const validity: ExecutionValidity = {
    recentBlockhash: readField(validityObject, "recentBlockhash", "validity", (v, p) => parseSolanaAddress(v, p)),
    lastValidBlockHeight: readField(validityObject, "lastValidBlockHeight", "validity", (v, p) => parseAtomicAmount(v, p)),
    estimatedExpiresAt: readField(validityObject, "estimatedExpiresAt", "validity", parseIsoTimestamp),
    quoteExpiresAt: readField(validityObject, "quoteExpiresAt", "validity", parseIsoTimestamp),
    independentlyBroadcastable: readField(validityObject, "independentlyBroadcastable", "validity", parseBooleanValue),
  };

  const sameAmount = (a: TokenAmountView, b: TokenAmountView) =>
    a.mint === b.mint && a.amountAtomic === b.amountAtomic && a.decimals === b.decimals;
  if (!sameAmount(review.settlement, terms.settlement) || !sameAmount(review.customerDebit, terms.fundingInput)) {
    throw new V2ValidationError("review", "must restate the exact settlement and debit of the terms");
  }
  if (feePayer.address !== terms.feePayer.address || feePayer.role !== terms.feePayer.role ||
      review.feePayer.address !== feePayer.address || review.feePayer.role !== feePayer.role) {
    throw new V2ValidationError("feePayer", "must be the same in the view, terms and review");
  }
  const customerFee = BigInt(terms.lamportLiabilities.signatureFeeLamports) + BigInt(terms.lamportLiabilities.priorityFeeLamports);
  if (BigInt(review.customerNetworkFeeLamports) !== customerFee) {
    throw new V2ValidationError("review.customerNetworkFeeLamports", "must equal the customer's signature and priority fees");
  }
  if ((terms.conversion === null) !== (review.conversion === null) || (terms.conversion !== null) !== (terms.route === "JUPITER_V2_EXACT_IN")) {
    throw new V2ValidationError("terms.conversion", "is present exactly for a conversion, in both terms and review");
  }
  const termsBorrow = terms.borrow ?? null;
  const reviewBorrow = review.borrow ?? null;
  if ((termsBorrow === null) !== (reviewBorrow === null) || (termsBorrow !== null) !== (terms.route === "JUPITER_LEND_BORROW") ||
      (termsBorrow !== null && (reviewBorrow!.maxDebtAtomic !== termsBorrow.maxDebtAtomic || reviewBorrow!.collateralAtomic !== termsBorrow.collateralAtomic ||
        reviewBorrow!.liquidationSolUsdMicros !== termsBorrow.liquidationSolUsdMicros || termsBorrow.borrowAtomic !== terms.settlement.amountAtomic ||
        reviewBorrow!.disclosure !== LEND_DISCLOSURE))) {
    throw new V2ValidationError("terms.borrow", "is present exactly for borrowing, restated in the review, and borrows exactly the settlement");
  }
  const customer = signers.filter((signer) => signer.role === "CUSTOMER");
  const payblo = signers.filter((signer) => signer.role === "PAYBLO");
  if (customer.length !== 1 || customer[0]!.address !== expectedPayer || customer[0]!.signedBy !== "WALLET") {
    throw new V2ValidationError("signers", "must ask the connected wallet to sign exactly once");
  }
  if ((feePayer.role === "PAYBLO") !== (payblo.length === 1) ||
      (payblo.length === 1 && (payblo[0]!.address !== feePayer.address || payblo[0]!.signedBy !== "SERVER_AT_SUBMIT" || signers.at(-1)?.role !== "PAYBLO"))) {
    throw new V2ValidationError("signers", "Payblo signs last, at submit, and only when it pays the fee");
  }
  if (feePayer.role === "CUSTOMER" && feePayer.address !== expectedPayer) {
    throw new V2ValidationError("feePayer", "a customer-paid transaction must name the connected wallet as fee payer");
  }
  if (validity.independentlyBroadcastable !== (feePayer.role === "CUSTOMER")) {
    throw new V2ValidationError("validity.independentlyBroadcastable", "is true exactly when the customer pays the fee");
  }
  const messageSha256 = readField(o, "messageSha256", "", (v, p) => parseText(v, p, 64));
  if (!/^[0-9a-f]{64}$/.test(messageSha256)) {
    throw new V2ValidationError("messageSha256", "must be 64 lowercase hex characters");
  }
  const transaction = readField(o, "transaction", "", (v, p) => parseText(v, p, 2000));
  decodeCanonicalBase64(transaction, "transaction");
  if (simulation["signaturesVerified"] !== false) {
    throw new V2ValidationError("simulation.signaturesVerified", "must be false for the pre-authorisation simulation");
  }
  return {
    preparedTransactionId: readField(o, "preparedTransactionId", "", parseUuid),
    attemptNumber: readField(o, "attemptNumber", "", (v, p) => parseIntegerValue(v, p, 1)),
    intentId: readField(o, "intentId", "", parseUuid),
    intentVersion: readField(o, "intentVersion", "", (v, p) => parseIntegerValue(v, p, 1)),
    quoteId: readField(o, "quoteId", "", parseUuid),
    cluster: readField(o, "cluster", "", (v, p) => parseEnumValue(v, p, CLUSTERS)),
    transaction,
    messageSha256,
    feePayer,
    signers,
    validity,
    simulation: {
      unitsConsumed: readField(simulation, "unitsConsumed", "simulation", (v, p) => parseIntegerValue(v, p)),
      slot: readField(simulation, "slot", "simulation", atomicOrZero),
      signaturesVerified: false,
    },
    terms,
    review,
  };
}

/**
 * Validates a submit response.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The response.
 *
 * Errors:
 *   V2ValidationError - If malformed or the state is not SIGNED or SUBMITTED
 *   (or a later chain state, when a retried submit replays after landing).
 */
export function parseSubmitResponse(value: unknown): SubmitResponse {
  const o = readResponseObject(value, "");
  const state = readField(o, "state", "", (v, p) => parseEnumValue(v, p, Object.values(TransactionState)));
  if (state === "PREPARED" || state === "ABANDONED") {
    throw new V2ValidationError("state", "a submitted transaction is at least SIGNED");
  }
  return {
    intentId: readField(o, "intentId", "", parseUuid),
    preparedTransactionId: readField(o, "preparedTransactionId", "", parseUuid),
    signature: readField(o, "signature", "", parseTransactionSignature),
    state,
    intentVersion: readField(o, "intentVersion", "", (v, p) => parseIntegerValue(v, p, 1)),
  };
}

/**
 * Validates a receipt: all checks are listed and passed, the status and
 * commitment agree, and only an ACTIVE finalized receipt is complete.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors. Defaults to the document root.
 *
 * Returns:
 *   The receipt.
 *
 * Errors:
 *   V2ValidationError - If malformed or inconsistent.
 */
export function parseVerifiedReceipt(value: unknown, path = ""): VerifiedReceipt {
  const o = readResponseObject(value, path);
  const at = (key: string) => (path === "" ? key : `${path}.${key}`);
  const debit = readField(o, "customerDebit", path, readResponseObject);
  const receipt: VerifiedReceipt = {
    receiptId: readField(o, "receiptId", path, parseUuid),
    intentId: readField(o, "intentId", path, parseUuid),
    attemptId: readField(o, "attemptId", path, parseUuid),
    cluster: readField(o, "cluster", path, (v, p) => parseEnumValue(v, p, CLUSTERS)),
    status: readField(o, "status", path, (v, p) => parseEnumValue(v, p, ["ACTIVE", "SUPERSEDED", "INVALIDATED"] as const)),
    supersededBy: readNullable(o, "supersededBy", path, parseUuid),
    invalidation: readNullable(o, "invalidation", path, (v, p) => {
      const i = readResponseObject(v, p);
      return {
        reason: readField(i, "reason", p, (x, q) => parseEnumValue(x, q, ["NOT_FOUND_AT_FINALIZED", "RPC_DISAGREEMENT", "CHECK_FAILED_AT_FINALIZED"] as const)),
        at: readField(i, "at", p, parseIsoTimestamp),
      };
    }),
    commitment: readField(o, "commitment", path, (v, p) => parseEnumValue(v, p, ["confirmed", "finalized"] as const)),
    signature: readField(o, "signature", path, parseTransactionSignature),
    slot: readField(o, "slot", path, atomicOrZero),
    blockTime: readNullable(o, "blockTime", path, parseIsoTimestamp),
    confirmation: readField(o, "confirmation", path, parseConfirmationView),
    complete: readField(o, "complete", path, parseBooleanValue),
    feePayer: readField(o, "feePayer", path, parseFeePayerView),
    feeLamports: readField(o, "feeLamports", path, atomicOrZero),
    recipientWallet: readField(o, "recipientWallet", path, parseSolanaAddress),
    recipientTokenAccount: readField(o, "recipientTokenAccount", path, parseSolanaAddress),
    settlement: readField(o, "settlement", path, parseIntentTokenAmount),
    customerDebit: {
      ...parseIntentTokenAmount(debit, at("customerDebit")),
      bound: readField(debit, "bound", at("customerDebit"), (v, p) => parseEnumValue(v, p, ["EXACT"] as const)),
      actualAmountAtomic: readNullable(debit, "actualAmountAtomic", at("customerDebit"), (v, p) => parseAtomicAmount(v, p)),
    },
    conversion: readNullable(o, "conversion", path, (v, p) => {
      const c = readResponseObject(v, p);
      return {
        actualOutputAtomic: readField(c, "actualOutputAtomic", p, (x, q) => parseAtomicAmount(x, q)),
        surplusToCustomerAtomic: readField(c, "surplusToCustomerAtomic", p, atomicOrZero),
      };
    }),
    borrow: o["borrow"] === undefined || o["borrow"] === null ? null : (() => {
      const b = readResponseObject(o["borrow"], `${path}.borrow`);
      return {
        vaultId: readField(b, "vaultId", `${path}.borrow`, (x, q) => parseIntegerValue(x, q, 1)),
        positionId: readNullable(b, "positionId", `${path}.borrow`, (x, q) => parseIntegerValue(x, q, 1)),
        collateralLamports: readField(b, "collateralLamports", `${path}.borrow`, (x, q) => parseAtomicAmount(x, q)),
        borrowedAtomic: readField(b, "borrowedAtomic", `${path}.borrow`, (x, q) => parseAtomicAmount(x, q)),
      };
    })(),
    references: readField(o, "references", path, (v, p) => readResponseArray(v, p, 5, parseSolanaAddress)),
    checks: readField(o, "checks", path, (v, p) => readResponseArray(v, p, 16, (item, q) => {
      const c = readResponseObject(item, q);
      return {
        name: readField(c, "name", q, (x, y) => parseEnumValue(x, y, RECEIPT_CHECK_NAMES)),
        passed: readField(c, "passed", q, parseBooleanValue),
      };
    })),
  };
  const names = new Set(receipt.checks.map((check) => check.name));
  if (names.size !== RECEIPT_CHECK_NAMES.length || receipt.checks.length !== RECEIPT_CHECK_NAMES.length ||
      receipt.checks.some((check) => !check.passed)) {
    throw new V2ValidationError(at("checks"), "must list every check exactly once, all passed");
  }
  if ((receipt.status === "SUPERSEDED") !== (receipt.supersededBy !== null) ||
      (receipt.status === "INVALIDATED") !== (receipt.invalidation !== null)) {
    throw new V2ValidationError(at("status"), "supersededBy and invalidation must match the status");
  }
  if (receipt.complete !== (receipt.status === "ACTIVE" && receipt.commitment === "finalized")) {
    throw new V2ValidationError(at("complete"), "is true exactly for an active finalized receipt");
  }
  if (receipt.customerDebit.actualAmountAtomic !== receipt.customerDebit.amountAtomic) {
    throw new V2ValidationError(at("customerDebit.actualAmountAtomic"), "a verified receipt debits exactly the quoted amount");
  }
  return receipt;
}

/**
 * GET /v2/payment-intents/by-reference/:reference: the signed-in wallet's own
 * payment for a request, for a browser that has no saved checkout. Bound to
 * the session's wallet and cluster and to the reference; another wallet gets
 * 404. `receipt` is the active verified receipt, or null before confirmation.
 */
export type PayerRecoveryView = {
  reference: SolanaAddress;
  intent: PaymentIntentView;
  receipt: VerifiedReceipt | null;
};

/**
 * Validates a payer recovery response.
 *
 * Inputs:
 *   value - Response JSON.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2ValidationError - Malformed, or a receipt for another intent.
 */
export function parsePayerRecoveryView(value: unknown): PayerRecoveryView {
  const o = readResponseObject(value, "");
  const intent = readField(o, "intent", "", (v) => parsePaymentIntentView(v));
  const receipt = readNullable(o, "receipt", "", (v, p) => parseVerifiedReceipt(v, p));
  if (receipt !== null && receipt.intentId !== intent.intentId) throw new V2ValidationError("receipt.intentId", "must be the recovered intent's");
  return { reference: readField(o, "reference", "", parseSolanaAddress), intent, receipt };
}
