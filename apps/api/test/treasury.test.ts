import assert from "node:assert/strict";
import { test } from "node:test";
import { utcDayStart, type Address, type Bytes32 } from "@payblo/shared";
import { claimExecution, decideTreasury, liquidityDeficit, noteExecutionOutcome, type ExecutionProposal, type SpendLedger, type SwapQuote, type TreasuryAdapter, type TreasuryBooks, type TreasuryPolicy } from "../src/agents/treasury.ts";
import { type JevTransport } from "../src/intelligence/jev.ts";

const NOW = 1_700_000_000n;
const HEDERA = 296n;
const UNISWAP = 11_155_111n;
const AGENT = `0x${"ab".repeat(32)}` as Bytes32;
const ACCOUNT = "0x0000000000000000000000000000000000000c11" as Address;
const SETTLEMENT = "0x0000000000000000000000000000000000000a11" as Address;
const OTHER = "0x0000000000000000000000000000000000000a22" as Address;
const ROUTER = "0x0000000000000000000000000000000000000b01" as Address;

/**
 * Builds a policy with room for the fixture quotes.
 *
 * Inputs: none.
 *
 * Returns:
 *   Limits in native units and basis points.
 *
 * Errors: None.
 */
function policy(): TreasuryPolicy {
  return {
    targetSettlement: 1_000_000n,
    minimumReserve: 100_000n,
    minimumGas: 1_000n,
    maxSwapIn: 400_000n,
    maxDailySpend: 5_000_000n,
    maxSlippageBps: 100n,
    maxPriceImpactBps: 100n,
    maxMarketAgeSeconds: 3_600n,
    minIntervalSeconds: 60n,
    allowedTokens: [SETTLEMENT, OTHER],
    allowedRouters: [ROUTER],
  };
}

/**
 * Builds one chain's books. Wallet amounts are spendable inventory, not bond.
 *
 * Inputs:
 *   over - Fields that differ from the healthy fixture.
 *
 * Returns:
 *   Treasury books. The default wallet covers the target and has no deficit.
 *
 * Errors: None.
 */
function books(over: Partial<TreasuryBooks> = {}): TreasuryBooks {
  return {
    agentId: AGENT,
    account: ACCOUNT,
    chainId: HEDERA,
    chainKind: "HEDERA",
    settlementToken: SETTLEMENT,
    settlementDecimals: 6,
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 1_000_000n },
      { token: OTHER, decimals: 6, amount: 0n },
    ],
    gasBalance: 10_000n,
    totalBond: 9_000_000n,
    reservedBond: 4_000_000n,
    outstandingExposure: 0n,
    pendingSpend: 0n,
    confirmedSpend: 0n,
    dailySpendDay: utcDayStart(NOW),
    reportedFiatPaise: 50_000_000n,
    customerDeposits: 8_000_000n,
    marketObservedAt: NOW,
    lastOperationAt: null,
    dataKind: "SIMULATED",
    ...over,
  };
}

/**
 * Builds a quote whose output is three times the input and whose slippage is inside the policy.
 *
 * Inputs:
 *   request - Exact-input request from the treasury engine.
 *   patch - Fields that make the quote unsafe.
 *
 * Returns:
 *   A swap quote for the request's chain.
 *
 * Errors: None.
 */
function quoteFor(
  request: { chainId: bigint; tokenIn: Address; tokenOut: Address; amountIn: bigint; recipient: Address },
  patch: Partial<SwapQuote> = {},
): SwapQuote {
  const expectedOut = request.amountIn * 3n;
  return {
    chainId: request.chainId,
    tokenIn: request.tokenIn,
    tokenOut: request.tokenOut,
    amountIn: request.amountIn,
    expectedOut,
    minOut: expectedOut * 9_950n / 10_000n,
    expiry: NOW + 120n,
    router: ROUTER,
    recipient: request.recipient,
    estimatedGas: 100n,
    priceImpactBps: 50n,
    observedAt: NOW,
    ...patch,
  };
}

/**
 * Builds a test adapter. execute throws so a broadcast fails the test.
 *
 * Inputs:
 *   patch - Replacement quote fields.
 *   testOnly - When true, claimExecution must refuse the adapter.
 *
 * Returns:
 *   The adapter and a counter of execute calls.
 *
 * Errors: None. execute throws if the engine broadcasts.
 */
function adapter(patch: Partial<SwapQuote> = {}, testOnly = true): TreasuryAdapter & { executions: number } {
  const gate = { executions: 0 };
  return {
    testOnly,
    get executions() { return gate.executions; },
    async readInventory() { return 10n ** 24n; },
    async readGas() { return 10_000n; },
    async quoteExactInput(request) { return quoteFor(request, patch); },
    async simulate() {
      await Promise.resolve();
      return { ok: true };
    },
    async execute() {
      gate.executions += 1;
      throw new Error("broadcast");
    },
    async readReceipt() { return { status: "SUCCESS" }; },
    reconcile(before, after) { return { delta: after - before }; },
  };
}

/**
 * Choice response for c1, c2, c3, and ABSTAIN.
 *
 * Inputs:
 *   choice - Local id or ABSTAIN.
 *
 * Returns:
 *   A System One JSON body whose probabilities sum to 1.
 *
 * Errors: None.
 */
function choiceBody(choice: string): string {
  return JSON.stringify({
    model: "jev-1.14.0",
    answers: {
      treasury: {
        type: "choice",
        choice,
        confidence: 0.8,
        probabilities: { c1: 0.2, c2: 0.7, c3: 0.05, ABSTAIN: 0.05 },
      },
    },
    usage: { input_tokens: 40, output_tokens: 8 },
  });
}

/**
 * Runs a decision with JEV enabled.
 *
 * Inputs:
 *   current - Books.
 *   limits - Policy.
 *   transport - Injected HTTP client.
 *   readState - Fresh reader.
 *   venue - Adapter.
 *
 * Returns:
 *   The treasury decision.
 *
 * Errors: None.
 */
function runJev(
  current: TreasuryBooks,
  limits: TreasuryPolicy,
  transport: JevTransport,
  readState?: () => TreasuryBooks,
  venue: TreasuryAdapter = adapter(),
) {
  return decideTreasury({
    books: current,
    policy: limits,
    now: NOW,
    adapter: venue,
    readState,
    jev: {
      config: { enabled: true, apiKey: "typesafe-test-key", model: "jev-latest", timeoutMs: 2_000, endpoint: "https://api.typesafe.ai/v1/systemone" },
      transport,
    },
  });
}

test("a healthy treasury holds", async () => {
  const venue = adapter();
  const decision = await decideTreasury({ books: books(), policy: policy(), now: NOW, adapter: venue });
  assert.equal(decision.selected?.kind, "HOLD");
  assert.equal(decision.liquidityDeficit, 0n);
  assert.equal(decision.selectionMode, "DETERMINISTIC");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(decision.proposal, null);
  assert.equal(venue.executions, 0);
});

test("a liquidity deficit creates rebalance candidates", async () => {
  const decision = await decideTreasury({
    books: books({ wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: adapter(),
  });
  assert.equal(decision.liquidityDeficit, 900_000n);
  const swaps = decision.eligible.filter((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN");
  assert.equal(swaps.length, 2);
  assert.equal(decision.selected?.kind, "TOP_UP_SETTLEMENT_TOKEN");
  assert.equal(decision.selected?.amountIn, 400_000n);
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
});

test("no spendable balance cannot swap", async () => {
  const decision = await decideTreasury({
    books: books({ wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 0n },
      { token: OTHER, decimals: 6, amount: 0n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: adapter(),
  });
  assert.equal(decision.selected?.kind, "HOLD");
  assert.equal(decision.eligible.some((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN"), false);
});

test("reserved collateral and customer deposits are not spent", async () => {
  const current = books({
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 0n },
      { token: OTHER, decimals: 6, amount: 0n },
    ],
    reservedBond: 50_000_000n,
    totalBond: 80_000_000n,
    customerDeposits: 70_000_000n,
    reportedFiatPaise: 90_000_000n,
  });
  const decision = await decideTreasury({ books: current, policy: policy(), now: NOW, adapter: adapter() });
  assert.equal(liquidityDeficit(current, policy()), 1_000_000n);
  assert.equal(decision.selected?.kind, "HOLD");
  assert.equal(decision.policyChecks.includes("CUSTOMER_FUNDS_EXCLUDED"), true);
  assert.equal(decision.policyChecks.includes("RESERVED_BOND_EXCLUDED"), true);
});

test("settlement spend does not cap source-token acquisition", async () => {
  const decision = await decideTreasury({
    books: books({
      wallet: [
        { token: SETTLEMENT, decimals: 6, amount: 100_000n },
        { token: OTHER, decimals: 6, amount: 5_000_000n },
      ],
      confirmedSpend: 5_000_000n,
    }),
    policy: policy(),
    now: NOW,
    adapter: adapter(),
  });
  const selected = decision.selected;
  assert.equal(selected?.kind, "TOP_UP_SETTLEMENT_TOKEN");
  assert.equal(selected?.spendSettlement, selected?.amountIn);
  assert.notEqual(selected?.spendSettlement, selected?.expectedOut);
});

test("the source-token daily cap blocks that token's spend", async () => {
  const decision = await decideTreasury({
    books: books({
      wallet: [
        { token: SETTLEMENT, decimals: 6, amount: 100_000n },
        { token: OTHER, decimals: 6, amount: 5_000_000n },
      ],
      tokenSpend: [{ token: OTHER, pendingSpend: 0n, confirmedSpend: 5_000_000n, dailySpendDay: utcDayStart(NOW) }],
    }),
    policy: policy(),
    now: NOW,
    adapter: adapter(),
  });
  assert.equal(decision.eligible.some((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN"), false);
  assert.equal(decision.rejected.some((item) => item.reasons.includes("DAILY_CAP")), true);
});

test("pending source-token spend counts toward that token's cap", async () => {
  const decision = await decideTreasury({
    books: books({
      wallet: [
        { token: SETTLEMENT, decimals: 6, amount: 100_000n },
        { token: OTHER, decimals: 6, amount: 5_000_000n },
      ],
      pendingSpend: 4_900_000n,
      tokenSpend: [{ token: OTHER, pendingSpend: 4_900_000n, confirmedSpend: 0n, dailySpendDay: utcDayStart(NOW) }],
    }),
    policy: policy(),
    now: NOW,
    adapter: adapter(),
  });
  assert.equal(decision.eligible.some((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN"), false);
  assert.equal(decision.rejected.some((item) => item.reasons.includes("DAILY_CAP")), true);
});

test("a new UTC day keeps pending spend and drops the previous confirmed total", async () => {
  const current = books({
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ],
    tokenSpend: [{ token: OTHER, pendingSpend: 30_000n, confirmedSpend: 4_900_000n, dailySpendDay: utcDayStart(NOW) }],
  });
  const limits = policy();
  const blocked = await decideTreasury({ books: current, policy: limits, now: NOW, adapter: adapter() });
  const later = NOW + 86_400n;
  const next = await decideTreasury({
    books: { ...current, marketObservedAt: later },
    policy: limits,
    now: later,
    adapter: adapter({ observedAt: later, expiry: later + 120n }),
  });
  assert.equal(blocked.eligible.some((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN"), false);
  assert.equal(current.tokenSpend?.[0]?.pendingSpend, 30_000n);
  assert.equal(next.eligible.some((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN"), true);
});

test("a stale market quote is rejected", async () => {
  const decision = await decideTreasury({
    books: books({ wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: adapter({ observedAt: NOW - 4_000n }),
  });
  assert.equal(decision.rejected.some((item) => item.reasons.includes("STALE_MARKET")), true);
  assert.equal(decision.selected?.kind, "HOLD");
});

test("a slippage violation is rejected", async () => {
  const decision = await decideTreasury({
    books: books({ wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: adapter({ minOut: 1n }),
  });
  assert.equal(decision.rejected.some((item) => item.reasons.includes("SLIPPAGE")), true);
  assert.equal(decision.selected?.kind, "HOLD");
});

test("excessive price impact is rejected", async () => {
  const decision = await decideTreasury({
    books: books({ wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: adapter({ priceImpactBps: 5_000n }),
  });
  assert.equal(decision.rejected.some((item) => item.reasons.includes("PRICE_IMPACT")), true);
});

test("insufficient gas suspends new orders", async () => {
  let quotes = 0;
  const venue = adapter();
  venue.quoteExactInput = async () => { quotes += 1; throw new Error("quoted"); };
  const decision = await decideTreasury({
    books: books({ gasBalance: 10n, wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ] }),
    policy: policy(),
    now: NOW,
    adapter: venue,
  });
  assert.equal(decision.selected?.kind, "SUSPEND_NEW_ORDERS");
  assert.equal(quotes, 0);
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
});

test("JEV selects an eligible candidate and does not broadcast", async () => {
  const venue = adapter();
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  const decision = await runJev(current, policy(), async () => ({ status: 200, body: choiceBody("c2") }), () => current, venue);
  assert.equal(decision.selectionMode, "JEV_ASSISTED");
  assert.equal(decision.selected?.amountIn, 200_000n);
  assert.notEqual(decision.selected?.localId, decision.baselineId);
  assert.equal(decision.returnedModel, "jev-1.14.0");
  assert.equal(decision.inputTokens, 40);
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(venue.executions, 0);
  assert.equal(decision.proposal === null, false);
  assert.equal(decision.proposal?.spendSettlement, decision.selected?.amountIn);
  assert.equal(decision.proposal?.quote.amountIn, decision.selected?.amountIn);
  assert.equal(decision.proposal?.quote.minOut, decision.selected?.minOut);
  assert.notEqual(decision.proposal?.quote.amountIn, 1n);
});

test("an unknown JEV candidate falls back", async () => {
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  const decision = await runJev(current, policy(), async () => ({ status: 200, body: choiceBody("nope") }), () => current);
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.fallbackReason, "UNKNOWN_CANDIDATE");
  assert.equal(decision.selected?.localId, decision.baselineId);
});

test("a JEV timeout falls back once", async () => {
  let calls = 0;
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  const decision = await runJev(current, policy(), () => {
    calls += 1;
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  }, () => current);
  assert.equal(calls, 1);
  assert.equal(decision.fallbackReason, "TIMEOUT");
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.selected?.amountIn, 400_000n);
});

test("inventory that disappears while JEV responds is not used", async () => {
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  let fresh = copy(current);
  const decision = await runJev(current, policy(), async () => {
    fresh = copy(current);
    fresh.wallet = [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 0n },
    ];
    return { status: 200, body: choiceBody("c1") };
  }, () => fresh);
  assert.equal(decision.selected?.kind, "HOLD");
  assert.equal(decision.selectionMode, "FALLBACK");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
});

test("concurrent claims cannot pass the same daily cap", async () => {
  const limits = { ...policy(), maxDailySpend: 100n };
  const current = books({ dataKind: "LIVE" });
  const ledger = openLedger();
  const venue = adapter();
  venue.testOnly = false;
  const left = proposal(current, 60n);
  const right = proposal(current, 70n);
  const [first, second] = await Promise.all([
    claimExecution({ proposal: left, books: current, policy: limits, ledger, now: NOW, stateSource: "INJECTED", adapter: venue }),
    claimExecution({ proposal: right, books: current, policy: limits, ledger, now: NOW, stateSource: "INJECTED", adapter: venue }),
  ]);
  const reasons = [first, second].map((result) => result.ok ? "OK" : result.reason).sort();
  assert.deepEqual(reasons, ["DAILY_CAP", "OK"]);
  assert.equal(ledger.pendingSpend, 60n);
  assert.equal(venue.executions, 0);
  const reused = await claimExecution({ proposal: left, books: current, policy: limits, ledger, now: NOW, stateSource: "INJECTED", adapter: venue });
  assert.equal(reused.ok, false);
  if (!reused.ok) assert.equal(reused.reason, "REUSED_AUTHORIZATION");
});

test("Hedera and Uniswap balances stay on their own chains", async () => {
  const hedera = books({
    chainId: HEDERA,
    chainKind: "HEDERA",
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ],
  });
  const uniswap = books({
    chainId: UNISWAP,
    chainKind: "UNISWAP",
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 1_000_000n },
      { token: OTHER, decimals: 18, amount: 10n ** 18n },
    ],
  });
  const hed = await decideTreasury({ books: hedera, policy: policy(), now: NOW, adapter: adapter({ chainId: UNISWAP }) });
  const uni = await decideTreasury({ books: uniswap, policy: policy(), now: NOW, adapter: adapter() });
  assert.equal(hed.chainId, HEDERA);
  assert.equal(uni.chainId, UNISWAP);
  assert.equal(hed.selected?.kind, "HOLD");
  assert.equal(hed.rejected.some((item) => item.reasons.includes("WRONG_CHAIN")), true);
  assert.equal(uni.selected?.kind, "HOLD");
  assert.equal(uni.liquidityDeficit, 0n);
});

test("different token decimals stay in native units", async () => {
  const decision = await decideTreasury({
    books: books({
      settlementDecimals: 6,
      wallet: [
        { token: SETTLEMENT, decimals: 6, amount: 100_000n },
        { token: OTHER, decimals: 18, amount: 2n * 10n ** 18n },
      ],
    }),
    policy: { ...policy(), maxSwapIn: 10n ** 18n, maxDailySpend: 10n ** 24n },
    now: NOW,
    adapter: adapter(),
  });
  const swap = decision.eligible.find((action) => action.amountIn === 10n ** 18n);
  assert.equal(swap?.amountIn, 10n ** 18n);
  assert.equal(swap?.tokenInDecimals, 18);
  assert.equal(swap?.tokenOutDecimals, 6);
  assert.equal(swap?.expectedOut, 3n * 10n ** 18n);
});

test("a missing live reader and a test adapter cannot execute", async () => {
  const venue = adapter();
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  const decision = await decideTreasury({ books: current, policy: policy(), now: NOW, adapter: venue });
  assert.equal(decision.stateSource, "LOCAL_SIMULATED");
  assert.equal(decision.dataKind, "SIMULATED");
  const proposal = decision.proposal;
  assert.ok(proposal);
  const blocked = await claimExecution({
    proposal,
    books: current,
    policy: policy(),
    ledger: openLedger({ durable: false }),
    now: NOW,
    stateSource: decision.stateSource,
    adapter: venue,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, "LOCAL_SIMULATED");
  const liveBooks = books({ ...current, dataKind: "LIVE" });
  const testGate = await claimExecution({
    proposal,
    books: liveBooks,
    policy: policy(),
    ledger: openLedger(),
    now: NOW,
    stateSource: "INJECTED",
    adapter: venue,
  });
  assert.equal(testGate.ok, false);
  if (!testGate.ok) assert.equal(testGate.reason, "TEST_ADAPTER");
  venue.testOnly = false;
  const memory = openLedger({ durable: false });
  const notDurable = await claimExecution({
    proposal,
    books: liveBooks,
    policy: policy(),
    ledger: memory,
    now: NOW,
    stateSource: "INJECTED",
    adapter: venue,
  });
  assert.equal(notDurable.ok, false);
  if (!notDurable.ok) assert.equal(notDurable.reason, "NOT_DURABLE");
  assert.equal(memory.pendingSpend, 0n);
  const wrongToken = await claimExecution({
    proposal,
    books: liveBooks,
    policy: policy(),
    ledger: openLedger({ token: SETTLEMENT }),
    now: NOW,
    stateSource: "INJECTED",
    adapter: venue,
  });
  assert.equal(wrongToken.ok, false);
  if (!wrongToken.ok) assert.equal(wrongToken.reason, "WRONG_TOKEN");
  assert.equal(venue.executions, 0);
});

test("an injected live snapshot is labeled live and still not broadcast", async () => {
  const venue = adapter();
  const current = books({
    dataKind: "LIVE",
    wallet: [
      { token: SETTLEMENT, decimals: 6, amount: 100_000n },
      { token: OTHER, decimals: 6, amount: 5_000_000n },
    ],
  });
  const decision = await decideTreasury({
    books: current,
    policy: policy(),
    now: NOW,
    adapter: venue,
    readState: () => current,
  });
  assert.equal(decision.stateSource, "INJECTED");
  assert.equal(decision.dataKind, "LIVE");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(venue.executions, 0);
});

test("an ambiguous execution keeps the reservation and a failure releases it", async () => {
  const venue = adapter();
  venue.testOnly = false;
  const current = books({ dataKind: "LIVE" });
  const held = openLedger();
  const reserved = proposal(current, 40n);
  const claimed = await claimExecution({
    proposal: reserved,
    books: current,
    policy: policy(),
    ledger: held,
    now: NOW,
    stateSource: "INJECTED",
    adapter: venue,
  });
  assert.equal(claimed.ok, true);
  const ambiguous = noteExecutionOutcome({
    ledger: held,
    amount: reserved.spendSettlement,
    actionId: reserved.actionId,
    outcome: "AMBIGUOUS",
    now: NOW,
  });
  assert.equal(ambiguous.reserved, true);
  assert.equal(ambiguous.pendingSpend, 40n);
  const again = await claimExecution({
    proposal: reserved,
    books: current,
    policy: policy(),
    ledger: held,
    now: NOW,
    stateSource: "INJECTED",
    adapter: venue,
  });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.reason, "REUSED_AUTHORIZATION");
  const failed = noteExecutionOutcome({
    ledger: held,
    amount: reserved.spendSettlement,
    actionId: reserved.actionId,
    outcome: "FAILED",
    now: NOW,
  });
  assert.equal(failed.reserved, false);
  assert.equal(failed.pendingSpend, 0n);
});

test("JEV cannot replace the quoted swap amounts", async () => {
  const current = books({ wallet: [
    { token: SETTLEMENT, decimals: 6, amount: 100_000n },
    { token: OTHER, decimals: 6, amount: 5_000_000n },
  ] });
  const decision = await runJev(current, policy(), async () => ({
    status: 200,
    body: JSON.stringify({
      model: "jev-1.14.0",
      answers: {
        treasury: {
          type: "choice",
          choice: "c2",
          confidence: 0.8,
          amountIn: "1",
          minOut: "1",
          probabilities: { c1: 0.2, c2: 0.7, c3: 0.05, ABSTAIN: 0.05 },
        },
      },
      usage: { input_tokens: 40, output_tokens: 8 },
    }),
  }), () => current);
  assert.equal(decision.selectionMode, "JEV_ASSISTED");
  assert.equal(decision.proposal?.quote.amountIn, 200_000n);
  assert.equal(decision.proposal?.quote.expectedOut, 600_000n);
  assert.equal(decision.proposal?.spendSettlement, 200_000n);
});

/**
 * Copies books and wallet rows.
 *
 * Inputs:
 *   current - Books to copy.
 *
 * Returns:
 *   A separate books object.
 *
 * Errors: None.
 */
function copy(current: TreasuryBooks): TreasuryBooks {
  return { ...current, wallet: current.wallet.map((row) => ({ ...row })) };
}

/**
 * Builds a proposal whose spend is the given settlement amount.
 *
 * Inputs:
 *   current - Agent identity and chain.
 *   amountIn - Native input, also used as the cap charge so the two claims differ.
 *
 * Returns:
 *   A proposal with a distinct action id.
 *
 * Errors: None.
 */
/**
 * Builds a durable ledger for one chain and source token.
 *
 * Inputs:
 *   over - Fields that differ from an empty Hedera ledger for the other token.
 *
 * Returns:
 *   A ledger the claim tests can mutate.
 *
 * Errors: None.
 */
function openLedger(over: Partial<SpendLedger> = {}): SpendLedger {
  return {
    chainId: HEDERA,
    token: OTHER,
    pendingSpend: 0n,
    confirmedSpend: 0n,
    dailySpendDay: utcDayStart(NOW),
    usedActionIds: new Set(),
    durable: true,
    ...over,
  };
}

function proposal(current: TreasuryBooks, amountIn: bigint): ExecutionProposal {
  const quote = quoteFor({
    chainId: current.chainId,
    tokenIn: OTHER,
    tokenOut: SETTLEMENT,
    amountIn,
    recipient: current.account,
  }, { expectedOut: amountIn, minOut: amountIn });
  return {
    actionId: `0x${amountIn.toString(16).padStart(64, "0")}` as `0x${string}`,
    agentId: current.agentId,
    chainId: current.chainId,
    kind: "TOP_UP_SETTLEMENT_TOKEN",
    spendSettlement: amountIn,
    quote,
  };
}
