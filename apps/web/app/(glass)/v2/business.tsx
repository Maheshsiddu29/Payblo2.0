"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { atomicFromBigInt, atomicToDecimal } from "@payblo/shared/v2";
import { NetworkBadge, shortAddress, WalletBalances, WalletPanel } from "./account.tsx";
import { ActionLink, Icon, StatePanel } from "./controls.tsx";
import { useMerchantAccess } from "./merchant-access.tsx";
import { fiatChoiceText } from "./merchant-options.ts";
import {
  customerPaymentLabel, listMerchantInvoices, MERCHANT_HISTORY_VIEWS, merchantHistoryViews, salesSummary, settlementSummary, usdSettlementLabel,
  type MerchantAccount, type MerchantHistoryView, type MerchantInvoice, type SalesSummary,
} from "./merchant-invoices.ts";
import { displayUsd } from "./presentation.tsx";
import { errorMessage, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";
import { ExperienceSwitch } from "./welcome.tsx";

/** Inputs: error - API failure. Returns: Whether the owning session has ended. Errors: None. */
function sessionEnded(error: unknown) {
  return error instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(error.code);
}

/**
 * The merchant accounts Core authorizes on this browser (M6.7): crypto (USDC to the signed-in wallet) and, when the
 * business session is open, fiat (USD bank sandbox). Both can be open at once; nothing is chosen by a stored preference.
 * Inputs: None. Returns: Both accounts, the business session controls and options. Errors: Shown by callers.
 */
export function useMerchantAccount() {
  const wallet = useWallet();
  const access = useMerchantAccess();
  const crypto = useMemo<MerchantAccount | null>(() => wallet.session
    ? { mode: "USDC", cluster: wallet.session.cluster, owner: wallet.session.walletAddress } : null, [wallet.session]);
  const fiat = useMemo<MerchantAccount | null>(() => access.merchant
    ? { mode: "USD_BANK_SANDBOX", cluster: access.merchant.cluster, owner: access.merchant.merchantId } : null, [access.merchant]);
  return { crypto, fiat, access, loading: wallet.loading, name: access.merchant?.displayName ?? null };
}

/**
 * Core's invoice records for the merchant account. Inputs: account - Authorized owner. Returns: Invoices, error and a reload.
 * Errors: Session end is reported to the caller; other failures are shown.
 */
function useMerchantInvoices(account: MerchantAccount | null) {
  const { invalidateSession } = useWallet();
  const [items, setItems] = useState<MerchantInvoice[] | null>(null);
  const [error, setError] = useState("");
  const [check, setCheck] = useState(0);
  useEffect(() => {
    if (!account) return;
    const controller = new AbortController();
    setError("");
    void listMerchantInvoices(account, location.origin, controller.signal).then((value) => {
      if (!controller.signal.aborted) setItems(value);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (sessionEnded(cause) && account.mode === "USDC") invalidateSession();
      setError(sessionEnded(cause) ? "Your session ended. Sign in to see your payments." : errorMessage(cause));
    });
    return () => controller.abort();
  }, [account, check, invalidateSession]);
  return { items, error, reload: () => setCheck((count) => count + 1) };
}

/** Inputs: summary - Sales totals. which - Period. Returns: Display amount in the summary's unit. Errors: None. */
function salesAmount(summary: SalesSummary, which: "today" | "week" | "all") {
  const total = summary[which].amount;
  return summary.unit === "USD_CENTS" ? displayUsd(atomicFromBigInt(total)) : `${atomicToDecimal(atomicFromBigInt(total), 6)} USDC`;
}

/** Inputs: invoice - Owner invoice. Returns: Display amount. Errors: None. */
function invoiceAmount({ request }: MerchantInvoice) {
  return request.pricing ? displayUsd(request.pricing.amountMinor)
    : request.amountAtomic ? `${atomicToDecimal(request.amountAtomic, request.asset.decimals)} ${request.asset.symbol}` : request.asset.symbol;
}

/** Inputs: invoice - Owner invoice. Returns: Its detail screen in Accept. Errors: None. */
function invoiceHref(invoice: MerchantInvoice) {
  return `/v2/merchant/invoice?request=${invoice.request.requestId}${invoice.mode === "USD_BANK_SANDBOX" ? "&settlement=bank" : ""}`;
}

/** Inputs: account - Authorized owner. Returns: Verified sales for that account. Errors: Shown inline. */
function SalesCard({ account, title, children }: { account: MerchantAccount; title: string; children?: ReactNode }) {
  const { items, error, reload } = useMerchantInvoices(account);
  const sales = useMemo(() => items ? salesSummary(items) : null, [items]);
  const settlement = useMemo(() => items && account.mode === "USD_BANK_SANDBOX" ? settlementSummary(items) : null, [items, account.mode]);
  const pending = items?.filter((item) => merchantHistoryViews(item).has("PENDING_COLLECTION")).length ?? 0;
  return <section className="glass-panel glass-stack glass-business-card" aria-label={title}>
    <h2>{title}</h2>
    {error && <><StatePanel title="Payments unavailable">{error}</StatePanel>
      <button type="button" className="glass-action glass-secondary" onClick={reload}>Check again</button></>}
    {!sales && !error ? <StatePanel kind="loading" title="Reading sales">Checking your verified payments.</StatePanel> : sales && <>
      <dl className="glass-details glass-summary">
        <div><dt>Today</dt><dd>{salesAmount(sales, "today")}<small>{sales.today.count} paid</small></dd></div>
        <div><dt>Last 7 days</dt><dd>{salesAmount(sales, "week")}<small>{sales.week.count} paid</small></dd></div>
      </dl>
    </>}
    {settlement && <>
      <p className="glass-caption">USD bank settlement · Rapyd Sandbox · no actual bank credit</p>
      <dl className="glass-details glass-summary">
        <div><dt>Awaiting sandbox payout</dt><dd>{displayUsd(atomicFromBigInt(settlement.pendingCents))}<small>{settlement.pendingCount} invoices</small></dd></div>
        <div><dt>Reported by sandbox provider</dt><dd>{displayUsd(atomicFromBigInt(settlement.reportedCents))}<small>{settlement.reportedCount} invoices</small></dd></div>
      </dl>
      {(settlement.heldCount > 0 || settlement.failedCount > 0) && <Link className="glass-underlined" href="/v2/business/activity?view=FAILED_OR_HELD&mode=fiat">
        {settlement.heldCount} held · {settlement.failedCount} failed</Link>}
    </>}
    {pending > 0 && <Link className="glass-underlined" href={`/v2/business/activity?view=PENDING_COLLECTION&mode=${account.mode === "USDC" ? "crypto" : "fiat"}`}>{pending} awaiting collection</Link>}
    {children}
  </section>;
}

/**
 * The merchant home: accept a payment, verified sales for crypto and fiat, and where each settles, from Core's records only.
 * Inputs: None. Returns: Business home. Errors: Shown inline.
 */
export function BusinessHome() {
  const { crypto, fiat, access, loading, name } = useMerchantAccount();
  const fiatText = fiatChoiceText(access.fiat);
  return <div className="glass-stack">
    <div className="glass-balance"><NetworkBadge /><p>{name ?? (crypto ? "Your business" : "Business")}</p></div>
    <ActionLink href="/v2/merchant" icon="shop">Accept payment</ActionLink>
    {loading ? <StatePanel kind="loading" title="Checking access">Loading account access.</StatePanel> : !crypto
      ? <><p>Connect the wallet that receives your payments.</p><WalletPanel /></>
      : <SalesCard account={crypto} title="Crypto payments">
        <p className="glass-caption">USDC settles straight to your wallet {shortAddress(crypto.owner)}.</p>
        <WalletBalances compact />
      </SalesCard>}
    {fiat ? <SalesCard account={fiat} title="Fiat payments" />
      : crypto && <section className="glass-panel glass-stack glass-business-card" aria-label="Fiat payments">
        <h2>Fiat payments</h2>
        <p className="glass-caption">{fiatText.detail}</p>
        {(access.fiat.state === "SIGN_IN" || access.fiat.state === "PAUSED") && <button type="button" className="glass-action glass-secondary" disabled={access.busy}
          onClick={() => void access.signIn()}>{access.busy ? "Waiting for your wallet…" : "Sign in to your business"}</button>}
        {access.fiat.state === "ERROR" && <button type="button" className="glass-action glass-secondary" onClick={() => void access.signIn()}>Try again</button>}
      </section>}
    <div className="glass-panel glass-list">
      <Link href="/v2/business/activity"><Icon name="activity" /><span>Invoices and payment history</span><Icon name="right" /></Link>
      <Link href="/v2/business/profile"><Icon name="profile" /><span>Business profile</span><Icon name="right" /></Link>
    </div>
  </div>;
}

/**
 * Merchant payment history: Core's invoice records, filtered into created, received, pending, verified, settlement and
 * failed or held views, each opening the invoice's own status and receipt in Accept.
 * Inputs: initialView - View from the link. Returns: History. Errors: Shown inline.
 */
export function BusinessActivity({ initialView, initialMode = "crypto" }: { initialView: MerchantHistoryView; initialMode?: "crypto" | "fiat" }) {
  const { crypto, fiat, loading } = useMerchantAccount();
  const [mode, setMode] = useState<"crypto" | "fiat">(initialMode);
  const account = mode === "fiat" ? fiat ?? crypto : crypto ?? fiat;
  const { items, error, reload } = useMerchantInvoices(account);
  const [view, setView] = useState<MerchantHistoryView>(initialView);
  const listed = useMemo(() => items?.filter((item) => merchantHistoryViews(item).has(view)) ?? [], [items, view]);
  if (!account) return loading ? <StatePanel kind="loading" title="Checking access">Loading account access.</StatePanel>
    : <><p>Connect the wallet that receives your payments.</p><WalletPanel /></>;
  const bank = account.mode === "USD_BANK_SANDBOX";
  return <section className="glass-stack" aria-label="Merchant payment history">
    {crypto && fiat && <div className="glass-segmented" role="group" aria-label="Payment type">
      <button type="button" aria-pressed={!bank} onClick={() => setMode("crypto")}>Crypto</button>
      <button type="button" aria-pressed={bank} onClick={() => setMode("fiat")}>Fiat</button>
    </div>}
    <div className="glass-field glass-bank-field">
      <label htmlFor="merchant-view">Show</label>
      <select id="merchant-view" value={view} onChange={(event) => setView(event.target.value as MerchantHistoryView)}>
        {Object.entries(MERCHANT_HISTORY_VIEWS).filter(([key]) => bank || !["PENDING_SETTLEMENT", "PROVIDER_SETTLEMENT"].includes(key))
          .map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    {bank && <p className="glass-caption">USD bank settlement · Rapyd Sandbox · no actual bank credit. History covers your 50 most recent invoices.</p>}
    {error && <><p role="alert">{error}</p><button type="button" className="glass-action glass-secondary" onClick={reload}>Check again</button></>}
    {!items && !error && <StatePanel kind="loading" title="Reading invoices">Checking your payments.</StatePanel>}
    {items && listed.length === 0 && <p>No invoices in this view.</p>}
    {listed.length > 0 && <ul className="glass-stack glass-merchant-history">
      {listed.map((item) => {
        const { request } = item;
        const settlement = item.mode === "USD_BANK_SANDBOX" ? item.settlement : undefined;
        const finalizedAt = settlement?.collectionEvidence?.finalizedAt;
        const date = finalizedAt ?? request.updatedAt;
        const reference = `${request.reference.slice(0, 6)}…${request.reference.slice(-6)}`;
        return <li key={request.requestId} className="glass-panel glass-stack">
          <div className="glass-merchant-topline"><h3>{request.label}</h3><strong>{invoiceAmount(item)}</strong></div>
          <dl className="glass-details glass-history-details">
            <div><dt>{finalizedAt ? "Payment finalized" : "Last updated"}</dt><dd><time dateTime={date}>{new Date(date).toLocaleString()}</time></dd></div>
            <div><dt>Invoice reference</dt><dd title={request.reference}>{reference}</dd></div>
            <div><dt>Customer payment</dt><dd>{customerPaymentLabel(request)}</dd></div>
            <div><dt>{item.mode === "USDC" ? "Settlement" : "USD settlement"}</dt><dd>{usdSettlementLabel(request, settlement)}</dd></div>
          </dl>
          <Link className="glass-action glass-secondary glass-material" href={invoiceHref(item)} aria-label={`View invoice ${reference}`}>View invoice and receipt</Link>
        </li>;
      })}
    </ul>}
    {items && <button type="button" className="glass-underlined" onClick={reload}>Refresh history</button>}
  </section>;
}

/** Inputs: None. Returns: Business identity, settlement methods and account controls. Errors: Shown inline. */
export function BusinessProfile() {
  const { crypto, access, name } = useMerchantAccount();
  const { session } = useWallet();
  const merchant = access.merchant;
  return <div className="glass-stack">
    <section className="glass-panel glass-stack" aria-label="Business">
      <NetworkBadge />
      <h2>{name ?? "Your business"}</h2>
      <dl className="glass-details">
        <div><dt>Crypto settlement</dt><dd>{crypto ? <>USDC to <span className="glass-address">{crypto.owner}</span></> : "Connect your wallet"}</dd></div>
        <div><dt>Fiat settlement</dt><dd>{merchant?.settlementDestination
          ? `USD to ${merchant.settlementDestination.displayName} •••• ${merchant.settlementDestination.accountLast4} · Sandbox`
          : fiatChoiceText(access.fiat).detail}</dd></div>
        {merchant && <div><dt>Business sign-in</dt><dd>{merchant.access === "WALLET" && merchant.walletAddress
          ? `Wallet ${shortAddress(merchant.walletAddress)} · until ${new Date(merchant.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
          : "Operator access link (legacy)"}</dd></div>}
      </dl>
      {merchant && <button type="button" className="glass-action glass-secondary" disabled={access.busy} onClick={() => void access.signOut()}>Sign out of business</button>}
      {!merchant && (access.fiat.state === "SIGN_IN" || access.fiat.state === "PAUSED") && <button type="button" className="glass-action glass-secondary" disabled={access.busy}
        onClick={() => void access.signIn()}>{access.busy ? "Waiting for your wallet…" : "Sign in to your business"}</button>}
      <ActionLink href="/v2/merchant" secondary icon="shop">Accept payment</ActionLink>
    </section>
    {session ? <WalletPanel /> : <><p>Connect the wallet that receives your payments.</p><WalletPanel /></>}
    <div className="glass-panel glass-list">
      <Link href="/v2/appearance"><Icon name="profile" /><span>Appearance</span><Icon name="right" /></Link>
    </div>
    <ExperienceSwitch />
  </div>;
}
