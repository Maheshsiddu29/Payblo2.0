import { ProviderStatus, hashProviderReference, type Bytes32 } from "@payblo/shared";
import { encodeAbiParameters, keccak256, toBytes } from "viem";

export const CURRENCY_DECIMALS = { USD: 2, INR: 2, USDC: 6 } as const;
export type Currency = keyof typeof CURRENCY_DECIMALS;
export type Money = { currency: Currency; minor: bigint };

export type PaymentState = "AUTHORIZED" | "RESERVED" | "PREPARED" | "SUBMITTED" |
  "PROCESSING" | "PARTIALLY_PAID" | "VERIFIED_PAID" | "SETTLED" | "VERIFIED_FAILED" | "CANCELED" | "UNCERTAIN";

export type PayoutProvider = "cashfree" | "cashfree-simulator" | "rapyd";
export type FxMode = "none" | "manual" | "automatic";
export type PayoutCapabilities = {
  provider: PayoutProvider;
  environment: "sandbox" | "simulator";
  method: string;
  sourceCurrency: Currency;
  payoutCurrency: Currency;
  fxMode: FxMode;
  discovery: boolean;
  recipientValidation: "format" | "saved_profile";
  quote: "indicative" | "executable" | "unavailable";
  confirmation: "none" | "separate_approval";
  preExecutionCost: "verified_limit_required" | "unverified";
  retrieval: "after_submission" | "after_confirmation";
  idempotency: "transfer_id" | "local_fence";
  cancellation: "unavailable";
  webhook: boolean;
  settlementEvidence: "independent_full_payment";
  sandboxObservation: "manual_proposal_not_retrievable" | "unverified";
};

/**
 * Describes the adapter's supported operations for an exact sandbox method and currency pair.
 * Inputs: provider - Adapter ID. method - Payout method. sourceCurrency, payoutCurrency - Provider wallet and recipient currencies.
 *   fxMode - FX workflow to resolve. Returns: Capabilities, or null for an unsupported route. Errors: None.
 */
export function payoutCapabilities(
  provider: PayoutProvider, method: string, sourceCurrency: Currency, payoutCurrency: Currency, fxMode: FxMode,
): PayoutCapabilities | null {
  const common = { provider, payoutCurrency, sourceCurrency, method, fxMode, cancellation: "unavailable",
    settlementEvidence: "independent_full_payment", webhook: true } as const;
  if (provider === "rapyd" && sourceCurrency === "USD" && payoutCurrency === "INR" &&
      /^in_[a-z0-9_]{1,77}$/.test(method) && fxMode !== "none") {
    return { ...common, environment: "sandbox", discovery: true, recipientValidation: "saved_profile",
      quote: "indicative", confirmation: fxMode === "manual" ? "separate_approval" : "none",
      preExecutionCost: fxMode === "manual" ? "verified_limit_required" : "unverified",
      retrieval: fxMode === "manual" ? "after_confirmation" : "after_submission", idempotency: "local_fence",
      sandboxObservation: method === "in_ach_bank" && fxMode === "manual" ? "manual_proposal_not_retrievable" : "unverified" };
  }
  if (provider !== "rapyd" && method === "upi" && sourceCurrency === "INR" && payoutCurrency === "INR" && fxMode === "none") {
    return { ...common, environment: provider === "cashfree" ? "sandbox" : "simulator",
      discovery: false, recipientValidation: "format", quote: "unavailable", confirmation: "none",
      preExecutionCost: "unverified", retrieval: "after_submission", idempotency: "transfer_id", sandboxObservation: "unverified" };
  }
  return null;
}

/** Provider input. The legacy paise field is retained for existing INR adapter callers. */
export type TransferRequest = {
  transferId: string;
  /** Normalized commitment-bound recipient identifier. Never logged. */
  recipient: string;
} & ({ payout: Money; amountInrPaise?: never } | { payout?: never; amountInrPaise: bigint });

/**
 * Resolves a legacy INR adapter request into its explicit currency and integer amount.
 * Inputs: request - Explicit provider payment or legacy INR request.
 * Returns: Fixed recipient amount in the currency's minor units. Errors: None.
 */
export function requestedPayout(request: TransferRequest): Money {
  return request.payout ?? { currency: "INR", minor: request.amountInrPaise };
}

export type TransferStatusValue =
  | typeof ProviderStatus.PENDING
  | typeof ProviderStatus.UNKNOWN
  | typeof ProviderStatus.SUCCESS
  | typeof ProviderStatus.FINAL_FAILURE;

export type PaymentEvidence = {
  state: PaymentState;
  source: "acknowledgement" | "preliminary" | "independent";
  rawStatus: string;
  rawCode?: string;
  payloadDigest: Bytes32;
  providerReference: string;
  observedAt: number;
  providerCreatedAt: number | null;
  providerPaidAt: number | null;
  paid: Money | null;
};

export type TransferStatus = {
  status: TransferStatusValue;
  providerEventId: string;
  evidence?: PaymentEvidence;
  serviceChargePaise?: bigint | null;
  serviceTaxPaise?: bigint | null;
};

export type TransferReceipt = { providerEventId: string; evidence?: PaymentEvidence };
export type Funding =
  | { status: "VERIFIED"; availablePaise: bigint; ledgerPaise: bigint }
  | { status: "UNVERIFIED"; reason: string };

export type ProviderQuote = { payout: Money; observedAt: number } & (
  | { kind: "indicative"; senderAmount: Money | null; fees: Money | null; totalDebit: Money | null; expiresAt: null }
  | { kind: "executable"; senderAmount: Money; fees: Money; totalDebit: Money; expiresAt: number }
);

/** Capabilities are optional for historical injected clients. Observations can never execute a payment. */
export type PayoutClient = {
  provider: PayoutProvider;
  capabilities?: PayoutCapabilities;
  discoverCorridors?(): Promise<PayoutCapabilities[]>;
  validateRecipient?(request: TransferRequest): void | Promise<void>;
  verifyWebhook?(input: { rawBody: string; timestamp: string; signature: string; salt?: string }): boolean;
  quoteTransfer?(request: TransferRequest): Promise<ProviderQuote>;
  prepareTransfer?(request: TransferRequest): Promise<() => Promise<TransferReceipt>>;
  initiateTransfer(request: TransferRequest): Promise<TransferReceipt>;
  /** Independent read and reconciliation. It must exclude terminal claims from preliminary evidence. */
  getTransferStatus(request: TransferRequest): Promise<TransferStatus>;
  confirmTransfer?(request: TransferRequest, authorizationExpiry: bigint): Promise<void>;
  /** Advances a freshly verified sandbox payout using a distinct durable completion fence. */
  completeSandboxTransfer?(request: TransferRequest): Promise<void>;
  cancelTransfer?(request: TransferRequest): Promise<TransferReceipt>;
  getBalance?(): Promise<Funding>;
};

/**
 * The merchant transfer id for one order's attempt.
 *
 * Deterministic, so a retry, a crash or a status query always names the
 * same transfer and can never create a second payout. Short and limited to
 * lowercase letters, digits and underscore, which fits Cashfree's
 * documented transfer_id limits.
 *
 * Inputs:
 *   orderId - Order the attempt belongs to.
 *   attempt - Attempt number.
 *
 * Returns:
 *   "pb_" followed by 32 hex characters.
 *
 * Errors: None.
 */
export function transferIdFor(orderId: Bytes32, attempt: bigint): string {
  const digest = keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [orderId, attempt]),
  );
  return `pb_${digest.slice(2, 34)}`;
}

/**
 * The protocol provider id for a provider name: keccak256 of the name.
 *
 * Inputs:
 *   provider - Payout provider ID.
 *
 * Returns:
 *   The 32-byte provider id hashProviderReference expects.
 *
 * Errors: None.
 */
export function providerIdOf(provider: PayoutClient["provider"]): Bytes32 {
  return keccak256(toBytes(provider));
}

/**
 * The providerRefHash bound on chain for one transfer, per docs/PROTOCOL.md.
 *
 * Inputs:
 *   provider - Payout provider ID.
 *   transferId - From transferIdFor.
 *
 * Returns:
 *   The hash markPaymentInitiated binds and the attestation carries.
 *
 * Errors:
 *   ProtocolError - If transferId is empty.
 */
export function providerRefHashFor(provider: PayoutClient["provider"], transferId: string): Bytes32 {
  const id = provider === "cashfree" && /^pb_[a-f0-9]{37}$/.test(transferId)
    ? keccak256(toBytes("cashfree:sandbox:v2")) : providerIdOf(provider);
  return hashProviderReference(id, transferId);
}

