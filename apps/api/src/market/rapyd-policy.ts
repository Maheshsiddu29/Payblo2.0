import { encodeAbiParameters, hashTypedData, keccak256, recoverAddress, toBytes, type Hex } from "viem";
import { hashQuote, parseAddress, recipientCommitment, type Address, type Bytes32, type PayoutIntent, type Quote } from "@payblo/shared";
import { providerRefHashFor } from "../providers/cashfree.ts";
import { RAPYD_SANDBOX_LIMITS as LIMITS } from "./rapyd-pricing.ts";

export const RAPYD_SANDBOX_ORIGIN = "https://sandboxapi.rapyd.net";
export const RAPYD_CALL_SECONDS = 10n;
const USDC_PER_CENT_NUMERATOR = 10n ** 12n;
const BPS = 10_000n;
const RISK_CODE = { CONSERVATIVE: 0, BALANCED: 1, AGGRESSIVE: 2 } as const;

export const RAPYD_COMMITMENT_TYPES = {
  ConditionalSettlement: [
    { name: "intentId", type: "bytes32" },
    { name: "orderId", type: "bytes32" },
    { name: "attempt", type: "uint256" },
    { name: "customer", type: "address" },
    { name: "settler", type: "address" },
    { name: "settlementAsset", type: "address" },
    { name: "recipientCommitment", type: "bytes32" },
    { name: "quoteDigest", type: "bytes32" },
    { name: "providerRefHash", type: "bytes32" },
    { name: "providerProfileHash", type: "bytes32" },
    { name: "requestSha256", type: "bytes32" },
    { name: "costEvidenceHash", type: "bytes32" },
    { name: "amountInrPaise", type: "uint256" },
    { name: "maxCustomerDebitUsdc", type: "uint256" },
    { name: "maxCustomerFeeUsdc", type: "uint256" },
    { name: "riskPreference", type: "uint8" },
    { name: "principalUsdc", type: "uint256" },
    { name: "feeUsdc", type: "uint256" },
    { name: "maxProviderDebitUsdCents", type: "uint256" },
    { name: "maxProviderFeeUsdCents", type: "uint256" },
    { name: "maxRecipientDeductionPaise", type: "uint256" },
    { name: "maxPreconfirmationChargeUsdCents", type: "uint256" },
    { name: "maxPreconfirmationHoldUsdCents", type: "uint256" },
    { name: "maxFailureCostUsdCents", type: "uint256" },
    { name: "maxNetworkUsdc", type: "uint256" },
    { name: "maxTreasuryUsdc", type: "uint256" },
    { name: "minMarginUsdc", type: "uint256" },
    { name: "usdcUsdFloorE8", type: "uint256" },
    { name: "baselineInrPerUsdE12", type: "uint256" },
    { name: "baselineIssuedAt", type: "uint256" },
    { name: "maxFxMoveBps", type: "uint256" },
    { name: "maxRateAgeSeconds", type: "uint256" },
    { name: "authorizationExpiry", type: "uint256" },
    { name: "manualConfirmationRequired", type: "bool" },
    { name: "allowSubsidy", type: "bool" },
  ],
  ConfirmRapydPayout: [
    { name: "authorizationDigest", type: "bytes32" },
    { name: "payoutIdHash", type: "bytes32" },
    { name: "termsDigest", type: "bytes32" },
    { name: "fxExpiresAt", type: "uint256" },
    { name: "approvalExpiry", type: "uint256" },
    { name: "deadlineEvidenceHash", type: "bytes32" },
    { name: "economicsReviewDigest", type: "bytes32" },
    { name: "reviewExpiresAt", type: "uint256" },
  ],
} as const;

type CommitField = typeof RAPYD_COMMITMENT_TYPES.ConditionalSettlement[number];
export type RapydCommitment = {
  [Field in CommitField as Field["name"]]: Field["type"] extends "uint256" ? bigint :
    Field["type"] extends "uint8" ? number : Field["type"] extends "bool" ? boolean : Hex;
};
export type RapydConfirmation = {
  authorizationDigest: Hex; payoutIdHash: Hex; termsDigest: Hex;
  fxExpiresAt: bigint; approvalExpiry: bigint; deadlineEvidenceHash: Hex;
  /** The persisted stage D review this approval accepts, and that review's expiry in Unix seconds. */
  economicsReviewDigest: Hex; reviewExpiresAt: bigint;
};

/** Values that the signer must substantiate with profile-specific evidence obtained before creation. */
export type RapydExposure = {
  origin: typeof RAPYD_SANDBOX_ORIGIN;
  profileHash: Hex;
  providerDocumentHash: Hex;
  issuedAt: bigint;
  expiresAt: bigint;
  rateInrPerUsdE12: bigint;
  senderIndicationUsdCents: bigint;
  maximumTotalUsdCents: bigint;
  maximumFeeUsdCents: bigint;
  maximumPreconfirmationChargeUsdCents: bigint;
  maximumPreconfirmationHoldUsdCents: bigint;
  maximumUnrecoverableFailureUsdCents: bigint;
  recipientDeductionPaise: bigint;
};

export type RapydPolicyInput = {
  /** The runtime reader must obtain the exact stored intent and the current observed on-chain attempt. */
  live: { intent: PayoutIntent; quote: Quote; quoteSignature: Hex; recipientSalt: Bytes32; state: "ASSIGNED" | "PAYING" | "RECONCILING"; providerRefHash: Bytes32 | null };
  commitment: RapydCommitment;
  customerSignature: Hex;
  settlerSignature: Hex;
  exposure: RapydExposure | null;
  reference: { source: "KRAKEN_USDC_USD" | "CHAINLINK_USDC_USD"; usdcUsdE8: bigint; observedAt: bigint } | null;
  operatingCosts: { networkUsdc: bigint; treasuryUsdc: bigint } | null;
};

export type RapydPolicySource = {
  vault: Address;
  confirmationApprover: Address;
  /** Reads a reviewed bundle and live chain/market state. No source is installed on a held runtime. */
  readAuthorization: (merchantReference: string) => Promise<RapydPolicyInput | null>;
  /** Reads a separately reviewed, payout-specific provider deadline and manual signature. */
  readConfirmation: (merchantReference: string, payoutId: string) => Promise<{
    approval: RapydConfirmation; signature: Hex; verifiedFxExpiresAt: bigint; evidenceHash: Hex;
  } | null>;
};

type VerifiedRapydCommitment = {
  digest: Hex;
  validUntil: bigint;
  maxDebitUsdCents: bigint;
  maxFeeUsdCents: bigint;
  maxMoveBps: bigint;
  preconfirmationChargeUsdCents: bigint;
};

/**
 * Derives the only Rapyd merchant reference for attempt one in this testnet vault.
 * Inputs: vault, orderId - Verified chain identity. Returns: Merchant reference. Errors: None.
 */
export function rapydMerchantReference(vault: Address, orderId: Bytes32): string {
  return "pb_" + keccak256(toBytes(["payblo", "rapyd", "v1", 296n, vault.toLowerCase(), orderId, 1n].join(":"))).slice(2, 39);
}

/**
 * Hashes reviewed exposure using sorted JSON keys and decimal strings for values.
 * Inputs: evidence - Profile-specific documented exposure. Returns: Signed evidence hash. Errors: None.
 */
export function hashRapydExposure(evidence: RapydExposure): Hex {
  return keccak256(toBytes(JSON.stringify(Object.fromEntries(
    Object.entries(evidence).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1),
  ), (_, value: unknown) => typeof value === "bigint" ? value.toString() : value)));
}

/**
 * Computes the domain-separated digest the customer and agent must both sign.
 * Inputs: vault - Testnet settlement vault. message - Exact reviewed terms. Returns: EIP-712 digest. Errors: ViemError for malformed data.
 */
export function hashRapydCommitment(vault: Address, message: RapydCommitment): Hex {
  return hashTypedData({ domain: { name: "Payblo Conditional Settlement", version: "1", chainId: 296, verifyingContract: vault },
    types: RAPYD_COMMITMENT_TYPES, primaryType: "ConditionalSettlement", message });
}

/**
 * Computes the distinct manual confirmation digest for one independently retrieved payout.
 * Inputs: vault - Testnet settlement vault. message - Exact frozen approval. Returns: EIP-712 digest. Errors: ViemError for malformed data.
 */
export function hashRapydConfirmation(vault: Address, message: RapydConfirmation): Hex {
  return hashTypedData({ domain: { name: "Payblo Conditional Settlement", version: "1", chainId: 296, verifyingContract: vault },
    types: RAPYD_COMMITMENT_TYPES, primaryType: "ConfirmRapydPayout", message });
}

/**
 * Binds the approved saved Sandbox route to its method and three profile IDs.
 * Inputs: method, beneficiary, sender, wallet - Provider identifiers. Returns: Profile hash. Errors: None.
 */
export function rapydProfileHash(method: string, beneficiary: string, sender: string, wallet: string): Hex {
  const strings = [{ type: "string" }, { type: "string" }, { type: "string" }, { type: "string" }, { type: "string" }] as const;
  return keccak256(encodeAbiParameters(strings, [RAPYD_SANDBOX_ORIGIN, method, beneficiary, sender, wallet]));
}

/**
 * Validates live quote binding, dual consent, tractable exposure, and the stricter spend cap.
 * Inputs: input - Trusted runtime read. scope - Exact prepared Sandbox request. now - Unix seconds.
 * Returns: Verified one-attempt authorization or null. Errors: None on bad proof.
 */
export async function verifyRapydCommitment(input: RapydPolicyInput, scope: {
  vault: Address; merchantReference: string; recipient: string; profileHash: Hex; requestSha256: string;
  configuredDebitUsdCents: bigint; configuredFeeUsdCents: bigint; configuredMoveBps: bigint;
  requirePaying: boolean;
}, now: bigint): Promise<VerifiedRapydCommitment | null> {
  const { live: { intent, quote, quoteSignature, recipientSalt, state, providerRefHash }, commitment: c, exposure: e, reference, operatingCosts } = input;
  const validState = state === "ASSIGNED" ? !scope.requirePaying
    : (state === "PAYING" || state === "RECONCILING") && providerRefHash === c.providerRefHash;
  if (!validState || quote.attempt !== 1n || c.attempt !== quote.attempt || quote.orderId !== c.orderId ||
      rapydMerchantReference(scope.vault, quote.orderId) !== scope.merchantReference ||
      c.providerRefHash !== providerRefHashFor("rapyd", scope.merchantReference) ||
      c.providerProfileHash !== scope.profileHash || c.requestSha256 !== scope.requestSha256 ||
      c.intentId !== intent.intentId || c.customer.toLowerCase() !== intent.owner.toLowerCase() ||
      c.settler.toLowerCase() !== quote.settler.toLowerCase() || c.customer.toLowerCase() === c.settler.toLowerCase() ||
      c.settlementAsset.toLowerCase() !== intent.settlementAsset.toLowerCase() ||
      c.settlementAsset.toLowerCase() !== quote.settlementAsset.toLowerCase() ||
      c.recipientCommitment !== intent.recipientCommitment || c.recipientCommitment !== quote.recipientCommitment ||
      c.maxCustomerDebitUsdc !== intent.maxDebitUsdc || c.maxCustomerFeeUsdc !== intent.maxFeeUsdc ||
      c.riskPreference !== RISK_CODE[intent.riskPreference] || c.principalUsdc !== quote.principalUsdc || c.feeUsdc !== quote.feeUsdc ||
      c.amountInrPaise !== LIMITS.recipientPaise || c.amountInrPaise !== quote.amountInrPaise || c.amountInrPaise !== intent.minInrPaise ||
      c.maxCustomerDebitUsdc > LIMITS.customerDebitUsdc || c.principalUsdc + c.feeUsdc > c.maxCustomerDebitUsdc ||
      c.feeUsdc > c.maxCustomerFeeUsdc || c.principalUsdc <= 0n || c.maxNetworkUsdc < 0n || c.maxTreasuryUsdc < 0n ||
      c.minMarginUsdc <= 0n || c.feeUsdc < c.maxNetworkUsdc + c.maxTreasuryUsdc + c.minMarginUsdc ||
      c.maxProviderDebitUsdCents <= 0n || c.maxProviderDebitUsdCents > LIMITS.providerDebitUsdCents ||
      c.maxProviderFeeUsdCents < 0n || c.maxProviderFeeUsdCents > LIMITS.providerFeeUsdCents ||
      c.maxRecipientDeductionPaise !== 0n || c.manualConfirmationRequired !== true || c.allowSubsidy !== false ||
      c.maxFxMoveBps < 0n || c.maxFxMoveBps > LIMITS.fxMovementBps ||
      c.maxRateAgeSeconds <= 0n || c.maxRateAgeSeconds > LIMITS.rateAgeSeconds ||
      c.authorizationExpiry > quote.expiry || quote.expiry > intent.deadline) return null;

  if (!operatingCosts || operatingCosts.networkUsdc < 0n || operatingCosts.networkUsdc > c.maxNetworkUsdc ||
      operatingCosts.treasuryUsdc < 0n || operatingCosts.treasuryUsdc > c.maxTreasuryUsdc) return null;

  if (!e || !reference || !["KRAKEN_USDC_USD", "CHAINLINK_USDC_USD"].includes(reference.source) ||
      e.origin !== RAPYD_SANDBOX_ORIGIN || e.profileHash !== scope.profileHash ||
      !/^0x[0-9a-f]{64}$/.test(e.providerDocumentHash) || e.providerDocumentHash === "0x" + "0".repeat(64) ||
      c.costEvidenceHash !== hashRapydExposure(e) ||
      e.rateInrPerUsdE12 !== c.baselineInrPerUsdE12 || e.issuedAt !== c.baselineIssuedAt || e.issuedAt <= 0n ||
      e.issuedAt > now || e.rateInrPerUsdE12 <= 0n || reference.observedAt > now ||
      c.usdcUsdFloorE8 <= 0n || reference.usdcUsdE8 < c.usdcUsdFloorE8 ||
      e.maximumPreconfirmationChargeUsdCents < 0n || e.maximumPreconfirmationChargeUsdCents > c.maxPreconfirmationChargeUsdCents ||
      e.maximumPreconfirmationHoldUsdCents < 0n || e.maximumPreconfirmationHoldUsdCents > c.maxPreconfirmationHoldUsdCents ||
      e.maximumUnrecoverableFailureUsdCents !== 0n || c.maxFailureCostUsdCents !== 0n ||
      e.recipientDeductionPaise !== 0n || e.maximumFeeUsdCents < e.maximumPreconfirmationChargeUsdCents) return null;

  const validUntil = [c.authorizationExpiry, e.expiresAt, e.issuedAt + c.maxRateAgeSeconds,
    reference.observedAt + LIMITS.rateAgeSeconds].reduce((a, b) => a < b ? a : b);
  if (validUntil <= now + RAPYD_CALL_SECONDS) return null;

  const reimbursementCap = c.principalUsdc * c.usdcUsdFloorE8 / USDC_PER_CENT_NUMERATOR;
  const maxDebitUsdCents = [scope.configuredDebitUsdCents, c.maxProviderDebitUsdCents, reimbursementCap].reduce((a, b) => a < b ? a : b);
  const maxFeeUsdCents = c.maxProviderFeeUsdCents < scope.configuredFeeUsdCents ? c.maxProviderFeeUsdCents : scope.configuredFeeUsdCents;
  const maxMoveBps = c.maxFxMoveBps < scope.configuredMoveBps ? c.maxFxMoveBps : scope.configuredMoveBps;
  const senderNumerator = c.amountInrPaise * USDC_PER_CENT_NUMERATOR * BPS;
  const senderDenominator = e.rateInrPerUsdE12 * (BPS - maxMoveBps);
  const stressedSenderUsdCents = (senderNumerator + senderDenominator - 1n) / senderDenominator;
  if (e.senderIndicationUsdCents <= 0n || e.maximumTotalUsdCents < stressedSenderUsdCents + e.maximumFeeUsdCents ||
      e.maximumTotalUsdCents < e.senderIndicationUsdCents + e.maximumFeeUsdCents ||
      e.maximumTotalUsdCents > maxDebitUsdCents || e.maximumFeeUsdCents > maxFeeUsdCents ||
      e.maximumPreconfirmationHoldUsdCents + e.maximumPreconfirmationChargeUsdCents > e.maximumTotalUsdCents ||
      c.maxPreconfirmationChargeUsdCents > maxFeeUsdCents || c.maxPreconfirmationHoldUsdCents > maxDebitUsdCents) return null;
  try {
    if (recipientCommitment(intent.intentId, scope.recipient, recipientSalt) !== c.recipientCommitment ||
        hashQuote({ chainId: 296n, verifyingContract: scope.vault }, quote) !== c.quoteDigest) return null;
    const digest = hashRapydCommitment(scope.vault, c);
    const [customer, settler, quoteSigner] = await Promise.all([
      recoverAddress({ hash: digest, signature: input.customerSignature }),
      recoverAddress({ hash: digest, signature: input.settlerSignature }),
      recoverAddress({ hash: c.quoteDigest, signature: quoteSignature }),
    ]);
    if (parseAddress(customer) !== parseAddress(intent.owner) || parseAddress(settler) !== parseAddress(quote.settler) ||
        parseAddress(quoteSigner) !== parseAddress(quote.settler)) return null;
    return { digest, validUntil, maxDebitUsdCents: e.maximumTotalUsdCents, maxFeeUsdCents: e.maximumFeeUsdCents,
      maxMoveBps, preconfirmationChargeUsdCents: e.maximumPreconfirmationChargeUsdCents };
  } catch {
    return null;
  }
}
