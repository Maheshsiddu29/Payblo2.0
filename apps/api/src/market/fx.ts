import { createPublicClient, http, type Address as ViemAddress } from "viem";
import { type Address, parseAddress } from "@payblo/shared";
import type { FxRate } from "../agents/settler.ts";

/** Description a feed contract must report, exactly as Chainlink publishes it. */
export const USDC_USD = "USDC / USD";
export const INR_USD = "INR / USD";
/** Chainlink's heartbeat for these feeds is one day. One extra hour allows for a late round. */
export const DEFAULT_FX_MAX_AGE_SECONDS = 90_000n;
/** A USDC valuation further than this from one dollar is treated as unavailable market data. */
export const MAX_USDC_DEVIATION_BPS = 300n;
/** Reads are reused for this long so each request does not hit the RPC twice. */
const CACHE_SECONDS = 30n;
const MAX_FUTURE_SKEW_SECONDS = 60n;

const FEED_ABI = [
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

export type FeedConfig = {
  rpcUrl: string;
  /** Chain the endpoint must report. A feed read from another chain is refused. */
  chainId: bigint;
  address: Address;
  description: typeof USDC_USD | typeof INR_USD;
};

export type FxConfig = {
  usdcUsd: FeedConfig;
  inrUsd: FeedConfig;
  maxAgeSeconds: bigint;
  /** Native decimals of the settlement token. Configured, not assumed. */
  tokenDecimals: number;
  /** Forex session check. Defaults to forexMarketOpen; tests inject a fixed answer. */
  marketOpen?: (now: bigint) => boolean;
};

export type FeedRound = {
  /** Chain id the endpoint reported for this read. */
  chainId: bigint;
  description: string;
  decimals: number;
  roundId: bigint;
  answer: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
};

export type FeedReader = (feed: FeedConfig) => Promise<FeedRound>;

export type FeedValue = {
  chainId: bigint;
  feed: Address;
  description: string;
  answer: bigint;
  decimals: number;
  updatedAt: bigint;
  roundId: bigint;
};

/** A timestamped reference rate. USDC valuation and USD/INR conversion stay separate. */
export type ReferenceRate = {
  source: "CHAINLINK";
  /** OPEN during Chainlink's forex window (Sunday 18:00 to Friday 17:00 New York time), otherwise CLOSED. */
  market: "OPEN" | "CLOSED";
  usdcUsd: FeedValue;
  inrUsd: FeedValue;
  /** Paise per native token unit, rounded down, for agent pricing and draft review. */
  fx: FxRate;
  observedAt: bigint;
  /** Whole paise one full token is worth at this rate, for display. */
  paisePerToken: bigint;
  /** Native decimals of the settlement token the rate is expressed in. */
  tokenDecimals: number;
};

export type FxReason =
  | "NOT_CONFIGURED"
  | "RPC_FAILURE"
  | "WRONG_FEED"
  | "WRONG_CHAIN"
  | "MARKET_CLOSED"
  | "INVALID_ANSWER"
  | "INCOMPLETE_ROUND"
  | "FUTURE_TIMESTAMP"
  | "STALE"
  | "USDC_DEPEGGED";

/**
 * Raised when market data is missing, wrong, or too old to price a payment.
 *
 * Inputs:
 *   reason - Stable reason code.
 *   message - Explanation without an RPC URL.
 *
 * Returns:
 *   An Error named FxUnavailableError.
 *
 * Errors: None.
 */
export class FxUnavailableError extends Error {
  readonly reason: FxReason;
  /** Unix seconds of the last update that was read, when one was read. Shown, never used to price. */
  readonly lastUpdatedAt: bigint | null;

  constructor(reason: FxReason, message: string, lastUpdatedAt: bigint | null = null) {
    super(message);
    this.name = "FxUnavailableError";
    this.reason = reason;
    this.lastUpdatedAt = lastUpdatedAt;
  }
}

/**
 * Reads the FX feed settings. All five values must be present together, or none.
 *
 * Inputs:
 *   env - FX_USDC_USD_RPC_URL, FX_USDC_USD_CHAIN_ID, FX_USDC_USD_FEED, FX_INR_USD_RPC_URL,
 *   FX_INR_USD_CHAIN_ID, FX_INR_USD_FEED and SETTLEMENT_TOKEN_DECIMALS; FX_MAX_AGE_SECONDS is
 *   optional. The two feeds may be on different chains; each chain id is checked on every read.
 *
 * Returns:
 *   The settings, or null when none is set. Feed contents are checked when read, not here.
 *
 * Errors:
 *   Error - If only some values are set, an address is not 20 bytes, or a number is out of range.
 */
export function loadFxConfig(env: NodeJS.ProcessEnv = process.env): FxConfig | null {
  const values = {
    usdcRpc: (env.FX_USDC_USD_RPC_URL ?? "").trim(),
    usdcChain: (env.FX_USDC_USD_CHAIN_ID ?? "").trim(),
    usdcFeed: (env.FX_USDC_USD_FEED ?? "").trim(),
    inrRpc: (env.FX_INR_USD_RPC_URL ?? "").trim(),
    inrChain: (env.FX_INR_USD_CHAIN_ID ?? "").trim(),
    inrFeed: (env.FX_INR_USD_FEED ?? "").trim(),
    decimals: (env.SETTLEMENT_TOKEN_DECIMALS ?? "").trim(),
  };
  const present = Object.values(values).filter((value) => value.length > 0).length;
  if (present === 0) return null;
  if (present !== 7) throw new Error("Set all FX feed settings and SETTLEMENT_TOKEN_DECIMALS, or none");
  if (!/^[1-9][0-9]*$/.test(values.usdcChain) || !/^[1-9][0-9]*$/.test(values.inrChain)) {
    throw new Error("FX feed chain ids must be positive integers");
  }
  if (!/^[0-9]{1,2}$/.test(values.decimals) || Number(values.decimals) > 36) {
    throw new Error("SETTLEMENT_TOKEN_DECIMALS must be an integer from 0 to 36");
  }
  const ageText = (env.FX_MAX_AGE_SECONDS ?? "").trim();
  if (ageText.length > 0 && !/^[1-9][0-9]*$/.test(ageText)) throw new Error("FX_MAX_AGE_SECONDS must be a positive integer");
  let usdcAddress: Address;
  let inrAddress: Address;
  try {
    usdcAddress = parseAddress(values.usdcFeed);
    inrAddress = parseAddress(values.inrFeed);
  } catch {
    throw new Error("FX feed addresses must be 20 bytes of hex");
  }
  return {
    usdcUsd: { rpcUrl: values.usdcRpc, chainId: BigInt(values.usdcChain), address: usdcAddress, description: USDC_USD },
    inrUsd: { rpcUrl: values.inrRpc, chainId: BigInt(values.inrChain), address: inrAddress, description: INR_USD },
    maxAgeSeconds: ageText.length > 0 ? BigInt(ageText) : DEFAULT_FX_MAX_AGE_SECONDS,
    tokenDecimals: Number(values.decimals),
  };
}

/**
 * Reads one Chainlink aggregator over JSON-RPC. Reads only; nothing is signed or sent.
 *
 * Inputs:
 *   feed - RPC URL and aggregator proxy address.
 *
 * Returns:
 *   Description, decimals and the latest round.
 *
 * Errors:
 *   Error - If the RPC or the contract call fails. readReferenceRate maps this to RPC_FAILURE.
 */
export const readChainlinkFeed: FeedReader = async (feed) => {
  const client = createPublicClient({ transport: http(feed.rpcUrl, { timeout: 5_000, retryCount: 1 }) });
  const address = feed.address as ViemAddress;
  const [chainId, description, decimals, round] = await Promise.all([
    client.getChainId(),
    client.readContract({ address, abi: FEED_ABI, functionName: "description" }),
    client.readContract({ address, abi: FEED_ABI, functionName: "decimals" }),
    client.readContract({ address, abi: FEED_ABI, functionName: "latestRoundData" }),
  ]);
  return { chainId: BigInt(chainId), description, decimals, roundId: round[0], answer: round[1], updatedAt: round[3], answeredInRound: round[4] };
};

let cached: { key: string; at: bigint; rate: ReferenceRate } | null = null;

/**
 * Reads USDC/USD and INR/USD and combines them into paise per native token unit.
 *
 * paise = units * usdcUsd * 10^inrDecimals * 100 / (inrUsd * 10^usdcDecimals * 10^tokenDecimals).
 * Every round must report the expected description, a positive answer, a complete round, a time
 * no later than now (plus a minute of clock skew), and an age within maxAgeSeconds. USDC must be
 * valued within MAX_USDC_DEVIATION_BPS of one dollar. A rate is never estimated or carried over.
 *
 * Inputs:
 *   config - Feed settings, or null when FX is not configured.
 *   now - Unix seconds.
 *   reader - Feed reader. Tests inject one.
 *   options.allowClosed - Return a closed-market rate, marked CLOSED, for display only.
 *
 * Returns:
 *   The reference rate. observedAt is the older of the two rounds.
 *
 * Errors:
 *   FxUnavailableError - With the reason the data cannot be used, including MARKET_CLOSED unless
 *   options.allowClosed is set for labelled display.
 */
export async function readReferenceRate(
  config: FxConfig | null,
  now: bigint,
  reader: FeedReader = readChainlinkFeed,
  options: { allowClosed?: boolean } = {},
): Promise<ReferenceRate> {
  if (config === null) throw new FxUnavailableError("NOT_CONFIGURED", "No FX reference feed is configured");
  const key = `${config.usdcUsd.address}:${config.inrUsd.address}:${config.tokenDecimals}:${config.maxAgeSeconds}`;
  if (reader === readChainlinkFeed && cached !== null && cached.key === key && now >= cached.at && now - cached.at < CACHE_SECONDS &&
      now - cached.rate.observedAt <= config.maxAgeSeconds) {
    return withMarket(cached.rate, now, options.allowClosed === true, config.marketOpen ?? forexMarketOpen);
  }
  let rounds: [FeedRound, FeedRound];
  try {
    rounds = await Promise.all([reader(config.usdcUsd), reader(config.inrUsd)]);
  } catch {
    throw new FxUnavailableError("RPC_FAILURE", "An FX feed could not be read");
  }
  const usdcUsd = checkedRound(config.usdcUsd, rounds[0], now, config.maxAgeSeconds);
  const inrUsd = checkedRound(config.inrUsd, rounds[1], now, config.maxAgeSeconds);
  const one = 10n ** BigInt(usdcUsd.decimals);
  const deviation = usdcUsd.answer > one ? usdcUsd.answer - one : one - usdcUsd.answer;
  if (deviation * 10_000n > one * MAX_USDC_DEVIATION_BPS) {
    throw new FxUnavailableError("USDC_DEPEGGED", "USDC is valued too far from one dollar to quote");
  }
  const paiseNumerator = usdcUsd.answer * 10n ** BigInt(inrUsd.decimals) * 100n;
  const usdcDenominator = inrUsd.answer * 10n ** BigInt(usdcUsd.decimals) * 10n ** BigInt(config.tokenDecimals);
  const older = usdcUsd.updatedAt < inrUsd.updatedAt ? usdcUsd.updatedAt : inrUsd.updatedAt;
  // A round inside the clock-skew allowance is treated as observed now, so pricing does not see it as future.
  const observedAt = older > now ? now : older;
  const rate: ReferenceRate = {
    source: "CHAINLINK",
    usdcUsd,
    inrUsd,
    fx: { paiseNumerator, usdcDenominator, observedAt, maxAgeSeconds: config.maxAgeSeconds },
    observedAt,
    paisePerToken: paiseNumerator * 10n ** BigInt(config.tokenDecimals) / usdcDenominator,
    tokenDecimals: config.tokenDecimals,
    market: "OPEN",
  };
  if (reader === readChainlinkFeed) cached = { key, at: now, rate };
  return withMarket(rate, now, options.allowClosed === true, config.marketOpen ?? forexMarketOpen);
}

/**
 * Reports whether the forex week is open, by New York time.
 *
 * Inputs:
 *   now - Unix seconds.
 *
 * Returns:
 *   False from Friday 17:00 to Sunday 18:00 America/New_York, true otherwise. This is the standard
 *   Chainlink Data Feeds forex window. Daylight saving comes from the runtime's time zone data.
 *   Holidays and any INR-specific session are not modelled; a stale feed still blocks.
 *
 * Errors: None.
 */
export function forexMarketOpen(now: bigint): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" })
    .formatToParts(new Date(Number(now) * 1000));
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  if (weekday === "Sat") return false;
  if (weekday === "Fri" && hour >= 17) return false;
  if (weekday === "Sun" && hour < 18) return false;
  return true;
}

/**
 * Marks a rate OPEN or CLOSED and refuses a closed-market rate unless display allows it.
 *
 * Inputs:
 *   rate - Checked rate.
 *   now - Unix seconds.
 *   allowClosed - True only for labelled, non-executable display.
 *   marketOpen - Forex session check.
 *
 * Returns:
 *   The rate with its market state.
 *
 * Errors:
 *   FxUnavailableError MARKET_CLOSED - When the forex market is closed and allowClosed is false.
 */
function withMarket(rate: ReferenceRate, now: bigint, allowClosed: boolean, marketOpen: (now: bigint) => boolean): ReferenceRate {
  const market = marketOpen(now) ? "OPEN" : "CLOSED";
  if (market === "CLOSED" && !allowClosed) {
    throw new FxUnavailableError("MARKET_CLOSED", "The forex market is closed; the last INR/USD update is not a live rate", rate.inrUsd.updatedAt);
  }
  return { ...rate, market };
}

/**
 * Validates one round against its feed settings.
 *
 * Inputs:
 *   feed - Expected description and address.
 *   round - Latest round read from the feed.
 *   now - Unix seconds.
 *   maxAgeSeconds - Oldest acceptable update.
 *
 * Returns:
 *   The checked value.
 *
 * Errors:
 *   FxUnavailableError - WRONG_FEED, INVALID_ANSWER, INCOMPLETE_ROUND, FUTURE_TIMESTAMP or STALE.
 */
function checkedRound(feed: FeedConfig, round: FeedRound, now: bigint, maxAgeSeconds: bigint): FeedValue {
  if (round.chainId !== feed.chainId) {
    throw new FxUnavailableError("WRONG_CHAIN", `${feed.description} was read from chain ${round.chainId.toString(10)}, not ${feed.chainId.toString(10)}`);
  }
  if (round.description !== feed.description || !Number.isInteger(round.decimals) || round.decimals < 0 || round.decimals > 36) {
    throw new FxUnavailableError("WRONG_FEED", `The configured feed is not ${feed.description}`);
  }
  if (round.answer <= 0n) throw new FxUnavailableError("INVALID_ANSWER", `${feed.description} reported a non-positive answer`);
  if (round.updatedAt === 0n || round.answeredInRound < round.roundId) {
    throw new FxUnavailableError("INCOMPLETE_ROUND", `${feed.description} has no complete round`);
  }
  if (round.updatedAt > now + MAX_FUTURE_SKEW_SECONDS) {
    throw new FxUnavailableError("FUTURE_TIMESTAMP", `${feed.description} is timestamped in the future`);
  }
  if (now > round.updatedAt && now - round.updatedAt > maxAgeSeconds) {
    throw new FxUnavailableError("STALE", `${feed.description} is older than ${maxAgeSeconds.toString(10)} seconds`, round.updatedAt);
  }
  return {
    chainId: round.chainId,
    feed: feed.address,
    description: round.description,
    answer: round.answer,
    decimals: round.decimals,
    updatedAt: round.updatedAt,
    roundId: round.roundId,
  };
}
