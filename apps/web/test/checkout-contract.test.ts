import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { CLUSTER_PROFILES, encodeBase58 } from "@payblo/shared/v2";
import { readBankReceipt } from "../app/(glass)/v2/bank-service.ts";
import { measuredMs } from "../app/(glass)/v2/checkout-timings.ts";
import { formatPaymentCode, normalizePaymentCodeInput, parsePaymentCodeResolution, readOptionalPaymentCode } from "../app/(glass)/v2/payment-codes.ts";
import { api, ServiceError } from "../app/(glass)/v2/service.ts";

const origin = "https://payblo.example";
const reference = encodeBase58(randomBytes(32));
const timestamp = "2026-12-13T12:00:00.000Z";
const status = {
  reference, cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", state: "OPEN",
  payment: "NONE", safeToCollectAnother: true, statusVersion: 1, asset: { symbol: "USDC", decimals: 6 },
  amountAtomic: "4500000", pricing: null, label: "Contract fixture", expiresAt: timestamp, updatedAt: timestamp,
};

test("six-digit codes preserve leading zeroes and resolve only to the bound checkout", () => {
  assert.equal(normalizePaymentCodeInput(" 004-217 🧾"), "004217");
  assert.equal(formatPaymentCode("004217"), "004 217");
  assert.equal(readOptionalPaymentCode(undefined), null);
  assert.throws(() => readOptionalPaymentCode(4217));
  assert.throws(() => readOptionalPaymentCode("004 217"));
  const response = { checkoutUrl: `${origin}/pay/${reference}`, status, extra: true };
  assert.equal(parsePaymentCodeResolution(response, origin).reference, reference);
  assert.throws(() => parsePaymentCodeResolution({ ...response, checkoutUrl: `https://other.example/pay/${reference}` }, origin));
  assert.throws(() => parsePaymentCodeResolution({ ...response, status: { ...status, reference: encodeBase58(randomBytes(32)) } }, origin));
});

test("code-attempt backoff preserves Retry-After without pausing QR status", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/resolve")
    ? Response.json({ error: { code: "PAYMENT_CODE_ATTEMPTS_EXCEEDED" } },
      { status: 429, headers: { "Retry-After": "720" } })
    : Response.json(status));
  await assert.rejects(api("payment-codes/resolve", (value) => value, { method: "POST" }),
    (error) => error instanceof ServiceError && error.code === "PAYMENT_CODE_ATTEMPTS_EXCEEDED" && error.retryAfterSeconds === 720);
  await api(`payment-requests/by-reference/${reference}/status`, (value) => value);
  assert.equal(mock.mock.callCount(), 2);
});

test("sandbox receipt defaults an older payout to USD and excludes provider identifiers", () => {
  const view = {
    settlementReceiptId: randomUUID(), obligationId: randomUUID(), createdAt: timestamp,
    collection: { cluster: "solana-devnet", signature: encodeBase58(randomBytes(64)), slot: "2",
      finalizedAt: timestamp, collectionWallet: CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint,
      amountReceivedAtomic: "4500000" },
    payout: { provider: "rapyd", environment: "SANDBOX", providerStatus: "Completed",
      paidAt: timestamp, amountCents: 450, providerPayoutId: "fixture-provider-reference" },
    deliveryClaim: "SIMULATED_NO_BANK_CREDIT",
    statusText: "Sandbox payout completed — simulated USD delivery, no actual bank credit.",
  };
  const older = readBankReceipt(view);
  assert.equal(older.payout.currency, "USD");
  assert.equal(Object.hasOwn(older.payout, "providerPayoutId"), false);
  assert.deepEqual(readBankReceipt({ ...view, payout: { ...view.payout, currency: "USD" } }), older);
  assert.throws(() => readBankReceipt({ ...view, payout: { ...view.payout, currency: "EUR" } }));
});

test("browser time reports omit unobserved and out-of-range durations", () => {
  assert.equal(measuredMs(undefined, 12), undefined);
  assert.equal(measuredMs(10, 15.7), 6);
  assert.equal(measuredMs(10, 10), 0);
  assert.equal(measuredMs(10, 9), undefined);
  assert.equal(measuredMs(0, 600001), undefined);
});
