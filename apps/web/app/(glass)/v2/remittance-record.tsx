"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { WalletPanel } from "./account.tsx";
import { BankProgress } from "./bank-progress.tsx";
import { PAYOUT_HELD_TEXT, readCheckoutStatus } from "./bank-service.ts";
import { StatePanel } from "./controls.tsx";
import { held, requestInterval, requestVersion, useVersionedPoll } from "./poll.ts";
import { displayUsd } from "./presentation.tsx";
import { atomicToDecimal } from "@payblo/shared/v2";

/** Inputs: paise - Exact INR minor units. Returns: "₹1,234.50". Errors: None. */
export function displayInr(paise: string) {
  // Parsed amounts are branded AtomicAmount strings; the value is a non-negative integer string.
  const atomic = paise as Parameters<typeof atomicToDecimal>[0];
  const [whole, fraction] = atomicToDecimal(atomic, 2).split(".");
  return `₹${Number(whole).toLocaleString("en-IN")}.${(fraction ?? "").padEnd(2, "0")}`;
}
import { readRemittance, readRemittances, type Remittance } from "./remittance-service.ts";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

const RemittanceCheckout = dynamic(() => import("./checkout.tsx").then((module) => module.RemittanceCheckout));
const STATE: Record<Remittance["state"], string> = {
  QUOTE_AVAILABLE: "Awaiting sandbox funding", AWAITING_AUTHORIZATION: "Awaiting wallet authorization",
  CRYPTO_SUBMITTED: "Crypto submitted", CRYPTO_VERIFIED: "Crypto verified", FIAT_DISPATCH_ELIGIBLE: "Sandbox payout held",
  FIAT_PAYOUT_SUBMITTED: "Sandbox payout submitted", FIAT_PAYOUT_PENDING: "Sandbox payout pending",
  PROVIDER_REPORTED_COMPLETION_SANDBOX: "Sandbox provider reported completion",
  FAILED: "Failed", REQUIRES_REVIEW: "Requires review", CLOSED: "Closed",
};

/** Inputs: item - Core remittance. Returns: Progress based on the recorded payout state. Errors: None. */
function historyStatus(item: Remittance) {
  if (item.settlement.payout === "PAYOUT_PENDING") {
    return item.settlement.statusText === PAYOUT_HELD_TEXT ? "Sandbox payout held" : "Sandbox payout awaiting dispatch";
  }
  return STATE[item.state];
}

/** Inputs: None. Returns: Authenticated remittance history, expanded on demand. Errors: Displayed inline. */
export function RemittanceHistory() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Remittance[] | null>(null);
  const [error, setError] = useState(false);
  const { invalidateSession } = useWallet();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError(false);
    void api("remittances", readRemittances, { signal: controller.signal }).then((page) => {
      if (!controller.signal.aborted) setItems(page.items);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setError(true);
    });
    return () => controller.abort();
  }, [open, invalidateSession]);

  return <details className="glass-panel glass-payment-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Bank remittance history</summary>
    {error ? <p>Bank remittance history is unavailable on this service.</p> : !items ? <p role="status">Reading bank remittances…</p>
      : !items.length ? <p>No bank remittances.</p> : <ul className="glass-transfer-list">
        {items.map((item) => <li key={item.remittanceId}>
          <Link className="glass-funding-option" href={`/v2/remittance/${item.remittanceId}`}>
            <span>{item.recipient.displayName}<small>{historyStatus(item)} · Sandbox</small></span>
            <span>{item.recipientAmount.currency === "INR" ? displayInr(item.recipientAmount.minor) : displayUsd(item.amount.minor)}</span>
          </Link>
        </li>)}
      </ul>}
  </details>;
}

/** Inputs: id - An owner-scoped remittance identifier. Returns: Signed-in bank settlement and entry to funding. Errors: Shown without implying failure. */
export function RemittanceRecord({ id }: { id: string }) {
  const { session, loading } = useWallet();
  if (loading) return <p role="status">Checking your session…</p>;
  if (!session) return <WalletPanel />;
  return <BoundRemittance key={session.walletAddress + ":" + session.cluster + ":" + id} id={id} devnet={session.cluster === "solana-devnet"} />;
}

/** Inputs: id - Core record ID. devnet - Wallet's verified cluster. Returns: Remittance with versioned status or inline recovery. Errors: An outage keeps the last verified result. */
function BoundRemittance({ id, devnet }: { id: string; devnet: boolean }) {
  const { invalidateSession } = useWallet();
  const [value, setValue] = useState<Remittance | null>(null);
  const [error, setError] = useState("");
  const [funding, setFunding] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const reference = value?.reference;
  const remote = useCallback(async (signal: AbortSignal, afterVersion?: number) => {
    void refresh;
    const status = await api(`payment-requests/by-reference/${reference}/status${held(afterVersion)}`, readCheckoutStatus, { signal });
    if (status.reference !== reference || status.cluster !== "solana-devnet" || status.purpose !== "REMITTANCE" || !status.settlement ||
        status.amountAtomic !== value?.amount.collectionUsdcAtomic) throw new Error("Remittance status mismatch.");
    return status;
  }, [reference, refresh, value?.amount.collectionUsdcAtomic]);
  const { value: status, error: statusError } = useVersionedPoll(funding ? null : reference ?? null, remote, requestVersion, requestInterval, remote);

  useEffect(() => {
    if (!devnet || funding) return;
    const controller = new AbortController();
    setError("");
    void api(`remittances/${id}`, readRemittance, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.remittanceId !== id) throw new Error("Remittance identity mismatch.");
      setValue(result);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setError(cause instanceof ServiceError && cause.code === "NOT_FOUND"
        ? "This bank remittance could not be opened for this wallet." : "Could not check this bank remittance.");
    });
    return () => controller.abort();
  }, [id, devnet, funding, refresh, status?.statusVersion, invalidateSession]);

  if (!devnet) return <StatePanel title="Sandbox remittance">Open this record with its Solana Devnet wallet.</StatePanel>;
  if (!value && !error) return <p role="status">Reading bank remittance…</p>;
  return <div className="glass-stack">
    {value && <>
      <p className="glass-caption">Solana Devnet · Rapyd Sandbox · No actual bank credit</p>
      <dl className="glass-details">
        <div><dt>Saved recipient</dt><dd>{value.recipient.displayName} · •••• {value.recipient.accountLast4}</dd></div>
        {value.recipientAmount.currency === "INR" ? <>
          <div><dt>Delivery method</dt><dd>India · INR bank account</dd></div>
          <div><dt>Recipient gets</dt><dd>{displayInr(value.recipientAmount.minor)} exactly</dd></div>
          <div><dt>Estimated cost</dt><dd>{value.costs?.estimatedConversionMinor ? displayUsd(value.costs.estimatedConversionMinor) : "—"}</dd></div>
          <div><dt>Maximum collected</dt><dd>{displayUsd(value.amount.minor)} in test USDC</dd></div>
          <div><dt>Actual provider cost</dt><dd>{value.costs?.reconciledProviderDebitMinor != null ? displayUsd(value.costs.reconciledProviderDebitMinor) : "Not settled yet"}</dd></div>
          <div><dt>Your final cost</dt><dd>{value.costs?.finalCustomerCostMinor != null ? displayUsd(value.costs.finalCustomerCostMinor) : "Not settled yet"}</dd></div>
          <div><dt>Refund to your wallet</dt><dd>{refundText(value)}</dd></div>
        </> : <>
          <div><dt>Delivery method</dt><dd>US · USD Standard ACH</dd></div>
          <div><dt>Sandbox amount</dt><dd>{displayUsd(value.amount.minor)}</dd></div>
        </>}
      </dl>
      {funding ? <RemittanceCheckout remittance={value} /> : <>
        <BankProgress settlement={status?.settlement ?? value.settlement} remittance />
        {(!["FAILED", "CLOSED"].includes(value.state) ||
          value.settlement.collection === "FAILED") && <button type="button" className="glass-action glass-secondary"
          onClick={() => setFunding(true)}>{value.state === "QUOTE_AVAILABLE" ? "Review sandbox funding" : "Open payment and receipt"}</button>}
      </>}
    </>}
    {Boolean(error || statusError) && <p role="status">{error || "Live status interrupted. Showing the last verified update."}</p>}
    {!funding && <button type="button" className="glass-underlined" onClick={() => setRefresh((count) => count + 1)}>Check remittance status</button>}
  </div>;
}

/** Inputs: value - Remittance. Returns: The refund line: amount and state, never a refund that has not been recorded. Errors: None. */
function refundText(value: Remittance) {
  const r = value.refund;
  if (r === null) return value.costs?.refundOwedMinor == null ? "Determined after the provider settles" : value.costs.refundOwedMinor === "0" ? "None owed" : "Being recorded";
  const amount = `${atomicToDecimal(r.amountAtomic as Parameters<typeof atomicToDecimal>[0], 6)} test USDC`;
  if (r.state === "FINALIZED") return `${amount} refunded${r.signature ? ` · ${r.signature.slice(0, 8)}…` : ""}`;
  if (r.state === "SUBMITTED") return `${amount} · refund sent, awaiting finality`;
  return `${amount} owed to you · refund pending authorization`;
}
