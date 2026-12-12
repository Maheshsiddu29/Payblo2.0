import { encodeFunctionData } from "viem";
import type { PublicClient } from "viem";
import { type Address, ProtocolCode, ProtocolError, parseAddress } from "@payblo/shared";
import {
  type SwapPlan,
  type SwapPolicy,
  type SwapQuote,
  type SwapRequest,
  SwapVenue,
  assertSwapAllowed,
} from "./policy.ts";

/**
 * Uniswap v3 on Ethereum Sepolia, chain id 11155111.
 *
 * Addresses are taken verbatim from Uniswap's official deployments page
 * (developers.uniswap.org, v3 Ethereum deployments, "Ethereum Sepolia"
 * column) and each was independently confirmed to return bytecode on Sepolia
 * before being written here. They are not derived from any other chain's
 * deployment: Uniswap's own documentation warns that v3 addresses are no
 * longer the same across chains.
 *
 * SwapRouter02 is used rather than UniversalRouter. The docs name
 * UniversalRouter the preferred entrypoint but do not deprecate
 * SwapRouter02, and UniversalRouter requires Permit2 plus command encoding,
 * which is a larger surface than a single bounded swap needs.
 */
export const SEPOLIA_CHAIN_ID = 11_155_111n;

export const UNISWAP_SEPOLIA = {
  factory: "0x0227628f3f023bb0b980b67d528571c95c6dac1c" as Address,
  swapRouter02: "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e" as Address,
  quoterV2: "0xed1f6473345f45b75f8179591dd5ba1888cf2fb3" as Address,
  nonfungiblePositionManager: "0x1238536071e1c677a632429e3655c799b22cda52" as Address,
  weth9: "0xfff9976782d46cc05630d1f6ebab18b2324d6b14" as Address,
} as const;

/** Fee tiers Uniswap v3 supports, in hundredths of a basis point. */
export const UNISWAP_FEE_TIERS = [100, 500, 3000, 10000] as const;

const QUOTER_V2_ABI = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

const SWAP_ROUTER_02_ABI = [
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
  {
    type: "function",
    name: "multicall",
    stateMutability: "payable",
    inputs: [
      { name: "deadline", type: "uint256" },
      { name: "data", type: "bytes[]" },
    ],
    outputs: [{ name: "", type: "bytes[]" }],
  },
] as const;

const FACTORY_ABI = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [
      { name: "tokenA", type: "address" },
      { name: "tokenB", type: "address" },
      { name: "fee", type: "uint24" },
    ],
    outputs: [{ name: "pool", type: "address" }],
  },
] as const;

const POOL_ABI = [
  {
    type: "function",
    name: "liquidity",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint128" }],
  },
] as const;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Finds the pool for a pair and fee tier, and reports its liquidity.
 *
 * A quote against a pool with no liquidity is meaningless, so the pool is
 * looked up rather than assumed to exist. The factory is the authority on
 * which pool address belongs to a pair, so no address is computed here.
 *
 * Inputs:
 *   client - Verified Sepolia client.
 *   tokenA - One token of the pair.
 *   tokenB - The other token.
 *   feeTier - Fee tier to look up.
 *
 * Returns:
 *   pool - Pool address, or null when the factory has none for that tier.
 *   liquidity - In-range liquidity, or zero when there is no pool.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If a token address is not 20 bytes.
 */
export async function findPool(
  client: PublicClient,
  tokenA: Address,
  tokenB: Address,
  feeTier: number,
): Promise<{ pool: Address | null; liquidity: bigint }> {
  const pool = await client.readContract({
    address: UNISWAP_SEPOLIA.factory,
    abi: FACTORY_ABI,
    functionName: "getPool",
    args: [parseAddress(tokenA), parseAddress(tokenB), feeTier],
  });

  if (pool.toLowerCase() === ZERO_ADDRESS) {
    return { pool: null, liquidity: 0n };
  }

  const liquidity = await client.readContract({
    address: pool,
    abi: POOL_ABI,
    functionName: "liquidity",
  });
  return { pool: parseAddress(pool), liquidity };
}

/**
 * Reads a real quote from QuoterV2 for one exact-input swap.
 *
 * This moves no funds and needs no key. QuoterV2 is not a view function —
 * it runs the swap and reverts internally — so it is called through eth_call
 * rather than read as state.
 *
 * Inputs:
 *   client - Verified Sepolia client.
 *   tokenIn - Token to spend.
 *   tokenOut - Token to receive.
 *   amountIn - Input in tokenIn native units. Must be positive.
 *   feeTier - Pool fee tier to route through. No other tier is substituted.
 *
 *   blockNumber - Optional block for comparing quotes against the same pool state.
 *
 * Returns:
 *   A quote stamped with the time it was read, for the freshness check.
 *
 * Errors:
 *   ProtocolError BUDGET_EXCEEDED - If amountIn is not positive.
 *   ProtocolError INVALID_POLICY - If the quoter returned no output, which
 *   means that route has no usable liquidity.
 *   Error - If the endpoint could not be reached or the call reverted.
 */
export async function quoteExactInputSingle(
  client: PublicClient,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  feeTier: number,
  blockNumber?: bigint,
): Promise<SwapQuote> {
  if (amountIn <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "amountIn must be positive");
  }

  const { result } = await client.simulateContract({
    address: UNISWAP_SEPOLIA.quoterV2,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    blockNumber,
    args: [
      {
        tokenIn: parseAddress(tokenIn),
        tokenOut: parseAddress(tokenOut),
        amountIn,
        fee: feeTier,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });

  const [amountOut, , , gasEstimate] = result;
  if (amountOut <= 0n) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Quoter returned no output for this route",
    );
  }

  return {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA,
    chainId: SEPOLIA_CHAIN_ID,
    tokenIn: parseAddress(tokenIn),
    tokenOut: parseAddress(tokenOut),
    amountIn,
    amountOut,
    feeTier,
    quoter: UNISWAP_SEPOLIA.quoterV2,
    router: UNISWAP_SEPOLIA.swapRouter02,
    quotedAtMs: Date.now(),
    gasEstimate,
  };
}

/**
 * The policy a Sepolia swap must satisfy, with this venue's fixed fields.
 *
 * The router, chain and venue are not caller-supplied, so a policy cannot be
 * built that authorizes a different router by mistake.
 *
 * Inputs:
 *   bounds.allowedTokensIn - Tokens that may be spent.
 *   bounds.allowedTokensOut - Tokens that may be received.
 *   bounds.maxAmountIn - Ceiling for one swap, in tokenIn native units.
 *   bounds.maxDailyAmountIn - Ceiling for the UTC day, same units.
 *   bounds.maxSlippageBps - Largest shortfall allowed against a quote.
 *   bounds.recipient - Exact account that must receive tokenOut.
 *   bounds.quoteMaxAgeMs - How old a quote may be when used.
 *
 * Returns:
 *   A policy pinned to Uniswap v3 on Sepolia.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an address is not 20 bytes of hex.
 */
export function sepoliaSwapPolicy(bounds: {
  allowedTokensIn: readonly Address[];
  allowedTokensOut: readonly Address[];
  maxAmountIn: bigint;
  maxDailyAmountIn: bigint;
  maxSlippageBps: bigint;
  recipient: Address;
  quoteMaxAgeMs: number;
}): SwapPolicy {
  return {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA,
    chainId: SEPOLIA_CHAIN_ID,
    router: UNISWAP_SEPOLIA.swapRouter02,
    allowedTokensIn: bounds.allowedTokensIn.map((token) => parseAddress(token)),
    allowedTokensOut: bounds.allowedTokensOut.map((token) => parseAddress(token)),
    maxAmountIn: bounds.maxAmountIn,
    maxDailyAmountIn: bounds.maxDailyAmountIn,
    maxSlippageBps: bounds.maxSlippageBps,
    recipient: parseAddress(bounds.recipient),
    quoteMaxAgeMs: bounds.quoteMaxAgeMs,
  };
}

/**
 * Validates a swap and encodes it as an unsigned transaction.
 *
 * No key is held, read, or needed. The result is calldata and a record of
 * what it will do, so a human can approve the exact transaction before it is
 * signed anywhere else.
 *
 * The call is wrapped in SwapRouter02's multicall(deadline, data) because
 * SwapRouter02's exactInputSingle params, unlike the original SwapRouter's,
 * carry no deadline field. Without the wrapper the expiry would exist only in
 * our own policy and not on chain, so a transaction left in the mempool could
 * execute at any later price.
 *
 * Inputs:
 *   request - The swap and the quote it is bound to.
 *   policy - Bounds the operator authorized.
 *   spentTodayIn - Input already spent at this venue in the current UTC day.
 *   nowMs - Current unix milliseconds, for quote freshness.
 *   nowSeconds - Current unix seconds, for the deadline.
 *
 * Returns:
 *   An unsigned plan: router, calldata, value, and every bound it satisfies.
 *
 * Errors:
 *   ProtocolError - Any failure from assertSwapAllowed: wrong venue, chain,
 *   router, token or recipient; input above a ceiling; floor of zero or above
 *   the quote; slippage above the policy; stale quote; or a passed deadline.
 */
export function prepareSepoliaSwap(
  request: SwapRequest,
  policy: SwapPolicy,
  spentTodayIn: bigint,
  nowMs: number,
  nowSeconds: bigint,
): SwapPlan {
  const slippageBps = assertSwapAllowed(request, policy, spentTodayIn, nowMs, nowSeconds);
  const quote = request.quote;

  const inner = encodeFunctionData({
    abi: SWAP_ROUTER_02_ABI,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn: quote.tokenIn,
        tokenOut: quote.tokenOut,
        fee: quote.feeTier,
        recipient: request.recipient,
        amountIn: quote.amountIn,
        amountOutMinimum: request.amountOutMin,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });

  const data = encodeFunctionData({
    abi: SWAP_ROUTER_02_ABI,
    functionName: "multicall",
    args: [request.deadlineSeconds, [inner]],
  });

  return {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA,
    chainId: SEPOLIA_CHAIN_ID,
    to: UNISWAP_SEPOLIA.swapRouter02,
    data,
    // Zero: tokenIn is an ERC-20, so nothing native is attached. A native-in
    // swap would wrap to WETH9 first and is not supported here.
    value: 0n,
    tokenIn: quote.tokenIn,
    tokenOut: quote.tokenOut,
    amountIn: quote.amountIn,
    quotedAmountOut: quote.amountOut,
    amountOutMin: request.amountOutMin,
    slippageBps,
    feeTier: quote.feeTier,
    recipient: request.recipient,
    deadlineSeconds: request.deadlineSeconds,
    gasEstimate: quote.gasEstimate,
    quotedAtMs: quote.quotedAtMs,
  };
}
