import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  CLUSTER_PROFILES,
  COMPUTE_BUDGET_PROGRAM,
  Cluster,
  ERROR_CATALOGUE,
  INTENT_TRANSITIONS,
  InvalidTransitionError,
  PAYOUT_TRANSITIONS,
  REQUEST_TRANSITIONS,
  SPONSOR_USAGE_TRANSITIONS,
  SIGN_IN_STATEMENT,
  SPL_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  TRANSACTION_TRANSITIONS,
  U64_MAX,
  V2ValidationError,
  WRAPPED_SOL_MINT,
  RECEIPT_TRANSITIONS,
  RESERVATION_TRANSITIONS,
  SPONSORED_SIGNING_STEPS,
  assertAttemptTransition,
  assertQuoteInvariants,
  assertTransition,
  attemptCanStillLand,
  challengeBindsTo,
  checkSignedSimulation,
  nextActionFor,
  atomicToDecimal,
  buildApiError,
  buildSignInMessage,
  buildSolanaPayUrl,
  checkSwapBuildResponse,
  clusterOfSettlementMint,
  decimalToAtomic,
  decodeBase58,
  encodeBase58,
  evaluateSponsorship,
  intentStateAfterTransaction,
  isPaymentComplete,
  isTerminal,
  parseApiErrorBody,
  parseAtomicAmount,
  parseChallengeRequest,
  parseClientTimings,
  parseCreateContact,
  parseCreatePaymentIntent,
  parseCreatePaymentRequest,
  parseIdempotencyKey,
  parseIsoTimestamp,
  parsePrepareRequest,
  parseQuoteRequest,
  parseRenameContact,
  parseSessionRequest,
  parseSolanaAddress,
  parseSolanaPayUrl,
  parseSubmitRequest,
  parseTransactionSignature,
  parseUpdatePreferences,
  worstCaseFeeLamports,
  compareFundingCosts,
  computeFundingEconomics,
  divideRounded,
  lamportLiabilities,
  parseQuoteSet,
  percentOf,
  recommendQuote,
  valueUsdMicros,
  type AtomicAmount,
  type DecimalString,
  type FundingQuote,
  type ReferencePrice,
  type IsoTimestamp,
  type SponsorLimits,
  type SponsorRequest,
  type SolanaAddress,
  type Uuid,
} from "../src/v2/index.ts";

const DEVNET_USDC = CLUSTER_PROFILES[Cluster.DEVNET].settlementAssets[0]!;
const MAINNET_USDC = CLUSTER_PROFILES[Cluster.MAINNET].settlementAssets[0]!;

/**
 * Creates a random 32-byte account key, as the API does for references.
 *
 * Inputs: none.
 *
 * Returns:
 *   A base58 address.
 *
 * Errors: None.
 */
function randomAddress(): SolanaAddress {
  return encodeBase58(randomBytes(32)) as SolanaAddress;
}

const PAYER = randomAddress();
const MERCHANT = randomAddress();
const UUID = "0b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69";

describe("base58 and identifiers", () => {
  it("round-trips the all-zero system program key and the USDC mint", () => {
    assert.equal(encodeBase58(new Uint8Array(32)), "11111111111111111111111111111111");
    assert.equal(decodeBase58(MAINNET_USDC.mint).length, 32);
    assert.equal(encodeBase58(decodeBase58(MAINNET_USDC.mint)), MAINNET_USDC.mint);
  });

  it("rejects characters outside the alphabet", () => {
    for (const bad of ["0OIl", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt10"]) {
      assert.throws(() => parseSolanaAddress(bad, "address"), V2ValidationError);
    }
  });

  it("rejects an address with the wrong byte length or a non-canonical spelling", () => {
    assert.throws(() => parseSolanaAddress(encodeBase58(randomBytes(31)), "a"), V2ValidationError);
    assert.throws(() => parseSolanaAddress(encodeBase58(randomBytes(33)), "a"), V2ValidationError);
    assert.throws(() => parseSolanaAddress(`1${MAINNET_USDC.mint}`, "a"), V2ValidationError);
    assert.throws(() => parseSolanaAddress(123, "a"), V2ValidationError);
  });

  it("accepts only 64-byte signatures", () => {
    const signature = encodeBase58(randomBytes(64));
    assert.equal(parseTransactionSignature(signature, "s"), signature);
    assert.throws(() => parseTransactionSignature(encodeBase58(randomBytes(32)), "s"), V2ValidationError);
  });

  it("requires a well-formed idempotency key", () => {
    assert.equal(parseIdempotencyKey("intent-2026-12-12-abcdef"), "intent-2026-12-12-abcdef");
    for (const bad of [undefined, "short", "has space in it 1234", "x".repeat(129)]) {
      assert.throws(() => parseIdempotencyKey(bad), V2ValidationError);
    }
  });

  it("accepts only canonical millisecond UTC timestamps", () => {
    assert.equal(parseIsoTimestamp("2026-12-12T10:00:00.000Z", "t"), "2026-12-12T10:00:00.000Z");
    for (const bad of ["2026-12-12T10:00:00Z", "2026-02-30T10:00:00.000Z", "2026-12-12 10:00:00.000Z"]) {
      assert.throws(() => parseIsoTimestamp(bad, "t"), V2ValidationError);
    }
  });
});

describe("atomic amounts", () => {
  it("accepts canonical integer strings up to u64", () => {
    assert.equal(parseAtomicAmount("1", "a"), "1");
    assert.equal(parseAtomicAmount(U64_MAX.toString(), "a"), U64_MAX.toString());
    assert.equal(parseAtomicAmount("0", "a", { allowZero: true }), "0");
  });

  it("rejects numbers, signs, fractions, exponents, leading zeros, zero and overflow", () => {
    for (const bad of [1, 1.5, "01", "-1", "+1", "1.0", "1e6", " 1", "0", (U64_MAX + 1n).toString(), ""]) {
      assert.throws(() => parseAtomicAmount(bad, "a"), V2ValidationError, `accepted ${String(bad)}`);
    }
  });

  it("converts decimal display amounts exactly, without floating point", () => {
    assert.equal(decimalToAtomic("1.5", 6, "a"), "1500000");
    assert.equal(decimalToAtomic("0.000001", 6, "a"), "1");
    assert.equal(decimalToAtomic("0.1", 6, "a"), "100000");
    assert.equal(decimalToAtomic("18446744073709.551615", 6, "a"), U64_MAX.toString());
    assert.equal(atomicToDecimal("1500000" as AtomicAmount, 6), "1.5");
    assert.equal(atomicToDecimal("1" as AtomicAmount, 6), "0.000001");
    assert.equal(atomicToDecimal("1000000" as AtomicAmount, 6), "1");
    assert.equal(atomicToDecimal("100" as AtomicAmount, 0), "100");
  });

  it("rejects decimal amounts that are too precise, malformed or zero", () => {
    for (const bad of ["1.0000001", ".5", "5.", "1e3", "-1", "0", "0.000000", "01.5", "1,5"]) {
      assert.throws(() => decimalToAtomic(bad, 6, "a"), V2ValidationError, `accepted ${bad}`);
    }
  });
});

describe("cluster isolation", () => {
  it("records the genesis hashes and keeps settlement mints distinct per cluster", () => {
    assert.equal(CLUSTER_PROFILES[Cluster.MAINNET].genesisHash, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    assert.equal(CLUSTER_PROFILES[Cluster.DEVNET].genesisHash, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    assert.notEqual(DEVNET_USDC.mint, MAINNET_USDC.mint);
    assert.equal(clusterOfSettlementMint(DEVNET_USDC.mint), Cluster.DEVNET);
    assert.equal(clusterOfSettlementMint(MAINNET_USDC.mint), Cluster.MAINNET);
    assert.equal(clusterOfSettlementMint(randomAddress()), null);
    assert.equal(CLUSTER_PROFILES[Cluster.DEVNET].realFunds, false);
  });

  it("rejects a mainnet mint in a devnet payment request and intent", () => {
    assert.throws(
      () => parseCreatePaymentRequest({
        cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED",
        amountAtomic: "1000000", mint: MAINNET_USDC.mint, label: "Shop", expiresInSeconds: 600,
      }),
      V2ValidationError,
    );
    assert.throws(
      () => parseCreatePaymentIntent({
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: MAINNET_USDC.mint, amountAtomic: "1" },
      }),
      V2ValidationError,
    );
  });

  it("rejects an unknown cluster name", () => {
    assert.throws(() => parseChallengeRequest({ cluster: "solana-testnet", walletAddress: PAYER }), V2ValidationError);
    assert.throws(() => parseChallengeRequest({ cluster: "mainnet-beta", walletAddress: PAYER }), V2ValidationError);
  });
});

describe("Solana Pay transfer requests", () => {
  const reference = randomAddress();

  it("builds a URL that parses back to the same exact terms", () => {
    const url = buildSolanaPayUrl({
      recipientWallet: MERCHANT, asset: MAINNET_USDC, amountAtomic: "12500000" as AtomicAmount,
      reference, label: "Café Nord & Co", message: "Order 1042",
    });
    assert.equal(
      url,
      `solana:${MERCHANT}?amount=12.5&spl-token=${MAINNET_USDC.mint}&reference=${reference}` +
        "&label=Caf%C3%A9%20Nord%20%26%20Co&message=Order%201042",
    );
    const parsed = parseSolanaPayUrl(url);
    assert.deepEqual(parsed, {
      recipient: MERCHANT, cluster: Cluster.MAINNET, asset: MAINNET_USDC, amountAtomic: "12500000",
      references: [reference], label: "Café Nord & Co", message: "Order 1042",
    });
  });

  it("omits the amount for a payer-entered request", () => {
    const url = buildSolanaPayUrl({
      recipientWallet: MERCHANT, asset: DEVNET_USDC, amountAtomic: null, reference, label: "Stall", message: null,
    });
    const parsed = parseSolanaPayUrl(url);
    assert.equal(parsed.amountAtomic, null);
    assert.equal(parsed.cluster, Cluster.DEVNET);
  });

  it("derives the cluster from the mint, because the URL carries none", () => {
    assert.equal(parseSolanaPayUrl(`solana:${MERCHANT}?spl-token=${DEVNET_USDC.mint}&amount=1`).cluster, Cluster.DEVNET);
    assert.equal(parseSolanaPayUrl(`solana:${MERCHANT}?spl-token=${MAINNET_USDC.mint}&amount=1`).cluster, Cluster.MAINNET);
  });

  it("refuses requests it cannot pay exactly as written", () => {
    const cases: Record<string, string> = {
      transactionRequest: "solana:https%3A%2F%2Fexample.com%2Fpay",
      plainTransactionRequest: "solana:https://example.com/pay",
      nativeSol: `solana:${MERCHANT}?amount=1`,
      unknownMint: `solana:${MERCHANT}?amount=1&spl-token=${randomAddress()}`,
      memo: `solana:${MERCHANT}?amount=1&spl-token=${MAINNET_USDC.mint}&memo=hello`,
      unknownParameter: `solana:${MERCHANT}?amount=1&spl-token=${MAINNET_USDC.mint}&redirect=x`,
      repeatedAmount: `solana:${MERCHANT}?amount=1&amount=2&spl-token=${MAINNET_USDC.mint}`,
      tooPrecise: `solana:${MERCHANT}?amount=0.0000001&spl-token=${MAINNET_USDC.mint}`,
      exponent: `solana:${MERCHANT}?amount=1e2&spl-token=${MAINNET_USDC.mint}`,
      negative: `solana:${MERCHANT}?amount=-1&spl-token=${MAINNET_USDC.mint}`,
      badRecipient: `solana:notanaddress?amount=1&spl-token=${MAINNET_USDC.mint}`,
      duplicateReference: `solana:${MERCHANT}?spl-token=${MAINNET_USDC.mint}&reference=${reference}&reference=${reference}`,
      wrongScheme: `ethereum:${MERCHANT}`,
      controlCharacterLabel: `solana:${MERCHANT}?spl-token=${MAINNET_USDC.mint}&label=a%0Ab`,
      bidiLabel: `solana:${MERCHANT}?spl-token=${MAINNET_USDC.mint}&label=a%E2%80%AEb`,
    };
    for (const [name, url] of Object.entries(cases)) {
      assert.throws(() => parseSolanaPayUrl(url), V2ValidationError, name);
    }
  });
});

describe("payment requests", () => {
  const base = {
    cluster: "solana-mainnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED",
    amountAtomic: "2500000", mint: MAINNET_USDC.mint, label: "Coffee cart", expiresInSeconds: 900,
  };

  it("accepts a dynamic fixed-amount request and a static payer-entered request", () => {
    assert.equal(parseCreatePaymentRequest(base).amountAtomic, "2500000");
    const reusable = parseCreatePaymentRequest({
      ...base, usage: "REUSABLE", amountMode: "PAYER_ENTERED", amountAtomic: null, expiresInSeconds: null,
    });
    assert.equal(reusable.amountAtomic, null);
    assert.equal(reusable.expiresInSeconds, null);
  });

  it("enforces the usage, amount and expiry rules", () => {
    const bad = {
      singleUsePayerEntered: { ...base, amountMode: "PAYER_ENTERED", amountAtomic: null },
      singleUseNoExpiry: { ...base, expiresInSeconds: null },
      singleUseTooLong: { ...base, expiresInSeconds: 86_401 },
      fixedWithoutAmount: { ...base, amountAtomic: null },
      payerEnteredWithAmount: { ...base, usage: "REUSABLE", amountMode: "PAYER_ENTERED" },
      floatAmount: { ...base, amountAtomic: 2.5 },
      recipientField: { ...base, recipientWallet: MERCHANT },
      emptyLabel: { ...base, label: "" },
      expiryTooShort: { ...base, expiresInSeconds: 5 },
    };
    for (const [name, body] of Object.entries(bad)) {
      assert.throws(() => parseCreatePaymentRequest(body), V2ValidationError, name);
    }
  });
});

describe("payment intents", () => {
  it("accepts a merchant payment from a request reference without restating the amount", () => {
    const intent = parseCreatePaymentIntent({
      cluster: "solana-mainnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: randomAddress() },
    });
    assert.equal(intent.recipientAmount, null);
    assert.equal(intent.fundingPreferences, null);
  });

  it("accepts a peer payment with funding preferences", () => {
    const intent = parseCreatePaymentIntent({
      cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
      recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "5000000" },
      fundingPreferences: {
        eligibleFundingMints: [DEVNET_USDC.mint], preferredFundingMint: DEVNET_USDC.mint,
        allowConversion: false, maxSlippageBps: 50,
      },
      note: "Dinner",
    });
    assert.equal(intent.recipientAmount?.kind, "TOKEN");
    assert.equal(intent.fundingPreferences?.maxSlippageBps, 50);
  });

  it("accepts a remittance only with a fiat amount and a beneficiary", () => {
    const intent = parseCreatePaymentIntent({
      cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "FIAT_BENEFICIARY", beneficiaryId: UUID },
      recipientAmount: { kind: "FIAT", currency: "INR", amountMinor: "100000" },
    });
    assert.equal(intent.recipientAmount?.kind, "FIAT");
  });

  it("rejects mismatched kinds, sources, amounts and preferences", () => {
    const bad: Record<string, unknown> = {
      merchantToWallet: {
        cluster: "solana-mainnet", kind: "MERCHANT", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: MAINNET_USDC.mint, amountAtomic: "1" },
      },
      walletWithoutAmount: { cluster: "solana-mainnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT } },
      remittanceTokenAmount: {
        cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "FIAT_BENEFICIARY", beneficiaryId: UUID },
        recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "1" },
      },
      p2pFiatAmount: {
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "FIAT", currency: "INR", amountMinor: "1" },
      },
      extraFieldInSource: {
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT, reference: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "1" },
      },
      maxDebitSmuggled: {
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "1" }, maxDebitAtomic: "999",
      },
      slippageTooHigh: {
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "1" },
        fundingPreferences: { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 301 },
      },
      preferredNotEligible: {
        cluster: "solana-devnet", kind: "P2P", recipient: { type: "WALLET", walletAddress: MERCHANT },
        recipientAmount: { kind: "TOKEN", mint: DEVNET_USDC.mint, amountAtomic: "1" },
        fundingPreferences: {
          eligibleFundingMints: [DEVNET_USDC.mint], preferredFundingMint: randomAddress(), allowConversion: true, maxSlippageBps: 50,
        },
      },
      arrayBody: [],
    };
    for (const [name, body] of Object.entries(bad)) {
      assert.throws(() => parseCreatePaymentIntent(body), V2ValidationError, name);
    }
  });
});

describe("wallet sign-in", () => {
  const fields = {
    domain: "pay.example.com", uri: "https://pay.example.com", walletAddress: PAYER, cluster: Cluster.MAINNET,
    nonce: "a".repeat(32), issuedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp,
    expiresAt: "2026-12-12T10:05:00.000Z" as IsoTimestamp, challengeId: UUID as Uuid,
  };

  it("builds a domain-bound message that states it does not approve payments", () => {
    const message = buildSignInMessage(fields);
    assert.equal(message.split("\n")[0], "pay.example.com wants you to sign in with your Solana account:");
    assert.ok(message.includes(SIGN_IN_STATEMENT));
    assert.ok(message.split("\n").includes("Chain ID: solana:mainnet"));
    assert.ok(message.includes(`Nonce: ${"a".repeat(32)}`));
    assert.ok(message.includes(`Request ID: ${UUID}`));
  });

  it("refuses a URI that is not https on the configured domain, or a weak nonce", () => {
    assert.throws(() => buildSignInMessage({ ...fields, uri: "https://evil.example.com" }), V2ValidationError);
    assert.throws(() => buildSignInMessage({ ...fields, uri: "http://pay.example.com" }), V2ValidationError);
    assert.throws(() => buildSignInMessage({ ...fields, nonce: "1234" }), V2ValidationError);
  });

  it("parses challenge and session requests strictly", () => {
    const signature = encodeBase58(randomBytes(64));
    const body = { challengeId: UUID, cluster: "solana-devnet", walletAddress: PAYER, signature };
    assert.equal(parseSessionRequest(body).signature, signature);
    assert.throws(() => parseSessionRequest({ ...body, message: "x" }), V2ValidationError);
    assert.throws(() => parseSessionRequest({ ...body, challengeId: UUID.toUpperCase() }), V2ValidationError);
    assert.throws(() => parseSessionRequest({ challengeId: UUID, walletAddress: PAYER, signature }), V2ValidationError, "cluster is required");
  });
});

describe("quotes", () => {
  const now = new Date("2026-12-12T10:00:00.000Z");
  const usdc = { mint: MAINNET_USDC.mint, symbol: "USDC", decimals: 6 };
  const zero = "0" as AtomicAmount;
  const prices = {
    usdc: { source: "coingecko", assetKey: "usd-coin", mint: MAINNET_USDC.mint, usdPrice: "0.999884" as DecimalString,
      observedAt: "2026-12-12T09:59:30.000Z" as IsoTimestamp, fetchedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp, stale: false } as ReferencePrice,
    sol: { source: "coingecko", assetKey: "solana", mint: WRAPPED_SOL_MINT, usdPrice: "57.5" as DecimalString,
      observedAt: "2026-12-12T09:59:30.000Z" as IsoTimestamp, fetchedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp, stale: false } as ReferencePrice,
  };
  const paybloLiabilities = lamportLiabilities({
    networkFeePayer: "PAYBLO", signatureFeeLamports: zero, priorityFeeLamports: zero,
    rentNonRecoverableLamports: zero, rentRecoverableLamports: zero,
  });
  const customerLiabilities = lamportLiabilities({
    networkFeePayer: "CUSTOMER", signatureFeeLamports: "5000" as AtomicAmount, priorityFeeLamports: "10000" as AtomicAmount,
    rentNonRecoverableLamports: zero, rentRecoverableLamports: "2039280" as AtomicAmount,
  });
  const direct: FundingQuote = {
    quoteId: UUID as Uuid, intentId: UUID as Uuid, cluster: Cluster.MAINNET, route: "DIRECT",
    availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
    customerDebit: { ...usdc, amountAtomic: "1000000" as AtomicAmount },
    settlement: { ...usdc, amountAtomic: "1000000" as AtomicAmount },
    fees: {
      feePayer: "PAYBLO", lamportLiabilities: paybloLiabilities, fundingLamports: zero,
      customerLamportsRequired: zero, paybloMaxFeeLamports: "12000" as AtomicAmount, serviceFeeAtomic: zero,
    },
    conversion: null,
    economics: computeFundingEconomics({
      settlementDecimals: 6, paymentAtomic: "1000000" as AtomicAmount,
      funding: { decimals: 6, principalAtomic: "1000000" as AtomicAmount, price: prices.usdc, assetKey: "usd-coin" },
      settlementPrice: prices.usdc, settlementAssetKey: "usd-coin", solPrice: null,
      lamportLiabilities: paybloLiabilities, conversion: null, embeddedFees: [],
    }),
    createdAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp, expiresAt: "2026-12-12T10:02:00.000Z" as IsoTimestamp,
  };
  const conversionTerms = {
    provider: "jupiter", api: "swap/v2/build", swapMode: "EXACT_IN",
    inputMint: WRAPPED_SOL_MINT, inputAtomic: "17500000" as AtomicAmount, outputMint: MAINNET_USDC.mint,
    expectedOutputAtomic: "1004000" as AtomicAmount, minimumOutputAtomic: "1000500" as AtomicAmount,
    paymentAtomic: "1000000" as AtomicAmount,
    expectedSurplusAtomic: "4000" as AtomicAmount, minimumSurplusAtomic: "500" as AtomicAmount,
    surplusRecipient: "CUSTOMER", slippageBps: 50, priceImpactPct: "0.0002" as DecimalString, routeLabels: ["Meteora DLMM"],
    providerContextSlot: "380001200" as AtomicAmount, fetchedAt: "2026-12-12T10:00:00.000Z" as IsoTimestamp,
    minimumOutputEnforcement: "VERIFIED_IN_TRANSACTION",
  } as const;
  const conversion: FundingQuote = {
    ...direct,
    quoteId: "1b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69" as Uuid,
    route: "JUPITER_V2_EXACT_IN",
    customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: "17500000" as AtomicAmount },
    fees: {
      feePayer: "CUSTOMER", lamportLiabilities: customerLiabilities, fundingLamports: "17500000" as AtomicAmount,
      customerLamportsRequired: (17_500_000n + BigInt(customerLiabilities.totalLamports)).toString() as AtomicAmount,
      paybloMaxFeeLamports: zero, serviceFeeAtomic: zero,
    },
    conversion: { ...conversionTerms, routeLabels: [...conversionTerms.routeLabels] },
    economics: computeFundingEconomics({
      settlementDecimals: 6, paymentAtomic: "1000000" as AtomicAmount,
      funding: { decimals: 9, principalAtomic: "17500000" as AtomicAmount, price: prices.sol, assetKey: "solana" },
      settlementPrice: prices.usdc, settlementAssetKey: "usd-coin", solPrice: prices.sol,
      lamportLiabilities: customerLiabilities,
      conversion: { expectedOutputAtomic: "1004000" as AtomicAmount, minimumOutputAtomic: "1000500" as AtomicAmount },
      embeddedFees: [{ label: "Meteora DLMM", mint: WRAPPED_SOL_MINT, amountAtomic: "8750" as AtomicAmount, includedInOutput: true }],
    }),
    expiresAt: "2026-12-12T10:00:30.000Z" as IsoTimestamp,
  };
  const unavailable: FundingQuote = {
    ...direct,
    quoteId: "2b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69" as Uuid,
    availability: "UNAVAILABLE", unavailableReason: "INSUFFICIENT_BALANCE",
    shortfalls: [{ balance: "TOKEN", mint: MAINNET_USDC.mint, symbol: "USDC", decimals: 6,
      requiredAtomic: "1000000" as AtomicAmount, availableAtomic: "400000" as AtomicAmount, shortfallAtomic: "600000" as AtomicAmount }],
    customerDebit: { ...usdc, amountAtomic: null }, fees: null, conversion: null, economics: null, expiresAt: null,
  };

  it("accepts a Payblo-paid direct quote, a customer-paid conversion and an unavailable option", () => {
    assertQuoteInvariants(direct, "1000000" as AtomicAmount, now);
    assertQuoteInvariants(conversion, "1000000" as AtomicAmount, now);
    assertQuoteInvariants(unavailable, "1000000" as AtomicAmount, now);
  });

  it("rejects quotes that underpay, lack an exact debit, are expired, or price an unavailable option", () => {
    const bad: Record<string, FundingQuote> = {
      underpays: { ...direct, settlement: { ...direct.settlement, amountAtomic: "999999" as AtomicAmount } },
      expired: { ...direct, expiresAt: "2026-12-12T09:59:59.999Z" as IsoTimestamp },
      directDebitsMore: { ...direct, customerDebit: { ...direct.customerDebit, amountAtomic: "1000001" as AtomicAmount } },
      directInOtherMint: { ...direct, customerDebit: { ...direct.customerDebit, mint: WRAPPED_SOL_MINT } },
      availableWithoutDebit: { ...direct, customerDebit: { ...direct.customerDebit, amountAtomic: null } },
      availableWithoutEconomics: { ...direct, economics: null },
      unavailableWithoutReason: { ...unavailable, unavailableReason: null },
      unavailableWithFees: { ...unavailable, fees: direct.fees },
      unavailableWithExpiry: { ...unavailable, expiresAt: direct.expiresAt },
      shortfallWithoutDetail: { ...unavailable, shortfalls: null },
      availableWithReason: { ...direct, unavailableReason: "NO_ROUTE" },
      serviceFee: { ...direct, fees: { ...direct.fees!, serviceFeeAtomic: "1" as AtomicAmount } },
    };
    for (const [name, quote] of Object.entries(bad)) {
      assert.throws(() => assertQuoteInvariants(quote, "1000000" as AtomicAmount, now), V2ValidationError, name);
    }
  });

  it("keeps Payblo's fee payer to direct payments into existing accounts", () => {
    const bad: Record<string, FundingQuote> = {
      sponsoredConversion: { ...conversion, fees: { ...conversion.fees!, feePayer: "PAYBLO" } },
      sponsoredRent: { ...direct, fees: { ...direct.fees!, lamportLiabilities: { ...paybloLiabilities, rentRecoverableLamports: "754475" as AtomicAmount, totalLamports: "754475" as AtomicAmount }, customerLamportsRequired: "754475" as AtomicAmount } },
      wrongTotal: { ...conversion, fees: { ...conversion.fees!, customerLamportsRequired: "17515000" as AtomicAmount } },
      customerPaidWithPaybloFee: { ...conversion, fees: { ...conversion.fees!, paybloMaxFeeLamports: "5000" as AtomicAmount } },
    };
    for (const [name, quote] of Object.entries(bad)) {
      assert.throws(() => assertQuoteInvariants(quote, "1000000" as AtomicAmount, now), V2ValidationError, name);
    }
  });

  it("requires a conversion's verified guaranteed output to cover the payment and its surplus to be the customer's", () => {
    const terms = conversion.conversion!;
    const bad: Record<string, FundingQuote> = {
      minimumBelowPayment: { ...conversion, conversion: { ...terms, minimumOutputAtomic: "999999" as AtomicAmount, minimumSurplusAtomic: "0" as AtomicAmount } },
      expectedBelowMinimum: { ...conversion, conversion: { ...terms, expectedOutputAtomic: "1000000" as AtomicAmount, expectedSurplusAtomic: "0" as AtomicAmount } },
      wrongSurplus: { ...conversion, conversion: { ...terms, expectedSurplusAtomic: "1" as AtomicAmount } },
      inputIsNotDebit: { ...conversion, conversion: { ...terms, inputAtomic: "17500001" as AtomicAmount } },
      unqualified: { ...conversion, conversion: { ...terms, minimumOutputEnforcement: "NOT_QUALIFIED" } },
      missingTerms: { ...conversion, conversion: null },
      sameMint: { ...conversion, customerDebit: { ...direct.customerDebit } },
      slippageTooHigh: { ...conversion, conversion: { ...terms, slippageBps: 301 } },
      solPrincipalHidden: { ...conversion, fees: { ...conversion.fees!, fundingLamports: zero, customerLamportsRequired: customerLiabilities.totalLamports } },
    };
    for (const [name, quote] of Object.entries(bad)) {
      assert.throws(() => assertQuoteInvariants(quote, "1000000" as AtomicAmount, now), V2ValidationError, name);
    }
  });

  it("computes comparable costs without double counting or treating recoverable rent as a cost", () => {
    const d = direct.economics!;
    const c = conversion.economics!;
    assert.equal(d.status, "AVAILABLE");
    assert.equal(c.status, "AVAILABLE");
    if (d.status !== "AVAILABLE" || c.status !== "AVAILABLE") return;
    // 1 USDC at 0.999884 = 999884 micro-USD; Payblo pays the fee, so nothing else.
    assert.equal(d.expectedCostUsdMicros, "999884");
    assert.equal(d.conservativeCostUsdMicros, "999884");
    // 0.0175 SOL at 57.5 = 1006250; fees 15000 lamports = 862.5 -> 862 (half even) / 863 (ceil);
    // surplus 4000 USDC atomic = 3999.536 -> 4000 (half even); minimum 500 -> 499.942 -> 499 (floor).
    assert.equal(c.principal.usdMicros, "1006250");
    assert.equal(c.additionalCosts.expectedUsdMicros, "862");
    assert.equal(c.additionalCosts.conservativeUsdMicros, "863");
    assert.equal(c.retainedSurplus.expected.usdMicros, "4000");
    assert.equal(c.retainedSurplus.minimum.usdMicros, "499");
    assert.equal(c.expectedCostUsdMicros, String(1006250 + 862 - 4000));
    assert.equal(c.conservativeCostUsdMicros, String(1006250 + 863 - 499));
    // The 2039280-lamport token account deposit is recoverable: reported, not costed.
    assert.equal(c.recoverableDeposit.amountAtomic, "2039280");
    assert.equal(c.embeddedFees[0]!.includedInOutput, true);

    const comparison = compareFundingCosts([{ quoteId: direct.quoteId, economics: d }, { quoteId: conversion.quoteId, economics: c }]);
    assert.equal(comparison.status, "AVAILABLE");
    if (comparison.status !== "AVAILABLE") return;
    assert.equal(comparison.lowestExpectedCostQuoteId, direct.quoteId);
    const conversionEntry = comparison.entries[1]!;
    assert.equal(conversionEntry.expectedDifferenceUsdMicros, String(1006250 + 862 - 4000 - 999884));
    assert.equal(conversionEntry.expectedDifferencePct, "0.3228");
    assert.equal(conversionEntry.lowerCostAlternativeQuoteId, direct.quoteId);
    assert.equal(comparison.entries[0]!.lowerCostAlternativeQuoteId, null);

    const recommendation = recommendQuote([direct, conversion], comparison,
      { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 50 });
    assert.equal(recommendation.quoteId, direct.quoteId);
    assert.deepEqual(recommendation.reasons, ["LOWEST_CONSERVATIVE_COST", "NETWORK_FEE_COVERED_BY_PAYBLO"]);

    // M6.6: given the time, an expired quote is never recommended, however cheap; without it, the rule is unchanged.
    const prefsAll = { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 50 };
    const expiredDirect = { ...direct, expiresAt: "2026-01-01T00:00:00.000Z" as never };
    const at = new Date("2026-06-01T00:00:00.000Z");
    const freshConversion = { ...conversion, expiresAt: "2026-12-31T00:00:00.000Z" as never };
    assert.equal(recommendQuote([expiredDirect, freshConversion], comparison, prefsAll, at).quoteId, conversion.quoteId);
    assert.equal(recommendQuote([expiredDirect, freshConversion], comparison, prefsAll).quoteId, direct.quoteId);
    assert.equal(recommendQuote([expiredDirect], comparison, prefsAll, at).mode, "NONE");
  });

  it("reports an explicit unavailable comparison when reference data is missing or stale", () => {
    const stale = computeFundingEconomics({
      settlementDecimals: 6, paymentAtomic: "1000000" as AtomicAmount,
      funding: { decimals: 9, principalAtomic: "17500000" as AtomicAmount, price: { ...prices.sol, stale: true }, assetKey: "solana" },
      settlementPrice: prices.usdc, settlementAssetKey: "usd-coin", solPrice: { ...prices.sol, stale: true },
      lamportLiabilities: customerLiabilities, conversion: { expectedOutputAtomic: "1004000" as AtomicAmount, minimumOutputAtomic: "1000500" as AtomicAmount },
      embeddedFees: [],
    });
    assert.deepEqual(stale, { status: "UNAVAILABLE", reason: "PRICE_STALE", assetKeys: ["solana"] });
    const missing = computeFundingEconomics({
      settlementDecimals: 6, paymentAtomic: "1000000" as AtomicAmount,
      funding: { decimals: 6, principalAtomic: "1000000" as AtomicAmount, price: null, assetKey: "usd-coin" },
      settlementPrice: null, settlementAssetKey: "usd-coin", solPrice: null, lamportLiabilities: paybloLiabilities, conversion: null, embeddedFees: [],
    });
    assert.deepEqual(missing, { status: "UNAVAILABLE", reason: "PRICE_UNAVAILABLE", assetKeys: ["usd-coin"] });
    const comparison = compareFundingCosts([{ quoteId: direct.quoteId, economics: direct.economics! }, { quoteId: conversion.quoteId, economics: stale }]);
    assert.deepEqual(comparison, { status: "UNAVAILABLE", reason: "MARKET_DATA_UNAVAILABLE", quoteIdsWithoutData: [conversion.quoteId] });
    assert.deepEqual(compareFundingCosts([{ quoteId: direct.quoteId, economics: direct.economics! }]),
      { status: "UNAVAILABLE", reason: "FEWER_THAN_TWO_OPTIONS", quoteIdsWithoutData: [] });
    const recommendation = recommendQuote([direct, { ...conversion, economics: stale }], comparison,
      { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 50 });
    assert.deepEqual(recommendation.reasons, ["NO_CONVERSION_NEEDED", "COST_COMPARISON_UNAVAILABLE", "NETWORK_FEE_COVERED_BY_PAYBLO"]);
    assert.equal(recommendQuote([unavailable], comparison, { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: false, maxSlippageBps: 50 }).mode, "NONE");
  });

  it("rounds exactly and deterministically", () => {
    assert.equal(divideRounded(5n, 2n, "HALF_EVEN"), 2n);
    assert.equal(divideRounded(7n, 2n, "HALF_EVEN"), 4n);
    assert.equal(divideRounded(-5n, 2n, "HALF_EVEN"), -2n);
    assert.equal(divideRounded(-5n, 2n, "FLOOR"), -3n);
    assert.equal(divideRounded(5n, 2n, "CEIL"), 3n);
    assert.equal(valueUsdMicros(1n, 6, "1" as DecimalString, "HALF_EVEN"), 1n);
    assert.equal(percentOf(1n, 3n), "33.3333");
    assert.equal(percentOf(0n, 3n), "0");
    assert.equal(percentOf(1n, 0n), null);
  });

  it("validates a whole quote set, its comparison and its recommendation", () => {
    const comparison = compareFundingCosts([{ quoteId: direct.quoteId, economics: direct.economics! }, { quoteId: conversion.quoteId, economics: conversion.economics! }]);
    const set = {
      intentId: UUID, intentVersion: 3, quotes: [direct, conversion, unavailable], comparison,
      recommendation: recommendQuote([direct, conversion, unavailable], comparison,
        { eligibleFundingMints: [], preferredFundingMint: null, allowConversion: true, maxSlippageBps: 50 }),
      market: [prices.usdc, prices.sol], generatedAt: "2026-12-12T10:00:00.100Z", futureField: { ignored: true },
    };
    const json = JSON.parse(JSON.stringify(set));
    assert.equal(parseQuoteSet(json).quotes.length, 3);
    // P0-4 intelligence: optional (older servers omit it), validated when present.
    assert.equal(parseQuoteSet(json).intelligence, undefined);
    const intelligence = { source: "ADVISOR_AGREED", advisor: "CONSULTED", fallbackReason: null, model: "jev-1.14.0", latencyMs: 120, preferenceApplied: false, borrowingExcluded: true, marketStale: false };
    assert.deepEqual(parseQuoteSet({ ...json, intelligence }).intelligence, intelligence);
    assert.throws(() => parseQuoteSet({ ...json, intelligence: { ...intelligence, borrowingExcluded: false } }), V2ValidationError);
    assert.throws(() => parseQuoteSet({ ...json, intelligence: { ...intelligence, source: "MODEL_DECIDED" } }), V2ValidationError);
    assert.throws(() => parseQuoteSet({ ...json, recommendation: { ...json.recommendation, quoteId: unavailable.quoteId } }), V2ValidationError);
    const tampered = JSON.parse(JSON.stringify(set));
    tampered.quotes[1].economics.expectedCostUsdMicros = "1";
    assert.throws(() => parseQuoteSet(tampered), V2ValidationError);
    const omitted = JSON.parse(JSON.stringify(set));
    delete omitted.quotes[2].expiresAt;
    assert.throws(() => parseQuoteSet(omitted), V2ValidationError, "a null field may not be omitted from a response");
  });

  it("never trusts a swap build response to have honoured the request", () => {
    const expected = {
      inputMint: WRAPPED_SOL_MINT, outputMint: MAINNET_USDC.mint,
      inAmountAtomic: "20000000" as AtomicAmount, paymentAmountAtomic: "1150000" as AtomicAmount,
    };
    const response = {
      inputMint: WRAPPED_SOL_MINT, outputMint: MAINNET_USDC.mint, inAmount: "20000000",
      outAmount: "1159181", otherAmountThreshold: "1153386", swapMode: "ExactIn",
    };
    assert.deepEqual(checkSwapBuildResponse(response, expected), {
      inAmountAtomic: "20000000", expectedOutputAtomic: "1159181", minimumOutputAtomic: "1153386",
    });
    const bad: Record<string, unknown> = {
      // Observed live: ExactOut requested, ExactIn returned with the amount used as input.
      silentlyExactIn: { ...response, inAmount: "1150000", outAmount: "66650", otherAmountThreshold: "66317" },
      exactOutMode: { ...response, swapMode: "ExactOut" },
      otherInput: { ...response, inputMint: randomAddress() },
      minimumBelowPayment: { ...response, otherAmountThreshold: "1149999" },
      minimumAboveExpected: { ...response, otherAmountThreshold: "1159182" },
      numericAmount: { ...response, inAmount: 20000000 },
      notAnObject: [],
    };
    for (const [name, body] of Object.entries(bad)) {
      assert.throws(() => checkSwapBuildResponse(body, expected), V2ValidationError, name);
    }
  });

  it("parses an empty quote request and rejects an empty mint list", () => {
    assert.deepEqual(parseQuoteRequest({}), { fundingMints: null });
    assert.throws(() => parseQuoteRequest({ fundingMints: [] }), V2ValidationError);
    assert.throws(() => parseQuoteRequest({ fundingMints: [DEVNET_USDC.mint, DEVNET_USDC.mint] }), V2ValidationError);
  });
});

describe("Payblo fee-payer policy", () => {
  const limits: SponsorLimits = {
    maxFeeLamportsPerTransaction: 25_000n, maxComputeUnitLimit: 40_000, maxComputeUnitPriceMicroLamports: 500_000n,
    maxSponsoredPerWalletPerHour: 5, maxSponsoredPerWalletPerDay: 20,
  };
  const request: SponsorRequest = {
    route: "DIRECT", debitMint: MAINNET_USDC.mint, settlementMint: MAINNET_USDC.mint, signatureCount: 2,
    feePayerIsPayblo: true, programIds: [COMPUTE_BUDGET_PROGRAM, SPL_TOKEN_PROGRAM], instructionCount: 3,
    feePayerUsedElsewhere: false, usesLookupTables: false, recipientTokenAccountExists: true,
    computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 100_000n, walletSponsoredLastHour: 0,
    walletSponsoredLastDay: 0, budget: { limitLamports: 10_000_000n, reservedLamports: 0n, spentLamports: 0n, disabled: false },
  };

  it("computes the worst-case fee exactly, rounding the priority fee up", () => {
    assert.equal(worstCaseFeeLamports(2, 20_000, 100_000n), 12_000n);
    assert.equal(worstCaseFeeLamports(2, 1, 1n), 10_001n);
    assert.equal(worstCaseFeeLamports(1, 0, 0n), 5_000n);
    assert.throws(() => worstCaseFeeLamports(-1, 0, 0n), RangeError);
  });

  it("sponsors a direct USDC transfer to an existing account within every limit", () => {
    assert.deepEqual(evaluateSponsorship(request, limits), { eligible: true, reserveLamports: 12_000n });
  });

  it("refuses everything outside the initial scope or limits", () => {
    const cases: [string, Partial<SponsorRequest>][] = [
      ["ROUTE_NOT_SPONSORED", { route: "JUPITER_V2_EXACT_IN" }],
      ["ASSET_NOT_SPONSORED", { debitMint: WRAPPED_SOL_MINT }],
      ["FEE_PAYER_NOT_PAYBLO", { feePayerIsPayblo: false }],
      ["UNEXPECTED_SIGNERS", { signatureCount: 3 }],
      ["PROGRAM_NOT_ALLOWED", { programIds: [SPL_TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM] }],
      ["PROGRAM_NOT_ALLOWED", { programIds: [SPL_TOKEN_PROGRAM, SYSTEM_PROGRAM] }],
      ["TOO_MANY_INSTRUCTIONS", { instructionCount: 4 }],
      ["FEE_PAYER_MISUSED", { feePayerUsedElsewhere: true }],
      ["LOOKUP_TABLES_NOT_ALLOWED", { usesLookupTables: true }],
      ["RECIPIENT_ACCOUNT_MISSING", { recipientTokenAccountExists: false }],
      ["COMPUTE_LIMIT_EXCEEDED", { computeUnitLimit: 40_001 }],
      ["PRIORITY_PRICE_EXCEEDED", { computeUnitPriceMicroLamports: 500_001n }],
      ["FEE_CAP_EXCEEDED", { computeUnitLimit: 40_000, computeUnitPriceMicroLamports: 500_000n }],
      ["WALLET_HOURLY_CAP", { walletSponsoredLastHour: 5 }],
      ["WALLET_DAILY_CAP", { walletSponsoredLastDay: 20 }],
      ["SPONSOR_DISABLED", { budget: { ...request.budget, disabled: true } }],
      ["DAILY_BUDGET_EXHAUSTED", { budget: { ...request.budget, reservedLamports: 9_990_000n } }],
    ];
    for (const [reason, change] of cases) {
      assert.deepEqual(evaluateSponsorship({ ...request, ...change }, limits), { eligible: false, reason }, reason);
    }
  });
});

describe("prepare and submit", () => {
  it("parses a prepare request", () => {
    assert.equal(parsePrepareRequest({ quoteId: UUID, payerWallet: PAYER }).payerWallet, PAYER);
    assert.throws(() => parsePrepareRequest({ quoteId: UUID, payerWallet: PAYER, feePayer: PAYER }), V2ValidationError);
  });

  it("decodes canonical base64 and rejects oversized or non-canonical bytes", () => {
    const bytes = randomBytes(300);
    const parsed = parseSubmitRequest({ preparedTransactionId: UUID, signedTransaction: bytes.toString("base64") });
    assert.deepEqual(Buffer.from(parsed.signedBytes), bytes);
    const tooLarge = randomBytes(1233).toString("base64");
    assert.throws(() => parseSubmitRequest({ preparedTransactionId: UUID, signedTransaction: tooLarge }), V2ValidationError);
    assert.throws(() => parseSubmitRequest({ preparedTransactionId: UUID, signedTransaction: "QQ" }), V2ValidationError);
    assert.throws(() => parseSubmitRequest({ preparedTransactionId: UUID, signedTransaction: "QR==" }), V2ValidationError);
    assert.throws(() => parseSubmitRequest({ preparedTransactionId: UUID, signedTransaction: "" }), V2ValidationError);
  });
});

describe("state machines", () => {
  const tables = {
    intent: INTENT_TRANSITIONS,
    transaction: TRANSACTION_TRANSITIONS,
    payout: PAYOUT_TRANSITIONS,
    request: REQUEST_TRANSITIONS,
    sponsorUsage: SPONSOR_USAGE_TRANSITIONS,
    reservation: RESERVATION_TRANSITIONS,
    receipt: RECEIPT_TRANSITIONS,
  };

  it("only targets states that exist", () => {
    for (const [name, table] of Object.entries(tables)) {
      const states = Object.keys(table);
      for (const targets of Object.values(table) as string[][]) {
        for (const target of targets) {
          assert.ok(states.includes(target), `${name} targets unknown state ${target}`);
        }
      }
    }
  });

  it("never leaves a settled or failed payment", () => {
    for (const state of ["FINALIZED", "FAILED", "EXPIRED", "CANCELLED"] as const) {
      assert.ok(isTerminal(INTENT_TRANSITIONS, state), state);
    }
    for (const state of ["FINALIZED", "FAILED", "DROPPED", "ABANDONED"] as const) {
      assert.ok(isTerminal(TRANSACTION_TRANSITIONS, state), state);
    }
    assert.throws(() => assertTransition("intent", INTENT_TRANSITIONS, "FINALIZED", "QUOTED"), InvalidTransitionError);
  });

  it("does not let a signed transaction return to preparation", () => {
    assert.throws(() => assertTransition("tx", TRANSACTION_TRANSITIONS, "SIGNED", "PREPARED"), InvalidTransitionError);
    assert.throws(() => assertTransition("tx", TRANSACTION_TRANSITIONS, "UNKNOWN", "ABANDONED"), InvalidTransitionError);
    // Only a customer-paid attempt can land without passing through SIGNED.
    assertAttemptTransition("PREPARED", "CONFIRMED", "CUSTOMER");
    assert.throws(() => assertAttemptTransition("PREPARED", "CONFIRMED", "PAYBLO"), InvalidTransitionError);
    assert.throws(() => assertTransition("intent", INTENT_TRANSITIONS, "PROCESSING", "READY"), InvalidTransitionError);
  });

  it("treats only finalized payments as complete, and lets a disappeared confirmation be reviewed", () => {
    assert.equal(isPaymentComplete("FINALIZED"), true);
    assert.equal(isPaymentComplete("CONFIRMED"), false);
    assertTransition("intent", INTENT_TRANSITIONS, "CONFIRMED", "REQUIRES_REVIEW");
    assertTransition("tx", TRANSACTION_TRANSITIONS, "CONFIRMED", "REQUIRES_REVIEW");
    assertTransition("tx", TRANSACTION_TRANSITIONS, "REQUIRES_REVIEW", "DROPPED");
    assertTransition("intent", INTENT_TRANSITIONS, "REQUIRES_REVIEW", "QUOTED");
    assert.throws(() => assertTransition("intent", INTENT_TRANSITIONS, "CONFIRMED", "QUOTED"), InvalidTransitionError);
    assert.throws(() => assertTransition("request", REQUEST_TRANSITIONS, "PAID", "OPEN"), InvalidTransitionError);
  });

  it("re-quotes only after a transaction is proven never to land", () => {
    assert.equal(intentStateAfterTransaction("DROPPED"), "QUOTED");
    assert.equal(intentStateAfterTransaction("UNKNOWN"), null);
    assert.equal(intentStateAfterTransaction("SUBMITTED"), null);
    assert.equal(intentStateAfterTransaction("CONFIRMED"), "CONFIRMED");
    assertTransition("intent", INTENT_TRANSITIONS, "PROCESSING", "QUOTED");
  });

  it("keeps fiat payout confirmation separate from failure", () => {
    assert.ok(isTerminal(PAYOUT_TRANSITIONS, "PAYOUT_CONFIRMED"));
    assert.throws(() => assertTransition("payout", PAYOUT_TRANSITIONS, "PAYOUT_FAILED", "PAYOUT_CONFIRMED"), InvalidTransitionError);
    assert.throws(() => assertTransition("payout", PAYOUT_TRANSITIONS, "NOT_REQUIRED", "PAYOUT_PENDING"), InvalidTransitionError);
  });
});

describe("recovery rules", () => {
  it("treats a customer-paid prepared attempt as able to land, and a Payblo-paid one as not", () => {
    assert.equal(attemptCanStillLand("PREPARED", "CUSTOMER"), true);
    assert.equal(attemptCanStillLand("PREPARED", "PAYBLO"), false);
    assert.equal(attemptCanStillLand("UNKNOWN", "PAYBLO"), true);
    assert.equal(attemptCanStillLand("DROPPED", "CUSTOMER"), false);
  });

  it("derives the next action from chain facts, never from a local timer", () => {
    assert.equal(nextActionFor("READY", { state: "PREPARED", feePayerRole: "PAYBLO", blockHeightExpired: false }), "SIGN_AND_SUBMIT");
    assert.equal(nextActionFor("READY", { state: "PREPARED", feePayerRole: "PAYBLO", blockHeightExpired: true }), "PREPARE");
    // An expired customer-paid attempt may have been broadcast by the wallet: wait for the proof.
    assert.equal(nextActionFor("READY", { state: "PREPARED", feePayerRole: "CUSTOMER", blockHeightExpired: true }), "WAIT");
    assert.equal(nextActionFor("PROCESSING", { state: "UNKNOWN", feePayerRole: "PAYBLO", blockHeightExpired: true }), "WAIT");
    assert.equal(nextActionFor("REQUIRES_REVIEW", null), "WAIT");
    assert.equal(nextActionFor("FAILED", null), "NONE");
  });

  it("checks the fully signed simulation before recording", () => {
    const ok = { signaturesVerified: true, succeeded: true, feePayerLamportDelta: -10_000n, recipientDeltaAtomic: 5n, customerDeltaAtomic: -5n };
    const expected = { reserveLamports: 12_000n, paymentAtomic: 5n, debitAtomic: 5n };
    assert.equal(checkSignedSimulation(ok, expected), null);
    assert.equal(checkSignedSimulation({ ...ok, signaturesVerified: false }, expected), "SIGNATURES_NOT_VERIFIED");
    assert.equal(checkSignedSimulation({ ...ok, feePayerLamportDelta: -12_001n }, expected), "FEE_PAYER_OVERSPENT");
    assert.equal(checkSignedSimulation({ ...ok, recipientDeltaAtomic: 4n }, expected), "RECIPIENT_AMOUNT");
    assert.equal(checkSignedSimulation({ ...ok, customerDeltaAtomic: -6n }, expected), "CUSTOMER_DEBIT");
    assert.equal(SPONSORED_SIGNING_STEPS.indexOf("PAYBLO_SIGNS_LAST") < SPONSORED_SIGNING_STEPS.indexOf("RECORD_SIGNED_BYTES"), true);
    assert.equal(SPONSORED_SIGNING_STEPS.indexOf("RECORD_SIGNED_BYTES") < SPONSORED_SIGNING_STEPS.indexOf("BROADCAST"), true);
    // D1: simulation runs before Payblo signs, and the broadcast follows a confirmed record.
    assert.equal(SPONSORED_SIGNING_STEPS.indexOf("SIMULATE_WITH_FEE_PAYER_SIGNATURE_WITHHELD") < SPONSORED_SIGNING_STEPS.indexOf("PAYBLO_SIGNS_LAST"), true);
    assert.equal(SPONSORED_SIGNING_STEPS.indexOf("VERIFY_ALL_SIGNATURES_LOCALLY") < SPONSORED_SIGNING_STEPS.indexOf("RECORD_SIGNED_BYTES"), true);
    assert.equal(SPONSORED_SIGNING_STEPS.indexOf("CONFIRM_RECORD") < SPONSORED_SIGNING_STEPS.indexOf("BROADCAST"), true);
  });

  it("binds a challenge to its wallet and cluster", () => {
    const signature = encodeBase58(randomBytes(64)) as never;
    const challenge = { walletAddress: PAYER, cluster: Cluster.DEVNET, expiresAt: new Date("2026-12-12T10:05:00.000Z"), consumedAt: null };
    const request = { challengeId: UUID as Uuid, cluster: Cluster.DEVNET, walletAddress: PAYER, signature };
    const now = new Date("2026-12-12T10:01:00.000Z");
    assert.equal(challengeBindsTo(challenge, request, now), true);
    assert.equal(challengeBindsTo(challenge, { ...request, cluster: Cluster.MAINNET }, now), false);
    assert.equal(challengeBindsTo(challenge, { ...request, walletAddress: MERCHANT }, now), false);
    assert.equal(challengeBindsTo({ ...challenge, consumedAt: now }, request, now), false);
    assert.equal(challengeBindsTo(challenge, request, new Date("2026-12-12T10:05:00.000Z")), false);
  });
});

describe("errors and records", () => {
  it("takes status and retryability from the catalogue", () => {
    const { status, body } = buildApiError("DUPLICATE_PAYMENT", "This payment was already submitted", "trace-1");
    assert.equal(status, 409);
    assert.equal(body.error.retryable, false);
    assert.deepEqual(parseApiErrorBody(body), { ...body.error, rawCode: "DUPLICATE_PAYMENT" });
    assert.equal(ERROR_CATALOGUE.RPC_UNAVAILABLE.retryable, true);
    // A newer server may add codes and fields: an older client degrades, it does not break.
    const future = parseApiErrorBody({ error: { ...body.error, code: "MADE_UP", retryable: true, hint: "x" }, extra: 1 });
    assert.equal(future.code, "UNRECOGNISED");
    assert.equal(future.rawCode, "MADE_UP");
    assert.equal(future.retryable, true);
    assert.throws(() => parseApiErrorBody({ error: { message: "no code" } }), V2ValidationError);
  });

  it("does not let a contact's address be changed", () => {
    assert.equal(parseCreateContact({ cluster: "solana-devnet", displayName: "Asha", walletAddress: MERCHANT }).displayName, "Asha");
    assert.throws(() => parseRenameContact({ displayName: "Asha", walletAddress: PAYER }), V2ValidationError);
  });

  it("bounds preferences and client timings", () => {
    const preferences = {
      cluster: "solana-devnet", preferredFundingMint: null, allowConversion: false, maxSlippageBps: 50, hideBalances: true, version: 0,
    };
    assert.equal(parseUpdatePreferences(preferences).maxSlippageBps, 50);
    assert.throws(() => parseUpdatePreferences({ ...preferences, maxSlippageBps: 1000 }), V2ValidationError);
    assert.throws(() => parseUpdatePreferences({ ...preferences, inferredRisk: "high" }), V2ValidationError);
    assert.deepEqual(parseClientTimings({ durations: { WALLET_SIGNING_MS: 1200 } }), { durations: { WALLET_SIGNING_MS: 1200 } });
    assert.throws(() => parseClientTimings({ durations: {} }), V2ValidationError);
    assert.throws(() => parseClientTimings({ durations: { WALLET_SIGNING_MS: 1.5 } }), V2ValidationError);
    assert.throws(() => parseClientTimings({ durations: { SERVER_TIME: 1 } }), V2ValidationError);
  });
});
