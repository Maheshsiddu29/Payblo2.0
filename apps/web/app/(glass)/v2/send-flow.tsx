"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { decimalToAtomic, parseSolanaAddress, type AtomicAmount, type SolanaAddress } from "@payblo/shared/v2";
import { WalletPanel } from "./account.tsx";
import { ActionLink, Field, StatePanel } from "./controls.tsx";
import { AmountEditor } from "./interaction.tsx";
import { parseReceiveLink } from "./receive-link.ts";
import { BankRemittance } from "./remittance.tsx";
import { SendTransfer } from "./send-transfer.tsx";
import { useWallet } from "./wallet.tsx";

type Step = { name: "recipient" } | { name: "amount"; to: SolanaAddress } | { name: "review"; to: SolanaAddress; amount: string; amountAtomic: AtomicAmount };

/** Inputs: address - Solana address. Returns: A short display form. Errors: None. */
function short(address: string) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * Send money in the order a person thinks about it: recipient, amount, delivery method, funding review, approve.
 * A Payblo account is reached through its public wallet address or Payblo receiving link; a bank account through a
 * saved (sandbox) bank recipient. Provider and settlement details stay in the expandable sections of each review. A
 * bank delivery that is unavailable is reported as such: crypto is never sent in its place.
 * Inputs: None (a scanned or shared receiving link fills the recipient and amount). Returns: The Send flow. Errors: Shown inline.
 */
export function SendFlow() {
  const { session, loading } = useWallet();
  const search = useSearchParams();
  const [method, setMethod] = useState<"WALLET" | "BANK">("WALLET");
  const [step, setStep] = useState<Step>({ name: "recipient" });
  const [entry, setEntry] = useState("");
  const [prefillAmount, setPrefillAmount] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const to = search.get("to");
    if (!to) return;
    const link = parseReceiveLink(`${location.origin}/v2/send?${search}`, location.origin);
    if (!link) { setNotice("This payment link is not valid. Enter the recipient’s wallet address."); return; }
    setMethod("WALLET");
    setEntry(link.to);
    setPrefillAmount(link.amount);
    setStep({ name: "amount", to: link.to });
  }, [search]);

  /** Inputs: event - Recipient form. Returns: Nothing. Errors: Invalid recipients are shown inline. */
  function chooseRecipient(event: FormEvent) {
    event.preventDefault();
    const text = entry.trim();
    const link = parseReceiveLink(text, location.origin);
    try {
      const to = link?.to ?? parseSolanaAddress(text, "recipient");
      if (to === session?.walletAddress) { setNotice("Enter a recipient other than your own wallet."); return; }
      setNotice("");
      setPrefillAmount(link?.amount ?? null);
      setStep({ name: "amount", to });
    } catch { setNotice("Enter a Solana wallet address or paste a Payblo payment link."); }
  }

  if (loading) return <StatePanel kind="loading" title="Checking session">Loading wallet access.</StatePanel>;
  if (!session) return <><p>Connect your wallet to send money.</p><WalletPanel /></>;

  const steps = ["Recipient", "Amount", "Review"];
  const current = step.name === "recipient" ? 0 : step.name === "amount" ? 1 : 2;
  return <div className="glass-stack glass-send-flow">
    {method === "WALLET" && <ol className="glass-steps" aria-label="Send steps">
      {steps.map((label, index) => <li key={label} aria-current={index === current ? "step" : undefined} data-done={index < current}>{label}</li>)}
    </ol>}
    {step.name === "recipient" && <>
      <div className="glass-segmented" role="group" aria-label="Send to">
        <button type="button" aria-pressed={method === "WALLET"} onClick={() => setMethod("WALLET")}>Wallet or Payblo account</button>
        <button type="button" aria-pressed={method === "BANK"} onClick={() => setMethod("BANK")}>Bank account</button>
      </div>
      {method === "WALLET" ? <form className="glass-stack" onSubmit={chooseRecipient}>
        <Field id="send-recipient" label="Recipient" placeholder="Wallet address or Payblo payment link" autoComplete="off" spellCheck={false}
          value={entry} onChange={(event) => setEntry(event.target.value)}
          description="Ask them for their receiving QR or link in Payblo (Request), or their Solana wallet address." />
        {notice && <p role="alert" className="glass-caption">{notice}</p>}
        <div className="glass-actions">
          <button type="submit" className="glass-action glass-primary" disabled={!entry.trim()}>Continue</button>
          <ActionLink href="/v2/scan" secondary icon="scan">Scan their QR</ActionLink>
        </div>
      </form> : <BankRemittance />}
    </>}
    {step.name === "amount" && <>
      <dl className="glass-details glass-transfer-summary">
        <div><dt>To</dt><dd className="glass-address" title={step.to}>{short(step.to)}</dd></div>
        <div><dt>Delivery</dt><dd>USDC to their Solana wallet</dd></div>
      </dl>
      <button type="button" className="glass-underlined" onClick={() => setStep({ name: "recipient" })}>Change recipient</button>
      <AmountEditor key={prefillAmount ?? ""} mode="send" initialValue={prefillAmount ?? undefined} footer={(amount, invalid) =>
        <button type="button" className="glass-action glass-primary" disabled={invalid || !/[1-9]/u.test(amount)} onClick={() => {
          try { setStep({ name: "review", to: step.to, amount, amountAtomic: decimalToAtomic(amount, 6, "amount") }); }
          catch { setNotice("Enter an amount with up to six decimal places."); }
        }}>Review</button>} />
      {notice && <p role="alert" className="glass-caption">{notice}</p>}
    </>}
    {step.name === "review" && <>
      <details className="glass-panel glass-payment-details">
        <summary>Delivery: USDC to their Solana wallet · usually seconds</summary>
        <p className="glass-caption">The USDC goes directly to wallet {step.to} on {session.cluster === "solana-devnet" ? "Solana Devnet (test assets)" : "Solana"}.
          Payblo verifies the transfer on Solana and shows its receipt. A transfer cannot be reversed once it is final.</p>
      </details>
      <SendTransfer prefill={{ recipient: step.to, amountAtomic: step.amountAtomic }} onBack={() => setStep({ name: "amount", to: step.to })} />
    </>}
  </div>;
}
