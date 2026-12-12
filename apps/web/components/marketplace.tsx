import { formatRupees, formatUsdc } from "@payblo/shared";
import type { MarketQuote, PaymentInsight } from "../lib/payment-intelligence";

const MONEY_FORMAT = { USDC: new Intl.NumberFormat("en-US"), INR: new Intl.NumberFormat("en-IN") };

const REASONS: Record<string, string> = {
  INACTIVE: "Agent is inactive",
  NOT_REGISTERED: "Agent is missing from the registry",
  IDENTITY_UNVERIFIED: "Identity could not be verified",
  LIQUIDITY_LOW: "Insufficient liquidity",
  TREASURY_SUSPENDED: "Treasury suspended new orders",
  BOND_TOO_LOW: "Insufficient bond",
};
const TRENDS = {
  WORSENING: "Recent outcomes worsened",
  NO_MATERIAL_INCREASE: "No material increase in failures",
  INSUFFICIENT_EVIDENCE: "Insufficient history",
};

/**
 * Formats a backend enum for display.
 * Inputs: text - Backend code. Returns: Readable text. Errors: None.
 */
export function readable(text: string): string {
  const value = text.replaceAll("_", " ").toLowerCase();
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Formats unsigned base-unit amounts from the API without floating-point arithmetic.
 * Inputs: value - Integer string. currency - Unit of the amount.
 * Returns: Formatted figure or an unavailable label. Errors: None.
 */
export function money(value: string | bigint | null | undefined, currency: "USDC" | "INR"): string {
  if (value == null || !/^\d+$/.test(String(value))) return "Unavailable";
  const amount = BigInt(value);
  const [whole, fraction = ""] = (currency === "USDC" ? formatUsdc(amount) : formatRupees(amount)).split(".");
  const formatted = MONEY_FORMAT[currency].format(BigInt(whole ?? "0")) + "." + fraction.padEnd(2, "0");
  return currency === "USDC" ? `${formatted} USDC` : `₹${formatted} INR`;
}

/**
 * Formats the observed reliability estimate only when the API has verified samples.
 * Inputs: offer - Candidate with the estimator output. Returns: Label for the estimate. Errors: None.
 */
function reliability(offer: MarketQuote): string {
  const failure = /^\d+$/.test(offer.failureBps) ? Number(offer.failureBps) : NaN;
  return offer.terminalSamples > 0 && failure >= 0 && failure <= 10_000 ? `${((10_000 - failure) / 100).toFixed(1)}%` : "Insufficient history";
}

/**
 * Explains ineligibility with the backend’s reasons.
 * Inputs: offer - Indicative candidate. Returns: Display reason. Errors: None.
 */
function exclusion(offer: MarketQuote): string {
  return offer.reasons.map((reason) => REASONS[reason] ?? readable(reason)).join(" · ") || "Reason unavailable";
}

/**
 * Shows an agent’s actual indicative offer, identity and observation-based performance.
 * Inputs: quote - API candidate. recommended - Whether this candidate ranked first.
 *   detail - Include marketplace identity fields. Returns: Candidate card. Errors: None.
 */
function AgentCard({ quote, recommended, detail }: { quote: MarketQuote; recommended: boolean; detail: boolean }) {
  return (
    <article className={`panel agent-card${recommended ? " opal" : ""}`}>
      <div>
        <p className="overline">{recommended ? "Recommended" : quote.eligible ? "Eligible for this payment" : "Ineligible for this payment"}</p>
        <h3 className="panel-title mt-1">{readable(quote.strategy)}</h3>
        <p className="muted">{quote.ensName === null ? "ENS identity unavailable" : `${quote.ensName} · Verified ENS`}</p>
      </div>
      {quote.eligible ? <p className="money accent text-xl">{money(quote.recipientPaise, "INR")}</p> : <p className="muted">{exclusion(quote)}</p>}
      <dl className="review-rows">
        <div><dt>Service fee</dt><dd>{money(quote.feeUsdc, "USDC")}</dd></div>
        <div><dt>Estimated reliability</dt><dd>{reliability(quote)}</dd></div>
        <div><dt>Verified observations</dt><dd>{quote.terminalSamples}</dd></div>
        <div><dt>Reliability trend</dt><dd>{TRENDS[quote.trend]}</dd></div>
        <div><dt>Settlement duration</dt><dd>Unavailable</dd></div>
        {detail ? <><div><dt>Hedera wallet</dt><dd className="identifier">{quote.ensName === null ? "Unverified" : quote.settlerAddress ?? "Unavailable"}</dd></div>
          <div><dt>Available registry bond</dt><dd>{money(quote.availableBondUsdc, "USDC")}</dd></div>
          {quote.treasury?.map((swap) => <div key={swap.tx_hash}>
            <dt>{readable(swap.venue)} · Confirmed</dt>
            <dd>
              <p>{readable(swap.action)} · {readable(swap.reason)}</p>
              <p className="identifier">{swap.tx_hash}</p>
              <p className="identifier">{swap.amount_in} {swap.token_in} → {swap.amount_out} {swap.token_out} (base units)</p>
              <p>Gas cost {swap.gas_cost} native base units</p>
            </dd>
          </div>)}</> : null}
      </dl>
    </article>
  );
}

/**
 * Presents the current indicative market without inventing agent offers or observations.
 * Inputs: market - Returned comparison. lines - API decision summary. detail - Marketplace mode.
 *   onBack - Returns to the payment preview when supplied.
 * Returns: Quote grid or an availability message. Errors: None.
 */
export function Marketplace({ market, lines, detail = false, onBack }: {
  market: PaymentInsight["market"]; lines: string[]; detail?: boolean; onBack?: () => void;
}) {
  const comparison = market?.status === "INDICATIVE" ? market : null;
  return (
    <section className="stack" aria-labelledby="market-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="market-title" className="text-xl font-semibold">{detail ? "Latest agent comparison" : "Settlement offers"}</h2>
        {onBack ? <button className="button" type="button" onClick={onBack}>Back to preview</button> : null}
      </div>
      {comparison?.quotes?.length ? (
        <>
          <p className="muted">Indicative offers · {money(comparison.debitUsdc, "USDC")} sending budget · Signed quotes follow wallet authorization.</p>
          {!detail ? (
            <div className="panel quote-table">
              <table aria-label="Compare indicative offers">
                <thead><tr><th scope="col">Agent</th><th scope="col">Recipient receives</th><th scope="col">Service fee</th><th scope="col">Estimated reliability</th><th scope="col">Recent trend</th><th scope="col">Settlement time</th></tr></thead>
                <tbody>{comparison.quotes.map((quote) => (
                  <tr key={quote.strategy}>
                    <th scope="row">
                      {readable(quote.strategy)}
                      <span>{quote.ensName ? `${quote.ensName} · Verified ENS` : "ENS identity unavailable"}</span>
                      <span className={quote.eligible ? "accent" : undefined}>{quote.strategy === comparison.recommended && quote.eligible && quote.ensName ? "Recommended" : quote.eligible ? "Eligible for this payment" : "Ineligible for this payment"}</span>
                      {!quote.eligible ? <span>{exclusion(quote)}</span> : null}
                    </th>
                    <td className="money">{money(quote.recipientPaise, "INR")}</td>
                    <td className="money">{money(quote.feeUsdc, "USDC")}</td>
                    <td>{reliability(quote)}<span>{quote.terminalSamples} verified observations</span></td>
                    <td>{TRENDS[quote.trend]}</td>
                    <td>Unavailable</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          ) : null}
          <div className={`agent-list${detail ? "" : " quote-cards"}`}>
            {comparison.quotes.map((quote) => <AgentCard key={quote.strategy} quote={quote} recommended={quote.strategy === comparison.recommended && quote.ensName !== null && quote.eligible} detail={detail} />)}
          </div>
          {lines.length ? <div className="panel"><h3 className="panel-title">Decision evidence</h3><ul className="muted mt-2 space-y-2">{lines.map((line) => <li key={line}>{line}</li>)}</ul></div> : null}
        </>
      ) : (
        <div className="panel"><p>{market?.status === "MARKET_CLOSED" ? "Market closed. Executable offers are unavailable." : market?.status === "UNAVAILABLE" ? readable(market.reason) : detail ? "Preview a payment to see the settlement agents returned for your route." : "Agent offers are currently unavailable."}</p></div>
      )}
    </section>
  );
}
