import {
  type AtomicAmount,
  type FundingQuote,
  type QuoteRequest,
  type QuoteSet,
  type ReferencePrice,
  DIRECT_QUOTE_TTL_SECONDS,
  WRAPPED_SOL_MINT,
  assertQuoteBatch,
  assertQuoteInvariants,
  compareEligibleFundingCosts,
  MARKET_DATA_MAX_AGE_SECONDS,
  computeBorrowEconomics,
  computeFundingEconomics,
  lamportLiabilities,
  recommendQuote,
  worstCaseFeeLamports,
  CONVERSION_QUOTE_TTL_SECONDS,
  CANDIDATE_PRICE_PROTECTION_POLICY,
  type PriceProtection,
  evaluatePriceProtection,
} from "@payblo/shared/v2";
import { createHash } from "node:crypto";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, newId, settlementAsset } from "./context.ts";
import { type IntentRow, associatedTokenAccount, bumpIntent, ownedIntent } from "./intents.ts";
import { ASSET_KEYS, marketKeyForMint } from "./market/coingecko.ts";
import { sharedSpent } from "./sponsor-ledger.ts";
import { span } from "./trace.ts";
import { adviseFunding, fundingDecision, fundingIntelligence } from "./smart-funding.ts";
import { type ConversionQuotePlan, planConversion } from "./conversion.ts";
import { type BorrowPlan, planBorrow } from "./lending.ts";

/**
 * Smart Funding quotes. The direct USDC route is real and priced; the
 * exact-input conversion route stays listed as unavailable until it passes
 * live qualification. Costs are computed with integer arithmetic from
 * CoinGecko reference prices; nothing here is estimated or invented.
 */

/** Signatures in a Payblo-paid direct transfer: fee payer and customer. */
const SPONSORED_SIGNATURES = 2;
/** Signatures in a customer-paid direct transfer: the customer only. */
const CUSTOMER_SIGNATURES = 1;

/**
 * Reports whether Payblo's fee payer can be offered now: a key is configured
 * and today's budget is not disabled or exhausted, counting the key's fees
 * paid on chain by any deployment that shares it (see sponsor-ledger.ts).
 *
 * Inputs:
 *   ctx - Service context.
 *   reserveLamports - Worst-case fee of one transaction.
 *   options - `indicative`: may answer from sponsor history up to INDICATIVE_SPONSOR_AGE_MS old (quotes only).
 *
 * Returns:
 *   True when sponsorship can be offered.
 *
 * Errors: DatabaseError from pg.
 */
export async function sponsorAvailable(ctx: V2Context, reserveLamports: bigint, options: { indicative?: boolean } = {}): Promise<boolean> {
  if (ctx.feePayer === null) return false;
  const period = periodStart(ctx.now());
  const budget = await ctx.pool.query<{ limit_lamports: string; reserved_lamports: string; spent_lamports: string; disabled: boolean }>(
    `SELECT limit_lamports, reserved_lamports, spent_lamports, disabled FROM v2_sponsor_budgets
      WHERE cluster = $1 AND sponsor_address = $2 AND period_start = $3::date`,
    [ctx.cluster, ctx.feePayer.address, period]);
  const row = budget.rows[0];
  if (row?.disabled === true) return false;
  let spent: bigint;
  try {
    // Spending by any deployment that shares this key counts against the budget.
    // An indicative answer (quote) may use sponsor history refreshed in the last INDICATIVE_SPONSOR_AGE_MS; it never
    // authorizes anything: prepare refreshes, and submit refreshes and reserves under the wallet lock.
    spent = await sharedSpent(ctx, ctx.pool, period, BigInt(row?.spent_lamports ?? "0"),
      options.indicative === true ? { maxAgeMs: INDICATIVE_SPONSOR_AGE_MS } : {});
  } catch {
    return false;
  }
  const limit = row === undefined ? ctx.config.dailyBudgetLamports : BigInt(row.limit_lamports);
  return BigInt(row?.reserved_lamports ?? "0") + spent + reserveLamports <= limit;
}

/** How old sponsor history may be for an indicative (quote) availability answer. */
export const INDICATIVE_SPONSOR_AGE_MS = 10_000;

/**
 * UTC day of a time, as the budget period.
 *
 * Inputs:
 *   now - Time.
 *
 * Returns:
 *   `YYYY-MM-DD`.
 *
 * Errors: None.
 */
export function periodStart(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Runs a quote round for an intent.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Payer.
 *   intentId - Intent id.
 *   request - Parsed body.
 *
 * Returns:
 *   The quote set, always 200 for a quotable intent.
 *
 * Errors:
 *   V2Error INVALID_STATE, INTENT_EXPIRED, NOT_FOUND; RpcUnavailableError.
 */
export async function quoteIntent(ctx: V2Context, principal: SessionPrincipal, intentId: string, request: QuoteRequest): Promise<QuoteSet> {
  const intent = await ownedIntent(ctx.pool, principal, intentId);
  if (!["CREATED", "QUOTED", "READY"].includes(intent.state)) throw new V2Error("INVALID_STATE", "This payment can no longer be quoted.");
  const now = ctx.now();
  if (intent.expires_at.getTime() <= now.getTime()) throw new V2Error("INTENT_EXPIRED", "This payment expired. Start again.");
  const asset = settlementAsset(intent.cluster as never);
  if (intent.mint !== asset.mint || intent.decimals !== asset.decimals) {
    throw new V2Error("INVALID_STATE", "This payment has an unsupported settlement asset.");
  }
  const payment = intent.amount_atomic as AtomicAmount;
  const wantsSol = intent.funding_preferences.allowConversion &&
    intent.funding_preferences.eligibleFundingMints.includes(WRAPPED_SOL_MINT) &&
    (request.fundingMints === null || request.fundingMints.includes(WRAPPED_SOL_MINT));
  const wantsDirect = request.fundingMints === null || request.fundingMints.includes(asset.mint);

  const customerAta = await associatedTokenAccount(intent.payer_wallet, asset.mint);
  const sponsoredFee = worstCaseFeeLamports(SPONSORED_SIGNATURES, ctx.config.computeUnitLimit, ctx.config.computeUnitPriceMicroLamports);
  // Sponsor availability (indicative) is read together with the balances and prices (PERF-01 B2).
  const sponsorRead = wantsDirect ? span("quote.sponsorAvailable", () => sponsorAvailable(ctx, sponsoredFee, { indicative: true })) : Promise.resolve(false);
  sponsorRead.catch(() => undefined);
  const [tokenAccount, lamportsRead, prices] = await span("quote.reads", () => Promise.all([
    ctx.rpc.getTokenAccount(customerAta),
    ctx.rpc.getLamports(intent.payer_wallet),
    ctx.prices.read([marketKeyForMint(intent.cluster as never, asset.mint) ?? ASSET_KEYS.USDC, ASSET_KEYS.SOL], now),
  ]));
  let usdcPrice = prices.get(marketKeyForMint(intent.cluster as never, asset.mint) ?? ASSET_KEYS.USDC) ?? null;
  let solPrice = prices.get(ASSET_KEYS.SOL) ?? null;
  const quotes: FundingQuote[] = [];
  const createdAt = now.toISOString() as never;
  const base = { intentId: intent.intent_id as never, cluster: intent.cluster as never, createdAt,
    settlement: { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: payment } };

  if (wantsDirect) {
    const quoteId = newId() as never;
    const available = tokenAccount.exists && tokenAccount.mint === asset.mint ? tokenAccount.amount : 0n;
    const sponsored = await sponsorRead;
    const customerFee = worstCaseFeeLamports(CUSTOMER_SIGNATURES, ctx.config.computeUnitLimit, ctx.config.computeUnitPriceMicroLamports);
    const shortfalls: NonNullable<FundingQuote["shortfalls"]> = [];
    if (available < BigInt(payment)) {
      shortfalls.push({ balance: "TOKEN", mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals,
        requiredAtomic: payment, availableAtomic: available.toString() as never, shortfallAtomic: (BigInt(payment) - available).toString() as never });
    }
    if (!sponsored && lamportsRead.lamports < customerFee) {
      shortfalls.push({ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9, requiredAtomic: customerFee.toString() as never,
        availableAtomic: lamportsRead.lamports.toString() as never, shortfallAtomic: (customerFee - lamportsRead.lamports).toString() as never });
    }
    if (shortfalls.length > 0) {
      quotes.push({ ...base, quoteId, route: "DIRECT", availability: "UNAVAILABLE", unavailableReason: "INSUFFICIENT_BALANCE", shortfalls,
        customerDebit: { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: null },
        fees: null, conversion: null, economics: null, expiresAt: null });
    } else {
      const zero = "0" as AtomicAmount;
      const liabilities = sponsored
        ? lamportLiabilities({ networkFeePayer: "PAYBLO", signatureFeeLamports: zero, priorityFeeLamports: zero, rentNonRecoverableLamports: zero, rentRecoverableLamports: zero })
        : lamportLiabilities({
            networkFeePayer: "CUSTOMER",
            signatureFeeLamports: (5_000n * BigInt(CUSTOMER_SIGNATURES)).toString() as never,
            priorityFeeLamports: (customerFee - 5_000n * BigInt(CUSTOMER_SIGNATURES)).toString() as never,
            rentNonRecoverableLamports: zero, rentRecoverableLamports: zero,
          });
      quotes.push({
        ...base, quoteId, route: "DIRECT", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
        customerDebit: { mint: asset.mint, symbol: asset.symbol, decimals: asset.decimals, amountAtomic: payment },
        fees: {
          feePayer: sponsored ? "PAYBLO" : "CUSTOMER", lamportLiabilities: liabilities, fundingLamports: zero,
          customerLamportsRequired: liabilities.totalLamports, paybloMaxFeeLamports: (sponsored ? sponsoredFee : 0n).toString() as never,
          serviceFeeAtomic: zero,
        },
        conversion: null,
        economics: computeFundingEconomics({
          settlementDecimals: asset.decimals, paymentAtomic: payment,
          funding: { decimals: asset.decimals, principalAtomic: payment, price: usdcPrice, assetKey: ASSET_KEYS.USDC },
          settlementPrice: usdcPrice, settlementAssetKey: ASSET_KEYS.USDC, solPrice, lamportLiabilities: liabilities,
          conversion: null, embeddedFees: [],
        }),
        expiresAt: new Date(now.getTime() + DIRECT_QUOTE_TTL_SECONDS * 1000).toISOString() as never,
      });
    }
  }
  let conversionPlan: ConversionQuotePlan | null = null;
  if (wantsSol) {
    const unavailable = (reason: FundingQuote["unavailableReason"], shortfalls: FundingQuote["shortfalls"] = null): FundingQuote => ({
      ...base, quoteId: newId() as never, route: "JUPITER_V2_EXACT_IN", availability: "UNAVAILABLE", unavailableReason: reason, shortfalls,
      customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: null }, fees: null, conversion: null, economics: null, expiresAt: null });
    if (ctx.conversion?.enabled !== true || ctx.jupiter == null) {
      // Conversions stay unavailable until an authorised mainnet qualification has passed and they are enabled.
      quotes.push(unavailable(intent.cluster === "solana-devnet" ? "CLUSTER_NOT_SUPPORTED" : "ROUTE_NOT_VERIFIED"));
    } else if (!(await ctx.rpc.getTokenAccount(intent.recipient_token_account)).exists) {
      quotes.push(unavailable("RECIPIENT_TOKEN_ACCOUNT_MISSING"));
    } else {
      try {
        let plan = await planConversion(ctx, intent);
        // Execution price protection (M6.2.5), before anything is signable: compare the executable terms with the market
        // reference. An elevated first deviation refreshes the reference and the executable quote once.
        const policy = ctx.priceProtectionPolicy ?? CANDIDATE_PRICE_PROTECTION_POLICY;
        const references = { sol: solPrice, usdc: usdcPrice };
        const protect = (p: ConversionQuotePlan, sol: ReferencePrice | null, usdc: ReferencePrice | null, afterRefresh: boolean) => evaluatePriceProtection({
          inputAtomic: p.inAmount, inputDecimals: 9, knownInputDecimals: 9, outputDecimals: asset.decimals, knownOutputDecimals: asset.decimals,
          expectedOutputAtomic: p.expectedOutput, minimumOutputAtomic: p.minimumOutput, slippageBps: p.build.slippageBps,
          inputReference: sol, outputReference: usdc, outputIsUsdStablecoin: true, solReference: sol,
          networkFeeLamports: p.signatureFeeLamports + p.priorityFeeLamports + p.rent.nonRecoverable, platformFeeAtomic: 0n,
          providerPriceImpactPct: p.build.priceImpactPct, quoteFetchedAt: p.fetchedAt ?? ctx.now(), afterRefresh, now: ctx.now(),
        }, policy);
        let protection: PriceProtection = protect(plan, references.sol, references.usdc, false);
        if (protection.decision === "REQUOTE_REQUIRED" && protection.reasons.includes("ELEVATED_DEVIATION")) {
          const [replanned, fresh] = await span("quote.priceProtectionRefresh", () => Promise.all([planConversion(ctx, intent),
            ctx.prices.read([marketKeyForMint(intent.cluster as never, asset.mint) ?? ASSET_KEYS.USDC, ASSET_KEYS.SOL], ctx.now())]));
          plan = replanned;
          references.sol = fresh.get(ASSET_KEYS.SOL) ?? null;
          references.usdc = fresh.get(marketKeyForMint(intent.cluster as never, asset.mint) ?? ASSET_KEYS.USDC) ?? null;
          protection = protect(plan, references.sol, references.usdc, true);
          usdcPrice = references.usdc;
          solPrice = references.sol;
          const direct = quotes.find((quote) => quote.route === "DIRECT" && quote.fees !== null);
          if (direct?.fees != null) {
            direct.economics = computeFundingEconomics({
              settlementDecimals: asset.decimals, paymentAtomic: payment,
              funding: { decimals: asset.decimals, principalAtomic: payment, price: usdcPrice, assetKey: ASSET_KEYS.USDC },
              settlementPrice: usdcPrice, settlementAssetKey: ASSET_KEYS.USDC, solPrice, lamportLiabilities: direct.fees.lamportLiabilities,
              conversion: null, embeddedFees: [],
            });
          }
        }
        const zero = "0" as AtomicAmount;
        const liabilities = lamportLiabilities({
          networkFeePayer: "CUSTOMER", signatureFeeLamports: plan.signatureFeeLamports.toString() as never,
          priorityFeeLamports: plan.priorityFeeLamports.toString() as never, rentNonRecoverableLamports: plan.rent.nonRecoverable.toString() as never,
          rentRecoverableLamports: plan.rent.recoverable.toString() as never,
        });
        const required = plan.inAmount + BigInt(liabilities.totalLamports);
        if (lamportsRead.lamports < required) {
          quotes.push(unavailable("INSUFFICIENT_BALANCE", [{ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9, requiredAtomic: required.toString() as never,
            availableAtomic: lamportsRead.lamports.toString() as never, shortfallAtomic: (required - lamportsRead.lamports).toString() as never }]));
        } else {
          const quoteId = newId() as never;
          const paymentBig = BigInt(payment);
          const impact = plan.build.priceImpactPct !== null && /^[0-9]+(\.[0-9]+)?$/.test(plan.build.priceImpactPct) ? plan.build.priceImpactPct : null;
          let expiresAtMs = now.getTime() + CONVERSION_QUOTE_TTL_SECONDS * 1000;
          if (protection.decision === "ELIGIBLE") {
            expiresAtMs = Math.min(expiresAtMs, Date.parse(protection.execution.quoteFetchedAt) + policy.maxQuoteAgeSeconds * 1000 + 1);
            for (const reference of [protection.reference.input, protection.reference.output, protection.reference.sol]) {
              if (reference !== null) expiresAtMs = Math.min(expiresAtMs, Date.parse(reference.observedAt) + policy.maxReferenceAgeSeconds * 1000 + 1);
            }
          }
          quotes.push({
            ...base, quoteId, route: "JUPITER_V2_EXACT_IN", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
            customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: plan.inAmount.toString() as never },
            fees: {
              feePayer: "CUSTOMER", lamportLiabilities: liabilities, fundingLamports: plan.inAmount.toString() as never,
              customerLamportsRequired: required.toString() as never, paybloMaxFeeLamports: zero, serviceFeeAtomic: zero,
            },
            conversion: {
              provider: "jupiter", api: "swap/v2/build", swapMode: "EXACT_IN", inputMint: WRAPPED_SOL_MINT, inputAtomic: plan.inAmount.toString() as never,
              outputMint: asset.mint, expectedOutputAtomic: plan.expectedOutput.toString() as never, minimumOutputAtomic: plan.minimumOutput.toString() as never,
              paymentAtomic: payment, expectedSurplusAtomic: (plan.expectedOutput - paymentBig).toString() as never,
              minimumSurplusAtomic: (plan.minimumOutput - paymentBig).toString() as never, surplusRecipient: "CUSTOMER",
              slippageBps: plan.build.slippageBps, priceImpactPct: impact as never, routeLabels: plan.build.routeLabels,
              providerContextSlot: (/^\d+$/.test(plan.build.contextSlot) ? plan.build.contextSlot : "0") as never, fetchedAt: now.toISOString() as never,
              minimumOutputEnforcement: "VERIFIED_IN_TRANSACTION",
            },
            economics: computeFundingEconomics({
              settlementDecimals: asset.decimals, paymentAtomic: payment,
              funding: { decimals: 9, principalAtomic: plan.inAmount.toString() as never, price: references.sol, assetKey: ASSET_KEYS.SOL },
              settlementPrice: references.usdc, settlementAssetKey: ASSET_KEYS.USDC, solPrice: references.sol, lamportLiabilities: liabilities,
              conversion: { expectedOutputAtomic: plan.expectedOutput.toString() as never, minimumOutputAtomic: plan.minimumOutput.toString() as never },
              embeddedFees: [],
            }),
            priceProtection: protection,
            expiresAt: new Date(expiresAtMs).toISOString() as never,
          });
          conversionPlan = plan;
        }
      } catch (error) {
        if (!(error instanceof V2Error)) throw error;
        if (error.code === "INSUFFICIENT_FUNDS" && error.details?.kind === "INSUFFICIENT_FUNDS") {
          quotes.push(unavailable("INSUFFICIENT_BALANCE", error.details.shortfalls));
        } else {
          quotes.push(unavailable(error.code === "PROVIDER_UNAVAILABLE" ? "NO_ROUTE" : "ROUTE_NOT_VERIFIED"));
        }
      }
    }
  }
  let borrowPlan: BorrowPlan | null = null;
  if (wantsSol && ctx.lending?.enabled === true && ctx.lend != null) {
    const unavailableBorrow = (reason: FundingQuote["unavailableReason"], shortfalls: FundingQuote["shortfalls"] = null): FundingQuote => ({
      ...base, quoteId: newId() as never, route: "JUPITER_LEND_BORROW", availability: "UNAVAILABLE", unavailableReason: reason, shortfalls,
      customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: null }, fees: null, conversion: null, borrow: null, economics: null, expiresAt: null });
    try {
      const plan = await planBorrow(ctx, intent);
      const zero = "0" as AtomicAmount;
      const liabilities = lamportLiabilities({
        networkFeePayer: "CUSTOMER", signatureFeeLamports: plan.signatureFeeLamports.toString() as never, priorityFeeLamports: plan.priorityFeeLamports.toString() as never,
        rentNonRecoverableLamports: plan.rentNonRecoverable.toString() as never, rentRecoverableLamports: plan.rentRecoverable.toString() as never,
      });
      const debit = BigInt(plan.terms.collateralAtomic) + BigInt(plan.terms.roundingLamports);
      const required = debit + BigInt(liabilities.totalLamports);
      const quoteId = newId() as never;
      quotes.push({
        ...base, quoteId, route: "JUPITER_LEND_BORROW", availability: "AVAILABLE", unavailableReason: null, shortfalls: null,
        // The SOL that leaves the wallet for the vault: the deposit and the vault's rounding.
        customerDebit: { mint: WRAPPED_SOL_MINT, symbol: "SOL", decimals: 9, amountAtomic: debit.toString() as never },
        fees: { feePayer: "CUSTOMER", lamportLiabilities: liabilities, fundingLamports: debit.toString() as never,
          customerLamportsRequired: required.toString() as never, paybloMaxFeeLamports: zero, serviceFeeAtomic: zero },
        conversion: null, borrow: plan.terms,
        economics: computeBorrowEconomics({ settlementDecimals: asset.decimals, paymentAtomic: payment, terms: plan.terms, usdcPrice, solPrice, lamportLiabilities: liabilities }),
        expiresAt: new Date(now.getTime() + CONVERSION_QUOTE_TTL_SECONDS * 1000).toISOString() as never,
      });
      borrowPlan = plan;
    } catch (error) {
      if (!(error instanceof V2Error)) throw error;
      if (error.code === "INSUFFICIENT_FUNDS" && error.details?.kind === "INSUFFICIENT_FUNDS") quotes.push(unavailableBorrow("INSUFFICIENT_BALANCE", error.details.shortfalls));
      else quotes.push(unavailableBorrow(error.code === "PROVIDER_UNAVAILABLE" ? "NO_ROUTE" : "ROUTE_NOT_VERIFIED"));
    }
  }
  assertQuoteBatch(quotes, base);
  for (const quote of quotes) assertQuoteInvariants(quote, payment, null);

  const market = [usdcPrice, solPrice].filter((p): p is ReferencePrice => p !== null);
  const adviceAt = ctx.now();
  const initialComparison = compareEligibleFundingCosts(quotes, adviceAt);
  const initial = recommendQuote(quotes, initialComparison, intent.funding_preferences, adviceAt);
  // The advisor runs before the database lock and before any authorization.
  const advised = ctx.smartFunding === undefined ? null : await span("quote.advisor", () => adviseFunding(ctx, {
    quotes, comparison: initialComparison, preferences: intent.funding_preferences, market, now: adviceAt,
  }, ctx.smartFunding!));

  return span("quote.commit", () => withTransaction(ctx.pool, async (client) => {
    const locked = await ownedIntent(client, principal, intentId, true);
    const committedAt = ctx.now();
    assertFundingIntentCurrent(intent, locked, committedAt);
    const comparison = compareEligibleFundingCosts(quotes, committedAt);
    const deterministic = recommendQuote(quotes, comparison, locked.funding_preferences, committedAt);
    const sameOptions = initial.evidence.quoteIds.length === deterministic.evidence.quoteIds.length &&
      initial.evidence.quoteIds.every((id, i) => id === deterministic.evidence.quoteIds[i]);
    const recommendation = sameOptions && advised !== null ? advised.recommendation : deterministic;
    const advisory = advised === null ? null : sameOptions ? advised.advisory :
      { ...advised.advisory, status: "FAILED" as const, reason: "STALE_QUOTE_SET" };
    for (const quote of quotes) {
      await insertQuote(client, quote, locked, ctx.config.computeUnitLimit, ctx.config.computeUnitPriceMicroLamports,
        quote.route === "JUPITER_V2_EXACT_IN" ? conversionPlan : null, quote.route === "JUPITER_LEND_BORROW" ? borrowPlan : null);
    }
    await client.query(
      `INSERT INTO v2_quote_recommendations (recommendation_id, intent_id, cluster, recommended_quote_id, mode, reasons, explanation, evidence, comparison, model, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [newId(), intentId, locked.cluster, recommendation.quoteId, recommendation.mode, recommendation.reasons, recommendation.explanation,
        JSON.stringify({ ...recommendation.evidence, ...(advisory === null ? {} : { advisory }),
          ...(recommendation.quoteId !== deterministic.quoteId || recommendation.mode !== deterministic.mode ? { deterministicQuoteId: deterministic.quoteId } : {}) }),
        JSON.stringify(comparison), sameOptions ? advised?.model ?? null : null, committedAt]);
    const updated = await bumpIntent(client, intentId, committedAt, locked.state === "READY" ? {} : { state: "QUOTED" });
    const freshMarket = market.map((price) => ({ ...price, stale: price.stale ||
      committedAt.getTime() - Date.parse(price.observedAt) > MARKET_DATA_MAX_AGE_SECONDS * 1000 }));
    return { intentId: base.intentId, intentVersion: updated.version, quotes, recommendation, comparison, market: freshMarket,
      generatedAt: committedAt.toISOString() as never, intelligence: fundingIntelligence(advisory, recommendation, freshMarket),
      decision: fundingDecision({ quotes, comparison, recommendation, market: freshMarket, now: committedAt, history: advised?.history ?? null }) };
  }));
}

/**
 * Checks the owned intent again under its row lock before storing a quote decision.
 *
 * Inputs:
 *   initial - The intent version used to build the options.
 *   locked - The latest owned row, held under lock.
 *   now - Trusted clock time when the lock is acquired.
 *
 * Returns: Nothing.
 *
 * Errors: V2Error if the intent is expired, no longer quotable, or must be requoted.
 */
export function assertFundingIntentCurrent(initial: IntentRow, locked: IntentRow, now: Date): void {
  if (!["CREATED", "QUOTED", "READY"].includes(locked.state)) throw new V2Error("INVALID_STATE", "This payment can no longer be quoted.");
  if (locked.expires_at.getTime() <= now.getTime()) throw new V2Error("INTENT_EXPIRED", "This payment expired. Start again.");
  if (locked.version !== initial.version || locked.intent_id !== initial.intent_id || locked.cluster !== initial.cluster ||
      locked.mint !== initial.mint || locked.amount_atomic !== initial.amount_atomic || locked.decimals !== initial.decimals ||
      locked.payer_wallet !== initial.payer_wallet || locked.recipient_token_account !== initial.recipient_token_account) {
    throw new V2Error("REQUOTE_REQUIRED", "The payment changed. Get a new quote.");
  }
}

/**
 * Stores one quote exactly as returned.
 *
 * Inputs:
 *   client - Transaction client.
 *   quote - The quote.
 *   intent - Its intent.
 *   computeUnitLimit - Compute budget the prepared transaction will use.
 *   computeUnitPrice - Priority price in micro-lamports.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError from pg (the schema re-checks every invariant).
 */
async function insertQuote(
  client: import("pg").PoolClient,
  quote: FundingQuote,
  intent: IntentRow,
  computeUnitLimit: number,
  computeUnitPrice: bigint,
  plan: ConversionQuotePlan | null = null,
  borrow: BorrowPlan | null = null,
): Promise<void> {
  const fees = quote.fees;
  const l = fees?.lamportLiabilities ?? null;
  const c = quote.conversion;
  // NOT_APPLICABLE is never stored (no conversion); everything else is stored with its digest and bound at prepare.
  const protection = quote.priceProtection === undefined || quote.priceProtection === null || quote.priceProtection.decision === "NOT_APPLICABLE"
    ? null : quote.priceProtection;
  await client.query(
    `INSERT INTO v2_funding_quotes (
       quote_id, intent_id, cluster, route, availability, unavailable_reason, shortfalls, debit_mint, debit_decimals, debit_atomic,
       settlement_mint, settlement_atomic, fee_payer, signature_fee_lamports, priority_fee_lamports, rent_nonrecoverable_lamports,
       rent_recoverable_lamports, funding_lamports, customer_lamports_required, payblo_max_fee_lamports, compute_unit_limit,
       compute_unit_price_micro_lamports, economics, market_evidence, created_at, expires_at,
       swap_expected_output_atomic, swap_minimum_output_atomic, min_output_enforcement, slippage_bps, price_impact_pct, provider, provider_api,
       provider_context_slot, provider_response${protection === null ? "" : ", price_protection, price_protection_decision, price_protection_sha256"})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, '[]', $24, $25,
       $26, $27, $28, $29, $30, $31, $32, $33, $34${protection === null ? "" : ", $35, $36, $37"})`,
    [
      quote.quoteId, intent.intent_id, intent.cluster, quote.route, quote.availability, quote.unavailableReason,
      quote.shortfalls === null ? null : JSON.stringify(quote.shortfalls), quote.customerDebit.mint, quote.customerDebit.decimals,
      quote.customerDebit.amountAtomic, quote.settlement.mint, quote.settlement.amountAtomic, fees?.feePayer ?? null,
      l?.signatureFeeLamports ?? null, l?.priorityFeeLamports ?? null, l?.rentNonRecoverableLamports ?? null,
      l?.rentRecoverableLamports ?? null, fees?.fundingLamports ?? null, fees?.customerLamportsRequired ?? null,
      fees?.paybloMaxFeeLamports ?? null, quote.availability === "AVAILABLE" ? (plan?.computeUnitLimit ?? borrow?.computeUnitLimit ?? computeUnitLimit) : null,
      quote.availability === "AVAILABLE" ? (plan?.computeUnitPriceMicroLamports ?? borrow?.computeUnitPriceMicroLamports ?? computeUnitPrice).toString() : null,
      quote.economics === null ? null : JSON.stringify(quote.economics), quote.createdAt, quote.expiresAt,
      c?.expectedOutputAtomic ?? null, c?.minimumOutputAtomic ?? null, c?.minimumOutputEnforcement ?? null, c?.slippageBps ?? null, c?.priceImpactPct ?? null,
      c === null ? (borrow === null ? null : "jupiter") : "jupiter",
      c === null ? (borrow === null ? null : "lend/v1/borrow/operate-instructions") : "swap/v2/build", c?.providerContextSlot ?? null,
      plan !== null ? JSON.stringify({ build: plan.build, wsolExists: plan.wsolExists, usdcAccountExists: plan.usdcAccountExists,
        measuredUnits: plan.measured.unitsConsumed, bytes: plan.bytes })
        : borrow !== null ? JSON.stringify({ terms: borrow.terms, lendInstructions: borrow.lendInstructions, lookupTables: borrow.lookupTables,
          wsolExists: borrow.wsolExists, usdcAccountExists: borrow.usdcAccountExists, measuredUnits: borrow.unitsConsumed, bytes: borrow.bytes }) : null,
      ...(protection === null ? [] : [JSON.stringify(protection), protection.decision,
        createHash("sha256").update(JSON.stringify(protection)).digest()]),
    ],
  );
}
