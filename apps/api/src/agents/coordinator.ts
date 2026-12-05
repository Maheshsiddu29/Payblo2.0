import { keccak256, toBytes } from "viem";
import { type Eip712Domain, type ExecutionPolicy, type Order } from "@payblo/shared";
import {
  type AgentRuntimeState,
  type FxRate,
  type QuoteOffer,
  type QuoteRequest,
  type QuoteSigner,
  type SettlerAgent,
  MarketError,
} from "./settler.ts";
import {
  decisionFromRank,
  estimateFailureBps,
  profileForPreference,
  rankQuotes,
  type RankResult,
  type ReliabilityObservation,
  type RiskProfile,
} from "../market/auction.ts";
import { checkQuote, type PolicyContext } from "../market/policy.ts";

export type AuctionDecision = {
  orderId: string;
  decisionId: string;
  inputStateHash: string;
  receipt: ReturnType<typeof decisionFromRank>;
  rank: RankResult;
  selectionMode: "DETERMINISTIC" | "ABSTAINED";
  decidedAt: bigint;
  summary: string;
  executionStatus: "NOT_EXECUTED";
};

export type AuctionInput = {
  order: Order;
  agents: readonly SettlerAgent[];
  signers: ReadonlyMap<string, QuoteSigner>;
  request: QuoteRequest;
  policy: ExecutionPolicy;
  domain: Eip712Domain;
  profile?: RiskProfile;
  deadlineMs: number;
  latencyPaisePerMs: bigint;
  reliability?: ReadonlyMap<string, readonly ReliabilityObservation[]>;
  consumedNonces?: ReadonlySet<string>;
};

/**
 * Asks every agent for a quote, ranks the eligible ones, and abstains when none qualify.
 *
 * Inputs:
 *   input - Order, agents, injected signers, FX request, policy, and a response deadline.
 *   Signers only sign quotes. This function does not send a transaction.
 *
 * Returns:
 *   A decision receipt, score breakdown, rejections, and execution status NOT_EXECUTED.
 *
 * Errors: None. A failed or slow agent is recorded as a rejection.
 */
export async function runAuction(input: AuctionInput): Promise<AuctionDecision> {
  const profile = input.profile ?? profileForPreference(input.order.intent.riskPreference);
  const settled = await Promise.allSettled(input.agents.map((agent) => requestQuote(agent, input)));
  const offers: { offer: QuoteOffer; agent: SettlerAgent; latencyMs: bigint }[] = [];
  const rejected: RankResult["rejected"][number][] = [];
  settled.forEach((result, index) => {
    const agent = input.agents[index];
    if (!agent) return;
    if (result.status === "rejected") {
      rejected.push({
        candidateId: agent.state.agentId,
        reasons: [result.reason instanceof MarketError ? result.reason.code : "AGENT_FAILED"],
      });
      return;
    }
    if (!result.value.result.ok) {
      rejected.push({ candidateId: agent.state.agentId, reasons: [result.value.result.reason] });
      return;
    }
    offers.push({ offer: result.value.result, agent, latencyMs: result.value.latencyMs });
  });

  const checks = await Promise.all(offers.map(async ({ offer, agent, latencyMs }) => ({
    offer,
    latencyMs,
    trustedFailureBps: estimateFailureBps(input.reliability?.get(agent.state.account.toLowerCase()) ?? []).failureBps,
    eligibility: await checkQuote(input.order, offer.signed, agent.state, input.policy, input.request.now, contextFor(input, agent.state)),
  })));
  const ranked = rankQuotes(checks, profile, input.latencyPaisePerMs);
  const rank = { ...ranked, rejected: [...rejected, ...ranked.rejected] };
  const inputStateHash = hashAuctionInputs(input);
  const receipt = decisionFromRank(input.order, { ...rank, rejected: ranked.rejected }, inputStateHash, input.request.now);
  return {
    orderId: input.order.orderId,
    decisionId: keccak256(toBytes(`${inputStateHash}:${rank.eligible.map((item) => item.offer.candidateId).join(",")}`)),
    inputStateHash,
    receipt,
    rank,
    selectionMode: rank.selected ? "DETERMINISTIC" : "ABSTAINED",
    decidedAt: input.request.now,
    summary: rank.summary,
    executionStatus: "NOT_EXECUTED",
  };
}

/**
 * Requests one quote and stops waiting after the auction deadline.
 *
 * Inputs:
 *   agent - Settler runtime.
 *   input - Shared auction request and that agent's signer.
 *
 * Returns:
 *   The quote result and the measured wait in milliseconds.
 *
 * Errors:
 *   MarketError AGENT_TIMEOUT - If the agent does not answer in time.
 *   MarketError AGENT_FAILED - If the agent has no signer.
 */
async function requestQuote(agent: SettlerAgent, input: AuctionInput): Promise<{
  result: Awaited<ReturnType<SettlerAgent["quote"]>>;
  latencyMs: bigint;
}> {
  const signer = input.signers.get(agent.state.account.toLowerCase());
  if (!signer) throw new MarketError("AGENT_FAILED", "Agent has no signer");
  const started = Date.now();
  const result = await withDeadline(agent.quote(input.request, signer, input.domain), input.deadlineMs);
  return { result, latencyMs: BigInt(Math.max(0, Date.now() - started)) };
}

/**
 * Builds the policy context for one agent from the auction input.
 *
 * Inputs:
 *   input - Auction request.
 *   state - Agent snapshot after it quoted. The nonce has already advanced.
 *
 * Returns:
 *   Registry and FX context. The used nonce is marked consumed.
 *
 * Errors: None.
 */
function contextFor(input: AuctionInput, state: AgentRuntimeState): PolicyContext {
  return {
    domain: input.domain,
    fx: input.request.fx,
    spentTodayUsdc: 0n,
    consumedNonces: input.consumedNonces ?? new Set(),
    registered: true,
    ensNamehash: state.ensNamehash,
  };
}

/**
 * Hashes the auction inputs without a raw recipient identifier.
 *
 * Inputs:
 *   input - Order id, FX, time, and agent bond snapshots.
 *
 * Returns:
 *   A 32-byte hash.
 *
 * Errors: None.
 */
function hashAuctionInputs(input: AuctionInput): `0x${string}` {
  const agents = [...input.agents]
    .map((agent) => snapshot(agent.state))
    .sort()
    .join("|");
  const fx = input.request.fx;
  const text = [
    input.order.orderId,
    input.order.attempt.toString(10),
    input.request.now.toString(10),
    fx.observedAt.toString(10),
    fx.paiseNumerator.toString(10),
    fx.usdcDenominator.toString(10),
    agents,
  ].join("|");
  return keccak256(toBytes(text));
}

/**
 * Serializes the bond snapshot used in the input hash.
 *
 * Inputs:
 *   state - Agent balances and identity.
 *
 * Returns:
 *   One stable line.
 *
 * Errors: None.
 */
function snapshot(state: AgentRuntimeState): string {
  return [
    state.account.toLowerCase(),
    state.availableBond.toString(10),
    state.reservedBond.toString(10),
    state.reportedFiatLiquidity.toString(10),
    state.availability,
  ].join(",");
}

/**
 * Rejects work that outlives the auction deadline.
 *
 * Inputs:
 *   work - Agent quote promise.
 *   deadlineMs - Maximum wait in milliseconds.
 *
 * Returns:
 *   The quote result.
 *
 * Errors:
 *   MarketError AGENT_TIMEOUT - If the deadline passes first.
 */
function withDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    void work.then(() => undefined, () => undefined);
    return Promise.reject(new MarketError("AGENT_TIMEOUT", "Agent did not respond"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new MarketError("AGENT_TIMEOUT", "Agent did not respond")), deadlineMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
