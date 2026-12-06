import {
  ProtocolError,
  assertExecutionPolicy,
  assertPayoutAuthorized,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type ExecutionPolicy,
  type Order,
  type SignedQuote,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  QUOTE_TYPES,
} from "@payblo/shared";
import { recoverTypedDataAddress } from "viem";
import { type AgentRuntimeState, type FxRate, MarketError } from "../agents/settler.ts";

export type Eligibility = {
  eligible: boolean;
  reasons: readonly string[];
};

export type PolicyContext = {
  domain: Eip712Domain;
  fx: FxRate;
  spentTodayUsdc: bigint;
  consumedNonces: ReadonlySet<string>;
  registered: boolean;
  ensNamehash: Bytes32;
};

/**
 * Checks a signed quote against the order, the supplied agent snapshot, and policy.
 *
 * Inputs:
 *   order - Customer order in LOCKED. The raw recipient is not read.
 *   signed - Quote and signature. The caller must not trust this without this check.
 *   agentState - Local settler view. reportedFiatLiquidity is simulated paise.
 *   policy - Customer execution limits.
 *   now - Unix time in seconds.
 *   context - Chain, FX, spent amount, and the registry snapshot. ENS is not resolved.
 *
 * Returns:
 *   eligible and every rejection reason found. An eligible result is not an on-chain authorization.
 *
 * Errors: None. Malformed signatures become INVALID_SIGNATURE.
 */
export async function checkQuote(
  order: Order,
  signed: SignedQuote,
  agentState: AgentRuntimeState,
  policy: ExecutionPolicy,
  now: bigint,
  context: PolicyContext,
): Promise<Eligibility> {
  const reasons: string[] = [];
  const quote = signed.quote;
  if (order.state !== "LOCKED") reasons.push("ORDER_NOT_LOCKED");
  if (!context.registered) reasons.push("NOT_REGISTERED");
  if (agentState.availability !== "ACTIVE") reasons.push("INACTIVE");
  if (agentState.account.toLowerCase() !== quote.settler.toLowerCase()) reasons.push("IDENTITY_MISMATCH");
  if (agentState.ensNamehash.toLowerCase() !== context.ensNamehash.toLowerCase()) reasons.push("IDENTITY_MISMATCH");
  if (!(await signatureMatches(signed, context.domain, quote.settler))) reasons.push("INVALID_SIGNATURE");
  if (context.domain.chainId <= 0n) reasons.push("WRONG_CHAIN");
  if (quote.orderId !== order.orderId) reasons.push("WRONG_ORDER");
  if (quote.attempt !== order.attempt + 1n) reasons.push("WRONG_ATTEMPT");
  if (quote.recipientCommitment !== order.intent.recipientCommitment) reasons.push("WRONG_COMMITMENT");
  if (quote.settlementAsset.toLowerCase() !== order.intent.settlementAsset.toLowerCase()) reasons.push("WRONG_ASSET");
  if (context.consumedNonces.has(nonceKey(quote.settler, quote.nonce))) reasons.push("NONCE_REUSED");
  if (now > quote.expiry) reasons.push("EXPIRED_QUOTE");
  if (now < context.fx.observedAt || now - context.fx.observedAt > context.fx.maxAgeSeconds) reasons.push("STALE_FX");
  try {
    assertPayoutAuthorized({
      principalUsdc: quote.principalUsdc,
      feeUsdc: quote.feeUsdc,
      amountInrPaise: quote.amountInrPaise,
      maxDebitUsdc: order.intent.maxDebitUsdc,
      maxFeeUsdc: order.intent.maxFeeUsdc,
      minInrPaise: order.intent.minInrPaise,
    });
  } catch (error) {
    reasons.push(error instanceof ProtocolError ? error.code : "INVALID_AMOUNT");
  }
  try {
    assertExecutionPolicy(policy, {
      orderAmountUsdc: quote.principalUsdc + quote.feeUsdc,
      feeUsdc: quote.feeUsdc,
      spentTodayUsdc: context.spentTodayUsdc,
      asset: quote.settlementAsset,
      chainId: context.domain.chainId,
      now,
    });
  } catch (error) {
    reasons.push(error instanceof ProtocolError ? error.code : "INVALID_POLICY");
  }
  if (quote.principalUsdc > agentState.availableBond) reasons.push("INSUFFICIENT_COLLATERAL");
  if (quote.amountInrPaise > agentState.reportedFiatLiquidity) reasons.push("INSUFFICIENT_LIQUIDITY");
  return { eligible: reasons.length === 0, reasons: unique(reasons) };
}

/**
 * Recovers the quote signer and compares it with the settler account.
 *
 * Inputs:
 *   signed - Quote and signature.
 *   domain - Chain and verifying contract. Name and version are Payblo and 1.
 *   settler - Account that must have signed.
 *
 * Returns:
 *   True when the recovered address matches the settler.
 *
 * Errors: None.
 */
async function signatureMatches(signed: SignedQuote, domain: Eip712Domain, settler: Address): Promise<boolean> {
  try {
    const recovered = await recoverTypedDataAddress({
      domain: {
        name: PROTOCOL_NAME,
        version: PROTOCOL_VERSION,
        chainId: domain.chainId,
        verifyingContract: domain.verifyingContract,
      },
      types: QUOTE_TYPES,
      primaryType: "Quote",
      message: signed.quote,
      signature: signed.signature,
    });
    return recovered.toLowerCase() === settler.toLowerCase();
  } catch (error) {
    if (error instanceof MarketError) throw error;
    return false;
  }
}

/**
 * Builds the nonce key used to reject a replayed quote.
 *
 * Inputs:
 *   settler - Quote signer.
 *   nonce - Quote nonce.
 *
 * Returns:
 *   A stable string key.
 *
 * Errors: None.
 */
function nonceKey(settler: Address, nonce: bigint): string {
  return `${settler.toLowerCase()}:${nonce.toString(10)}`;
}

/**
 * Drops repeated reason codes while keeping the first order.
 *
 * Inputs:
 *   reasons - Reason codes, possibly repeated.
 *
 * Returns:
 *   Unique codes.
 *
 * Errors: None.
 */
function unique(reasons: readonly string[]): string[] {
  return [...new Set(reasons)];
}
