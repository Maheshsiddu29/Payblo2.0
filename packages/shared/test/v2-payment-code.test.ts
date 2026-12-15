import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_CATALOGUE,
  V2ValidationError,
  formatPaymentCode,
  normalizePaymentCodeInput,
  parseListPaymentRequestsQuery,
  parsePaymentCode,
  parsePaymentCodeResolution,
  parseResolvePaymentCodeRequest,
  readOptionalPaymentCode,
} from "../src/v2/index.ts";

const REF = "F5utcjd2KfrjQFncSdJY14esgw8YW2uySuLyhMK7ZEgv";
const status = {
  reference: REF, cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", state: "OPEN", payment: "NONE", safeToCollectAnother: true,
  statusVersion: 1, asset: { symbol: "USDC", decimals: 6 }, amountAtomic: "4500000",
  pricing: { currency: "USD", amountMinor: "450", convention: "NOMINAL_USD_1_TO_1_USDC" }, label: "Pizza guy", expiresAt: "2026-12-13T10:11:04.232Z", updatedAt: "2026-12-13T10:06:04.232Z",
};

describe("v2 payment code contract", () => {
  it("accepts exactly six ASCII digits and keeps leading zeros", () => {
    assert.equal(parsePaymentCode("004217", "code"), "004217");
    for (const bad of ["12345", "1234567", "12 345", "12a456", "１２３４５６", 123456, null, undefined, "", "-12345"]) {
      assert.throws(() => parsePaymentCode(bad, "code"), V2ValidationError, String(bad));
    }
  });

  it("normalises keypad and pasted input to at most six digits, and groups for display", () => {
    assert.equal(normalizePaymentCodeInput("482 913"), "482913");
    assert.equal(normalizePaymentCodeInput("48-29-13-77"), "482913");
    assert.equal(normalizePaymentCodeInput("code: 0042"), "0042");
    assert.equal(formatPaymentCode(parsePaymentCode("482913", "c")), "482 913");
  });

  it("parses the resolve body strictly", () => {
    assert.deepEqual(parseResolvePaymentCodeRequest({ cluster: "solana-devnet", code: "000001" }), { cluster: "solana-devnet", code: "000001" });
    assert.throws(() => parseResolvePaymentCodeRequest({ cluster: "solana-devnet", code: "000001", reference: REF }), V2ValidationError);
    assert.throws(() => parseResolvePaymentCodeRequest({ cluster: "solana-testnet", code: "000001" }), V2ValidationError);
  });

  it("parses a resolution only when its link opens the same invoice over HTTPS", () => {
    const ok = parsePaymentCodeResolution({ checkoutUrl: `https://payblo-demo.vercel.app/pay/${REF}`, status });
    assert.equal(ok.status.reference, REF);
    assert.throws(() => parsePaymentCodeResolution({ checkoutUrl: "https://payblo-demo.vercel.app/pay/11111111111111111111111111111111", status }), V2ValidationError);
    assert.throws(() => parsePaymentCodeResolution({ checkoutUrl: `http://payblo-demo.vercel.app/pay/${REF}`, status }), V2ValidationError);
  });

  it("reads an owner view's code as null when an older API omits it", () => {
    assert.equal(readOptionalPaymentCode({}, ""), null);
    assert.equal(readOptionalPaymentCode({ paymentCode: null }, ""), null);
    assert.equal(readOptionalPaymentCode({ paymentCode: "123456" }, ""), "123456");
    assert.throws(() => readOptionalPaymentCode({ paymentCode: "12345" }, "request"), /request\.paymentCode/u);
  });

  it("parses the list query with bounds and refuses unknown parameters", () => {
    assert.deepEqual(parseListPaymentRequestsQuery({}), { state: null, cursor: null, limit: 20 });
    assert.deepEqual(parseListPaymentRequestsQuery({ state: "OPEN", limit: "50", cursor: "abc_-1" }), { state: "OPEN", cursor: "abc_-1", limit: 50 });
    for (const bad of [{ limit: "0" }, { limit: "51" }, { limit: "1.5" }, { state: "open" }, { cursor: "a/b" }, { page: "2" }]) {
      assert.throws(() => parseListPaymentRequestsQuery(bad), V2ValidationError, JSON.stringify(bad));
    }
  });

  it("catalogues the code errors with the documented statuses", () => {
    assert.deepEqual(ERROR_CATALOGUE.PAYMENT_CODE_NOT_FOUND, { status: 404, retryable: false });
    assert.deepEqual(ERROR_CATALOGUE.PAYMENT_CODE_ATTEMPTS_EXCEEDED, { status: 429, retryable: true });
    assert.deepEqual(ERROR_CATALOGUE.PAYMENT_CODE_UNAVAILABLE, { status: 503, retryable: true });
  });
});
