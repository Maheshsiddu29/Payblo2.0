import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchInsight, intelligenceAction, marketPricing, preferenceWord, savePreference, type PaymentInsight } from "../lib/payment-intelligence.ts";
import { voiceAction } from "../lib/voice-turn.ts";

/**
 * Builds a fake fetch that records requests and answers with one status and body.
 *
 * Inputs:
 *   status - HTTP status.
 *   body - JSON body.
 *
 * Returns:
 *   The fetch function and the recorded requests.
 *
 * Errors: None.
 */
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("intelligence commands are only turns that voiceAction ignores", () => {
  for (const text of ["no, it's for rent", "actually that's business", "the purpose is education", "why", "which agent?", "always use the most reliable for tuition"]) {
    assert.equal(voiceAction(text), "ignore", text);
    assert.notEqual(intelligenceAction(text), null, text);
  }
  assert.deepEqual(intelligenceAction("always use the most reliable for tuition"), { kind: "remember", preference: "CONSERVATIVE" });
  assert.deepEqual(intelligenceAction("remember I want the cheapest"), { kind: "remember", preference: "BEST_PRICE" });
  assert.equal(intelligenceAction("always do it"), null);
  assert.equal(intelligenceAction("it's 500 rupees"), null);
  assert.equal(intelligenceAction("send 50 USDC to Ravi for rent"), null);
  assert.equal(preferenceWord("cheapest and safest"), null);
});

test("insight requests select the tab session, keep the finalized flag and reject unsafe replies", async () => {
  const insight = { purpose: "EDUCATION", purposeSource: "EXPLICIT", lines: ["Purpose: education."], authorizes: false, announce: null };
  const ok = fakeFetch(200, insight);
  const body = { text: "school fees for Ravi", final: true as const, riskPreference: "BALANCED" as const, preferenceSource: "DEFAULT" };
  const result = await fetchInsight(ok.fn, "http://api", "session-1", body);
  assert.equal(result.ok, true);
  assert.equal(ok.calls[0]?.url, "http://api/intelligence/payment");
  const headers = new Headers(ok.calls[0]?.init.headers);
  assert.equal(headers.get("x-payblo-session"), "session-1");
  assert.equal(headers.has("authorization"), false);
  assert.equal(JSON.parse(String(ok.calls[0]?.init.body)).final, true);
  assert.deepEqual(await fetchInsight(fakeFetch(200, { ...insight, authorizes: true }).fn, "http://api", "t", body), { ok: false, reason: "UNAVAILABLE" });
  assert.deepEqual(await fetchInsight(fakeFetch(200, { skipped: true }).fn, "http://api", "t", body), { ok: false, reason: "SKIPPED" });
  assert.deepEqual(await fetchInsight(fakeFetch(409, {}).fn, "http://api", "t", body), { ok: false, reason: "PURPOSE_UNCLEAR" });
  assert.deepEqual(await fetchInsight(fakeFetch(401, {}).fn, "http://api", "t", body), { ok: false, reason: "UNAUTHORIZED" });
  const failing = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  assert.deepEqual(await fetchInsight(failing, "http://api", "t", body), { ok: false, reason: "UNAVAILABLE" });
});

test("a saved preference names a purpose only when the words say what it is for", async () => {
  const scoped = fakeFetch(200, { preference: "CONSERVATIVE" });
  assert.equal(await savePreference(scoped.fn, "http://api", "t", "CONSERVATIVE", "always use the most reliable for tuition"), "SAVED");
  assert.deepEqual(JSON.parse(String(scoped.calls[0]?.init.body)), { riskPreference: "CONSERVATIVE", purposeText: "always use the most reliable for tuition" });
  const account = fakeFetch(200, { preference: "BEST_PRICE" });
  await savePreference(account.fn, "http://api", "t", "BEST_PRICE", "always use the cheapest");
  assert.deepEqual(JSON.parse(String(account.calls[0]?.init.body)), { riskPreference: "BEST_PRICE" });
  assert.equal(await savePreference(fakeFetch(409, {}).fn, "http://api", "t", "BALANCED", "always balanced for stuff"), "PURPOSE_UNCLEAR");
});

test("only an indicative market with integer values prices the draft review", () => {
  const base = { purpose: "EDUCATION", lines: [], authorizes: false } as unknown as PaymentInsight;
  const market = {
    status: "INDICATIVE" as const, binding: false as const, recommended: "GAMMA", recommendedName: "gamma.payblo.eth", feeCeilingUsdc: "1150000",
    trustedFx: { paiseNumerator: "1000000000000000", usdcDenominator: "120000000000000000", observedAt: "1765000000", maxAgeSeconds: "90000" },
  };
  assert.deepEqual(marketPricing({ ...base, market }), {
    fx: { paiseNumerator: BigInt("1000000000000000"), usdcDenominator: BigInt("120000000000000000"), observedAt: BigInt("1765000000"), maxAgeSeconds: BigInt("90000") },
    fee: { feeUsdc: BigInt("1150000") },
  });
  assert.equal(marketPricing({ ...base, market: { status: "UNAVAILABLE", reason: "STALE" } }), null);
  assert.equal(marketPricing({ ...base, market: null }), null);
  assert.equal(marketPricing({ ...base, market: { ...market, feeCeilingUsdc: null } }), null);
  assert.equal(marketPricing({ ...base, market: { ...market, trustedFx: { ...market.trustedFx, usdcDenominator: "0" } } }), null);
  assert.equal(marketPricing({ ...base, market: { ...market, trustedFx: { ...market.trustedFx, paiseNumerator: "1.5" } } }), null);
});
