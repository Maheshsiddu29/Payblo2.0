"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { atomicToDecimal, parseMerchantReconciliation, parseVerifiedReceipt, type VerifiedReceipt } from "@payblo/shared/v2";
import { CheckoutQr } from "../checkout-qr.tsx";
import { measuredMs, reportTimings } from "../checkout-timings.ts";
import { StatePanel } from "../controls.tsx";
import { isActiveMerchantInvoice, RELEASED_ATTEMPT_TEXT, releasedAttemptOutcome, type OwnerInvoice } from "../merchant-invoices.ts";
import { readCheckoutStatus } from "../bank-service.ts";
import { HOLD_MS, useVersionedPoll } from "../poll.ts";
import { displayUsd, explorer, ReceiptPanel } from "../presentation.tsx";
import { api, errorMessage, ServiceError } from "../service.ts";
import { useWallet } from "../wallet.tsx";

type Reconciliation = ReturnType<typeof parseMerchantReconciliation>;

/** Inputs: value - Owner reconciliation. Returns: Server status version. Errors: None. */
const merchantVersion = (value: Reconciliation) => value.status.statusVersion;
/** Inputs: value - Reconciliation invoice. Returns: Delay in milliseconds. Errors: None. */
const merchantInterval = ({ status }: Reconciliation) => isActiveMerchantInvoice(status) ? 2000 : Infinity;

const MERCHANT_STATUS = {
  NONE: "Awaiting payment", RESERVED: "Customer approving", PROCESSING: "Checking payment",
  VERIFICATION_PENDING: "Checking payment", CONFIRMED: "Payment confirmed", FINALIZED: "Paid",
  FAILED: "Payment failed", AMOUNT_MISMATCH: "Amount mismatch",
} as const;

/** Inputs: invoice - Owner invoice. statusUnavailable - Latest owner read failure. onChange - Refreshes the owner invoice. Returns: Direct USDC payment and receipt. Errors: Shown inline. */
export function DirectInvoiceStatus({ invoice, statusUnavailable, onChange }: { invoice: OwnerInvoice; statusUnavailable: boolean; onChange: () => void }) {
  const { requestId } = invoice;
  const { invalidateSession } = useWallet();
  const started = useRef<number | undefined>(undefined);
  const observed = useRef<{ intentId: string; duration: number } | null>(null);
  const reported = useRef<string | null>(null);
  const [statusCheck, setStatusCheck] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<VerifiedReceipt | null>(null);
  const lock = useRef(false);
  const latest = useRef<Reconciliation | null>(null);
  const mutationKeys = useRef(new Map<string, string>());
  const read = useCallback(async (signal: AbortSignal) => {
    const result = await api(`payment-requests/${requestId}/reconciliation`, parseMerchantReconciliation, { signal });
    if (result.status.reference !== invoice.reference || result.status.cluster !== invoice.cluster) throw new Error("Invoice status binding mismatch.");
    if (!signal.aborted && (!latest.current || result.status.statusVersion >= latest.current.status.statusVersion)) latest.current = result;
    const attempt = result.authoritativeAttempt;
    const duration = measuredMs(started.current);
    if (!signal.aborted && !observed.current && attempt && duration !== undefined &&
        ["CONFIRMED", "FINALIZED"].includes(result.status.payment)) {
      observed.current = { intentId: attempt.intentId, duration };
    }
    return result;
  }, [invoice.reference, requestId, invoice.cluster, statusCheck]);
  /** Inputs: signal - Read lifetime. afterVersion - Last merchant version. Returns: Reconciliation after a public status update. Errors: Invalid invoice binding or failed read. */
  const hold = useCallback(async (signal: AbortSignal, afterVersion: number) => {
    const status = await api(`payment-requests/by-reference/${invoice.reference}/status?afterVersion=${afterVersion}&waitMs=${HOLD_MS}`,
      readCheckoutStatus, { signal });
    if (status.reference !== invoice.reference || status.cluster !== invoice.cluster) throw new Error("Invoice status binding mismatch.");
    const last = latest.current;
    if (!last || status.statusVersion > last.status.statusVersion) return read(signal);
    return last;
  }, [invoice.reference, invoice.cluster, read]);
  const { value, error } = useVersionedPoll(requestId, read, merchantVersion, merchantInterval, hold);

  useEffect(() => {
    if (error instanceof ServiceError && ["SESSION_EXPIRED", "UNAUTHENTICATED"].includes(error.code)) invalidateSession();
  }, [error, invalidateSession]);

  useEffect(() => {
    if (!value) return;
    if (started.current === undefined && value.status.state === "OPEN" && !["CONFIRMED", "FINALIZED"].includes(value.status.payment)) {
      started.current = performance.now();
    }
    const timing = observed.current;
    if (timing && reported.current !== timing.intentId && value.authoritativeAttempt?.intentId === timing.intentId &&
        ["CONFIRMED", "FINALIZED"].includes(value.status.payment)) {
      reported.current = timing.intentId;
      reportTimings(timing.intentId, { MERCHANT_STATUS_RECEIVED_MS: timing.duration });
    }
  }, [value]);

  const attempt = value?.authoritativeAttempt;
  useEffect(() => {
    if (!attempt?.receiptId || !["CONFIRMED", "FINALIZED"].includes(value?.status.payment ?? "")) return;
    const controller = new AbortController();
    void api(`payment-intents/${attempt.intentId}/receipt`, parseVerifiedReceipt, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      if (data.receiptId !== attempt.receiptId || data.intentId !== attempt.intentId || data.attemptId !== attempt.attemptId ||
          data.signature !== attempt.signature || data.cluster !== invoice.cluster || data.recipientWallet !== invoice.recipientWallet ||
          !data.references.includes(invoice.reference) || data.settlement.mint !== invoice.asset.mint ||
          data.settlement.decimals !== invoice.asset.decimals || data.settlement.amountAtomic !== invoice.amountAtomic ||
          data.status !== "ACTIVE") throw new Error("Receipt does not match this invoice.");
      setReceipt(data);
    }).catch(() => { if (!controller.signal.aborted) setNotice("Receipt unavailable. Refresh to read it again."); });
    return () => controller.abort();
  }, [attempt?.receiptId, attempt?.intentId, attempt?.attemptId, attempt?.signature, value?.status.payment,
    invoice.cluster, invoice.recipientWallet, invoice.reference, invoice.asset.mint, invoice.asset.decimals, invoice.amountAtomic]);

  /** Inputs: suffix - Authorized cancellation or observed-transfer resolution. Returns: Nothing. Errors: Shown inline. */
  async function update(suffix: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    const key = mutationKeys.current.get(suffix) ?? crypto.randomUUID();
    mutationKeys.current.set(suffix, key);
    try {
      await api(`payment-requests/${requestId}/${suffix}`, () => null, { method: "POST", key });
      mutationKeys.current.delete(suffix);
      setStatusCheck((count) => count + 1);
      onChange();
    } catch (cause) { setNotice(errorMessage(cause)); }
    finally { lock.current = false; setBusy(false); }
  }

  if (!value) return error
    ? <StatePanel title="Invoice unavailable">{errorMessage(error)}</StatePanel>
    : <StatePanel kind="loading" title="Reading invoice">Checking merchant payment status.</StatePanel>;
  const status = value.status;
  const expired = status.expiresAt !== null && Date.parse(status.expiresAt) <= Date.now();
  const showQr = status.state === "OPEN" && invoice.state === "OPEN" && status.safeToCollectAnother &&
    invoice.safeToCollectAnother && !error && !statusUnavailable &&
    !expired;
  // M6.7-B: why an invoice is open again after an attempt (declined in the wallet, or otherwise proven unable to land).
  const released = releasedAttemptOutcome(value.attempts);
  const activeReceipt = receipt && receipt.receiptId === attempt?.receiptId &&
    receipt.complete === (status.payment === "FINALIZED") && ["CONFIRMED", "FINALIZED"].includes(status.payment);

  return <div className="glass-merchant-columns glass-invoice">
    <section className="glass-merchant-summary">
      <h2>{status.label}</h2>
      <p className="glass-value">{status.pricing ? displayUsd(status.pricing.amountMinor) :
        status.amountAtomic && `${atomicToDecimal(status.amountAtomic, status.asset.decimals)} ${status.asset.symbol}`}</p>
      {status.cluster === "solana-mainnet" && <dl className="glass-details"><div><dt>Receiving wallet</dt>
        <dd className="glass-address">{invoice.recipientWallet}</dd></div></dl>}
      {status.expiresAt && <p className="glass-caption">Expires {new Date(status.expiresAt).toLocaleString()}</p>}
    </section>
    <section className="glass-merchant-controls">
      {showQr && <CheckoutQr url={invoice.checkoutUrl} paymentCode={invoice.paymentCode} />}
      <div className="glass-panel glass-stack glass-direct-status" role="status">
        <h2>{status.state === "CANCELLED" ? "Invoice cancelled" : (status.state === "EXPIRED" || expired && status.state === "OPEN" && status.safeToCollectAnother) ? "Invoice expired" : MERCHANT_STATUS[status.payment]}</h2>
        {status.payment === "RESERVED" && <p>The customer is approving this payment in their wallet. If they decline, the invoice
          reopens as soon as Payblo confirms nothing can be sent; if they leave, within about two minutes. Nothing is collected until it is paid.</p>}
        {status.payment === "PROCESSING" && <p>The customer approved. Payblo is confirming the payment on Solana. Do not ask for another payment for this sale.</p>}
        {released && status.state === "OPEN" && status.payment === "NONE" && !expired && <p data-testid="released-attempt">{RELEASED_ATTEMPT_TEXT[released]}</p>}
        {status.payment === "CONFIRMED" && <p>Finality is pending.</p>}
        {value.collection.reason === "EXTERNAL_TRANSFER_UNRESOLVED" && <p>Review the transfer below before collecting again.</p>}
        {(status.payment === "VERIFICATION_PENDING" || status.payment === "AMOUNT_MISMATCH") && <p>Keep this invoice open while you check the payment.</p>}
      </div>
      {Boolean(error || statusUnavailable) && <p role="status">Status check interrupted. Showing the last verified update.</p>}
      {notice && <p role="alert">{notice}</p>}
      {activeReceipt && <details className="glass-panel glass-payment-details">
        <summary>View receipt</summary>
        <ReceiptPanel receipt={receipt} />
      </details>}
      {value.observedTransfers.map((transfer) => <section key={transfer.signature} className="glass-panel glass-stack">
        <h2>{transfer.classification === "NEEDS_REVIEW" ? "External transfer needs review" : transfer.classification.replaceAll("_", " ")}</h2>
        <p>{transfer.classification === "NEEDS_REVIEW" ? "No credit to this invoice" : `${atomicToDecimal(transfer.amountAtomic, status.asset.decimals)} ${status.asset.symbol}`} · {transfer.commitment}</p>
        <a className="glass-underlined" href={explorer(transfer.signature, status.cluster)} target="_blank" rel="noreferrer">Inspect transfer</a>
        {!transfer.resolvedAt && !statusUnavailable && !error && <button type="button" className="glass-action glass-secondary"
          disabled={busy || transfer.commitment !== "finalized"} onClick={() => {
            if (window.confirm("Mark this external transfer handled? This records your decision and does not refund or mark the invoice paid.")) {
              void update(`observed-transfers/${transfer.signature}/resolve`);
            }
          }}>Mark handled</button>}
      </section>)}
      {showQr && <button className="glass-action glass-secondary glass-material" type="button" disabled={busy}
        onClick={() => {
          if (window.confirm("Cancel this invoice? Customers will no longer be able to pay it.")) void update("cancel");
        }}>Cancel invoice</button>}
    </section>
  </div>;
}
