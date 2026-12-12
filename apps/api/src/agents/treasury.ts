import { keccak256, toBytes, type Hex } from "viem";
import { SelectionMode, utcDayStart, type Address, type Bytes32 } from "@payblo/shared";
import {
  ABSTAIN,
  askJev,
  buildChoiceRequest,
  fetchJevTransport,
  type JevCallResult,
  type JevConfig,
  type JevTransport,
} from "../intelligence/jev.ts";

export const TREASURY_QUESTION_ID = "treasury";

export type ChainKind = "HEDERA" | "UNISWAP";
export type DataKind = "LIVE" | "SIMULATED";
export type StateSource = "INJECTED" | "LOCAL_SIMULATED";
export type TreasuryKind = "HOLD" | "TOP_UP_SETTLEMENT_TOKEN" | "REDUCE_EXCESS_INVENTORY" | "SUSPEND_NEW_ORDERS";

export type TokenHolding = {
  token: Address;
  decimals: number;
  amount: bigint;
};

/** The target is the desired spendable settlement balance. It does not include outstanding exposure. */
export type TreasuryPolicy = {
  targetSettlement: bigint;
  minimumReserve: bigint;
  minimumGas: bigint;
  maxSwapIn: bigint;
  maxDailySpend: bigint;
  maxSlippageBps: bigint;
  maxPriceImpactBps: bigint;
  maxMarketAgeSeconds: bigint;
  minIntervalSeconds: bigint;
  allowedTokens: readonly Address[];
  allowedRouters: readonly Address[];
};

export type TreasuryBooks = {
  agentId: Bytes32;
  account: Address;
  chainId: bigint;
  chainKind: ChainKind;
  settlementToken: Address;
  settlementDecimals: number;
  wallet: readonly TokenHolding[];
  gasBalance: bigint;
  totalBond: bigint;
  reservedBond: bigint;
  outstandingExposure: bigint;
  pendingSpend: bigint;
  confirmedSpend: bigint;
  dailySpendDay: bigint;
  /** Spend of tokens other than the settlement token. Settlement spend stays on the fields above. */
  tokenSpend?: readonly TokenSpend[];
  reportedFiatPaise: bigint;
  customerDeposits: bigint;
  marketObservedAt: bigint;
  lastOperationAt: bigint | null;
  dataKind: DataKind;
};

export type SwapQuote = {
  chainId: bigint;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  expiry: bigint;
  router: Address;
  recipient: Address;
  estimatedGas: bigint;
  priceImpactBps: bigint | null;
  observedAt: bigint;
};

/** Narrow EX-05 surface. decideTreasury never calls execute. */
export type TreasuryAdapter = {
  testOnly: boolean;
  readInventory(account: Address, chainId: bigint, token: Address): Promise<bigint>;
  readGas(account: Address, chainId: bigint): Promise<bigint>;
  quoteExactInput(request: {
    chainId: bigint;
    tokenIn: Address;
    tokenOut: Address;
    amountIn: bigint;
    recipient: Address;
  }): Promise<SwapQuote>;
  simulate(quote: SwapQuote): Promise<{ ok: true } | { ok: false; reason: string }>;
  execute(proposal: ExecutionProposal): Promise<{ txHash: Hex }>;
  readReceipt(chainId: bigint, txHash: Hex): Promise<{ status: "SUCCESS" | "FAILED" }>;
  reconcile(before: bigint, after: bigint): { delta: bigint };
};

export type TreasuryAction = {
  localId: string;
  kind: TreasuryKind;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  estimatedGas: bigint;
  slippageBps: bigint;
  priceImpactBps: bigint | null;
  marketAgeSeconds: bigint;
  spendSettlement: bigint;
  tokenInDecimals: number;
  tokenOutDecimals: number;
  quote: SwapQuote | null;
};

export type RejectedAction = {
  localId: string;
  reasons: readonly string[];
};

export type ExecutionProposal = {
  actionId: string;
  agentId: Bytes32;
  chainId: bigint;
  kind: "TOP_UP_SETTLEMENT_TOKEN" | "REDUCE_EXCESS_INVENTORY";
  /** Source-token units reserved. This is quote.amountIn, not the settlement tokens acquired. */
  spendSettlement: bigint;
  quote: SwapQuote;
};

export type TokenSpend = {
  token: Address;
  pendingSpend: bigint;
  confirmedSpend: bigint;
  dailySpendDay: bigint;
};

export type SpendLedger = {
  chainId: bigint;
  token: Address;
  pendingSpend: bigint;
  confirmedSpend: bigint;
  dailySpendDay: bigint;
  usedActionIds: Set<string>;
  /** True only after EX-03 has stored this reservation. A process-local ledger is false. */
  durable: boolean;
};

export type ExecutionOutcome = "CONFIRMED" | "FAILED" | "AMBIGUOUS";

export type TreasuryDecision = {
  decisionId: string;
  agentId: Bytes32;
  chainId: bigint;
  chainKind: ChainKind;
  inputStateHash: string;
  candidateSetHash: string;
  liquidityDeficit: bigint;
  eligible: readonly TreasuryAction[];
  rejected: readonly RejectedAction[];
  selected: TreasuryAction | null;
  baselineId: string | null;
  selectionMode: SelectionMode;
  confidenceBps: bigint | null;
  probabilitiesBps: Readonly<Record<string, bigint>> | null;
  modelLatencyMs: bigint | null;
  inputTokens: number | null;
  outputTokens: number | null;
  returnedModel: string | null;
  fallbackReason: string | null;
  policyChecks: readonly string[];
  stateSource: StateSource;
  dataKind: DataKind;
  executionStatus: "NOT_EXECUTED";
  proposal: ExecutionProposal | null;
};

export type TreasuryInput = {
  books: TreasuryBooks;
  policy: TreasuryPolicy;
  now: bigint;
  adapter: TreasuryAdapter;
  jev?: { config: JevConfig; transport?: JevTransport };
  readState?: () => Promise<TreasuryBooks> | TreasuryBooks;
};

/**
 * Decides whether this agent holds, rebalances, or suspends. It does not broadcast.
 *
 * Inputs:
 *   input - One chain's books, policy, clock, quote adapter, and optional JEV client.
 *   The target does not include outstanding exposure. Customer deposits, bond, reserved bond, and reported fiat are not inventory.
 *
 * Returns:
 *   A receipt and, for a swap, a proposal EX-05 can submit later. executionStatus is NOT_EXECUTED.
 *
 * Errors: None. Quote and model failures are recorded on the receipt.
 */
export async function decideTreasury(input: TreasuryInput): Promise<TreasuryDecision> {
  const sealed = copyBooks(input.books);
  const built = await collectActions(sealed, input.policy, input.now, input.adapter);
  const preferred = pickBaseline(built.actions, liquidityDeficit(sealed, input.policy));
  const { actions: ranked, baseline } = orderActions(built.actions, preferred);
  const request = modelRequest(input, sealed, ranked);
  const stateSource: StateSource = input.readState ? "INJECTED" : "LOCAL_SIMULATED";
  const choice = await choose(input, ranked, baseline, request.body);
  const fresh = await loadFresh(input, sealed);
  const selected = fresh.failed
    ? { action: null, mode: SelectionMode.ABSTAINED, reason: "STATE_UNAVAILABLE" }
    : resolveChoice(choice, ranked, baseline, fresh.books, input.policy, input.now);
  const dataKind: DataKind = stateSource === "INJECTED" ? fresh.books.dataKind : "SIMULATED";
  const proposal = selected.action?.quote && selected.action.kind !== "HOLD" && selected.action.kind !== "SUSPEND_NEW_ORDERS"
    ? proposalFor(fresh.books, selected.action)
    : null;
  return {
    decisionId: keccak256(toBytes(`${request.stateHash}:${selected.mode}:${selected.action?.localId ?? ""}`)),
    agentId: sealed.agentId,
    chainId: sealed.chainId,
    chainKind: sealed.chainKind,
    inputStateHash: hashBooks(sealed, input.now),
    candidateSetHash: request.stateHash,
    liquidityDeficit: liquidityDeficit(sealed, input.policy),
    eligible: ranked,
    rejected: built.rejected,
    selected: selected.action,
    baselineId: baseline?.localId ?? null,
    selectionMode: selected.mode,
    confidenceBps: choice.confidenceBps,
    probabilitiesBps: choice.probabilitiesBps,
    modelLatencyMs: choice.latencyMs,
    inputTokens: choice.inputTokens,
    outputTokens: choice.outputTokens,
    returnedModel: choice.returnedModel,
    fallbackReason: selected.reason,
    policyChecks: policyChecks(),
    stateSource,
    dataKind,
    executionStatus: "NOT_EXECUTED",
    proposal,
  };
}

/**
 * Reserves a proposal against the daily cap. It does not submit the swap.
 *
 * Inputs:
 *   proposal - Swap built by decideTreasury.
 *   books - Fresh books for the same chain.
 *   policy - Spend, slippage, gas, and allowlists.
 *   ledger - Current spending balance for one chain and source token from a durable store.
 *   persist - Atomically claims the plan in that store before simulation when supplied.
 *   now - Unix time in seconds.
 *   stateSource - INJECTED or LOCAL_SIMULATED.
 *   adapter - EX-05 surface. testOnly adapters are refused.
 *
 * Returns:
 *   ok, or a reason. The adapter execute method is not called. The reserved amount is quote.amountIn.
 *
 * Errors: DatabaseError - A durable reservation failed. Adapter read failures return ADAPTER_FAILED.
 */
export async function claimExecution(input: {
  proposal: ExecutionProposal;
  books: TreasuryBooks;
  policy: TreasuryPolicy;
  ledger: SpendLedger;
  now: bigint;
  stateSource: StateSource;
  adapter: TreasuryAdapter;
  persist?: () => Promise<boolean>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (input.stateSource !== "INJECTED") return { ok: false, reason: "LOCAL_SIMULATED" };
  if (input.books.dataKind !== "LIVE") return { ok: false, reason: "SIMULATED_BALANCES" };
  if (input.adapter.testOnly) return { ok: false, reason: "TEST_ADAPTER" };
  if (!input.ledger.durable) return { ok: false, reason: "NOT_DURABLE" };
  if (input.ledger.chainId !== input.books.chainId || input.ledger.chainId !== input.proposal.chainId) {
    return { ok: false, reason: "WRONG_CHAIN" };
  }
  if (input.ledger.token.toLowerCase() !== input.proposal.quote.tokenIn.toLowerCase()) {
    return { ok: false, reason: "WRONG_TOKEN" };
  }
  if (input.proposal.spendSettlement !== input.proposal.quote.amountIn) return { ok: false, reason: "SPEND_MISMATCH" };
  const quoteReason = validateQuote(input.proposal.quote, input.books, input.policy, input.now);
  if (quoteReason) return { ok: false, reason: quoteReason };
  if (input.ledger.usedActionIds.has(input.proposal.actionId)) return { ok: false, reason: "REUSED_AUTHORIZATION" };
  if (!tryReserve(input.ledger, input.proposal.spendSettlement, input.proposal.actionId, input.policy, input.now)) {
    return { ok: false, reason: "DAILY_CAP" };
  }
  if (input.persist && !await input.persist()) {
    releaseReserve(input.ledger, input.proposal.spendSettlement, input.proposal.actionId);
    return { ok: false, reason: "DURABLE_RESERVATION_REFUSED" };
  }
  try {
    const inventory = await input.adapter.readInventory(input.books.account, input.books.chainId, input.proposal.quote.tokenIn);
    const gas = await input.adapter.readGas(input.books.account, input.books.chainId);
    if (inventory < input.proposal.quote.amountIn || gas < input.policy.minimumGas + input.proposal.quote.estimatedGas) {
      releaseReserve(input.ledger, input.proposal.spendSettlement, input.proposal.actionId);
      return { ok: false, reason: "INSUFFICIENT_FUNDS" };
    }
    const simulated = await input.adapter.simulate(input.proposal.quote);
    if (!simulated.ok) {
      releaseReserve(input.ledger, input.proposal.spendSettlement, input.proposal.actionId);
      return { ok: false, reason: simulated.reason };
    }
    return { ok: true };
  } catch {
    releaseReserve(input.ledger, input.proposal.spendSettlement, input.proposal.actionId);
    return { ok: false, reason: "ADAPTER_FAILED" };
  }
}

/**
 * Records a broadcast result against a reservation. Ambiguous results stay reserved.
 *
 * Inputs:
 *   ledger - The durable ledger that holds the reservation. One chain and one source token.
 *   amount - Source-token units reserved for this action.
 *   actionId - Idempotency id from the proposal.
 *   outcome - CONFIRMED, FAILED, or AMBIGUOUS.
 *   now - Unix time in seconds. Used when a confirmation lands on a new UTC day.
 *
 * Returns:
 *   The ledger's pending and confirmed totals, and whether the action id is still reserved.
 *
 * Errors: None.
 */
export function noteExecutionOutcome(input: {
  ledger: SpendLedger;
  amount: bigint;
  actionId: string;
  outcome: ExecutionOutcome;
  now: bigint;
}): { pendingSpend: bigint; confirmedSpend: bigint; reserved: boolean } {
  const ledger = input.ledger;
  if (!ledger.usedActionIds.has(input.actionId)) {
    return { pendingSpend: ledger.pendingSpend, confirmedSpend: ledger.confirmedSpend, reserved: false };
  }
  if (input.outcome === "AMBIGUOUS") {
    return { pendingSpend: ledger.pendingSpend, confirmedSpend: ledger.confirmedSpend, reserved: true };
  }
  if (input.outcome === "FAILED") {
    releaseReserve(ledger, input.amount, input.actionId);
    return { pendingSpend: ledger.pendingSpend, confirmedSpend: ledger.confirmedSpend, reserved: false };
  }
  const day = utcDayStart(input.now);
  if (ledger.dailySpendDay !== day) {
    ledger.confirmedSpend = 0n;
    ledger.dailySpendDay = day;
  }
  ledger.pendingSpend = ledger.pendingSpend > input.amount ? ledger.pendingSpend - input.amount : 0n;
  ledger.confirmedSpend += input.amount;
  return { pendingSpend: ledger.pendingSpend, confirmedSpend: ledger.confirmedSpend, reserved: true };
}

/**
 * Measures how much settlement inventory is still short of the target and exposure.
 *
 * Inputs:
 *   books - Wallet, bond, and exposure for one chain. Bond and customer deposits are not read as inventory.
 *   policy - targetSettlement is the desired spendable balance and does not include exposure.
 *
 * Returns:
 *   Settlement-token native units still needed. Zero when the wallet already covers the target plus exposure.
 *
 * Errors: None.
 */
export function liquidityDeficit(books: TreasuryBooks, policy: TreasuryPolicy): bigint {
  const needed = policy.targetSettlement + books.outstandingExposure;
  const spendable = settlementBalance(books);
  return needed > spendable ? needed - spendable : 0n;
}

/**
 * Measures settlement tokens that can be sold without touching the reserve or exposure.
 *
 * Inputs:
 *   books - Spendable wallet for one chain.
 *   policy - Target and minimum reserve, both in settlement-token native units.
 *
 * Returns:
 *   Native units above the target, exposure, and reserve. Zero when there is a deficit.
 *
 * Errors: None.
 */
export function excessInventory(books: TreasuryBooks, policy: TreasuryPolicy): bigint {
  if (liquidityDeficit(books, policy) > 0n) return 0n;
  const floor = policy.targetSettlement + books.outstandingExposure + policy.minimumReserve;
  const spendable = settlementBalance(books);
  return spendable > floor ? spendable - floor : 0n;
}

/**
 * Returns the settlement-token units still allowed today.
 *
 * Inputs:
 *   policy - maxDailySpend in settlement-token native units.
 *   pending - Authorized spend that has not settled. This is not cleared on a new UTC day.
 *   confirmed - Spend confirmed on confirmedDay.
 *   confirmedDay - UTC day start of the confirmed total.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   Remaining units. Confirmed spend from an earlier day is ignored. Pending is not.
 *
 * Errors: None.
 */
export function spendRoom(
  policy: TreasuryPolicy,
  pending: bigint,
  confirmed: bigint,
  confirmedDay: bigint,
  now: bigint,
): bigint {
  const confirmedToday = confirmedDay === utcDayStart(now) ? confirmed : 0n;
  const used = confirmedToday + pending;
  return used >= policy.maxDailySpend ? 0n : policy.maxDailySpend - used;
}

/**
 * Checks a swap quote against the chain, allowlists, clock, slippage, and impact.
 *
 * Inputs:
 *   quote - Exact-input quote from the execution adapter.
 *   books - Agent books for the chain that would sign.
 *   policy - Slippage, impact, age, interval, tokens, and routers.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   A reason code, or null when the quote can be a candidate.
 *
 * Errors: None.
 */
export function validateQuote(
  quote: SwapQuote,
  books: TreasuryBooks,
  policy: TreasuryPolicy,
  now: bigint,
): string | null {
  if (quote.chainId !== books.chainId) return "WRONG_CHAIN";
  if (!listed(policy.allowedTokens, quote.tokenIn) || !listed(policy.allowedTokens, quote.tokenOut)) return "TOKEN_NOT_ALLOWED";
  if (!listed(policy.allowedRouters, quote.router)) return "ROUTER_NOT_ALLOWED";
  if (quote.recipient.toLowerCase() !== books.account.toLowerCase()) return "WRONG_RECIPIENT";
  if (quote.amountIn <= 0n || quote.expectedOut <= 0n || quote.minOut <= 0n) return "INVALID_AMOUNT";
  if (now > quote.expiry || quote.observedAt > now) return "STALE_QUOTE";
  if (now - quote.observedAt > policy.maxMarketAgeSeconds || now - books.marketObservedAt > policy.maxMarketAgeSeconds) {
    return "STALE_MARKET";
  }
  if (books.lastOperationAt !== null && now - books.lastOperationAt < policy.minIntervalSeconds) return "TOO_SOON";
  const floor = quote.expectedOut * (10_000n - policy.maxSlippageBps) / 10_000n;
  if (policy.maxSlippageBps > 10_000n || quote.minOut < floor) return "SLIPPAGE";
  if (quote.priceImpactBps === null || quote.priceImpactBps > policy.maxPriceImpactBps) return "PRICE_IMPACT";
  if (books.gasBalance < policy.minimumGas + quote.estimatedGas) return "INSUFFICIENT_GAS";
  return null;
}

/**
 * Spendable settlement-token balance in the wallet.
 *
 * Inputs:
 *   books - Holdings. totalBond, reservedBond, customerDeposits, and reportedFiatPaise are not added.
 *
 * Returns:
 *   Native units of the settlement token in the wallet.
 *
 * Errors: None.
 */
function settlementBalance(books: TreasuryBooks): bigint {
  return balanceOf(books, books.settlementToken);
}

/**
 * Finds one wallet balance on this chain.
 *
 * Inputs:
 *   books - Wallet rows for one chain.
 *   token - Token address. Matching is case-insensitive.
 *
 * Returns:
 *   Native units, or zero when the wallet has no row.
 *
 * Errors: None.
 */
function balanceOf(books: TreasuryBooks, token: Address): bigint {
  const row = books.wallet.find((holding) => holding.token.toLowerCase() === token.toLowerCase());
  return row?.amount ?? 0n;
}

/**
 * Decimal count for a wallet token.
 *
 * Inputs:
 *   books - Wallet rows.
 *   token - Token address.
 *   fallback - Decimals used when the row is missing.
 *
 * Returns:
 *   The row's decimals, or the fallback.
 *
 * Errors: None.
 */
function decimalsOf(books: TreasuryBooks, token: Address, fallback: number): number {
  const row = books.wallet.find((holding) => holding.token.toLowerCase() === token.toLowerCase());
  return row?.decimals ?? fallback;
}

/**
 * Quotes deterministic top-ups and reductions, plus HOLD or a mandatory suspend.
 *
 * Inputs:
 *   books - Sealed books for one chain.
 *   policy - Size, spend, and safety limits.
 *   now - Unix time in seconds.
 *   adapter - Quote source. execute is not called.
 *
 * Returns:
 *   Eligible actions and the quotes that were refused.
 *
 * Errors: None. A thrown quote is recorded as QUOTE_FAILED.
 */
async function collectActions(
  books: TreasuryBooks,
  policy: TreasuryPolicy,
  now: bigint,
  adapter: TreasuryAdapter,
): Promise<{ actions: TreasuryAction[]; rejected: RejectedAction[] }> {
  const rejected: RejectedAction[] = [];
  if (books.gasBalance < policy.minimumGas) {
    return { actions: [plainAction("SUSPEND_NEW_ORDERS", books)], rejected };
  }
  const actions: TreasuryAction[] = [];
  const deficit = liquidityDeficit(books, policy);
  const settlementRoom = spendRoom(policy, books.pendingSpend, books.confirmedSpend, books.dailySpendDay, now);
  if (deficit > 0n) {
    for (const holding of books.wallet) {
      if (same(holding.token, books.settlementToken) || !listed(policy.allowedTokens, holding.token)) continue;
      const source = bucketFor(books, holding.token);
      const sourceRoom = spendRoom(policy, source.pendingSpend, source.confirmedSpend, source.dailySpendDay, now);
      for (const amountIn of splitSizes(minBig(holding.amount, policy.maxSwapIn))) {
        const quote = await askQuote(adapter, books, holding.token, books.settlementToken, amountIn, rejected);
        if (!quote) continue;
        const reason = validateQuote(quote, books, policy, now);
        if (reason) {
          rejected.push({ localId: amountIn.toString(10), reasons: [reason] });
          continue;
        }
        if (amountIn > sourceRoom) {
          rejected.push({ localId: amountIn.toString(10), reasons: ["DAILY_CAP"] });
          continue;
        }
        actions.push(swapAction("TOP_UP_SETTLEMENT_TOKEN", quote, books, now, amountIn));
      }
    }
  }
  const excess = excessInventory(books, policy);
  const counter = policy.allowedTokens.find((token) => !same(token, books.settlementToken));
  if (excess > 0n && counter && listed(policy.allowedTokens, counter)) {
    for (const amountIn of splitSizes(minBig(excess, minBig(settlementBalance(books), policy.maxSwapIn)))) {
      if (amountIn > settlementRoom) {
        rejected.push({ localId: amountIn.toString(10), reasons: ["DAILY_CAP"] });
        continue;
      }
      const quote = await askQuote(adapter, books, books.settlementToken, counter, amountIn, rejected);
      if (!quote) continue;
      const reason = validateQuote(quote, books, policy, now);
      if (reason) {
        rejected.push({ localId: amountIn.toString(10), reasons: [reason] });
        continue;
      }
      actions.push(swapAction("REDUCE_EXCESS_INVENTORY", quote, books, now, amountIn));
    }
  }
  actions.push(plainAction("HOLD", books));
  return { actions, rejected };
}

/**
 * Asks the adapter for one exact-input quote.
 *
 * Inputs:
 *   adapter - EX-05 quote method.
 *   books - Chain, account, and recipient.
 *   tokenIn - Token sold, in that token's native units.
 *   tokenOut - Token bought.
 *   amountIn - Native input amount.
 *   rejected - List that receives QUOTE_FAILED.
 *
 * Returns:
 *   The quote, or null when the adapter throws.
 *
 * Errors: None.
 */
async function askQuote(
  adapter: TreasuryAdapter,
  books: TreasuryBooks,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  rejected: RejectedAction[],
): Promise<SwapQuote | null> {
  try {
    return await adapter.quoteExactInput({
      chainId: books.chainId,
      tokenIn,
      tokenOut,
      amountIn,
      recipient: books.account,
    });
  } catch {
    rejected.push({ localId: amountIn.toString(10), reasons: ["QUOTE_FAILED"] });
    return null;
  }
}

/**
 * Chooses the deterministic action before the model sees the set.
 *
 * Inputs:
 *   actions - Eligible actions. Suspend is alone when gas is short.
 *   deficit - Settlement units still required.
 *
 * Returns:
 *   The smallest top-up that covers the deficit, otherwise the largest top-up, otherwise a reduction, otherwise HOLD or SUSPEND.
 *
 * Errors: None.
 */
function pickBaseline(actions: readonly TreasuryAction[], deficit: bigint): TreasuryAction | null {
  const suspend = actions.find((action) => action.kind === "SUSPEND_NEW_ORDERS");
  if (suspend) return suspend;
  const topUps = actions.filter((action) => action.kind === "TOP_UP_SETTLEMENT_TOKEN")
    .sort((left, right) => (left.amountIn < right.amountIn ? -1 : 1));
  const covering = topUps.find((action) => action.expectedOut >= deficit);
  if (deficit > 0n && covering) return covering;
  if (deficit > 0n && topUps.length > 0) return topUps[topUps.length - 1] ?? null;
  const reductions = actions.filter((action) => action.kind === "REDUCE_EXCESS_INVENTORY");
  if (reductions.length > 0) return reductions[0] ?? null;
  return actions.find((action) => action.kind === "HOLD") ?? null;
}

/**
 * Puts the baseline first and assigns opaque ids.
 *
 * Inputs:
 *   actions - Unlabeled eligible actions.
 *   baseline - Deterministic preferred action.
 *
 * Returns:
 *   Labeled actions and the same baseline object that now has its local id.
 *   Swaps follow the baseline by ascending size, then HOLD or SUSPEND.
 *
 * Errors: None.
 */
function orderActions(
  actions: readonly TreasuryAction[],
  baseline: TreasuryAction | null,
): { actions: TreasuryAction[]; baseline: TreasuryAction | null } {
  const rest = actions.filter((action) => action !== baseline);
  const swaps = rest.filter((action) => action.kind !== "HOLD" && action.kind !== "SUSPEND_NEW_ORDERS")
    .sort((left, right) => (left.amountIn < right.amountIn ? -1 : 1));
  const plain = rest.filter((action) => action.kind === "HOLD" || action.kind === "SUSPEND_NEW_ORDERS");
  const ordered = [...(baseline ? [baseline] : []), ...swaps, ...plain];
  const labeled = ordered.map((action, index) => ({ ...action, localId: `c${index + 1}` }));
  return { actions: labeled, baseline: baseline ? labeled[0] ?? null : null };
}

/**
 * Asks JEV when more than one action is eligible.
 *
 * Inputs:
 *   input - JEV config and transport. Missing config skips the call.
 *   actions - Closed set.
 *   baseline - Deterministic preferred action.
 *   body - Canonical request built before the call.
 *
 * Returns:
 *   The model choice, or a fallback marker. Abstain selects nothing.
 *
 * Errors: None.
 */
async function choose(
  input: TreasuryInput,
  actions: readonly TreasuryAction[],
  baseline: TreasuryAction | null,
  body: string,
): Promise<{
  action: TreasuryAction | null;
  mode: SelectionMode;
  reason: string | null;
  confidenceBps: bigint | null;
  probabilitiesBps: Readonly<Record<string, bigint>> | null;
  latencyMs: bigint | null;
  inputTokens: number | null;
  outputTokens: number | null;
  returnedModel: string | null;
  fromModel: boolean;
}> {
  const empty = {
    action: baseline,
    mode: SelectionMode.DETERMINISTIC,
    reason: null as string | null,
    confidenceBps: null,
    probabilitiesBps: null,
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
    returnedModel: null,
    fromModel: false,
  };
  const jev = input.jev;
  if (!jev?.config.enabled || actions.length < 2) return empty;
  const call = await askJev(
    jev.config,
    body,
    jev.transport ?? fetchJevTransport,
    actions.map((action) => action.localId),
    TREASURY_QUESTION_ID,
  );
  return applyCall(call, actions, baseline);
}

/**
 * Maps a JEV result onto a closed action. Mandatory suspend is not in a mixed set.
 *
 * Inputs:
 *   call - Parsed model result.
 *   actions - Closed set.
 *   baseline - Deterministic action used when the call fails.
 *
 * Returns:
 *   The chosen action and the selection mode. ABSTAIN leaves the action null.
 *
 * Errors: None.
 */
function applyCall(
  call: JevCallResult,
  actions: readonly TreasuryAction[],
  baseline: TreasuryAction | null,
): {
  action: TreasuryAction | null;
  mode: SelectionMode;
  reason: string | null;
  confidenceBps: bigint | null;
  probabilitiesBps: Readonly<Record<string, bigint>> | null;
  latencyMs: bigint | null;
  inputTokens: number | null;
  outputTokens: number | null;
  returnedModel: string | null;
  fromModel: boolean;
} {
  if (!call.ok) {
    return {
      action: baseline,
      mode: SelectionMode.FALLBACK,
      reason: call.reason,
      confidenceBps: null,
      probabilitiesBps: null,
      latencyMs: call.latencyMs,
      inputTokens: null,
      outputTokens: null,
      returnedModel: null,
      fromModel: false,
    };
  }
  if (call.choice === ABSTAIN) {
    return {
      action: null,
      mode: SelectionMode.ABSTAINED,
      reason: "ABSTAINED",
      confidenceBps: call.confidenceBps,
      probabilitiesBps: call.probabilitiesBps,
      latencyMs: call.latencyMs,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      returnedModel: call.returnedModel,
      fromModel: true,
    };
  }
  const action = actions.find((item) => item.localId === call.choice) ?? null;
  if (!action) {
    return {
      action: baseline,
      mode: SelectionMode.FALLBACK,
      reason: "UNKNOWN_CANDIDATE",
      confidenceBps: null,
      probabilitiesBps: null,
      latencyMs: call.latencyMs,
      inputTokens: null,
      outputTokens: null,
      returnedModel: null,
      fromModel: false,
    };
  }
  return {
    action,
    mode: SelectionMode.JEV_ASSISTED,
    reason: null,
    confidenceBps: call.confidenceBps,
    probabilitiesBps: call.probabilitiesBps,
    latencyMs: call.latencyMs,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    returnedModel: call.returnedModel,
    fromModel: true,
  };
}

/**
 * Keeps a choice only when the fresh books still allow it.
 *
 * Inputs:
 *   choice - Model or baseline choice.
 *   actions - Closed set, including HOLD.
 *   baseline - Deterministic action.
 *   books - Fresh books.
 *   policy - Safety limits.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   The surviving action and mode. A stale swap falls back to the baseline, then HOLD, then suspend.
 *
 * Errors: None.
 */
function resolveChoice(
  choice: {
    action: TreasuryAction | null;
    mode: SelectionMode;
    reason: string | null;
    fromModel: boolean;
  },
  actions: readonly TreasuryAction[],
  baseline: TreasuryAction | null,
  books: TreasuryBooks,
  policy: TreasuryPolicy,
  now: bigint,
): { action: TreasuryAction | null; mode: SelectionMode; reason: string | null } {
  if (books.gasBalance < policy.minimumGas) {
    const suspend = plainAction("SUSPEND_NEW_ORDERS", books);
    const sameChoice = choice.action?.kind === "SUSPEND_NEW_ORDERS";
    return {
      action: { ...suspend, localId: choice.action?.localId ?? "c1" },
      mode: sameChoice ? choice.mode : SelectionMode.FALLBACK,
      reason: sameChoice ? choice.reason : "INSUFFICIENT_GAS",
    };
  }
  if (choice.mode === SelectionMode.ABSTAINED) return { action: null, mode: choice.mode, reason: choice.reason };
  if (choice.action && allowedNow(choice.action, books, policy, now)) {
    return { action: choice.action, mode: choice.mode, reason: choice.reason };
  }
  if (baseline && baseline.localId !== choice.action?.localId && allowedNow(baseline, books, policy, now)) {
    return { action: baseline, mode: SelectionMode.FALLBACK, reason: choice.reason ?? "STALE_STATE" };
  }
  const hold = actions.find((action) => action.kind === "HOLD") ?? plainAction("HOLD", books);
  if (allowedNow(hold, books, policy, now)) {
    return { action: hold, mode: SelectionMode.FALLBACK, reason: choice.reason ?? "STALE_STATE" };
  }
  return { action: null, mode: SelectionMode.ABSTAINED, reason: "NO_SAFE_ACTION" };
}

/**
 * Rechecks one sealed action against fresh balances.
 *
 * Inputs:
 *   action - Candidate from the closed set.
 *   books - Fresh books.
 *   policy - Limits.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   True when the action is still safe. HOLD is safe when gas is sufficient.
 *
 * Errors: None.
 */
function allowedNow(action: TreasuryAction, books: TreasuryBooks, policy: TreasuryPolicy, now: bigint): boolean {
  if (books.gasBalance < policy.minimumGas) return action.kind === "SUSPEND_NEW_ORDERS";
  if (action.kind === "SUSPEND_NEW_ORDERS") return false;
  if (action.kind === "HOLD") return true;
  if (!action.quote) return false;
  if (validateQuote(action.quote, books, policy, now)) return false;
  if (balanceOf(books, action.quote.tokenIn) < action.amountIn) return false;
  const source = bucketFor(books, action.quote.tokenIn);
  const room = spendRoom(policy, source.pendingSpend, source.confirmedSpend, source.dailySpendDay, now);
  if (action.amountIn > room) return false;
  if (action.kind === "REDUCE_EXCESS_INVENTORY" && action.amountIn > excessInventory(books, policy)) return false;
  return true;
}

/**
 * Builds the Choice body from numeric facts. Addresses are not included.
 *
 * Inputs:
 *   input - Model name comes from the JEV config when present.
 *   books - Sealed books.
 *   actions - Closed actions with local ids.
 *
 * Returns:
 *   The request body and the state hash. The body is fixed before the model call.
 *
 * Errors: None.
 */
function modelRequest(input: TreasuryInput, books: TreasuryBooks, actions: readonly TreasuryAction[]): { body: string; stateHash: Hex } {
  const criteria: Record<string, string> = {};
  for (const action of actions) {
    criteria[action.localId] = [
      action.kind,
      `amountIn ${action.amountIn.toString(10)}`,
      `expectedOut ${action.expectedOut.toString(10)}`,
      `gas ${action.estimatedGas.toString(10)}`,
      `slippageBps ${action.slippageBps.toString(10)}`,
      `priceImpactBps ${action.priceImpactBps === null ? "unavailable" : action.priceImpactBps.toString(10)}`,
    ].join(", ");
  }
  criteria[ABSTAIN] = "Propose no treasury action.";
  const state = {
    chainKind: books.chainKind,
    liquidityDeficit: liquidityDeficit(books, input.policy).toString(10),
    spendableSettlement: settlementBalance(books).toString(10),
    outstandingExposure: books.outstandingExposure.toString(10),
    spendingCapacity: spendRoom(input.policy, books.pendingSpend, books.confirmedSpend, books.dailySpendDay, input.now).toString(10),
    gasBalance: books.gasBalance.toString(10),
    marketAgeSeconds: (input.now - books.marketObservedAt).toString(10),
    dataKind: input.readState ? books.dataKind : "SIMULATED",
    candidates: actions.map((action) => ({
      id: action.localId,
      kind: action.kind,
      amountIn: action.amountIn.toString(10),
      expectedOut: action.expectedOut.toString(10),
      estimatedGas: action.estimatedGas.toString(10),
      slippageBps: action.slippageBps.toString(10),
      priceImpactBps: action.priceImpactBps === null ? null : action.priceImpactBps.toString(10),
      marketAgeSeconds: action.marketAgeSeconds.toString(10),
      tokenInDecimals: action.tokenInDecimals.toString(10),
      tokenOutDecimals: action.tokenOutDecimals.toString(10),
    })),
  };
  return buildChoiceRequest(
    input.jev?.config.model ?? "local",
    TREASURY_QUESTION_ID,
    state,
    [
      "Choose a treasury action for this agent from `candidates`.",
      "Use HOLD when inventory is already healthy.",
      "Use TOP_UP_SETTLEMENT_TOKEN only to cover `liquidityDeficit`.",
      "Use REDUCE_EXCESS_INVENTORY only for surplus above the reserve.",
      "SUSPEND_NEW_ORDERS is mandatory when gas is short and cannot be replaced.",
      "Amounts are native token units. Do not add balances from another chain or token.",
      "reported fiat and bonded collateral are not spendable.",
      "Choose ABSTAIN when none of the actions should be proposed.",
    ].join(" "),
    criteria,
  );
}

/**
 * Reads fresh books after the model returns.
 *
 * Inputs:
 *   input - Optional injected reader.
 *   sealed - Copy taken before the model call.
 *
 * Returns:
 *   Fresh books. Without a reader, the sealed local copy is used and later marked simulated.
 *   A thrown reader sets failed so the decision abstains instead of reusing the sealed copy as fresh.
 *
 * Errors: None.
 */
async function loadFresh(input: TreasuryInput, sealed: TreasuryBooks): Promise<{ books: TreasuryBooks; failed: boolean }> {
  if (!input.readState) return { books: sealed, failed: false };
  try {
    return { books: copyBooks(await input.readState()), failed: false };
  } catch {
    return { books: sealed, failed: true };
  }
}

/**
 * Copies books so the closed set does not follow later mutations.
 *
 * Inputs:
 *   books - Agent treasury state.
 *
 * Returns:
 *   A shallow copy with a new wallet array.
 *
 * Errors: None.
 */
function copyBooks(books: TreasuryBooks): TreasuryBooks {
  return { ...books, wallet: books.wallet.map((holding) => ({ ...holding })) };
}

/**
 * Builds a non-swap action.
 *
 * Inputs:
 *   kind - HOLD or SUSPEND_NEW_ORDERS.
 *   books - Used only for settlement decimals.
 *
 * Returns:
 *   An action with zero swap amounts and no quote.
 *
 * Errors: None.
 */
function plainAction(kind: "HOLD" | "SUSPEND_NEW_ORDERS", books: TreasuryBooks): TreasuryAction {
  return {
    localId: "",
    kind,
    amountIn: 0n,
    expectedOut: 0n,
    minOut: 0n,
    estimatedGas: 0n,
    slippageBps: 0n,
    priceImpactBps: null,
    marketAgeSeconds: 0n,
    spendSettlement: 0n,
    tokenInDecimals: books.settlementDecimals,
    tokenOutDecimals: books.settlementDecimals,
    quote: null,
  };
}

/**
 * Builds a swap action from a validated quote.
 *
 * Inputs:
 *   kind - Top-up or reduction.
 *   quote - Sealed quote. Its amounts are copied.
 *   books - Decimals for the two tokens.
 *   now - Unix time in seconds.
 *   spendSettlement - Units charged to the daily cap.
 *
 * Returns:
 *   An action that still carries the quote for a later proposal.
 *
 * Errors: None.
 */
function swapAction(
  kind: "TOP_UP_SETTLEMENT_TOKEN" | "REDUCE_EXCESS_INVENTORY",
  quote: SwapQuote,
  books: TreasuryBooks,
  now: bigint,
  spendSettlement: bigint,
): TreasuryAction {
  const slippageBps = quote.expectedOut === 0n ? 0n : (quote.expectedOut - quote.minOut) * 10_000n / quote.expectedOut;
  return {
    localId: "",
    kind,
    amountIn: quote.amountIn,
    expectedOut: quote.expectedOut,
    minOut: quote.minOut,
    estimatedGas: quote.estimatedGas,
    slippageBps,
    priceImpactBps: quote.priceImpactBps,
    marketAgeSeconds: now >= quote.observedAt ? now - quote.observedAt : 0n,
    spendSettlement,
    tokenInDecimals: decimalsOf(books, quote.tokenIn, books.settlementDecimals),
    tokenOutDecimals: decimalsOf(books, quote.tokenOut, books.settlementDecimals),
    quote: { ...quote },
  };
}

/**
 * Builds the idempotency id for one quote.
 *
 * Inputs:
 *   books - Agent and chain.
 *   action - Swap action with a quote.
 *
 * Returns:
 *   A 32-byte hex id. The same quote yields the same id.
 *
 * Errors: None.
 */
function proposalFor(books: TreasuryBooks, action: TreasuryAction): ExecutionProposal | null {
  if (!action.quote || (action.kind !== "TOP_UP_SETTLEMENT_TOKEN" && action.kind !== "REDUCE_EXCESS_INVENTORY")) return null;
  const quote = action.quote;
  const actionId = keccak256(toBytes([
    books.chainId.toString(10),
    books.agentId,
    quote.tokenIn.toLowerCase(),
    quote.tokenOut.toLowerCase(),
    quote.amountIn.toString(10),
    quote.minOut.toString(10),
    quote.expiry.toString(10),
    quote.router.toLowerCase(),
  ].join("|")));
  return { actionId, agentId: books.agentId, chainId: books.chainId, kind: action.kind, spendSettlement: action.spendSettlement, quote };
}

/**
 * Reserves spend before any adapter await.
 *
 * Inputs:
 *   ledger - Shared execution ledger.
 *   amount - Settlement units to reserve.
 *   actionId - Idempotency id.
 *   policy - Daily cap in settlement-token native units.
 *   now - Unix time in seconds. The room is read from the ledger at this call, not earlier.
 *
 * Returns:
 *   True when the id is new and the amount fits the cap that includes this ledger's pending spend.
 *
 * Errors: None.
 */
function tryReserve(ledger: SpendLedger, amount: bigint, actionId: string, policy: TreasuryPolicy, now: bigint): boolean {
  if (ledger.usedActionIds.has(actionId)) return false;
  const room = spendRoom(policy, ledger.pendingSpend, ledger.confirmedSpend, ledger.dailySpendDay, now);
  if (amount > room) return false;
  ledger.pendingSpend += amount;
  ledger.usedActionIds.add(actionId);
  return true;
}

/**
 * Releases a reservation after a failed simulation or read.
 *
 * Inputs:
 *   ledger - Shared execution ledger.
 *   amount - Amount previously reserved.
 *   actionId - Id to forget so a later attempt can retry.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
function releaseReserve(ledger: SpendLedger, amount: bigint, actionId: string): void {
  ledger.pendingSpend = ledger.pendingSpend > amount ? ledger.pendingSpend - amount : 0n;
  ledger.usedActionIds.delete(actionId);
}

/**
 * Hashes the sealed books without a recipient identifier or a key.
 *
 * Inputs:
 *   books - Sealed treasury state.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   A 32-byte hex hash.
 *
 * Errors: None.
 */
function hashBooks(books: TreasuryBooks, now: bigint): Hex {
  const wallet = books.wallet
    .map((holding) => `${holding.token.toLowerCase()}:${holding.decimals}:${holding.amount.toString(10)}`)
    .sort()
    .join(",");
  return keccak256(toBytes([
    books.agentId,
    books.chainId.toString(10),
    books.chainKind,
    books.settlementToken.toLowerCase(),
    books.gasBalance.toString(10),
    books.totalBond.toString(10),
    books.reservedBond.toString(10),
    books.outstandingExposure.toString(10),
    books.pendingSpend.toString(10),
    books.confirmedSpend.toString(10),
    books.dailySpendDay.toString(10),
    tokenSpendText(books),
    now.toString(10),
    wallet,
  ].join("|")));
}

/**
 * Lists the safety checks this decision enforced in code.
 *
 * Inputs: none.
 *
 * Returns:
 *   Stable check names. Customer funds, reserved bond, and bonded collateral are not inventory.
 *
 * Errors: None.
 */
function policyChecks(): readonly string[] {
  return [
    "CUSTOMER_FUNDS_EXCLUDED",
    "RESERVED_BOND_EXCLUDED",
    "BOND_EXCLUDED",
    "FIAT_NOT_BANK_FUNDS",
    "SAME_CHAIN_ONLY",
    "DAILY_CAP_INCLUDES_PENDING",
    "SOURCE_SPEND_NOT_ACQUISITION",
    "TOKEN_SCOPED_CAP",
  ];
}

/**
 * Spend bucket for the token that would leave the wallet.
 *
 * Inputs:
 *   books - One chain. Settlement spend is the top-level counters. Other tokens use tokenSpend.
 *   token - Source token address.
 *
 * Returns:
 *   Pending, confirmed, and the UTC day those confirmed units belong to.
 *
 * Errors: None.
 */
function bucketFor(books: TreasuryBooks, token: Address): TokenSpend {
  if (same(token, books.settlementToken)) {
    return {
      token,
      pendingSpend: books.pendingSpend,
      confirmedSpend: books.confirmedSpend,
      dailySpendDay: books.dailySpendDay,
    };
  }
  const row = books.tokenSpend?.find((item) => same(item.token, token));
  return row ?? { token, pendingSpend: 0n, confirmedSpend: 0n, dailySpendDay: books.dailySpendDay };
}

/**
 * Serializes non-settlement spend rows for the state hash.
 *
 * Inputs:
 *   books - One chain's books.
 *
 * Returns:
 *   A stable line. An empty list means those tokens have no recorded spend.
 *
 * Errors: None.
 */
function tokenSpendText(books: TreasuryBooks): string {
  return (books.tokenSpend ?? [])
    .map((row) => [
      row.token.toLowerCase(),
      row.pendingSpend.toString(10),
      row.confirmedSpend.toString(10),
      row.dailySpendDay.toString(10),
    ].join(":"))
    .sort()
    .join(",");
}

/**
 * Splits a maximum input into the full size and half, when half is still positive.
 *
 * Inputs:
 *   cap - Maximum native input, already limited by balance and maxSwapIn.
 *
 * Returns:
 *   One or two positive sizes. An empty cap returns no sizes.
 *
 * Errors: None.
 */
function splitSizes(cap: bigint): bigint[] {
  if (cap <= 0n) return [];
  const half = cap / 2n;
  return half > 0n && half !== cap ? [cap, half] : [cap];
}

/**
 * Returns the smaller of two amounts.
 *
 * Inputs:
 *   left - First native amount.
 *   right - Second native amount.
 *
 * Returns:
 *   The smaller amount.
 *
 * Errors: None.
 */
function minBig(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

/**
 * Compares two addresses without regard to checksum case.
 *
 * Inputs:
 *   left - First address.
 *   right - Second address.
 *
 * Returns:
 *   True when they are the same account or token.
 *
 * Errors: None.
 */
function same(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Checks an allowlist.
 *
 * Inputs:
 *   list - Allowed addresses.
 *   value - Address to find.
 *
 * Returns:
 *   True when the list contains the address.
 *
 * Errors: None.
 */
function listed(list: readonly string[], value: string): boolean {
  return list.some((item) => same(item, value));
}
