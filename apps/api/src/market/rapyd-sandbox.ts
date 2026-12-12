import { hashTypedData, recoverAddress, type Hex, type PublicClient } from "viem";
import { hashQuote, parseAddress, type Address, type Bytes32, type PayoutIntent, type SignedQuote } from "@payblo/shared";
import { readOrder } from "../chain/vault.ts";
import { providerRefHashFor } from "../providers/payout.ts";
import { rapydMerchantReference } from "./rapyd-policy.ts";

export const RAPYD_DEMO_PAISE = 10_000n;
export const RAPYD_DEMO_MAX_USDC = 2_000_000n;
export const RAPYD_DEMO_MODEL_USD_CENTS = 150n;
export const RAPYD_DEMO_USDC_FLOOR_E8 = 99_000_000n;
export const RAPYD_DEMO_NETWORK_ALLOWANCE_USDC = 4_000n;
export const RAPYD_DEMO_TREASURY_ALLOWANCE_USDC = 6_000n;
// A modeled reserve at the 500 bps cold-start prior and a 0.01 USDC net margin floor.
export const RAPYD_DEMO_EXPECTED_LOSS_USDC = 75_758n;
export const RAPYD_DEMO_MARGIN_USDC = 10_000n;
export const RAPYD_DEMO_PRINCIPAL_USDC =
  (RAPYD_DEMO_MODEL_USD_CENTS * 10n ** 12n + RAPYD_DEMO_USDC_FLOOR_E8 - 1n) / RAPYD_DEMO_USDC_FLOOR_E8;
export const RAPYD_DEMO_FEE_BASE_USDC = RAPYD_DEMO_NETWORK_ALLOWANCE_USDC + RAPYD_DEMO_TREASURY_ALLOWANCE_USDC +
  RAPYD_DEMO_EXPECTED_LOSS_USDC + RAPYD_DEMO_MARGIN_USDC;
export const RAPYD_DEMO_TYPES = {
  RapydSandboxAutomaticSettlement: [
    { name: "intentId", type: "bytes32" },
    { name: "orderId", type: "bytes32" },
    { name: "attempt", type: "uint256" },
    { name: "customer", type: "address" },
    { name: "operator", type: "address" },
    { name: "quoteDigest", type: "bytes32" },
    { name: "auctionDecisionId", type: "bytes32" },
    { name: "providerProfileHash", type: "bytes32" },
    { name: "providerRequestSha256", type: "bytes32" },
    { name: "providerRefHash", type: "bytes32" },
    { name: "recipientPaise", type: "uint256" },
    { name: "customerDebitUsdc", type: "uint256" },
    { name: "maxCustomerDebitUsdc", type: "uint256" },
    { name: "modeledProviderBudgetUsdCents", type: "uint256" },
    { name: "usdcUsdFloorE8", type: "uint256" },
    { name: "providerDebitCeilingUnverified", type: "bool" },
    { name: "operatorAcceptsSimulatedCostExposure", type: "bool" },
    { name: "allowSandboxCompletion", type: "bool" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiry", type: "uint256" },
  ],
} as const;

type ConsentField = typeof RAPYD_DEMO_TYPES.RapydSandboxAutomaticSettlement[number];
export type RapydDemoConsent = {
  [Field in ConsentField as Field["name"]]: Field["type"] extends "uint256" ? bigint :
    Field["type"] extends "bool" ? boolean : Hex;
};
export type RapydDemoApproval = {
  vault: Address;
  intent: PayoutIntent;
  selected: SignedQuote;
  consent: RapydDemoConsent;
  customerSignature: Hex;
  operatorSignature: Hex;
};

/**
 * Builds the wallet signing payload for the single-use sandbox cost exception.
 * Inputs: vault - Hedera testnet contract. message - Exact execution consent.
 * Returns: EIP-712 input. Errors: None.
 */
export function rapydDemoTypedData(vault: Address, message: RapydDemoConsent) {
  return { domain: { name: "Payblo Sandbox Automatic Settlement", version: "1", chainId: 296, verifyingContract: vault },
    types: RAPYD_DEMO_TYPES, primaryType: "RapydSandboxAutomaticSettlement" as const, message };
}

/**
 * Verifies the signed customer and operator exception and the agent's independent signed vault quote.
 * Inputs: approval - Intent, quote and separately signed disclosure. operator - Live vault coordinator.
 *   profileHash, requestSha256 - Exact sandbox request scope. now - Epoch seconds.
 * Returns: Exact authorization digest and order's merchant reference. Errors: Invalid or expired consent.
 */
export async function verifyRapydDemoApproval(
  approval: RapydDemoApproval, operator: Address, profileHash: Hex, requestSha256: string, now: bigint,
) {
  const { consent: c, intent, selected: { quote, signature }, vault } = approval;
  const quoteDigest = hashQuote({ chainId: 296n, verifyingContract: vault }, quote);
  const reference = rapydMerchantReference(vault, quote.orderId);
  if (!c.providerDebitCeilingUnverified || !c.operatorAcceptsSimulatedCostExposure || !c.allowSandboxCompletion ||
      c.intentId !== intent.intentId || c.orderId !== quote.orderId || c.attempt !== 1n || quote.attempt !== 1n ||
      parseAddress(c.customer) !== parseAddress(intent.owner) || parseAddress(c.operator) !== parseAddress(operator) ||
      parseAddress(c.customer) === parseAddress(c.operator) || parseAddress(c.customer) === parseAddress(quote.settler) ||
      c.auctionDecisionId === "0x" + "0".repeat(64) || c.quoteDigest !== quoteDigest ||
      c.providerProfileHash !== profileHash || c.providerRequestSha256 !== requestSha256 ||
      c.providerRefHash !== providerRefHashFor("rapyd", reference) || c.recipientPaise !== RAPYD_DEMO_PAISE ||
      quote.amountInrPaise !== c.recipientPaise || intent.minInrPaise !== c.recipientPaise ||
      quote.recipientCommitment !== intent.recipientCommitment || parseAddress(quote.settlementAsset) !== parseAddress(intent.settlementAsset) ||
      c.customerDebitUsdc !== quote.principalUsdc + quote.feeUsdc || c.maxCustomerDebitUsdc !== intent.maxDebitUsdc ||
      c.maxCustomerDebitUsdc > RAPYD_DEMO_MAX_USDC || c.customerDebitUsdc > c.maxCustomerDebitUsdc ||
      quote.principalUsdc !== RAPYD_DEMO_PRINCIPAL_USDC || quote.feeUsdc < RAPYD_DEMO_FEE_BASE_USDC ||
      quote.feeUsdc > intent.maxFeeUsdc || c.modeledProviderBudgetUsdCents !== RAPYD_DEMO_MODEL_USD_CENTS ||
      c.usdcUsdFloorE8 !== RAPYD_DEMO_USDC_FLOOR_E8 || c.issuedAt > now || c.expiry > quote.expiry ||
      quote.expiry > intent.deadline || c.expiry - c.issuedAt > 900n || c.expiry <= now + 10n) {
    throw new Error("Automatic FX consent or quote is outside the one-use sandbox policy");
  }
  const digest = hashTypedData(rapydDemoTypedData(vault, c));
  const signers = await Promise.all([
    recoverAddress({ hash: digest, signature: approval.customerSignature }),
    recoverAddress({ hash: digest, signature: approval.operatorSignature }),
    recoverAddress({ hash: quoteDigest, signature }),
  ]);
  if (parseAddress(signers[0]) !== parseAddress(c.customer) || parseAddress(signers[1]) !== parseAddress(operator) ||
      parseAddress(signers[2]) !== parseAddress(quote.settler)) {
    throw new Error("Automatic FX signatures do not match the customer, operator and settler");
  }
  return { digest, reference };
}

/**
 * Compares the signed authorization with the independently read vault assignment.
 * Inputs: chain - Hedera relay. approval - Signed scope. state - Required transition.
 * Returns: Nothing. Errors: RPC failure or mismatched authorization.
 */
export async function assertRapydDemoVault(chain: PublicClient, approval: RapydDemoApproval, state: "ASSIGNED" | "PAYING") {
  const { vault, consent: c, intent, selected: { quote } } = approval;
  const order = await readOrder(chain, vault, c.orderId as Bytes32);
  if (BigInt(await chain.getChainId()) !== 296n || order.state !== state || order.failureVerified ||
      order.owner !== parseAddress(intent.owner) || order.settler !== parseAddress(quote.settler) ||
      order.recipientCommitment !== intent.recipientCommitment || order.maxDebitUsdc !== intent.maxDebitUsdc ||
      order.maxFeeUsdc !== intent.maxFeeUsdc || order.minInrPaise !== intent.minInrPaise ||
      order.deadline !== intent.deadline || order.attempt !== 1n || order.quoteExpiry !== quote.expiry ||
      (state === "PAYING" && order.providerRefHash !== c.providerRefHash)) {
    throw new Error("Live Hedera authorization differs from the signed automatic FX attempt");
  }
}
