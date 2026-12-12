import { keccak256, toBytes, type Hex } from "viem";
import { SelectionMode, type Bytes32, type Eip712Domain, type ExecutionPolicy, type Order } from "@payblo/shared";
import {
  ALPHA,
  BETA,
  GAMMA,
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
import { resolveIdentity, type EthCall, type RegistrySnapshot } from "./identity.ts";
import {
  ABSTAIN,
  askJev,
  buildModelRequest,
  describeCandidate,
  fetchJevTransport,
  MAX_JEV_CANDIDATES,
  preferenceAllows,
  type ClosedCandidate,
  type JevCallResult,
  type JevConfig,
  type JevTransport,
} from "../intelligence/jev.ts";
import { candidateHistory, type AgentHistory, type PaymentModelContext, type SettlerEvidence } from "../memory.ts";

export type FreshVerification = "PASSED" | "REJECTED" | "SKIPPED";

/** INJECTED comes from readState. LOCAL_SIMULATED is the in-process agent object and cannot authorize a live transaction. */
export type StateSource = "INJECTED" | "LOCAL_SIMULATED";

export type TrustedSnapshot = {
  order: Order;
  now: bigint;
  fx: FxRate;
  consumedNonces: ReadonlySet<string>;
  agents: ReadonlyMap<string, AgentRuntimeState>;
};

export type AuctionDecision = {
  orderId: string;
  decisionId: string;
  inputStateHash: string;
  candidateSetHash: string;
  freshStateHash: string;
  deterministicCandidateId: string | null;
  jevCandidateId: string | null;
  selectedCandidateId: string | null;
  requestedModel: string | null;
  returnedModel: string | null;
  confidenceBps: bigint | null;
  probabilitiesBps: Readonly<Record<string, bigint>> | null;
  modelLatencyMs: bigint | null;
  inputTokens: number | null;
  outputTokens: number | null;
  fallbackReason: string | null;
  freshVerification: FreshVerification;
  stateSource: StateSource;
  receipt: ReturnType<typeof decisionFromRank>;
  rank: RankResult;
  selectionMode: SelectionMode;
  decidedAt: bigint;
  summary: string;
  executionStatus: "NOT_EXECUTED";
  liveAdmission: "UNVERIFIED" | "VERIFIED" | "SIMULATED" | "REJECTED";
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
  /**
   * Verified memory keyed by lowercase settler, plus minimized payment facts. It only adds facts to
   * the JEV request. It never adds a candidate or changes eligibility, profile or fallback.
   */
  memory?: {
    agents?: ReadonlyMap<string, AgentHistory>;
    evidence?: ReadonlyMap<string, SettlerEvidence>;
    payment?: PaymentModelContext;
  };
  consumedNonces?: ReadonlySet<string>;
  jev?: { config: JevConfig; transport?: JevTransport };
  readState?: () => Promise<TrustedSnapshot> | TrustedSnapshot;
  /** resolve defaults to the ENS identity gate. Tests inject one; production does not. */
  identity?: { call: EthCall; readRegistry: () => Promise<RegistrySnapshot>; resolve?: typeof resolveIdentity };
};

/**
 * Asks every agent for a quote, ranks the eligible ones, and abstains when none qualify.
 *
 * Inputs:
 *   input - Order, agents, injected signers, FX request, policy, and a response deadline.
 *   Signers only sign quotes. JEV may rank an already eligible set. This function does not send a transaction.
 *
 * Returns:
 *   A decision receipt, score breakdown, rejections, and execution status NOT_EXECUTED.
 *
 * Errors: None. A failed agent, a slow agent, or a bad model response is recorded and cannot authorize a payout.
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

  const prepared = offers.map(({ offer, agent, latencyMs }) => {
    const estimate = estimateFailureBps(input.reliability?.get(agent.state.account.toLowerCase()) ?? [], input.request.now);
    return { offer: sealOffer(offer), agent, latencyMs, estimate };
  });
  const registry = input.identity ? await input.identity.readRegistry() : null;
  const checks = await Promise.all(prepared.map(async (item) => {
    const identityReasons = input.identity
      ? (await (input.identity.resolve ?? resolveIdentity)(strategyName(item.agent), input.identity.call, input.request.now)).reasons
      : [];
    const membership = registry?.agents.get(item.agent.state.account.toLowerCase());
    const membershipReasons = registry
      ? membershipReasonsFor(item, membership, registry.source)
      : [];
    const eligibility = await checkQuote(
      input.order,
      item.offer.signed,
      item.agent.state,
      input.policy,
      input.request.now,
      contextFor(input, item.agent.state, membership ? { registered: true, ensNamehash: membership.ensNamehash } : registry ? { registered: false, ensNamehash: item.agent.state.ensNamehash } : undefined),
    );
    const reasons = [...eligibility.reasons, ...identityReasons, ...membershipReasons];
    return {
      offer: item.offer,
      latencyMs: item.latencyMs,
      trustedFailureBps: item.estimate.failureBps,
      eligibility: { eligible: eligibility.eligible && reasons.length === eligibility.reasons.length, reasons: [...new Set(reasons)] },
    };
  }));
  const ranked = rankQuotes(checks, profile, input.latencyPaisePerMs);
  const rank = { ...ranked, rejected: [...rejected, ...ranked.rejected] };
  const inputStateHash = hashAuctionInputs(input);
  const closed = closedCandidates(rank, prepared, input.request.now, input.memory);
  const modelState = buildModelRequest(
    input.jev ? input.jev.config.model : "local",
    input.order.intent.riskPreference,
    closed,
    input.memory?.payment,
  );
  const decision = await advise(input, profile, rank, inputStateHash, modelState.candidateSetHash, closed, modelState.body, prepared);
  const selected = decision.selectedCandidateId;
  const selectedOk = selected !== null && rank.eligible.some((item) => item.offer.candidateId === selected);
  const liveAdmission = !input.identity
    ? "UNVERIFIED"
    : !selectedOk
      ? "REJECTED"
      : registry?.source === "INJECTED"
        ? "VERIFIED"
        : "SIMULATED";
  return { ...decision, liveAdmission };
}

type PreparedOffer = {
  offer: QuoteOffer;
  agent: SettlerAgent;
  latencyMs: bigint;
  estimate: { failureBps: bigint; observedSamples: bigint };
};

type ModelFacts = {
  call: JevCallResult | null;
  requestedModel: string | null;
  jevCandidateId: string | null;
  choice: ClosedCandidate | null;
};

/**
 * Asks JEV only when at least two quotes are eligible, then rechecks the choice.
 *
 * Inputs:
 *   input - Auction request. The optional reader supplies fresh state after the model returns.
 *   profile - Scoring profile derived from the customer preference.
 *   rank - Deterministic ranking. Its winner is the fallback.
 *   inputStateHash - Hash of the auction inputs taken before the model call.
 *   candidateSetHash - Hash of the closed candidate state.
 *   closed - Eligible quotes with opaque local ids, in rank order.
 *   body - Canonical model request. It is sent only when a call is made.
 *
 * Returns:
 *   The auction decision. executionStatus is NOT_EXECUTED.
 *
 * Errors: None.
 */
async function advise(
  input: AuctionInput,
  profile: RiskProfile,
  rank: RankResult,
  inputStateHash: Hex,
  candidateSetHash: Hex,
  closed: readonly ClosedCandidate[],
  body: string,
  prepared: readonly PreparedOffer[],
): Promise<AuctionDecision> {
  const baseline = closed[0] ?? null;
  if (!baseline || closed.length === 0) {
    return pack(input, rank, inputStateHash, candidateSetHash, {
      mode: SelectionMode.ABSTAINED,
      selected: null,
      freshHash: inputStateHash,
      freshVerification: "SKIPPED",
      summary: "No eligible quote.",
      facts: emptyFacts(),
      fallbackReason: null,
    });
  }
  const jev = input.jev;
  if (!jev?.config.enabled || closed.length < 2) {
    return confirmBaseline(input, profile, rank, inputStateHash, candidateSetHash, closed, baseline, emptyFacts(), null, prepared);
  }
  if (closed.length > MAX_JEV_CANDIDATES) {
    return confirmBaseline(input, profile, rank, inputStateHash, candidateSetHash, closed, baseline, emptyFacts(), "CANDIDATE_LIMIT", prepared);
  }
  const call = await askJev(jev.config, body, jev.transport ?? fetchJevTransport, closed.map((item) => item.localId));
  const facts: ModelFacts = {
    call,
    requestedModel: jev.config.apiKey ? jev.config.model : null,
    jevCandidateId: null,
    choice: null,
  };
  if (!call.ok) {
    return confirmBaseline(input, profile, rank, inputStateHash, candidateSetHash, closed, baseline, facts, call.reason, prepared);
  }
  if (call.choice === ABSTAIN) {
    return pack(input, rank, inputStateHash, candidateSetHash, {
      mode: SelectionMode.ABSTAINED,
      selected: null,
      freshHash: inputStateHash,
      freshVerification: "SKIPPED",
      summary: "JEV abstained. No candidate proposed.",
      facts,
      fallbackReason: "ABSTAINED",
    });
  }
  const choice = closed.find((item) => item.localId === call.choice) ?? null;
  facts.choice = choice;
  facts.jevCandidateId = choice?.candidateId ?? null;
  if (!choice) {
    return confirmBaseline(input, profile, rank, inputStateHash, candidateSetHash, closed, baseline, facts, "UNKNOWN_CANDIDATE", prepared);
  }
  const live = await freshEligible(input, closed, prepared);
  if (preferenceAllows(profile, choice, live.eligible)) {
    return pack(input, rank, inputStateHash, candidateSetHash, {
      mode: SelectionMode.JEV_ASSISTED,
      selected: choice,
      freshHash: live.hash,
      freshVerification: "PASSED",
      summary: `JEV selected ${describeCandidate(choice)}. This is not an authorization.`,
      facts,
      fallbackReason: null,
    });
  }
  const reason = live.eligible.some((item) => item.localId === choice.localId) ? "PREFERENCE_VIOLATION" : "STALE_STATE";
  if (choice.localId !== baseline.localId && preferenceAllows(profile, baseline, live.eligible)) {
    return pack(input, rank, inputStateHash, candidateSetHash, {
      mode: SelectionMode.FALLBACK,
      selected: baseline,
      freshHash: live.hash,
      freshVerification: "PASSED",
      summary: `Fell back to ${describeCandidate(baseline)} after ${reason}.`,
      facts,
      fallbackReason: reason,
    });
  }
  return pack(input, rank, inputStateHash, candidateSetHash, {
    mode: SelectionMode.ABSTAINED,
    selected: null,
    freshHash: live.hash,
    freshVerification: "REJECTED",
    summary: "No safe candidate remained after fresh verification.",
    facts,
    fallbackReason: reason,
  });
}

/**
 * Rechecks the deterministic winner and uses it only when it is still allowed.
 *
 * Inputs:
 *   input - Auction request.
 *   profile - Scoring profile.
 *   rank - Deterministic rank.
 *   inputStateHash - Hash taken before any model call.
 *   candidateSetHash - Hash of the closed set.
 *   closed - Eligible quotes.
 *   baseline - Deterministic preferred quote.
 *   facts - Model call details. Null fields mean no call.
 *   fallbackReason - Why the model choice was not used, or null for a deterministic auction.
 *   prepared - Signed quotes from this auction, used for the fresh eligibility check.
 *
 * Returns:
 *   A DETERMINISTIC, FALLBACK, or ABSTAINED decision.
 *
 * Errors: None.
 */
async function confirmBaseline(
  input: AuctionInput,
  profile: RiskProfile,
  rank: RankResult,
  inputStateHash: Hex,
  candidateSetHash: Hex,
  closed: readonly ClosedCandidate[],
  baseline: ClosedCandidate,
  facts: ModelFacts,
  fallbackReason: string | null,
  prepared: readonly PreparedOffer[],
): Promise<AuctionDecision> {
  const live = await freshEligible(input, closed, prepared);
  const mode = fallbackReason ? SelectionMode.FALLBACK : SelectionMode.DETERMINISTIC;
  if (preferenceAllows(profile, baseline, live.eligible)) {
    const summary = fallbackReason
      ? `Fell back to ${describeCandidate(baseline)} after ${fallbackReason}.`
      : describeCandidate(baseline);
    return pack(input, rank, inputStateHash, candidateSetHash, {
      mode,
      selected: baseline,
      freshHash: live.hash,
      freshVerification: "PASSED",
      summary,
      facts,
      fallbackReason,
    });
  }
  return pack(input, rank, inputStateHash, candidateSetHash, {
    mode: SelectionMode.ABSTAINED,
    selected: null,
    freshHash: live.hash,
    freshVerification: "REJECTED",
    summary: "No safe candidate remained after fresh verification.",
    facts,
    fallbackReason: fallbackReason ?? "STALE_STATE",
  });
}

/**
 * Reads a new snapshot and keeps only closed quotes that are still eligible.
 *
 * Inputs:
 *   input - Auction request and the injected reader.
 *   closed - Candidate set sent to the model, or ranked locally.
 *   prepared - Signed quotes from this auction.
 *
 * Returns:
 *   Quotes that pass checkQuote on the new snapshot, and the hash of that snapshot.
 *
 * Errors: None. A missing agent is not eligible.
 */
async function freshEligible(
  input: AuctionInput,
  closed: readonly ClosedCandidate[],
  prepared: readonly PreparedOffer[],
): Promise<{ eligible: ClosedCandidate[]; hash: Hex }> {
  let snapshot: TrustedSnapshot;
  try {
    snapshot = await loadFresh(input);
  } catch {
    return { eligible: [], hash: hashAuctionInputs(input) };
  }
  const eligible: ClosedCandidate[] = [];
  for (const candidate of closed) {
    const match = prepared.find((entry) => entry.offer.candidateId === candidate.candidateId);
    if (!match) continue;
    const state = snapshot.agents.get(match.agent.state.account.toLowerCase());
    if (!state) continue;
    const eligibility = await checkQuote(
      snapshot.order,
      match.offer.signed,
      state,
      input.policy,
      snapshot.now,
      {
        domain: input.domain,
        fx: snapshot.fx,
        spentTodayUsdc: 0n,
        consumedNonces: snapshot.consumedNonces,
        registered: true,
        ensNamehash: state.ensNamehash,
      },
    );
    if (eligibility.eligible) eligible.push(candidate);
  }
  return { eligible, hash: hashAuctionInputs(input, snapshot) };
}

/**
 * Reads trusted state after a decision, using the injected reader when one was supplied.
 *
 * Inputs:
 *   input - Auction request. Without readState, the snapshot is local agent memory and is marked LOCAL_SIMULATED.
 *
 * Returns:
 *   Order, time, FX, consumed nonces, and agent state keyed by account.
 *
 * Errors: None.
 */
async function loadFresh(input: AuctionInput): Promise<TrustedSnapshot> {
  if (input.readState) return input.readState();
  return {
    order: input.order,
    now: input.request.now,
    fx: input.request.fx,
    consumedNonces: input.consumedNonces ?? new Set(),
    agents: new Map(input.agents.map((agent) => [agent.state.account.toLowerCase(), agent.state])),
  };
}

/**
 * Builds the recorded decision. The shared receipt uses the verified state hash.
 *
 * Inputs:
 *   input - Auction request.
 *   rank - Rank result whose eligible ids contain any selection.
 *   inputStateHash - Hash from before the model call.
 *   candidateSetHash - Hash of the closed set.
 *   outcome - Mode, selection, fresh hash, and model facts.
 *
 * Returns:
 *   An auction decision with execution status NOT_EXECUTED.
 *
 * Errors:
 *   ProtocolError DECISION_REJECTED - If the receipt leaves the eligible set.
 */
function pack(
  input: AuctionInput,
  rank: RankResult,
  inputStateHash: Hex,
  candidateSetHash: Hex,
  outcome: {
    mode: SelectionMode;
    selected: ClosedCandidate | null;
    freshHash: Hex;
    freshVerification: FreshVerification;
    summary: string;
    facts: ModelFacts;
    fallbackReason: string | null;
  },
): AuctionDecision {
  const call = outcome.facts.call;
  const success = call && call.ok ? call : null;
  const receipt = decisionFromRank(input.order, rank, inputStateHash, input.request.now, {
    mode: outcome.mode,
    selectedCandidateId: outcome.selected?.candidateId ?? null,
    confidenceBps: success?.confidenceBps ?? null,
    modelLatencyMs: success?.latencyMs ?? (call && !call.ok ? call.latencyMs : null),
    summary: outcome.summary,
    stateHash: outcome.freshHash,
  });
  const selectedCandidateId = outcome.selected?.candidateId ?? null;
  return {
    orderId: input.order.orderId,
    decisionId: keccak256(toBytes(`${inputStateHash}:${candidateSetHash}:${outcome.mode}:${selectedCandidateId ?? ""}`)),
    inputStateHash,
    candidateSetHash,
    freshStateHash: outcome.freshHash,
    deterministicCandidateId: rank.selected?.offer.candidateId ?? null,
    jevCandidateId: outcome.facts.jevCandidateId,
    selectedCandidateId,
    requestedModel: outcome.facts.requestedModel,
    returnedModel: success?.returnedModel ?? null,
    confidenceBps: success?.confidenceBps ?? null,
    probabilitiesBps: success?.probabilitiesBps ?? null,
    modelLatencyMs: success?.latencyMs ?? (call && !call.ok ? call.latencyMs : null),
    inputTokens: success?.inputTokens ?? null,
    outputTokens: success?.outputTokens ?? null,
    fallbackReason: outcome.fallbackReason,
    freshVerification: outcome.freshVerification,
    stateSource: input.readState ? "INJECTED" : "LOCAL_SIMULATED",
    receipt,
    rank,
    selectionMode: outcome.mode,
    decidedAt: input.request.now,
    summary: outcome.summary,
    executionStatus: "NOT_EXECUTED",
    liveAdmission: "UNVERIFIED",
  };
}

/**
 * Rejects live execution that would trust in-process agent objects alone.
 *
 * Inputs:
 *   source - INJECTED or LOCAL_SIMULATED from the auction decision.
 *
 * Returns: nothing.
 *
 * Errors:
 *   MarketError LOCAL_SIMULATED - If no injected reader supplied the snapshot.
 */
export function assertLiveState(source: StateSource): void {
  if (source !== "INJECTED") {
    throw new MarketError("LOCAL_SIMULATED", "Live execution requires an injected state reader");
  }
}

/**
 * Copies a signed quote so a later mutation cannot change the closed set.
 *
 * Inputs:
 *   offer - Quote produced before the model call.
 *
 * Returns:
 *   A frozen copy of the quote, signature, and fee breakdown amounts.
 *
 * Errors: None.
 */
function sealOffer(offer: QuoteOffer): QuoteOffer {
  return Object.freeze({
    ...offer,
    signed: Object.freeze({
      signature: offer.signed.signature,
      quote: Object.freeze({ ...offer.signed.quote }),
    }),
  });
}

/**
 * Returns model facts for an auction that did not call JEV.
 *
 * Inputs: none.
 *
 * Returns:
 *   Null call, model, and choice fields.
 *
 * Errors: None.
 */
function emptyFacts(): ModelFacts {
  return { call: null, requestedModel: null, jevCandidateId: null, choice: null };
}

/**
 * Assigns opaque local ids in rank order and copies trusted quote facts.
 *
 * Inputs:
 *   rank - Eligible quotes, best first.
 *   prepared - Quote latency, failure estimate, and bond snapshot from before the model call.
 *   now - Unix time in seconds when the set was closed.
 *   memory - Optional verified memory. When it holds agents or evidence, every candidate carries
 *   history, with zero counts for a settler that has none.
 *
 * Returns:
 *   The closed candidate set. Ids are c1, c2, and so on.
 *
 * Errors: None.
 */
function closedCandidates(
  rank: RankResult,
  prepared: readonly PreparedOffer[],
  now: bigint,
  memory?: AuctionInput["memory"],
): ClosedCandidate[] {
  const withHistory = memory?.agents !== undefined || memory?.evidence !== undefined;
  return rank.eligible.map((item, index) => {
    const source = prepared.find((entry) => entry.offer.candidateId === item.offer.candidateId);
    const age = source && now >= source.offer.quotedAt ? now - source.offer.quotedAt : 0n;
    return {
      localId: `c${index + 1}`,
      candidateId: item.offer.candidateId,
      amountInrPaise: item.offer.signed.quote.amountInrPaise,
      principalUsdc: item.offer.signed.quote.principalUsdc,
      feeUsdc: item.offer.signed.quote.feeUsdc,
      quoteResponseLatencyMs: source?.latencyMs ?? null,
      trustedFailureBps: item.score.trustedFailureBps,
      observedSamples: source?.estimate.observedSamples ?? 0n,
      availableCollateralUsdc: source?.agent.state.availableBond ?? 0n,
      reportedFiatLiquidityPaise: source?.agent.state.reportedFiatLiquidity ?? 0n,
      quoteAgeSeconds: age,
      ...(withHistory
        ? {
          history: candidateHistory(
            memory?.agents?.get(item.offer.signed.quote.settler.toLowerCase()),
            memory?.evidence?.get(item.offer.signed.quote.settler.toLowerCase()),
          ),
        }
        : {}),
    };
  }).map((candidate) => Object.freeze(candidate));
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
function contextFor(
  input: AuctionInput,
  state: AgentRuntimeState,
  registry?: { registered: boolean; ensNamehash: Bytes32 },
): PolicyContext {
  return {
    domain: input.domain,
    fx: input.request.fx,
    spentTodayUsdc: 0n,
    consumedNonces: input.consumedNonces ?? new Set(),
    registered: registry ? registry.registered : true,
    ensNamehash: registry?.ensNamehash ?? state.ensNamehash,
  };
}

/**
 * Rejects live execution that has not passed an injected registry and ENS binding.
 *
 * Inputs:
 *   admission - UNVERIFIED, VERIFIED, SIMULATED, or REJECTED.
 *
 * Returns: nothing.
 *
 * Errors:
 *   MarketError LOCAL_SIMULATED - Unless admission is VERIFIED.
 */
export function assertLiveAdmission(admission: AuctionDecision["liveAdmission"]): void {
  if (admission !== "VERIFIED") {
    throw new MarketError("LOCAL_SIMULATED", "Live execution requires a verified ENS binding and an injected registry");
  }
}

/**
 * Reads the strategy ENS name stored for an agent.
 *
 * Inputs:
 *   agent - Settler whose strategy id selects the registered name.
 *
 * Returns:
 *   alpha.payblo.eth, beta.payblo.eth, or gamma.payblo.eth.
 *
 * Errors: None.
 */
function strategyName(agent: SettlerAgent): string {
  if (agent.state.strategyId === "BETA") return BETA.ensName;
  if (agent.state.strategyId === "GAMMA") return GAMMA.ensName;
  return ALPHA.ensName;
}

/**
 * Checks injected registry membership without treating a simulation as live proof.
 *
 * Inputs:
 *   item - Prepared quote.
 *   membership - Registry row for the settler account, if any.
 *   source - INJECTED or SIMULATED. Both can reject a quote. Only INJECTED can authorize later.
 *
 * Returns:
 *   Reason codes for a missing, inactive, or under-collateralized registry row.
 *
 * Errors: None.
 */
function membershipReasonsFor(
  item: PreparedOffer,
  membership: { active: boolean; ensNamehash: Bytes32; availableBond: bigint } | undefined,
  source: RegistrySnapshot["source"],
): string[] {
  void source;
  if (!membership) return ["NOT_REGISTERED"];
  const reasons: string[] = [];
  if (!membership.active) reasons.push("REGISTRY_INACTIVE");
  if (membership.ensNamehash.toLowerCase() !== item.agent.state.ensNamehash.toLowerCase()) reasons.push("IDENTITY_MISMATCH");
  if (item.offer.signed.quote.principalUsdc > membership.availableBond) reasons.push("INSUFFICIENT_COLLATERAL");
  return reasons;
}

/**
 * Hashes the auction inputs without a raw recipient identifier.
 *
 * Inputs:
 *   input - Order id, FX, time, and agent bond snapshots.
 *   view - Fresh snapshot. When omitted, the hash uses the auction input.
 *
 * Returns:
 *   A 32-byte hash.
 *
 * Errors: None.
 */
function hashAuctionInputs(input: AuctionInput, view?: TrustedSnapshot): Hex {
  const order = view?.order ?? input.order;
  const now = view?.now ?? input.request.now;
  const fx = view?.fx ?? input.request.fx;
  const states = view ? [...view.agents.values()] : input.agents.map((agent) => agent.state);
  const agents = states.map((state) => snapshot(state)).sort().join("|");
  const text = [
    order.orderId,
    order.attempt.toString(10),
    order.state,
    now.toString(10),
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
