"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { buildCheckoutUrl, parseUuid, parseVerifiedReceipt, readResponseArray, readResponseObject,
  type VerifiedReceipt } from "@payblo/shared/v2";
import { readBoundIntent, readIntentEvents, type BoundIntent } from "./recovery-service.ts";
import { PERSONAL_HISTORY_VIEWS, PersonalHistory, type PersonalHistoryView } from "./personal-history.tsx";
import { WalletPanel } from "./account.tsx";
import { BankProgress } from "./bank-progress.tsx";
import { readCheckoutStatus, type CheckoutStatus } from "./bank-service.ts";
import { Field, StatePanel } from "./controls.tsx";
import { receiptMatchesPayment } from "./payment-record.ts";
import { held, intentInterval, requestInterval, requestVersion, useVersionedPoll, versionOf } from "./poll.ts";
import { displayToken, ReceiptPanel } from "./presentation.tsx";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

const WalletTransferCheckout = dynamic(() => import("./checkout.tsx").then((module) => module.WalletTransferCheckout));

const STATES: Record<BoundIntent["state"], string> = {
  CREATED: "Payment started", QUOTED: "Funding quoted", READY: "Awaiting wallet authorization",
  PROCESSING: "Payment verification pending", CONFIRMED: "Payment confirmed. Finality is pending.",
  FINALIZED: "Crypto payment finalized", REQUIRES_REVIEW: "Payment requires review. Do not send another payment.",
  FAILED: "Payment failed", EXPIRED: "Payment expired", CANCELLED: "Payment cancelled",
};

/** Inputs: None. Returns: The person's payment history, or one payment record by ID. Errors: Validation stays inline. */
export function PaymentRecordLookup() {
  const { session, loading } = useWallet();
  const search = useSearchParams();
  const kind = search.get("kind");
  const view = search.get("view");
  const initialView: PersonalHistoryView = view && Object.hasOwn(PERSONAL_HISTORY_VIEWS, view) ? view as PersonalHistoryView
    : kind === "P2P" ? "SENT" : kind === "MERCHANT" ? "MERCHANT" : kind === "REMITTANCE" ? "REMITTANCE" : "ALL";
  return <div className="glass-stack">
    {loading ? <p role="status">Checking your session…</p> : session
      ? <PaymentRecordForm key={session.cluster + ":" + session.walletAddress + ":" + String(search.get("intent"))}
        initial={search.get("intent") ?? ""} initialView={initialView} />
      : <><p>Sign in to see your payments from any device.</p><WalletPanel /></>}
  </div>;
}

/** Inputs: initial - ID supplied by the payment record link. initialView - History view. Returns: History, lookup form and a bound status view. Errors: Shown inline. */
function PaymentRecordForm({ initial, initialView }: { initial: string; initialView: PersonalHistoryView }) {
  const [entry, setEntry] = useState(initial);
  const [intentId, setIntentId] = useState(() => {
    try { return initial ? parseUuid(initial, "Payment ID") : ""; }
    catch { return ""; }
  });
  const [notice, setNotice] = useState("");

  /** Inputs: event - Lookup submission. Returns: Opens the selected record without creating a payment. Errors: Invalid ID. */
  function lookup(event: FormEvent) {
    event.preventDefault();
    try {
      setIntentId(parseUuid(entry.trim(), "Payment ID"));
      setNotice("");
    } catch { setNotice("Enter a valid payment ID."); }
  }

  return <>
    <details className="glass-panel glass-payment-details">
      <summary>Find a payment by ID</summary>
      <form className="glass-stack" onSubmit={lookup}>
        <Field id="payment-id" label="Payment ID" value={entry} onChange={(event) => setEntry(event.target.value)}
          autoComplete="off" spellCheck={false} maxLength={36} />
        <button type="submit" className="glass-action glass-secondary">Check payment</button>
      </form>
      {notice && <p role="alert">{notice}</p>}
    </details>
    {intentId ? <>
      <PaymentRecord key={intentId} intentId={intentId} />
      <Link className="glass-underlined" href="/v2/activity">Back to payment history</Link>
    </> : <PersonalHistory initialView={initialView} />}
  </>;
}

/** Inputs: intentId - Selected Core identifier. Returns: Committed payment status and matching receipt. Errors: Kept distinct from payment failure. */
function PaymentRecord({ intentId }: { intentId: string }) {
  const { session, invalidateSession } = useWallet();
  const cluster = session?.cluster;
  const [receipt, setReceipt] = useState<VerifiedReceipt | null>(null);
  const [receiptError, setReceiptError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [closed, setClosed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const read = useCallback(async (signal: AbortSignal, version?: number) => {
    void retry;
    const intent = await api(`payment-intents/${intentId}${held(version)}`, readBoundIntent, { signal });
    if (intent.intentId !== intentId || intent.cluster !== cluster) throw new Error("Payment identity mismatch.");
    return intent;
  }, [intentId, cluster, retry]);
  const poll = useVersionedPoll(closed || resuming ? null : intentId, read, versionOf, intentInterval, read);

  const [resumeSnapshot, setResumeSnapshot] = useState<BoundIntent | null>(null);
  const intent = poll.value ?? (resuming ? resumeSnapshot : null);

  const reference = intent?.paymentRequest?.reference;
  const settlementAmountAtomic = intent?.settlement.amountAtomic;
  const recipient = intent?.recipient.walletAddress;
  const walletTransfer = intent?.kind === "P2P" && intent.recipient.source === "WALLET" && !reference;
  const resumeTransfer = useMemo(() => walletTransfer && recipient && settlementAmountAtomic
    ? { id: intentId, intentId, recipient, amountAtomic: settlementAmountAtomic } : null,
  [walletTransfer, intentId, recipient, settlementAmountAtomic]);
  const readRequest = useCallback(async (signal: AbortSignal, version?: number) => {
    void retry;
    const status = await api(`payment-requests/by-reference/${reference}/status${held(version)}`, readCheckoutStatus, { signal });
    if (status.reference !== reference || status.cluster !== cluster) throw new Error("Invoice identity mismatch.");
    return status;
  }, [reference, cluster, retry]);
  const request = useVersionedPoll(reference ?? null, readRequest, requestVersion, requestInterval,
    intent && !Number.isFinite(intentInterval(intent)) ? readRequest : undefined);
  const forbidden = poll.error instanceof ServiceError && ["NOT_FOUND", "FORBIDDEN"].includes(poll.error.code);

  useEffect(() => {
    if (forbidden) setClosed(true);
    if (poll.error instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(poll.error.code)) invalidateSession();
  }, [poll.error, forbidden, invalidateSession]);

  useEffect(() => {
    if (!intent?.receiptId || (intent.state !== "CONFIRMED" && intent.state !== "FINALIZED")) return;
    const controller = new AbortController();
    void api(`payment-intents/${intentId}/receipt`, parseVerifiedReceipt, { signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return;
      if (!receiptMatchesPayment(value, intent)) throw new Error("Receipt identity mismatch.");
      setReceipt(value);
      setReceiptError(false);
    }).catch(() => { if (!controller.signal.aborted) setReceiptError(true); });
    return () => controller.abort();
  }, [intent?.receiptId, intent?.state, intentId, retry]); // A new receipt ID is committed when verification changes.

  if (resuming && resumeTransfer) return <>
    <WalletTransferCheckout transfer={resumeTransfer} />
    <button type="button" className="glass-action glass-secondary" onClick={() => setResuming(false)}>Back to payment record</button>
  </>;

  if (!intent) return <p role="status">{closed || forbidden
    ? "This record could not be opened for this wallet and network. Check the ID or use the original invoice."
    : poll.error ? "The payment service could not answer. Checking again…" : "Reading payment record…"}</p>;

  const validReceipt = receipt && receipt.status === "ACTIVE" && receiptMatchesPayment(receipt, intent) &&
    (intent.state === "FINALIZED" && intent.complete && receipt.complete || intent.state === "CONFIRMED" && !receipt.complete);
  const settlement = request.value?.settlement;
  const sandbox = Boolean(settlement) || intent.payout?.mode === "SANDBOX";
  const unknownInvoiceSettlement = Boolean(reference && !request.value) || intent.kind === "REMITTANCE" && !sandbox;
  return <section className="glass-stack" aria-label="Payment record">
    <StatePanel title={STATES[intent.state]}>
      {intent.cluster === "solana-mainnet" ? "Solana Mainnet" : "Solana Devnet"}{sandbox ? " · Sandbox payout" : ""}
      {" · "}{displayToken(intent.settlement)}
      {intent.failure && <p>{intent.failure.message}</p>}
    </StatePanel>
    {settlement && <BankProgress settlement={settlement} />}
    {validReceipt && <ReceiptPanel receipt={receipt} fiat={sandbox}
      invoiceSettlementUnknown={unknownInvoiceSettlement} walletTransfer={!reference} manageLoan />}
    {(intent.receiptId || intent.state === "REQUIRES_REVIEW") &&
      <ReceiptHistory key={intent.intentId} intent={intent} fiat={sandbox}
        invoiceSettlementUnknown={unknownInvoiceSettlement} />}
    {(receiptError || Boolean(poll.error) || Boolean(request.error)) && <p role="status">The latest verification could not be read.</p>}
    {intent.receiptId && !validReceipt && !receiptError && <p role="status">Reading verified receipt…</p>}
    {resumeTransfer && ["GET_QUOTES", "PREPARE"].includes(intent.nextAction) && <button type="button"
      className="glass-action glass-secondary" onClick={() => { setResumeSnapshot(intent); setResuming(true); }}>Resume this transfer</button>}
    {resumeTransfer && intent.nextAction === "SIGN_AND_SUBMIT" && <p className="glass-caption">
      Open the original checkout to review the prepared attempt. Check this payment before authorizing again.
    </p>}
    <IntentTimeline intentId={intentId} version={intent.version} />
    {reference && (intent.kind === "REMITTANCE" && intent.paymentRequest
      ? <Link className="glass-underlined" href={`/v2/remittance/${intent.paymentRequest.requestId}`}>Open bank remittance</Link>
      : <Link className="glass-underlined" href={new URL(buildCheckoutUrl(location.origin, reference)).pathname}>Open original invoice</Link>)}
    {(receiptError || Boolean(poll.error) || Boolean(request.error)) && <button type="button" className="glass-action glass-secondary"
      onClick={() => setRetry((count) => count + 1)}>Check again</button>}
  </section>;
}

/** Inputs: intent - Payer-owned payment. fiat - Invoice has a sandbox payout. invoiceSettlementUnknown - Invoice details could not be read. Returns: Historical Core receipts on demand. Errors: Shown inline. */
function ReceiptHistory({ intent, fiat, invoiceSettlementUnknown }: { intent: BoundIntent; fiat: boolean; invoiceSettlementUnknown: boolean }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<VerifiedReceipt[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setFailed(false);
    void api(`payment-intents/${intent.intentId}/receipts`, (value) => {
      const response = readResponseObject(value, "receipts");
      if (response.intentId !== intent.intentId) throw new Error("Receipt history identity mismatch.");
      const history = readResponseArray(response.items, "items", 100, parseVerifiedReceipt);
      if (history.some((item) => item.intentId !== intent.intentId || item.cluster !== intent.cluster)) {
        throw new Error("Receipt network or payment mismatch.");
      }
      return history;
    }, { signal: controller.signal }).then((history) => {
      if (!controller.signal.aborted) setItems(history);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, intent.intentId, intent.cluster, intent.version, reload]);

  const historical = items?.filter((item) => item.status !== "ACTIVE");
  return <>
    <button type="button" className="glass-action glass-secondary" aria-expanded={open}
      onClick={() => setOpen((current) => !current)}>{open ? "Hide earlier receipts" : "Show earlier receipts"}</button>
    {open && <div className="glass-stack" aria-label="Earlier receipts">
      {failed ? <button type="button" className="glass-action glass-secondary"
        onClick={() => setReload((count) => count + 1)}>Receipt history unavailable. Try again</button>
        : !historical ? <p role="status">Reading earlier receipts…</p>
        : historical.length === 0 ? <p>No earlier receipts on this payment.</p>
        : historical.map((item) => <ReceiptPanel key={item.receiptId} receipt={item} fiat={fiat}
          invoiceSettlementUnknown={invoiceSettlementUnknown} walletTransfer={!intent.paymentRequest} />)}
    </div>}
  </>;
}

/** Inputs: intentId - Owner-scoped payment. version - Latest verified intent version. Returns: Core's status timeline. Errors: Status remains available without the timeline. */
function IntentTimeline({ intentId, version }: { intentId: string; version: number }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<ReturnType<typeof readIntentEvents> | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api(`payment-intents/${intentId}/events`, readIntentEvents, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.intentId !== intentId) throw new Error("Status timeline identity mismatch.");
      setError(false);
      setHistory(result);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [open, version, intentId]);

  return <details className="glass-panel glass-payment-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Status timeline</summary>
    {error ? <p>Status timeline unavailable.</p> : history ? <ul>
      {history.events.map((event) => <li key={event.version}>
        <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time> · {STATES[event.state]}
        {event.review && <p>{event.review}</p>}
      </li>)}
    </ul> : <p role="status">Reading status timeline…</p>}
  </details>;
}
