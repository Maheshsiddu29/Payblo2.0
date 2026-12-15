"use client";

import { sandboxPayoutProgressText } from "../../settlement-text.ts";
import { useEffect, useRef, useState } from "react";
import { atomicToDecimal, buildCheckoutUrl, parseMerchantReconciliation, parseIsoTimestamp, readResponseObject } from "@payblo/shared/v2";
import { readBankInvoice, readBankReceipt, type BankInvoice } from "../../bank-service.ts";
import { CheckoutQr } from "../../checkout-qr.tsx";
import { customerPaymentLabel, RELEASED_ATTEMPT_TEXT, releasedAttemptOutcome, usdSettlementLabel } from "../../merchant-invoices.ts";
import { displayUsd, explorer } from "../../presentation.tsx";
import { api, errorMessage } from "../../service.ts";

const INVOICES = "merchant/invoices";

/**
 * Renders the authoritative QR, independently verified settlement stages and combined receipt.
 * Inputs:
 *   invoice - Selected verified merchant invoice.
 *   onChange - Refreshes status after a verified merchant action.
 *   statusUnavailable - Whether the latest owner read failed.
 *
 * Returns:
 *   Checkout link and recovery guidance for that invoice.
 *
 * Errors:
 *   Receipt mismatches do not render as completed evidence.
 */
export function BankInvoiceStatus({ invoice, onChange, statusUnavailable }: { invoice: BankInvoice; onChange: () => void; statusUnavailable: boolean }) {
  const { request, settlement } = invoice;
  const completed = settlement.payout === "SANDBOX_COMPLETED";
  const [receipt, setReceipt] = useState<ReturnType<typeof readBankReceipt> | null>(null);
  const [receiptError, setReceiptError] = useState(false);
  const [retryReceipt, setRetryReceipt] = useState(0);
  const [mutation, setMutation] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [review, setReview] = useState<ReturnType<typeof parseMerchantReconciliation> | null>(null);
  const [released, setReleased] = useState<ReturnType<typeof releasedAttemptOutcome>>(null);
  const actionKeys = useRef(new Map<string, string>());
  const actionLock = useRef(false);
  const requestPath = `${INVOICES}/${request.requestId}`;

  useEffect(() => {
    if (!settlement.actions.resolveObservedTransfers) return;
    const controller = new AbortController();
    void api(`${requestPath}/reconciliation`, parseMerchantReconciliation, { signal: controller.signal }).then((value) => {
      if (value.status.reference !== request.reference || value.status.cluster !== request.cluster) throw new Error("Reconciliation binding mismatch.");
      setReview(value);
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setActionError(errorMessage(cause)); });
    return () => controller.abort();
  }, [requestPath, request.reference, request.cluster, request.statusVersion, settlement.actions.resolveObservedTransfers]);

  // M6.7-B: an open invoice with no payment may be open again after a declined or failed attempt; say which, once per
  // status version (one owner read; nothing else depends on it).
  const reopenedCandidate = request.state === "OPEN" && request.payment === "NONE" && !settlement.actions.resolveObservedTransfers;
  useEffect(() => {
    setReleased(null);
    if (!reopenedCandidate) return;
    const controller = new AbortController();
    void api(`${requestPath}/reconciliation`, parseMerchantReconciliation, { signal: controller.signal }).then((value) => {
      if (value.status.reference !== request.reference || value.status.cluster !== request.cluster) throw new Error("Reconciliation binding mismatch.");
      if (!controller.signal.aborted) setReleased(releasedAttemptOutcome(value.attempts));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [requestPath, request.reference, request.cluster, request.statusVersion, reopenedCandidate]);

  /** Inputs: signature - Selected external transfer, or null to cancel. Returns: Nothing. Errors: Shown inline. */
  async function applyAction(signature: string | null) {
    if (statusUnavailable || actionLock.current || (signature === null
      ? !settlement.actions.cancelInvoice || settlement.actions.resolveObservedTransfers
      : !settlement.actions.resolveObservedTransfers)) return;
    const message = signature === null
      ? "Cancel this invoice? Customers will no longer be able to pay it."
      : "Mark this transfer handled after checking it outside Payblo? This does not mark the invoice paid.";
    if (!window.confirm(message)) return;
    const action = signature ?? "cancel";
    const key = actionKeys.current.get(action) ?? crypto.randomUUID();
    actionKeys.current.set(action, key);
    actionLock.current = true;
    setMutation(action);
    setActionError("");
    try {
      if (signature === null) {
        const result = await api(`${requestPath}/cancel`, readBankInvoice, { method: "POST", key });
        if (result.request.requestId !== request.requestId || result.request.state !== "CANCELLED") throw new Error("Cancellation binding mismatch.");
      } else {
        await api(`${requestPath}/observed-transfers/${signature}/resolve`, (value) =>
          parseIsoTimestamp(readResponseObject(value, "").resolvedAt, "resolvedAt"), { method: "POST", key });
      }
      onChange();
    } catch (cause) {
      setActionError(errorMessage(cause));
      onChange();
    } finally {
      actionLock.current = false;
      setMutation(null);
    }
  }
  useEffect(() => {
    if (!completed) return;
    const controller = new AbortController();
    void api(`${INVOICES}/${request.requestId}/settlement-receipt`, readBankReceipt, { signal: controller.signal })
      .then((value) => {
        if (value.obligationId !== settlement.obligationId || value.collection.collectionWallet !== settlement.collectionWallet ||
            value.collection.signature !== settlement.collectionEvidence?.signature ||
            value.collection.amountReceivedAtomic !== settlement.settlementAtomic || value.payout.amountCents !== settlement.usdAmountCents) {
          throw new Error("Receipt binding mismatch.");
        }
        setReceipt(value);
      }).catch(() => { if (!controller.signal.aborted) setReceiptError(true); });
    return () => controller.abort();
  }, [completed, request.requestId, settlement.obligationId, settlement.collectionWallet, settlement.collectionEvidence?.signature,
    settlement.settlementAtomic, settlement.usdAmountCents, retryReceipt]);
  const canShare = !statusUnavailable && request.state === "OPEN" && settlement.actions.customerMayPayAgain && request.safeToCollectAnother &&
    (!request.expiresAt || Date.parse(request.expiresAt) > Date.now()) &&
    request.checkoutUrl === buildCheckoutUrl(location.origin, request.reference);
  const payoutLabel = usdSettlementLabel(request, settlement);
  // Ambiguous or failed payouts keep the explicit instruction not to collect again, as before.
  const reviewRequired = settlement.collection === "REQUIRES_REVIEW" || settlement.actions.payoutRecovery === "OPERATOR_REVIEW" ||
    settlement.payout === "RECONCILIATION_REQUIRED" || settlement.payout === "PAYOUT_FAILED" || settlement.status === "RECONCILIATION_REQUIRED";
  // M6.7 §C: the same invoice structure as a crypto invoice (summary, then code and QR, then status and actions).
  return <div className="glass-merchant-columns glass-invoice" aria-label="Payment status">
    <section className="glass-merchant-summary">
      <h2>{request.label}</h2>
      <p className="glass-value">{displayUsd(String(settlement.usdAmountCents))}</p>
      {request.state === "OPEN" && request.expiresAt && <p className="glass-caption">Expires {new Date(request.expiresAt).toLocaleString()}</p>}
    </section>
    <section className="glass-merchant-controls">
    {canShare && <CheckoutQr url={request.checkoutUrl} paymentCode={request.paymentCode} />}
    <div className="glass-panel glass-stack glass-direct-status" role="status" aria-label="Payment and settlement progress">
      <h2>{customerPaymentLabel(request)}</h2>
      {released && reopenedCandidate && canShare && <p data-testid="released-attempt">{RELEASED_ATTEMPT_TEXT[released]}</p>}
      <dl className="glass-details">
        <div><dt>USD settlement</dt><dd>{payoutLabel}</dd></div>
      </dl>
      {sandboxPayoutProgressText(settlement) !== payoutLabel &&
        <p className="glass-caption">{sandboxPayoutProgressText(settlement)}</p>}
    </div>
    {!statusUnavailable && settlement.actions.cancelInvoice && !settlement.actions.resolveObservedTransfers &&
      <button type="button" className="glass-action glass-secondary" disabled={mutation !== null}
        onClick={() => void applyAction(null)}>Cancel invoice</button>}
    {settlement.actions.resolveObservedTransfers && <section className="glass-panel glass-stack">
      <h2>External transfers</h2>
      {review?.observedTransfers.filter((transfer) => transfer.resolvedAt === null).map((transfer) =>
        <div key={transfer.signature} className="glass-stack">
          <p>{transfer.classification === "NEEDS_REVIEW" ? "External transfer needs review" : "External transfer observed"}</p>
          <a className="glass-underlined" href={explorer(transfer.signature, request.cluster)} target="_blank" rel="noreferrer">View transfer</a>
          <button type="button" disabled={statusUnavailable || mutation !== null || transfer.commitment !== "finalized"}
            className="glass-action glass-secondary" onClick={() => void applyAction(transfer.signature)}>Mark handled</button>
        </div>)}
    </section>}
    {actionError && <p role="alert" className="glass-panel">{actionError}</p>}
    {reviewRequired && <p className="glass-panel">Keep this invoice for Payblo review. Do not ask the customer to pay this invoice again.</p>}
    {completed && receipt && <details className="glass-panel glass-payment-details">
      <summary>View receipt</summary>
      <dl className="glass-details">
        <div><dt>Verified USDC</dt><dd>{atomicToDecimal(receipt.collection.amountReceivedAtomic, 6)} USDC</dd></div>
        <div><dt>Simulated USD payout</dt><dd>{displayUsd(String(receipt.payout.amountCents))}</dd></div>
        <div><dt>Finalized at</dt><dd><time dateTime={receipt.collection.finalizedAt}>{new Date(receipt.collection.finalizedAt).toLocaleString()}</time></dd></div>
      </dl>
      <a className="glass-underlined" href={explorer(receipt.collection.signature, receipt.collection.cluster)} target="_blank" rel="noreferrer">
        View collection transaction
      </a>
    </details>}
    {completed && receiptError && !receipt && <button type="button" className="glass-action glass-secondary"
      onClick={() => { setReceiptError(false); setRetryReceipt((number) => number + 1); }}>Check combined receipt</button>}
    </section>
  </div>;
}
