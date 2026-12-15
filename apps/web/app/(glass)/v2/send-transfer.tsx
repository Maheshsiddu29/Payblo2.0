"use client";

import { useEffect, useRef, useState } from "react";
import { atomicToDecimal, decimalToAtomic, parseAtomicAmount, parseSolanaAddress, parseUuid,
  readResponseObject, type AtomicAmount, type SolanaAddress } from "@payblo/shared/v2";
import { WalletPanel } from "./account.tsx";
import { CheckoutSkeleton } from "./checkout-skeleton.tsx";
import { ActionLink, Field } from "./controls.tsx";
import { AmountEditor } from "./interaction.tsx";
import { WalletTransferCheckout } from "./checkout.tsx";
import { useWallet } from "./wallet.tsx";

type Transfer = { id: string; recipient: SolanaAddress; amountAtomic: AtomicAmount };
type TransferHistory = { active: string | null; items: Transfer[] };
const EMPTY_HISTORY: TransferHistory = { active: null, items: [] };

/**
 * Restores the transfer IDs and display terms used to recover a payment from Core.
 * Inputs: key - Cluster- and wallet-scoped storage key.
 * Returns: Local references for reopening pending transfers and requesting verified receipts.
 * Errors: Invalid or unavailable storage stops new transfers.
 */
function readHistory(key: string): TransferHistory {
  const raw = localStorage.getItem(key);
  if (!raw) return EMPTY_HISTORY;
  const data = readResponseObject(JSON.parse(raw), "");
  if (!Array.isArray(data.items)) throw new Error("Invalid transfer history.");
  const items = data.items.map((entry: unknown) => {
    const item = readResponseObject(entry, "transfer");
    return { id: parseUuid(item.id, "id"), recipient: parseSolanaAddress(item.recipient, "recipient"),
      amountAtomic: parseAtomicAmount(item.amountAtomic, "amount") };
  });
  const active = data.active === null ? null : parseUuid(data.active, "active");
  if (active && !items.some((item) => item.id === active)) throw new Error("Missing active transfer.");
  return { active, items };
}

/**
 * Collects an exact USDC transfer amount and opens the same authorization flow used for checkout.
 * Inputs: prefill - A recipient and exact amount already chosen in the Send flow: the review opens directly.
 *   onBack - Returns to the Send flow from a prefilled review.
 * Returns: Wallet form, bound checkout, or transfer history.
 * Errors: Input, storage and API errors stay visible in the current step.
 */
export function SendTransfer({ prefill, onBack }: { prefill?: { recipient: SolanaAddress; amountAtomic: AtomicAmount }; onBack?: () => void } = {}) {
  const { session, loading } = useWallet();
  const key = session && `payblo-v2:send:${session.cluster}:${session.walletAddress}`;
  const [recipient, setRecipient] = useState("");
  const [record, setRecord] = useState<{ key: string; history: TransferHistory } | null>(null);
  const [notice, setNotice] = useState("");
  const [visibleHistory, setVisibleHistory] = useState(10);
  const history = record?.key === key ? record?.history : null;
  const active = history?.items.find((item) => item.id === history.active);
  const prefilled = useRef(false);

  useEffect(() => {
    if (!key) return;
    try { setRecord({ key, history: readHistory(key) }); setNotice(""); }
    catch { setNotice("Transfer history is unavailable on this device. Check an earlier transfer before sending again."); }
  }, [key]);

  /** Inputs: id - Transfer to reopen, or null to return to the form. Returns: Persisted selection. Errors: Storage failures stay inline. */
  function select(id: string | null) {
    if (!key) return;
    try {
      const next = { ...readHistory(key), active: id };
      if (id && !next.items.some((item) => item.id === id)) throw new Error("Transfer missing.");
      localStorage.setItem(key, JSON.stringify(next));
      setRecord({ key, history: next });
    } catch { setNotice("Could not open this transfer. Check storage access and try again."); }
  }

  /** Inputs: address - Solana recipient. amountAtomic - USDC atomic amount. repeatFrom - Finalized transfer the sender explicitly chose to repeat. Returns: A persisted review. Errors: Shown inline. */
  async function saveTransfer(address: SolanaAddress, amountAtomic: AtomicAmount, repeatFrom?: string) {
    if (!key) return;
    if (!navigator.locks) { setNotice("This browser cannot coordinate transfer recovery across tabs."); return; }
    try {
      await navigator.locks.request(key, async () => {
        const current = readHistory(key);
        if (repeatFrom && current.active !== repeatFrom) return;
        const existing = !repeatFrom && current.items.find((item) => item.recipient === address && item.amountAtomic === amountAtomic);
        if (existing) { select(existing.id); return; }
        const transfer = { id: crypto.randomUUID(), recipient: address, amountAtomic };
        const next = { active: transfer.id, items: [transfer, ...current.items] };
        localStorage.setItem(key, JSON.stringify(next));
        setRecord({ key, history: next });
        setNotice("");
      });
    } catch { setNotice("Could not save this transfer for recovery. Check storage access and try again."); }
  }

  /** Inputs: amount - USDC decimal text. Returns: Nothing. Errors: Invalid recipient or amount is shown inline. */
  function review(amount: string) {
    if (!session || !key || !history) return;
    try {
      const address = parseSolanaAddress(recipient.trim(), "Recipient wallet");
      if (address === session.walletAddress) { setNotice("Enter a recipient wallet other than your own."); return; }
      void saveTransfer(address, decimalToAtomic(amount, 6, "Amount"));
    } catch { setNotice("Enter a valid Solana wallet address and an amount greater than zero."); }
  }

  useEffect(() => {
    // The Send flow already chose the recipient and amount: open (or reopen) that exact transfer's review once.
    if (!prefill || prefilled.current || !history || !session) return;
    prefilled.current = true;
    if (prefill.recipient === session.walletAddress) { setNotice("Enter a recipient wallet other than your own."); return; }
    void saveTransfer(prefill.recipient, prefill.amountAtomic);
  }, [prefill, history, session]);

  if (loading || key && !history && !notice || prefill && !active && !notice) return <CheckoutSkeleton label="Restoring transfers" />;
  if (prefill && active) return <>
    {notice && <p role="alert" className="glass-caption">{notice}</p>}
    <WalletTransferCheckout key={`${key}:${active.id}`} transfer={active}
      onRepeat={() => void saveTransfer(active.recipient, active.amountAtomic, active.id)} />
    <button type="button" className="glass-action glass-secondary" onClick={() => { select(null); onBack?.(); }}>Change recipient or amount</button>
  </>;
  return <>
    {notice && <p role="alert" className="glass-caption">{notice}</p>}
    {active ? <>
      <WalletTransferCheckout key={`${key}:${active.id}`} transfer={active}
        onRepeat={() => void saveTransfer(active.recipient, active.amountAtomic, active.id)} />
      <button type="button" className="glass-action glass-secondary" onClick={() => select(null)}>Back to transfers</button>
    </> : <>
      <ActionLink href="/v2/activity?kind=P2P" secondary>Wallet payment history</ActionLink>
      <p className="glass-caption">If you already started this transfer on another device, check its payment record before sending again.</p>
      <Field id="recipient-wallet" label="Recipient wallet" placeholder="Solana address" autoComplete="off" spellCheck={false}
        value={recipient} onChange={(event) => setRecipient(event.target.value)} />
      <AmountEditor mode="send" footer={(amount, invalid) => session
        ? <button type="button" className="glass-action glass-primary" disabled={!history || invalid || !amount || !recipient.trim()}
          onClick={() => review(amount)}>Review transfer</button>
        : <WalletPanel />} />
      {!!history?.items.length && <details className="glass-panel glass-payment-details">
        <summary>Transfer drafts and links on this device</summary>
        <ul className="glass-transfer-list">
          {history.items.slice(0, visibleHistory).map((item) => <li key={item.id}>
            <button type="button" className="glass-funding-option" onClick={() => select(item.id)}>
              <span>{item.recipient.slice(0, 5)}…{item.recipient.slice(-5)} <small>Check Core status</small></span>
              <span>{atomicToDecimal(item.amountAtomic, 6)} USDC</span>
            </button>
          </li>)}
        </ul>
        {history.items.length > visibleHistory && <button type="button" className="glass-action glass-secondary"
          onClick={() => setVisibleHistory((count) => count + 10)}>Show earlier transfers</button>}
      </details>}
    </>}
  </>;
}
