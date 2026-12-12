import { randomBytes } from "node:crypto";
import { namehash } from "viem";
import {
  addAmounts,
  assertUint256,
  feeFromBps,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type Order,
  type Quote,
  type SettlerAvailability,
  type SettlerState,
  type Signature,
  type SignedQuote,
  hashQuote,
} from "@payblo/shared";

export const BPS = 10_000n;
export const MAX_QUOTE_TTL_SECONDS = 900n;

/**
 * Fixed-point INR rate. Paise equal principalUsdc * paiseNumerator / usdcDenominator,
 * rounded down. The denominator is native token units, not an assumed decimal count.
 */
export type FxRate = {
  paiseNumerator: bigint;
  usdcDenominator: bigint;
  observedAt: bigint;
  maxAgeSeconds: bigint;
};

export type StrategyId = "ALPHA" | "BETA" | "GAMMA";

export type StrategyConfig = {
  id: StrategyId;
  ensName: string;
  baseFeeBps: bigint;
  liquidityPremiumBps: bigint;
  riskFeeMultiplierBps: bigint;
  quotedRiskMultiplierBps: bigint;
  minMarginBps: bigint;
  minLiquidityReservePaise: bigint;
  maxUtilizationBps: bigint;
  maxRiskBps: bigint;
  maxPrincipalUsdc: bigint | null;
  adaptive: boolean;
  adaptiveSlopeBps: bigint;
  quoteTtlSeconds: bigint;
};

export const ALPHA: StrategyConfig = {
  id: "ALPHA",
  ensName: "alpha.payblo.eth",
  baseFeeBps: 10n,
  liquidityPremiumBps: 5n,
  riskFeeMultiplierBps: 1_000n,
  quotedRiskMultiplierBps: 20_000n,
  minMarginBps: 15n,
  minLiquidityReservePaise: 1_000n,
  maxUtilizationBps: 9_000n,
  maxRiskBps: 2_000n,
  maxPrincipalUsdc: null,
  adaptive: false,
  adaptiveSlopeBps: 0n,
  quoteTtlSeconds: 300n,
};

export const BETA: StrategyConfig = {
  id: "BETA",
  ensName: "beta.payblo.eth",
  baseFeeBps: 100n,
  liquidityPremiumBps: 40n,
  riskFeeMultiplierBps: 1_000n,
  quotedRiskMultiplierBps: 5_000n,
  minMarginBps: 100n,
  minLiquidityReservePaise: 500_000n,
  maxUtilizationBps: 5_000n,
  // Equal to the shared 500 bps cold-start prior, so Beta can quote before any settlement history.
  maxRiskBps: 500n,
  maxPrincipalUsdc: 500_000_000n,
  adaptive: false,
  adaptiveSlopeBps: 0n,
  quoteTtlSeconds: 180n,
};

export const GAMMA: StrategyConfig = {
  id: "GAMMA",
  ensName: "gamma.payblo.eth",
  baseFeeBps: 30n,
  liquidityPremiumBps: 10n,
  riskFeeMultiplierBps: 1_000n,
  quotedRiskMultiplierBps: 10_000n,
  minMarginBps: 25n,
  minLiquidityReservePaise: 50_000n,
  maxUtilizationBps: 9_500n,
  maxRiskBps: 1_000n,
  maxPrincipalUsdc: null,
  adaptive: true,
  adaptiveSlopeBps: 100n,
  quoteTtlSeconds: 240n,
};

export type PayoutOutcome = {
  orderId: Bytes32;
  attempt: bigint;
  status: "SUCCESS" | "FINAL_FAILURE";
  principalUsdc: bigint;
  amountInrPaise: bigint;
};

/** Local settler view. reportedFiatLiquidity is simulated paise, not a bank balance. */
export type AgentRuntimeState = SettlerState & {
  strategyId: StrategyId;
  minMarginBps: bigint;
  recentOutcomes: readonly PayoutOutcome[];
};

export type QuoteRequest = {
  order: Order;
  requestedDebitUsdc: bigint;
  fx: FxRate;
  providerCostUsdc: bigint;
  operatingCostUsdc: bigint;
  /** Prepriced recipient-fixed route with reimbursement in the principal. */
  fixedPayout?: { amountInrPaise: bigint; principalUsdc: bigint; ttlSeconds: bigint };
  riskBps: bigint;
  now: bigint;
};

export type FeeBreakdown = {
  baseFeeUsdc: bigint;
  liquidityPremiumUsdc: bigint;
  riskPremiumUsdc: bigint;
  operatingCostUsdc: bigint;
  providerCostUsdc: bigint;
  feeUsdc: bigint;
  principalUsdc: bigint;
  amountInrPaise: bigint;
  quotedRiskBps: bigint;
};

export type QuoteDecline = {
  ok: false;
  reason: string;
};

export type QuoteOffer = {
  ok: true;
  signed: SignedQuote;
  breakdown: FeeBreakdown;
  candidateId: string;
  quotedAt: bigint;
};

export type QuoteSigner = (quote: Quote, domain: Eip712Domain) => Promise<Signature> | Signature;

export type SettlerAgent = {
  state: AgentRuntimeState;
  evaluate(request: QuoteRequest): QuoteDecline | { ok: true; breakdown: FeeBreakdown };
  quote(request: QuoteRequest, signer: QuoteSigner, domain: Eip712Domain): Promise<QuoteOffer | QuoteDecline>;
  noteAssignment(principalUsdc: bigint): void;
  applyOutcome(outcome: PayoutOutcome): void;
};

/**
 * Computes the ENS namehash for a settler name under payblo.eth.
 *
 * Inputs:
 *   ensName - A normalized ENS name, such as alpha.payblo.eth.
 *
 * Returns:
 *   The 32-byte ENS namehash. This is not keccak256 of the display string.
 *
 * Errors: None. viem rejects a name that cannot be normalized.
 */
export function settlerNamehash(ensName: string): Bytes32 {
  return namehash(ensName);
}

/**
 * Rejects a market input that cannot be priced.
 *
 * Inputs:
 *   code - Stable reason.
 *   message - What failed. Must not include a raw recipient id.
 *
 * Returns:
 *   An Error named MarketError.
 *
 * Errors: None.
 */
export class MarketError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MarketError";
    this.code = code;
  }
}

const issuedNonces = new Set<string>();

/**
 * Draws a quote nonce the vault can mark used.
 *
 * Inputs: none.
 *
 * Returns:
 *   A uint256 nonce. It is not a restartable counter.
 *
 * Errors:
 *   MarketError NONCE - If four draws all collide with nonces already issued here.
 *
 * shortcut: the collision set is process-local. After a restart, uniqueness is the 256-bit space plus the vault usedNonce mapping.
 */
function drawQuoteNonce(): bigint {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const nonce = BigInt(`0x${randomBytes(32).toString("hex")}`);
    const key = nonce.toString(10);
    if (issuedNonces.has(key)) continue;
    issuedNonces.add(key);
    return nonce;
  }
  throw new MarketError("NONCE", "Could not draw a unique quote nonce");
}

/**
 * Converts principal into INR paise with the fixed-point rate.
 *
 * Inputs:
 *   principalUsdc - Native token units reimbursed to the settler.
 *   fx - Paise numerator and native-unit denominator.
 *
 * Returns:
 *   Recipient amount in paise, rounded down.
 *
 * Errors:
 *   MarketError FX_RATE - If the denominator is not positive.
 */
export function inrForPrincipal(principalUsdc: bigint, fx: FxRate): bigint {
  assertUint256(principalUsdc, "principalUsdc");
  assertUint256(fx.paiseNumerator, "paiseNumerator");
  if (fx.usdcDenominator <= 0n) {
    throw new MarketError("FX_RATE", "FX denominator must be positive");
  }
  return (principalUsdc * fx.paiseNumerator) / fx.usdcDenominator;
}

/**
 * Scales a basis-point input by a multiplier, capped at 10_000 bps.
 *
 * Inputs:
 *   riskBps - Market failure estimate in basis points.
 *   multiplierBps - Strategy multiplier. 10_000 leaves the estimate unchanged.
 *
 * Returns:
 *   Quoted failure probability in basis points.
 *
 * Errors:
 *   MarketError RISK - If either input is outside 0 to a safe uint256 range.
 */
export function quotedRiskBps(riskBps: bigint, multiplierBps: bigint): bigint {
  if (riskBps < 0n || multiplierBps < 0n) {
    throw new MarketError("RISK", "Risk inputs must not be negative");
  }
  const scaled = (riskBps * multiplierBps) / BPS;
  return scaled > BPS ? BPS : scaled;
}

/**
 * Builds the fee for one requested debit.
 *
 * Inputs:
 *   strategy - Pricing parameters.
 *   state - Current bond balances. Fiat is not used here.
 *   request - Shared debit, costs, FX, and risk.
 *
 * Returns:
 *   Fee parts, principal, INR paise, and the quoted failure probability.
 *
 * Errors:
 *   MarketError - If the order is not feasible for this strategy, including BELOW_MARGIN when
 *     the fee net of provider and operating costs is under minMarginBps of the debit.
 *   ProtocolError - If an amount is negative or overflows uint256.
 */
export function calculateFee(
  strategy: StrategyConfig,
  state: AgentRuntimeState,
  request: QuoteRequest,
): FeeBreakdown {
  const decline = firstDecline(strategy, state, request);
  if (decline) {
    throw new MarketError(decline, "Order is not feasible");
  }
  const risk = quotedRiskBps(request.riskBps, strategy.quotedRiskMultiplierBps);
  const utilization = utilizationBps(state);
  let liquidityBps = strategy.liquidityPremiumBps;
  if (strategy.adaptive) {
    liquidityBps += (utilization * strategy.adaptiveSlopeBps) / BPS;
  }
  const riskFeeBps = (risk * strategy.riskFeeMultiplierBps) / BPS;
  const feeBase = request.fixedPayout?.principalUsdc ?? request.requestedDebitUsdc;
  const baseFeeUsdc = feeFromBps(feeBase, strategy.baseFeeBps);
  const liquidityPremiumUsdc = feeFromBps(feeBase, liquidityBps);
  const riskPremiumUsdc = feeFromBps(feeBase, riskFeeBps);
  const feeUsdc = [baseFeeUsdc, liquidityPremiumUsdc, riskPremiumUsdc, request.operatingCostUsdc, request.providerCostUsdc]
    .reduce((sum, part) => addAmounts(sum, part, "feeUsdc"), 0n);
  const debit = request.fixedPayout ? request.fixedPayout.principalUsdc + feeUsdc : request.requestedDebitUsdc;
  if (feeUsdc >= debit || debit > request.requestedDebitUsdc || feeUsdc > request.order.intent.maxFeeUsdc) {
    throw new MarketError("FEE_EXCEEDED", "Fee does not fit the debit or the customer maximum");
  }
  // Provider and operating costs are reimbursements, not margin. Only the strategy's own base,
  // liquidity and risk premiums count toward the floor, compared exactly without division.
  const compensationUsdc = baseFeeUsdc + liquidityPremiumUsdc + riskPremiumUsdc;
  if (compensationUsdc * BPS < strategy.minMarginBps * debit) {
    throw new MarketError("BELOW_MARGIN", "Fee net of provider and operating costs is below the minimum margin");
  }
  const principalUsdc = debit - feeUsdc;
  if (strategy.maxPrincipalUsdc !== null && principalUsdc > strategy.maxPrincipalUsdc) {
    throw new MarketError("ORDER_TOO_LARGE", "Principal is above the strategy maximum");
  }
  if (principalUsdc > state.availableBond) {
    throw new MarketError("INSUFFICIENT_COLLATERAL", "Available bond is below the principal");
  }
  const amountInrPaise = request.fixedPayout?.amountInrPaise ?? inrForPrincipal(principalUsdc, request.fx);
  if (amountInrPaise < request.order.intent.minInrPaise) {
    throw new MarketError("BELOW_MINIMUM", "Recipient amount is below the minimum");
  }
  if (amountInrPaise + strategy.minLiquidityReservePaise > state.reportedFiatLiquidity) {
    throw new MarketError("INSUFFICIENT_LIQUIDITY", "Simulated fiat liquidity cannot cover the payout");
  }
  const nextReserved = addAmounts(state.reservedBond, principalUsdc, "reservedBond");
  if (state.totalBond === 0n || nextReserved * BPS / state.totalBond > strategy.maxUtilizationBps) {
    throw new MarketError("CAPACITY", "The order would exceed utilization");
  }
  return {
    baseFeeUsdc,
    liquidityPremiumUsdc,
    riskPremiumUsdc,
    operatingCostUsdc: request.operatingCostUsdc,
    providerCostUsdc: request.providerCostUsdc,
    feeUsdc,
    principalUsdc,
    amountInrPaise,
    quotedRiskBps: risk,
  };
}

/**
 * Creates one settler runtime. Strategy parameters select Alpha, Beta, or Gamma.
 *
 * Inputs:
 *   strategy - Pricing and risk limits.
 *   initial - Independent balances, identity, and nonce. Fiat is simulated paise.
 *
 * Returns:
 *   An agent that can decline, quote, and apply verified outcomes.
 *
 * Errors: None. Later calls report infeasible orders as declines.
 */
export function createSettler(strategy: StrategyConfig, initial: AgentRuntimeState): SettlerAgent {
  const state: AgentRuntimeState = { ...initial, recentOutcomes: [...initial.recentOutcomes] };

  return {
    state,
    evaluate(request) {
      try {
        return { ok: true, breakdown: calculateFee(strategy, state, request) };
      } catch (error) {
        return { ok: false, reason: errorCode(error) };
      }
    },
    async quote(request, signer, domain) {
      let breakdown: FeeBreakdown;
      try {
        breakdown = calculateFee(strategy, state, request);
      } catch (error) {
        return { ok: false, reason: errorCode(error) };
      }
      const requestedTtl = request.fixedPayout?.ttlSeconds ?? strategy.quoteTtlSeconds;
      const ttl = requestedTtl > MAX_QUOTE_TTL_SECONDS ? MAX_QUOTE_TTL_SECONDS : requestedTtl;
      const expiry = request.now + ttl;
      if (expiry > request.order.intent.deadline) {
        return { ok: false, reason: "EXPIRED_ORDER" };
      }
      const nonce = drawQuoteNonce();
      const quote: Quote = {
        orderId: request.order.orderId,
        attempt: request.order.attempt + 1n,
        settler: state.account,
        recipientCommitment: request.order.intent.recipientCommitment,
        settlementAsset: request.order.intent.settlementAsset,
        principalUsdc: breakdown.principalUsdc,
        feeUsdc: breakdown.feeUsdc,
        amountInrPaise: breakdown.amountInrPaise,
        expiry,
        nonce,
      };
      const signature = await signer(quote, domain);
      return {
        ok: true,
        signed: { quote, signature },
        breakdown,
        candidateId: hashQuote(domain, quote),
        quotedAt: request.now,
      };
    },
    noteAssignment(principalUsdc) {
      if (principalUsdc <= 0n || principalUsdc > state.availableBond) {
        throw new MarketError("INSUFFICIENT_COLLATERAL", "Assignment exceeds available bond");
      }
      state.reservedBond += principalUsdc;
      state.availableBond -= principalUsdc;
      state.outstandingExposure += principalUsdc;
    },
    applyOutcome(outcome) {
      if (outcome.principalUsdc > state.reservedBond || outcome.principalUsdc > state.outstandingExposure) {
        throw new MarketError("INSUFFICIENT_COLLATERAL", "Outcome does not match reserved exposure");
      }
      state.reservedBond -= outcome.principalUsdc;
      state.availableBond += outcome.principalUsdc;
      state.outstandingExposure -= outcome.principalUsdc;
      if (outcome.status === "SUCCESS" && outcome.amountInrPaise <= state.reportedFiatLiquidity) {
        state.reportedFiatLiquidity -= outcome.amountInrPaise;
      }
      state.recentOutcomes = [...state.recentOutcomes, outcome].slice(-20);
    },
  };
}

/**
 * Builds a runtime record whose bond identity matches the shared settler rules.
 *
 * Inputs:
 *   fields - Identity and balances. Quote nonces are drawn at signing time.
 *
 * Returns:
 *   Agent state with an empty outcome list.
 *
 * Errors: None. Callers must keep availableBond equal to total minus reserved.
 */
export function agentState(fields: {
  agentId: Bytes32;
  ensNamehash: Bytes32;
  account: Address;
  totalBond: bigint;
  reservedBond: bigint;
  reportedFiatLiquidity: bigint;
  outstandingExposure: bigint;
  availability: SettlerAvailability;
  strategyId: StrategyId;
  minMarginBps: bigint;
}): AgentRuntimeState {
  return {
    ...fields,
    availableBond: fields.totalBond - fields.reservedBond,
    recentOutcomes: [],
  };
}

/**
 * Returns the first reason an order cannot be priced, before the fee is built.
 *
 * Inputs:
 *   strategy - Limits for this agent.
 *   state - Current balances and availability.
 *   request - Order, FX, and costs.
 *
 * Returns:
 *   A reason code, or null when pricing can continue.
 *
 * Errors: None.
 */
function firstDecline(strategy: StrategyConfig, state: AgentRuntimeState, request: QuoteRequest): string | null {
  if (state.availability !== "ACTIVE") return "INACTIVE";
  if (request.now > request.order.intent.deadline) return "EXPIRED_ORDER";
  if (request.fx.usdcDenominator <= 0n || request.fx.paiseNumerator < 0n) return "FX_RATE";
  if (request.now < request.fx.observedAt || request.now - request.fx.observedAt > request.fx.maxAgeSeconds) {
    return "STALE_FX";
  }
  if (request.requestedDebitUsdc <= 0n || request.requestedDebitUsdc > request.order.intent.maxDebitUsdc) {
    return "DEBIT_EXCEEDED";
  }
  if (request.riskBps < 0n || request.riskBps > strategy.maxRiskBps) return "RISK_TOO_HIGH";
  if (request.providerCostUsdc < 0n || request.operatingCostUsdc < 0n ||
      (request.fixedPayout && (request.fixedPayout.amountInrPaise <= 0n || request.fixedPayout.principalUsdc <= 0n ||
        request.fixedPayout.ttlSeconds <= 0n))) return "INVALID_AMOUNT";
  return null;
}

/**
 * Measures reserved bond against deposited bond.
 *
 * Inputs:
 *   state - Bond balances.
 *
 * Returns:
 *   Utilization in basis points. An empty deposit is treated as fully used.
 *
 * Errors: None.
 */
function utilizationBps(state: AgentRuntimeState): bigint {
  if (state.totalBond === 0n) return BPS;
  return state.reservedBond * BPS / state.totalBond;
}

/**
 * Reads a stable code from a thrown pricing error.
 *
 * Inputs:
 *   error - Value caught while pricing.
 *
 * Returns:
 *   MarketError.code, or AGENT_ERROR.
 *
 * Errors: None.
 */
function errorCode(error: unknown): string {
  if (error instanceof MarketError) return error.code;
  return "AGENT_ERROR";
}
