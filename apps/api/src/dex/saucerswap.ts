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
 * SaucerSwap V2 on Hedera testnet, EVM chain id 296.
 *
 * SaucerSwap's deployments page lists Hedera contract ids only, with no 0x
 * form, so each id was resolved through the official testnet mirror node
 * (/api/v1/contracts/<id>, field evm_address) and then confirmed to return
 * bytecode over the Hedera JSON-RPC relay:
 *
 *   SaucerSwapV2SwapRouter  0.0.1414040 -> 0x...159398
 *   SaucerSwapV2QuoterV2    0.0.1390002 -> 0x...1535b2
 *   WHBAR (contract)        0.0.15057   -> 0x...003ad1
 *
 * The router is NOT the SwapRouter02 interface used on Sepolia. Its bytecode
 * contains exactInputSingle selector 0x414bf389, the original Uniswap v3
 * SwapRouter shape whose params carry `deadline` as a field, and
 * multicall(bytes[]) rather than multicall(uint256,bytes[]). Encoding the
 * Sepolia call here would hit an unknown selector. The quoter does share
 * Uniswap's QuoterV2 selector 0xc6a5026a.
 *
 * WHBAR has two addresses and they are not interchangeable. The wrapper
 * contract 0.0.15057 (0x...3ad1) is what you call to wrap and unwrap HBAR; it
 * is not an ERC-20 and reverts on decimals() and symbol(), confirmed over the
 * testnet relay. The HTS token 0.0.15058 (0x...3ad2) is the ERC-20-facing
 * address: it answers decimals() with 8 and symbol() with "WHBAR". A swap, an
 * allowance and a balance all use the token address. Pointing a swap at the
 * wrapper would spend against an address that cannot transfer.
 *
 * SaucerSwap's testnet deployment list has no USDC or other stablecoin, so
 * there is no documented stable route on this venue. A settlement-asset swap
 * cannot be quoted here until a pair with real liquidity is identified.
 */
export const HEDERA_TESTNET_CHAIN_ID = 296n;

export const SAUCERSWAP_TESTNET = {
  /** 0.0.1414040 */
  swapRouter: "0x0000000000000000000000000000000000159398" as Address,
  /** 0.0.1390002 */
  quoterV2: "0x00000000000000000000000000000000001535b2" as Address,
  /**
   * 0.0.15058, the WHBAR HTS token. This is the ERC-20-facing address, and the
   * one a swap, allowance or balance must use. It reports 8 decimals.
   */
  whbarToken: "0x0000000000000000000000000000000000003ad2" as Address,
  /**
   * 0.0.15057, the WHBAR wrapper contract, for wrapping and unwrapping HBAR.
   * Not an ERC-20: decimals() and symbol() revert. Never use it as a token.
   */
  whbarContract: "0x0000000000000000000000000000000000003ad1" as Address,
} as const;

/**
 * WHBAR reports 8 decimals, read from the token on testnet. Treating it as 18
 * is wrong by a factor of 10^10.
 */
export const WHBAR_DECIMALS = 8;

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

/**
 * The original Uniswap v3 SwapRouter shape, confirmed by selector 0x414bf389
 * in the deployed bytecode. Note `deadline` inside the struct: that is the
 * difference from SwapRouter02 and the reason the Sepolia encoding is not
 * reused.
 */
const SWAP_ROUTER_V1_ABI = [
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
          { name: "deadline", type: "uint256" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
] as const;

/**
 * Reads a real quote from SaucerSwap's QuoterV2 for one exact-input swap.
 *
 * Moves no funds and needs no key. The quoter is not a view function, so it
 * is called through eth_call rather than read as state.
 *
 * Inputs:
 *   client - Verified Hedera testnet client.
 *   tokenIn - Token to spend, as its EVM address.
 *   tokenOut - Token to receive, as its EVM address.
 *   amountIn - Input in tokenIn native units. WHBAR uses 8 decimals.
 *   feeTier - Pool fee tier to route through. No other tier is substituted.
 *
 *   blockNumber - Optional block for comparing quotes against the same pool state.
 *
 * Returns:
 *   A quote stamped with the time it was read.
 *
 * Errors:
 *   ProtocolError BUDGET_EXCEEDED - If amountIn is not positive.
 *   ProtocolError INVALID_POLICY - If the quoter returned no output, which
 *   means that route has no usable liquidity.
 *   Error - If the relay could not be reached or the call reverted.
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
    address: SAUCERSWAP_TESTNET.quoterV2,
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
    venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET,
    chainId: HEDERA_TESTNET_CHAIN_ID,
    tokenIn: parseAddress(tokenIn),
    tokenOut: parseAddress(tokenOut),
    amountIn,
    amountOut,
    feeTier,
    quoter: SAUCERSWAP_TESTNET.quoterV2,
    router: SAUCERSWAP_TESTNET.swapRouter,
    quotedAtMs: Date.now(),
    gasEstimate,
  };
}

/**
 * The policy a Hedera testnet swap must satisfy, with this venue's fixed fields.
 *
 * Inputs:
 *   bounds.allowedTokensIn - Tokens that may be spent, as EVM addresses.
 *   bounds.allowedTokensOut - Tokens that may be received.
 *   bounds.maxAmountIn - Ceiling for one swap, in tokenIn native units.
 *   bounds.maxDailyAmountIn - Ceiling for the UTC day, same units.
 *   bounds.maxSlippageBps - Largest shortfall allowed against a quote.
 *   bounds.recipient - Exact account that must receive tokenOut.
 *   bounds.quoteMaxAgeMs - How old a quote may be when used.
 *
 * Returns:
 *   A policy pinned to SaucerSwap V2 on Hedera testnet.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an address is not 20 bytes of hex.
 */
export function hederaSwapPolicy(bounds: {
  allowedTokensIn: readonly Address[];
  allowedTokensOut: readonly Address[];
  maxAmountIn: bigint;
  maxDailyAmountIn: bigint;
  maxSlippageBps: bigint;
  recipient: Address;
  quoteMaxAgeMs: number;
}): SwapPolicy {
  return {
    venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET,
    chainId: HEDERA_TESTNET_CHAIN_ID,
    router: SAUCERSWAP_TESTNET.swapRouter,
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
 * No key is held, read, or needed. The deadline is encoded into the router's
 * own params struct, so expiry is enforced on chain and not only by our
 * policy. There is no multicall wrapper here, because this router's
 * multicall takes no deadline.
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
export function prepareHederaSwap(
  request: SwapRequest,
  policy: SwapPolicy,
  spentTodayIn: bigint,
  nowMs: number,
  nowSeconds: bigint,
): SwapPlan {
  const slippageBps = assertSwapAllowed(request, policy, spentTodayIn, nowMs, nowSeconds);
  const quote = request.quote;

  const data = encodeFunctionData({
    abi: SWAP_ROUTER_V1_ABI,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn: quote.tokenIn,
        tokenOut: quote.tokenOut,
        fee: quote.feeTier,
        recipient: request.recipient,
        deadline: request.deadlineSeconds,
        amountIn: quote.amountIn,
        amountOutMinimum: request.amountOutMin,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });

  return {
    venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET,
    chainId: HEDERA_TESTNET_CHAIN_ID,
    to: SAUCERSWAP_TESTNET.swapRouter,
    data,
    // Zero: tokenIn is a token, so no HBAR is attached. An HBAR-in swap would
    // wrap through WHBAR first and is not supported here.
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
