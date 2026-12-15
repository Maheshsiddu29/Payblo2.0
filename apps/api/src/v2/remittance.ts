import { USD_SANDBOX_MAX_PAYOUT_CENTS, type FiatSettlementStatus } from "@payblo/shared/v2";
import { RapydError, minorUnits, requestWith } from "../providers/rapyd.ts";
import { type V2Context, V2Error } from "./context.ts";
import { USD_PAYOUT_METHOD } from "./settlement/rapyd-usd.ts";
import { INR_MAX_PAISE, INR_MIN_PAISE, INR_PAYOUT_METHOD, INR_QUOTE_KIND, inrExecutable, inrQuoteTerms, parseRate } from "./settlement/inr.ts";

/**
 * International remittance: corridors, settlement-route evaluation, quotes and the lifecycle (P0-5).
 *
 * One financial path: a remittance collects USDC on Solana through the same intent, quote, prepare and submit flow as
 * a payment, and pays the recipient through the same obligation, liquidity reservation and payout dispatcher as a
 * USD bank invoice (settlement/). Nothing here moves money.
 *
 * What exists, stated as it is (2026-12-14):
 * - One payout provider account: Rapyd **Sandbox**. Production access is unavailable, and Rapyd lists crypto
 *   service providers and MSBs as restricted. So no corridor is live-executable, and none is offered as one.
 * - US / USD, `us_standard_ach_bank`: sandbox-executable end to end with devnet collection (the existing USD bank
 *   settlement). Standard ACH is not an instant rail. Sandbox completion is simulated; it is not bank credit.
 * - IN / INR bank: Rapyd Sandbox returns an **indicative** FX rate (`GET /v1/fx_rates`): no fee, no expiry, not
 *   executable. v2 has no INR obligation or INR liquidity pool (migration 015 pins USD), so INR stays quote-only.
 * - Cashfree: no credentials. No other provider exists, and none is invented to look like a choice.
 * With one provider per corridor there is nothing to rank: the evaluation says so, and the advisor is not consulted.
 */

export type CorridorKey = "US-USD" | "IN-INR";
export type Preference = "LOWEST_COST" | "FASTEST";

export type SettlementRoute = {
  provider: "rapyd";
  environment: "SANDBOX";
  deliveryMethod: string;
  /** Live money movement through this route: never true while only sandbox access exists. */
  liveExecutable: false;
  /** The sandbox flow can run end to end here (devnet collection, sandbox payout) given the runtime configuration. */
  sandboxExecutable: boolean;
  quoteKind: "NOMINAL_USD_1_TO_1_USDC" | "INDICATIVE_FX_NOT_EXECUTABLE" | typeof INR_QUOTE_KIND;
  /** Provider description of delivery time; not a measurement. Null when the provider gives none. */
  expectedDelivery: string;
  instantRail: false;
  providerFeeMinor: null;
  providerFeeNote: string;
  limits: { maxRecipientMinor: number | null; minRecipientMinor?: number };
  liquidity: { observedAvailableMinor: number | null; observedAt: string | null; label: "SANDBOX_WALLET" } | null;
  /** Payout outcomes recorded by this database (sandbox only; never mixed with production). */
  verifiedHistory: { environment: "SANDBOX"; completed: number; failed: number; review: number; open: number } | null;
  restrictions: string[];
  blockedReasons: string[];
};

export type CorridorEvaluation = {
  country: string;
  currency: string;
  preference: Preference;
  routes: SettlementRoute[];
  /** NO_ROUTE, ONLY_ROUTE (nothing to rank) or RANKED. Ranking needs at least two genuinely eligible routes. */
  decision: "NO_ROUTE" | "ONLY_ROUTE" | "RANKED";
  recommendedRouteIndex: number | null;
  /** Whether a live (production) executable recommendation exists. */
  liveRecommendation: false;
  advisor: "NOT_CONSULTED";
  advisorReason: "SINGLE_PROVIDER" | "NO_ELIGIBLE_ROUTE";
};

const RESTRICTIONS = [
  "Rapyd Sandbox only: production access not granted",
  "Rapyd lists crypto service providers and MSBs as restricted for production",
];

async function usdHistory(ctx: V2Context): Promise<SettlementRoute["verifiedHistory"]> {
  if (ctx.settlement == null) return null;
  const row = (await ctx.pool.query<{ completed: string; failed: string; review: string; open: string }>(
    `SELECT count(*) FILTER (WHERE state = 'SANDBOX_COMPLETED') AS completed, count(*) FILTER (WHERE state = 'PAYOUT_FAILED') AS failed,
            count(*) FILTER (WHERE state = 'RECONCILIATION_REQUIRED') AS review,
            count(*) FILTER (WHERE state IN ('PAYOUT_PENDING', 'SUBMITTED', 'PAYOUT_ACCEPTED')) AS open
       FROM v2_usd_payouts WHERE pool_id = $1 AND environment = 'SANDBOX'`, [ctx.settlement.config.poolId])).rows[0]!;
  return { environment: "SANDBOX", completed: Number(row.completed), failed: Number(row.failed), review: Number(row.review), open: Number(row.open) };
}

async function usdLiquidity(ctx: V2Context): Promise<SettlementRoute["liquidity"]> {
  if (ctx.settlement == null) return null;
  const row = (await ctx.pool.query<{ observed_available_cents: string | null; observed_at: Date | null }>(
    `SELECT observed_available_cents, observed_at FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [ctx.settlement.config.poolId])).rows[0];
  return { observedAvailableMinor: row?.observed_available_cents == null ? null : Number(row.observed_available_cents),
    observedAt: row?.observed_at?.toISOString() ?? null, label: "SANDBOX_WALLET" };
}

/**
 * Evaluates the settlement routes for a recipient country and currency.
 *
 * Inputs:
 *   ctx - Service context.
 *   input - ISO country, currency and the customer's cost-versus-speed preference.
 *
 * Returns:
 *   Every route that exists for the corridor, eligible or blocked, with the reason, and the decision.
 *
 * Errors:
 *   V2Error VALIDATION - An unknown corridor.
 */
export async function evaluateCorridor(ctx: V2Context, input: { country: string; currency: string; preference?: Preference }): Promise<CorridorEvaluation> {
  const country = input.country.toUpperCase();
  const currency = input.currency.toUpperCase();
  const preference = input.preference ?? "LOWEST_COST";
  const key = `${country}-${currency}`;
  const routes: SettlementRoute[] = [];
  if (key === "US-USD") {
    const sandboxExecutable = ctx.settlement != null && ctx.cluster === "solana-devnet";
    routes.push({
      provider: "rapyd", environment: "SANDBOX", deliveryMethod: USD_PAYOUT_METHOD, liveExecutable: false, sandboxExecutable,
      quoteKind: "NOMINAL_USD_1_TO_1_USDC", expectedDelivery: "Standard ACH (provider description: business days); sandbox completion is simulated",
      instantRail: false, providerFeeMinor: null, providerFeeNote: "Sandbox payouts report no fee; production fees are unknown without production access",
      limits: { maxRecipientMinor: USD_SANDBOX_MAX_PAYOUT_CENTS }, liquidity: await usdLiquidity(ctx), verifiedHistory: await usdHistory(ctx),
      restrictions: RESTRICTIONS,
      blockedReasons: [
        ...(ctx.settlement == null ? ["USD_SETTLEMENT_NOT_CONFIGURED"] : []),
        ...(ctx.cluster !== "solana-devnet" ? ["SANDBOX_SETTLEMENT_IS_DEVNET_ONLY"] : []),
        ...(ctx.settlement != null && !ctx.settlement.config.payoutExecution ? ["PAYOUT_EXECUTION_SWITCH_OFF"] : []),
        "PRODUCTION_PROVIDER_ACCESS_REQUIRED",
      ],
    });
  } else if (key === "IN-INR") {
    // 026: Sandbox-executable when enabled. Paid from the existing USD pool (Rapyd converts from the USD ewallet), so the
    // liquidity and history shown are the USD pool's. The INR amount is exact; the USD debit is bounded by the quote.
    const inr = ctx.settlement?.config.inr;
    const enabled = inr?.enabled === true;
    // Payblo never collects for a payout path it cannot complete: executable only when the INR sender is configured and
    // the unconfirmed-FX flow is qualified (fail closed, R1 2026-12-15).
    const sandboxExecutable = ctx.settlement != null && ctx.cluster === "solana-devnet" && inrExecutable(inr);
    routes.push({
      provider: "rapyd", environment: "SANDBOX", deliveryMethod: INR_PAYOUT_METHOD, liveExecutable: false, sandboxExecutable,
      quoteKind: sandboxExecutable ? INR_QUOTE_KIND : "INDICATIVE_FX_NOT_EXECUTABLE",
      expectedDelivery: "Bank transfer (provider description); sandbox completion is simulated, not a bank credit", instantRail: false,
      providerFeeMinor: null, providerFeeNote: "The quote caps the provider fee; the historical Sandbox INR payout reported none",
      limits: { maxRecipientMinor: Number(INR_MAX_PAISE), minRecipientMinor: Number(INR_MIN_PAISE) },
      liquidity: sandboxExecutable ? await usdLiquidity(ctx) : null, verifiedHistory: sandboxExecutable ? await usdHistory(ctx) : null, restrictions: RESTRICTIONS,
      blockedReasons: [
        ...(ctx.settlement == null ? ["USD_SETTLEMENT_NOT_CONFIGURED"] : []),
        ...(ctx.cluster !== "solana-devnet" ? ["SANDBOX_SETTLEMENT_IS_DEVNET_ONLY"] : []),
        ...(!enabled ? ["INR_REMITTANCE_DISABLED"] : []),
        ...(enabled && typeof inr?.senderId !== "string" ? ["INR_SENDER_NOT_CONFIGURED"] : []),
        ...(enabled && inr?.confirmationQualified !== true ? ["INR_FX_CONFIRMATION_UNQUALIFIED"] : []),
        ...(ctx.settlement != null && !ctx.settlement.config.payoutExecution ? ["PAYOUT_EXECUTION_SWITCH_OFF"] : []),
        "PRODUCTION_PROVIDER_ACCESS_REQUIRED",
      ],
    });
  } else {
    throw new V2Error("VALIDATION_FAILED", "Payblo has no route for this country and currency.", null, "corridor");
  }
  // Preference cannot change anything with one provider per corridor; it is recorded, not used to pretend a choice.
  const eligible = routes.filter((r) => r.sandboxExecutable);
  return {
    country, currency, preference, routes,
    decision: eligible.length === 0 ? "NO_ROUTE" : eligible.length === 1 ? "ONLY_ROUTE" : "RANKED",
    recommendedRouteIndex: eligible.length === 0 ? null : routes.indexOf(eligible[0]!),
    liveRecommendation: false, advisor: "NOT_CONSULTED", advisorReason: eligible.length === 0 ? "NO_ELIGIBLE_ROUTE" : "SINGLE_PROVIDER",
  };
}

export type RemittanceQuote = {
  corridor: CorridorKey;
  recipientAmount: { currency: string; minor: string };
  /** What the sender's crypto collection must settle, in USDC atomic units, or null when no executable figure exists. */
  collectionUsdcAtomic: string | null;
  kind: "NOMINAL_USD_1_TO_1_USDC" | "INDICATIVE_FX_NOT_EXECUTABLE" | typeof INR_QUOTE_KIND;
  executable: boolean;
  /**
   * INR (026), executable quotes only. Every figure in USD cents. totalMinor = conversion + rateProtection + providerFeeMax is
   * what the sender pays (USDC) and the most the treasury can be debited. Unused rate protection and fee allowance are
   * maximum authorizations, not fees: after provider reconciliation the unused part is owed back to the customer as a
   * refund (residualPolicy, migration 027). Payblo's Phase I fee is zero. The recipient always receives exactly recipientAmount.
   */
  inr: { referenceRate: string; conversionMinor: string; rateProtectionMinor: string; providerFeeMaxMinor: string; totalMinor: string;
    maxRateMoveBps: number; residualPolicy: "RETURNED_TO_CUSTOMER"; observedAt: string } | null;
  /** Indicative provider rate (recipient currency per USD) and its USD figure, for INR only. */
  indicative: { rate: string; usdMinor: string; observedAt: string; source: "rapyd-sandbox fx_rates" } | null;
  paybloFeeMinor: "0";
  providerFeeMinor: null;
  /** When an executable figure stops being valid; null for indicative figures. */
  validUntil: string | null;
  liquidity: "AVAILABLE" | "INSUFFICIENT" | "UNKNOWN";
  blockedReasons: string[];
};

const fxCache = new Map<string, { at: number; value: RemittanceQuote["indicative"] }>();

/**
 * Quotes a remittance for a desired recipient amount. Reads only; reserves nothing.
 *
 * Inputs:
 *   ctx - Service context.
 *   input - Corridor and recipient amount in minor units.
 *
 * Returns:
 *   The quote, executable only for the sandbox USD corridor with settlement configured on devnet.
 *
 * Errors:
 *   V2Error VALIDATION - Unknown corridor or amount.
 */
export async function quoteRemittance(ctx: V2Context, input: { country: string; currency: string; recipientMinor: string },
  transport: typeof fetch = fetch): Promise<RemittanceQuote> {
  if (!/^[1-9]\d{0,9}$/.test(input.recipientMinor)) throw new V2Error("VALIDATION_FAILED", "Enter a whole amount in minor units.", null, "recipientMinor");
  const evaluation = await evaluateCorridor(ctx, input);
  const route = evaluation.routes[0]!;
  const minor = BigInt(input.recipientMinor);
  if (evaluation.currency === "USD") {
    const blocked = [...route.blockedReasons];
    if (minor > BigInt(USD_SANDBOX_MAX_PAYOUT_CENTS)) blocked.push("ABOVE_SANDBOX_PAYOUT_LIMIT");
    const available = route.liquidity?.observedAvailableMinor ?? null;
    const executable = route.sandboxExecutable && minor <= BigInt(USD_SANDBOX_MAX_PAYOUT_CENTS);
    return {
      corridor: "US-USD", recipientAmount: { currency: "USD", minor: minor.toString() }, collectionUsdcAtomic: (minor * 10_000n).toString(),
      kind: "NOMINAL_USD_1_TO_1_USDC", executable, indicative: null, inr: null, paybloFeeMinor: "0", providerFeeMinor: null,
      validUntil: executable ? new Date(ctx.now().getTime() + 120_000).toISOString() : null,
      liquidity: available === null ? "UNKNOWN" : BigInt(available) >= minor ? "AVAILABLE" : "INSUFFICIENT", blockedReasons: blocked,
    };
  }
  // INR (026): executable in Sandbox when enabled. The provider's indication for exactly this amount gives the conversion
  // cost; the sender authorizes conversion + rate protection + provider fee cap, which also bounds the treasury debit.
  if (route.sandboxExecutable && ctx.settlement?.config.inr !== undefined) {
    const blocked = [...route.blockedReasons];
    if (minor < INR_MIN_PAISE || minor > INR_MAX_PAISE) blocked.push("INR_AMOUNT_OUT_OF_RANGE");
    let observed: { rate: string; sellCents: bigint; observedAt: Date } | null = null;
    if (!blocked.includes("INR_AMOUNT_OUT_OF_RANGE")) {
      try {
        const settlement = ctx.settlement;
        const run = () => settlement.provider.indicateInr(minor);
        observed = settlement.limiter === undefined ? await run() : await settlement.limiter.withPriority("background", run);
      } catch {
        blocked.push("INDICATIVE_FX_UNAVAILABLE");
      }
    }
    const rate = observed === null ? null : parseRate(observed.rate);
    const computed = observed === null || rate === null ? null : inrQuoteTerms(minor, { rate, sellCents: observed.sellCents }, ctx.settlement.config.inr);
    if (computed !== null && !computed.ok) blocked.push(computed.reason);
    const terms = computed?.ok === true ? computed.terms : null;
    const available = route.liquidity?.observedAvailableMinor ?? null;
    return {
      corridor: "IN-INR", recipientAmount: { currency: "INR", minor: minor.toString() }, collectionUsdcAtomic: terms?.collectionAtomic.toString() ?? null,
      kind: INR_QUOTE_KIND, executable: terms !== null,
      indicative: observed === null ? null : { rate: observed.rate, usdMinor: observed.sellCents.toString(), observedAt: observed.observedAt.toISOString(), source: "rapyd-sandbox fx_rates" },
      inr: terms === null ? null : { referenceRate: terms.rate.toString(), conversionMinor: terms.conversionCents.toString(), rateProtectionMinor: terms.rateProtectionCents.toString(),
        providerFeeMaxMinor: terms.providerFeeMaxCents.toString(), totalMinor: terms.debitMaxCents.toString(), maxRateMoveBps: terms.maxMoveBps,
        residualPolicy: "RETURNED_TO_CUSTOMER", observedAt: observed!.observedAt.toISOString() },
      paybloFeeMinor: "0", providerFeeMinor: null, validUntil: terms === null ? null : new Date(ctx.now().getTime() + 120_000).toISOString(),
      liquidity: terms === null || available === null ? "UNKNOWN" : BigInt(available) >= terms.debitMaxCents ? "AVAILABLE" : "INSUFFICIENT", blockedReasons: blocked,
    };
  }
  // INR while disabled: an indicative sandbox rate when the Rapyd keys are configured; never an executable figure.
  let indicative: RemittanceQuote["indicative"] = null;
  const blocked = [...route.blockedReasons];
  const credentials = ctx.settlement?.webhookCredentials ?? null;
  if (credentials === null) blocked.push("RAPYD_NOT_CONFIGURED_FOR_INDICATIVE_FX");
  else {
    const cached = fxCache.get(input.recipientMinor);
    if (cached !== undefined && Date.now() - cached.at < 60_000) indicative = cached.value;
    else {
      try {
        const run = async () => requestWith(credentials, transport)("GET", "/v1/fx_rates?" + new URLSearchParams({ action_type: "payout",
          buy_currency: "INR", sell_currency: "USD", fixed_side: "buy", amount: (Number(minor) / 100).toFixed(2) }));
        const limiter = ctx.settlement?.limiter;
        const data = (limiter === undefined ? await run() : await limiter.withPriority("background", run)) as Record<string, unknown>;
        const usd = minorUnits(data.sell_amount);
        if (data.buy_currency !== "INR" || data.sell_currency !== "USD" || usd === null || typeof data.rate !== "number" && typeof data.rate !== "string") {
          throw new RapydError("evidence", "unusable indication");
        }
        indicative = { rate: String(data.rate), usdMinor: usd.toString(), observedAt: new Date().toISOString(), source: "rapyd-sandbox fx_rates" };
        fxCache.set(input.recipientMinor, { at: Date.now(), value: indicative });
      } catch {
        blocked.push("INDICATIVE_FX_UNAVAILABLE");
      }
    }
  }
  return {
    corridor: "IN-INR", recipientAmount: { currency: "INR", minor: minor.toString() }, collectionUsdcAtomic: null, kind: "INDICATIVE_FX_NOT_EXECUTABLE",
    executable: false, indicative, inr: null, paybloFeeMinor: "0", providerFeeMinor: null, validUntil: null, liquidity: "UNKNOWN", blockedReasons: blocked,
  };
}

/** The remittance lifecycle the API can actually report, mapped from the settlement status. */
export const REMITTANCE_STATES = [
  "QUOTE_AVAILABLE", "AWAITING_AUTHORIZATION", "CRYPTO_SUBMITTED", "CRYPTO_VERIFIED", "FIAT_DISPATCH_ELIGIBLE", "FIAT_PAYOUT_SUBMITTED",
  "FIAT_PAYOUT_PENDING", "PROVIDER_REPORTED_COMPLETION_SANDBOX", "FAILED", "REQUIRES_REVIEW", "CLOSED",
] as const;
export type RemittanceState = (typeof REMITTANCE_STATES)[number];

/**
 * Maps a fiat settlement status to the remittance lifecycle. There is no "delivered" state: no qualifying evidence of
 * beneficiary credit exists (sandbox completion is simulated), and a finalized USDC collection is never fiat delivery.
 * RETURNED is reported by the provider as a failed status and appears here as FAILED with the payout's failure code.
 *
 * Inputs:
 *   status - FiatSettlementStatus.
 *   payoutExecution - Whether the payout switch is on (PAYOUT_PENDING means submitted only when it is).
 *
 * Returns: The remittance state.
 *
 * Errors: None.
 */
export function remittanceStateOf(status: FiatSettlementStatus, payoutExecution: boolean): RemittanceState {
  switch (status) {
    case "AWAITING_PAYMENT": case "USD_LIQUIDITY_RESERVED": return "QUOTE_AVAILABLE";
    case "AWAITING_CUSTOMER_AUTHORIZATION": return "AWAITING_AUTHORIZATION";
    case "BLOCKCHAIN_SUBMITTED": return "CRYPTO_SUBMITTED";
    case "BLOCKCHAIN_VERIFIED": return "CRYPTO_VERIFIED";
    case "PAYOUT_PENDING": return payoutExecution ? "FIAT_PAYOUT_SUBMITTED" : "FIAT_DISPATCH_ELIGIBLE";
    case "PAYOUT_ACCEPTED": return "FIAT_PAYOUT_PENDING";
    case "SANDBOX_PAYOUT_COMPLETED": return "PROVIDER_REPORTED_COMPLETION_SANDBOX";
    case "PAYOUT_FAILED": return "FAILED";
    case "RECONCILIATION_REQUIRED": return "REQUIRES_REVIEW";
    case "INVOICE_CLOSED": return "CLOSED";
  }
}
