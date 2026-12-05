import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLockedOrder,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type ExecutionPolicy,
  type Order,
} from "@payblo/shared";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, toBytes } from "viem";
import {
  ALPHA,
  BETA,
  GAMMA,
  agentState,
  calculateFee,
  createSettler,
  inrForPrincipal,
  MarketError,
  type AgentRuntimeState,
  type FxRate,
  type QuoteRequest,
  type QuoteSigner,
  type SettlerAgent,
  type StrategyConfig,
} from "../src/agents/settler.ts";
import { runAuction } from "../src/agents/coordinator.ts";
import { estimateFailureBps, profileForPreference, rankQuotes, scoreQuote } from "../src/market/auction.ts";
import { checkQuote, type PolicyContext } from "../src/market/policy.ts";

const NOW = 1_700_000_000n;
const DEBIT = 100_000_000n;
const DOMAIN: Eip712Domain = {
  chainId: 296n,
  verifyingContract: "0x0000000000000000000000000000000000000b01",
};

const TEST_KEYS = {
  alpha: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  beta: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  gamma: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
} as const;

/**
 * Signs quotes with a public development key. This is not a live credential.
 *
 * Inputs:
 *   key - Test private key.
 *
 * Returns:
 *   A signer that returns an EIP-712 quote signature.
 *
 * Errors: None.
 */
function testSigner(key: `0x${string}`): QuoteSigner {
  const account = privateKeyToAccount(key);
  return (quote, domain) => account.signTypedData({
    domain: {
      name: "Payblo",
      version: "1",
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },
    types: {
      Quote: [
        { name: "orderId", type: "bytes32" },
        { name: "attempt", type: "uint256" },
        { name: "settler", type: "address" },
        { name: "recipientCommitment", type: "bytes32" },
        { name: "settlementAsset", type: "address" },
        { name: "principalUsdc", type: "uint256" },
        { name: "feeUsdc", type: "uint256" },
        { name: "amountInrPaise", type: "uint256" },
        { name: "expiry", type: "uint256" },
        { name: "nonce", type: "uint256" },
      ],
    },
    primaryType: "Quote",
    message: quote,
  });
}

/**
 * Builds a synthetic order and pricing request.
 *
 * Inputs:
 *   account - Settler used only to size the fixture. The order owner is separate.
 *
 * Returns:
 *   Order, request, policy, and FX labelled as test data.
 *
 * Errors: None.
 */
function fixture(): { order: Order; request: QuoteRequest; policy: ExecutionPolicy; fx: FxRate; asset: Address } {
  const asset = "0x0000000000000000000000000000000000000a11" as Address;
  const order = createLockedOrder(`0x${"11".repeat(32)}`, {
    intentId: `0x${"22".repeat(32)}`,
    owner: "0x0000000000000000000000000000000000000c01" as Address,
    recipientCommitment: `0x${"33".repeat(32)}`,
    settlementAsset: asset,
    maxDebitUsdc: 110_000_000n,
    maxFeeUsdc: 5_000_000n,
    minInrPaise: 100_000n,
    riskPreference: "BALANCED",
    deadline: NOW + 86_400n,
  });
  const fx: FxRate = {
    paiseNumerator: 8_350n,
    usdcDenominator: 1_000_000n,
    observedAt: NOW,
    maxAgeSeconds: 3_600n,
  };
  const request: QuoteRequest = {
    order,
    requestedDebitUsdc: DEBIT,
    fx,
    providerCostUsdc: 0n,
    operatingCostUsdc: 0n,
    riskBps: 200n,
    now: NOW,
  };
  const policy: ExecutionPolicy = {
    maxOrderAmount: 200_000_000n,
    maxDailySpend: 1_000_000_000n,
    maxFee: 5_000_000n,
    maxSlippageBps: 10_000n,
    allowedAssets: [asset],
    allowedChains: [296n],
    expiry: NOW + 86_400n,
  };
  return { order, request, policy, fx, asset };
}

/**
 * Builds an agent with plenty of simulated fiat and bond.
 *
 * Inputs:
 *   strategy - Alpha, Beta, or Gamma parameters.
 *   account - Test address.
 *   reservedBond - Bond already reserved, in native units.
 *
 * Returns:
 *   A settler runtime.
 *
 * Errors: None.
 */
function makeAgent(strategy: StrategyConfig, account: Address, reservedBond = 0n): SettlerAgent {
  return createSettler(strategy, agentState({
    agentId: keccak256(toBytes(strategy.id)) as Bytes32,
    ensNamehash: keccak256(toBytes(`${strategy.id}.eth`)) as Bytes32,
    account,
    totalBond: 200_000_000n,
    reservedBond,
    reportedFiatLiquidity: 50_000_000n,
    outstandingExposure: 0n,
    availability: "ACTIVE",
    strategyId: strategy.id,
    minMarginBps: strategy.minMarginBps,
  }));
}

/**
 * Confirms Alpha and Beta quote different fees from the same inputs.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the fees match or the INR amounts are not the fixed-point values.
 */
function strategiesQuoteDifferentPrices(): void {
  const { request } = fixture();
  const alpha = calculateFee(ALPHA, baseState(ALPHA, 0n), request);
  const beta = calculateFee(BETA, baseState(BETA, 0n), request);
  const gamma = calculateFee(GAMMA, baseState(GAMMA, 0n), request);
  assert.equal(alpha.feeUsdc, 550_000n);
  assert.equal(gamma.feeUsdc, 600_000n);
  assert.equal(beta.feeUsdc, 1_500_000n);
  assert.equal(alpha.amountInrPaise, inrForPrincipal(alpha.principalUsdc, request.fx));
  assert.equal(alpha.amountInrPaise, 830_407n);
  assert.equal(gamma.amountInrPaise, 829_990n);
  assert.equal(beta.amountInrPaise, 822_475n);
  assert.ok(alpha.amountInrPaise > gamma.amountInrPaise);
  assert.ok(gamma.amountInrPaise > beta.amountInrPaise);
}

/**
 * Confirms Gamma charges more when bond utilization is high.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the scarce inventory is not more expensive.
 */
function gammaRepricesWithInventory(): void {
  const { request } = fixture();
  const loose = calculateFee(GAMMA, baseState(GAMMA, 0n), request);
  const scarce = calculateFee(GAMMA, baseState(GAMMA, 50_000_000n), request);
  assert.ok(scarce.feeUsdc > loose.feeUsdc);
}

/**
 * Confirms declines for liquidity, collateral, and margin.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a bad order is accepted.
 */
function declinesUnsafeOrders(): void {
  const { request } = fixture();
  const poorFiat = baseState(ALPHA, 0n);
  poorFiat.reportedFiatLiquidity = 1_000n;
  assert.throws(() => calculateFee(ALPHA, poorFiat, request), (error: unknown) =>
    error instanceof MarketError && error.code === "INSUFFICIENT_LIQUIDITY");
  const poorBond = baseState(ALPHA, 0n);
  poorBond.totalBond = 100n;
  poorBond.availableBond = 100n;
  assert.throws(() => calculateFee(ALPHA, poorBond, request), (error: unknown) =>
    error instanceof MarketError && error.code === "INSUFFICIENT_COLLATERAL");
  const harsh = { ...ALPHA, minMarginBps: 5_000n };
  assert.throws(() => calculateFee(harsh, baseState(ALPHA, 0n), request), (error: unknown) =>
    error instanceof MarketError && error.code === "BELOW_MARGIN");
}

/**
 * Confirms two agents do not share nonce or bond state.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If quoting one agent changes the other.
 */
async function agentsKeepIndependentState(): Promise<void> {
  const { request } = fixture();
  const alphaAccount = privateKeyToAccount(TEST_KEYS.alpha).address;
  const betaAccount = privateKeyToAccount(TEST_KEYS.beta).address;
  const alpha = makeAgent(ALPHA, alphaAccount);
  const beta = makeAgent(BETA, betaAccount);
  const [first, second] = await Promise.all([
    alpha.quote(request, testSigner(TEST_KEYS.alpha), DOMAIN),
    alpha.quote(request, testSigner(TEST_KEYS.alpha), DOMAIN),
  ]);
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.notEqual(first.signed.quote.nonce, second.signed.quote.nonce);
  assert.ok(first.signed.quote.nonce > 1_000_000n);
  assert.ok(second.signed.quote.nonce > 1_000_000n);
  const betaOffer = await beta.quote(request, testSigner(TEST_KEYS.beta), DOMAIN);
  assert.equal(betaOffer.ok, true);
  if (!betaOffer.ok) return;
  assert.notEqual(betaOffer.signed.quote.nonce, first.signed.quote.nonce);
  assert.equal(beta.state.reservedBond, 0n);
  assert.equal(alpha.state.reservedBond, 0n);
}

/**
 * Confirms a verified outcome releases local exposure and records the result.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the bond stays reserved.
 */
function outcomeUpdatesLocalState(): void {
  const alpha = makeAgent(ALPHA, privateKeyToAccount(TEST_KEYS.alpha).address);
  alpha.noteAssignment(1_000n);
  alpha.applyOutcome({
    orderId: `0x${"11".repeat(32)}`,
    attempt: 1n,
    status: "SUCCESS",
    principalUsdc: 1_000n,
    amountInrPaise: 100n,
  });
  assert.equal(alpha.state.reservedBond, 0n);
  assert.equal(alpha.state.outstandingExposure, 0n);
  assert.equal(alpha.state.recentOutcomes.length, 1);
}

/**
 * Confirms policy rejects unsafe quotes and accepts a signed Alpha quote.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a listed failure is accepted.
 */
async function policyRejectsUnsafeQuotes(): Promise<void> {
  const { order, request, policy } = fixture();
  const account = privateKeyToAccount(TEST_KEYS.alpha);
  const agent = makeAgent(ALPHA, account.address);
  const offer = await agent.quote(request, testSigner(TEST_KEYS.alpha), DOMAIN);
  assert.equal(offer.ok, true);
  if (!offer.ok) return;
  const context = policyContext(agent.state);
  const good = await checkQuote(order, offer.signed, agent.state, policy, NOW, context);
  assert.equal(good.eligible, true);

  const wrongKey = await checkQuote(order, {
    quote: offer.signed.quote,
    signature: await testSigner(TEST_KEYS.beta)(offer.signed.quote, DOMAIN),
  }, agent.state, policy, NOW, context);
  assert.ok(wrongKey.reasons.includes("INVALID_SIGNATURE"));

  const wrongCommitment = {
    ...offer.signed.quote,
    recipientCommitment: `0x${"44".repeat(32)}` as Bytes32,
  };
  const commitment = await checkQuote(order, {
    quote: wrongCommitment,
    signature: await testSigner(TEST_KEYS.alpha)(wrongCommitment, DOMAIN),
  }, agent.state, policy, NOW, context);
  assert.ok(commitment.reasons.includes("WRONG_COMMITMENT"));

  const wrongAttempt = { ...offer.signed.quote, attempt: 9n };
  const attempt = await checkQuote(order, {
    quote: wrongAttempt,
    signature: await testSigner(TEST_KEYS.alpha)(wrongAttempt, DOMAIN),
  }, agent.state, policy, NOW, context);
  assert.ok(attempt.reasons.includes("WRONG_ATTEMPT"));

  const expired = await checkQuote(order, offer.signed, agent.state, policy, NOW + 301n, {
    ...context,
    fx: { ...context.fx, maxAgeSeconds: 10_000n },
  });
  assert.ok(expired.reasons.includes("EXPIRED_QUOTE"));

  const expensive = { ...offer.signed.quote, feeUsdc: 6_000_000n, principalUsdc: 1_000n };
  const fee = await checkQuote(order, {
    quote: expensive,
    signature: await testSigner(TEST_KEYS.alpha)(expensive, DOMAIN),
  }, agent.state, policy, NOW, context);
  assert.ok(fee.reasons.includes("FEE_EXCEEDED") || fee.reasons.includes("BUDGET_EXCEEDED"));

  const small = { ...offer.signed.quote, amountInrPaise: 1n };
  const minimum = await checkQuote(order, {
    quote: small,
    signature: await testSigner(TEST_KEYS.alpha)(small, DOMAIN),
  }, agent.state, policy, NOW, context);
  assert.ok(minimum.reasons.includes("BELOW_MINIMUM"));

  agent.state.availability = "INACTIVE";
  const inactive = await checkQuote(order, offer.signed, agent.state, policy, NOW, context);
  assert.ok(inactive.reasons.includes("INACTIVE"));
  agent.state.availability = "ACTIVE";

  const stale = await checkQuote(order, offer.signed, agent.state, policy, NOW, {
    ...context,
    fx: { ...context.fx, observedAt: NOW - 10_000n, maxAgeSeconds: 10n },
  });
  assert.ok(stale.reasons.includes("STALE_FX"));

  const negative = { ...offer.signed.quote, principalUsdc: -1n };
  const badAmount = await checkQuote(order, {
    quote: negative,
    signature: `0x${"11".repeat(65)}` as `0x${string}`,
  }, agent.state, policy, NOW, context);
  assert.equal(badAmount.eligible, false);

  const replayed = await checkQuote(order, offer.signed, agent.state, policy, NOW, {
    ...context,
    consumedNonces: new Set([`${account.address.toLowerCase()}:${offer.signed.quote.nonce.toString(10)}`]),
  });
  assert.ok(replayed.reasons.includes("NONCE_REUSED"));
}

/**
 * Confirms risk profiles change the winner and ties are stable.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the expected agent does not win, or a tie flips.
 */
async function auctionRanksByProfile(): Promise<void> {
  const { order, request, policy } = fixture();
  const alphaAccount = privateKeyToAccount(TEST_KEYS.alpha);
  const betaAccount = privateKeyToAccount(TEST_KEYS.beta);
  const alpha = makeAgent(ALPHA, alphaAccount.address);
  const beta = makeAgent(BETA, betaAccount.address);
  const alphaOffer = await alpha.quote(request, testSigner(TEST_KEYS.alpha), DOMAIN);
  const betaOffer = await beta.quote(request, testSigner(TEST_KEYS.beta), DOMAIN);
  assert.equal(alphaOffer.ok && betaOffer.ok, true);
  if (!alphaOffer.ok || !betaOffer.ok) return;
  const contextAlpha = policyContext(alpha.state);
  const alphaCheck = {
    offer: alphaOffer,
    eligibility: await checkQuote(order, alphaOffer.signed, alpha.state, policy, NOW, contextAlpha),
    latencyMs: 50_000n,
    trustedFailureBps: 8_000n,
  };
  const betaCheck = {
    offer: betaOffer,
    eligibility: await checkQuote(order, betaOffer.signed, beta.state, policy, NOW, policyContext(beta.state)),
    latencyMs: 0n,
    trustedFailureBps: 8_000n,
  };
  const bestPrice = rankQuotes([alphaCheck, betaCheck], "BEST_PRICE", 100n);
  assert.equal(bestPrice.selected?.offer.signed.quote.settler.toLowerCase(), alphaAccount.address.toLowerCase());
  assert.equal(bestPrice.selected?.score.riskPenaltyPaise, 0n);
  assert.equal(bestPrice.selected?.score.latencyPenaltyPaise, 0n);
  assert.equal(bestPrice.selected?.score.score, alphaOffer.signed.quote.amountInrPaise);
  assert.equal(scoreQuote(alphaOffer, "BEST_PRICE", 50_000n, 100n, 8_000n).score, alphaOffer.signed.quote.amountInrPaise);

  const trusted = [
    { ...alphaCheck, latencyMs: null, trustedFailureBps: 8_000n },
    { ...betaCheck, latencyMs: null, trustedFailureBps: 500n },
  ];
  assert.equal(rankQuotes(trusted, "BEST_PRICE", 0n).selected?.offer.signed.quote.settler.toLowerCase(), alphaAccount.address.toLowerCase());
  assert.equal(rankQuotes(trusted, "BALANCED", 0n).selected?.offer.signed.quote.settler.toLowerCase(), betaAccount.address.toLowerCase());
  assert.equal(rankQuotes(trusted, "CONSERVATIVE", 0n).selected?.offer.signed.quote.settler.toLowerCase(), betaAccount.address.toLowerCase());
  assert.ok((rankQuotes(trusted, "BALANCED", 0n).selected?.score.riskPenaltyPaise ?? 0n) > 0n);
  assert.equal(profileForPreference("AGGRESSIVE"), "BEST_PRICE");

  const low = { ...alphaOffer, candidateId: "0x01" };
  const high = { ...alphaOffer, candidateId: "0x02" };
  const tied = rankQuotes([
    { offer: high, eligibility: { eligible: true, reasons: [] }, latencyMs: null, trustedFailureBps: 500n },
    { offer: low, eligibility: { eligible: true, reasons: [] }, latencyMs: null, trustedFailureBps: 500n },
  ], "BEST_PRICE", 0n);
  assert.equal(tied.selected?.offer.candidateId, "0x01");
  assert.equal(tied.eligible[0]?.score.score, tied.eligible[1]?.score.score);

  const invalid = rankQuotes([
    { offer: alphaOffer, eligibility: { eligible: false, reasons: ["EXPIRED_QUOTE"] }, latencyMs: null, trustedFailureBps: 500n },
  ], "BEST_PRICE", 0n);
  assert.equal(invalid.selected, null);
  assert.equal(invalid.rejected.length, 1);
}

/**
 * Confirms one failed agent does not stop the auction, and no transaction is marked executed.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the receipt does not match the winner or claims execution.
 */
async function coordinatorSurvivesAFailedAgent(): Promise<void> {
  const { order, request, policy } = fixture();
  const alphaAccount = privateKeyToAccount(TEST_KEYS.alpha);
  const betaAccount = privateKeyToAccount(TEST_KEYS.beta);
  const alpha = makeAgent(ALPHA, alphaAccount.address);
  const beta = makeAgent(BETA, betaAccount.address);
  const failing = makeAgent(GAMMA, privateKeyToAccount(TEST_KEYS.gamma).address);
  failing.quote = () => Promise.reject(new Error("agent down"));
  const decision = await runAuction({
    order,
    agents: [failing, alpha, beta],
    signers: new Map([
      [alphaAccount.address.toLowerCase(), testSigner(TEST_KEYS.alpha)],
      [betaAccount.address.toLowerCase(), testSigner(TEST_KEYS.beta)],
    ]),
    request,
    policy,
    domain: DOMAIN,
    profile: "BEST_PRICE",
    deadlineMs: 1_000,
    latencyPaisePerMs: 0n,
  });
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(decision.selectionMode, "DETERMINISTIC");
  assert.equal(decision.receipt.decision.selectedCandidateId, decision.rank.selected?.offer.candidateId);
  assert.equal(decision.rank.selected?.offer.signed.quote.settler.toLowerCase(), alphaAccount.address.toLowerCase());
  assert.ok(decision.rank.rejected.some((item) => item.reasons.includes("AGENT_FAILED")));
  assert.equal(decision.receipt.decision.modelLatencyMs, null);

  const broke = makeAgent(ALPHA, alphaAccount.address);
  broke.state.reportedFiatLiquidity = 0n;
  const other = makeAgent(BETA, betaAccount.address);
  other.state.reportedFiatLiquidity = 0n;
  const abstained = await runAuction({
    order,
    agents: [broke, other],
    signers: new Map([
      [alphaAccount.address.toLowerCase(), testSigner(TEST_KEYS.alpha)],
      [betaAccount.address.toLowerCase(), testSigner(TEST_KEYS.beta)],
    ]),
    request,
    policy,
    domain: DOMAIN,
    deadlineMs: 1_000,
    latencyPaisePerMs: 0n,
  });
  assert.equal(abstained.selectionMode, "ABSTAINED");
  assert.equal(abstained.receipt.decision.selectedCandidateId, null);
  assert.equal(abstained.executionStatus, "NOT_EXECUTED");
}

/**
 * Builds the bond snapshot used by pricing tests.
 *
 * Inputs:
 *   strategy - Strategy whose id is stored on the state.
 *   reservedBond - Reserved native units.
 *
 * Returns:
 *   Agent state with a zero address. Pricing does not sign.
 *
 * Errors: None.
 */
function baseState(strategy: StrategyConfig, reservedBond: bigint): AgentRuntimeState {
  return agentState({
    agentId: keccak256(toBytes(strategy.id)) as Bytes32,
    ensNamehash: keccak256(toBytes(`${strategy.id}.eth`)) as Bytes32,
    account: "0x0000000000000000000000000000000000000001",
    totalBond: 200_000_000n,
    reservedBond,
    reportedFiatLiquidity: 50_000_000n,
    outstandingExposure: 0n,
    availability: "ACTIVE",
    strategyId: strategy.id,
    minMarginBps: strategy.minMarginBps,
  });
}

/**
 * Builds a policy context that trusts the supplied agent snapshot.
 *
 * Inputs:
 *   state - Agent identity and balances.
 *
 * Returns:
 *   Context for checkQuote. ENS is not resolved.
 *
 * Errors: None.
 */
function policyContext(state: AgentRuntimeState): PolicyContext {
  return {
    domain: DOMAIN,
    fx: {
      paiseNumerator: 8_350n,
      usdcDenominator: 1_000_000n,
      observedAt: NOW,
      maxAgeSeconds: 3_600n,
    },
    spentTodayUsdc: 0n,
    consumedNonces: new Set(),
    registered: true,
    ensNamehash: state.ensNamehash,
  };
}

/**
 * Confirms the failure prior ignores pending, unknown, and synthetic rows.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a non-terminal or synthetic row changes the rate.
 */
function failureEstimateUsesTrustedTerminals(): void {
  assert.deepEqual(estimateFailureBps([]), { failureBps: 500n, observedSamples: 0n });
  assert.deepEqual(estimateFailureBps([
    { status: "PENDING", origin: "OBSERVED" },
    { status: "UNKNOWN", origin: "OBSERVED" },
    { status: "FINAL_FAILURE", origin: "SYNTHETIC" },
  ]), { failureBps: 500n, observedSamples: 0n });
  assert.deepEqual(estimateFailureBps([
    { status: "FINAL_FAILURE", origin: "OBSERVED" },
    { status: "PENDING", origin: "OBSERVED" },
    { status: "FINAL_FAILURE", origin: "SYNTHETIC" },
  ]), { failureBps: 952n, observedSamples: 1n });
  assert.equal(estimateFailureBps([{ status: "SUCCESS", origin: "OBSERVED" }]).failureBps, 476n);
}

/**
 * Confirms a slow agent is dropped at the deadline and the other quote can still win.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the auction waits longer than the deadline bound or drops the fast quote.
 */
async function quoteCollectionStopsAtDeadline(): Promise<void> {
  const { order, request, policy } = fixture();
  const alphaAccount = privateKeyToAccount(TEST_KEYS.alpha);
  const alpha = makeAgent(ALPHA, alphaAccount.address);
  const gammaAccount = privateKeyToAccount(TEST_KEYS.gamma);
  const slow = makeAgent(GAMMA, gammaAccount.address);
  slow.quote = () => new Promise(() => undefined);
  const started = Date.now();
  const decision = await runAuction({
    order,
    agents: [slow, alpha],
    signers: new Map([
      [alphaAccount.address.toLowerCase(), testSigner(TEST_KEYS.alpha)],
      [gammaAccount.address.toLowerCase(), testSigner(TEST_KEYS.gamma)],
    ]),
    request,
    policy,
    domain: DOMAIN,
    profile: "BEST_PRICE",
    deadlineMs: 40,
    latencyPaisePerMs: 0n,
  });
  assert.ok(Date.now() - started < 1_000);
  assert.equal(decision.selectionMode, "DETERMINISTIC");
  assert.equal(decision.rank.selected?.offer.signed.quote.settler.toLowerCase(), alphaAccount.address.toLowerCase());
  assert.ok(decision.rank.rejected.some((item) => item.reasons.includes("AGENT_TIMEOUT")));
}

/**
 * Confirms three strategies on one request, and BEST_PRICE keeps the largest recipient amount.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the prices match or BEST_PRICE skips Alpha.
 */
async function identicalMarketRanksBestPrice(): Promise<void> {
  const { order, request, policy } = fixture();
  const alphaAccount = privateKeyToAccount(TEST_KEYS.alpha);
  const betaAccount = privateKeyToAccount(TEST_KEYS.beta);
  const gammaAccount = privateKeyToAccount(TEST_KEYS.gamma);
  const decision = await runAuction({
    order,
    agents: [
      makeAgent(GAMMA, gammaAccount.address),
      makeAgent(BETA, betaAccount.address),
      makeAgent(ALPHA, alphaAccount.address),
    ],
    signers: new Map([
      [alphaAccount.address.toLowerCase(), testSigner(TEST_KEYS.alpha)],
      [betaAccount.address.toLowerCase(), testSigner(TEST_KEYS.beta)],
      [gammaAccount.address.toLowerCase(), testSigner(TEST_KEYS.gamma)],
    ]),
    request,
    policy,
    domain: DOMAIN,
    profile: "BEST_PRICE",
    deadlineMs: 1_000,
    latencyPaisePerMs: 1_000n,
    reliability: new Map([
      [alphaAccount.address.toLowerCase(), [{ status: "FINAL_FAILURE", origin: "OBSERVED" }]],
    ]),
  });
  const amounts = decision.rank.eligible.map((item) => item.score.amountInrPaise);
  assert.equal(new Set(amounts.map((amount) => amount.toString(10))).size, 3);
  assert.equal(decision.rank.selected?.offer.signed.quote.settler.toLowerCase(), alphaAccount.address.toLowerCase());
  assert.equal(decision.rank.selected?.score.riskPenaltyPaise, 0n);
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
}

test("Alpha, Beta, and Gamma quote the same market differently", strategiesQuoteDifferentPrices);
test("Gamma raises the fee when inventory is scarce", gammaRepricesWithInventory);
test("agents decline low liquidity, low bond, and low margin", declinesUnsafeOrders);
test("concurrent quotes use distinct nonces and do not share bond", agentsKeepIndependentState);
test("a verified outcome releases local exposure", outcomeUpdatesLocalState);
test("policy rejects invalid, expired, inactive, and replayed quotes", policyRejectsUnsafeQuotes);
test("BEST_PRICE ignores soft penalties and other profiles use trusted risk", auctionRanksByProfile);
test("one failed agent does not crash the auction", coordinatorSurvivesAFailedAgent);
test("failure estimates ignore pending, unknown, and synthetic rows", failureEstimateUsesTrustedTerminals);
test("quote collection stops at the deadline", quoteCollectionStopsAtDeadline);
test("identical inputs still give Alpha the best price", identicalMarketRanksBestPrice);
