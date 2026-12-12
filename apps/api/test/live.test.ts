import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Address } from "@payblo/shared";
import { FxUnavailableError, INR_USD, USDC_USD, forexMarketOpen, loadFxConfig, readReferenceRate, type FeedRound, type FxConfig } from "../src/market/fx.ts";
import { compareIndicativeQuotes, describeComparison, discoverAgents, loadSettlerKeys, type VerifiedAgent } from "../src/market/live.ts";
import { ALPHA, BETA, GAMMA } from "../src/agents/settler.ts";
import { runPreflight } from "../src/preflight.ts";
import type { ResolvedIdentity } from "../src/agents/identity.ts";
import type { SettlerEvidence } from "../src/memory.ts";

const NOW = 1_765_000_000n;
const REGISTRY = "0x7777777777777777777777777777777777777777" as Address;
const ASSET = "0x2222222222222222222222222222222222222222" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const KEYS = {
  ALPHA: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  BETA: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  GAMMA: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
} as const;
const ACCOUNTS = {
  ALPHA: privateKeyToAccount(KEYS.ALPHA).address.toLowerCase() as Address,
  BETA: privateKeyToAccount(KEYS.BETA).address.toLowerCase() as Address,
  GAMMA: privateKeyToAccount(KEYS.GAMMA).address.toLowerCase() as Address,
};
const CONFIG: FxConfig = {
  usdcUsd: { rpcUrl: "https://usdc.invalid", chainId: 1n, address: "0x8fffffd4afb6115b954bd326cbe7b4ba576818f6", description: USDC_USD },
  inrUsd: { rpcUrl: "https://inr.invalid", chainId: 56n, address: "0xef0a3109ce97e0b58557f0e3ba95ea16bfa4a89d", description: INR_USD },
  maxAgeSeconds: 90_000n,
  tokenDecimals: 6,
  marketOpen: () => true,
};

/**
 * Builds a feed reader that answers with fixed synthetic rounds. Test data only.
 *
 * Inputs:
 *   usdc, inr - Overrides for the USDC/USD and INR/USD rounds.
 *
 * Returns:
 *   A FeedReader.
 *
 * Errors: None.
 */
function feeds(usdc: Partial<FeedRound> = {}, inr: Partial<FeedRound> = {}) {
  const base = { decimals: 8, roundId: 10n, answeredInRound: 10n, updatedAt: NOW - 600n };
  return async (feed: { description: string }): Promise<FeedRound> => feed.description === USDC_USD
    ? { ...base, chainId: 1n, description: USDC_USD, answer: 99_976_659n, ...usdc }
    : { ...base, chainId: 56n, description: INR_USD, answer: 1_200_000n, ...inr };
}

/**
 * Builds a verified agent with a large registry bond. Synthetic test data only.
 *
 * Inputs:
 *   id - Strategy.
 *   reasons - Identity problems; empty for a verified agent.
 *
 * Returns:
 *   A VerifiedAgent.
 *
 * Errors: None.
 */
function agent(id: "ALPHA" | "BETA" | "GAMMA", reasons: string[] = []): VerifiedAgent {
  const strategy = id === "ALPHA" ? ALPHA : id === "BETA" ? BETA : GAMMA;
  return {
    strategy,
    ensName: reasons.length === 0 ? strategy.ensName : null,
    account: ACCOUNTS[id],
    ensNamehash: `0x${"ab".repeat(32)}`,
    bond: { totalBondUsdc: 10_000_000_000n, reservedBondUsdc: 0n, availableBondUsdc: 10_000_000_000n, active: true, registered: true },
    reasons,
  };
}

/**
 * Wraps synthetic terminal outcomes as evidence. Test data only.
 *
 * Inputs:
 *   failures, successes - Counts of FINAL_FAILURE and SUCCESS rows.
 *
 * Returns:
 *   SettlerEvidence observed an hour ago.
 *
 * Errors: None.
 */
function evidence(failures: number, successes: number): SettlerEvidence {
  const rows = [
    ...Array.from({ length: failures }, () => ({ status: "FINAL_FAILURE" as const, origin: "OBSERVED" as const, observedAt: NOW - 3_600n })),
    ...Array.from({ length: successes }, () => ({ status: "SUCCESS" as const, origin: "OBSERVED" as const, observedAt: NOW - 3_600n })),
  ];
  return { observations: rows, terminalSamples: rows.length, pending: 0, unknown: 0 };
}

test("the reference rate keeps USDC valuation and USD/INR separate and combines them exactly", async () => {
  const rate = await readReferenceRate(CONFIG, NOW, feeds());
  assert.equal(rate.usdcUsd.answer, 99_976_659n);
  assert.equal(rate.inrUsd.answer, 1_200_000n);
  assert.equal(rate.paisePerToken, 8_331n);
  assert.equal(rate.fx.paiseNumerator, 99_976_659n * 10n ** 8n * 100n);
  assert.equal(rate.fx.usdcDenominator, 1_200_000n * 10n ** 8n * 10n ** 6n);
  assert.equal(rate.observedAt, NOW - 600n);
  assert.equal(rate.fx.maxAgeSeconds, 90_000n);
  const older = await readReferenceRate(CONFIG, NOW, feeds({}, { updatedAt: NOW - 5_000n }));
  assert.equal(older.observedAt, NOW - 5_000n);
});

test("stale, wrong, incomplete, future, depegged and missing market data is rejected", async () => {
  const cases: [Parameters<typeof feeds>, string][] = [
    [[{}, { updatedAt: NOW - 90_001n }], "STALE"],
    [[{ description: "ETH / USD" }], "WRONG_FEED"],
    [[{}, { answer: 0n }], "INVALID_ANSWER"],
    [[{ answeredInRound: 9n }], "INCOMPLETE_ROUND"],
    [[{}, { updatedAt: NOW + 3_600n }], "FUTURE_TIMESTAMP"],
    [[{ answer: 95_000_000n }], "USDC_DEPEGGED"],
    [[{}, { chainId: 1n }], "WRONG_CHAIN"],
  ];
  for (const [args, reason] of cases) {
    await assert.rejects(() => readReferenceRate(CONFIG, NOW, feeds(...args)), (error: unknown) => error instanceof FxUnavailableError && error.reason === reason, reason);
  }
  await assert.rejects(() => readReferenceRate(null, NOW, feeds()), (error: unknown) => error instanceof FxUnavailableError && error.reason === "NOT_CONFIGURED");
  await assert.rejects(() => readReferenceRate(CONFIG, NOW, async () => { throw new Error("offline"); }), (error: unknown) => error instanceof FxUnavailableError && error.reason === "RPC_FAILURE");
  const closed = { ...CONFIG, marketOpen: () => false };
  await assert.rejects(() => readReferenceRate(closed, NOW, feeds()), (error: unknown) =>
    error instanceof FxUnavailableError && error.reason === "MARKET_CLOSED" && error.lastUpdatedAt === NOW - 600n);
  const shown = await readReferenceRate(closed, NOW, feeds(), { allowClosed: true });
  assert.equal(shown.market, "CLOSED");
  assert.equal(shown.inrUsd.updatedAt, NOW - 600n);
  await assert.rejects(() => readReferenceRate(closed, NOW, feeds({}, { updatedAt: NOW - 90_001n }), { allowClosed: true }), (error: unknown) =>
    error instanceof FxUnavailableError && error.reason === "STALE" && error.lastUpdatedAt === NOW - 90_001n);
  assert.equal(loadFxConfig({}), null);
  assert.throws(() => loadFxConfig({ FX_USDC_USD_RPC_URL: "https://x" }), /Set all FX feed settings/);
  assert.throws(() => loadSettlerKeys({ SETTLER_ALPHA_PRIVATE_KEY: "0x1234" }), /32 bytes/);
  assert.equal(loadSettlerKeys({ SETTLER_BETA_PRIVATE_KEY: KEYS.BETA }).size, 1);
});

test("an ENS name is shown only when the identity gate and the registry both verify the agent", async () => {
  const resolve = async (name: string): Promise<ResolvedIdentity> => {
    const id = name.split(".")[0]?.toUpperCase() as "ALPHA" | "BETA" | "GAMMA";
    const records = Object.fromEntries(["description", "url", "payblo.strategy", "payblo.capabilities", "payblo.status", "payblo.assets", "payblo.account", "payblo.registry", "payblo.binding"].map((key) => [key, ""]));
    records["payblo.account"] = ACCOUNTS[id];
    records["payblo.registry"] = id === "GAMMA" ? "0x9999999999999999999999999999999999999999" : REGISTRY;
    return {
      ensName: name, ensNamehash: `0x${"cd".repeat(32)}`, records: records as ResolvedIdentity["records"],
      parentExpiry: null, nameExpiry: null, effectiveExpiry: null, owner: null, resolver: null,
      reasons: id === "BETA" ? ["EXPIRED"] : [],
    };
  };
  const readBond = async (_client: PublicClient, _registry: Address, account: Address) => ({
    totalBondUsdc: 5n, reservedBondUsdc: 0n, availableBondUsdc: 5n, active: true, registered: account === ACCOUNTS.ALPHA,
  });
  const agents = await discoverAgents({ call: async () => "0x", client: {} as PublicClient, registry: REGISTRY, now: NOW, resolve, readBond });
  const byId = new Map(agents.map((item) => [item.strategy.id, item]));
  assert.equal(byId.get("ALPHA")?.ensName, "alpha.payblo.eth");
  assert.deepEqual(byId.get("ALPHA")?.reasons, []);
  assert.equal(byId.get("BETA")?.ensName, null);
  assert.ok(byId.get("BETA")?.reasons.includes("EXPIRED"));
  assert.equal(byId.get("GAMMA")?.ensName, null);
  assert.ok(byId.get("GAMMA")?.reasons.includes("REGISTRY_MISMATCH"));
  const failing = await discoverAgents({ call: async () => "0x", client: {} as PublicClient, registry: REGISTRY, now: NOW, resolve, readBond: async () => { throw new Error("rpc"); } });
  assert.ok(failing.every((item) => item.ensName === null && item.reasons.includes("REGISTRY_UNAVAILABLE")));
});

test("indicative quotes use each agent's pricing at one debit and never name an unverified agent", async () => {
  const rate = await readReferenceRate(CONFIG, NOW, feeds());
  const comparison = compareIndicativeQuotes({
    agents: [agent("ALPHA"), agent("BETA"), agent("GAMMA", ["NOT_REGISTERED"])],
    rate, now: NOW, owner: OWNER, settlementAsset: ASSET,
    principalUsdc: 100_000_000n, targetInrPaise: null, maxFeeUsdc: null, maxDebitUsdc: null, expirySeconds: 3_600n,
    preference: "BALANCED", savedPreference: null, evidence: new Map(), history: [],
  });
  const alpha = comparison.quotes.find((quote) => quote.strategy === "ALPHA");
  const beta = comparison.quotes.find((quote) => quote.strategy === "BETA");
  const gamma = comparison.quotes.find((quote) => quote.strategy === "GAMMA");
  assert.equal(comparison.binding, false);
  assert.equal(comparison.liquidity, "NOT_VERIFIED");
  assert.equal(comparison.riskBps, 500n);
  assert.equal(alpha?.eligible, true);
  assert.equal(alpha?.sendUsdc, comparison.debitUsdc);
  assert.ok((alpha?.principalUsdc ?? 0n) >= 100_000_000n);
  assert.ok((alpha?.recipientPaise ?? 0n) >= 100_000_000n * rate.fx.paiseNumerator / rate.fx.usdcDenominator);
  assert.ok((alpha?.feeUsdc ?? 0n) <= comparison.feeCeilingUsdc);
  assert.equal(comparison.debitUsdc, 100_000_000n + comparison.feeCeilingUsdc);
  // Beta's limit equals the shared 500 bps cold-start prior, so it quotes without any history.
  assert.equal(beta?.eligible, true);
  assert.equal(beta?.terminalSamples, 0);
  assert.equal(gamma?.eligible, false);
  assert.equal(gamma?.ensName, null);
  assert.equal(comparison.recommended?.strategy, "ALPHA");

  const text = describeComparison(comparison, NOW, "education");
  assert.equal(text.lines[0], "Reference rate ₹83.31 per USDC from Chainlink USDC/USD (chain 1) and INR/USD (chain 56), INR/USD updated 2025-12-06T05:36:40.000Z (10 minutes ago).");
  assert.match(text.spoken, /Estimate: alpha\.payblo\.eth would deliver about ₹/);
  assert.match(text.spoken, /signed quote comes after you authorize/);
  assert.doesNotMatch(text.lines.join(" "), /gamma\.payblo\.eth/);
  assert.match(text.lines[0] ?? "", /chain 1\) and INR\/USD \(chain 56\), INR\/USD updated \d{4}-\d{2}-\d{2}T/);
  assert.equal(comparison.providerCost, "UNVERIFIED");
  assert.ok(text.lines.some((line) => /Cashfree funding and transfer charges are unverified/.test(line)));
  const closedRate = await readReferenceRate({ ...CONFIG, marketOpen: () => false }, NOW, feeds(), { allowClosed: true });
  const closedText = describeComparison({ ...comparison, rate: closedRate }, NOW, null);
  assert.match(closedText.spoken, /Forex markets are closed until Sunday 18:00 New York time\. This is the last published level, not a live rate/);
  assert.ok(text.lines.some((line) => /1 agent could not be verified or could not price/.test(line)));

  const capped = compareIndicativeQuotes({
    agents: [agent("ALPHA")], rate, now: NOW, owner: OWNER, settlementAsset: ASSET,
    principalUsdc: 100_000_000n, targetInrPaise: null, maxFeeUsdc: 10_000n, maxDebitUsdc: null, expirySeconds: 3_600n,
    preference: "BALANCED", savedPreference: null, evidence: new Map(), history: [],
  });
  assert.deepEqual(capped.quotes[0]?.reasons, ["FEE_EXCEEDED"]);
  assert.equal(capped.recommended, null);
  assert.match(describeComparison(capped, NOW, null).spoken, /No verified agent can price this payment/);

  const rupees = compareIndicativeQuotes({
    agents: [agent("ALPHA")], rate, now: NOW, owner: OWNER, settlementAsset: ASSET,
    principalUsdc: null, targetInrPaise: 500_000n, maxFeeUsdc: null, maxDebitUsdc: null, expirySeconds: 3_600n,
    preference: "BALANCED", savedPreference: null, evidence: new Map(), history: [],
  });
  assert.ok((rupees.quotes[0]?.recipientPaise ?? 0n) >= 500_000n);
});

test("verified history and purpose preferences change the indicative recommendation, never the profile", async () => {
  const rate = await readReferenceRate(CONFIG, NOW, feeds());
  const alphaHistory = { settlerAddress: ACCOUNTS.ALPHA, recent: { samples: 5, failures: 3, failureBps: 1600 }, earlier: { samples: 5, failures: 0, failureBps: 400 }, recentFresh: true, trend: "WORSENING" as const };
  const history = new Map([[ACCOUNTS.ALPHA, evidence(2, 8)], [ACCOUNTS.GAMMA, evidence(0, 110)]]);
  const input = {
    agents: [agent("ALPHA"), agent("GAMMA")], rate, now: NOW, owner: OWNER, settlementAsset: ASSET,
    principalUsdc: 100_000_000n, targetInrPaise: null, maxFeeUsdc: null, maxDebitUsdc: null, expirySeconds: 3_600n,
    evidence: history, history: [alphaHistory],
  };

  const cheapest = compareIndicativeQuotes({ ...input, preference: "AGGRESSIVE", savedPreference: "CONSERVATIVE" });
  assert.equal(cheapest.profile, "BEST_PRICE");
  assert.equal(cheapest.recommended?.strategy, "ALPHA");
  assert.equal(cheapest.purposeChoice?.preference, "CONSERVATIVE");
  assert.equal(cheapest.purposeChoice?.quote.strategy, "GAMMA");
  const alpha = cheapest.quotes.find((quote) => quote.strategy === "ALPHA");
  const gamma = cheapest.quotes.find((quote) => quote.strategy === "GAMMA");
  assert.ok((alpha?.recipientPaise ?? 0n) > (gamma?.recipientPaise ?? 0n));
  assert.ok((alpha?.failureBps ?? 0n) > (gamma?.failureBps ?? 0n));
  assert.equal(alpha?.terminalSamples, 10);
  const cheapestText = describeComparison(cheapest, NOW, "education");
  assert.match(cheapestText.spoken, /Your saved preference for education payments \(CONSERVATIVE\) would favor gamma\.payblo\.eth\./);

  const careful = compareIndicativeQuotes({ ...input, preference: "CONSERVATIVE", savedPreference: null });
  assert.equal(careful.recommended?.strategy, "GAMMA");
  assert.equal(careful.purposeChoice, null);
  const carefulText = describeComparison(careful, NOW, "education");
  assert.match(carefulText.spoken, /Estimate: gamma\.payblo\.eth would deliver about ₹/);
  assert.match(carefulText.spoken, /alpha\.payblo\.eth offers ₹[\d,.]+ more, but its recent reliability has declined: 3 of its latest 5 settlements failed, against 0 of 5 before\./);
  assert.ok(carefulText.lines.some((line) => /gamma\.payblo\.eth: estimated failure \d+ bps from 110 verified settlements\./.test(line)));
});

test("the forex window is Sunday 18:00 to Friday 17:00 New York time, including daylight saving", () => {
  const at = (iso: string) => BigInt(Date.parse(iso) / 1000);
  assert.equal(forexMarketOpen(at("2025-12-05T21:59:00Z")), true);
  assert.equal(forexMarketOpen(at("2025-12-05T22:00:00Z")), false);
  assert.equal(forexMarketOpen(at("2025-12-06T12:00:00Z")), false);
  assert.equal(forexMarketOpen(at("2025-12-07T22:59:00Z")), false);
  assert.equal(forexMarketOpen(at("2025-12-07T23:00:00Z")), true);
  assert.equal(forexMarketOpen(at("2026-06-12T20:59:00Z")), true);
  assert.equal(forexMarketOpen(at("2026-06-12T21:00:00Z")), false);
  assert.equal(forexMarketOpen(at("2026-06-14T21:59:00Z")), false);
  assert.equal(forexMarketOpen(at("2026-06-14T22:00:00Z")), true);
});

test("verified provider funding limits indicative quotes; unverified funding is never zero", async () => {
  const rate = await readReferenceRate(CONFIG, NOW, feeds());
  const input = {
    agents: [agent("ALPHA")], rate, now: NOW, owner: OWNER, settlementAsset: ASSET,
    principalUsdc: 100_000_000n, targetInrPaise: null, maxFeeUsdc: null, maxDebitUsdc: null, expirySeconds: 3_600n,
    preference: "BALANCED" as const, savedPreference: null, evidence: new Map(), history: [],
  };
  const funded = compareIndicativeQuotes({ ...input, fiatLiquidityPaise: 100_000_000n });
  assert.equal(funded.liquidity, "PROVIDER_BALANCE");
  assert.equal(funded.quotes[0]?.eligible, true);
  const short = compareIndicativeQuotes({ ...input, fiatLiquidityPaise: 1_000n });
  assert.deepEqual(short.quotes[0]?.reasons, ["INSUFFICIENT_LIQUIDITY"]);
  const unknown = compareIndicativeQuotes({ ...input, fiatLiquidityPaise: null });
  assert.equal(unknown.liquidity, "NOT_VERIFIED");
  assert.equal(unknown.quotes[0]?.eligible, true);
});

test("the preflight reports missing and invalid configuration without network calls or secrets", async () => {
  const empty = await runPreflight({});
  assert.ok(empty.length > 10);
  assert.ok(empty.every((check) => check.status !== "VERIFIED"));
  for (const item of ["DATABASE_URL", "vault settings", "SETTLER_ALPHA_PRIVATE_KEY", "FX feeds", "credentials", "TYPESAFE_API_KEY", "topic"]) {
    assert.equal(empty.find((check) => check.item === item)?.status, "MISSING", item);
  }
  assert.equal(empty.find((check) => check.item === "execution switch")?.status, "BLOCKED");
  const secret = "cf-secret-value-should-never-print";
  const bad = await runPreflight({
    CASHFREE_BASE_URL: "https://api.cashfree.com", CASHFREE_CLIENT_ID: "id", CASHFREE_CLIENT_SECRET: secret,
    SETTLER_ALPHA_PRIVATE_KEY: "0x1234", PAYOUT_EXECUTION_ENABLED: "true",
  });
  assert.equal(bad.find((check) => check.item === "CASHFREE_BASE_URL")?.status, "INVALID");
  assert.equal(bad.find((check) => check.item === "SETTLER_*_PRIVATE_KEY")?.status, "INVALID");
  assert.equal(bad.find((check) => check.item === "PAYOUT_EXECUTION_ENABLED")?.status, "VERIFIED");
  assert.ok(!JSON.stringify(bad).includes(secret));
  assert.ok(!JSON.stringify(bad).includes("0x1234"));
});
