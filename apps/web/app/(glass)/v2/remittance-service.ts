import { parsePublicSettlementSummary } from "./bank-service.ts";
import { parseAtomicAmount, parseEnumValue, parseIntegerValue, parseIsoTimestamp, parseSolanaAddress, parseText, parseUuid,
  readNullable, readResponseArray, readResponseObject } from "@payblo/shared/v2";

export const CORRIDORS = { "US-USD": "United States · USD", "IN-INR": "India · INR" } as const;
export type Corridor = keyof typeof CORRIDORS;
export type Preference = "LOWEST_COST" | "FASTEST";
const KINDS = ["NOMINAL_USD_1_TO_1_USDC", "INDICATIVE_FX_NOT_EXECUTABLE", "INR_FX_BOUNDED_USD_DEBIT"] as const;
const INR_KIND = "INR_FX_BOUNDED_USD_DEBIT";
const BLOCKERS: Record<string, string> = {
  USD_SETTLEMENT_NOT_CONFIGURED: "Sandbox USD settlement is unavailable on this server.",
  SANDBOX_SETTLEMENT_IS_DEVNET_ONLY: "Sandbox collection is available only on Solana Devnet.",
  PAYOUT_EXECUTION_SWITCH_OFF: "Sandbox payout execution is disabled.",
  PRODUCTION_PROVIDER_ACCESS_REQUIRED: "The provider has not approved production payouts.",
  V2_INR_OBLIGATION_NOT_IMPLEMENTED: "INR settlement is unavailable.",
  NO_INR_LIQUIDITY_POOL: "INR payout liquidity is unavailable.",
  CASHFREE_CREDENTIALS_UNAVAILABLE: "A second provider is unavailable for this corridor.",
  REMITTANCE_PAYOUTS_DISABLED: "Sandbox payouts to saved recipients are disabled.",
  SAVED_RECIPIENTS_UNAVAILABLE: "Saved bank recipients are unavailable on this service.",
  SETTLEMENT_UNAVAILABLE: "Sandbox settlement is unavailable on this service.",
  NO_SANDBOX_ROUTE: "No sandbox route is currently available.",
  RECIPIENT_REVOKED: "This recipient was removed.",
  RECIPIENT_PROVIDER_CHANGED: "The provider record changed. Register the recipient again before funding.",
  RECIPIENT_PROVIDER_MISSING: "The provider record could not be found. Register the recipient again before funding.",
  PROVIDER_RECORD_NOT_RECENTLY_CHECKED: "The provider record has no recent check.",
  RECIPIENT_NOT_VERIFIED: "The recipient could not be verified by the sandbox provider.",
  SENDER_RECIPIENT_PAYOUT_NOT_ENABLED: "Sandbox payouts to saved recipients are unavailable.",
  NO_ROUTE: "Payblo has no route for this corridor.",
  ABOVE_SANDBOX_PAYOUT_LIMIT: "The amount exceeds the sandbox payout limit.",
  RAPYD_NOT_CONFIGURED_FOR_INDICATIVE_FX: "The sandbox FX feed is unavailable on this server.",
  INDICATIVE_FX_UNAVAILABLE: "The provider did not return an indicative rate.",
  INR_REMITTANCE_DISABLED: "Sandbox INR delivery is switched off on this service.",
  INR_AMOUNT_OUT_OF_RANGE: "Enter between 1.00 and 500.00 INR.",
  INDICATIVE_FX_INCONSISTENT: "The provider's rate could not be checked. Try again.",
  INR_SENDER_NOT_CONFIGURED: "Sandbox INR delivery is not set up on this service yet.",
  INR_FX_CONFIRMATION_UNQUALIFIED: "Sandbox INR delivery is not yet qualified with the provider.",
};

/** Inputs: reasons - Core corridor or quote blockers. Returns: Customer-facing reasons. Errors: None. */
export function remittanceBlockers(reasons: string[]) {
  return [...new Set(reasons.map((reason) => BLOCKERS[reason.split(" ")[0]!] ??
    "Payblo cannot offer this service with the current settlement configuration."))];
}

/** Inputs: value - Core corridor payload. Returns: Validated sandbox capabilities. Errors: Invalid or contradictory response. */
export function readCorridor(value: unknown) {
  const data = readResponseObject(value, "corridor");
  const country = parseEnumValue(data.country, "country", ["US", "IN"] as const);
  const currency = parseEnumValue(data.currency, "currency", ["USD", "INR"] as const);
  const corridor = parseEnumValue(country + "-" + currency, "corridor", ["US-USD", "IN-INR"] as const);
  const routes = readResponseArray(data.routes, "routes", 8, (item, path) => {
    const route = readResponseObject(item, path);
    const limits = readResponseObject(route.limits, path + ".limits");
    const quoteKind = parseEnumValue(route.quoteKind, "quoteKind", KINDS);
    if (route.provider !== "rapyd" || route.environment !== "SANDBOX" || route.liveExecutable !== false ||
        route.instantRail !== false || route.providerFeeMinor !== null || typeof route.sandboxExecutable !== "boolean" ||
        // US: nominal 1:1 only. India: executable bounded-FX terms exactly when Core reports the route sandbox-executable
        // (migration 026), otherwise indicative only.
        corridor === "US-USD" && quoteKind !== "NOMINAL_USD_1_TO_1_USDC" ||
        corridor === "IN-INR" && quoteKind !== (route.sandboxExecutable ? INR_KIND : "INDICATIVE_FX_NOT_EXECUTABLE")) throw new Error("Invalid sandbox corridor.");
    return {
      deliveryMethod: parseText(route.deliveryMethod, "deliveryMethod", 100), quoteKind,
      sandboxExecutable: route.sandboxExecutable,
      expectedDelivery: parseText(route.expectedDelivery, "expectedDelivery", 200),
      providerFeeNote: parseText(route.providerFeeNote, "providerFeeNote", 200),
      maxRecipientMinor: readNullable(limits, "maxRecipientMinor", "limits", (v, p) => parseIntegerValue(v, p, 1)),
      minRecipientMinor: limits.minRecipientMinor === undefined ? null : parseIntegerValue(limits.minRecipientMinor, "minRecipientMinor", 1),
      reasons: readResponseArray(route.blockedReasons, "blockedReasons", 16, (v, p) => parseText(v, p, 160)),
    };
  });
  const preference = parseEnumValue(data.preference, "preference", ["LOWEST_COST", "FASTEST"] as const);
  const recommendedRouteIndex = readNullable(data, "recommendedRouteIndex", "", (v, p) => parseIntegerValue(v, p, 0));
  const decision = parseEnumValue(data.decision, "decision", ["NO_ROUTE", "ONLY_ROUTE", "RANKED"] as const);
  if (data.liveRecommendation !== false || data.advisor !== "NOT_CONSULTED" ||
      (decision === "NO_ROUTE") !== (recommendedRouteIndex === null) ||
      recommendedRouteIndex !== null && !routes[recommendedRouteIndex]?.sandboxExecutable) {
    throw new Error("Invalid corridor decision.");
  }
  return { corridor, currency, routes, preference, decision };
}

/** Inputs: value - Core remittance quote. Returns: Validated indicative or sandbox terms. Errors: Invalid or contradictory response. */
export function readRemittanceQuote(value: unknown) {
  const data = readResponseObject(value, "quote");
  const corridor = parseEnumValue(data.corridor, "corridor", ["US-USD", "IN-INR"] as const);
  const amount = readResponseObject(data.recipientAmount, "recipientAmount");
  const currency = parseEnumValue(amount.currency, "currency", ["USD", "INR"] as const);
  const recipientMinor = parseAtomicAmount(amount.minor, "recipientMinor");
  const kind = parseEnumValue(data.kind, "kind", KINDS);
  const collectionUsdcAtomic = readNullable(data, "collectionUsdcAtomic", "", parseAtomicAmount);
  const validUntil = readNullable(data, "validUntil", "", parseIsoTimestamp);
  const paybloFeeMinor = parseAtomicAmount(data.paybloFeeMinor, "paybloFeeMinor", { allowZero: true });
  const indicative = readNullable(data, "indicative", "", (item, path) => {
    const observation = readResponseObject(item, path);
    const rate = parseText(observation.rate, "rate", 64);
    if (!/^\d+(?:\.\d+)?$/u.test(rate) || !/[1-9]/u.test(rate) || observation.source !== "rapyd-sandbox fx_rates") {
      throw new Error("Invalid indicative rate.");
    }
    return { rate, usdMinor: parseAtomicAmount(observation.usdMinor, "usdMinor", { allowZero: true }),
      observedAt: parseIsoTimestamp(observation.observedAt, "observedAt") };
  });
  // INR (026): the authorized breakdown, in USD cents. Sum and collection are re-checked here; any contradiction refuses.
  const inr = data.inr == null ? null : (() => {
    const terms = readResponseObject(data.inr, "inr");
    const referenceRate = parseText(terms.referenceRate, "referenceRate", 24);
    const parts = { conversionMinor: parseAtomicAmount(terms.conversionMinor, "conversionMinor"),
      rateProtectionMinor: parseAtomicAmount(terms.rateProtectionMinor, "rateProtectionMinor", { allowZero: true }),
      providerFeeMaxMinor: parseAtomicAmount(terms.providerFeeMaxMinor, "providerFeeMaxMinor", { allowZero: true }),
      totalMinor: parseAtomicAmount(terms.totalMinor, "totalMinor") };
    const maxRateMoveBps = parseIntegerValue(terms.maxRateMoveBps, "maxRateMoveBps", 1);
    if (!/^[1-9]\d{0,19}$/u.test(referenceRate) || maxRateMoveBps > 500 || terms.residualPolicy !== "RETURNED_TO_CUSTOMER" ||
        BigInt(parts.conversionMinor) + BigInt(parts.rateProtectionMinor) + BigInt(parts.providerFeeMaxMinor) !== BigInt(parts.totalMinor)) {
      throw new Error("Invalid INR terms.");
    }
    return { ...parts, referenceRate, maxRateMoveBps, residualPolicy: "RETURNED_TO_CUSTOMER" as const,
      observedAt: parseIsoTimestamp(terms.observedAt, "observedAt") };
  })();
  const recipient = data.recipient === undefined ? null : readResponseObject(data.recipient, "recipient");
  const recipientId = recipient === null ? null : parseUuid(recipient.recipientId, "recipientId");
  const quoteId = data.quoteId == null ? null : parseUuid(data.quoteId, "quoteId");
  const expiresAt = data.expiresAt == null ? null : parseIsoTimestamp(data.expiresAt, "expiresAt");
  if (recipientId && (data.executable === true && !quoteId || data.executable === false && quoteId) ||
      quoteId && (!recipientId || recipient?.verified !== true || expiresAt === null || expiresAt !== validUntil)) {
    throw new Error("Unexpected recipient quote.");
  }
  if (!corridor.endsWith(currency) || typeof data.executable !== "boolean" || paybloFeeMinor !== "0" ||
      data.providerFeeMinor !== null || !recipientId && data.executable !== (validUntil !== null) ||
      (kind === "NOMINAL_USD_1_TO_1_USDC") !== (currency === "USD") ||
      (kind === "INDICATIVE_FX_NOT_EXECUTABLE" && (data.executable || collectionUsdcAtomic !== null || inr !== null)) ||
      (kind === INR_KIND && (data.executable !== (inr !== null) || (inr === null) !== (collectionUsdcAtomic === null) ||
        inr !== null && BigInt(collectionUsdcAtomic!) !== BigInt(inr.totalMinor) * BigInt(10_000))) ||
      (currency === "USD" && (indicative !== null || collectionUsdcAtomic === null ||
        BigInt(collectionUsdcAtomic) !== BigInt(recipientMinor) * BigInt(10_000)))) throw new Error("Invalid remittance terms.");
  return { corridor, currency, recipientMinor, recipientId, quoteId, kind, executable: data.executable, collectionUsdcAtomic, inr,
    validUntil: recipientId && !quoteId ? null : validUntil, indicative, paybloFeeMinor,
    liquidity: parseEnumValue(data.liquidity, "liquidity", ["AVAILABLE", "INSUFFICIENT", "UNKNOWN"] as const),
    reasons: readResponseArray(data.blockedReasons, "blockedReasons", 16, (v, p) => parseText(v, p, 160)) };
}

const REMITTANCE_STATES = ["QUOTE_AVAILABLE", "AWAITING_AUTHORIZATION", "CRYPTO_SUBMITTED", "CRYPTO_VERIFIED",
  "FIAT_DISPATCH_ELIGIBLE", "FIAT_PAYOUT_SUBMITTED", "FIAT_PAYOUT_PENDING", "PROVIDER_REPORTED_COMPLETION_SANDBOX",
  "FAILED", "REQUIRES_REVIEW", "CLOSED"] as const;

/** Inputs: value - Authenticated Core remittance. Returns: Bound amount, masked beneficiary, reference and sandbox settlement. Errors: Invalid settlement or amount. */
export function readRemittance(value: unknown) {
  const data = readResponseObject(value, "remittance");
  const amount = readResponseObject(data.amount, "amount");
  const recipient = readResponseObject(data.recipient, "recipient");
  const minor = parseAtomicAmount(amount.minor, "amount.minor");
  const collectionUsdcAtomic = parseAtomicAmount(amount.collectionUsdcAtomic, "amount.collectionUsdcAtomic");
  const accountLast4 = parseText(recipient.accountLast4, "accountLast4", 4);
  const settlement = parsePublicSettlementSummary(data.settlement);
  // 026: what the recipient is paid (USD cents or exact INR paise). An older Core omits it: then it is the USD amount.
  const delivered = data.recipientAmount === undefined ? { currency: "USD" as const, minor }
    : (() => { const r = readResponseObject(data.recipientAmount, "recipientAmount");
      return { currency: parseEnumValue(r.currency, "recipientAmount.currency", ["USD", "INR"] as const), minor: parseAtomicAmount(r.minor, "recipientAmount.minor") }; })();
  const inr = data.inr == null ? null : (() => { const t = readResponseObject(data.inr, "inr");
    return { referenceRate: parseText(t.referenceRate, "referenceRate", 24), conversionMinor: parseAtomicAmount(t.conversionMinor, "conversionMinor"),
      rateProtectionMinor: parseAtomicAmount(t.rateProtectionMinor, "rateProtectionMinor", { allowZero: true }),
      providerFeeMaxMinor: parseAtomicAmount(t.providerFeeMaxMinor, "providerFeeMaxMinor", { allowZero: true }) }; })();
  // Phase I costs and refund (027); an older Core omits them.
  const costs = data.costs == null ? null : (() => { const c = readResponseObject(data.costs, "costs");
    const opt = (v: unknown, p: string) => v == null ? null : parseAtomicAmount(v, p, { allowZero: true });
    const parsed = { estimatedConversionMinor: opt(c.estimatedConversionMinor, "estimatedConversionMinor"), maxCollectionMinor: parseAtomicAmount(c.maxCollectionMinor, "maxCollectionMinor"),
      reconciledProviderDebitMinor: opt(c.reconciledProviderDebitMinor, "reconciledProviderDebitMinor"), finalCustomerCostMinor: opt(c.finalCustomerCostMinor, "finalCustomerCostMinor"),
      refundOwedMinor: opt(c.refundOwedMinor, "refundOwedMinor"), paybloFeeMinor: "0" as const };
    if (c.paybloFeeMinor !== "0" || parsed.maxCollectionMinor !== minor || parsed.reconciledProviderDebitMinor !== null && BigInt(parsed.reconciledProviderDebitMinor) > BigInt(minor) ||
        parsed.refundOwedMinor !== null && parsed.reconciledProviderDebitMinor !== null &&
          BigInt(parsed.refundOwedMinor) + BigInt(parsed.reconciledProviderDebitMinor) !== BigInt(minor)) throw new Error("Invalid remittance costs.");
    return parsed; })();
  const refund = data.refund == null ? null : (() => { const r = readResponseObject(data.refund, "refund");
    const amountAtomic = parseAtomicAmount(r.amountAtomic, "refund.amountAtomic");
    if (BigInt(amountAtomic) > BigInt(collectionUsdcAtomic)) throw new Error("Refund exceeds the collection.");
    return { state: parseEnumValue(r.state, "refund.state", ["OWED", "AUTHORIZED", "SUBMITTED", "FINALIZED"] as const), amountAtomic,
      reason: parseEnumValue(r.reason, "refund.reason", ["UNUSED_FX_ALLOWANCE", "PAYOUT_FAILED"] as const),
      signature: r.signature == null ? null : parseText(r.signature, "refund.signature", 90),
      finalizedAt: r.finalizedAt == null ? null : parseIsoTimestamp(r.finalizedAt, "refund.finalizedAt") }; })();
  if ((delivered.currency === "INR") !== (inr !== null) || delivered.currency === "USD" && delivered.minor !== minor ||
      inr !== null && BigInt(inr.conversionMinor) + BigInt(inr.rateProtectionMinor) + BigInt(inr.providerFeeMaxMinor) !== BigInt(minor)) {
    throw new Error("Invalid remittance delivery terms.");
  }
  if (data.environment !== "SANDBOX" || amount.currency !== "USD" || settlement === null ||
      !/^[0-9]{4}$/u.test(accountLast4) || BigInt(minor) * BigInt(10_000) !== BigInt(collectionUsdcAtomic)) {
    throw new Error("Invalid sandbox remittance terms.");
  }
  return { remittanceId: parseUuid(data.remittanceId, "remittanceId"), quoteId: parseUuid(data.quoteId, "quoteId"),
    reference: parseSolanaAddress(data.reference, "reference"), environment: "SANDBOX" as const,
    state: parseEnumValue(data.state, "state", REMITTANCE_STATES), amount: { currency: "USD" as const, minor, collectionUsdcAtomic },
    // Same names as Core's response: the server proxy parses it and the browser parses the projection again.
    recipientAmount: delivered, inr, costs, refund,
    recipient: { recipientId: parseUuid(recipient.recipientId, "recipientId"), displayName: parseText(recipient.displayName, "displayName", 80),
      accountLast4 }, settlement, createdAt: parseIsoTimestamp(data.createdAt, "createdAt"),
    expiresAt: readNullable(data, "expiresAt", "remittance", parseIsoTimestamp) };
}

export type Remittance = ReturnType<typeof readRemittance>;

/** Inputs: value - Authenticated remittance index. Returns: Owner-scoped remittances. Errors: Malformed or oversized index. */
export function readRemittances(value: unknown) {
  return { items: readResponseArray(readResponseObject(value, "").items, "items", 50, readRemittance) };
}
