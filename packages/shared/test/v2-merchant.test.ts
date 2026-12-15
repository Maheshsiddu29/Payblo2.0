import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import {
  CLUSTER_PROFILES,
  Cluster,
  NOMINAL_USD_CONVENTION,
  NOMINAL_USD_CONVENTION_VERSION,
  V2ValidationError,
  buildApiError,
  buildCheckoutUrl,
  deriveMerchantPaymentStatus,
  encodeBase58,
  evaluateUsdPricingGuard,
  insufficientFundsDetails,
  lamportLiabilities,
  parseApiErrorBody,
  parseCreatePaymentRequest,
  parseMerchantReconciliation,
  parsePaymentIntentView,
  parsePaymentLink,
  parsePaymentLinkResolution,
  parsePreparedTransactionView,
  parsePublicRequestStatus,
  parseSubmitResponse,
  parseVerifiedReceipt,
  settlementAmountOf,
  usdcDeviationBps,
  usdMinorToUsdcAtomic,
  RECEIPT_CHECK_NAMES,
  type AtomicAmount,
  type DecimalString,
  type IsoTimestamp,
  type MerchantStatusInput,
  type SolanaAddress,
} from "../src/v2/index.ts";

const USDC = CLUSTER_PROFILES[Cluster.DEVNET].settlementAssets[0]!;
const ORIGIN = "https://pay.example.com";

/**
 * Creates a random 32-byte account key.
 *
 * Inputs: none.
 *
 * Returns:
 *   A base58 address.
 *
 * Errors: None.
 */
function address(): SolanaAddress {
  return encodeBase58(randomBytes(32)) as SolanaAddress;
}

const PAYER = address();
const MERCHANT = address();
const PAYBLO = address();
const REFERENCE = address();
const ID = "0b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69";
const ID2 = "1b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69";
const AT = "2026-12-12T10:00:00.000Z";

describe("USD-priced invoices", () => {
  const base = {
    cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", mint: USDC.mint,
    label: "Corner Coffee", expiresInSeconds: 900,
  };
  const pricing = { currency: "USD", amountMinor: "450", convention: NOMINAL_USD_CONVENTION, acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION };

  it("keeps the USD price and the exact USDC settlement as separate amounts", () => {
    const request = parseCreatePaymentRequest({ ...base, pricing });
    assert.equal(request.pricing?.amountMinor, "450");
    assert.equal(request.amountAtomic, null);
    assert.equal(settlementAmountOf(request), "4500000");
    assert.equal(usdMinorToUsdcAtomic("1" as AtomicAmount), "10000");
  });

  it("requires explicit acceptance of the current convention and no restated USDC amount", () => {
    assert.throws(() => parseCreatePaymentRequest({ ...base, pricing: { ...pricing, acceptedConventionVersion: "2020-01-01" } }), V2ValidationError);
    assert.throws(() => parseCreatePaymentRequest({ ...base, pricing: { ...pricing, convention: "MARKET_RATE" } }), V2ValidationError);
    assert.throws(() => parseCreatePaymentRequest({ ...base, pricing, amountAtomic: "4500000" }), V2ValidationError);
    assert.throws(() => parseCreatePaymentRequest({ ...base, pricing: { ...pricing, amountMinor: "1000001" } }), V2ValidationError);
    assert.throws(() => parseCreatePaymentRequest({ ...base, usage: "REUSABLE", amountMode: "PAYER_ENTERED", pricing }), V2ValidationError);
  });

  it("treats an omitted and a null optional field alike in requests", () => {
    const omitted = parseCreatePaymentRequest({ ...base, amountAtomic: "1000000" });
    const nulls = parseCreatePaymentRequest({ ...base, amountAtomic: "1000000", pricing: null, message: null });
    assert.deepEqual(omitted, nulls);
  });

  it("refuses new USD invoices when the USDC reference is missing, stale or outside the band", () => {
    const policy = { maxDeviationBps: 100, maxObservationAgeSeconds: 300 };
    const now = new Date(AT);
    const fresh = { usdcUsdPrice: "0.999884" as DecimalString, observedAt: "2026-12-12T09:58:00.000Z" as IsoTimestamp };
    assert.deepEqual(evaluateUsdPricingGuard(fresh, policy, now), { allowed: true, deviationBps: 2 });
    assert.equal(evaluateUsdPricingGuard(null, policy, now).allowed, false);
    assert.deepEqual(evaluateUsdPricingGuard({ ...fresh, observedAt: "2026-12-12T09:50:00.000Z" as IsoTimestamp }, policy, now),
      { allowed: false, reason: "REFERENCE_STALE", deviationBps: 2 });
    assert.deepEqual(evaluateUsdPricingGuard({ ...fresh, usdcUsdPrice: "0.985" as DecimalString }, policy, now),
      { allowed: false, reason: "DEVIATION_ABOVE_LIMIT", deviationBps: 150 });
    assert.equal(evaluateUsdPricingGuard({ ...fresh, observedAt: "2026-12-12T10:05:00.000Z" as IsoTimestamp }, policy, now).allowed, false, "future-dated");
    assert.equal(usdcDeviationBps("1" as DecimalString), 0);
    assert.equal(usdcDeviationBps("1.0001" as DecimalString), 1);
    assert.equal(usdcDeviationBps("1.00001" as DecimalString), 1, "rounds up");
  });
});

describe("merchant status", () => {
  const single = (overrides: Partial<MerchantStatusInput>): MerchantStatusInput => ({
    usage: "SINGLE_USE", requestState: "OPEN", reservation: null, latestSignedAttemptState: null, unresolvedAmountMismatch: false, ...overrides,
  });

  it("follows the active or settled reservation, never an abandoned attempt", () => {
    const active = (attemptState: string) => single({ reservation: { state: "ACTIVE", attemptState: attemptState as never, releaseReason: null } });
    assert.deepEqual(deriveMerchantPaymentStatus(single({})), { payment: "NONE", collection: { safeToCollectAnother: true, reason: "NO_PAYMENT" } });
    assert.equal(deriveMerchantPaymentStatus(active("PREPARED")).payment, "RESERVED");
    assert.equal(deriveMerchantPaymentStatus(active("SUBMITTED")).payment, "PROCESSING");
    assert.equal(deriveMerchantPaymentStatus(active("UNKNOWN")).payment, "PROCESSING");
    assert.equal(deriveMerchantPaymentStatus(active("CONFIRMED")).payment, "CONFIRMED");
    assert.equal(deriveMerchantPaymentStatus(active("REQUIRES_REVIEW")).payment, "VERIFICATION_PENDING");
    for (const state of ["PREPARED", "SUBMITTED", "CONFIRMED", "REQUIRES_REVIEW"]) {
      assert.equal(deriveMerchantPaymentStatus(active(state)).collection.safeToCollectAnother, false, state);
    }
    assert.deepEqual(deriveMerchantPaymentStatus(single({ requestState: "PAID" })),
      { payment: "FINALIZED", collection: { safeToCollectAnother: false, reason: "ALREADY_PAID" } });
  });

  it("reports a verified failure and a proven non-landing as safe to collect again", () => {
    assert.deepEqual(
      deriveMerchantPaymentStatus(single({ reservation: { state: "RELEASED", attemptState: "FAILED", releaseReason: "VERIFIED_FAILURE" } })),
      { payment: "FAILED", collection: { safeToCollectAnother: true, reason: "VERIFIED_FAILURE" } });
    assert.deepEqual(
      deriveMerchantPaymentStatus(single({ reservation: { state: "RELEASED", attemptState: "DROPPED", releaseReason: "PROVEN_NOT_LANDED" } })),
      { payment: "NONE", collection: { safeToCollectAnother: true, reason: "PREVIOUS_ATTEMPTS_CANNOT_LAND" } });
  });

  it("treats an unresolved transfer outside the checkout as pending verification, never as paid", () => {
    assert.deepEqual(deriveMerchantPaymentStatus(single({ unresolvedExternalTransfer: true })),
      { payment: "VERIFICATION_PENDING", collection: { safeToCollectAnother: false, reason: "EXTERNAL_TRANSFER_UNRESOLVED" } });
  });

  it("flags an unresolved amount mismatch as unsafe", () => {
    assert.deepEqual(deriveMerchantPaymentStatus(single({ unresolvedAmountMismatch: true })),
      { payment: "AMOUNT_MISMATCH", collection: { safeToCollectAnother: false, reason: "AMOUNT_MISMATCH_UNRESOLVED" } });
  });

  it("uses the newest signed attempt for a reusable request", () => {
    const reusable = (state: string | null) => deriveMerchantPaymentStatus({
      usage: "REUSABLE", requestState: "OPEN", reservation: null, latestSignedAttemptState: state as never, unresolvedAmountMismatch: false,
    });
    assert.equal(reusable(null).payment, "NONE");
    assert.equal(reusable("SUBMITTED").payment, "PROCESSING");
    assert.equal(reusable("FAILED").payment, "FAILED");
    assert.equal(reusable("REQUIRES_REVIEW").payment, "VERIFICATION_PENDING");
  });
});

describe("checkout links and resolution", () => {
  it("builds and parses Payblo checkout links only on the configured origin", () => {
    const url = buildCheckoutUrl(ORIGIN, REFERENCE);
    assert.equal(url, `${ORIGIN}/pay/${REFERENCE}`);
    assert.deepEqual(parsePaymentLink(url, ORIGIN), { kind: "PAYBLO_CHECKOUT", reference: REFERENCE });
    assert.throws(() => parsePaymentLink(`https://pay.example.com.evil.test/pay/${REFERENCE}`, ORIGIN), V2ValidationError);
    assert.throws(() => parsePaymentLink(`${url}?amount=1`, ORIGIN), V2ValidationError);
    assert.throws(() => parsePaymentLink(`http://pay.example.com/pay/${REFERENCE}`, ORIGIN), V2ValidationError);
    assert.throws(() => buildCheckoutUrl("https://pay.example.com/app", REFERENCE), V2ValidationError);
    assert.equal(parsePaymentLink(`solana:${MERCHANT}?spl-token=${USDC.mint}&amount=1`, ORIGIN).kind, "SOLANA_PAY");
  });

  it("validates a resolution and its request purpose", () => {
    const resolution = {
      source: "PAYBLO_REQUEST", cluster: "solana-devnet", recipientWallet: MERCHANT,
      asset: { symbol: "USDC", mint: USDC.mint, decimals: 6, tokenProgram: USDC.tokenProgram },
      amountAtomic: "4500000", amountEditable: false, label: "Corner Coffee", message: null, externalReferences: [],
      request: { reference: REFERENCE, purpose: "MERCHANT", usage: "SINGLE_USE", state: "OPEN", payment: "NONE", statusVersion: 1,
        expiresAt: "2026-12-12T10:15:00.000Z", pricing: { currency: "USD", amountMinor: "450", convention: NOMINAL_USD_CONVENTION } },
      addedLater: true,
    };
    assert.equal(parsePaymentLinkResolution(resolution).request?.purpose, "MERCHANT");
    assert.throws(() => parsePaymentLinkResolution({ ...resolution, request: null }), V2ValidationError);
    assert.throws(() => parsePaymentLinkResolution({ ...resolution, amountEditable: true }), V2ValidationError);
    assert.throws(() => parsePaymentLinkResolution({ ...resolution, asset: { ...resolution.asset, decimals: 9 } }), V2ValidationError);
  });
});

describe("response validation", () => {
  const status = {
    reference: REFERENCE, cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", state: "OPEN", payment: "CONFIRMED",
    safeToCollectAnother: false, statusVersion: 4, asset: { symbol: "USDC", decimals: 6 }, amountAtomic: "4500000", pricing: null,
    label: "Corner Coffee", expiresAt: "2026-12-12T10:15:00.000Z", updatedAt: AT,
  };

  it("validates the public status used by merchant screens and request events", () => {
    assert.equal(parsePublicRequestStatus(status).statusVersion, 4);
    assert.throws(() => parsePublicRequestStatus({ ...status, state: "PAID" }), V2ValidationError, "PAID needs FINALIZED");
    assert.throws(() => parsePublicRequestStatus({ ...status, statusVersion: 0 }), V2ValidationError);
    const { pricing: _omitted, ...missing } = status;
    assert.throws(() => parsePublicRequestStatus(missing), V2ValidationError, "null fields are never omitted");
  });

  it("refuses a reconciliation that calls an open payment safe to collect again", () => {
    const request = { ...status, collection: { safeToCollectAnother: false, reason: "CONFIRMED_AWAITING_FINALITY" } };
    const body = { request, authoritativeAttempt: null, attempts: [], observedTransfers: [] };
    assert.equal(parseMerchantReconciliation(body).collection.reason, "CONFIRMED_AWAITING_FINALITY");
    assert.throws(() => parseMerchantReconciliation({ ...body, request: { ...request, collection: { safeToCollectAnother: true, reason: "NO_PAYMENT" } } }), V2ValidationError);
  });

  it("accepts exactly zero merchant credit only for a NEEDS_REVIEW observed transfer", () => {
    const request = { ...status, payment: "VERIFICATION_PENDING", collection: { safeToCollectAnother: false, reason: "EXTERNAL_TRANSFER_UNRESOLVED" } };
    const transfer = { signature: "5".repeat(88), classification: "NEEDS_REVIEW", mint: USDC.mint, amountAtomic: "0", commitment: "finalized", slot: "123",
      observedAt: AT, resolvedAt: null };
    const body = { request, authoritativeAttempt: null, attempts: [], observedTransfers: [transfer] };
    const parsed = parseMerchantReconciliation(body);
    assert.equal(parsed.observedTransfers[0]!.amountAtomic, "0");
    assert.equal(parsed.observedTransfers[0]!.classification, "NEEDS_REVIEW");
    assert.throws(() => parseMerchantReconciliation({ ...body, observedTransfers: [{ ...transfer, amountAtomic: "1" }] }), V2ValidationError, "NEEDS_REVIEW credits nothing");
    for (const classification of ["EXTERNAL_MATCH", "AMOUNT_MISMATCH", "DUPLICATE", "LATE"]) {
      assert.throws(() => parseMerchantReconciliation({ ...body, observedTransfers: [{ ...transfer, classification }] }), V2ValidationError, `${classification} with zero`);
      assert.equal(parseMerchantReconciliation({ ...body, observedTransfers: [{ ...transfer, classification, amountAtomic: "4500000" }] })
        .observedTransfers[0]!.amountAtomic, "4500000");
    }
  });

  const usdc = { mint: USDC.mint, symbol: "USDC", decimals: 6, amountAtomic: "4500000" };
  const intent = {
    intentId: ID, cluster: "solana-devnet", kind: "MERCHANT", state: "CONFIRMED", version: 7, nextAction: "WAIT",
    recipient: { walletAddress: MERCHANT, tokenAccount: address(), displayName: "Corner Coffee", source: "PAYMENT_REQUEST" },
    paymentRequest: { requestId: ID2, reference: REFERENCE, purpose: "MERCHANT", usage: "SINGLE_USE" },
    settlement: usdc, reference: address(), externalReferences: [REFERENCE],
    fundingPreferences: { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: false, maxSlippageBps: 50 },
    selectedQuoteId: ID2, customerDebit: { ...usdc, bound: "EXACT", actualAmountAtomic: "4500000" },
    feePayer: { role: "PAYBLO", address: PAYBLO },
    currentAttempt: { attemptId: ID2, attemptNumber: 1, state: "CONFIRMED", feePayerRole: "PAYBLO", independentlyBroadcastable: false,
      signature: encodeBase58(randomBytes(64)), lastValidBlockHeight: "312345678", preparedAt: AT, signedAt: AT },
    confirmation: { level: "CONFIRMED", confirmedAt: AT, finalizedAt: null }, complete: false, receiptId: ID2,
    payout: null, failure: null, createdAt: AT, updatedAt: AT, expiresAt: "2026-12-12T10:15:00.000Z",
  };

  it("validates an intent view and its safety facts", () => {
    assert.equal(parsePaymentIntentView(intent).currentAttempt?.attemptNumber, 1);
    assert.throws(() => parsePaymentIntentView({ ...intent, complete: true }), V2ValidationError, "confirmed is not complete");
    assert.throws(() => parsePaymentIntentView({ ...intent, nextAction: "PREPARE" }), V2ValidationError, "never re-prepare while confirmed");
    assert.throws(() => parsePaymentIntentView({ ...intent, receiptId: null }), V2ValidationError);
    assert.throws(() => parsePaymentIntentView({ ...intent, currentAttempt: { ...intent.currentAttempt, independentlyBroadcastable: true } }), V2ValidationError);
  });

  const zero = "0" as AtomicAmount;
  const liabilities = lamportLiabilities({ networkFeePayer: "PAYBLO", signatureFeeLamports: zero, priorityFeeLamports: zero,
    rentNonRecoverableLamports: zero, rentRecoverableLamports: zero });
  const prepared = {
    preparedTransactionId: ID2, attemptNumber: 1, intentId: ID, intentVersion: 3, quoteId: ID2, cluster: "solana-devnet",
    transaction: Buffer.from(randomBytes(300)).toString("base64"), messageSha256: "ab".repeat(32),
    feePayer: { role: "PAYBLO", address: PAYBLO },
    signers: [{ address: PAYER, role: "CUSTOMER", signedBy: "WALLET" }, { address: PAYBLO, role: "PAYBLO", signedBy: "SERVER_AT_SUBMIT" }],
    validity: { recentBlockhash: address(), lastValidBlockHeight: "312345678", estimatedExpiresAt: AT, quoteExpiresAt: AT, independentlyBroadcastable: false },
    simulation: { unitsConsumed: 18235, slot: "380001234", signaturesVerified: false },
    terms: { route: "DIRECT", fundingInput: usdc, settlement: usdc, conversion: null, feePayer: { role: "PAYBLO", address: PAYBLO },
      lamportLiabilities: liabilities, fundingLamports: "0", customerLamportsRequired: "0", paybloMaxFeeLamports: "12000",
      computeUnitLimit: 20000, computeUnitPriceMicroLamports: "100000" },
    review: { recipientWallet: MERCHANT, recipientTokenAccount: address(), settlement: usdc, customerDebit: { ...usdc, bound: "EXACT" },
      feePayer: { role: "PAYBLO", address: PAYBLO }, customerNetworkFeeLamports: "0", conversion: null, references: [address(), REFERENCE] },
  };

  it("validates a prepared transaction: the review restates the terms and Payblo signs last", () => {
    assert.equal(parsePreparedTransactionView(prepared, PAYER).signers.at(-1)?.role, "PAYBLO");
    assert.throws(() => parsePreparedTransactionView(prepared, MERCHANT), V2ValidationError, "another wallet");
    assert.throws(() => parsePreparedTransactionView({ ...prepared, signers: [...prepared.signers].reverse() }, PAYER), V2ValidationError);
    assert.throws(() => parsePreparedTransactionView({ ...prepared, review: { ...prepared.review, settlement: { ...usdc, amountAtomic: "4499999" } } }, PAYER), V2ValidationError);
    assert.throws(() => parsePreparedTransactionView({ ...prepared, simulation: { ...prepared.simulation, signaturesVerified: true } }, PAYER), V2ValidationError);
  });

  it("validates submit responses and receipts", () => {
    const signature = encodeBase58(randomBytes(64));
    assert.equal(parseSubmitResponse({ intentId: ID, preparedTransactionId: ID2, signature, state: "SIGNED", intentVersion: 4 }).state, "SIGNED");
    assert.throws(() => parseSubmitResponse({ intentId: ID, preparedTransactionId: ID2, signature, state: "PREPARED", intentVersion: 4 }), V2ValidationError);
    const receipt = {
      receiptId: ID, intentId: ID, attemptId: ID2, cluster: "solana-devnet", status: "ACTIVE", supersededBy: null, invalidation: null,
      commitment: "confirmed", signature, slot: "380001240", blockTime: AT,
      confirmation: { level: "CONFIRMED", confirmedAt: AT, finalizedAt: null }, complete: false,
      feePayer: { role: "PAYBLO", address: PAYBLO }, feeLamports: "10000", recipientWallet: MERCHANT, recipientTokenAccount: address(),
      settlement: usdc, customerDebit: { ...usdc, bound: "EXACT", actualAmountAtomic: "4500000" }, conversion: null,
      references: [address(), REFERENCE], checks: RECEIPT_CHECK_NAMES.map((name) => ({ name, passed: true })),
    };
    assert.equal(parseVerifiedReceipt(receipt).status, "ACTIVE");
    assert.throws(() => parseVerifiedReceipt({ ...receipt, complete: true }), V2ValidationError);
    assert.throws(() => parseVerifiedReceipt({ ...receipt, checks: receipt.checks.slice(1) }), V2ValidationError);
    assert.throws(() => parseVerifiedReceipt({ ...receipt, status: "INVALIDATED" }), V2ValidationError);
    assert.equal(parseVerifiedReceipt({ ...receipt, status: "INVALIDATED", invalidation: { reason: "NOT_FOUND_AT_FINALIZED", at: AT } }).status, "INVALIDATED");
  });

  it("carries structured insufficient-funds details", () => {
    const details = insufficientFundsDetails("380001200" as AtomicAmount, [
      { balance: "TOKEN", mint: USDC.mint, symbol: "USDC", decimals: 6, requiredAtomic: "4500000" as AtomicAmount, availableAtomic: "4000000" as AtomicAmount },
      { balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9, requiredAtomic: "5000" as AtomicAmount, availableAtomic: "9000" as AtomicAmount },
    ]);
    const { body } = buildApiError("INSUFFICIENT_FUNDS", "Not enough USDC", "trace-2", null, details);
    const parsed = parseApiErrorBody(JSON.parse(JSON.stringify(body)));
    assert.equal(parsed.details?.kind, "INSUFFICIENT_FUNDS");
    if (parsed.details?.kind === "INSUFFICIENT_FUNDS") {
      assert.equal(parsed.details.shortfalls.length, 1);
      assert.equal(parsed.details.shortfalls[0]!.shortfallAtomic, "500000");
    }
    assert.equal(insufficientFundsDetails("1" as AtomicAmount, []), null);
    assert.equal(parseApiErrorBody({ error: { ...body.error, details: { kind: "FUTURE_KIND" } } }).details, null);
  });
});
