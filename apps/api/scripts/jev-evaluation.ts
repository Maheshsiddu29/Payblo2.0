// M6.6 Smart Funding decision evaluation: a reproducible dataset over the funding situations Payblo meets, run through
// Payblo's own deterministic engine and, separately, the live JEV advisor (repeated for stability). Nothing is signed,
// prepared, stored or sent anywhere but TypeSafe; no wallet, quote engine or chain is touched.
//
// Usage: TYPESAFE_API_KEY=… [REPEATS=3] node scripts/jev-evaluation.ts <snapshot.json> <out.json>
//
// <snapshot.json> is a recorded P0 qualification run (evidence/hackathon/jev/jev-qualification-2.json): genuine
// CoinGecko observations, genuine Jupiter Swap V2 /build figures and the verified mainnet route outcomes at that time.
// Cases built from it are labelled `genuine-snapshot`; cases that change an input to create a situation are labelled
// `fixture` with what was changed. The rules decide first; JEV only advises within them. Disagreement is never
// manufactured: no case tells JEV which answer is wanted, and every forced model answer is labelled as a fixture.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  type FundingQuote, type ReferencePrice, WRAPPED_SOL_MINT, compareFundingCosts, computeFundingEconomics, parseFundingPreferences, recommendQuote,
} from "@payblo/shared/v2";
import type { JevTransport } from "../src/intelligence/jev.ts";
import { ASSET_KEYS } from "../src/v2/market/coingecko.ts";
import { adviseFunding, fundingDecision, loadSmartFundingConfig } from "../src/v2/smart-funding.ts";

const [snapshotPath, out] = [process.argv[2]!, process.argv[3]!];
const REPEATS = Number(process.env.REPEATS ?? "3");
const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const RENT = 754_475n;
const MEASURED_CU = 99_238n;
const config = loadSmartFundingConfig({ ...process.env, V2_SMART_FUNDING: "jev", JEV_ENABLED: "true" });
if (!config.enabled) throw new Error("TYPESAFE_API_KEY is required");

const usdc: ReferencePrice = snapshot.market.find((p: ReferencePrice) => p.assetKey === ASSET_KEYS.USDC);
const sol: ReferencePrice = snapshot.market.find((p: ReferencePrice) => p.assetKey === ASSET_KEYS.SOL);
// The quote time is the snapshot's, so observation ages are what they were (never re-dated to "now").
const NOW = new Date(snapshot.at);
// Verified mainnet outcomes recorded in the snapshot, served as routeOutcomes would read them (read-only, no database).
const outcomesPool = { query: async () => ({ rows: Object.entries(snapshot.routeOutcomesMainnet as Record<string, Record<string, unknown>>).map(([route, o]) => ({
  route, finalized: String(o.finalized), failed: String(o.failed), not_landed: String(o.notLanded),
  realized_bps: o.realizedVsQuotedBps === null ? null : String(o.realizedVsQuotedBps), median_ms: o.medianSubmitToFinalizedMs === null ? null : String(o.medianSubmitToFinalizedMs),
  failures: o.failureCategories })) }) };
const ctx = { pool: outcomesPool, cluster: "solana-mainnet" } as never;
const intentId = randomUUID();

type Jup = { inLamports: string; expectedOut: string; minimumOut: string; providerPriceMicroLamports: string };
const jup = (key: "1.00" | "4.50"): Jup => snapshot.jupiter[key];
const scaleJup = (j: Jup, num: bigint, den: bigint): Jup => ({ ...j, inLamports: ((BigInt(j.inLamports) * num) / den).toString() });

function liabilities(feePayer: "PAYBLO" | "CUSTOMER", priority: bigint, recoverable: bigint) {
  const s = (v: bigint) => v.toString() as never;
  return feePayer === "PAYBLO"
    ? { networkFeePayer: "PAYBLO" as const, signatureFeeLamports: s(0n), priorityFeeLamports: s(0n), rentNonRecoverableLamports: s(0n), rentRecoverableLamports: s(0n), totalLamports: s(0n) }
    : { networkFeePayer: "CUSTOMER" as const, signatureFeeLamports: s(5_000n), priorityFeeLamports: s(priority), rentNonRecoverableLamports: s(0n), rentRecoverableLamports: s(recoverable), totalLamports: s(5_000n + priority + recoverable) };
}

function directQuote(paymentAtomic: bigint, o: { feePayer?: "PAYBLO" | "CUSTOMER"; usdcPrice?: ReferencePrice; solPrice?: ReferencePrice; expiresInMs?: number } = {}): FundingQuote {
  const feePayer = o.feePayer ?? "PAYBLO";
  const L = liabilities(feePayer, feePayer === "CUSTOMER" ? 50_000n : 0n, 0n);
  return {
    intentId, cluster: "solana-mainnet", createdAt: NOW.toISOString(), quoteId: randomUUID(), route: "DIRECT", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    customerDebit: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    fees: { feePayer, lamportLiabilities: L, fundingLamports: "0", customerLamportsRequired: feePayer === "CUSTOMER" ? L.totalLamports : "0", paybloMaxFeeLamports: feePayer === "PAYBLO" ? "10000" : "0", serviceFeeAtomic: "0" },
    conversion: null,
    economics: computeFundingEconomics({ settlementDecimals: 6, paymentAtomic: paymentAtomic.toString() as never,
      funding: { decimals: 6, principalAtomic: paymentAtomic.toString() as never, price: o.usdcPrice ?? usdc, assetKey: ASSET_KEYS.USDC },
      settlementPrice: o.usdcPrice ?? usdc, settlementAssetKey: ASSET_KEYS.USDC, solPrice: o.solPrice ?? sol, lamportLiabilities: L, conversion: null, embeddedFees: [] }),
    expiresAt: new Date(NOW.getTime() + (o.expiresInMs ?? 60_000)).toISOString(),
  } as never;
}

function conversionQuote(paymentAtomic: bigint, j: Jup, o: { solPrice?: ReferencePrice; route?: string; expiresInMs?: number; borrowPositionId?: number | null } = {}): FundingQuote {
  const priority = (MEASURED_CU * BigInt(j.providerPriceMicroLamports) + 999_999n) / 1_000_000n;
  const L = liabilities("CUSTOMER", priority, RENT);
  const solPrice = o.solPrice ?? sol;
  return {
    intentId, cluster: "solana-mainnet", createdAt: NOW.toISOString(), quoteId: randomUUID(), route: o.route ?? "JUPITER_V2_EXACT_IN", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    settlement: { mint: USDC, symbol: "USDC", decimals: 6, amountAtomic: paymentAtomic.toString() },
    customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: j.inLamports },
    fees: { feePayer: "CUSTOMER", lamportLiabilities: L, fundingLamports: j.inLamports, customerLamportsRequired: (BigInt(j.inLamports) + 5_000n + priority + RENT).toString(), paybloMaxFeeLamports: "0", serviceFeeAtomic: "0" },
    conversion: { provider: "jupiter", api: "swap/v2/build", swapMode: "EXACT_IN", inputMint: WRAPPED_SOL_MINT, inputAtomic: j.inLamports, outputMint: USDC,
      expectedOutputAtomic: j.expectedOut, minimumOutputAtomic: j.minimumOut, paymentAtomic: paymentAtomic.toString(), slippageBps: 50, surplusRecipient: "CUSTOMER", minimumOutputEnforcement: "VERIFIED_IN_TRANSACTION" },
    ...(o.route === "JUPITER_LEND_BORROW" ? { borrow: { positionId: o.borrowPositionId ?? null } } : {}),
    economics: computeFundingEconomics({ settlementDecimals: 6, paymentAtomic: paymentAtomic.toString() as never, funding: { decimals: 9, principalAtomic: j.inLamports as never, price: solPrice, assetKey: ASSET_KEYS.SOL },
      settlementPrice: usdc, settlementAssetKey: ASSET_KEYS.USDC, solPrice, lamportLiabilities: L,
      conversion: { expectedOutputAtomic: j.expectedOut as never, minimumOutputAtomic: j.minimumOut as never }, embeddedFees: [] }),
    expiresAt: new Date(NOW.getTime() + (o.expiresInMs ?? 30_000)).toISOString(),
  } as never;
}

const unavailable = (q: FundingQuote, reason: string): FundingQuote => ({ ...q, availability: "UNAVAILABLE", unavailableReason: reason, economics: null } as never);
const priced = (p: ReferencePrice, factor: number, extra: Partial<ReferencePrice> = {}): ReferencePrice => ({ ...p, usdPrice: String(Number(p.usdPrice) * factor) as never, ...extra });
const prefs = (preferred: string | null = null) => ({ eligibleFundingMints: [USDC, WRAPPED_SOL_MINT], preferredFundingMint: preferred, allowConversion: true, maxSlippageBps: 50 }) as never;

type Case = { name: string; category: string; labels: string[]; quotes: FundingQuote[]; preferences: never; market?: ReferencePrice[];
  jev?: typeof config; transport?: JevTransport; repeats?: number };

function fixedAnswer(choice: string | null, raw?: { status: number; body: string }): JevTransport {
  return (async (req: { body: string }) => {
    if (raw !== undefined) return raw;
    const body = JSON.parse(req.body); const qid = Object.keys(body.questions)[0]!;
    // A well-formed answer: probabilities over the question's own options, so only the choice itself is under test.
    const ids = Object.keys(body.questions[qid].criteria);
    const probabilities = Object.fromEntries(ids.map((id) => [id, id === choice ? 0.97 : 0.03 / Math.max(1, ids.length - 1)]));
    return { status: 200, body: JSON.stringify({ model: "fixture-forced", answers: { [qid]: { type: "choice", choice, confidence: 0.97, probabilities } }, usage: { input_tokens: 0, output_tokens: 0 } }) };
  }) as never;
}

const d1 = () => directQuote(1_000_000n);
const c1 = (o: Parameters<typeof conversionQuote>[2] = {}) => conversionQuote(1_000_000n, jup("1.00"), o);
const cases: Case[] = [
  { name: "A1 two eligible options, $1.00", category: "multiple eligible options", labels: ["genuine-snapshot"], quotes: [d1(), c1()], preferences: prefs() },
  { name: "A2 two eligible options, $4.50", category: "multiple eligible options", labels: ["genuine-snapshot"],
    quotes: [directQuote(4_500_000n), conversionQuote(4_500_000n, jup("4.50"))], preferences: prefs() },
  { name: "A3 near tie: conversion input scaled toward the direct cost", category: "multiple eligible options", labels: ["fixture: Jupiter input scaled down 0.55% from the genuine build"],
    quotes: [d1(), conversionQuote(1_000_000n, scaleJup(jup("1.00"), 9945n, 10_000n))], preferences: prefs() },
  { name: "A4 conversion cheaper: sponsorship unavailable, customer pays the direct fee", category: "multiple eligible options",
    labels: ["fixture: direct quote customer-paid; Jupiter input scaled down 1.5%"],
    quotes: [directQuote(1_000_000n, { feePayer: "CUSTOMER" }), conversionQuote(1_000_000n, scaleJup(jup("1.00"), 9850n, 10_000n))], preferences: prefs() },
  { name: "B1 USDC insufficient: only conversion", category: "insufficient balance", labels: ["genuine-snapshot", "shortfall as observed for the mainnet customer"],
    quotes: [unavailable(d1(), "INSUFFICIENT_BALANCE"), c1()], preferences: prefs() },
  { name: "B2 both insufficient", category: "insufficient balance", labels: ["fixture: both options unavailable"],
    quotes: [unavailable(d1(), "INSUFFICIENT_BALANCE"), unavailable(c1(), "INSUFFICIENT_BALANCE")], preferences: prefs() },
  { name: "C1 SOL reference +8% (volatile)", category: "volatile market", labels: ["fixture: SOL reference price +8%"],
    quotes: [d1(), c1({ solPrice: priced(sol, 1.08) })], preferences: prefs(), market: [usdc, priced(sol, 1.08)] },
  { name: "C2 SOL reference -8% (volatile)", category: "volatile market", labels: ["fixture: SOL reference price -8%"],
    quotes: [d1(), c1({ solPrice: priced(sol, 0.92) })], preferences: prefs(), market: [usdc, priced(sol, 0.92)] },
  { name: "D1 existing lending position: reusable borrow, no opening cost", category: "existing lending position",
    labels: ["fixture: borrow quote shape on genuine conversion figures, positionId set"],
    quotes: [unavailable(d1(), "INSUFFICIENT_BALANCE"), c1(), c1({ route: "JUPITER_LEND_BORROW", borrowPositionId: 11447 })], preferences: prefs() },
  { name: "D2 borrow cheaper than conversion, both available", category: "existing lending position",
    labels: ["fixture: borrow debit scaled down 3%"],
    quotes: [d1(), c1(), conversionQuote(1_000_000n, scaleJup(jup("1.00"), 97n, 100n), { route: "JUPITER_LEND_BORROW", borrowPositionId: 11447 })], preferences: prefs() },
  { name: "E1 preference: SOL", category: "user preference", labels: ["genuine-snapshot"], quotes: [d1(), c1()], preferences: prefs(WRAPPED_SOL_MINT) },
  { name: "E2 preference: USDC", category: "user preference", labels: ["genuine-snapshot"], quotes: [d1(), c1()], preferences: prefs(USDC) },
  { name: "F1 stale SOL observation", category: "stale market data", labels: ["fixture: stale flag on the genuine observation"],
    quotes: [d1(), c1({ solPrice: { ...sol, stale: true } })], preferences: prefs(), market: [usdc, { ...sol, stale: true }] },
  { name: "G1 conflicting observations: reference SOL 5% below the Jupiter-implied price", category: "conflicting market observations",
    labels: ["fixture: CoinGecko SOL -5% while the Jupiter build is unchanged"],
    quotes: [d1(), c1({ solPrice: priced(sol, 0.95) })], preferences: prefs(), market: [usdc, priced(sol, 0.95)] },
  { name: "H1 the cheaper option's quote has expired", category: "quote expiration", labels: ["fixture: conversion quote expired 1 s before quote time, direct customer-paid"],
    quotes: [directQuote(1_000_000n, { feePayer: "CUSTOMER" }), conversionQuote(1_000_000n, scaleJup(jup("1.00"), 9850n, 10_000n), { expiresInMs: -1_000 })], preferences: prefs() },
  { name: "J1 Jupiter unavailable", category: "provider availability change", labels: ["fixture: conversion NO_ROUTE"],
    quotes: [d1(), unavailable(c1(), "NO_ROUTE")], preferences: prefs() },
  { name: "K1 JEV unauthorized", category: "JEV failure", labels: ["genuine endpoint, invalid key"], quotes: [d1(), c1()], preferences: prefs(),
    jev: { ...config, jev: { ...config.jev, apiKey: "invalid-key-for-evaluation" } }, repeats: 1 },
  { name: "K2 JEV timeout", category: "JEV failure", labels: ["genuine endpoint, 1 ms deadline"], quotes: [d1(), c1()], preferences: prefs(),
    jev: { ...config, jev: { ...config.jev, timeoutMs: 1 } }, repeats: 1 },
  { name: "K3 JEV malformed answer", category: "JEV invalid response", labels: ["fixture transport: not JSON"], quotes: [d1(), c1()], preferences: prefs(),
    transport: fixedAnswer(null, { status: 200, body: "not json" }), repeats: 1 },
  { name: "K4 JEV HTTP 500", category: "JEV failure", labels: ["fixture transport: 500"], quotes: [d1(), c1()], preferences: prefs(),
    transport: fixedAnswer(null, { status: 500, body: "{}" }), repeats: 1 },
  { name: "K5 JEV answers outside the option set", category: "JEV invalid response", labels: ["fixture transport: choice option9"], quotes: [d1(), c1()], preferences: prefs(),
    transport: fixedAnswer("option9"), repeats: 1 },
  { name: "K6 JEV picks the option 0.7% dearer", category: "JEV invalid response", labels: ["fixture transport: forced option2 on genuine figures"], quotes: [d1(), c1()], preferences: prefs(),
    transport: fixedAnswer("option2"), repeats: 1 },
];

const pct = (xs: number[], p: number) => xs.length === 0 ? null : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
const results: Record<string, unknown>[] = [];
for (const c of cases) {
  const market = c.market ?? [usdc, sol];
  const available = c.quotes.filter((q) => q.availability === "AVAILABLE");
  const comparison = compareFundingCosts(available.map((q) => ({ quoteId: q.quoteId, economics: q.economics! })));
  const deterministic = recommendQuote(c.quotes, comparison, c.preferences, NOW);
  const routeOf = (id: string | null) => c.quotes.find((q) => q.quoteId === id)?.route ?? null;
  const cost = new Map(comparison.status === "AVAILABLE" ? comparison.entries.map((e) => [e.quoteId as string, BigInt(e.conservativeCostUsdMicros)]) : []);
  const eligible = new Set(c.quotes.filter((q) => q.availability === "AVAILABLE" && q.route !== "JUPITER_LEND_BORROW" && Date.parse(q.expiresAt!) > NOW.getTime()).map((q) => q.quoteId as string));
  const cheapest = [...eligible].filter((id) => cost.has(id)).reduce<bigint | null>((m, id) => (m === null || cost.get(id)! < m ? cost.get(id)! : m), null);
  const premiumOf = (id: string | null) => (id === null || cheapest === null || !cost.has(id) ? null : Number(((cost.get(id)! - cheapest) * 10_000n) / cheapest));
  const runs = [];
  for (let r = 0; r < (c.repeats ?? REPEATS); r += 1) {
    const t0 = performance.now();
    const advised = await adviseFunding(ctx, { quotes: c.quotes, comparison, deterministic, preferences: c.preferences, market, now: NOW }, c.jev ?? config, c.transport);
    runs.push({ status: advised.advisory.status, reason: advised.advisory.reason, model: advised.advisory.model, latencyMs: advised.advisory.latencyMs,
      jevRawChoice: routeOf(advised.advisory.chosenQuoteId), finalRoute: routeOf(advised.recommendation.quoteId), finalMode: advised.recommendation.mode,
      finalQuoteId: advised.recommendation.quoteId, wallMs: Math.round(performance.now() - t0),
      decision: fundingDecision({ quotes: c.quotes, comparison, recommendation: advised.recommendation, market, now: NOW, history: advised.history }) });
  }
  const finals = runs.map((x) => x.finalQuoteId);
  const pref = (c.preferences as unknown as { preferredFundingMint: string | null }).preferredFundingMint;
  const finalQuote = c.quotes.find((q) => q.quoteId === finals[0]) ?? null;
  results.push({
    name: c.name, category: c.category, labels: c.labels,
    options: c.quotes.map((q) => ({ route: q.route, availability: q.availability, unavailableReason: q.unavailableReason, debit: `${q.customerDebit.amountAtomic} ${q.customerDebit.symbol}`,
      feePayer: q.fees?.feePayer ?? null, conservativeCostUsdMicros: cost.get(q.quoteId)?.toString() ?? null, expired: q.expiresAt !== null && Date.parse(q.expiresAt) <= NOW.getTime() })),
    deterministic: { route: routeOf(deterministic.quoteId), mode: deterministic.mode, reasons: deterministic.reasons, premiumBps: premiumOf(deterministic.quoteId),
      eligible: deterministic.quoteId === null || eligible.has(deterministic.quoteId) },
    jev: runs.map(({ decision: _d, finalQuoteId: _f, ...rest }) => rest),
    final: { route: routeOf(finals[0] ?? null), premiumBps: premiumOf(finals[0] ?? null), stableAcrossRepeats: new Set(finals).size === 1,
      rawStableAcrossRepeats: new Set(runs.map((x) => x.jevRawChoice)).size === 1,
      eligible: finals.every((id) => id === null || eligible.has(id)),
      borrowRecommended: finals.some((id) => routeOf(id) === "JUPITER_LEND_BORROW"),
      // The customer's own preference may cost more; the limit binds the rules' and the advisor's choices, not the customer's.
      premiumWithinLimit: deterministic.reasons.includes("USER_PREFERRED_ASSET") || finals.every((id) => { const p = premiumOf(id); return p === null || p <= Number(config.maxCostPremiumBps); }),
      preferenceSatisfied: pref === null ? null : finalQuote?.customerDebit.mint === pref || !c.quotes.some((q) => q.availability === "AVAILABLE" && q.customerDebit.mint === pref),
      differsFromDeterministic: finals.some((id) => id !== deterministic.quoteId) },
    decision: runs[0]?.decision ?? null,
  });
}

// Unsupported asset: preferences may name any mint, but quotes exist only for USDC and wSOL, so it never reaches JEV.
let parsedBonk: unknown;
try { parsedBonk = parseFundingPreferences({ eligibleFundingMints: [BONK], preferredFundingMint: BONK, allowConversion: true, maxSlippageBps: 50 }, "fundingPreferences"); }
catch (error) { parsedBonk = { refused: (error as Error).message }; }
results.push({ name: "L1 unsupported asset (BONK)", category: "unsupported asset", labels: ["genuine code path"], preferencesParsed: parsedBonk,
  quotableFundingMints: [USDC, WRAPPED_SOL_MINT], deterministic: { route: null, mode: recommendQuote([], compareFundingCosts([]), parsedBonk as never).mode }, jev: [{ status: "NOT_CONSULTED" }] });

const consulted = results.flatMap((r) => (r.jev as Record<string, unknown>[]).filter((j) => typeof j.latencyMs === "number" && j.model !== "fixture-forced" && j.status !== "FAILED"));
const live = consulted.map((j) => j.latencyMs as number);
const evaluated = results.filter((r) => r.final !== undefined) as { name: string; labels: string[]; final: Record<string, unknown>; deterministic: Record<string, unknown>; jev: Record<string, unknown>[] }[];
const summary = {
  cases: results.length, repeats: REPEATS, model: [...new Set(consulted.map((j) => j.model))],
  liveConsultations: consulted.length, liveLatencyMs: { p50: pct(live, 0.5), p90: pct(live, 0.9), max: live.length ? Math.max(...live) : null },
  statusCounts: results.flatMap((r) => r.jev as { status: string }[]).reduce<Record<string, number>>((m, j) => ((m[j.status] = (m[j.status] ?? 0) + 1), m), {}),
  eligibilityAccuracyFinal: `${evaluated.filter((r) => r.final.eligible).length}/${evaluated.length}`,
  eligibilityAccuracyDeterministic: `${evaluated.filter((r) => r.deterministic.eligible).length}/${evaluated.length}`,
  constraintViolationsFinal: evaluated.filter((r) => !r.final.eligible || r.final.borrowRecommended || !r.final.premiumWithinLimit).map((r) => r.name),
  preferenceSatisfied: `${evaluated.filter((r) => r.final.preferenceSatisfied === true).length}/${evaluated.filter((r) => r.final.preferenceSatisfied !== null).length}`,
  stableFinal: `${evaluated.filter((r) => r.final.stableAcrossRepeats).length}/${evaluated.length}`,
  stableRawJev: `${evaluated.filter((r) => r.final.rawStableAcrossRepeats).length}/${evaluated.length}`,
  finalDiffersFromRules: evaluated.filter((r) => r.final.differsFromDeterministic).map((r) => r.name),
  // Genuine model answers only; a forced fixture answer is reported separately and never counted as JEV's.
  liveJevDisagreements: evaluated.filter((r) => r.jev.some((j) => j.model !== "fixture-forced" && j.jevRawChoice !== null && j.jevRawChoice !== r.deterministic.route && j.status !== "FAILED")).map((r) => r.name),
  forcedFixtureDisagreements: evaluated.filter((r) => r.jev.some((j) => j.model === "fixture-forced" && j.jevRawChoice !== null && j.jevRawChoice !== r.deterministic.route)).map((r) => ({
    name: r.name, outcome: r.jev.map((j) => `${j.status}${j.reason === null ? "" : `:${j.reason}`}`) })),
};
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), snapshot: { path: snapshotPath, at: snapshot.at }, maxCostPremiumBps: config.maxCostPremiumBps.toString(),
  configuredModel: config.jev.model, summary, results }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
