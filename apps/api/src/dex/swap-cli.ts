/** Read-only quote, policy and funding preflight for the two testnet venues. */
import { parseArgs } from "node:util";
import type { PublicClient } from "viem";
import { type Address, ProtocolError, parseAddress } from "@payblo/shared";
import { ERC20_ABI, createVerifiedClient, readAllowance, readTokenFacts } from "./client.ts";
import type { PrepareSwap } from "./execute.ts";
import { type SwapPolicy, type SwapQuote, minimumAmountOut } from "./policy.ts";
import * as saucerswap from "./saucerswap.ts";
import * as uniswap from "./uniswap.ts";

/** How old a quote may be when the swap is sent. */
const QUOTE_MAX_AGE_MS = 60_000;

/** Everything that differs between the two venues. */
type Venue = {
  chainId: bigint;
  rpcEnv: string;
  quote: (client: PublicClient, tokenIn: Address, tokenOut: Address, amountIn: bigint, fee: number) => Promise<SwapQuote>;
  policy: (bounds: Parameters<typeof uniswap.sepoliaSwapPolicy>[0]) => SwapPolicy;
  prepare: PrepareSwap;
  findPool: ((client: PublicClient, a: Address, b: Address, fee: number) => Promise<{ pool: Address | null; liquidity: bigint }>) | null;
};

const VENUES: Record<string, Venue> = {
  "uniswap-sepolia": {
    chainId: uniswap.SEPOLIA_CHAIN_ID,
    rpcEnv: "SEPOLIA_RPC_URL",
    quote: uniswap.quoteExactInputSingle,
    policy: uniswap.sepoliaSwapPolicy,
    prepare: uniswap.prepareSepoliaSwap,
    findPool: uniswap.findPool,
  },
  "saucerswap-hedera": {
    chainId: saucerswap.HEDERA_TESTNET_CHAIN_ID,
    rpcEnv: "HEDERA_TESTNET_RPC_URL",
    quote: saucerswap.quoteExactInputSingle,
    policy: saucerswap.hederaSwapPolicy,
    prepare: saucerswap.prepareHederaSwap,
    findPool: null,
  },
};

/**
 * Reads a required string flag.
 *
 * Inputs:
 *   values - Parsed flags.
 *   name - Flag name without dashes.
 *
 * Returns:
 *   The trimmed value.
 *
 * Errors:
 *   Error - If the flag is missing or empty.
 */
function required(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`--${name} is required`);
  }
  return value.trim();
}

/**
 * Parses a non-negative integer flag in base units.
 *
 * Inputs:
 *   text - Flag value.
 *   name - Flag name, for the error.
 *
 * Returns:
 *   The integer.
 *
 * Errors:
 *   Error - If the text is not a plain decimal integer.
 */
function integer(text: string, name: string): bigint {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a whole number in base units`);
  return BigInt(text);
}

/**
 * Converts bigints to strings for printing.
 *
 * Inputs:
 *   value - Anything JSON can hold, plus bigints.
 *
 * Returns:
 *   Pretty JSON text.
 *
 * Errors: None.
 */
function show(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item), 2);
}

/**
 * Runs the command.
 *
 * Inputs: none. Reads flags from argv and the RPC URL and, with
 * Venue RPC URL from the environment.
 *
 * Returns: nothing. Prints the plan or the evidence as JSON.
 *
 * Errors:
 *   Error - If a flag or setting is missing or invalid. ProtocolError - If a
 *   policy check fails. The process exits 1.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      venue: { type: "string" },
      "token-in": { type: "string" },
      "token-out": { type: "string" },
      "amount-in": { type: "string" },
      "max-amount-in": { type: "string" },
      "fee-tier": { type: "string" },
      "max-slippage-bps": { type: "string" },
      payer: { type: "string" },
      recipient: { type: "string" },
      "amount-out-min": { type: "string" },
      "deadline-minutes": { type: "string", default: "10" },
      "decision-ref": { type: "string" },
    },
  });

  const venueName = required(values, "venue");
  const venue = VENUES[venueName];
  if (venue === undefined) throw new Error(`--venue must be one of ${Object.keys(VENUES).join(", ")}`);
  const rpcUrl = (process.env[venue.rpcEnv] ?? "").trim();
  if (rpcUrl.length === 0) throw new Error(`${venue.rpcEnv} is not set`);

  const tokenIn = parseAddress(required(values, "token-in"));
  const tokenOut = parseAddress(required(values, "token-out"));
  const amountIn = integer(required(values, "amount-in"), "amount-in");
  const maxAmountIn = integer(required(values, "max-amount-in"), "max-amount-in");
  const feeTier = Number(integer(required(values, "fee-tier"), "fee-tier"));
  const maxSlippageBps = integer(required(values, "max-slippage-bps"), "max-slippage-bps");
  const payer = parseAddress(required(values, "payer"));
  const recipient = parseAddress(values.recipient ?? payer);
  const deadlineMinutes = Number(integer(values["deadline-minutes"] ?? "10", "deadline-minutes"));
  if (deadlineMinutes < 1 || deadlineMinutes > 30) throw new Error("--deadline-minutes must be 1 to 30");
  const decisionRef = values["decision-ref"] ?? null;

  const client = await createVerifiedClient(rpcUrl, venue.chainId);
  const policy = venue.policy({
    allowedTokensIn: [tokenIn],
    allowedTokensOut: [tokenOut],
    maxAmountIn,
    // One swap per run: the daily ceiling is the single-swap ceiling.
    maxDailyAmountIn: maxAmountIn,
    maxSlippageBps,
    recipient,
    quoteMaxAgeMs: QUOTE_MAX_AGE_MS,
  });
  const deadlineFor = (): bigint => BigInt(Math.floor(Date.now() / 1000) + deadlineMinutes * 60);

  const [factsIn, factsOut] = await Promise.all([
    readTokenFacts(client, tokenIn),
    readTokenFacts(client, tokenOut),
  ]);
  const pool = venue.findPool === null ? null : await venue.findPool(client, tokenIn, tokenOut, feeTier);
  if (pool !== null && (pool.pool === null || pool.liquidity === 0n)) {
    throw new Error(`No pool with liquidity for this pair at fee tier ${feeTier}; no other tier is tried`);
  }
  const quote = await venue.quote(client, tokenIn, tokenOut, amountIn, feeTier);
  const suggestedFloor = minimumAmountOut(quote.amountOut, maxSlippageBps);

  const amountOutMin =
    values["amount-out-min"] === undefined ? suggestedFloor : integer(values["amount-out-min"], "amount-out-min");
  const plan = venue.prepare(
    { quote, amountOutMin, recipient, deadlineSeconds: deadlineFor() },
    policy,
    0n,
    Date.now(),
    BigInt(Math.floor(Date.now() / 1000)),
  );
  const [balance, allowance, gasPrice] = await Promise.all([
    client.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: "balanceOf", args: [payer] }),
    readAllowance(client, tokenIn, payer, plan.to),
    client.getGasPrice(),
  ]);
  let gas: { estimate: bigint | null; maxFeeNative: bigint | null; note: string } = {
    estimate: null,
    maxFeeNative: null,
    note: "",
  };
  try {
    const estimate = await client.estimateGas({ account: payer, to: plan.to, data: plan.data, value: plan.value });
    gas = { estimate, maxFeeNative: estimate * gasPrice, note: "estimated against current state" };
  } catch (error) {
    gas.note = `not estimable now (${error instanceof Error ? error.message.split("\n")[0]?.replace(/https?:\/\/\S+/g, "<rpc>") : "unknown"}); usually the allowance or balance below`;
  }
  console.log(
    show({
      mode: "DRY RUN: nothing signed or sent",
      venue: venueName,
      chainId: venue.chainId,
      router: plan.to,
      tokenIn: { address: tokenIn, ...factsIn },
      tokenOut: { address: tokenOut, ...factsOut },
      pool,
      amountIn: plan.amountIn,
      quotedAmountOut: plan.quotedAmountOut,
      amountOutMin: plan.amountOutMin,
      slippageBps: plan.slippageBps,
      feeTier,
      payer,
      recipient,
      deadlineSeconds: plan.deadlineSeconds,
      payerBalanceIn: balance,
      routerAllowance: allowance,
      readyToSend: balance >= plan.amountIn && allowance >= plan.amountIn,
      gas,
      gasPriceWei: gasPrice,
      calldata: plan.data,
      decisionRef,
    }),
  );
}

main().catch((error: unknown) => {
  const message = error instanceof ProtocolError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  console.error(message.replace(/https?:\/\/\S+/g, "<rpc>"));
  process.exit(1);
});
