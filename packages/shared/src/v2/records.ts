import {
  type AtomicAmount,
  type IsoTimestamp,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  parseSolanaAddress,
  readBoolean,
  readEnum,
  readObject,
  readOptional,
  readSmallInteger,
  readString,
} from "./codec.ts";
import { type Cluster, parseCluster } from "./network.ts";
import { type IntentKind, MAX_SLIPPAGE_BPS, type NextAction, type TokenAmountView } from "./payment-intent.ts";
import type { PublicRequestStatus } from "./payment-request.ts";
import type { IntentState, PayoutState } from "./state-machine.ts";

/** Largest page the activity and contact lists return. */
export const MAX_PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Fiat payout
// ---------------------------------------------------------------------------

/**
 * Fiat payout view. LIVE is defined so the contract does not change when a
 * live provider is approved, but the database rejects LIVE rows until a
 * reviewed migration lifts that constraint.
 */
export type PayoutView = {
  payoutId: Uuid;
  intentId: Uuid;
  provider: "rapyd";
  mode: "SANDBOX" | "LIVE";
  state: PayoutState;
  currency: "INR";
  amountMinor: AtomicAmount;
  /** Last four characters of the provider payout id. The full id is never returned. */
  providerReferenceSuffix: string | null;
  /** Evidence of actual bank delivery. Always null in SANDBOX mode. */
  deliveryEvidence: { kind: "PROVIDER_COMPLETED_STATUS"; observedAt: IsoTimestamp } | null;
  updatedAt: IsoTimestamp;
  lastReconciledAt: IsoTimestamp | null;
};

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

/** One entry of GET /v2/activity. Only payments with a signed transaction appear. */
export type ActivityItem = {
  intentId: Uuid;
  kind: IntentKind;
  direction: "SENT" | "RECEIVED";
  counterparty: { walletAddress: SolanaAddress; displayName: string | null };
  amount: TokenAmountView;
  state: IntentState;
  signature: TransactionSignature | null;
  receiptId: Uuid | null;
  occurredAt: IsoTimestamp;
};

/** GET /v2/activity response. */
export type ActivityPage = {
  items: ActivityItem[];
  /** Opaque cursor for the next page, or null at the end. */
  nextCursor: string | null;
};

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

/** GET /v2/balances response. Read from RPC at confirmed commitment. */
export type BalancesView = {
  cluster: Cluster;
  walletAddress: SolanaAddress;
  slot: AtomicAmount;
  observedAt: IsoTimestamp;
  solLamports: AtomicAmount;
  tokens: {
    mint: SolanaAddress;
    symbol: string;
    decimals: number;
    tokenProgram: SolanaAddress;
    amountAtomic: AtomicAmount;
    /** False when eligibility is unconfirmed or no route for the asset is verified. */
    usableForFunding: boolean;
    /** Indicative CoinGecko value, null when stale or unavailable. */
    indicativeUsd: string | null;
  }[];
};

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

/** A saved recipient. The address never changes; a new address is a new contact. */
export type ContactView = {
  contactId: Uuid;
  cluster: Cluster;
  displayName: string;
  walletAddress: SolanaAddress;
  /** Count of verified receipts paid to this address by the owner. Not an identity check. */
  verifiedPaymentCount: number;
  lastPaidAt: IsoTimestamp | null;
  createdAt: IsoTimestamp;
};

/** POST /v2/contacts body. */
export type CreateContact = {
  cluster: Cluster;
  displayName: string;
  walletAddress: SolanaAddress;
};

/** PATCH /v2/contacts/:contactId body. Only the name can change. */
export type RenameContact = { displayName: string };

/**
 * Parses the create-contact body.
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
export function parseCreateContact(value: unknown): CreateContact {
  const body = readObject(value, "", ["cluster", "displayName", "walletAddress"]);
  return {
    cluster: parseCluster(body["cluster"], "cluster"),
    displayName: readString(body, "displayName", "", { maxLength: 64 }),
    walletAddress: parseSolanaAddress(body["walletAddress"], "walletAddress"),
  };
}

/**
 * Parses the rename-contact body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If the body carries anything but a valid displayName,
 *   including an attempt to change the address.
 */
export function parseRenameContact(value: unknown): RenameContact {
  const body = readObject(value, "", ["displayName"]);
  return { displayName: readString(body, "displayName", "", { maxLength: 64 }) };
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

/** Explicit user preferences. Nothing here is inferred. */
export type Preferences = {
  cluster: Cluster;
  preferredFundingMint: SolanaAddress | null;
  allowConversion: boolean;
  maxSlippageBps: number;
  hideBalances: boolean;
  /** Optimistic-concurrency version. PUT must send the version it read. */
  version: number;
  updatedAt: IsoTimestamp | null;
};

/** PUT /v2/preferences body. */
export type UpdatePreferences = Omit<Preferences, "updatedAt">;

/**
 * Parses the update-preferences body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If a field is missing, unknown or out of range.
 */
export function parseUpdatePreferences(value: unknown): UpdatePreferences {
  const body = readObject(value, "", [
    "cluster", "preferredFundingMint", "allowConversion", "maxSlippageBps", "hideBalances", "version",
  ]);
  return {
    cluster: parseCluster(body["cluster"], "cluster"),
    preferredFundingMint: readOptional(body, "preferredFundingMint", () =>
      parseSolanaAddress(body["preferredFundingMint"], "preferredFundingMint"),
    ),
    allowConversion: readBoolean(body, "allowConversion", ""),
    maxSlippageBps: readSmallInteger(body, "maxSlippageBps", "", 0, MAX_SLIPPAGE_BPS),
    hideBalances: readBoolean(body, "hideBalances", ""),
    version: readSmallInteger(body, "version", "", 0, 2_147_483_647),
  };
}

// ---------------------------------------------------------------------------
// Latency instrumentation
// ---------------------------------------------------------------------------

/** Server-observed stages, recorded with the server clock. */
export const ServerStage = {
  QUOTE_REQUESTED: "QUOTE_REQUESTED",
  QUOTE_RETURNED: "QUOTE_RETURNED",
  PREPARE_REQUESTED: "PREPARE_REQUESTED",
  PREPARE_RETURNED: "PREPARE_RETURNED",
  SUBMIT_RECEIVED: "SUBMIT_RECEIVED",
  SIGNED_RECORDED: "SIGNED_RECORDED",
  /** Immediately before the first sendTransaction call. */
  BROADCAST_STARTED: "BROADCAST_STARTED",
  RPC_ACCEPTED: "RPC_ACCEPTED",
  /** Block time of the landing slot: chain-sourced, whole seconds, validator-estimated. */
  LANDED_ESTIMATED: "LANDED_ESTIMATED",
  CONFIRMED_OBSERVED: "CONFIRMED_OBSERVED",
  RECEIPT_VERIFIED: "RECEIPT_VERIFIED",
  MERCHANT_NOTIFIED: "MERCHANT_NOTIFIED",
  FINALIZED_OBSERVED: "FINALIZED_OBSERVED",
} as const;
export type ServerStage = (typeof ServerStage)[keyof typeof ServerStage];

/**
 * How far a latency mark can be trusted.
 *   OBSERVED     Payblo saw the event at the recorded time.
 *   UPPER_BOUND  The event happened no later than the recorded time but was not seen on its own.
 *   ESTIMATED    The time comes from the chain (block time), not from Payblo.
 */
export const TimingQuality = { OBSERVED: "OBSERVED", UPPER_BOUND: "UPPER_BOUND", ESTIMATED: "ESTIMATED" } as const;
export type TimingQuality = (typeof TimingQuality)[keyof typeof TimingQuality];

/** Client-measured durations, in whole milliseconds from a monotonic clock. */
export const ClientDuration = {
  SCAN_TO_REVIEW_MS: "SCAN_TO_REVIEW_MS",
  REVIEW_TO_PAY_TAP_MS: "REVIEW_TO_PAY_TAP_MS",
  WALLET_SIGNING_MS: "WALLET_SIGNING_MS",
  SIGNED_TO_SUBMIT_RESPONSE_MS: "SIGNED_TO_SUBMIT_RESPONSE_MS",
  PAY_TAP_TO_RECEIPT_MS: "PAY_TAP_TO_RECEIPT_MS",
  MERCHANT_STATUS_RECEIVED_MS: "MERCHANT_STATUS_RECEIVED_MS",
} as const;
export type ClientDuration = (typeof ClientDuration)[keyof typeof ClientDuration];

/** POST /v2/payment-intents/:intentId/client-timings body. */
export type ClientTimings = { durations: Partial<Record<ClientDuration, number>> };

/**
 * Parses client-reported durations. They are labelled client-measured in
 * every report and never mixed with server timestamps.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The durations, each 0 to 600000 ms.
 *
 * Errors:
 *   V2ValidationError - If a key is unknown, a value out of range, or nothing is reported.
 */
export function parseClientTimings(value: unknown): ClientTimings {
  const body = readObject(value, "", ["durations"]);
  const durations = readObject(body["durations"], "durations", Object.values(ClientDuration));
  const result: Partial<Record<ClientDuration, number>> = {};
  for (const key of Object.keys(durations) as ClientDuration[]) {
    result[key] = readSmallInteger(durations, key, "durations", 0, 600_000);
  }
  if (Object.keys(result).length === 0) {
    throw new V2ValidationError("durations", "must report at least one duration");
  }
  return { durations: result };
}

/**
 * Events on the server-sent event streams. The SSE `id` of every event is
 * the record's version (intent `version`, request `statusVersion`), which
 * only increases. A client resuming with `Last-Event-ID: n` receives the
 * current state if it is newer than n, and ignores any event whose version
 * is not greater than the last one it applied.
 *
 *   intent.updated  - data `{ intentId, state, version, nextAction, at }`; fetch the intent for details.
 *   request.updated - data is exactly the public status body (PublicRequestStatus).
 */
export type StreamEvent =
  | { type: "intent.updated"; intentId: Uuid; state: IntentState; version: number; nextAction: NextAction; at: IsoTimestamp }
  | { type: "request.updated"; status: PublicRequestStatus };

/**
 * Parses the `direction` filter of GET /v2/activity.
 *
 * Inputs:
 *   value - Query parameter value or undefined.
 *
 * Returns:
 *   SENT, RECEIVED, or null for both.
 *
 * Errors:
 *   V2ValidationError - If present and not SENT or RECEIVED.
 */
export function parseActivityDirection(value: unknown): "SENT" | "RECEIVED" | null {
  if (value === undefined) {
    return null;
  }
  return readEnum({ direction: value }, "direction", "query", ["SENT", "RECEIVED"] as const);
}
