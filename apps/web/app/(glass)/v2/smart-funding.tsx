import {
  LEND_DISCLOSURE, atomicFromBigInt, atomicToDecimal, type FundingQuote, type LendTerms, type PreparedTransactionView, type QuoteSet,
} from "@payblo/shared/v2";
import { FUNDING_RISKS, type FundingOption, type FundingQuoteSet } from "./funding-intelligence.ts";
import { displayToken } from "./presentation.tsx";

const NAMES = {
  DIRECT: "Pay USDC",
  JUPITER_V2_EXACT_IN: "Convert SOL with Jupiter",
  JUPITER_LEND_BORROW: "Borrow USDC with Jupiter Lend",
} as const;
const UNAVAILABLE: Record<NonNullable<FundingQuote["unavailableReason"]>, string> = {
  INSUFFICIENT_BALANCE: "Insufficient wallet balance.",
  NO_ROUTE: "The provider has no executable route.",
  ROUTE_NOT_VERIFIED: "This route is not enabled or verified for this payment.",
  CLUSTER_NOT_SUPPORTED: "Unavailable on this network.",
  ASSET_NOT_ELIGIBLE: "This asset is ineligible for this payment.",
  SLIPPAGE_ABOVE_LIMIT: "The quote exceeds the permitted slippage.",
  PROVIDER_UNAVAILABLE: "The funding provider is unavailable.",
  RECIPIENT_TOKEN_ACCOUNT_MISSING: "The merchant’s USDC account is unavailable.",
  CONVERSION_DISABLED_BY_USER: "Conversion is disabled in your preferences.",
};
const MAX_PRICE_AGE_MS = 120_000;

/** Inputs: route - Validated funding route. Returns: Payment method name. Errors: None. */
export function fundingName(route: FundingQuote["route"]) {
  return NAMES[route];
}

/**
 * Inputs: quote - Validated quote. deadline - Optional deadline on this device's clock (M6.6 D-08: derived from the
 * server's validity window, so device clock skew cannot expire a fresh quote); defaults to expiresAt.
 * Returns: Whether the enabled mainnet route or direct quote can be considered for authorization. Errors: None.
 */
export function isExecutableFundingQuote(quote: FundingOption, deadline?: number) {
  if (quote.priceProtectionBlock || quote.availability !== "AVAILABLE" || quote.fees === null || quote.expiresAt === null ||
      (deadline ?? Date.parse(quote.expiresAt)) <= Date.now() || quote.customerDebit.amountAtomic === null) return false;
  if (quote.route === "DIRECT") {
    return !quote.borrow && quote.conversion === null && quote.customerDebit.symbol === "USDC" &&
      quote.customerDebit.mint === quote.settlement.mint && quote.customerDebit.decimals === quote.settlement.decimals &&
      quote.customerDebit.amountAtomic === quote.settlement.amountAtomic;
  }
  if (quote.cluster !== "solana-mainnet" || quote.fees.feePayer !== "CUSTOMER") return false;
  if (quote.route === "JUPITER_LEND_BORROW") return quote.borrow?.explicitSelectionRequired === true && quote.conversion === null;
  return !quote.borrow && quote.conversion?.minimumOutputEnforcement === "VERIFIED_IN_TRANSACTION";
}

/** Inputs: quotes - Validated options. choices - Current executable methods. Returns: Backend-recommended non-borrow choice, if its evidence still applies. Errors: None. */
export function fundingRecommendation(quotes: Pick<QuoteSet, "recommendation" | "market">, choices: FundingQuote[]) {
  const { recommendation, market } = quotes;
  if (recommendation.mode === "NONE" ||
      !recommendation.evidence.quoteIds.every((id) => choices.some((q) => q.quoteId === id && q.route !== "JUPITER_LEND_BORROW")) ||
      !recommendation.evidence.marketAssetKeys.every((key) => market.some((price) => price.assetKey === key &&
        !price.stale && Date.now() - Date.parse(price.observedAt) <= MAX_PRICE_AGE_MS))) return null;
  return choices.find((q) => q.quoteId === recommendation.quoteId && q.route !== "JUPITER_LEND_BORROW") ?? null;
}

/** Inputs: quote - Chosen, parsed quote. prepared - Server's parsed review and terms. Returns: Whether preparation preserved the displayed economics and funding terms. Errors: None. */
export function matchesFundingReview(quote: FundingQuote, prepared: PreparedTransactionView) {
  const { terms, review } = prepared;
  const { fees, customerDebit, conversion } = quote;
  if (!fees || terms.route !== quote.route || prepared.validity.quoteExpiresAt !== quote.expiresAt ||
      review.feePayer.role !== fees.feePayer ||
      review.customerDebit.amountAtomic !== customerDebit.amountAtomic || review.customerDebit.mint !== customerDebit.mint ||
      review.customerDebit.decimals !== customerDebit.decimals || review.customerDebit.symbol !== customerDebit.symbol ||
      terms.fundingLamports !== fees.fundingLamports || terms.customerLamportsRequired !== fees.customerLamportsRequired ||
      terms.paybloMaxFeeLamports !== fees.paybloMaxFeeLamports ||
      Object.keys(fees.lamportLiabilities).some((key) => {
        const field = key as keyof typeof fees.lamportLiabilities;
        return fees.lamportLiabilities[field] !== terms.lamportLiabilities[field];
      })) return false;
  if (quote.route === "JUPITER_LEND_BORROW") {
    return !!quote.borrow && JSON.stringify(quote.borrow) === JSON.stringify(terms.borrow);
  }
  if (quote.route === "JUPITER_V2_EXACT_IN") {
    const actual = terms.conversion;
    return !!conversion && !!actual && actual.minimumOutputAtomic === conversion.minimumOutputAtomic &&
      actual.expectedOutputAtomic === conversion.expectedOutputAtomic && actual.slippageBps === conversion.slippageBps &&
      actual.expectedSurplusAtomic === conversion.expectedSurplusAtomic && actual.minimumSurplusAtomic === conversion.minimumSurplusAtomic &&
      review.conversion?.expectedSurplusAtomic === actual.expectedSurplusAtomic &&
      review.conversion.minimumSurplusAtomic === actual.minimumSurplusAtomic;
  }
  return !terms.borrow;
}

/** Inputs: usdMicros - Signed USD micros supplied by the backend. Returns: Exact USD label. Errors: None for parsed values. */
function usdLabel(usdMicros: string) {
  const whole = BigInt(usdMicros);
  const negative = whole < BigInt(0);
  const digits = (negative ? -whole : whole).toString().padStart(7, "0");
  return `${negative ? "−" : ""}$${digits.slice(0, -6)}.${digits.slice(-6).replace(/0+$/u, "").padEnd(2, "0")} USD`;
}

/** Inputs: terms - Verified loan quote or prepared terms. Returns: Required disclosures before the customer selects or signs. Errors: None. */
export function BorrowTerms({ terms }: { terms: LendTerms }) {
  return <>
    <dl className="glass-details">
      <div><dt>Lending position</dt><dd>{terms.positionId === null ? "Opens a new position" : `Adds to position ${terms.positionId}`}</dd></div>
      <div><dt>SOL locked as collateral</dt><dd>{atomicToDecimal(terms.collateralAtomic, 9)} SOL</dd></div>
      <div><dt>Collateral deposit rounding</dt><dd>{atomicToDecimal(terms.roundingLamports, 9)} SOL</dd></div>
      <div><dt>Borrowed principal</dt><dd>{atomicToDecimal(terms.borrowAtomic, 6)} USDC</dd></div>
      <div><dt>Maximum initial debt</dt><dd>{atomicToDecimal(terms.maxDebtAtomic, 6)} USDC</dd></div>
      <div><dt>Variable annual interest</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(terms.borrowRateBps)), 2)}% per year · Jupiter Lend
        <br /><time dateTime={terms.rateObservedAt}>{new Date(terms.rateObservedAt).toLocaleString()}</time></dd></div>
      <div><dt>Borrow fee</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(terms.borrowFeeBps)), 2)}%</dd></div>
      <div><dt>Estimated interest and borrow fee over {terms.repaymentHorizonDays} days</dt><dd>{atomicToDecimal(terms.financingCostAtomic, 6)} USDC</dd></div>
      {terms.positionId === null && <div><dt>Position opening cost</dt><dd>{atomicToDecimal(terms.positionOpeningLamports, 9)} SOL</dd></div>}
      <div><dt>Loan-to-value</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(terms.loanToValuePermille)), 1)}%</dd></div>
      <div><dt>Liquidation threshold</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(terms.liquidationThresholdPermille)), 1)}% LTV</dd></div>
      <div><dt>SOL price at liquidation threshold</dt><dd>{usdLabel(terms.liquidationSolUsdMicros)}</dd></div>
      <div><dt>SOL price fall to that threshold</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(terms.priceFallToLiquidationPermille)), 1)}%</dd></div>
      <div><dt>Liquidation penalty</dt><dd>Protocol value {terms.liquidationPenaltyRaw} · unit unverified</dd></div>
    </dl>
    <p>{LEND_DISCLOSURE}</p>
    <p className="glass-caption">Repay the full debt from this wallet in a separate transaction to withdraw the remaining collateral. Keep USDC for repayment and SOL for the network fee.</p>
  </>;
}

/** Inputs: quote - Executable quote. prepared - Exact authorization terms when prepared. Returns: Funding amounts, fees and surplus from the relevant server response. Errors: None. */
export function RouteTerms({ quote, prepared, walletTransfer = false }: { quote?: FundingQuote; prepared?: PreparedTransactionView; walletTransfer?: boolean }) {
  const settlement = prepared?.review.settlement ?? quote?.settlement;
  const conversion = prepared ? prepared.terms.conversion : quote?.conversion;
  const borrow = prepared ? prepared.terms.borrow : quote?.borrow;
  const fees = prepared?.terms ?? quote?.fees;
  if (!fees || !settlement || (!conversion && !borrow)) return null;
  const { lamportLiabilities: feesInSol } = fees;
  return <>
    <dl className="glass-details">
      <div><dt>{walletTransfer ? "Recipient receives" : "Merchant receives"}</dt><dd>{displayToken(settlement)}</dd></div>
      {conversion && <>
        <div><dt>Exact SOL swap input</dt><dd>{atomicToDecimal(fees.fundingLamports, 9)} SOL</dd></div>
        <div><dt>Minimum swap output enforced on Solana</dt><dd>{atomicToDecimal(conversion.minimumOutputAtomic, settlement.decimals)} USDC</dd></div>
        <div><dt>Slippage limit</dt><dd>{atomicToDecimal(atomicFromBigInt(BigInt(conversion.slippageBps)), 2)}%</dd></div>
        <div><dt>Minimum surplus kept in your wallet</dt><dd>{atomicToDecimal(conversion.minimumSurplusAtomic, settlement.decimals)} USDC</dd></div>
      </>}
      <div><dt>Signature fee</dt><dd>{atomicToDecimal(feesInSol.signatureFeeLamports, 9)} SOL</dd></div>
      <div><dt>Priority fee</dt><dd>{atomicToDecimal(feesInSol.priorityFeeLamports, 9)} SOL</dd></div>
      <div><dt>Non-recoverable account costs</dt><dd>{atomicToDecimal(feesInSol.rentNonRecoverableLamports, 9)} SOL</dd></div>
      <div><dt>Recoverable deposit</dt><dd>{atomicToDecimal(feesInSol.rentRecoverableLamports, 9)} SOL</dd></div>
      <div><dt>Total SOL balance required</dt><dd>{atomicToDecimal(fees.customerLamportsRequired, 9)} SOL</dd></div>
    </dl>
    {conversion && <p className="glass-caption">Jupiter’s output includes swap fees. You keep any USDC above the payment amount.</p>}
    {borrow && <BorrowTerms terms={borrow} />}
  </>;
}

/** Inputs: quotes - Validated funding quote set. quoteId - Method being reviewed. Returns: Core's plain-language risk disclosures. Errors: None. */
export function FundingRisk({ quotes, quoteId }: { quotes: FundingQuoteSet; quoteId: string }) {
  const codes = quotes.decision?.disclosures.find((item) => item.quoteId === quoteId)?.codes ?? [];
  return codes.length ? <ul className="glass-caption">{codes.map((code) => <li key={code}>{FUNDING_RISKS[code]}</li>)}</ul> : null;
}

/** Inputs: quotes - Parsed batch. quote - Selected method. choices - Executable methods. Returns: Backend-backed recommendation, costs and availability. Errors: None. */
export function FundingDetails({ quotes, quote, choices }: { quotes: FundingQuoteSet; quote: FundingQuote | null; choices: FundingQuote[] }) {
  const recommended = fundingRecommendation(quotes, choices);
  const costs = quote?.economics;
  const intelligence = quotes.intelligence;
  const decision = intelligence?.source === "PREFERENCE" ? "Your preferred asset"
    : intelligence?.source === "ONLY_OPTION" ? "Only way to pay right now"
    : intelligence?.source === "ADVISOR_AGREED" || intelligence?.source === "ADVISOR_ADOPTED" ? "JEV-assisted recommendation"
    : quotes.recommendation.mode === "DETERMINISTIC" ? "Payblo funding rules" : null;
  const validMarket = (key: string) => quotes.market.some((price) => price.assetKey === key && !price.stale &&
    Date.now() - Date.parse(price.observedAt) <= MAX_PRICE_AGE_MS);
  const priced = costs?.status === "AVAILABLE" &&
    [costs.priceKeys.funding, costs.priceKeys.settlement, costs.priceKeys.sol].every((key) => key === null || validMarket(key));
  const comparison = quotes.comparison.status === "AVAILABLE" && quotes.comparison.entries.every((entry) => {
    const option = choices.find((item) => item.quoteId === entry.quoteId);
    const economics = option?.economics;
    return economics?.status === "AVAILABLE" &&
      [economics.priceKeys.funding, economics.priceKeys.settlement, economics.priceKeys.sol]
        .every((key) => key === null || validMarket(key));
  }) ? quotes.comparison : null;
  return <>
    {choices.length === 1 && <p className="glass-caption">One executable funding method for this payment.</p>}
    {recommended && <div>
      <p><strong>{fundingName(recommended.route)}</strong> · {quotes.recommendation.explanation}</p>
      {decision && <p className="glass-caption">{decision}{decision === "JEV-assisted recommendation" && intelligence?.model ? ` · ${intelligence.model}` : ""}</p>}
      {intelligence?.fallbackReason && <p className="glass-caption">Payblo used its funding rules for this comparison.</p>}
      {comparison && quotes.decision?.costPremiumBps != null && quotes.decision.costPremiumBps > 0 &&
        <p className="glass-caption">Suggested route is {quotes.decision.costPremiumBps / 100}% above the lowest conservative cost.</p>}
    </div>}
    {quote && <FundingRisk quotes={quotes} quoteId={quote.quoteId} />}
    {quote?.expiresAt && <p className="glass-caption">Quote expires <time dateTime={quote.expiresAt}>
      {new Date(quote.expiresAt).toLocaleTimeString()}</time>.</p>}
    {comparison && <dl className="glass-details">
      {choices.filter((q) => q.route !== "JUPITER_LEND_BORROW").map((q) => {
        const entry = comparison.entries.find((item) => item.quoteId === q.quoteId);
        return entry && <div key={q.quoteId}><dt>{fundingName(q.route)}</dt><dd>Expected {usdLabel(entry.expectedCostUsdMicros)}
          {entry.expectedDifferenceUsdMicros !== "0" && <><br />{usdLabel(entry.expectedDifferenceUsdMicros)} above the lowest expected cost</>}
          <br />Conservative {usdLabel(entry.conservativeCostUsdMicros)}
          {entry.conservativeDifferenceUsdMicros !== "0" && <><br />{usdLabel(entry.conservativeDifferenceUsdMicros)} above the lowest conservative cost</>}</dd></div>;
      })}
    </dl>}
    <h3>CoinGecko reference prices</h3>
    {intelligence?.marketStale && <p className="glass-caption">Core flagged a stale observation. Cost comparisons require fresh prices.</p>}
    {quotes.market.length === 0 ? <p className="glass-caption">No reference prices available.</p> :
      <dl className="glass-details">{quotes.market.map((price) => {
        const freshness = quotes.decision?.marketFreshness.find((item) => item.assetKey === price.assetKey);
        return <div key={price.assetKey}>
        <dt>{price.assetKey === "usd-coin" ? "USDC" : price.assetKey === "solana" ? "SOL" : price.assetKey}</dt>
        <dd>${price.usdPrice} USD per token{validMarket(price.assetKey) ? "" : " · Stale"}
          <br /><time dateTime={price.observedAt}>{new Date(price.observedAt).toLocaleString()}</time>
          {freshness && <><br />{freshness.ageSeconds} seconds old when quoted</>}
        </dd>
      </div>; })}</dl>}
    {priced && <dl className="glass-details">
      <div><dt>Expected cost</dt><dd>{usdLabel(costs.expectedCostUsdMicros)}</dd></div>
      <div><dt>Conservative cost</dt><dd>{usdLabel(costs.conservativeCostUsdMicros)}</dd></div>
    </dl>}
    {costs && !priced && <p className="glass-caption">Cost comparison unavailable with the current reference prices.</p>}
    {choices.some((option) => option.route === "JUPITER_LEND_BORROW") && <p className="glass-caption">Borrowing locks SOL as collateral. Interest and liquidation risk apply.</p>}
    {quotes.quotes.some((item) => item.availability === "UNAVAILABLE") && <dl className="glass-details">
      {quotes.quotes.filter((item) => item.availability === "UNAVAILABLE").map((item) => <div key={item.quoteId}>
        <dt>{fundingName(item.route)}</dt><dd>{item.unavailableReason ? UNAVAILABLE[item.unavailableReason] : "Unavailable."}</dd>
      </div>)}
    </dl>}
  </>;
}
