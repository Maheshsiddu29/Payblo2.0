// One live Smart Funding advisory call with the M0 mainnet figures (amounts and routes only; no addresses).
// Usage: node scripts/jev-funding-probe.ts <env-file-with-TYPESAFE_API_KEY> <m0 jupiter json> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { askJev, buildChoiceRequest, fetchJevTransport } from "../src/intelligence/jev.ts";
const [envPath, jupPath, out] = process.argv.slice(2);
const key = readFileSync(envPath!, "utf8").split("\n").find((l) => l.startsWith("TYPESAFE_API_KEY="))!.slice("TYPESAFE_API_KEY=".length).trim();
const jup = JSON.parse(readFileSync(jupPath!, "utf8"));
const quote = jup.steps.find((s: Record<string, unknown>) => "quote" in s).quote;
const sol = 57.3;
const state = {
  payment: { settlementAtomic: "4500000", settlementSymbol: "USDC", settlementDecimals: 6 },
  preferences: { preferredFundingMint: null },
  market: [{ asset: "solana", usdPrice: String(sol), stale: false, source: "coingecko" }, { asset: "usd-coin", usdPrice: "0.999731", stale: false, source: "coingecko" }],
  deterministicChoice: "option1",
  options: [
    { id: "option1", route: "DIRECT", fundingSymbol: "USDC", customerDebitAtomic: "4500000", feePayer: "PAYBLO", networkAndRentLamports: "0",
      worstCaseCostUsdMicros: "4498790", verifiedHistory30d: { finalized: 6, failed: 0 } },
    { id: "option2", route: "JUPITER_V2_EXACT_IN", fundingSymbol: "SOL", customerDebitAtomic: quote.inLamports, feePayer: "CUSTOMER",
      networkAndRentLamports: "760000", minimumOutputAtomic: quote.minimumOut,
      worstCaseCostUsdMicros: String(Math.round((Number(quote.inLamports) + 760000) / 1e9 * sol * 1e6)), verifiedHistory30d: { finalized: 0, failed: 0 } },
  ],
};
const built = buildChoiceRequest("jev-latest", "funding", state, [
  "Choose the funding option in `options` that best serves the customer.",
  "Every option settles exactly the same amount to the merchant; options differ only in what the customer pays and in execution risk.",
  "Prefer the lowest worstCaseCostUsdMicros. Prefer a costlier option only when the cheaper one has materially worse verifiedHistory30d.",
  "Few history samples are weak evidence, not failure. Stale market prices make cost comparisons less reliable.",
  "Choose ABSTAIN when you cannot tell the options apart or none should be preferred.",
].join(" "), { option1: "DIRECT: pay 4.5 USDC", option2: `JUPITER_V2_EXACT_IN: pay ${quote.inLamports} lamports SOL`, ABSTAIN: "Make no recommendation." });
const result = await askJev({ enabled: true, apiKey: key, model: "jev-latest", timeoutMs: 8000, endpoint: "https://api.typesafe.ai/v1/systemone" },
  built.body, fetchJevTransport, ["option1", "option2"], "funding");
const record = { at: new Date().toISOString(), state, stateHash: built.stateHash,
  result: JSON.parse(JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) };
writeFileSync(out!, JSON.stringify(record, null, 2) + "\n");
console.log(JSON.stringify(record.result));
