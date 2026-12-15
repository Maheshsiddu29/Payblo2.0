import {
  type AtomicAmount,
  type DecimalString,
  type IsoTimestamp,
  type SignedIntegerString,
  type SolanaAddress,
  type Uuid,
  V2ValidationError,
  atomicToBigInt,
  parseAtomicAmount,
  parseBooleanValue,
  parseDecimalString,
  parseEnumValue,
  parseIsoTimestamp,
  parseSignedInteger,
  parseSolanaAddress,
  parseText,
  parseUuid,
  readField,
  readNullable,
  readResponseArray,
  readResponseObject,
  signedFromBigInt,
} from "./codec.ts";

/**
 * Smart Funding economics: comparable, backend-calculated costs of funding
 * the same merchant settlement in different ways.
 *
 * Every option delivers exactly the same settlement (for example 4.50 USDC)
 * to the merchant, so options are compared by what each costs the customer
 * in reference US dollars:
 *
 *   expected cost     = value(funding principal)
 *                     + value(customer-paid irreversible costs)
 *                     - value(expected retained surplus)
 *
 *   conservative cost = value(funding principal)
 *                     + value(maximum customer-paid irreversible costs)
 *                     - value(guaranteed minimum retained surplus)
 *
 * Rules:
 *   - Values use CoinGecko reference prices. Jupiter supplies the executable
 *     terms (input, expected and minimum output). Reference prices never set
 *     an execution amount or bound.
 *   - Conversion fees charged inside a route are already reflected in its
 *     output amount, so they are listed for information and never added
 *     again.
 *   - Rent paid into an account the customer owns and can close is a
 *     recoverable deposit. It is reported separately and is not a cost.
 *     Rent that cannot be recovered, and every network fee, is a cost.
 *   - All arithmetic is on integers. Values are signed micro-US-dollars
 *     (1 USD = 1,000,000). Expected values round half to even; conservative
 *     values round costs up and surplus down.
 *   - A language model may explain or rank qualified options but never
 *     produces or alters any figure here.
 */

/** Signed integer micro-USD amount (1 USD = 1,000,000). */
export type UsdMicros = SignedIntegerString;

/** A CoinGecko reference price used to value an amount. */
export type ReferencePrice = {
  source: "coingecko";
  /** CoinGecko asset id, such as `usd-coin` or `solana`. */
  assetKey: string;
  mint: SolanaAddress | null;
  /** USD per whole token, exact decimal. */
  usdPrice: DecimalString;
  /** CoinGecko's own update time for the price (`last_updated_at`). */
  observedAt: IsoTimestamp;
  /** When Payblo fetched it. */
  fetchedAt: IsoTimestamp;
  /** True when observedAt is older than MARKET_DATA_MAX_AGE_SECONDS at quote time. */
  stale: boolean;
};

/** An atomic amount with its reference value. */
export type ValuedAmount = { amountAtomic: AtomicAmount; usdMicros: UsdMicros };

/** Lamports a transaction can take from the customer's wallet, split by kind. */
export type LamportLiabilities = {
  /** Who pays network fees for this option. PAYBLO means none of the fee lines below are charged to the customer. */
  networkFeePayer: "PAYBLO" | "CUSTOMER";
  /** Base fee, 5,000 lamports per signature, if the customer pays it. Irreversible. */
  signatureFeeLamports: AtomicAmount;
  /** Priority fee, compute-unit limit times price, rounded up, if the customer pays it. Irreversible. */
  priorityFeeLamports: AtomicAmount;
  /** Rent the customer pays into accounts they cannot later close for a refund. Irreversible. */
  rentNonRecoverableLamports: AtomicAmount;
  /** Rent the customer deposits into accounts they own and may close later. Recoverable, not a cost. */
  rentRecoverableLamports: AtomicAmount;
  /** Sum of the four lines: the most lamports the transaction can take besides any SOL funding principal. */
  totalLamports: AtomicAmount;
};

/** A fee a route charges inside its output. Information only: already reflected in the output amount. */
export type EmbeddedFee = { label: string; mint: SolanaAddress; amountAtomic: AtomicAmount; includedInOutput: true };

export type FundingEconomics =
  | {
      status: "AVAILABLE";
      /** Asset keys of the reference prices used, all present in the quote set's `market` list. */
      priceKeys: { funding: string; settlement: string; sol: string | null };
      /** The exact funding debit, valued. For SOL funding this is the swap input only, never fees or rent. */
      principal: ValuedAmount;
      lamportLiabilities: LamportLiabilities;
      /** Irreversible customer-paid lamports (fees and non-recoverable rent), valued: expected and maximum. */
      additionalCosts: { expectedUsdMicros: UsdMicros; conservativeUsdMicros: UsdMicros };
      /** Settlement-asset output above the payment that stays with the customer. Zero for a direct payment. */
      retainedSurplus: { expected: ValuedAmount; minimum: ValuedAmount };
      /** Recoverable rent deposit, valued. Not part of either cost. */
      recoverableDeposit: ValuedAmount;
      expectedCostUsdMicros: UsdMicros;
      conservativeCostUsdMicros: UsdMicros;
      embeddedFees: EmbeddedFee[];
    }
  | {
      status: "UNAVAILABLE";
      reason: "PRICE_UNAVAILABLE" | "PRICE_STALE";
      /** Asset keys whose price was missing or stale. */
      assetKeys: string[];
    };

/** Comparison of one available option against the cheapest. */
export type CostComparisonEntry = {
  quoteId: Uuid;
  expectedCostUsdMicros: UsdMicros;
  conservativeCostUsdMicros: UsdMicros;
  /** This option's expected cost minus the lowest expected cost. Never negative. */
  expectedDifferenceUsdMicros: UsdMicros;
  /** The same as a percentage of the lowest expected cost, 4 decimal places, or null when that cost is not positive. */
  expectedDifferencePct: DecimalString | null;
  conservativeDifferenceUsdMicros: UsdMicros;
  conservativeDifferencePct: DecimalString | null;
  /** The cheapest option by expected cost when it is cheaper than this one, else null. */
  lowerCostAlternativeQuoteId: Uuid | null;
};

export type CostComparison =
  | {
      status: "AVAILABLE";
      lowestExpectedCostQuoteId: Uuid;
      lowestConservativeCostQuoteId: Uuid;
      entries: CostComparisonEntry[];
    }
  | {
      status: "UNAVAILABLE";
      reason: "FEWER_THAN_TWO_OPTIONS" | "MARKET_DATA_UNAVAILABLE";
      /** Available options that could not be valued. */
      quoteIdsWithoutData: Uuid[];
    };

export type Rounding = "HALF_EVEN" | "CEIL" | "FLOOR";

/**
 * Divides with an explicit rounding rule. Numerator may be negative.
 *
 * Inputs:
 *   numerator - Dividend.
 *   denominator - Positive divisor.
 *   rounding - HALF_EVEN, CEIL (toward +infinity) or FLOOR (toward -infinity).
 *
 * Returns:
 *   The rounded quotient.
 *
 * Errors:
 *   RangeError - If denominator is not positive.
 */
export function divideRounded(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  if (denominator <= 0n) {
    throw new RangeError("denominator must be positive");
  }
  let quotient = numerator / denominator;
  let remainder = numerator % denominator;
  if (remainder < 0n) {
    quotient -= 1n;
    remainder += denominator;
  }
  if (remainder === 0n) {
    return quotient;
  }
  if (rounding === "FLOOR") {
    return quotient;
  }
  if (rounding === "CEIL") {
    return quotient + 1n;
  }
  const twice = remainder * 2n;
  if (twice > denominator || (twice === denominator && quotient % 2n !== 0n)) {
    return quotient + 1n;
  }
  return quotient;
}

/**
 * Splits an exact decimal into an integer and a power-of-ten scale.
 *
 * Inputs:
 *   value - Canonical decimal string.
 *
 * Returns:
 *   units and scale such that value = units / scale.
 *
 * Errors: None.
 */
function decimalParts(value: DecimalString): { units: bigint; scale: bigint } {
  const [whole, fraction = ""] = value.split(".");
  return { units: BigInt((whole ?? "0") + fraction), scale: 10n ** BigInt(fraction.length) };
}

/**
 * Values a token or lamport amount in micro-USD at a reference price.
 *
 * Inputs:
 *   amountAtomic - Amount in the asset's smallest unit.
 *   decimals - Asset decimals (9 for lamports).
 *   usdPrice - USD per whole token.
 *   rounding - Rounding rule.
 *
 * Returns:
 *   micro-USD, as a bigint.
 *
 * Errors: None.
 */
export function valueUsdMicros(amountAtomic: bigint, decimals: number, usdPrice: DecimalString, rounding: Rounding): bigint {
  const { units, scale } = decimalParts(usdPrice);
  return divideRounded(amountAtomic * units * 1_000_000n, scale * 10n ** BigInt(decimals), rounding);
}

/** Inputs to computeFundingEconomics. */
export type EconomicsInput = {
  settlementDecimals: number;
  paymentAtomic: AtomicAmount;
  funding: { decimals: number; principalAtomic: AtomicAmount; price: ReferencePrice | null; assetKey: string };
  settlementPrice: ReferencePrice | null;
  settlementAssetKey: string;
  /** Needed whenever the customer pays any lamports. */
  solPrice: ReferencePrice | null;
  lamportLiabilities: LamportLiabilities;
  /** Null for a direct payment. */
  conversion: { expectedOutputAtomic: AtomicAmount; minimumOutputAtomic: AtomicAmount } | null;
  embeddedFees: EmbeddedFee[];
};

/** Lamports per SOL, as decimals. */
const SOL_DECIMALS = 9;

/**
 * Computes the economics of one available funding option.
 *
 * Inputs:
 *   input - Executable terms, liabilities and reference prices.
 *
 * Returns:
 *   AVAILABLE with every figure, or UNAVAILABLE naming the missing or stale
 *   prices. A figure is never estimated from a missing or stale price.
 *
 * Errors:
 *   RangeError - If the conversion output does not cover the payment.
 */
export function computeFundingEconomics(input: EconomicsInput): FundingEconomics {
  const liabilities = input.lamportLiabilities;
  const customerLamports = atomicToBigInt(liabilities.totalLamports);
  const needed: { key: string; price: ReferencePrice | null }[] = [
    { key: input.funding.assetKey, price: input.funding.price },
    { key: input.settlementAssetKey, price: input.settlementPrice },
  ];
  if (customerLamports > 0n) {
    needed.push({ key: "solana", price: input.solPrice });
  }
  const missing = needed.filter((entry) => entry.price === null).map((entry) => entry.key);
  if (missing.length > 0) {
    return { status: "UNAVAILABLE", reason: "PRICE_UNAVAILABLE", assetKeys: [...new Set(missing)] };
  }
  const stale = needed.filter((entry) => entry.price?.stale === true).map((entry) => entry.key);
  if (stale.length > 0) {
    return { status: "UNAVAILABLE", reason: "PRICE_STALE", assetKeys: [...new Set(stale)] };
  }
  const fundingPrice = input.funding.price!.usdPrice;
  const settlementPrice = input.settlementPrice!.usdPrice;

  const payment = atomicToBigInt(input.paymentAtomic);
  const expectedOutput = input.conversion === null ? payment : atomicToBigInt(input.conversion.expectedOutputAtomic);
  const minimumOutput = input.conversion === null ? payment : atomicToBigInt(input.conversion.minimumOutputAtomic);
  if (minimumOutput < payment || expectedOutput < minimumOutput) {
    throw new RangeError("conversion output must cover the payment and expected must be at least minimum");
  }
  const expectedSurplus = expectedOutput - payment;
  const minimumSurplus = minimumOutput - payment;

  const principalAtomic = atomicToBigInt(input.funding.principalAtomic);
  const principalExpected = valueUsdMicros(principalAtomic, input.funding.decimals, fundingPrice, "HALF_EVEN");
  const principalConservative = valueUsdMicros(principalAtomic, input.funding.decimals, fundingPrice, "CEIL");

  const irreversibleLamports = atomicToBigInt(liabilities.signatureFeeLamports) + atomicToBigInt(liabilities.priorityFeeLamports) +
    atomicToBigInt(liabilities.rentNonRecoverableLamports);
  const recoverableLamports = atomicToBigInt(liabilities.rentRecoverableLamports);
  const solPrice = input.solPrice?.usdPrice ?? null;
  const lamportValue = (lamports: bigint, rounding: Rounding) =>
    lamports === 0n || solPrice === null ? 0n : valueUsdMicros(lamports, SOL_DECIMALS, solPrice, rounding);
  // Fees are charged at the requested compute limit, so expected and maximum fees coincide today.
  const additionalExpected = lamportValue(irreversibleLamports, "HALF_EVEN");
  const additionalConservative = lamportValue(irreversibleLamports, "CEIL");

  const surplusExpectedValue = valueUsdMicros(expectedSurplus, input.settlementDecimals, settlementPrice, "HALF_EVEN");
  const surplusMinimumValue = valueUsdMicros(minimumSurplus, input.settlementDecimals, settlementPrice, "FLOOR");

  return {
    status: "AVAILABLE",
    priceKeys: { funding: input.funding.assetKey, settlement: input.settlementAssetKey, sol: customerLamports > 0n ? "solana" : null },
    principal: { amountAtomic: input.funding.principalAtomic, usdMicros: signedFromBigInt(principalExpected) },
    lamportLiabilities: liabilities,
    additionalCosts: {
      expectedUsdMicros: signedFromBigInt(additionalExpected),
      conservativeUsdMicros: signedFromBigInt(additionalConservative),
    },
    retainedSurplus: {
      expected: { amountAtomic: expectedSurplus.toString(10) as AtomicAmount, usdMicros: signedFromBigInt(surplusExpectedValue) },
      minimum: { amountAtomic: minimumSurplus.toString(10) as AtomicAmount, usdMicros: signedFromBigInt(surplusMinimumValue) },
    },
    recoverableDeposit: {
      amountAtomic: recoverableLamports.toString(10) as AtomicAmount,
      usdMicros: signedFromBigInt(lamportValue(recoverableLamports, "HALF_EVEN")),
    },
    expectedCostUsdMicros: signedFromBigInt(principalExpected + additionalExpected - surplusExpectedValue),
    conservativeCostUsdMicros: signedFromBigInt(principalConservative + additionalConservative - surplusMinimumValue),
    embeddedFees: input.embeddedFees,
  };
}

/**
 * Builds lamport liabilities from their parts, computing the total.
 *
 * Inputs:
 *   parts - Payer and the four lamport lines. When PAYBLO pays network fees,
 *   the fee lines must be zero.
 *
 * Returns:
 *   The liabilities.
 *
 * Errors:
 *   RangeError - If Payblo pays fees but a fee line is not zero.
 */
export function lamportLiabilities(parts: Omit<LamportLiabilities, "totalLamports">): LamportLiabilities {
  if (parts.networkFeePayer === "PAYBLO" && (parts.signatureFeeLamports !== "0" || parts.priorityFeeLamports !== "0")) {
    throw new RangeError("customer fee lines must be zero when Payblo pays network fees");
  }
  const total = atomicToBigInt(parts.signatureFeeLamports) + atomicToBigInt(parts.priorityFeeLamports) +
    atomicToBigInt(parts.rentNonRecoverableLamports) + atomicToBigInt(parts.rentRecoverableLamports);
  return { ...parts, totalLamports: total.toString(10) as AtomicAmount };
}

/**
 * Formats difference / base * 100 as a percentage with 4 decimal places,
 * rounded half to even.
 *
 * Inputs:
 *   difference - Non-negative difference.
 *   base - Base cost.
 *
 * Returns:
 *   The canonical decimal percentage, or null when base is not positive.
 *
 * Errors: None.
 */
export function percentOf(difference: bigint, base: bigint): DecimalString | null {
  if (base <= 0n || difference < 0n) {
    return null;
  }
  const tenThousandths = divideRounded(difference * 100n * 10_000n, base, "HALF_EVEN");
  const whole = tenThousandths / 10_000n;
  const fraction = (tenThousandths % 10_000n).toString(10).padStart(4, "0").replace(/0+$/, "");
  return (fraction.length === 0 ? whole.toString(10) : `${whole}.${fraction}`) as DecimalString;
}

/**
 * Compares available options by expected and conservative cost.
 *
 * Inputs:
 *   options - Each available option's quote id and economics.
 *
 * Returns:
 *   AVAILABLE with one entry per option, in the input order; or UNAVAILABLE
 *   when fewer than two options exist or any option could not be valued, in
 *   which case no option is called cheaper.
 *
 * Errors: None.
 */
export function compareFundingCosts(options: readonly { quoteId: Uuid; economics: FundingEconomics }[]): CostComparison {
  const withoutData = options.filter((option) => option.economics.status !== "AVAILABLE").map((option) => option.quoteId);
  if (withoutData.length > 0) {
    return { status: "UNAVAILABLE", reason: "MARKET_DATA_UNAVAILABLE", quoteIdsWithoutData: withoutData };
  }
  if (options.length < 2) {
    return { status: "UNAVAILABLE", reason: "FEWER_THAN_TWO_OPTIONS", quoteIdsWithoutData: [] };
  }
  const costs = options.map((option) => {
    const economics = option.economics as Extract<FundingEconomics, { status: "AVAILABLE" }>;
    return { quoteId: option.quoteId, expected: BigInt(economics.expectedCostUsdMicros), conservative: BigInt(economics.conservativeCostUsdMicros) };
  });
  // Ties keep input order, so the result is deterministic.
  const lowestExpected = costs.reduce((best, entry) => (entry.expected < best.expected ? entry : best));
  const lowestConservative = costs.reduce((best, entry) => (entry.conservative < best.conservative ? entry : best));
  return {
    status: "AVAILABLE",
    lowestExpectedCostQuoteId: lowestExpected.quoteId,
    lowestConservativeCostQuoteId: lowestConservative.quoteId,
    entries: costs.map((entry) => {
      const expectedDifference = entry.expected - lowestExpected.expected;
      const conservativeDifference = entry.conservative - lowestConservative.conservative;
      return {
        quoteId: entry.quoteId,
        expectedCostUsdMicros: signedFromBigInt(entry.expected),
        conservativeCostUsdMicros: signedFromBigInt(entry.conservative),
        expectedDifferenceUsdMicros: signedFromBigInt(expectedDifference),
        expectedDifferencePct: percentOf(expectedDifference, lowestExpected.expected),
        conservativeDifferenceUsdMicros: signedFromBigInt(conservativeDifference),
        conservativeDifferencePct: percentOf(conservativeDifference, lowestConservative.conservative),
        lowerCostAlternativeQuoteId: expectedDifference > 0n ? lowestExpected.quoteId : null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

const atomic = (value: unknown, path: string) => parseAtomicAmount(value, path, { allowZero: true });

/**
 * Validates a reference price.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The price.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
export function parseReferencePrice(value: unknown, path: string): ReferencePrice {
  const o = readResponseObject(value, path);
  return {
    source: readField(o, "source", path, (v, p) => parseEnumValue(v, p, ["coingecko"] as const)),
    assetKey: readField(o, "assetKey", path, (v, p) => parseText(v, p, 128)),
    mint: readNullable(o, "mint", path, parseSolanaAddress),
    usdPrice: readField(o, "usdPrice", path, (v, p) => parseDecimalString(v, p)),
    observedAt: readField(o, "observedAt", path, parseIsoTimestamp),
    fetchedAt: readField(o, "fetchedAt", path, parseIsoTimestamp),
    stale: readField(o, "stale", path, parseBooleanValue),
  };
}

/**
 * Validates lamport liabilities, including the total.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The liabilities.
 *
 * Errors:
 *   V2ValidationError - If malformed or the total is wrong.
 */
export function parseLamportLiabilities(value: unknown, path: string): LamportLiabilities {
  const o = readResponseObject(value, path);
  const parsed: LamportLiabilities = {
    networkFeePayer: readField(o, "networkFeePayer", path, (v, p) => parseEnumValue(v, p, ["PAYBLO", "CUSTOMER"] as const)),
    signatureFeeLamports: readField(o, "signatureFeeLamports", path, atomic),
    priorityFeeLamports: readField(o, "priorityFeeLamports", path, atomic),
    rentNonRecoverableLamports: readField(o, "rentNonRecoverableLamports", path, atomic),
    rentRecoverableLamports: readField(o, "rentRecoverableLamports", path, atomic),
    totalLamports: readField(o, "totalLamports", path, atomic),
  };
  const sum = BigInt(parsed.signatureFeeLamports) + BigInt(parsed.priorityFeeLamports) +
    BigInt(parsed.rentNonRecoverableLamports) + BigInt(parsed.rentRecoverableLamports);
  if (BigInt(parsed.totalLamports) !== sum) {
    throw new V2ValidationError(`${path}.totalLamports`, "must be the sum of the four lamport lines");
  }
  return parsed;
}

/**
 * Validates a valued amount.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The valued amount.
 *
 * Errors:
 *   V2ValidationError - If malformed.
 */
function parseValuedAmount(value: unknown, path: string): ValuedAmount {
  const o = readResponseObject(value, path);
  return { amountAtomic: readField(o, "amountAtomic", path, atomic), usdMicros: readField(o, "usdMicros", path, parseSignedInteger) };
}

/**
 * Validates an economics block and re-derives both costs from its parts, so
 * a client never displays a total that does not add up.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The economics.
 *
 * Errors:
 *   V2ValidationError - If malformed or the expected cost differs from
 *   principal + expected costs - expected surplus.
 */
export function parseFundingEconomics(value: unknown, path: string): FundingEconomics {
  const o = readResponseObject(value, path);
  const status = readField(o, "status", path, (v, p) => parseEnumValue(v, p, ["AVAILABLE", "UNAVAILABLE"] as const));
  if (status === "UNAVAILABLE") {
    return {
      status,
      reason: readField(o, "reason", path, (v, p) => parseEnumValue(v, p, ["PRICE_UNAVAILABLE", "PRICE_STALE"] as const)),
      assetKeys: readField(o, "assetKeys", path, (v, p) => readResponseArray(v, p, 8, (k, q) => parseText(k, q, 128))),
    };
  }
  const keys = readField(o, "priceKeys", path, readResponseObject);
  const additional = readField(o, "additionalCosts", path, readResponseObject);
  const surplus = readField(o, "retainedSurplus", path, readResponseObject);
  const economics: FundingEconomics = {
    status,
    priceKeys: {
      funding: readField(keys, "funding", `${path}.priceKeys`, (v, p) => parseText(v, p, 128)),
      settlement: readField(keys, "settlement", `${path}.priceKeys`, (v, p) => parseText(v, p, 128)),
      sol: readNullable(keys, "sol", `${path}.priceKeys`, (v, p) => parseText(v, p, 128)),
    },
    principal: readField(o, "principal", path, parseValuedAmount),
    lamportLiabilities: readField(o, "lamportLiabilities", path, parseLamportLiabilities),
    additionalCosts: {
      expectedUsdMicros: readField(additional, "expectedUsdMicros", `${path}.additionalCosts`, parseSignedInteger),
      conservativeUsdMicros: readField(additional, "conservativeUsdMicros", `${path}.additionalCosts`, parseSignedInteger),
    },
    retainedSurplus: {
      expected: readField(surplus, "expected", `${path}.retainedSurplus`, parseValuedAmount),
      minimum: readField(surplus, "minimum", `${path}.retainedSurplus`, parseValuedAmount),
    },
    recoverableDeposit: readField(o, "recoverableDeposit", path, parseValuedAmount),
    expectedCostUsdMicros: readField(o, "expectedCostUsdMicros", path, parseSignedInteger),
    conservativeCostUsdMicros: readField(o, "conservativeCostUsdMicros", path, parseSignedInteger),
    embeddedFees: readField(o, "embeddedFees", path, (v, p) => readResponseArray(v, p, 16, (item, q) => {
      const fee = readResponseObject(item, q);
      return {
        label: readField(fee, "label", q, (x, r) => parseText(x, r, 64)),
        mint: readField(fee, "mint", q, parseSolanaAddress),
        amountAtomic: readField(fee, "amountAtomic", q, atomic),
        includedInOutput: readField(fee, "includedInOutput", q, (x, r) => {
          if (x !== true) throw new V2ValidationError(r, "must be true: embedded fees are never added to cost");
          return true as const;
        }),
      };
    })),
  };
  const expected = BigInt(economics.principal.usdMicros) + BigInt(economics.additionalCosts.expectedUsdMicros) -
    BigInt(economics.retainedSurplus.expected.usdMicros);
  if (expected !== BigInt(economics.expectedCostUsdMicros)) {
    throw new V2ValidationError(`${path}.expectedCostUsdMicros`, "must equal principal + expected costs - expected surplus");
  }
  if (BigInt(economics.conservativeCostUsdMicros) < BigInt(economics.expectedCostUsdMicros)) {
    throw new V2ValidationError(`${path}.conservativeCostUsdMicros`, "must not be below the expected cost");
  }
  return economics;
}

/**
 * Validates a cost comparison.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The comparison.
 *
 * Errors:
 *   V2ValidationError - If malformed, or a difference is negative.
 */
export function parseCostComparison(value: unknown, path: string): CostComparison {
  const o = readResponseObject(value, path);
  const status = readField(o, "status", path, (v, p) => parseEnumValue(v, p, ["AVAILABLE", "UNAVAILABLE"] as const));
  if (status === "UNAVAILABLE") {
    return {
      status,
      reason: readField(o, "reason", path, (v, p) => parseEnumValue(v, p, ["FEWER_THAN_TWO_OPTIONS", "MARKET_DATA_UNAVAILABLE"] as const)),
      quoteIdsWithoutData: readField(o, "quoteIdsWithoutData", path, (v, p) => readResponseArray(v, p, 16, parseUuid)),
    };
  }
  const entries = readField(o, "entries", path, (v, p) => readResponseArray(v, p, 16, (item, q) => {
    const e = readResponseObject(item, q);
    const entry: CostComparisonEntry = {
      quoteId: readField(e, "quoteId", q, parseUuid),
      expectedCostUsdMicros: readField(e, "expectedCostUsdMicros", q, parseSignedInteger),
      conservativeCostUsdMicros: readField(e, "conservativeCostUsdMicros", q, parseSignedInteger),
      expectedDifferenceUsdMicros: readField(e, "expectedDifferenceUsdMicros", q, parseSignedInteger),
      expectedDifferencePct: readNullable(e, "expectedDifferencePct", q, (x, r) => parseDecimalString(x, r, 4)),
      conservativeDifferenceUsdMicros: readField(e, "conservativeDifferenceUsdMicros", q, parseSignedInteger),
      conservativeDifferencePct: readNullable(e, "conservativeDifferencePct", q, (x, r) => parseDecimalString(x, r, 4)),
      lowerCostAlternativeQuoteId: readNullable(e, "lowerCostAlternativeQuoteId", q, parseUuid),
    };
    if (BigInt(entry.expectedDifferenceUsdMicros) < 0n || BigInt(entry.conservativeDifferenceUsdMicros) < 0n) {
      throw new V2ValidationError(q, "differences are measured from the cheapest option and are never negative");
    }
    return entry;
  }));
  return {
    status,
    lowestExpectedCostQuoteId: readField(o, "lowestExpectedCostQuoteId", path, parseUuid),
    lowestConservativeCostQuoteId: readField(o, "lowestConservativeCostQuoteId", path, parseUuid),
    entries,
  };
}
