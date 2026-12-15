import assert from "node:assert/strict";
import test from "node:test";
import { readCorridor, readRemittanceQuote, remittanceBlockers } from "../app/(glass)/v2/remittance-service.ts";

const INDICATIVE = {
  corridor: "IN-INR", recipientAmount: { currency: "INR", minor: "15025" },
  collectionUsdcAtomic: null, kind: "INDICATIVE_FX_NOT_EXECUTABLE", executable: false,
  indicative: { rate: "84.123", usdMinor: "179", observedAt: "2026-12-14T15:00:00.000Z", source: "rapyd-sandbox fx_rates" },
  paybloFeeMinor: "0", providerFeeMinor: null, validUntil: null, liquidity: "UNKNOWN",
  blockedReasons: ["V2_INR_OBLIGATION_NOT_IMPLEMENTED (needs the proposed migration)", "NO_INR_LIQUIDITY_POOL"],
};

test("keeps a Rapyd Sandbox FX fixture indicative and renders Core's blocked reasons", () => {
  const quote = readRemittanceQuote(INDICATIVE);
  assert.equal(quote.collectionUsdcAtomic, null);
  assert.equal(quote.validUntil, null);
  assert.deepEqual(remittanceBlockers(quote.reasons), ["INR settlement is unavailable.", "INR payout liquidity is unavailable."]);
  assert.throws(() => readRemittanceQuote({ ...INDICATIVE, executable: true, validUntil: INDICATIVE.indicative.observedAt }));
  assert.throws(() => readRemittanceQuote({ ...INDICATIVE, collectionUsdcAtomic: "150250000" }));
  assert.throws(() => readRemittanceQuote({ ...INDICATIVE, recipientAmount: { currency: "USD", minor: "15025" } }));
});

test("validates nominal sandbox USD collection without converting it into a live rate", () => {
  const quote = { ...INDICATIVE, corridor: "US-USD", recipientAmount: { currency: "USD", minor: "450" },
    collectionUsdcAtomic: "4500000", kind: "NOMINAL_USD_1_TO_1_USDC", executable: true,
    validUntil: "2026-12-14T15:02:00.000Z", indicative: null,
    blockedReasons: ["PAYOUT_EXECUTION_SWITCH_OFF", "PRODUCTION_PROVIDER_ACCESS_REQUIRED"] };
  assert.equal(readRemittanceQuote(quote).collectionUsdcAtomic, "4500000");
  assert.match(remittanceBlockers(readRemittanceQuote(quote).reasons)[0]!, /disabled/);
  assert.throws(() => readRemittanceQuote({ ...quote, collectionUsdcAtomic: "450" }));
});

test("rejects live corridor claims and recommendation indexes outside the returned sandbox routes", () => {
  const route = {
    provider: "rapyd", environment: "SANDBOX", deliveryMethod: "us_standard_ach_bank",
    sandboxExecutable: true, liveExecutable: false, instantRail: false, providerFeeMinor: null,
    quoteKind: "NOMINAL_USD_1_TO_1_USDC", limits: { maxRecipientMinor: 450 },
    expectedDelivery: "Standard ACH", providerFeeNote: "Production fees unknown.", blockedReasons: [],
  };
  const corridor = { country: "US", currency: "USD", preference: "FASTEST", routes: [route],
    decision: "ONLY_ROUTE", recommendedRouteIndex: 0, liveRecommendation: false, advisor: "NOT_CONSULTED" };
  assert.equal(readCorridor(corridor).routes[0]?.maxRecipientMinor, 450);
  assert.throws(() => readCorridor({ ...corridor, liveRecommendation: true }));
  assert.throws(() => readCorridor({ ...corridor, recommendedRouteIndex: 1 }));
});
