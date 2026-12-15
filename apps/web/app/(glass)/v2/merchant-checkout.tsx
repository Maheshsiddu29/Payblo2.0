"use client";

import { TestFundingHelp } from "./test-funding.tsx";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  atomicToDecimal, CLUSTER_PROFILES, decimalToAtomic, NOMINAL_USD_CONVENTION,
  NOMINAL_USD_CONVENTION_TEXT, NOMINAL_USD_CONVENTION_VERSION, parseCreatePaymentRequest, parseUuid, readResponseObject,
} from "@payblo/shared/v2";
import { NetworkBadge, shortAddress, WalletPanel } from "./account.tsx";
import {
  parseCreateFiatInvoiceRequest, PAYOUT_HELD_TEXT, readBankInvoice, USD_SANDBOX_MAX_PAYOUT_CENTS, type MerchantSessionView,
} from "./bank-service.ts";
import { Field, Icon, StatePanel } from "./controls.tsx";
import { useMerchantAccess } from "./merchant-access.tsx";
import { fiatChoiceText, type FiatOption } from "./merchant-options.ts";
import { AmountEditor } from "./interaction.tsx";
import { BankInvoiceStatus } from "./merchant/bank/bank-checkout.tsx";
import { DirectInvoiceStatus } from "./merchant/direct-invoice.tsx";
import {
  BANK_INVOICES, creationKey, customerPaymentLabel, DIRECT_INVOICES, INVOICE_PHASE_TEXT, invoicePhase, listMerchantInvoices, needsRecovery,
  needsSettlementFollowUp, parseCreationJournal, readMerchantInvoice, usdSettlementLabel, WATCHED_INVOICE_LIMIT, type MerchantAccount,
  type MerchantInvoice,
} from "./merchant-invoices.ts";
import { useVersionedPoll } from "./poll.ts";
import { HELD_PAYOUT_INTERVAL_MS } from "./poll-core.ts";
import { displayUsd } from "./presentation.tsx";
import { api, errorMessage, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

/** M6.7-B: how often the landing screen re-reads each open invoice it lists (at most WATCHED_INVOICE_LIMIT of them). */
const ACTIVE_WATCH_MS = 4000;
/** The business name and the accepted nominal-USD convention version, remembered on this browser for crypto invoices. */
const LABEL_KEY = "payblo-v2:merchant-label";
const CONVENTION_KEY = "payblo-v2:nominal-usd-accepted";
const CREATE_REJECTED = ["VALIDATION_FAILED", "BENEFICIARY_NOT_VERIFIED", "USD_PRICING_UNAVAILABLE", "SETTLEMENT_UNAVAILABLE",
  "SETTLEMENT_TERMS_NOT_ACCEPTED", "CLUSTER_MISMATCH", "RECIPIENT_TOKEN_ACCOUNT_MISSING", "SETTLEMENT_LIQUIDITY_UNAVAILABLE"];

/** Inputs: error - API failure. Returns: Whether the owning session has ended. Errors: None. */
function sessionEnded(error: unknown) {
  return error instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(error.code);
}

/** Inputs: invoice - Bound merchant invoice. Returns: Display amount. Errors: None for checked amounts. */
function invoiceAmount({ request }: MerchantInvoice) {
  return request.pricing ? displayUsd(request.pricing.amountMinor) : request.amountAtomic
    ? `${atomicToDecimal(request.amountAtomic, request.asset.decimals)} ${request.asset.symbol}` : request.asset.symbol;
}

/** Inputs: invoice - Bound merchant invoice. Returns: Server status version. Errors: None. */
const versionOf = ({ request }: MerchantInvoice) => request.statusVersion;
/** Inputs: invoice - Bound merchant invoice. Returns: Status poll delay in milliseconds. Errors: None. */
function intervalOf(invoice: MerchantInvoice) {
  if (needsRecovery(invoice)) return 2500;
  if (!needsSettlementFollowUp(invoice)) return Infinity;
  // Operator intervention uses occasional reads while the detail stays open.
  const settlement = invoice.mode === "USD_BANK_SANDBOX" ? invoice.settlement : null;
  return settlement && (settlement.statusText === PAYOUT_HELD_TEXT || settlement.actions.payoutRecovery === "OPERATOR_REVIEW")
    ? HELD_PAYOUT_INTERVAL_MS : 5000;
}

/** The two ways a merchant can be paid (M6.7 §C). */
export type AcceptMode = MerchantAccount["mode"];

/**
 * Inputs: initialRequest - Explicit invoice link from history. initialMode - The settlement mode of that invoice, or the mode
 *   chosen from Business home.
 * Returns: Accept payment: a choice of crypto or fiat, then one amount, invoice and receipt flow for both. Errors: Shown inline.
 */
export function MerchantCheckout({ initialRequest, initialMode }: { initialRequest?: string; initialMode?: AcceptMode }) {
  const wallet = useWallet();
  const access = useMerchantAccess();
  const [mode, setMode] = useState<AcceptMode | null>(initialMode ?? null);
  const [switchBlocked, setSwitchBlocked] = useState(false);
  const [notice, setNotice] = useState("");

  const account = useMemo<MerchantAccount | null>(() => mode === "USD_BANK_SANDBOX" && access.merchant
    ? { mode, cluster: access.merchant.cluster, owner: access.merchant.merchantId }
    : mode === "USDC" && wallet.session ? { mode, cluster: wallet.session.cluster, owner: wallet.session.walletAddress } : null,
  [mode, access.merchant, wallet.session]);

  if (mode === null) return <AcceptChooser access={access} onChoose={(choice) => { setNotice(""); setMode(choice); }} />;

  const fiat = access.fiat;
  const back = () => { if (!switchBlocked) { setMode(null); setNotice(""); } };
  const header = <ModeHeader mode={mode} account={account} merchant={access.merchant} fiat={fiat} onBack={back} backBlocked={switchBlocked && account !== null}
    onSignOut={mode === "USD_BANK_SANDBOX" && access.merchant ? () => void access.signOut() : undefined} busy={access.busy} />;

  if (mode === "USDC" && !account) {
    return <div className="glass-stack glass-accept">{header}
      {wallet.loading ? <StatePanel kind="loading" title="Checking wallet">Loading wallet access.</StatePanel>
        : <><p className="glass-caption">Connect the wallet that receives your USDC payments.</p><WalletPanel /></>}
    </div>;
  }
  if (mode === "USD_BANK_SANDBOX" && !account) {
    return <div className="glass-stack glass-accept">{header}<FiatSignIn access={access} /></div>;
  }
  const acceptingNew = mode === "USDC" ? null
    : fiat.state === "READY" || fiat.state === "HELD_TEST" ? null
    : fiat.state === "PAUSED" ? "USD payouts are paused, so Payblo is not accepting new fiat payments. Use a crypto payment instead."
    : fiat.state === "NO_DESTINATION" ? "Payblo has not verified a bank account for this business yet."
    : fiat.state === "CHECKING" ? "Checking fiat settlement…" : "Fiat payments are unavailable right now.";
  return <div className="glass-stack glass-accept">
    {notice && <p className="glass-panel" role="alert">{notice}</p>}
    <MerchantPayments key={`${account!.mode}:${account!.cluster}:${account!.owner}`} account={account!} header={header}
      name={account!.mode === "USD_BANK_SANDBOX" ? access.merchant!.displayName : undefined}
      heldTest={mode === "USD_BANK_SANDBOX" && fiat.state === "HELD_TEST"} newPaymentsBlocked={acceptingNew}
      initialRequest={account!.mode === initialMode ? initialRequest : undefined} onRecoveryChange={setSwitchBlocked}
      onExpired={() => {
        if (account!.mode === "USDC") wallet.invalidateSession();
        else access.expire();
        setNotice("Your session ended. Sign in to check your payments.");
      }} />
  </div>;
}

/** Inputs: access - Merchant access. onChoose - Opens a flow. Returns: Exactly two options: crypto and fiat. Errors: None. */
function AcceptChooser({ access, onChoose }: { access: ReturnType<typeof useMerchantAccess>; onChoose: (mode: AcceptMode) => void }) {
  const fiat = fiatChoiceText(access.fiat);
  const crypto = access.crypto;
  return <section className="glass-stack glass-accept" aria-labelledby="accept-choice">
    <h2 id="accept-choice">How will the customer pay?</h2>
    <div className="glass-accept-options">
      <button type="button" className="glass-accept-option glass-material" disabled={crypto.state === "CHECKING"} onClick={() => onChoose("USDC")}>
        <span className="glass-emblem"><Icon name="wallet" /></span>
        <span className="glass-accept-copy"><strong>Crypto payment</strong>
          <span>{crypto.state === "READY" ? `USDC straight to your wallet ${shortAddress(crypto.walletAddress)}` : "USDC straight to your wallet. Connect it first."}</span></span>
        <Icon name="right" />
      </button>
      <button type="button" className="glass-accept-option glass-material" disabled={!fiat.enabled} aria-describedby="fiat-choice-detail"
        onClick={() => onChoose("USD_BANK_SANDBOX")}>
        <span className="glass-emblem"><Icon name="assets" /></span>
        <span className="glass-accept-copy"><strong>Fiat payment {fiat.badge && <span className="glass-chip" data-tone={fiat.enabled ? "info" : "muted"}>{fiat.badge}</span>}</strong>
          <span id="fiat-choice-detail">{fiat.detail}</span></span>
        <Icon name="right" />
      </button>
    </div>
    <p className="glass-caption">Either way the customer scans the QR or types the six-digit code. Nothing is charged until they approve in their wallet.</p>
  </section>;
}

/**
 * Inputs: mode - Flow. account - Authorized owner or null. merchant - Business session. fiat - Fiat option. onBack - Return to the
 *   choice. backBlocked - A payment needs attention first. onSignOut - Business sign-out. busy - Auth in progress.
 * Returns: The flow's title and where the money goes. Errors: None.
 */
function ModeHeader({ mode, account, merchant, fiat, onBack, backBlocked, onSignOut, busy }: {
  mode: AcceptMode; account: MerchantAccount | null; merchant: MerchantSessionView | null; fiat: FiatOption; onBack: () => void;
  backBlocked: boolean; onSignOut?: () => void; busy: boolean;
}) {
  const destination = mode === "USDC"
    ? account ? `USDC to wallet ${shortAddress(account.owner)}` : "USDC to your wallet"
    : merchant?.settlementDestination ? `USD to ${merchant.settlementDestination.displayName} •••• ${merchant.settlementDestination.accountLast4}`
      : "USD to your business bank account";
  return <header className="glass-accept-mode">
    <div>
      <p className="glass-caption">{mode === "USDC" ? "Crypto payment" : `Fiat payment${merchant ? ` · ${merchant.displayName}` : ""}`}</p>
      <h2>{destination}</h2>
      {mode === "USD_BANK_SANDBOX" && <p className="glass-caption">Rapyd Sandbox · simulated delivery, no actual bank credit{fiat.state === "HELD_TEST" ? " · payouts held (controlled test)" : ""}</p>}
    </div>
    <div className="glass-accept-mode-actions">
      <button type="button" className="glass-underlined" onClick={onBack} disabled={backBlocked}
        title={backBlocked ? "Finish or check the current payment first" : undefined}>Change</button>
      {onSignOut && <button type="button" className="glass-underlined" onClick={onSignOut} disabled={busy}>Sign out</button>}
    </div>
  </header>;
}

/** Inputs: access - Merchant access. Returns: Business sign-in with the connected wallet (no access token). Errors: Shown inline. */
function FiatSignIn({ access }: { access: ReturnType<typeof useMerchantAccess> }) {
  const fiat = access.fiat;
  if (fiat.state === "CHECKING") return <StatePanel kind="loading" title="Checking business access">Loading account access.</StatePanel>;
  if (fiat.state === "CONNECT_WALLET") return <><p className="glass-caption">Connect your business wallet, then sign in to your business.</p><WalletPanel /></>;
  if (fiat.state === "NOT_LINKED") return <StatePanel title="Not set up for this wallet">
    This wallet is not linked to a Payblo business, so it cannot accept fiat payments. Use a crypto payment, or ask Payblo to set up bank settlement for your business.
  </StatePanel>;
  if (fiat.state === "UNAVAILABLE") return <StatePanel title="Fiat payments unavailable">Bank settlement is not available on this network.</StatePanel>;
  if (fiat.state === "PAUSED") return <StatePanel title="Fiat payments paused">
    USD payouts are paused, so Payblo is not accepting new fiat payments. Use a crypto payment instead.
  </StatePanel>;
  return <section className="glass-panel glass-stack" aria-labelledby="business-sign-in">
    <h2 id="business-sign-in">Sign in to your business</h2>
    <p>Approve one message in your wallet. It proves you control the wallet linked to your business. It does not approve any payment or transfer.</p>
    {fiat.state === "ERROR" && <p role="alert" className="glass-caption">{fiat.message}</p>}
    <button type="button" className="glass-action glass-primary" disabled={access.busy} onClick={() => void access.signIn()}>
      {access.busy ? "Waiting for your wallet…" : "Sign in with wallet"}</button>
  </section>;
}

/**
 * Recovers and issues payments for the active merchant account.
 * Inputs: account - Authorized invoice owner. name - Onboarded display name. hidden - Settings is open.
 *   initialRequest - Explicit history link. onRecoveryChange - Reports whether settings changes must wait. onExpired - Clears an expired session.
 * Returns: Shared amount entry, live status, and transaction history.
 * Errors: Owner reads, input validation, and uncertain issuance outcomes are shown inline.
 */
function MerchantPayments({ account, name, header, heldTest, newPaymentsBlocked, initialRequest, onRecoveryChange, onExpired }: {
  account: MerchantAccount; name?: string; header: ReactNode; heldTest: boolean; newPaymentsBlocked: string | null; initialRequest?: string;
  onRecoveryChange: (blocked: boolean) => void; onExpired: () => void;
}) {
  const { cluster } = account;
  const mainnet = cluster === "solana-mainnet";
  const [items, setItems] = useState<MerchantInvoice[] | null>(null);
  const [selected, setSelected] = useState<string | null>(initialRequest ?? null);
  const [history, setHistory] = useState(false);
  const [listCheck, setListCheck] = useState(0);
  const [statusCheck, setStatusCheck] = useState(0);
  const [listError, setListError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [label, setLabel] = useState(() => { try { return localStorage.getItem(LABEL_KEY) ?? ""; } catch { return ""; } });
  const [accepted, setAccepted] = useState(() => { try { return localStorage.getItem(CONVENTION_KEY) === String(NOMINAL_USD_CONVENTION_VERSION); } catch { return false; } });
  const [rememberedTerms] = useState(accepted);
  const lock = useRef(false);
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const storageKey = creationKey(account);

  /** Inputs: None. Returns: Pending creation from the durable or legacy journal. Errors: Storage and invalid journal failures. */
  const readJournal = useCallback(() => {
    const draft = localStorage.getItem(storageKey) ?? sessionStorage.getItem(storageKey);
    return draft ? parseCreationJournal(draft) : null;
  }, [storageKey]);

  const list = useCallback((signal: AbortSignal) =>
    listMerchantInvoices(account, location.origin, signal), [account]);

  useEffect(() => {
    const controller = new AbortController();
    setItems(null);
    setListError("");
    void list(controller.signal).then((latest) => {
      if (controller.signal.aborted) return;
      setPending(Boolean(readJournal()));
      setItems(latest);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (sessionEnded(cause)) expired.current();
      else setListError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [list, listCheck, readJournal]);

  // M6.7-B §A: invoices are independent. Open ones are listed (and watched) while the merchant starts another payment;
  // none of them is opened automatically and none blocks creation. Core keeps each invoice's own state machine.
  const active = items?.filter(needsRecovery) ?? [];
  const requestId = history ? null : selected;
  const read = useCallback((signal: AbortSignal) => {
    void statusCheck;
    return readMerchantInvoice(account, requestId!, location.origin, signal);
  }, [account, requestId, statusCheck]);
  // Bank invoices are held server-side until their status version changes; direct invoices keep interval reads.
  const heldRead = useCallback((signal: AbortSignal, afterVersion: number) =>
    readMerchantInvoice(account, requestId!, location.origin, signal, afterVersion), [account, requestId]);
  const poll = useVersionedPoll(requestId, read, versionOf, intervalOf, account.mode === "USD_BANK_SANDBOX" ? heldRead : undefined);
  const invoice = poll.value;

  useEffect(() => {
    if (sessionEnded(poll.error)) expired.current();
  }, [poll.error]);

  useEffect(() => {
    if (!invoice) return;
    setSelected(invoice.request.requestId);
    setItems((prior) => prior?.map((item) => item.request.requestId === invoice.request.requestId &&
      item.request.statusVersion <= invoice.request.statusVersion ? invoice : item) ?? null);
  }, [invoice]);

  // Only an interrupted creation (its idempotency journal) must finish before the merchant switches payment type.
  const switchBlocked = busy || pending;
  useEffect(() => onRecoveryChange(switchBlocked), [onRecoveryChange, switchBlocked]);

  // M6.7-B §C: live status for the open invoices listed on the landing screen, each read on its own (owner reads only).
  const watchKey = !history && !requestId && items ? active.slice(0, WATCHED_INVOICE_LIMIT).map((item) => item.request.requestId).join(",") : "";
  useEffect(() => {
    if (!watchKey) return;
    const ids = watchKey.split(",");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible") {
        const reads = await Promise.allSettled(ids.map((id) => readMerchantInvoice(account, id, location.origin, controller.signal)));
        if (controller.signal.aborted) return;
        if (reads.some((read) => read.status === "rejected" && sessionEnded(read.reason))) { expired.current(); return; }
        const fresh = new Map(reads.flatMap((read) => read.status === "fulfilled" ? [[read.value.request.requestId, read.value] as const] : []));
        setItems((prior) => prior?.map((item) => {
          const next = fresh.get(item.request.requestId);
          return next && next.request.statusVersion >= item.request.statusVersion ? next : item;
        }) ?? null);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void tick(), ACTIVE_WATCH_MS);
    };
    timer = setTimeout(() => void tick(), ACTIVE_WATCH_MS);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [watchKey, account]);

  /** Inputs: amount - Decimal draft in the displayed currency, or undefined to recover the same creation. Returns: Nothing. Errors: Failed reads block creation and uncertain writes keep the key. */
  async function issue(amount?: string) {
    if (lock.current || !items || history || requestId) return;
    lock.current = true;
    setBusy(true);
    setNotice("");

    /** Inputs: None. Returns: Nothing. Errors: Propagates a failed read, write, or unexpected response. */
    async function createOrRecover() {
      // Recheck on an explicit action, including after another tab has issued a payment.
      const latest = await list(AbortSignal.timeout(20_000));
      setItems(latest);
      // M6.7-B: an open invoice does not block a new one. Only this account's interrupted creation (same idempotency
      // key, same body) is finished first, so one tap never creates two invoices.
      const prior = readJournal();
      // A new fiat collection is never started while Core refuses them (paused payouts); recovering one already sent is.
      if (!prior && newPaymentsBlocked) { setNotice(newPaymentsBlocked); return; }
      if (amount !== undefined && prior) {
        setPending(true);
        return;
      }
      let serialized: string;
      if (prior) serialized = prior.body;
      else {
        if (amount === undefined) return;
        try {
          if (account.mode === "USD_BANK_SANDBOX") {
            const amountMinor = decimalToAtomic(amount, 2, "payment amount");
            serialized = JSON.stringify(parseCreateFiatInvoiceRequest({
              amountMinor: Number(amountMinor), label: name!, expiresInSeconds: 300,
            }));
          } else {
            if (!label.trim() || !mainnet && !accepted) return;
            try {
              localStorage.setItem(LABEL_KEY, label.trim());
              if (!mainnet) localStorage.setItem(CONVENTION_KEY, String(NOMINAL_USD_CONVENTION_VERSION));
            } catch { /* remembered for this visit only */ }
            const asset = CLUSTER_PROFILES[cluster].settlementAssets[0]!;
            const body = {
              cluster, mint: asset.mint, purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", expiresInSeconds: 300,
              label: label.trim(),
              ...(mainnet ? { amountAtomic: decimalToAtomic(amount, asset.decimals, "payment amount") }
                : { pricing: { currency: "USD", amountMinor: decimalToAtomic(amount, 2, "payment amount"),
                  convention: NOMINAL_USD_CONVENTION, acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION } }),
            };
            parseCreatePaymentRequest(body);
            serialized = JSON.stringify(body);
          }
        } catch {
          setNotice(account.mode === "USD_BANK_SANDBOX"
            ? `Enter a USD amount from $0.01 to ${displayUsd(String(USD_SANDBOX_MAX_PAYOUT_CENTS))}.`
            : mainnet ? "Enter a valid USDC amount with up to six decimal places." : "Enter a valid USD amount.");
          return;
        }
      }
      const key = prior?.key ?? crypto.randomUUID();
      const body = readResponseObject(JSON.parse(serialized), "");
      localStorage.setItem(storageKey, JSON.stringify({ key, body: serialized }));
      setPending(true);
      let requestId: string;
      try {
        requestId = account.mode === "USD_BANK_SANDBOX"
          ? (await api(BANK_INVOICES, readBankInvoice, { method: "POST", body, key })).request.requestId
          : await api(DIRECT_INVOICES, (value) => parseUuid(readResponseObject(value, "").requestId, "requestId"), { method: "POST", key, body });
      } catch (cause) {
        if (cause instanceof ServiceError && CREATE_REJECTED.includes(cause.code)) {
          sessionStorage.removeItem(storageKey);
          localStorage.removeItem(storageKey);
          setPending(false);
        }
        throw cause;
      }
      const created = await readMerchantInvoice(account, requestId, location.origin, AbortSignal.timeout(20_000));
      if (created.mode === "USD_BANK_SANDBOX") {
        if (created.request.pricing?.amountMinor !== String(body.amountMinor)) throw new Error("Payment amount mismatch.");
      } else if (body.pricing !== undefined) {
        if (created.request.pricing?.amountMinor !== readResponseObject(body.pricing, "pricing").amountMinor)
          throw new Error("Payment amount mismatch.");
      } else if (created.request.pricing !== null || created.request.asset.mint !== body.mint ||
          created.request.amountAtomic !== body.amountAtomic) {
        throw new Error("Payment asset or amount mismatch.");
      }
      sessionStorage.removeItem(storageKey);
      localStorage.removeItem(storageKey);
      setPending(false);
      setItems([created, ...latest.filter((item) => item.request.requestId !== requestId)]);
      setSelected(requestId);
    }

    try {
      if (navigator.locks) await navigator.locks.request(storageKey, createOrRecover);
      else await createOrRecover();
    } catch (cause) {
      if (sessionEnded(cause)) expired.current();
      else setNotice(cause instanceof ServiceError && cause.code === "SETTLEMENT_LIQUIDITY_UNAVAILABLE"
        ? "USD settlement capacity is unavailable for this payment. Check settlement status before trying again."
        : errorMessage(cause));
    } finally { lock.current = false; setBusy(false); }
  }

  /** Inputs: None. Returns: Nothing. Errors: A failed list check keeps amount entry hidden. */
  function reopenPayments() {
    setSelected(null);
    setHistory(false);
    setNotice("");
    setItems(null);
    setListCheck((count) => count + 1);
  }

  // Activity keeps every invoice (open, paid, cancelled, expired), newest first, each with its phase.
  const historyItems = history ? items ?? [] : [];
  const focused = Boolean(requestId && invoice && !history);
  return <div className={`glass-stack glass-merchant-workspace${focused ? " glass-invoice-focus" : ""}`} data-mode={account.mode === "USDC" ? "crypto" : "fiat"}>
    {!focused && header}
    {focused && <p className="glass-caption glass-invoice-mode">{account.mode === "USDC" ? "Crypto payment · USDC" : `Fiat payment · USD${name ? ` · ${name}` : ""}`}</p>}
    {notice && <p className="glass-panel" role="alert">{notice}</p>}
    {items && (history || selected) && <div className="glass-merchant-topline">
      <button type="button" className="glass-underlined" disabled={busy} onClick={() => reopenPayments()}>{history ? "Back" : "All payments"}</button>
      <span />
    </div>}
    {listError && <>
      <StatePanel title="Could not check payments">{listError}</StatePanel>
      <button type="button" className="glass-action glass-secondary" onClick={() => reopenPayments()}>Check payments</button>
    </>}
    {!items && !listError && <StatePanel kind="loading" title="Checking payments">Checking for existing customer payments.</StatePanel>}
    {history && items && <section className="glass-panel glass-stack">
      <h2>Transaction history</h2>
      {historyItems.length === 0 && <p>No payments in history yet.</p>}
      {account.mode === "USD_BANK_SANDBOX" && items.length === 50 &&
        <p className="glass-caption">Bank history covers the 50 most recent invoices.</p>}
      {historyItems.length > 0 && <ul className="glass-stack glass-merchant-history">
        {historyItems.map((item) => {
          const { request } = item;
          const settlement = item.mode === "USD_BANK_SANDBOX" ? item.settlement : undefined;
          const finalizedAt = settlement?.collectionEvidence?.finalizedAt;
          const date = finalizedAt ?? request.updatedAt;
          const reference = `${request.reference.slice(0, 6)}…${request.reference.slice(-6)}`;
          const phase = INVOICE_PHASE_TEXT[invoicePhase(item)];
          return <li key={request.requestId} className="glass-panel glass-stack">
            <div className="glass-merchant-topline"><h3>{request.label}</h3><strong>{invoiceAmount(item)}</strong></div>
            <p className="glass-history-row-status"><span className="glass-chip" data-tone={phase.tone}>{phase.label}</span></p>
            <dl className="glass-details glass-history-details">
              <div><dt>{finalizedAt ? "Payment finalized" : "Last updated"}</dt><dd><time dateTime={date}>{new Date(date).toLocaleString()}</time></dd></div>
              <div><dt>Invoice reference</dt><dd title={request.reference}>{reference}</dd></div>
              <div><dt>Customer payment</dt><dd>{customerPaymentLabel(request)}</dd></div>
              <div><dt>{item.mode === "USDC" ? "Settlement" : "USD settlement"}</dt><dd>{usdSettlementLabel(request, settlement)}</dd></div>
            </dl>
            <button type="button" className="glass-action glass-secondary" aria-label={`View payment ${reference}`}
              onClick={() => { setSelected(request.requestId); setHistory(false); }}>View payment</button>
          </li>;
        })}
      </ul>}
    </section>}
    {!history && !requestId && active.length > 0 && <section className="glass-stack glass-active-payments" aria-labelledby="active-payments">
      <h2 id="active-payments">Active payments</h2>
      <ul className="glass-active-list">
        {active.map((item) => {
          const phase = INVOICE_PHASE_TEXT[invoicePhase(item)];
          return <li key={item.request.requestId}>
            <button type="button" className="glass-active-row" onClick={() => setSelected(item.request.requestId)}
              aria-label={`Open ${item.request.label} ${invoiceAmount(item)}, ${phase.label}`}>
              <span>{item.request.label}</span><strong>{invoiceAmount(item)}</strong>
              <span className="glass-chip" data-tone={phase.tone}>{phase.label}</span>
            </button>
          </li>;
        })}
      </ul>
      {active.length > WATCHED_INVOICE_LIMIT && <p className="glass-caption">Live status shows for the {WATCHED_INVOICE_LIMIT} newest. Open any payment to check it.</p>}
    </section>}
    {requestId && !invoice && !poll.error && <StatePanel kind="loading" title="Checking payment status">Reading the latest update.</StatePanel>}
    {invoice && (invoice.mode === "USD_BANK_SANDBOX"
      ? <BankInvoiceStatus key={requestId} invoice={invoice} statusUnavailable={Boolean(poll.error)} onChange={() => setStatusCheck((count) => count + 1)} />
      : <DirectInvoiceStatus key={requestId} invoice={invoice.request} statusUnavailable={Boolean(poll.error)} onChange={() => setStatusCheck((count) => count + 1)} />)}
    {poll.error ? <p role="alert">{errorMessage(poll.error)}</p> : null}
    {requestId && (!invoice || needsRecovery(invoice) || needsSettlementFollowUp(invoice) || Boolean(poll.error)) &&
      <button type="button" className="glass-action glass-secondary" onClick={() => setStatusCheck((count) => count + 1)}>Check status</button>}
    {invoice && !poll.error && <div className="glass-invoice-actions">
      <button type="button" className="glass-action glass-primary" disabled={busy} onClick={() => reopenPayments()}>New payment</button>
      {needsRecovery(invoice) && <p className="glass-caption">This invoice stays open. You can return to it from Active payments.</p>}
    </div>}
    {items && !history && !requestId && !pending && newPaymentsBlocked && <StatePanel title="Fiat payments paused">{newPaymentsBlocked}</StatePanel>}
    {items && !history && !requestId && (!newPaymentsBlocked || pending) && (pending
      ? <>
        <StatePanel title="Payment creation interrupted">Check the previous creation before starting another payment.</StatePanel>
        <button type="button" className="glass-action glass-primary" disabled={busy}
          onClick={() => void issue()}>{busy ? "Checking…" : "Recover payment"}</button>
      </>
      : <section className="glass-panel glass-stack">
        {account.mode === "USDC" && mainnet && <>
          <NetworkBadge />
          <dl className="glass-details"><div><dt>Verified receiving wallet</dt>
            <dd className="glass-address">{account.owner}</dd></div></dl>
        </>}
        <AmountEditor mode="merchant" denomination={mainnet ? "USDC" : "USD"} footer={(amount, invalid) => <>
          {account.mode === "USDC" && <>
            <Field id="invoice-label" label="Business name shown to the customer" maxLength={64} value={label} onChange={(event) => setLabel(event.target.value)} />
            {!mainnet && (rememberedTerms ? <p className="glass-caption">{NOMINAL_USD_CONVENTION_TEXT}</p> : <label className="glass-terms">
              <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
              <span>{NOMINAL_USD_CONVENTION_TEXT}</span>
            </label>)}
          </>}
          {account.mode === "USD_BANK_SANDBOX" && heldTest && <p className="glass-caption" role="note">Controlled held-payment test: the customer's payment is collected and the USD payout stays held until Payblo releases it.</p>}
          <button type="button" className="glass-action glass-primary" disabled={busy || invalid || !/[1-9]/.test(amount) ||
            (account.mode === "USDC" && (!label.trim() || !mainnet && !accepted))}
            onClick={() => void issue(amount)}>{busy ? "Creating payment…" : "Create payment"}</button>
          {account.mode === "USDC" && !mainnet && <TestFundingHelp address={account.owner} receiving />}
        </>} />
      </section>)}
    {items && !history && !requestId && <button type="button" className="glass-underlined glass-accept-history" disabled={busy} onClick={() => {
      setSelected(null);
      setHistory(true);
      setListCheck((count) => count + 1);
    }}>Payment history</button>}
  </div>;
}
