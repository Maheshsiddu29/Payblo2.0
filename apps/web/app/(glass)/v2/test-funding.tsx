"use client";

import { useEffect, useState } from "react";

/** Circle's public faucet: Solana Devnet USDC, the mint Payblo accepts on Devnet (4zMMC9…DncDU). */
export const DEVNET_USDC_FAUCET = "https://faucet.circle.com/";

/**
 * Self-service test funding for a new wallet on Solana Devnet (judges and testers). Devnet only: never shown on another
 * network. Payblo moves no funds here and asks for no key; it only explains the public faucet and copies the address.
 * Inputs: address - The connected wallet. receiving - Phrase it for a wallet that will receive payments. Returns: Steps. Errors: None.
 */
export function TestFundingHelp({ address, receiving = false }: { address: string; receiving?: boolean }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => setCopy("idle"), 2000);
    return () => clearTimeout(timer);
  }, [copy]);
  return <details className="glass-panel glass-payment-details glass-test-funding">
    <summary>{receiving ? "Before customers can pay this wallet" : "Get test USDC (Solana Devnet)"}</summary>
    <div className="glass-stack">
      {receiving && <p>A new wallet can receive USDC only after it has received test USDC once: that first transfer creates its USDC account. Until then,
        customers see “This merchant can’t receive USDC yet” and nothing is charged.</p>}
      <ol>
        <li>Open the <a href={DEVNET_USDC_FAUCET} target="_blank" rel="noopener noreferrer">Circle test USDC faucet</a>.</li>
        <li>Choose <strong>Solana Devnet</strong> and USDC.</li>
        <li>Paste this wallet address and request test USDC (20 USDC per request, at most once every 2 hours per address; a reCAPTCHA check, no account).</li>
        <li>Come back here: the balance updates on its own.</li>
      </ol>
      <p className="glass-address">{address}</p>
      <button type="button" className="glass-action glass-secondary" onClick={() => {
        if (typeof navigator.clipboard?.writeText !== "function") { setCopy("failed"); return; }
        void navigator.clipboard.writeText(address).then(() => setCopy("copied"), () => setCopy("failed"));
      }}><span aria-live="polite">{copy === "copied" ? "Address copied" : copy === "failed" ? "Copy unavailable: select the address" : "Copy wallet address"}</span></button>
      <p className="glass-caption">Test USDC has no value. Your wallet app must be set to Solana Devnet (in Phantom: Settings › Developer settings ›
        Testnet mode). Payblo covers the network fee for payments made through Payblo, so you do not need SOL to pay.</p>
    </div>
  </details>;
}
