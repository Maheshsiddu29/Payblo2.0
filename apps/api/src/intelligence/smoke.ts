import {
  askJev,
  buildModelRequest,
  fetchJevTransport,
  loadJevConfig,
  type ClosedCandidate,
} from "./jev.ts";

const candidates: readonly ClosedCandidate[] = [
  {
    localId: "c1",
    candidateId: "synthetic-best-price",
    amountInrPaise: 830_407n,
    principalUsdc: 99_450_000n,
    feeUsdc: 550_000n,
    quoteResponseLatencyMs: 20n,
    trustedFailureBps: 500n,
    observedSamples: 0n,
    availableCollateralUsdc: 200_000_000n,
    reportedFiatLiquidityPaise: 50_000_000n,
    quoteAgeSeconds: 0n,
  },
  {
    localId: "c2",
    candidateId: "synthetic-lower-fee-risk",
    amountInrPaise: 822_475n,
    principalUsdc: 98_500_000n,
    feeUsdc: 1_500_000n,
    quoteResponseLatencyMs: 20n,
    trustedFailureBps: 200n,
    observedSamples: 12n,
    availableCollateralUsdc: 200_000_000n,
    reportedFiatLiquidityPaise: 50_000_000n,
    quoteAgeSeconds: 0n,
  },
];

/**
 * Calls JEV once with synthetic candidates when JEV_SMOKE=1.
 *
 * Inputs: none. TYPESAFE_API_KEY and JEV_MODEL come from the environment.
 *
 * Returns: nothing. Prints the model id, choice, confidence, latency, and token counts.
 *
 * Errors: None. A missing flag or key does not call the API.
 */
async function main(): Promise<void> {
  if (process.env.JEV_SMOKE !== "1") {
    console.log("Live smoke test was not run. Set JEV_SMOKE=1 to call the TypeSafe API.");
    return;
  }
  const config = loadJevConfig();
  if (!config.apiKey) {
    console.error("TYPESAFE_API_KEY is not set. No request was sent.");
    process.exitCode = 1;
    return;
  }
  const request = buildModelRequest(config.model, "BALANCED", candidates);
  const result = await askJev(config, request.body, fetchJevTransport, ["c1", "c2"]);
  if (!result.ok) {
    console.error(`Smoke request failed: ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    model: result.returnedModel,
    choice: result.choice,
    confidenceBps: result.confidenceBps.toString(10),
    latencyMs: result.latencyMs.toString(10),
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    deterministicBaseline: "c1",
    differedFromBaseline: result.choice !== "c1",
    note: "One response does not establish intelligence quality or economic improvement.",
  }));
}

await main();
