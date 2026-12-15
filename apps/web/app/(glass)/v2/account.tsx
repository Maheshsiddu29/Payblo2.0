"use client";

import { atomicToDecimal } from "@payblo/shared/v2";
import { Icon, StatePanel } from "./controls.tsx";
import { PhantomBrowserLink } from "./interaction.tsx";
import { useWalletBalance, type BalanceState } from "./wallet-balance.ts";
import { TestFundingHelp } from "./test-funding.tsx";
import { useWallet } from "./wallet.tsx";

/** Inputs: None. Returns: Network badge with the configured cluster. Errors: None. */
export function NetworkBadge() {
  const { cluster } = useWallet();
  return <span className="glass-network">{cluster === "solana-devnet" ? "Solana Devnet · Test assets" : "Solana Mainnet"}</span>;
}

/** Inputs: None. Returns: Wallet choices, account identity and session controls. Errors: Shown inline. */
export function WalletPanel() {
  const wallet = useWallet();
  if (wallet.loading) return <StatePanel kind="loading" title="Checking session">Loading wallet access.</StatePanel>;
  const choices = [...wallet.wallets].sort((a, b) => Number(b.name === "Phantom") - Number(a.name === "Phantom"));
  return (
    <section className="glass-stack glass-account">
      <NetworkBadge />
      {wallet.session && <div className="glass-panel"><strong>Signed in</strong><p className="glass-address">{wallet.session.walletAddress}</p></div>}
      {(!wallet.session || !wallet.attached) && choices.map((choice) => (
        <button key={choice.name} className="glass-action glass-secondary glass-material" type="button"
          disabled={wallet.busy} onClick={() => void wallet.signIn(choice)}>
          <Icon name="wallet" />{wallet.session ? "Reconnect" : "Connect"} {choice.name}
        </button>
      ))}
      {!wallet.attached && choices.length === 0 && <PhantomBrowserLink />}
      {wallet.error && <p className="glass-caption" role="alert">{wallet.error}</p>}
      {!wallet.attached && wallet.discoveryError && <details className="glass-payment-details glass-caption">
        <summary>Wallet connection help</summary>
        <p>{wallet.discoveryError}</p>
      </details>}
      {wallet.session && <button type="button" className="glass-action glass-secondary glass-material"
        onClick={() => void wallet.signOut()} disabled={wallet.busy}>Sign out</button>}
    </section>
  );
}

/** Inputs: address - Wallet. Returns: First and last four characters. Errors: None. */
export function shortAddress(address: string) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

const UNAVAILABLE_TEXT: Record<Extract<BalanceState, { kind: "unavailable" }>["reason"], string> = {
  NETWORK: "Payblo could not reach the network to read your balance.",
  SERVER: "Payblo could not read your balance from Solana right now.",
  BINDING: "The balance answer did not match this wallet, so it is not shown.",
  MISSING_ASSET: "Payblo could not read your USDC balance.",
};

/**
 * The signed-in wallet's balance from Core's chain read (M6.7 §B): loading, available, zero or unavailable. A failed read
 * never shows a number (and never a zero); it is retried automatically, then on demand.
 * Inputs: compact - Inline rows instead of the large figure. Returns: Balance block. Errors: Shown inline.
 */
export function WalletBalances({ compact = false }: { compact?: boolean }) {
  const { session, invalidateSession } = useWallet();
  const { state, refresh } = useWalletBalance(session, { onSessionEnded: invalidateSession });
  if (!session) return <p className="glass-caption">Sign in to view wallet balances.</p>;
  const wallet = <span className="glass-caption">Wallet {shortAddress(session.walletAddress)}</span>;
  if (state.kind === "loading") {
    return <div className="glass-balance-figure" data-state="loading" role="status" aria-label="Reading wallet balance">
      <strong className="glass-balance-pending" aria-hidden="true">— USDC</strong>
      <p className="glass-caption">Reading your balance from Solana…</p>{wallet}
    </div>;
  }
  if (state.kind === "unavailable") {
    return <div className="glass-balance-figure" data-state="unavailable" role="status">
      <strong>Balance unavailable</strong>
      <p className="glass-caption">{UNAVAILABLE_TEXT[state.reason]} {state.retrying ? "Trying again…" : ""}</p>
      {!state.retrying && <button type="button" className="glass-action glass-secondary glass-balance-retry" onClick={refresh}>Check balance again</button>}
      {wallet}
    </div>;
  }
  const amount = `${atomicToDecimal(state.amountAtomic, state.decimals)} ${state.symbol}`;
  const time = new Date(Date.now() - (performance.now() - state.readAt)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return <div className="glass-balance-figure" data-state={state.kind} data-compact={compact || undefined} role="status" aria-live="polite">
    <strong data-testid="usdc-balance">{amount}</strong>
    {state.kind === "zero" && <p className="glass-caption">No {state.symbol} in this wallet on this network yet.</p>}
    {state.kind === "zero" && !compact && session.cluster === "solana-devnet" && <TestFundingHelp address={session.walletAddress} />}
    <p className="glass-caption glass-balance-details">{atomicToDecimal(state.solLamports, 9)} SOL · {state.refreshing
      ? "Updating…" : <>Checked <time>{time}</time></>}</p>
    {wallet}
  </div>;
}
