import type { Pool } from "pg";
import { createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { assertUint256, parseAddress, type Address } from "@payblo/shared";
import { claimExecution, decideTreasury, type TreasuryAdapter, type TreasuryBooks, type TreasuryInput, type TreasuryPolicy, type SwapQuote } from "../agents/treasury.ts";
import { ALPHA, BETA, GAMMA, settlerNamehash, type StrategyId } from "../agents/settler.ts";
import { loadSettlerKeys, type VerifiedAgent } from "../market/live.ts";
import { auditEventFromTreasury } from "../integrations/hcs.ts";
import { createVerifiedClient, ERC20_ABI, readAllowance, readTokenFacts } from "./client.ts";
import { executeSwap, readSwapEvidence, simulateSwap } from "./execute.ts";
import { minimumAmountOut, type SwapPlan } from "./policy.ts";
import * as hedera from "./saucerswap.ts";
import * as sepolia from "./uniswap.ts";
import { fenceTreasury, finishTreasury, interruptTreasury, pendingTreasury, readSpend, recordTreasuryDecision, reserveTreasury, type TreasuryScope } from "./treasury-ledger.ts";

const VENUES = {
  hedera: {
    id: hedera.HEDERA_TESTNET_CHAIN_ID, rpc: "HEDERA_TESTNET_RPC_URL",
    policy: hedera.hederaSwapPolicy, prepare: hedera.prepareHederaSwap, quote: hedera.quoteExactInputSingle,
  },
  sepolia: {
    id: sepolia.SEPOLIA_CHAIN_ID, rpc: "SEPOLIA_RPC_URL",
    policy: sepolia.sepoliaSwapPolicy, prepare: sepolia.prepareSepoliaSwap, quote: sepolia.quoteExactInputSingle,
  },
} as const;

type TreasuryAccount = {
  scope: TreasuryScope;
  strategy: StrategyId;
  network: keyof typeof VENUES;
  account: PrivateKeyAccount;
  rpc: string;
  settlement: Address;
  counter: Address;
  feeTier: number;
  policy: TreasuryPolicy;
};

/**
 * Parses a bounded integer policy field from its decimal string.
 * Inputs: row - operator policy; key - field; min and max - inclusive bounds.
 * Returns: exact integer.
 * Errors: Error - Missing, malformed or out-of-range policy.
 */
function limit(row: Record<string, unknown>, key: string, min: bigint, max?: bigint): bigint {
  const value = row[key];
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new Error(`Invalid treasury ${key}`);
  const amount = BigInt(value);
  assertUint256(amount, key);
  if (amount < min || (max !== undefined && amount > max)) throw new Error(`Invalid treasury ${key} bounds`);
  return amount;
}

/**
 * Loads the operator's independent, funded-only wallet policy for each chain and agent.
 * Inputs: env - server configuration; protectedAccounts - customer, vault or operator addresses to exclude.
 * Returns: validated chain-specific wallets, without reading a network.
 * Errors: Error - Unsafe or incomplete configuration.
 */
export function loadTreasuryAccounts(env: NodeJS.ProcessEnv, protectedAccounts: readonly Address[] = []): TreasuryAccount[] {
  const raw = env.TREASURY_ACCOUNTS?.trim();
  if (!raw) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error("TREASURY_ACCOUNTS is not valid JSON");
  }
  if (!Array.isArray(rows) || rows.length > 6) throw new Error("Treasury policy must be an array of at most six wallets");
  const forbidden = new Set(protectedAccounts.map(parseAddress));
  const keys = [...loadSettlerKeys(env).values(), env.COORDINATOR_PRIVATE_KEY, env.ATTESTOR_PRIVATE_KEY,
    env.HCS_OPERATOR_PRIVATE_KEY, env.HEDERA_OPERATOR_KEY];
  for (const key of keys) {
    const hex = key?.trim().replace(/^0x/i, "");
    if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) forbidden.add(parseAddress(privateKeyToAccount(`0x${hex}`).address));
  }
  for (const value of [env.VAULT_ADDRESS, env.REGISTRY_ADDRESS, env.VAULT_OWNER, env.COORDINATOR, env.ATTESTOR]) {
    if (value) forbidden.add(parseAddress(value.trim()));
  }
  const registered = new Set<string>();
  return rows.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid treasury wallet entry");
    const row = value as Record<string, unknown>;
    const strategy = [ALPHA, BETA, GAMMA].find((item) => item.id === row.agent);
    const network = row.network;
    if (!strategy || (network !== "hedera" && network !== "sepolia")) throw new Error("Invalid treasury agent or network");
    const venue = VENUES[network];
    const keyName = `TREASURY_${strategy.id}_${network.toUpperCase()}_PRIVATE_KEY`;
    const key = env[keyName]?.trim();
    if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`Missing or invalid ${keyName}`);
    const account = privateKeyToAccount(key as Hex);
    const wallet = parseAddress(String(row.wallet));
    const settlement = parseAddress(String(row.settlementToken));
    const counter = parseAddress(String(row.counterToken));
    const rpc = env[venue.rpc]?.trim();
    if (!rpc || !URL.canParse(rpc) || !["http:", "https:"].includes(new URL(rpc).protocol)) throw new Error(`Missing or invalid ${venue.rpc}`);
    if (wallet !== parseAddress(account.address) || forbidden.has(wallet) || registered.has(keyName)) {
      throw new Error("Treasury wallet must match its dedicated, unique signer");
    }
    const zero = "0x0000000000000000000000000000000000000000";
    if (counter === settlement || [counter, settlement].some((token) => token === zero || token === wallet)) {
      throw new Error("Treasury policy requires two distinct ERC-20 assets");
    }
    if (network === "hedera" && env.SETTLEMENT_TOKEN && settlement !== parseAddress(env.SETTLEMENT_TOKEN)) {
      throw new Error("Hedera treasury settlement token differs from the configured vault token");
    }
    forbidden.add(wallet);
    registered.add(keyName);
    const maxSwapIn = limit(row, "maxSwapIn", 100n);
    const maxDailySpend = limit(row, "maxDailySpend", maxSwapIn);
    const targetSettlement = limit(row, "targetSettlement", 1n);
    const minimumReserve = limit(row, "minimumReserve", 0n, targetSettlement);
    const minimumGas = limit(row, "minimumGas", 1n);
    const maxSlippageBps = limit(row, "maxSlippageBps", 0n, 500n);
    const maxPriceImpactBps = limit(row, "maxPriceImpactBps", 0n, 500n);
    const maxMarketAgeSeconds = limit(row, "maxMarketAgeSeconds", 5n, 60n);
    const minIntervalSeconds = limit(row, "minIntervalSeconds", 60n, 86400n);
    const feeTier = Number(limit(row, "feeTier", 1n, 1_000_000n));
    const dex = venue.policy({
      allowedTokensIn: [settlement, counter], allowedTokensOut: [settlement, counter],
      maxAmountIn: maxSwapIn, maxDailyAmountIn: maxDailySpend,
      maxSlippageBps, recipient: wallet, quoteMaxAgeMs: Number(maxMarketAgeSeconds) * 1000,
    });
    return {
      scope: { agentId: settlerNamehash(strategy.ensName), chainId: venue.id, wallet, venue: dex.venue },
      strategy: strategy.id, network, account, rpc, settlement, counter, feeTier,
      policy: {
        maxSwapIn, maxDailySpend, targetSettlement, minimumReserve, minimumGas, maxSlippageBps,
        maxPriceImpactBps, maxMarketAgeSeconds, minIntervalSeconds,
        allowedTokens: dex.allowedTokensIn, allowedRouters: [dex.router],
      },
    };
  });
}

/**
 * Verifies RPC and prepares the exact two allowed route directions for one wallet.
 * Inputs: config - chain-specific signer and approved limits; observedAt - tick start in Unix seconds.
 * Returns: read-only quote and simulation methods plus the verified client.
 * Errors: Error - Wrong RPC chain, invalid route, or unsafe quote.
 */
async function openTreasury(config: TreasuryAccount, observedAt: bigint) {
  const { scope, policy, network, settlement, counter, feeTier } = config;
  const venue = VENUES[network];
  const client = await createVerifiedClient(config.rpc, scope.chainId);
  const dex = venue.policy({
    allowedTokensIn: policy.allowedTokens, allowedTokensOut: policy.allowedTokens,
    maxAmountIn: policy.maxSwapIn, maxDailyAmountIn: policy.maxDailySpend,
    maxSlippageBps: policy.maxSlippageBps, recipient: scope.wallet, quoteMaxAgeMs: Number(policy.maxMarketAgeSeconds) * 1000,
  });
  const networkChain = defineChain({
    id: Number(scope.chainId), name: network,
    nativeCurrency: { name: network === "hedera" ? "HBAR" : "Ether", symbol: network === "hedera" ? "HBAR" : "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpc] } }, testnet: true,
  });
  const quotePlans = new Map<SwapQuote, SwapPlan>();
  /** Reads the wallet balance in token units. Inputs: token - approved account asset. Returns: balance. Errors: RPC error. */
  const balance = (token: Address) => client.readContract({
    address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [scope.wallet],
  });
  /** Reads wallet gas funding. Inputs: none. Returns: native RPC units. Errors: RPC error. */
  const readGas = () => client.getBalance({ address: scope.wallet });
  const methods = {
    /** Quotes an approved direction. Inputs: request - exact route and amount. Returns: bounded price and cost. Errors: unsafe or unavailable route. */
    quoteExactInput: async ({ chainId, tokenIn, tokenOut, amountIn, recipient }) => {
      if (chainId !== scope.chainId || recipient !== scope.wallet ||
          !((tokenIn === settlement && tokenOut === counter) || (tokenIn === counter && tokenOut === settlement))) {
        throw new Error("Treasury route is outside policy");
      }
      const probeIn = amountIn / 100n;
      if (probeIn === 0n) throw new Error("Treasury trade is too small to measure price impact");
      const block = await client.getBlock();
      if (block.number === null) throw new Error("Treasury quote needs a mined block");
      const [quote, probe] = await Promise.all([
        venue.quote(client, tokenIn, tokenOut, amountIn, feeTier, block.number),
        venue.quote(client, tokenIn, tokenOut, probeIn, feeTier, block.number),
      ]);
      quote.quotedAtMs = Math.min(quote.quotedAtMs, Number(block.timestamp) * 1000);
      if (probe.amountOut <= 0n || probe.router !== quote.router || probe.feeTier !== quote.feeTier) {
        throw new Error("Treasury price impact reference is unavailable");
      }
      const reference = (probe.amountOut + 1n) * amountIn;
      const difference = reference - quote.amountOut * probeIn;
      const priceImpactBps = difference > 0n ? (difference * 10_000n + reference - 1n) / reference : 0n;
      const nowMs = Date.now();
      const deadlineSeconds = BigInt(Math.floor(quote.quotedAtMs / 1000)) + policy.maxMarketAgeSeconds;
      const minOut = minimumAmountOut(quote.amountOut, policy.maxSlippageBps);
      const plan = venue.prepare({ quote, amountOutMin: minOut, recipient, deadlineSeconds }, dex, 0n, nowMs, BigInt(Math.floor(nowMs / 1000)));
      const gas = plan.gasEstimate ?? await client.estimateGas({ account: scope.wallet, to: plan.to, data: plan.data, value: plan.value });
      const bounded = {
        chainId, tokenIn, tokenOut, amountIn, expectedOut: quote.amountOut, minOut,
        expiry: deadlineSeconds, router: plan.to, recipient, priceImpactBps,
        estimatedGas: gas * await client.getGasPrice(), observedAt,
      };
      quotePlans.set(bounded, plan);
      return bounded;
    },
  } satisfies Pick<TreasuryAdapter, "quoteExactInput">;
  return { client, networkChain, balance, readGas, quotePlans, ...methods, dex };
}

/**
 * Restores exact integer units in a database plan written before submission.
 * Inputs: plan - persisted PostgreSQL JSON; scope - approved reconciliation chain.
 * Returns: original plan with bigint amounts.
 * Errors: Error - Invalid evidence.
 */
function restorePlan(plan: Record<string, string | number | null>, scope: TreasuryScope): SwapPlan {
  if (plan.chainId !== scope.chainId.toString() || plan.venue !== scope.venue || plan.recipient !== scope.wallet) {
    throw new Error("Stored treasury plan belongs to a different wallet or chain");
  }
  return {
    venue: scope.venue, chainId: scope.chainId, to: parseAddress(String(plan.to)), data: plan.data as Hex,
    value: BigInt(String(plan.value)), tokenIn: parseAddress(String(plan.tokenIn)), tokenOut: parseAddress(String(plan.tokenOut)),
    amountIn: BigInt(String(plan.amountIn)), quotedAmountOut: BigInt(String(plan.quotedAmountOut)),
    amountOutMin: BigInt(String(plan.amountOutMin)), slippageBps: BigInt(String(plan.slippageBps)),
    recipient: scope.wallet, feeTier: Number(plan.feeTier), deadlineSeconds: BigInt(String(plan.deadlineSeconds)),
    gasEstimate: plan.gasEstimate === null ? null : BigInt(String(plan.gasEstimate)), quotedAtMs: Number(plan.quotedAtMs),
  };
}

/**
 * Reconciles fenced effects, evaluates live inventory and executes one eligible decision.
 * Inputs: pool - PostgreSQL; config - approved wallet; discover - live ENS and registry reads; jev - model settings.
 * Returns: nothing. Ambiguous transactions remain fenced for later receipt reads.
 * Errors: Error - Failed configuration, execution or infrastructure.
 */
export async function runTreasury(
  pool: Pool, config: TreasuryAccount, discover: (now: bigint) => Promise<VerifiedAgent[]>, jev: TreasuryInput["jev"],
) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const { scope, policy, settlement, counter } = config;
  const dex = await openTreasury(config, now);
  for (const pending of await pendingTreasury(pool, scope)) {
    try {
      const plan = restorePlan(pending.plan, scope);
      const evidence = await readSwapEvidence(dex.client, plan, scope.wallet, pending.tx_hash);
      await finishTreasury(pool, pending.action_id, evidence, pending.audit);
    } catch (error) {
      await interruptTreasury(pool, pending.action_id);
      throw error;
    }
  }
  const [settlementFacts, counterFacts] = await Promise.all([readTokenFacts(dex.client, settlement), readTokenFacts(dex.client, counter)]);
  /** Collects live inventory and exposure. Inputs: none. Returns: chain-specific books. Errors: unavailable or unsafe identity. */
  const readState = async (): Promise<TreasuryBooks> => {
    const [verified, settlementBalance, counterBalance, gasBalance, settlementSpend, counterSpend] = await Promise.all([
      discover(now), dex.balance(settlement), dex.balance(counter), dex.readGas(),
      readSpend(pool, scope, settlement), readSpend(pool, scope, counter),
    ]);
    const agent = verified.find((item) => item.ensNamehash === scope.agentId);
    if (!agent?.bond || !agent.account || agent.reasons.some((reason) => reason !== "TREASURY_SUSPENDED") ||
        verified.some((item) => item.account === scope.wallet)) throw new Error("Treasury agent or signer failed identity admission");
    const hed = config.network === "hedera";
    return {
      agentId: scope.agentId, account: scope.wallet, chainId: scope.chainId, chainKind: hed ? "HEDERA" : "UNISWAP",
      settlementToken: settlement, settlementDecimals: settlementFacts.decimals,
      wallet: [
        { token: settlement, amount: settlementBalance, decimals: settlementFacts.decimals },
        { token: counter, amount: counterBalance, decimals: counterFacts.decimals },
      ],
      gasBalance, totalBond: hed ? agent.bond.totalBondUsdc : 0n, reservedBond: hed ? agent.bond.reservedBondUsdc : 0n,
      outstandingExposure: hed ? agent.bond.reservedBondUsdc : 0n, reportedFiatPaise: 0n, customerDeposits: 0n,
      pendingSpend: settlementSpend.pendingSpend, confirmedSpend: settlementSpend.confirmedSpend,
      dailySpendDay: settlementSpend.dailySpendDay, tokenSpend: [counterSpend],
      marketObservedAt: now, lastOperationAt: null, dataKind: "LIVE",
    };
  };
  const books = await readState();
  const walletClient = createWalletClient({ account: config.account, chain: dex.networkChain, transport: http(config.rpc, { retryCount: 0 }) });
  let approved: { plan: SwapPlan; inputReserve: bigint; audit: ReturnType<typeof auditEventFromTreasury> } | null = null;
  const adapter: TreasuryAdapter = {
    testOnly: false, quoteExactInput: dex.quoteExactInput,
    readInventory: (_account, _chain, token) => dex.balance(token),
    readGas: dex.readGas,
    simulate: async (quote) => {
      if (!approved || quote.tokenIn !== approved.plan.tokenIn || quote.amountIn !== approved.plan.amountIn) return { ok: false, reason: "PLAN_MISMATCH" };
      await simulateSwap(dex.client, approved.plan, scope.wallet, policy.minimumGas, approved.inputReserve);
      return { ok: true };
    },
    execute: async (proposal) => {
      if (!approved) throw new Error("No approved treasury proposal");
      const evidence = await executeSwap({
        publicClient: dex.client, walletClient, plan: approved.plan, minimumGas: policy.minimumGas,
        inputReserve: approved.inputReserve, fence: (hash) => fenceTreasury(pool, proposal.actionId, hash),
      });
      await finishTreasury(pool, proposal.actionId, evidence, approved.audit);
      return { txHash: evidence.txHash };
    },
    readReceipt: async (_chain, hash) => ({
      status: (await dex.client.getTransactionReceipt({ hash })).status === "success" ? "SUCCESS" : "FAILED",
    }),
    reconcile: (before, after) => ({ delta: after - before }),
  };
  const decision = await decideTreasury({ books, policy, now, adapter, jev, readState });
  const proposal = decision.proposal;
  if (!proposal) {
    await recordTreasuryDecision(pool, scope, decision);
    return;
  }
  const plan = dex.quotePlans.get(proposal.quote);
  if (!plan) throw new Error("Treasury choice no longer identifies an approved quote");
  const current = await readState();
  const inputReserve = plan.tokenIn === settlement ? policy.targetSettlement + policy.minimumReserve + current.outstandingExposure : 0n;
  approved = { plan, inputReserve, audit: auditEventFromTreasury(decision, scope.agentId, now, "PASSED") };
  const ledger = await readSpend(pool, scope, plan.tokenIn);
  let reserved = false;
  try {
    const claim = await claimExecution({
      proposal, books: current, policy, ledger, now: BigInt(Math.floor(Date.now() / 1000)), stateSource: decision.stateSource, adapter,
      persist: async () => {
        reserved = await reserveTreasury(pool, scope, decision, plan, policy.maxDailySpend, policy.minIntervalSeconds, approved.audit);
        return reserved;
      },
    });
    if (claim.ok) await adapter.execute(proposal);
    else if (reserved) await interruptTreasury(pool, proposal.actionId);
  } catch (error) {
    if (reserved) await interruptTreasury(pool, proposal.actionId);
    throw error;
  }
}

/**
 * Checks both approved directions and funding without signing or submitting.
 * Inputs: config - one approved treasury wallet.
 * Returns: funding, allowance and price impact per direction.
 * Errors: Error - Unavailable RPC or route.
 */
export async function checkTreasury(config: TreasuryAccount) {
  const dex = await openTreasury(config, BigInt(Math.floor(Date.now() / 1000)));
  const gas = await dex.readGas();
  const routes = await Promise.all([[config.settlement, config.counter], [config.counter, config.settlement]].map(async ([tokenIn, tokenOut]) => {
    if (!tokenIn || !tokenOut) throw new Error("Treasury route is missing");
    const [balance, allowance] = await Promise.all([
      dex.balance(tokenIn), readAllowance(dex.client, tokenIn, config.scope.wallet, dex.dex.router),
    ]);
    try {
      const quote = await dex.quoteExactInput({
        chainId: config.scope.chainId, tokenIn, tokenOut, amountIn: config.policy.maxSwapIn, recipient: config.scope.wallet,
      });
      const inputReserve = tokenIn === config.settlement ? config.policy.targetSettlement + config.policy.minimumReserve : 0n;
      return { tokenIn, tokenOut, amountIn: quote.amountIn, expectedOut: quote.expectedOut, priceImpactBps: quote.priceImpactBps,
        balance, allowance, funded: balance >= quote.amountIn + inputReserve && allowance >= quote.amountIn &&
          gas >= config.policy.minimumGas + quote.estimatedGas && quote.priceImpactBps <= config.policy.maxPriceImpactBps };
    } catch {
      return { tokenIn, tokenOut, amountIn: config.policy.maxSwapIn, expectedOut: null, priceImpactBps: null, balance, allowance, funded: false };
    }
  }));
  return { gas, routes };
}
