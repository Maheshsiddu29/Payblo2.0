import assert from "node:assert/strict";
import test from "node:test";
import { parseAtomicAmount } from "@payblo/shared/v2";
import { conversionProtectionBlock, readFundingQuotes } from "../app/(glass)/v2/funding-intelligence.ts";

const QUOTES = {
  intentId: "72e22824-1a60-4376-b6a1-2e626bad6c8c", intentVersion: 2, quotes: [],
  recommendation: { quoteId: null, mode: "NONE", reasons: [], explanation: "No eligible route.",
    evidence: { quoteIds: [], marketAssetKeys: [] } },
  comparison: { status: "UNAVAILABLE", reason: "FEWER_THAN_TWO_OPTIONS", quoteIdsWithoutData: [] },
  market: [], generatedAt: "2026-12-14T15:00:00.000Z",
};

test("reads explicitly reported advisor provenance while remaining compatible with older Core", () => {
  const intelligence = { source: "NONE", advisor: "OFF", fallbackReason: null, model: null, latencyMs: null,
    preferenceApplied: false, borrowingExcluded: true, marketStale: false };
  assert.equal(readFundingQuotes(QUOTES).intelligence, null);
  assert.equal(readFundingQuotes({ ...QUOTES, intelligence }).intelligence?.source, "NONE");
  assert.equal(readFundingQuotes({ ...QUOTES, intelligence }).intelligence?.advisor, "OFF");
  assert.equal(readFundingQuotes({ ...QUOTES, intelligence: { ...intelligence, source: "ADVISOR_ADOPTED" } }).intelligence, null);
  assert.equal(readFundingQuotes({ ...QUOTES, intelligence: { ...intelligence, borrowingExcluded: false } }).intelligence, null);
  assert.throws(() => readFundingQuotes({ ...QUOTES, intentVersion: 0 }), /intentVersion/);
});

test("conversion eligibility honors Core price protection and fails closed on different terms", () => {
  const terms = { inputAtomic: parseAtomicAmount("100000", "inputAtomic"),
    expectedOutputAtomic: parseAtomicAmount("1500000", "expectedOutputAtomic"),
    minimumOutputAtomic: parseAtomicAmount("1492500", "minimumOutputAtomic"), slippageBps: 50 };
  const quote = { route: "JUPITER_V2_EXACT_IN", availability: "AVAILABLE", conversion: terms } as const;
  const protectedQuote = { decision: "ELIGIBLE", acceptancePermitted: false, requoteRequired: false, execution: terms,
    deviation: { slippageToleranceBps: 50, worstCaseAdverseBps: 75 }, policy: { rejectBps: 200 } };
  assert.equal(conversionProtectionBlock(quote, undefined), null);
  assert.equal(conversionProtectionBlock(quote, protectedQuote), null);
  assert.match(conversionProtectionBlock(quote, { ...protectedQuote, decision: "REQUOTE_REQUIRED" })!, /new price check/);
  assert.match(conversionProtectionBlock(quote, { ...protectedQuote, decision: "REJECTED" })!, /did not pass/);
  assert.match(conversionProtectionBlock(quote, { ...protectedQuote, decision: "ACCEPTANCE_REQUIRED", acceptancePermitted: true })!, /separate price acceptance/);
  assert.match(conversionProtectionBlock(quote, { ...protectedQuote, execution: { ...terms, minimumOutputAtomic: "1480000" } })!, /could not be verified/);
  assert.equal(conversionProtectionBlock({ route: "DIRECT", availability: "AVAILABLE", conversion: null }, protectedQuote), null);
});
