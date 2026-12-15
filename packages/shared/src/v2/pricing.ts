import {
  type AtomicAmount,
  type DecimalString,
  type IsoTimestamp,
  type JsonObject,
  V2ValidationError,
  atomicToBigInt,
  join,
  parseAtomicAmount,
  readEnum,
  readObject,
} from "./codec.ts";

/**
 * USD-priced merchant invoices settled in USDC.
 *
 * A USD invoice keeps two amounts that are stored and shown separately:
 *
 *   - the sale price, in US cents (`amountMinor`), which is what the
 *     merchant charges;
 *   - the exact USDC settlement, in USDC atomic units, which is what the
 *     customer's transaction moves.
 *
 * They are linked by one explicit convention the merchant accepts when
 * creating the invoice: one US dollar of price is settled as one USDC
 * (`NOMINAL_USD_1_TO_1_USDC`). USDC is a token, not a US dollar bank
 * balance, and its market price can differ from 1.00. Payblo states the
 * convention on every invoice, never describes USDC settlement as a dollar
 * bank deposit, and refuses new USD invoices while the market reference for
 * USDC is unavailable or outside the configured band.
 */

/** The only settlement convention offered for USD invoices. */
export const NOMINAL_USD_CONVENTION = "NOMINAL_USD_1_TO_1_USDC" as const;
export type SettlementConvention = typeof NOMINAL_USD_CONVENTION;

/** Disclosure text the merchant accepts and the payer sees. Versioned by NOMINAL_USD_CONVENTION_VERSION. */
export const NOMINAL_USD_CONVENTION_TEXT =
  "Priced in US dollars and settled in USDC at 1 USDC per 1 USD of price. USDC is a stablecoin token, not a US dollar bank deposit, and its market value can differ from 1 USD.";
/** Changes whenever the disclosure text changes, so an acceptance names the exact text. */
export const NOMINAL_USD_CONVENTION_VERSION = "2026-12-12";

/** USDC atomic units per US cent: 10^6 / 10^2. */
export const USDC_ATOMIC_PER_US_CENT = 10_000n;
/** Largest USD invoice: 10,000.00 USD, in cents. */
export const USD_INVOICE_MAX_MINOR = 1_000_000n;

/** USD pricing block of POST /v2/payment-requests. */
export type UsdPricingRequest = {
  currency: "USD";
  /** Sale price in US cents, as a decimal integer string. */
  amountMinor: AtomicAmount;
  convention: SettlementConvention;
  /** Must equal NOMINAL_USD_CONVENTION_VERSION: the merchant accepted this exact disclosure. */
  acceptedConventionVersion: string;
};

/** Market check made when a USD invoice is created. */
export type UsdReferenceCheck = {
  source: "coingecko";
  /** USDC price in USD, exact decimal. */
  usdcUsdPrice: DecimalString;
  /** Absolute deviation from 1.00, in basis points, rounded up. */
  deviationBps: number;
  maxDeviationBps: number;
  observedAt: IsoTimestamp;
  checkedAt: IsoTimestamp;
};

/** USD pricing as returned on a payment request. */
export type UsdPricingView = {
  currency: "USD";
  amountMinor: AtomicAmount;
  convention: SettlementConvention;
  conventionVersion: string;
  disclosure: string;
  /** When the merchant accepted the convention for this invoice. */
  acceptedAt: IsoTimestamp;
  /** Exact USDC settlement, repeated from the request's amountAtomic for clarity. */
  settlementAtomic: AtomicAmount;
  referenceCheck: UsdReferenceCheck;
};

/** Server configuration of the USD pricing guard. */
export type UsdPricingPolicy = {
  /** Largest accepted |USDC price - 1| in basis points. */
  maxDeviationBps: number;
  /** Oldest accepted CoinGecko observation, in seconds. */
  maxObservationAgeSeconds: number;
};

export type UsdPricingGuardResult =
  | { allowed: true; deviationBps: number }
  | { allowed: false; reason: "REFERENCE_UNAVAILABLE" | "REFERENCE_STALE" | "DEVIATION_ABOVE_LIMIT"; deviationBps: number | null };

/**
 * Parses the pricing block of a create-request body.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The pricing request.
 *
 * Errors:
 *   V2ValidationError - If malformed, zero, above the invoice limit, or not
 *   accepting the current convention version.
 */
export function parseUsdPricingRequest(value: unknown, path: string): UsdPricingRequest {
  const object: JsonObject = readObject(value, path, ["currency", "amountMinor", "convention", "acceptedConventionVersion"]);
  const amountMinor = parseAtomicAmount(object["amountMinor"], join(path, "amountMinor"));
  if (atomicToBigInt(amountMinor) > USD_INVOICE_MAX_MINOR) {
    throw new V2ValidationError(join(path, "amountMinor"), `must be at most ${USD_INVOICE_MAX_MINOR} cents`);
  }
  if (object["acceptedConventionVersion"] !== NOMINAL_USD_CONVENTION_VERSION) {
    throw new V2ValidationError(join(path, "acceptedConventionVersion"), `must be ${NOMINAL_USD_CONVENTION_VERSION}`);
  }
  return {
    currency: readEnum(object, "currency", path, ["USD"] as const),
    amountMinor,
    convention: readEnum(object, "convention", path, [NOMINAL_USD_CONVENTION] as const),
    acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION,
  };
}

/**
 * Converts a USD price to its exact USDC settlement under the nominal
 * convention. Exact: one cent is 10,000 USDC atomic units, no rounding.
 *
 * Inputs:
 *   amountMinor - Price in US cents.
 *
 * Returns:
 *   USDC atomic units.
 *
 * Errors: None for parsed amounts within the invoice limit.
 */
export function usdMinorToUsdcAtomic(amountMinor: AtomicAmount): AtomicAmount {
  return (atomicToBigInt(amountMinor) * USDC_ATOMIC_PER_US_CENT).toString(10) as AtomicAmount;
}

/**
 * Computes |price - 1| in basis points, rounded up, from an exact decimal.
 *
 * Inputs:
 *   usdcUsdPrice - Canonical decimal string.
 *
 * Returns:
 *   Deviation in basis points.
 *
 * Errors: None.
 */
export function usdcDeviationBps(usdcUsdPrice: DecimalString): number {
  const [whole, fraction = ""] = usdcUsdPrice.split(".");
  const scale = 10n ** BigInt(fraction.length);
  const price = BigInt((whole ?? "0") + fraction);
  const diff = price > scale ? price - scale : scale - price;
  // bps = diff / scale * 10_000, rounded up.
  const bps = (diff * 10_000n + scale - 1n) / scale;
  return Number(bps > 1_000_000n ? 1_000_000n : bps);
}

/**
 * Decides whether a new USD invoice may be created now.
 *
 * Inputs:
 *   observation - Latest CoinGecko USDC price and its observation time, or
 *   null when none could be fetched.
 *   policy - Configured band and maximum age.
 *   now - Current time.
 *
 * Returns:
 *   allowed with the deviation, or the reason new USD invoices are refused.
 *
 * Errors: None.
 */
export function evaluateUsdPricingGuard(
  observation: { usdcUsdPrice: DecimalString; observedAt: IsoTimestamp } | null,
  policy: UsdPricingPolicy,
  now: Date,
): UsdPricingGuardResult {
  if (observation === null) {
    return { allowed: false, reason: "REFERENCE_UNAVAILABLE", deviationBps: null };
  }
  const ageMs = now.getTime() - Date.parse(observation.observedAt);
  const deviationBps = usdcDeviationBps(observation.usdcUsdPrice);
  // An observation dated more than a minute in the future is not trusted either.
  if (!Number.isFinite(ageMs) || ageMs > policy.maxObservationAgeSeconds * 1000 || ageMs < -60_000) {
    return { allowed: false, reason: "REFERENCE_STALE", deviationBps };
  }
  if (deviationBps > policy.maxDeviationBps) {
    return { allowed: false, reason: "DEVIATION_ABOVE_LIMIT", deviationBps };
  }
  return { allowed: true, deviationBps };
}
