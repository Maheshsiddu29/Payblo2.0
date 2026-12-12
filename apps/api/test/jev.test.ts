import assert from "node:assert/strict";
import { test } from "node:test";
import { createLockedOrder, type Address, type Bytes32, type Eip712Domain, type ExecutionPolicy, type Order, type Quote } from "@payblo/shared";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, toBytes } from "viem";
import { ALPHA, BETA, agentState, createSettler, settlerNamehash, type QuoteRequest, type SettlerAgent } from "../src/agents/settler.ts";
import { assertLiveState, runAuction, type TrustedSnapshot } from "../src/agents/coordinator.ts";
import { interpretConversation, loadJevConfig, type JevConfig, type JevTransport } from "../src/intelligence/jev.ts";

const NOW = 1_700_000_000n;
const KEY = "typesafe-test-key";
const KEYS = {
  alpha: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  beta: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
} as const;

/**
 * Signs a quote with a public development key.
 *
 * Inputs:
 *   key - Test private key. It is not a live credential.
 *
 * Returns:
 *   An EIP-712 signer.
 *
 * Errors: None.
 */
function signer(key: `0x${string}`): (quote: Quote, domain: Eip712Domain) => Promise<`0x${string}`> {
  const account = privateKeyToAccount(key);
  return (quote, domain) => account.signTypedData({
    domain: { name: "Payblo", version: "1", chainId: domain.chainId, verifyingContract: domain.verifyingContract },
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
 * Builds two settlers and a synthetic order.
 *
 * Inputs:
 *   preference - Customer risk preference stored on the intent.
 *   betaLiquidity - Simulated paise for Beta. Zero makes Beta decline.
 *   alphaLiquidity - Simulated paise for Alpha. Zero makes Alpha decline.
 *
 * Returns:
 *   The order, request, policy, agents, and addresses.
 *
 * Errors: None.
 */
function fixture(preference: Order["intent"]["riskPreference"] = "BALANCED", betaLiquidity = 50_000_000n, alphaLiquidity = 50_000_000n) {
  const asset = "0x0000000000000000000000000000000000000a11" as Address;
  const order = createLockedOrder(`0x${"11".repeat(32)}`, {
    intentId: `0x${"22".repeat(32)}`,
    owner: "0x0000000000000000000000000000000000000c01" as Address,
    recipientCommitment: `0x${"33".repeat(32)}`,
    settlementAsset: asset,
    maxDebitUsdc: 110_000_000n,
    maxFeeUsdc: 5_000_000n,
    minInrPaise: 100_000n,
    riskPreference: preference,
    deadline: NOW + 86_400n,
  });
  const request: QuoteRequest = {
    order,
    requestedDebitUsdc: 100_000_000n,
    fx: { paiseNumerator: 8_350n, usdcDenominator: 1_000_000n, observedAt: NOW, maxAgeSeconds: 3_600n },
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
  const alphaAccount = privateKeyToAccount(KEYS.alpha);
  const betaAccount = privateKeyToAccount(KEYS.beta);
  const alpha = createSettler(ALPHA, agentState({
    agentId: keccak256(toBytes("ALPHA")) as Bytes32,
    ensNamehash: settlerNamehash(ALPHA.ensName),
    account: alphaAccount.address,
    totalBond: 200_000_000n,
    reservedBond: 0n,
    reportedFiatLiquidity: alphaLiquidity,
    outstandingExposure: 0n,
    availability: "ACTIVE",
    strategyId: "ALPHA",
    minMarginBps: ALPHA.minMarginBps,
  }));
  const beta = createSettler(BETA, agentState({
    agentId: keccak256(toBytes("BETA")) as Bytes32,
    ensNamehash: settlerNamehash(BETA.ensName),
    account: betaAccount.address,
    totalBond: 200_000_000n,
    reservedBond: 0n,
    reportedFiatLiquidity: betaLiquidity,
    outstandingExposure: 0n,
    availability: "ACTIVE",
    strategyId: "BETA",
    minMarginBps: BETA.minMarginBps,
  }));
  return { order, request, policy, alpha, beta, alphaAccount, betaAccount };
}

/**
 * Builds a Choice response. Token counts are the ones the test expects to record.
 *
 * Inputs:
 *   choice - Opaque id or ABSTAIN.
 *   confidence - Unit interval. Pass a number the JSON encoder can represent.
 *
 * Returns:
 *   A System One JSON body.
 *
 * Errors: None.
 */
function choiceBody(choice: string, confidence = 0.8): string {
  return JSON.stringify({
    model: "jev-1.14.0",
    answers: {
      settlement: {
        type: "choice",
        choice,
        confidence,
        probabilities: { c1: 0.7, c2: 0.2, ABSTAIN: 0.1 },
      },
    },
    usage: { input_tokens: 321, output_tokens: 45 },
  });
}

/**
 * Runs one auction with an injected transport.
 *
 * Inputs:
 *   body - Response text, used when transport is omitted.
 *   status - HTTP status for the default transport.
 *   preference - Intent risk preference.
 *   enabled - JEV_ENABLED equivalent.
 *   apiKey - Bearer key, or null when credentials are missing.
 *   betaLiquidity - Simulated paise for Beta.
 *   alphaLiquidity - Simulated paise for Alpha.
 *   transport - Replacement HTTP client.
 *   readState - Fresh snapshot reader.
 *   mutate - Called inside the default transport before the response is returned.
 *
 * Returns:
 *   The decision, the request bodies, and the authorization headers.
 *
 * Errors: None. Auction failures are recorded on the decision.
 */
async function runCase(options: {
  body?: string;
  status?: number;
  preference?: Order["intent"]["riskPreference"];
  enabled?: boolean;
  apiKey?: string | null;
  betaLiquidity?: bigint;
  alphaLiquidity?: bigint;
  transport?: JevTransport;
  readState?: () => Promise<TrustedSnapshot> | TrustedSnapshot;
  mutate?: (agents: { alpha: SettlerAgent; beta: SettlerAgent }) => void;
}) {
  const world = fixture(options.preference ?? "BALANCED", options.betaLiquidity, options.alphaLiquidity);
  const bodies: string[] = [];
  const authorizations: string[] = [];
  const config: JevConfig = {
    enabled: options.enabled ?? true,
    apiKey: options.apiKey === undefined ? KEY : options.apiKey,
    model: "jev-latest",
    timeoutMs: 2_000,
    endpoint: "https://api.typesafe.ai/v1/systemone",
  };
  const transport = options.transport ?? (async (request) => {
    bodies.push(request.body);
    authorizations.push(request.authorization);
    options.mutate?.({ alpha: world.alpha, beta: world.beta });
    return { status: options.status ?? 200, body: options.body ?? choiceBody("c1") };
  });
  const decision = await runAuction({
    order: world.order,
    agents: [world.beta, world.alpha],
    signers: new Map([
      [world.alphaAccount.address.toLowerCase(), signer(KEYS.alpha)],
      [world.betaAccount.address.toLowerCase(), signer(KEYS.beta)],
    ]),
    request: world.request,
    policy: world.policy,
    domain: { chainId: 296n, verifyingContract: "0x0000000000000000000000000000000000000b01" },
    deadlineMs: 1_000,
    latencyPaisePerMs: 0n,
    jev: { config, transport },
    readState: options.readState,
  });
  return { decision, bodies, authorizations, ...world };
}

test("a valid model choice is recorded and not executed", async () => {
  const { decision, bodies } = await runCase({});
  assert.equal(bodies.length, 1);
  assert.equal(decision.selectionMode, "JEV_ASSISTED");
  assert.equal(decision.receipt.decision.selectionMode, "JEV_ASSISTED");
  assert.equal(decision.selectedCandidateId, decision.deterministicCandidateId);
  assert.equal(decision.jevCandidateId, decision.selectedCandidateId);
  assert.equal(decision.requestedModel, "jev-latest");
  assert.equal(decision.returnedModel, "jev-1.14.0");
  assert.equal(decision.confidenceBps, 8_000n);
  assert.equal(decision.receipt.decision.confidenceBps, 8_000n);
  assert.equal(decision.inputTokens, 321);
  assert.equal(decision.outputTokens, 45);
  assert.equal(decision.probabilitiesBps?.c1, 7_000n);
  assert.ok(decision.modelLatencyMs !== null && decision.modelLatencyMs >= 0n);
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(decision.freshVerification, "PASSED");
  assert.equal(decision.stateSource, "LOCAL_SIMULATED");
  assert.throws(() => assertLiveState(decision.stateSource), (error: unknown) =>
    error instanceof Error && error.message.includes("injected"));
  assert.equal(decision.fallbackReason, null);
});

test("the model may select a different eligible candidate", async () => {
  const { decision } = await runCase({ body: choiceBody("c2") });
  assert.equal(decision.selectionMode, "JEV_ASSISTED");
  assert.notEqual(decision.selectedCandidateId, decision.deterministicCandidateId);
  assert.equal(decision.jevCandidateId, decision.selectedCandidateId);
  assert.equal(decision.receipt.decision.selectedCandidateId, decision.selectedCandidateId);
});

test("explicit abstention proposes nothing", async () => {
  const { decision } = await runCase({
    body: choiceBody("ABSTAIN"),
    readState: () => { throw new Error("fresh read is not required"); },
  });
  assert.equal(decision.selectionMode, "ABSTAINED");
  assert.equal(decision.selectedCandidateId, null);
  assert.equal(decision.receipt.decision.selectedCandidateId, null);
  assert.equal(decision.fallbackReason, "ABSTAINED");
  assert.notEqual(decision.deterministicCandidateId, null);
});

test("an unknown candidate id is rejected", async () => {
  const { decision } = await runCase({ body: choiceBody("other") });
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.fallbackReason, "UNKNOWN_CANDIDATE");
  assert.equal(decision.jevCandidateId, null);
  assert.equal(decision.selectedCandidateId, decision.deterministicCandidateId);
  assert.equal(decision.receipt.decision.selectionMode, "FALLBACK");
});

test("invalid JSON falls back", async () => {
  const { decision } = await runCase({ body: "{" });
  assert.equal(decision.fallbackReason, "MALFORMED");
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.returnedModel, null);
  assert.equal(decision.inputTokens, null);
});

test("a missing response field falls back", async () => {
  const parsed = JSON.parse(choiceBody("c1")) as { answers: { settlement: Record<string, unknown> } };
  delete parsed.answers.settlement.confidence;
  const { decision } = await runCase({ body: JSON.stringify(parsed) });
  assert.equal(decision.fallbackReason, "MALFORMED");
  assert.equal(decision.confidenceBps, null);
});

test("out of range confidence or a nonfinite probability falls back", async () => {
  const high = await runCase({ body: choiceBody("c1", 1.2) });
  assert.equal(high.decision.fallbackReason, "MALFORMED");
  const infinite = choiceBody("c1").replace('"confidence":0.8', '"confidence":1e309');
  const bad = await runCase({ body: infinite });
  assert.equal(bad.decision.fallbackReason, "MALFORMED");
  assert.equal(bad.decision.confidenceBps, null);
});

test("a timeout falls back once", async () => {
  let calls = 0;
  const { decision } = await runCase({
    transport: () => {
      calls += 1;
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    },
  });
  assert.equal(calls, 1);
  assert.equal(decision.fallbackReason, "TIMEOUT");
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.selectedCandidateId, decision.deterministicCandidateId);
  assert.ok(decision.modelLatencyMs !== null);
});

test("HTTP 401, 429, and 500 fall back", async () => {
  for (const [status, reason] of [[401, "UNAUTHORIZED"], [429, "RATE_LIMIT"], [500, "HTTP_500"]] as const) {
    const { decision } = await runCase({ status, body: '{"detail":"no"}' });
    assert.equal(decision.fallbackReason, reason);
    assert.equal(decision.selectionMode, "FALLBACK");
    assert.equal(decision.returnedModel, null);
  }
});

test("missing credentials do not call the model", async () => {
  let calls = 0;
  const { decision } = await runCase({
    apiKey: null,
    transport: () => { calls += 1; throw new Error("called"); },
  });
  assert.equal(calls, 0);
  assert.equal(decision.fallbackReason, "MISSING_CREDENTIALS");
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.requestedModel, null);
  assert.equal(JSON.stringify(decision.summary).includes(KEY), false);
});

test("no eligible candidate skips the model", async () => {
  let calls = 0;
  const { decision } = await runCase({
    alphaLiquidity: 0n,
    betaLiquidity: 0n,
    transport: () => { calls += 1; throw new Error("called"); },
  });
  assert.equal(calls, 0);
  assert.equal(decision.selectionMode, "ABSTAINED");
  assert.equal(decision.selectedCandidateId, null);
  assert.equal(decision.freshVerification, "SKIPPED");
});

test("one eligible candidate skips the model", async () => {
  let calls = 0;
  const { decision } = await runCase({
    betaLiquidity: 0n,
    transport: () => { calls += 1; throw new Error("called"); },
  });
  assert.equal(calls, 0);
  assert.equal(decision.selectionMode, "DETERMINISTIC");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.notEqual(decision.selectedCandidateId, null);
});

test("BEST_PRICE rejects a lower recipient amount", async () => {
  const { decision } = await runCase({ preference: "AGGRESSIVE", body: choiceBody("c2") });
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.fallbackReason, "PREFERENCE_VIOLATION");
  assert.equal(decision.selectedCandidateId, decision.deterministicCandidateId);
  assert.notEqual(decision.jevCandidateId, decision.selectedCandidateId);
});

test("a candidate that expires while JEV responds is not used", async () => {
  const world = fixture("BALANCED");
  const { decision } = await runCase({
    body: choiceBody("c2"),
    mutate: () => { world.beta.state.availableBond = 0n; },
    readState: () => freshFrom(world, world.order),
  });
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.fallbackReason, "STALE_STATE");
  assert.equal(decision.freshVerification, "PASSED");
  assert.equal(decision.selectedCandidateId, decision.deterministicCandidateId);
});

test("the deterministic fallback is used only while it stays eligible", async () => {
  const world = fixture("BALANCED");
  const { decision } = await runCase({
    body: choiceBody("c1"),
    mutate: () => { world.alpha.state.availableBond = 0n; },
    readState: () => freshFrom(world, world.order),
  });
  assert.equal(decision.selectionMode, "ABSTAINED");
  assert.equal(decision.selectedCandidateId, null);
  assert.equal(decision.freshVerification, "REJECTED");
  assert.equal(decision.fallbackReason, "STALE_STATE");
});

test("no safe fallback abstains", async () => {
  const { decision } = await runCase({
    body: choiceBody("c2"),
    mutate: ({ alpha, beta }) => {
      alpha.state.availableBond = 0n;
      beta.state.availableBond = 0n;
    },
  });
  assert.equal(decision.selectionMode, "ABSTAINED");
  assert.equal(decision.selectedCandidateId, null);
  assert.equal(decision.receipt.decision.selectionMode, "ABSTAINED");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
});

test("the model input omits wallets, keys, and recipient identifiers", async () => {
  const { bodies, authorizations, decision, alphaAccount, betaAccount, order } = await runCase({});
  const body = bodies[0] ?? "";
  assert.equal(body.includes("0x"), false);
  assert.equal(body.includes(KEY), false);
  assert.equal(body.includes(alphaAccount.address.toLowerCase()), false);
  assert.equal(body.includes(betaAccount.address.toLowerCase()), false);
  assert.equal(body.includes(order.intent.recipientCommitment), false);
  assert.equal(body.includes("user@upi"), false);
  assert.equal(authorizations[0], `Bearer ${KEY}`);
  assert.equal(JSON.stringify(decision, (_key, value: unknown) => typeof value === "bigint" ? value.toString(10) : value).includes(KEY), false);
  assert.equal(body.includes("reported_simulated"), true);
  assert.equal(body.includes("not_measured"), true);
});

test("an injected reader can reject a stale order", async () => {
  const world = fixture("BALANCED");
  const { decision } = await runCase({
    readState: () => freshFrom(world, { ...world.order, state: "PAYING" }),
  });
  assert.equal(decision.selectionMode, "ABSTAINED");
  assert.equal(decision.freshVerification, "REJECTED");
  assert.equal(decision.stateSource, "INJECTED");
  assertLiveState(decision.stateSource);
});

test("probabilities that do not sum to about 1 are rejected", async () => {
  const parsed = JSON.parse(choiceBody("c1")) as { answers: { settlement: { probabilities: Record<string, number> } } };
  parsed.answers.settlement.probabilities = { c1: 0.5, c2: 0.5, ABSTAIN: 0.5 };
  const { decision } = await runCase({ body: JSON.stringify(parsed) });
  assert.equal(decision.fallbackReason, "MALFORMED");
  assert.equal(decision.probabilitiesBps, null);
});

test("the closed candidate set stays fixed while JEV responds", async () => {
  const { decision, bodies } = await runCase({
    mutate: ({ alpha }) => {
      alpha.state.availableBond -= 1n;
    },
  });
  const body = bodies[0] ?? "";
  assert.equal(body.includes("200000000"), true);
  assert.equal(body.includes("199999999"), false);
  assert.equal(decision.selectionMode, "JEV_ASSISTED");
});

test("loadJevConfig defaults stay off and do not echo a key", () => {
  const config = loadJevConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.apiKey, null);
  assert.equal(config.model, "jev-latest");
  assert.equal(config.timeoutMs, 2_000);
  assert.throws(() => loadJevConfig({ JEV_TIMEOUT_MS: "0", TYPESAFE_API_KEY: KEY }), (error: unknown) =>
    error instanceof Error && !error.message.includes(KEY));
});

/**
 * Builds a fresh snapshot from the current agent objects.
 *
 * Inputs:
 *   world - Agents and the original order.
 *   order - Order the fresh check should see.
 *
 * Returns:
 *   A trusted snapshot. Bond values are the objects' current balances.
 *
 * Errors: None.
 */
function freshFrom(world: { alpha: SettlerAgent; beta: SettlerAgent; order: Order; request: QuoteRequest }, order: Order): TrustedSnapshot {
  return {
    order,
    now: NOW,
    fx: world.request.fx,
    consumedNonces: new Set(),
    agents: new Map([
      [world.alpha.state.account.toLowerCase(), world.alpha.state],
      [world.beta.state.account.toLowerCase(), world.beta.state],
    ]),
  };
}

/**
 * Verifies advisory classification with a closed result, a bounded request and redacted inputs.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A request exposed private text or an invalid choice was accepted.
 */
async function voiceInterpretation(): Promise<void> {
  const config = loadJevConfig({ JEV_ENABLED: "true", TYPESAFE_API_KEY: KEY, JEV_TIMEOUT_MS: "2000" });
  const input = {
    utterance: "Could you ask for 100 from Mom at mom@fixture? Wallet 0x1234567812345678.",
    hasDraft: true, missingAmount: false, missingRecipient: true,
  };
  const transport: JevTransport = async (request) => {
    assert.equal(request.timeoutMs, 900);
    assert.equal(request.authorization, `Bearer ${KEY}`);
    assert.doesNotMatch(request.body, /\b100\b|Mom|@fixture|0x12345678|typesafe-test-key/i);
    assert.match(request.body, /REQUEST_INTENT/);
    const proposed = JSON.parse(request.body) as { questions: { conversation: { criteria: Record<string, string> } } };
    const keys = Object.keys(proposed.questions.conversation.criteria);
    assert.ok(keys.includes("ABSTAIN"));
    const probabilities = Object.fromEntries(keys.map((key) => [key, key === "REQUEST_INTENT" ? 0.9 : key === "ABSTAIN" ? 0.1 : 0]));
    return {
      status: 200,
      body: JSON.stringify({
        model: "jev-latest",
        usage: { input_tokens: 80, output_tokens: 10 },
        answers: { conversation: { type: "choice", choice: "REQUEST_INTENT", confidence: 0.85, probabilities } },
      }),
    };
  };
  assert.equal(await interpretConversation(config, input, transport), "REQUEST_INTENT");
  assert.equal(await interpretConversation({ ...config, enabled: false }, input, () => Promise.reject(new Error("Disabled configured transport should not be reached"))), null);
  const timeout: JevTransport = () => Promise.reject(new DOMException("provider details", "TimeoutError"));
  assert.equal(await interpretConversation(config, input, timeout), null);
  const invalid: JevTransport = async () => ({ status: 200, body: '{"tool_calls":[{"execute":true}]}' });
  assert.equal(await interpretConversation(config, input, invalid), null);
}

test("voice interpretation returns only a bounded, redacted advisory category", voiceInterpretation);
