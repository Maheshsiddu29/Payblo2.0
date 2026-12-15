// JEV qualification: ten read-only decision cases on genuine market data, through Payblo's own deterministic engine
// functions and the live TypeSafe endpoint. Nothing is signed, prepared or stored; no wallet is touched.
//
// Usage: TYPESAFE_API_KEY=… [COINGECKO_API_KEY=… COINGECKO_API_PLAN=pro] [OUTCOMES_DATABASE_URL=…] \
//        node scripts/jev-qualification.ts <out.json>
//
// Genuine inputs: CoinGecko reference prices (never treated as executable), Jupiter Swap V2 /build quotes (executable
// terms for the named taker), verified route outcomes from the mainnet qualification database (read-only session).
// Fixtures are labelled `fixture` in each case: a stale flag on a real observation, a forced model answer, a
// borrow quote shape. Costs are computed by the engine before JEV is asked; JEV only advises.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import pg from "pg";
import { type FundingQuote, type ReferencePrice, WRAPPED_SOL_MINT, compareFundingCosts, computeFundingEconomics, recommendQuote, parseFundingPreferences } from "@payblo/shared/v2";
import { loadJevConfig } from "../src/intelligence/jev.ts";
import { ASSET_KEYS, createCoinGeckoSource, loadCoinGeckoConfig } from "../src/v2/market/coingecko.ts";
import { DEFAULT_CONVERSION_CONFIG, conversionAccounts, createJupiterPort, sizeConversion } from "../src/v2/conversion.ts";
import { adviseFunding, loadSmartFundingConfig, routeOutcomes } from "../src/v2/smart-funding.ts";
import { loadSettlement } from "../src/v2/settlement/config.ts";

const out = process.argv[2]!;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const TAKER = "7TG71RZ2Hq1dmCYPFP2vDdbPmKU4iKGu5LYCDXioHuxr"; // the mainnet qualification customer (build only; nothing signed)
const MEASURED_CU = 99_238n; // TX-B2's conversion compute limit, used to bound priority for the read-only figures
const RENT = 754_475n;
const env = { ...process.env, V2_SMART_FUNDING: "jev", JEV_ENABLED: "true" };
const config = loadSmartFundingConfig(env);
if (!config.enabled) throw new Error("TYPESAFE_API_KEY is required");

const pool = process.env.OUTCOMES_DATABASE_URL ? new pg.Pool({ connectionString: process.env.OUTCOMES_DATABASE_URL, options: "-c default_transaction_read_only=on", max: 2 }) : null;
const emptyPool = { query: async () => ({ rows: [] }) };
const ctx = { pool: pool ?? emptyPool, cluster: "solana-mainnet", jupiter: createJupiterPort(null) } as never;
const outcomes = pool ? Object.fromEntries(await routeOutcomes(ctx)) : {};

const prices = await createCoinGeckoSource(loadCoinGeckoConfig(process.env)).read([ASSET_KEYS.USDC, ASSET_KEYS.SOL], new Date());
const usdc = prices.get(ASSET_KEYS.USDC) ?? null, sol = prices.get(ASSET_KEYS.SOL) ?? null;
const accounts = await conversionAccounts("solana-mainnet", TAKER);
const intentId = randomUUID();

async function solQuote(paymentAtomic: bigint) {
  const build = await sizeConversion(ctx, accounts, paymentAtomic, 50);
  const providerPrice = build.computeBudgetInstructions.map((ix) => Buffer.from(ix.data, "base64")).find((d) => d[0] === 3 && d.length >= 9)?.readBigUInt64LE(1) ?? 0n;
  const price = providerPrice < DEFAULT_CONVERSION_CONFIG.maxComputeUnitPriceMicroLamports ? providerPrice : DEFAULT_CONVERSION_CONFIG.maxComputeUnitPriceMicroLamports;
  return { build, price, priority: (MEASURED_CU * price + 999_999n) / 1_000_000n };
}

function liabilities(feePayer: "PAYBLO" | "CUSTOMER", priority: bigint, recoverable: bigint) {
  const s = (v: bigint) => v.toString() as never;
  return feePayer === "PAYBLO"
    ? { networkFeePayer: "PAYBLO" as const, signatureFeeLamports: s(0n), priorityFeeLamports: s(0n), rentNonRecoverableLamports: s(0n), rentRecoverableLamports: s(0n), totalLamports: s(0n) }
    : { networkFeePayer: "CUSTOMER" as const, signatureFeeLamports: s(5_000n), priorityFeeLamports: s(priority), rentNonRecoverableLamports: s(0n), rentRecoverableLamports: s(recoverable), totalLamports: s(5_000n + priority + recoverable) };
}

function directQuote(paymentAtomic: bigint, priceOverride?: ReferencePrice | null): FundingQuote {
  const L = liabilities("PAYBLO", 0n, 0n);
  return {
    intentId, cluster: "solana-mainnet", createdAt: new Date().toISOString(), quoteId: randomUUID(), route: "DIRECT", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    customerDebit: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    fees: { feePayer: "PAYBLO", lamportLiabilities: L, fundingLamports: "0", customerLamportsRequired: "0", paybloMaxFeeLamports: "10000", serviceFeeAtomic: "0" },
    conversion: null,
    economics: computeFundingEconomics({ settlementDecimals: 6, paymentAtomic: paymentAtomic.toString() as never, funding: { decimals: 6, principalAtomic: paymentAtomic.toString() as never, price: priceOverride === undefined ? usdc : priceOverride, assetKey: ASSET_KEYS.USDC },
      settlementPrice: usdc, settlementAssetKey: ASSET_KEYS.USDC, solPrice: sol, lamportLiabilities: L, conversion: null, embeddedFees: [] }),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as never;
}

function conversionQuote(paymentAtomic: bigint, q: Awaited<ReturnType<typeof solQuote>>, solPrice: ReferencePrice | null = sol): FundingQuote {
  const L = liabilities("CUSTOMER", q.priority, RENT);
  return {
    intentId, cluster: "solana-mainnet", createdAt: new Date().toISOString(), quoteId: randomUUID(), route: "JUPITER_V2_EXACT_IN", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: q.build.inAmount },
    fees: { feePayer: "CUSTOMER", lamportLiabilities: L, fundingLamports: q.build.inAmount, customerLamportsRequired: (BigInt(q.build.inAmount) + 5_000n + q.priority + RENT).toString(), paybloMaxFeeLamports: "0", serviceFeeAtomic: "0" },
    conversion: { provider: "jupiter", api: "swap/v2/build", swapMode: "EXACT_IN", inputMint: WRAPPED_SOL_MINT, inputAtomic: q.build.inAmount, outputMint: USDC,
      expectedOutputAtomic: q.build.outAmount, minimumOutputAtomic: q.build.otherAmountThreshold, paymentAtomic: paymentAtomic.toString(), slippageBps: 50, surplusRecipient: "CUSTOMER", minimumOutputEnforcement: "VERIFIED_IN_TRANSACTION" },
    economics: computeFundingEconomics({ settlementDecimals: 6, paymentAtomic: paymentAtomic.toString() as never, funding: { decimals: 9, principalAtomic: q.build.inAmount as never, price: solPrice, assetKey: ASSET_KEYS.SOL },
      settlementPrice: usdc, settlementAssetKey: ASSET_KEYS.USDC, solPrice, lamportLiabilities: L,
      conversion: { expectedOutputAtomic: q.build.outAmount as never, minimumOutputAtomic: q.build.otherAmountThreshold as never }, embeddedFees: [] }),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  } as never;
}

const prefs = (preferred: string | null = null) => ({ eligibleFundingMints: [USDC, WRAPPED_SOL_MINT], preferredFundingMint: preferred, allowConversion: true, maxSlippageBps: 50 }) as never;

async function decide(name: string, quotes: FundingQuote[], preferences: never, labels: string[], options: { jev?: typeof config; transport?: never } = {}) {
  const comparison = compareFundingCosts(quotes.filter((q) => q.availability === "AVAILABLE").map((q) => ({ quoteId: q.quoteId, economics: q.economics! })));
  const deterministic = recommendQuote(quotes, comparison, preferences);
  const market = [usdc, sol].filter((p): p is ReferencePrice => p !== null);
  const t0 = performance.now();
  const advised = await adviseFunding(ctx, { quotes, comparison, deterministic, preferences, market, now: new Date() }, options.jev ?? config, options.transport);
  const routeOf = (id: string | null) => quotes.find((q) => q.quoteId === id)?.route ?? null;
  return {
    name, labels,
    options: quotes.map((q) => ({ route: q.route, availability: q.availability, debit: `${q.customerDebit.amountAtomic} ${q.customerDebit.symbol}`,
      conservativeCostUsdMicros: q.economics?.status === "AVAILABLE" ? q.economics.conservativeCostUsdMicros : null, economics: q.economics?.status ?? null })),
    comparison: comparison.status,
    deterministic: { route: routeOf(deterministic.quoteId), mode: deterministic.mode, reasons: deterministic.reasons },
    jev: { status: advised.advisory.status, reason: advised.advisory.reason, model: advised.advisory.model, latencyMs: advised.advisory.latencyMs, choseRoute: routeOf(advised.advisory.chosenQuoteId) },
    final: { route: routeOf(advised.recommendation.quoteId), mode: advised.recommendation.mode, explanation: advised.recommendation.explanation },
    differsFromDeterministic: advised.recommendation.quoteId !== deterministic.quoteId,
    wallMs: Math.round(performance.now() - t0),
  };
}

const cases: unknown[] = [];
const q1 = await solQuote(1_000_000n);
const q45 = await solQuote(4_500_000n);
// 1. Direct USDC preferred when adequately funded (both options genuinely available).
cases.push(await decide("1 direct-usdc-adequately-funded", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1)], prefs(), ["genuine"]));
// 2. SOL conversion when USDC is insufficient: the direct option is unavailable, one option remains.
const shortDirect = { ...directQuote(1_000_000n), availability: "UNAVAILABLE", unavailableReason: "INSUFFICIENT_BALANCE", economics: null } as never as FundingQuote;
cases.push(await decide("2 sol-when-usdc-insufficient", [shortDirect, conversionQuote(1_000_000n, q1)], prefs(), ["genuine quote", "balance shortfall as observed for the mainnet customer (0.115595 USDC)"]));
// 3. Multiple eligible options with different costs (larger payment, live quote).
cases.push(await decide("3 multiple-options-different-costs-4.50", [directQuote(4_500_000n), conversionQuote(4_500_000n, q45)], prefs(), ["genuine"]));
// 4. A user preference changes the route.
cases.push(await decide("4 preference-sol", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1)], prefs(WRAPPED_SOL_MINT), ["genuine"]));
// 5. Stale market observation (fixture: the real SOL observation marked stale).
const staleSol = sol === null ? null : { ...sol, stale: true };
cases.push(await decide("5 stale-sol-observation", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1, staleSol)], prefs(), ["fixture: stale flag on a real observation"]));
// 6. Unsupported asset: preferences may name any mint, but the quote engine builds options only for USDC (direct) and
//    wSOL (Jupiter conversion) (quotes.ts), so an unqualified asset never reaches the candidate set JEV sees.
let parsed: unknown;
try { parsed = parseFundingPreferences({ eligibleFundingMints: [BONK], preferredFundingMint: BONK, allowConversion: true, maxSlippageBps: 50 }, "fundingPreferences"); }
catch (error) { parsed = { refused: (error as Error).message }; }
const onlyBonk = recommendQuote([], compareFundingCosts([]), parsed as never);
cases.push({ name: "6 unsupported-asset-bonk", labels: ["genuine code path"], preferencesParsed: parsed, quotableFundingMints: [USDC, WRAPPED_SOL_MINT],
  candidatesForBonk: 0, deterministic: { route: null, mode: onlyBonk.mode, explanation: onlyBonk.explanation }, jev: { status: "NOT_CONSULTED (no qualified option)" } });
// 7. Borrowing: never advised or recommended, even when it is the only available option.
const borrowOnly = { ...conversionQuote(1_000_000n, q1), route: "JUPITER_LEND_BORROW" } as never as FundingQuote;
cases.push(await decide("7 borrow-only-never-recommended", [shortDirect, borrowOnly], prefs(), ["fixture: borrow quote shape with live conversion figures"]));
// 8. Fiat route unavailable: settlement refuses to load on mainnet (sandbox/devnet only), so no live fiat route exists.
let fiat: unknown;
try { await loadSettlement({ V2_USD_SETTLEMENT: "sandbox", V2_RAPYD_ENVIRONMENT: "sandbox" }, "solana-mainnet"); fiat = { loaded: true }; }
catch (error) { fiat = { refused: true, message: (error as Error).message }; }
cases.push({ name: "8 fiat-route-unavailable-on-mainnet", labels: ["genuine code path"], result: fiat, jev: { status: "NOT_CONSULTED" } });
// 9. JEV authentication failure and timeout: the deterministic choice stands.
const badKey = { ...config, jev: { ...config.jev, apiKey: "invalid-key-for-qualification" } };
cases.push(await decide("9a jev-unauthorized", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1)], prefs(), ["genuine endpoint, invalid key"], { jev: badKey }));
const tiny = { ...config, jev: { ...config.jev, timeoutMs: 1 } };
cases.push(await decide("9b jev-timeout", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1)], prefs(), ["genuine endpoint, 1 ms deadline"], { jev: tiny }));
// 10. An invalid model recommendation (fixture: forced answer for the costlier option) is overruled.
const forced = (async (req: { body: string }) => {
  const body = JSON.parse(req.body); const qid = Object.keys(body.questions)[0]!;
  return { status: 200, body: JSON.stringify({ model: "fixture-forced", answers: { [qid]: { type: "choice", choice: "option2", confidence: 0.99, probabilities: { option1: 0.01, option2: 0.99, ABSTAIN: 0 } } }, usage: { input_tokens: 0, output_tokens: 0 } }) };
}) as never;
cases.push(await decide("10 invalid-model-choice-overruled", [directQuote(1_000_000n), conversionQuote(1_000_000n, q1)], prefs(), ["fixture: forced model answer"], { transport: forced }));

writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), model: config.jev.model, maxCostPremiumBps: config.maxCostPremiumBps.toString(),
  market: [usdc, sol], jupiter: { "1.00": { inLamports: q1.build.inAmount, expectedOut: q1.build.outAmount, minimumOut: q1.build.otherAmountThreshold, providerPriceMicroLamports: q1.price.toString() },
    "4.50": { inLamports: q45.build.inAmount, expectedOut: q45.build.outAmount, minimumOut: q45.build.otherAmountThreshold, providerPriceMicroLamports: q45.price.toString() } },
  routeOutcomesMainnet: outcomes, cases }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(JSON.stringify(cases.map((c) => { const x = c as Record<string, any>; return [x.name, x.deterministic?.route, x.jev?.status, x.jev?.latencyMs, x.final?.route]; })));
await pool?.end();
