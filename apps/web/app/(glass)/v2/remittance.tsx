"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { atomicFromBigInt, atomicToDecimal, decimalToAtomic } from "@payblo/shared/v2";
import { WalletPanel } from "./account.tsx";
import { Field, StatePanel } from "./controls.tsx";
import { CORRIDORS, readCorridor, readRemittance, readRemittanceQuote, readRemittances, remittanceBlockers, type Corridor, type Preference } from "./remittance-service.ts";
import { readCoreFeatures } from "./features.ts";
import { displayInr, RemittanceHistory } from "./remittance-record.tsx";
import { displayUsd } from "./presentation.tsx";
import { SavedBankRecipients } from "./recipients.tsx";
import { type readBankRecipient } from "./recipient-service.ts";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

type Quote = ReturnType<typeof readRemittanceQuote>;

/** Inputs: None. Returns: Signed-in review of available bank corridors and indicative or sandbox terms. Errors: Shown inline. */
export function BankRemittance() {
  const { session, loading } = useWallet();
  return <section className="glass-stack" aria-label="Bank delivery">
    <p className="glass-caption">Sandbox only: no real bank account is credited. Live bank delivery is unavailable.</p>
    {loading ? <p role="status">Checking your session…</p> : session
      ? <CorridorReview key={session.cluster + ":" + session.walletAddress} />
      : <><p>Sign in to check bank routes and rates.</p><WalletPanel /></>}
  </section>;
}

/** Inputs: None. Returns: Corridor and amount controls. Errors: Stale, unavailable and expired terms stay distinct. */
function CorridorReview() {
  const router = useRouter();
  const { cluster, invalidateSession } = useWallet();
  const [features, setFeatures] = useState<ReturnType<typeof readCoreFeatures> | null>(null);
  const [binding, setBinding] = useState(false);
  const [bindingNotice, setBindingNotice] = useState("");
  const bindingLock = useRef(false);
  const [corridor, setCorridor] = useState<Corridor>("US-USD");
  const [preference, setPreference] = useState<Preference>("LOWEST_COST");
  const [amount, setAmount] = useState("");
  const [selectedRecipient, setSelectedRecipient] = useState<ReturnType<typeof readBankRecipient> | null>(null);
  const [reload, setReload] = useState(0);
  const [capability, setCapability] = useState<ReturnType<typeof readCorridor> | null>(null);
  const [routeError, setRouteError] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState("");
  const [quoting, setQuoting] = useState(false);
  // Once terms have been shown, their place stays reserved while the amount is edited, so nothing below moves.
  const [quoteShown, setQuoteShown] = useState(false);
  useEffect(() => { if (quote) setQuoteShown(true); }, [quote]);
  const [expired, setExpired] = useState(false);
  const quoteRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api("features", readCoreFeatures, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted && result.cluster === cluster) setFeatures(result);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted && cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
    });
    return () => controller.abort();
  }, [cluster, invalidateSession]);
  const [country, currency] = corridor.split("-") as ["US" | "IN", "USD" | "INR"];

  useEffect(() => {
    const controller = new AbortController();
    void api(`remittance/corridors/${country}/${currency}?preference=${preference}`, readCorridor, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.corridor !== corridor || result.preference !== preference) throw new Error("Corridor binding mismatch.");
        setCapability(result);
      }).catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
        else setRouteError("Could not check this corridor. Try again.");
      });
    return () => controller.abort();
  }, [corridor, country, currency, preference, reload, invalidateSession]);

  useEffect(() => () => quoteRequest.current?.abort(), []);
  useEffect(() => {
    if (!quote?.validUntil) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(quote.validUntil) - Date.now()));
    return () => clearTimeout(timer);
  }, [quote]);

  /** Inputs: None. Returns: Clears the view and aborts any in-progress quote. Errors: None. */
  function clearQuote() {
    quoteRequest.current?.abort();
    quoteRequest.current = null;
    setQuote(null);
    setQuoteError("");
    setBindingNotice("");
    setExpired(false);
    setQuoting(false);
  }

  /** Inputs: event - Amount form submission. Returns: Bound read-only Core quote. Errors: Shown inline. */
  async function requestQuote(event: FormEvent) {
    event.preventDefault();
    if (quoteRequest.current || capability?.corridor !== corridor || capability.preference !== preference) return;
    let recipientMinor: string;
    try {
      recipientMinor = decimalToAtomic(amount.trim(), 2, "Amount");
      if (recipientMinor.length > 10) throw new Error("Amount too large");
    } catch {
      setQuoteError("Enter a positive amount with up to two decimal places.");
      return;
    }
    clearQuote();
    const controller = new AbortController();
    quoteRequest.current = controller;
    setQuoting(true);
    try {
      const result = await api("remittance/quotes", readRemittanceQuote, {
        method: "POST", body: { country, currency, recipientMinor, ...(selectedRecipient ? { recipientId: selectedRecipient.recipientId } : {}) }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.corridor !== corridor || result.recipientMinor !== recipientMinor || result.recipientId !== (selectedRecipient?.recipientId ?? null)) throw new Error("Quote binding mismatch.");
      setExpired(result.validUntil !== null && Date.parse(result.validUntil) <= Date.now());
      setQuote(result);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setQuoteError("Could not read a quote for this amount. You can try again.");
    } finally {
      if (quoteRequest.current === controller) {
        quoteRequest.current = null;
        setQuoting(false);
      }
    }
  }

  /** Inputs: None. Returns: Opens the bound remittance. Errors: Keeps the same quote ID when the outcome cannot be read. */
  async function reviewRemittance() {
    if (bindingLock.current || !features?.sandboxRemittance || !quote?.quoteId || !quote.validUntil ||
        quote.recipientId !== selectedRecipient?.recipientId || !quote.executable || quote.currency === "INR" && !features.inrSandbox) return;
    const expected = quote;
    const id = quote.quoteId;
    if (Date.parse(quote.validUntil) <= Date.now()) { setExpired(true); return; }
    bindingLock.current = true;
    setBinding(true);
    setBindingNotice("");
    try {
      const record = await api("remittances", readRemittance, { method: "POST", key: id, body: { quoteId: id } });
      if (record.quoteId !== id || record.recipient.recipientId !== expected.recipientId || !sameTerms(record, expected)) {
        throw new Error("Remittance terms changed.");
      }
      router.push(`/v2/remittance/${record.remittanceId}`);
    } catch (cause) {
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) { invalidateSession(); return; }
      try {
        const page = await api("remittances", readRemittances);
        const recovered = page.items.find((item) => item.quoteId === id && item.recipient.recipientId === expected.recipientId && sameTerms(item, expected));
        if (recovered) { router.push(`/v2/remittance/${recovered.remittanceId}`); return; }
      } catch {
        setBindingNotice("Could not verify the remittance. Check Bank remittance history before trying again.");
        return;
      }
      if (cause instanceof ServiceError && cause.code === "QUOTE_EXPIRED") {
        setExpired(true);
        setBindingNotice("The quote expired. Check the remittance history before requesting new terms.");
      } else {
        setBindingNotice("Could not confirm the remittance. Check history or retry this same quote.");
      }
    } finally { bindingLock.current = false; setBinding(false); }
  }

  const route = capability?.routes[0];
  return <div className="glass-stack">
    <SavedBankRecipients selectedId={selectedRecipient?.recipientId ?? null} canCreate={features?.savedRecipients === true} registration={features?.beneficiaryRegistration === true}
      inr={features?.inrSandbox === true} onSelect={(item) => {
      if (bindingLock.current) return;
      setSelectedRecipient(item);
      // The corridor follows the recipient's bank country (US ACH or, 026, India).
      if (item && corridor !== item.corridor) { setCorridor(item.corridor); setCapability(null); setRouteError(""); }
      clearQuote();
    }} />
    {selectedRecipient && <p className="glass-caption">Recipient {selectedRecipient.displayName} · •••• {selectedRecipient.accountLast4}</p>}
    {routeError && <div role="status"><p>{routeError}</p><button type="button" className="glass-action glass-secondary"
      onClick={() => { setRouteError(""); setReload((count) => count + 1); }}>Check delivery again</button></div>}
    {capability && capability.routes.length === 0 && <StatePanel title="Bank delivery unavailable">Payblo cannot deliver to this country and currency. No other method is used instead.</StatePanel>}
    {/* Present from the first paint and filled in place, so loading delivery terms never moves what follows (FE-M6.4 CLS). */}
    {!(capability && capability.routes.length === 0) && <form className="glass-stack" onSubmit={(event) => void requestQuote(event)}>
      <Field id="bank-amount" label={currency === "INR" ? "Recipient gets (INR)" : `Quote amount (${currency})`} type="text" inputMode="decimal" autoComplete="off" value={amount} maxLength={13}
        disabled={binding} onChange={(event) => { setAmount(event.target.value); clearQuote(); }}
        description={route ? `Delivery: ${route.deliveryMethod === "us_standard_ach_bank" ? "bank deposit" : "bank transfer"} · ${route.expectedDelivery}` : "Delivery: checking bank delivery…"} />
      <button type="submit" className="glass-action glass-secondary" disabled={!capability || quoting || binding || !amount.trim()}>
        {!capability && !routeError ? "Checking bank delivery…" : quoting ? "Checking rate…" : quote ? "Refresh quote" : "Check rate and fees"}
      </button>
    </form>}
    {quoteError && <p role="alert">{quoteError}</p>}
    {(quoting || quote || quoteShown) && <div className="glass-quote-slot">
      {quote ? <RemittanceTerms quote={quote} expired={expired} providerFeeNote={route?.providerFeeNote} />
        : <p role="status">{quoting ? "Checking rate…" : "Check the rate for this amount to see the terms."}</p>}
    </div>}
    {features?.sandboxRemittance && quote?.quoteId && quote.executable && !expired && (quote.currency === "USD" || features.inrSandbox) &&
      <button type="button" className="glass-action glass-primary" disabled={binding}
        onClick={() => void reviewRemittance()}>{binding ? "Opening remittance…" : "Review sandbox remittance"}</button>}
    {quote && !(features?.sandboxRemittance && quote.quoteId && quote.executable && (quote.currency === "USD" || features.inrSandbox)) && <p className="glass-caption">
      This amount cannot be sent to a bank right now. Payblo never sends crypto in place of a bank delivery.</p>}
    {bindingNotice && <p role="status">{bindingNotice}</p>}
    <RemittanceHistory />
    <details className="glass-panel glass-payment-details">
      <summary>Delivery options and provider details</summary>
      <div className="glass-stack">
        <div className="glass-field glass-bank-field"><label htmlFor="bank-corridor">Recipient country and currency</label>
        <select id="bank-corridor" disabled={binding} value={corridor} onChange={(event) => {
          const next = event.target.value as Corridor;
          if (next === corridor) return;
          setCorridor(next); setSelectedRecipient(null); setCapability(null); setRouteError(""); clearQuote();
        }}>
          {Object.entries(CORRIDORS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></div>
        <div className="glass-field glass-bank-field"><label htmlFor="bank-preference">Delivery preference</label>
        <select id="bank-preference" disabled={binding} value={preference} onChange={(event) => {
          const next = event.target.value as Preference;
          if (next === preference) return;
          setPreference(next); setCapability(null); setRouteError(""); clearQuote();
        }}>
          <option value="LOWEST_COST">Lowest cost</option><option value="FASTEST">Fastest</option>
        </select></div>
        {capability?.routes.map((item) => <div className="glass-panel glass-stack" key={item.deliveryMethod}>
          <h3>{item.deliveryMethod === "us_standard_ach_bank" ? "Standard ACH" : "Bank transfer"} · Rapyd Sandbox</h3>
          <p className="glass-caption">{item.expectedDelivery}</p>
          <p>{item.quoteKind === "INDICATIVE_FX_NOT_EXECUTABLE" ? "Indicative FX only" :
            item.sandboxExecutable ? "Sandbox collection terms available" : "Collection unavailable"}</p>
          <ul>{remittanceBlockers(item.reasons).map((reason) => <li key={reason}>{reason}</li>)}</ul>
          {item.maxRecipientMinor !== null && <p className="glass-caption">Sandbox limit {atomicToDecimal(atomicFromBigInt(BigInt(item.maxRecipientMinor)), 2)} {currency}.</p>}
        </div>)}
        {capability?.routes.length === 1 && <p className="glass-caption">One provider is listed for this corridor. Delivery preference does not change the route.</p>}
      </div>
    </details>
  </div>;
}

/** Inputs: record - Created remittance. quote - The quote it was bound from. Returns: Same delivered amount and USD collection. Errors: None. */
function sameTerms(record: ReturnType<typeof readRemittance>, quote: Quote) {
  if (record.amount.collectionUsdcAtomic !== quote.collectionUsdcAtomic || record.recipientAmount.currency !== quote.currency) return false;
  return quote.currency === "INR"
    ? record.recipientAmount.minor === quote.recipientMinor && record.amount.minor === quote.inr?.totalMinor
    : record.amount.minor === quote.recipientMinor;
}

/** Inputs: quote - Bound Core quote. expired - Lifetime elapsed. providerFeeNote - Provider context. Returns: Sandbox terms or illustrative FX. Errors: None. */
function RemittanceTerms({ quote, expired, providerFeeNote }: { quote: Quote; expired: boolean; providerFeeNote?: string }) {
  if (quote.inr) return <InrTerms quote={quote} inr={quote.inr} expired={expired} />;
  const indicative = quote.kind === "INDICATIVE_FX_NOT_EXECUTABLE";
  return <section className="glass-panel glass-stack" aria-label="Bank quote" aria-live="polite">
    <h3>{indicative ? "Indicative FX · Sandbox" : expired ? "Sandbox quote expired" : "Sandbox quote"}</h3>
    <p className="glass-caption">Checking a rate reserves nothing.</p>
    <dl className="glass-details">
      <div><dt>Amount entered</dt><dd>{atomicToDecimal(quote.recipientMinor, 2)} {quote.currency}</dd></div>
      {quote.indicative && <>
        <div><dt>Indicative exchange rate</dt><dd>{quote.indicative.rate} INR per USD</dd></div>
        <div><dt>Indicative equivalent</dt><dd>{atomicToDecimal(quote.indicative.usdMinor, 2)} USD</dd></div>
        <div><dt>Rapyd Sandbox observation</dt><dd><time dateTime={quote.indicative.observedAt}>
          {new Date(quote.indicative.observedAt).toLocaleString()}</time></dd></div>
      </>}
      {!expired && quote.collectionUsdcAtomic !== null && quote.executable &&
        <div><dt>Nominal sandbox collection</dt><dd>{atomicToDecimal(quote.collectionUsdcAtomic, 6)} test USDC</dd></div>}
      <div><dt>Payblo quote fee</dt><dd>{atomicToDecimal(quote.paybloFeeMinor, 2)} {quote.currency}</dd></div>
      <div><dt>Provider fee</dt><dd>{providerFeeNote ?? "Unavailable"}</dd></div>
      {quote.validUntil && <div><dt>Quote expires</dt><dd><time dateTime={quote.validUntil}>
        {new Date(quote.validUntil).toLocaleTimeString()}</time></dd></div>}
    </dl>
    {indicative && <p>{quote.indicative ? "This reference rate cannot be used to send a payment." : "No indicative rate is available."}</p>}
    {quote.liquidity === "INSUFFICIENT" && <p>Reported sandbox liquidity is below this amount.</p>}
    {remittanceBlockers(quote.reasons).map((reason) => <p className="glass-caption" key={reason}>{reason}</p>)}
  </section>;
}

/** Inputs: quote - Executable INR quote. inr - Its breakdown. expired - Lifetime elapsed. Returns: Exact INR, USD breakdown and the disclosed residual rule. Errors: None. */
function InrTerms({ quote, inr, expired }: { quote: Quote; inr: NonNullable<Quote["inr"]>; expired: boolean }) {
  // Rate in INR per USD, from Core's 1e12-scaled integer, shown to 4 decimals.
  const rate = (Number(BigInt(inr.referenceRate) / BigInt(10 ** 8)) / 10_000).toFixed(4);
  return <section className="glass-panel glass-stack" aria-label="INR bank quote" aria-live="polite">
    <h3>{expired ? "Sandbox quote expired" : "Sandbox quote · India"}</h3>
    <dl className="glass-details">
      <div><dt>Recipient gets</dt><dd><strong>{displayInr(quote.recipientMinor)}</strong> exactly</dd></div>
      <div><dt>Provider rate (Rapyd Sandbox)</dt><dd>1 USD = ₹{rate}</dd></div>
      <div><dt>Estimated cost at that rate</dt><dd>{displayUsd(inr.conversionMinor)}</dd></div>
      <div><dt>Rate protection, at most (up to {inr.maxRateMoveBps / 100}% movement, unused part refunded)</dt><dd>{displayUsd(inr.rateProtectionMinor)}</dd></div>
      <div><dt>Provider fee, at most (unused part refunded)</dt><dd>{displayUsd(inr.providerFeeMaxMinor)}</dd></div>
      <div><dt>Payblo fee</dt><dd>{displayUsd("0")}</dd></div>
      <div><dt>Maximum you pay now</dt><dd><strong>{displayUsd(inr.totalMinor)}</strong>{!expired && quote.collectionUsdcAtomic && <> · {atomicToDecimal(quote.collectionUsdcAtomic, 6)} test USDC</>}</dd></div>
      {quote.validUntil && <div><dt>Quote expires</dt><dd><time dateTime={quote.validUntil}>{new Date(quote.validUntil).toLocaleTimeString()}</time></dd></div>}
    </dl>
    <p className="glass-caption">{displayUsd(inr.totalMinor)} is the most this payment can cost you. Your estimated cost is {displayUsd(inr.conversionMinor)}: the rate
      protection and fee allowance cover changes until the provider pays out, and any part not used is returned to your wallet as a refund.
      Payblo charges no fee. If the provider's rate or fee would go past these limits, nothing is sent.</p>
    <p className="glass-caption">Sandbox only: no real bank account is credited.</p>
    {quote.liquidity === "INSUFFICIENT" && <p>Reported sandbox liquidity is below this amount.</p>}
    {remittanceBlockers(quote.reasons).map((reason) => <p className="glass-caption" key={reason}>{reason}</p>)}
  </section>;
}
