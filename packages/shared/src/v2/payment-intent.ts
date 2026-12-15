import {
  type AtomicAmount,
  type IsoTimestamp,
  type JsonObject,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  parseAtomicAmount,
  parseSolanaAddress,
  parseUuid,
  readArray,
  readBoolean,
  readEnum,
  readObject,
  readOptional,
  readSmallInteger,
  readString,
  join,
  parseBooleanValue,
  parseEnumValue,
  parseIntegerValue,
  parseIsoTimestamp,
  parseText,
  parseTransactionSignature,
  readField,
  readNullable,
  readResponseArray,
  readResponseObject,
} from "./codec.ts";
import { CLUSTERS, type Cluster, parseCluster, settlementAssetFor } from "./network.ts";
import type { RequestPurpose, RequestUsage } from "./payment-request.ts";
import { IntentState, type PayoutState, TransactionState } from "./state-machine.ts";

/** Time from intent creation to the latest moment it may be signed. */
export const INTENT_TTL_SECONDS = 15 * 60;
/** Highest slippage a user may authorise on a conversion, in basis points. */
export const MAX_SLIPPAGE_BPS = 300;
/** Most funding mints a user may list as eligible for one payment. */
export const MAX_FUNDING_MINTS = 8;

export const IntentKind = { MERCHANT: "MERCHANT", P2P: "P2P", REMITTANCE: "REMITTANCE" } as const;
export type IntentKind = (typeof IntentKind)[keyof typeof IntentKind];

/** Where the recipient came from. The server resolves every kind to an exact wallet. */
export type RecipientSource =
  | { type: "PAYMENT_REQUEST"; reference: SolanaAddress }
  | { type: "SOLANA_PAY_URL"; url: string }
  | { type: "WALLET"; walletAddress: SolanaAddress }
  | { type: "CONTACT"; contactId: Uuid }
  | { type: "FIAT_BENEFICIARY"; beneficiaryId: Uuid };

/** What the recipient must receive. Exactly this amount, never less. */
export type RecipientAmount =
  | { kind: "TOKEN"; mint: SolanaAddress; amountAtomic: AtomicAmount }
  | { kind: "FIAT"; currency: "INR"; amountMinor: AtomicAmount };

/** The user's explicit funding choices for this payment. */
export type FundingPreferences = {
  /** Mints the user allows to be debited. Empty means the settlement asset only. */
  eligibleFundingMints: SolanaAddress[];
  /** Mint to recommend first when it is available and within limits. */
  preferredFundingMint: SolanaAddress | null;
  /** Whether a conversion route may be offered at all. */
  allowConversion: boolean;
  /** Most slippage the user accepts on a conversion, in basis points. */
  maxSlippageBps: number;
};

/** POST /v2/payment-intents body. Requires an Idempotency-Key header. */
export type CreatePaymentIntent = {
  cluster: Cluster;
  kind: IntentKind;
  recipient: RecipientSource;
  /** Null only when the recipient source fixes the amount. */
  recipientAmount: RecipientAmount | null;
  fundingPreferences: FundingPreferences | null;
  /** Private note kept server-side, never on chain. */
  note: string | null;
};

/** A token amount with the metadata needed to display it. */
export type TokenAmountView = {
  mint: SolanaAddress;
  symbol: string;
  decimals: number;
  amountAtomic: AtomicAmount;
};

/** Who pays the network fee, by role and address. */
export type FeePayerView = {
  /** PAYBLO is Payblo's own fee payer, never the merchant. CUSTOMER is the paying wallet. */
  role: "PAYBLO" | "CUSTOMER";
  address: SolanaAddress;
};

/**
 * The customer's debit. Every supported route debits an exact amount, so
 * `bound` is always EXACT. `actualAmountAtomic` is filled from the verified
 * receipt.
 */
export type CustomerDebitView = TokenAmountView & {
  bound: "EXACT";
  actualAmountAtomic: AtomicAmount | null;
};

/**
 * On-chain progress. CONFIRMED means verified at confirmed commitment
 * ("Payment confirmed"); FINALIZED means verified at finalized commitment,
 * and only then is the payment complete.
 */
export type ConfirmationView = {
  level: "NONE" | "CONFIRMED" | "FINALIZED";
  confirmedAt: IsoTimestamp | null;
  finalizedAt: IsoTimestamp | null;
};

/** The intent's current transaction attempt. */
export type AttemptSummary = {
  /** The prepared transaction id. Every attempt keeps its own row, receipts and history. */
  attemptId: Uuid;
  /** 1 for the first attempt of the intent, then 2, 3, ... */
  attemptNumber: number;
  state: TransactionState;
  feePayerRole: "PAYBLO" | "CUSTOMER";
  /**
   * True when the customer's signature alone makes the transaction valid
   * (the customer pays the fee). Such an attempt may be broadcast by the
   * wallet without Payblo, so it blocks any replacement until proven unable
   * to land.
   */
  independentlyBroadcastable: boolean;
  /** Known once Payblo records the signed bytes, or once the attempt is seen on chain. */
  signature: TransactionSignature | null;
  lastValidBlockHeight: AtomicAmount;
  preparedAt: IsoTimestamp;
  signedAt: IsoTimestamp | null;
};

/**
 * What the client should do next. Computed by the server from stored
 * records; the client never infers it from a timer, a closed wallet popup or
 * a missing response.
 */
export const NextAction = {
  /** Request quotes. */
  GET_QUOTES: "GET_QUOTES",
  /** Prepare a transaction from a current quote. */
  PREPARE: "PREPARE",
  /** Ask the wallet to sign currentAttempt and submit it, or resubmit bytes already signed for it. */
  SIGN_AND_SUBMIT: "SIGN_AND_SUBMIT",
  /** An attempt may still land or is being verified. Do not prepare or sign anything. Follow the intent. */
  WAIT: "WAIT",
  /** The intent is finished. */
  NONE: "NONE",
} as const;
export type NextAction = (typeof NextAction)[keyof typeof NextAction];

/** GET /v2/payment-intents/:intentId response. */
export type PaymentIntentView = {
  intentId: Uuid;
  cluster: Cluster;
  kind: IntentKind;
  state: IntentState;
  /** Increases by one on every change. Never decreases. Used by event streams and conditional reads. */
  version: number;
  nextAction: NextAction;
  recipient: {
    walletAddress: SolanaAddress;
    /** Existing token account that receives the settlement asset. */
    tokenAccount: SolanaAddress;
    displayName: string | null;
    source: RecipientSource["type"];
  };
  /** The payment request this intent pays, or null. */
  paymentRequest: { requestId: Uuid; reference: SolanaAddress; purpose: RequestPurpose; usage: RequestUsage } | null;
  /** The actual settlement asset and the exact amount the recipient receives. */
  settlement: TokenAmountView;
  /** Unpredictable per-intent reference carried by the transfer. */
  reference: SolanaAddress;
  /** References copied from the request or URL, also carried by the transfer. */
  externalReferences: SolanaAddress[];
  fundingPreferences: FundingPreferences;
  selectedQuoteId: Uuid | null;
  /** Set when a transaction is prepared. */
  customerDebit: CustomerDebitView | null;
  /** Set when a transaction is prepared. */
  feePayer: FeePayerView | null;
  currentAttempt: AttemptSummary | null;
  confirmation: ConfirmationView;
  /** True only when state is FINALIZED. */
  complete: boolean;
  /** The active receipt. Earlier receipts stay retrievable by attempt. */
  receiptId: Uuid | null;
  payout: { payoutId: Uuid; state: PayoutState; mode: "SANDBOX" | "LIVE" } | null;
  failure: { code: string; message: string } | null;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
};

/**
 * Parses the create-intent body and checks that kind, recipient source and
 * amount agree.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request. Recipients are not yet resolved: the server resolves a
 *   request reference, URL or contact to an exact wallet and re-checks the
 *   amount against it.
 *
 * Errors:
 *   V2ValidationError - If a field is malformed, the kind and source disagree,
 *   or a token amount names a mint that is not a settlement asset on the cluster.
 */
export function parseCreatePaymentIntent(value: unknown): CreatePaymentIntent {
  const body = readObject(value, "", ["cluster", "kind", "recipient", "recipientAmount", "fundingPreferences", "note"]);
  const cluster = parseCluster(body["cluster"], "cluster");
  const kind = readEnum(body, "kind", "", Object.values(IntentKind));
  const recipient = parseRecipientSource(body["recipient"], "recipient");
  const recipientAmount = readOptional(body, "recipientAmount", () =>
    parseRecipientAmount(body["recipientAmount"], "recipientAmount"),
  );

  const allowedSources: Readonly<Record<IntentKind, readonly RecipientSource["type"][]>> = {
    MERCHANT: ["PAYMENT_REQUEST", "SOLANA_PAY_URL"],
    P2P: ["WALLET", "CONTACT", "PAYMENT_REQUEST", "SOLANA_PAY_URL"],
    // PAYMENT_REQUEST: the sender's own remittance request (POST /v2/remittances); the server refuses any other.
    REMITTANCE: ["FIAT_BENEFICIARY", "PAYMENT_REQUEST"],
  };
  if (!allowedSources[kind].includes(recipient.type)) {
    throw new V2ValidationError("recipient.type", `must be one of ${allowedSources[kind].join(", ")} for ${kind}`);
  }

  if (recipientAmount !== null) {
    if (kind === IntentKind.REMITTANCE && recipientAmount.kind !== "FIAT") {
      throw new V2ValidationError("recipientAmount.kind", "must be FIAT for a remittance");
    }
    if (kind !== IntentKind.REMITTANCE && recipientAmount.kind !== "TOKEN") {
      throw new V2ValidationError("recipientAmount.kind", "must be TOKEN for an on-chain payment");
    }
    if (recipientAmount.kind === "TOKEN" && settlementAssetFor(cluster, recipientAmount.mint) === null) {
      throw new V2ValidationError("recipientAmount.mint", "is not a settlement asset on this cluster");
    }
  } else if (recipient.type === "WALLET" || recipient.type === "CONTACT" || recipient.type === "FIAT_BENEFICIARY") {
    throw new V2ValidationError("recipientAmount", "is required for this recipient");
  }

  return {
    cluster,
    kind,
    recipient,
    recipientAmount,
    fundingPreferences: readOptional(body, "fundingPreferences", () =>
      parseFundingPreferences(body["fundingPreferences"], "fundingPreferences"),
    ),
    note: readOptional(body, "note", () => readString(body, "note", "", { maxLength: 140 })),
  };
}

/**
 * Parses a recipient source.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The source.
 *
 * Errors:
 *   V2ValidationError - If the type is unknown or its field is malformed.
 */
function parseRecipientSource(value: unknown, path: string): RecipientSource {
  const probe = readObject(value, path, ["type", "reference", "url", "walletAddress", "contactId", "beneficiaryId"]);
  const type = readEnum(probe, "type", path, ["PAYMENT_REQUEST", "SOLANA_PAY_URL", "WALLET", "CONTACT", "FIAT_BENEFICIARY"]);
  switch (type) {
    case "PAYMENT_REQUEST": {
      const object = readObject(value, path, ["type", "reference"]);
      return { type, reference: parseSolanaAddress(object["reference"], join(path, "reference")) };
    }
    case "SOLANA_PAY_URL": {
      const object = readObject(value, path, ["type", "url"]);
      return { type, url: readString(object, "url", path, { maxLength: 2048, pattern: /^solana:/ }) };
    }
    case "WALLET": {
      const object = readObject(value, path, ["type", "walletAddress"]);
      return { type, walletAddress: parseSolanaAddress(object["walletAddress"], join(path, "walletAddress")) };
    }
    case "CONTACT": {
      const object = readObject(value, path, ["type", "contactId"]);
      return { type, contactId: parseUuid(object["contactId"], join(path, "contactId")) };
    }
    case "FIAT_BENEFICIARY": {
      const object = readObject(value, path, ["type", "beneficiaryId"]);
      return { type, beneficiaryId: parseUuid(object["beneficiaryId"], join(path, "beneficiaryId")) };
    }
  }
}

/**
 * Parses the amount the recipient must receive.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   A token amount in atomic units, or a fiat amount in minor units.
 *
 * Errors:
 *   V2ValidationError - If the kind is unknown or an amount is malformed or zero.
 */
function parseRecipientAmount(value: unknown, path: string): RecipientAmount {
  const probe = readObject(value, path, ["kind", "mint", "amountAtomic", "currency", "amountMinor"]);
  const kind = readEnum(probe, "kind", path, ["TOKEN", "FIAT"]);
  if (kind === "TOKEN") {
    const object = readObject(value, path, ["kind", "mint", "amountAtomic"]);
    return {
      kind,
      mint: parseSolanaAddress(object["mint"], join(path, "mint")),
      amountAtomic: parseAtomicAmount(object["amountAtomic"], join(path, "amountAtomic")),
    };
  }
  const object = readObject(value, path, ["kind", "currency", "amountMinor"]);
  return {
    kind,
    currency: readEnum(object, "currency", path, ["INR"]),
    amountMinor: parseAtomicAmount(object["amountMinor"], join(path, "amountMinor")),
  };
}

/**
 * Parses the user's funding preferences.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The preferences. The preferred mint, when set, must be in the eligible list.
 *
 * Errors:
 *   V2ValidationError - If malformed, duplicated, too many mints, or the
 *   preferred mint is not eligible.
 */
export function parseFundingPreferences(value: unknown, path: string): FundingPreferences {
  const object: JsonObject = readObject(value, path, [
    "eligibleFundingMints", "preferredFundingMint", "allowConversion", "maxSlippageBps",
  ]);
  const eligibleFundingMints = readArray(object, "eligibleFundingMints", path, MAX_FUNDING_MINTS, (mint, mintPath) =>
    parseSolanaAddress(mint, mintPath),
  );
  if (new Set(eligibleFundingMints).size !== eligibleFundingMints.length) {
    throw new V2ValidationError(join(path, "eligibleFundingMints"), "must not repeat a mint");
  }
  const preferredFundingMint = readOptional(object, "preferredFundingMint", () =>
    parseSolanaAddress(object["preferredFundingMint"], join(path, "preferredFundingMint")),
  );
  if (preferredFundingMint !== null && !eligibleFundingMints.includes(preferredFundingMint)) {
    throw new V2ValidationError(join(path, "preferredFundingMint"), "must be one of eligibleFundingMints");
  }
  return {
    eligibleFundingMints,
    preferredFundingMint,
    allowConversion: readBoolean(object, "allowConversion", path),
    maxSlippageBps: readSmallInteger(object, "maxSlippageBps", path, 0, MAX_SLIPPAGE_BPS),
  };
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

/**
 * Validates a token amount view.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The amount.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
export function parseIntentTokenAmount(value: unknown, path: string): TokenAmountView {
  const o = readResponseObject(value, path);
  return {
    mint: readField(o, "mint", path, parseSolanaAddress),
    symbol: readField(o, "symbol", path, (v, p) => parseText(v, p, 16)),
    decimals: readField(o, "decimals", path, (v, p) => parseIntegerValue(v, p)),
    amountAtomic: readField(o, "amountAtomic", path, (v, p) => parseAtomicAmount(v, p)),
  };
}

/**
 * Validates a fee-payer view.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
export function parseFeePayerView(value: unknown, path: string): FeePayerView {
  const o = readResponseObject(value, path);
  return {
    role: readField(o, "role", path, (v, p) => parseEnumValue(v, p, ["PAYBLO", "CUSTOMER"] as const)),
    address: readField(o, "address", path, parseSolanaAddress),
  };
}

/**
 * Validates a confirmation view.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The view.
 *
 * Errors:
 *   V2ValidationError - If malformed or the timestamps disagree with the level.
 */
export function parseConfirmationView(value: unknown, path: string): ConfirmationView {
  const o = readResponseObject(value, path);
  const view: ConfirmationView = {
    level: readField(o, "level", path, (v, p) => parseEnumValue(v, p, ["NONE", "CONFIRMED", "FINALIZED"] as const)),
    confirmedAt: readNullable(o, "confirmedAt", path, parseIsoTimestamp),
    finalizedAt: readNullable(o, "finalizedAt", path, parseIsoTimestamp),
  };
  if ((view.level === "FINALIZED") !== (view.finalizedAt !== null) || (view.level !== "NONE" && view.confirmedAt === null)) {
    throw new V2ValidationError(path, "timestamps must match the confirmation level");
  }
  return view;
}

/**
 * Validates an intent view and the facts the UI relies on: the state and
 * confirmation agree, only FINALIZED is complete, and a receipt exists
 * exactly when the payment is confirmed or finalized.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   The intent.
 *
 * Errors:
 *   V2ValidationError - If malformed or self-contradictory.
 */
export function parsePaymentIntentView(value: unknown): PaymentIntentView {
  const o = readResponseObject(value, "");
  const state = readField(o, "state", "", (v, p) => parseEnumValue(v, p, Object.values(IntentState)));
  const recipient = readField(o, "recipient", "", readResponseObject);
  const view: PaymentIntentView = {
    intentId: readField(o, "intentId", "", parseUuid),
    cluster: readField(o, "cluster", "", (v, p) => parseEnumValue(v, p, CLUSTERS)),
    kind: readField(o, "kind", "", (v, p) => parseEnumValue(v, p, Object.values(IntentKind))),
    state,
    version: readField(o, "version", "", (v, p) => parseIntegerValue(v, p, 1)),
    nextAction: readField(o, "nextAction", "", (v, p) => parseEnumValue(v, p, Object.values(NextAction))),
    recipient: {
      walletAddress: readField(recipient, "walletAddress", "recipient", parseSolanaAddress),
      tokenAccount: readField(recipient, "tokenAccount", "recipient", parseSolanaAddress),
      displayName: readNullable(recipient, "displayName", "recipient", (v, p) => parseText(v, p, 64)),
      source: readField(recipient, "source", "recipient", (v, p) =>
        parseEnumValue(v, p, ["PAYMENT_REQUEST", "SOLANA_PAY_URL", "WALLET", "CONTACT", "FIAT_BENEFICIARY"] as const)),
    },
    paymentRequest: readNullable(o, "paymentRequest", "", (v, p) => {
      const r = readResponseObject(v, p);
      return {
        requestId: readField(r, "requestId", p, parseUuid),
        reference: readField(r, "reference", p, parseSolanaAddress),
        purpose: readField(r, "purpose", p, (x, q) => parseEnumValue(x, q, ["MERCHANT", "PERSONAL"] as const)),
        usage: readField(r, "usage", p, (x, q) => parseEnumValue(x, q, ["SINGLE_USE", "REUSABLE"] as const)),
      };
    }),
    settlement: readField(o, "settlement", "", parseIntentTokenAmount),
    reference: readField(o, "reference", "", parseSolanaAddress),
    externalReferences: readField(o, "externalReferences", "", (v, p) => readResponseArray(v, p, 4, parseSolanaAddress)),
    fundingPreferences: readField(o, "fundingPreferences", "", (v, p) => {
      const f = readResponseObject(v, p);
      return {
        eligibleFundingMints: readField(f, "eligibleFundingMints", p, (x, q) => readResponseArray(x, q, MAX_FUNDING_MINTS, parseSolanaAddress)),
        preferredFundingMint: readNullable(f, "preferredFundingMint", p, parseSolanaAddress),
        allowConversion: readField(f, "allowConversion", p, parseBooleanValue),
        maxSlippageBps: readField(f, "maxSlippageBps", p, (x, q) => parseIntegerValue(x, q)),
      };
    }),
    selectedQuoteId: readNullable(o, "selectedQuoteId", "", parseUuid),
    customerDebit: readNullable(o, "customerDebit", "", (v, p) => {
      const d = readResponseObject(v, p);
      return {
        ...parseIntentTokenAmount(v, p),
        bound: readField(d, "bound", p, (x, q) => parseEnumValue(x, q, ["EXACT"] as const)),
        actualAmountAtomic: readNullable(d, "actualAmountAtomic", p, (x, q) => parseAtomicAmount(x, q)),
      };
    }),
    feePayer: readNullable(o, "feePayer", "", parseFeePayerView),
    currentAttempt: readNullable(o, "currentAttempt", "", (v, p) => {
      const a = readResponseObject(v, p);
      const feePayerRole = readField(a, "feePayerRole", p, (x, q) => parseEnumValue(x, q, ["PAYBLO", "CUSTOMER"] as const));
      const independentlyBroadcastable = readField(a, "independentlyBroadcastable", p, parseBooleanValue);
      if (independentlyBroadcastable !== (feePayerRole === "CUSTOMER")) {
        throw new V2ValidationError(`${p}.independentlyBroadcastable`, "is true exactly when the customer pays the fee");
      }
      return {
        attemptId: readField(a, "attemptId", p, parseUuid),
        attemptNumber: readField(a, "attemptNumber", p, (x, q) => parseIntegerValue(x, q, 1)),
        state: readField(a, "state", p, (x, q) => parseEnumValue(x, q, Object.values(TransactionState))),
        feePayerRole,
        independentlyBroadcastable,
        signature: readNullable(a, "signature", p, parseTransactionSignature),
        lastValidBlockHeight: readField(a, "lastValidBlockHeight", p, (x, q) => parseAtomicAmount(x, q)),
        preparedAt: readField(a, "preparedAt", p, parseIsoTimestamp),
        signedAt: readNullable(a, "signedAt", p, parseIsoTimestamp),
      };
    }),
    confirmation: readField(o, "confirmation", "", parseConfirmationView),
    complete: readField(o, "complete", "", parseBooleanValue),
    receiptId: readNullable(o, "receiptId", "", parseUuid),
    payout: readNullable(o, "payout", "", (v, p) => {
      const x = readResponseObject(v, p);
      return {
        payoutId: readField(x, "payoutId", p, parseUuid),
        state: readField(x, "state", p, (y, q) => parseText(y, q, 32)) as PayoutState,
        mode: readField(x, "mode", p, (y, q) => parseEnumValue(y, q, ["SANDBOX", "LIVE"] as const)),
      };
    }),
    failure: readNullable(o, "failure", "", (v, p) => {
      const x = readResponseObject(v, p);
      return { code: readField(x, "code", p, (y, q) => parseText(y, q, 64)), message: readField(x, "message", p, (y, q) => parseText(y, q, 500)) };
    }),
    createdAt: readField(o, "createdAt", "", parseIsoTimestamp),
    updatedAt: readField(o, "updatedAt", "", parseIsoTimestamp),
    expiresAt: readField(o, "expiresAt", "", parseIsoTimestamp),
  };
  const expectedLevel = state === "FINALIZED" ? "FINALIZED" : state === "CONFIRMED" ? "CONFIRMED" : "NONE";
  if (view.confirmation.level !== expectedLevel) {
    throw new V2ValidationError("confirmation.level", `must be ${expectedLevel} when state is ${state}`);
  }
  if (view.complete !== (state === "FINALIZED")) {
    throw new V2ValidationError("complete", "is true exactly when state is FINALIZED");
  }
  if ((view.receiptId !== null) !== (state === "CONFIRMED" || state === "FINALIZED")) {
    throw new V2ValidationError("receiptId", "is present exactly when the payment is confirmed or finalized");
  }
  if (["READY", "PROCESSING", "CONFIRMED", "FINALIZED", "FAILED"].includes(state) &&
      (view.customerDebit === null || view.feePayer === null || view.currentAttempt === null)) {
    throw new V2ValidationError("currentAttempt", "a prepared intent always reports its debit, fee payer and attempt");
  }
  if (["PROCESSING", "CONFIRMED", "REQUIRES_REVIEW"].includes(state) && view.nextAction !== "WAIT") {
    throw new V2ValidationError("nextAction", "must be WAIT while an attempt may land or is being verified");
  }
  return view;
}
