"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { atomicToDecimal, CLUSTER_PROFILES, decimalToAtomic, parseCreatePaymentRequest, parseUuid, readResponseObject } from "@payblo/shared/v2";
import { NetworkBadge, WalletPanel } from "./account.tsx";
import { CheckoutQr } from "./checkout-qr.tsx";
import { Field, StatePanel } from "./controls.tsx";
import { readInvoicePage, readOwnerInvoice, type OwnerInvoice } from "./merchant-invoices.ts";
import { buildReceiveLink } from "./receive-link.ts";
import { api, errorMessage, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

/** How long an amount-specific personal request stays payable. */
const REQUEST_TTL_SECONDS = 24 * 60 * 60;
const STATE_TEXT: Record<OwnerInvoice["state"], string> = { OPEN: "Waiting for payment", PAID: "Paid", EXPIRED: "Expired", CANCELLED: "Cancelled" };

/**
 * Copies text and confirms it in place. Inputs: text - Value to copy. label - Button text. Returns: The button.
 * Errors: Shown in the button when the clipboard is unavailable.
 */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  return <button type="button" className="glass-action glass-secondary glass-material" onClick={() => {
    if (typeof navigator.clipboard?.writeText !== "function") { setState("failed"); return; }
    void navigator.clipboard.writeText(text).then(() => setState("copied"), () => setState("failed"));
  }}><span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy unavailable" : label}</span></button>;
}

/** Inputs: url - Link to share. title - Share sheet title. Returns: Native share, where the browser offers it. Errors: Cancelled shares are ignored. */
function ShareButton({ url, title }: { url: string; title: string }) {
  const [canShare, setCanShare] = useState(false);
  useEffect(() => setCanShare(typeof navigator.share === "function"), []);
  if (!canShare) return null;
  return <button type="button" className="glass-action glass-secondary glass-material"
    onClick={() => void navigator.share({ title, url }).catch(() => undefined)}>Share link</button>;
}

/**
 * The connected person's own receiving identity: a reusable QR and link that open Payblo's Send screen with their public
 * wallet address, the address itself, and optional amount-specific requests recorded by Core as personal requests.
 * Nothing here is a merchant invoice, and nothing encodes a credential, session or key.
 * Inputs: None. Returns: Request screen. Errors: Shown inline.
 */
export function PersonalRequest() {
  const { session, loading } = useWallet();
  if (loading) return <StatePanel kind="loading" title="Checking session">Loading wallet access.</StatePanel>;
  if (!session) return <><p>Connect your wallet to show your receiving QR.</p><WalletPanel /></>;
  return <ReceivingIdentity key={`${session.cluster}:${session.walletAddress}`} />;
}

/** Inputs: None. Returns: Reusable QR, address actions and amount requests for the signed-in wallet. Errors: Shown inline. */
function ReceivingIdentity() {
  const { session, invalidateSession } = useWallet();
  const wallet = session!.walletAddress;
  const cluster = session!.cluster;
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => setLink(buildReceiveLink(location.origin, wallet)), [wallet]);

  return <div className="glass-stack">
    <section className="glass-panel glass-stack glass-receive" aria-label="Your receiving QR">
      <NetworkBadge />
      <h2>Your receiving QR</h2>
      <p className="glass-caption">Anyone with Payblo can scan this to send you USDC. It shows only your public wallet address and can be reused.</p>
      {link ? <CheckoutQr url={link} paymentCode={null} label="Scan to send USDC to this wallet with Payblo" />
        : <span className="glass-skeleton glass-skeleton-qr" aria-hidden="true" />}
      <dl className="glass-details"><div><dt>Solana wallet address</dt><dd className="glass-address">{wallet}</dd></div></dl>
      <div className="glass-actions">
        <CopyButton text={wallet} label="Copy address" />
        {link && <CopyButton text={link} label="Copy payment link" />}
        {link && <ShareButton url={link} title="Send me USDC with Payblo" />}
      </div>
      <details className="glass-payment-details glass-caption">
        <summary>About receiving</summary>
        <p>Payments arrive as USDC on {cluster === "solana-devnet" ? "Solana Devnet (test assets)" : "Solana"} directly in this wallet. Your wallet needs a USDC token account on this network; if a sender is told you cannot receive USDC yet, add USDC to this wallet once to create it.</p>
      </details>
    </section>
    <AmountRequests wallet={wallet} cluster={cluster} onSessionEnded={invalidateSession} />
  </div>;
}

/**
 * Amount-specific requests: each is a Core personal request with a fixed USDC amount and a 24-hour expiry, paid through
 * the normal checkout. Inputs: wallet and cluster - Signed-in identity. onSessionEnded - Clears an expired session.
 * Returns: Creation form and the wallet's recent personal requests. Errors: Shown inline; an interrupted creation is recovered with the same key.
 */
function AmountRequests({ wallet, cluster, onSessionEnded }: { wallet: string; cluster: "solana-devnet" | "solana-mainnet"; onSessionEnded: () => void }) {
  const journalKey = `payblo-v2:personal-request:${cluster}:${wallet}`;
  const asset = CLUSTER_PROFILES[cluster].settlementAssets[0]!;
  const [items, setItems] = useState<OwnerInvoice[] | null>(null);
  const [listError, setListError] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const [check, setCheck] = useState(0);
  const lock = useRef(false);

  useEffect(() => {
    try { setPending(localStorage.getItem(journalKey) !== null); } catch { setPending(false); }
  }, [journalKey]);

  useEffect(() => {
    const controller = new AbortController();
    setListError("");
    void api("payment-requests?limit=50", readInvoicePage, { signal: controller.signal }).then((page) => {
      if (controller.signal.aborted) return;
      setItems(page.items.filter((item) => item.purpose === "PERSONAL" && item.recipientWallet === wallet && item.cluster === cluster));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) onSessionEnded();
      else setListError("Your requests could not be loaded. Check again.");
    });
    return () => controller.abort();
  }, [wallet, cluster, check, onSessionEnded]);

  /** Inputs: event - Form submission, or null to finish an interrupted creation. Returns: Nothing. Errors: Shown inline. */
  const create = useCallback(async (event: FormEvent | null) => {
    event?.preventDefault();
    if (lock.current) return;
    let journal: { key: string; body: Record<string, unknown> } | null = null;
    try {
      const stored = localStorage.getItem(journalKey);
      if (stored) {
        const value = readResponseObject(JSON.parse(stored), "");
        journal = { key: parseUuid(value.key, "key"), body: readResponseObject(value.body, "body") as Record<string, unknown> };
      }
    } catch { localStorage.removeItem(journalKey); }
    if (!journal) {
      if (event === null) return;
      try {
        const body = { cluster, mint: asset.mint, purpose: "PERSONAL", usage: "SINGLE_USE", amountMode: "FIXED",
          amountAtomic: decimalToAtomic(amount.trim(), asset.decimals, "amount"), label: note.trim() || "Payment request",
          expiresInSeconds: REQUEST_TTL_SECONDS };
        if (!/[1-9]/u.test(body.amountAtomic)) throw new Error("Zero amount");
        parseCreatePaymentRequest(body);
        journal = { key: crypto.randomUUID(), body };
      } catch {
        setNotice(`Enter a USDC amount greater than zero with up to ${asset.decimals} decimal places, and a note of up to 64 characters.`);
        return;
      }
      try { localStorage.setItem(journalKey, JSON.stringify(journal)); } catch { /* The key still guards this attempt. */ }
    }
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const requestId = await api("payment-requests", (value) => parseUuid(readResponseObject(value, "").requestId, "requestId"),
        { method: "POST", key: journal.key, body: journal.body });
      const created = await api(`payment-requests/${requestId}`, readOwnerInvoice);
      if (created.purpose !== "PERSONAL" || created.recipientWallet !== wallet || created.amountAtomic !== journal.body.amountAtomic) {
        throw new Error("Request terms mismatch.");
      }
      localStorage.removeItem(journalKey);
      setPending(false);
      setAmount("");
      setNote("");
      setItems((prior) => [created, ...(prior ?? []).filter((item) => item.requestId !== created.requestId)]);
      setShown(created.requestId);
    } catch (cause) {
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) { onSessionEnded(); return; }
      if (cause instanceof ServiceError && cause.code === "VALIDATION_FAILED") { localStorage.removeItem(journalKey); setPending(false); }
      else setPending(true);
      setNotice(cause instanceof ServiceError ? errorMessage(cause) : "The request could not be confirmed. Finish creating it before trying again.");
    } finally { lock.current = false; setBusy(false); }
  }, [amount, note, asset, cluster, journalKey, wallet, onSessionEnded]);

  const selected = items?.find((item) => item.requestId === shown) ?? null;
  return <section className="glass-panel glass-stack" aria-label="Request a specific amount">
    <h2>Request a specific amount</h2>
    {selected ? <div className="glass-stack">
      <CheckoutQr url={selected.checkoutUrl} paymentCode={null} label="Scan to pay this request with Payblo" />
      <dl className="glass-details">
        <div><dt>Amount</dt><dd>{(selected.amountAtomic ? atomicToDecimal(selected.amountAtomic, asset.decimals) : "–")} {asset.symbol}</dd></div>
        <div><dt>Status</dt><dd>{STATE_TEXT[selected.state]}</dd></div>
        {selected.expiresAt && <div><dt>Payable until</dt><dd><time dateTime={selected.expiresAt}>{new Date(selected.expiresAt).toLocaleString()}</time></dd></div>}
      </dl>
      <div className="glass-actions">
        <CopyButton text={selected.checkoutUrl} label="Copy request link" />
        <ShareButton url={selected.checkoutUrl} title="Payblo payment request" />
        <button type="button" className="glass-underlined" onClick={() => setShown(null)}>Back to requests</button>
      </div>
    </div> : pending ? <>
      <StatePanel title="Request creation interrupted">Finish the previous request before starting another one.</StatePanel>
      <button type="button" className="glass-action glass-primary" disabled={busy} onClick={() => void create(null)}>{busy ? "Checking…" : "Finish creating request"}</button>
    </> : <form className="glass-stack" onSubmit={(event) => void create(event)}>
      <Field id="request-amount" label={`Amount (${asset.symbol})`} inputMode="decimal" autoComplete="off" value={amount} maxLength={16}
        onChange={(event) => setAmount(event.target.value)} />
      <Field id="request-note" label="Note (optional)" maxLength={64} autoComplete="off" value={note} placeholder="Dinner, rent…"
        onChange={(event) => setNote(event.target.value)} description="The payer sees this note. Requests stay payable for 24 hours." />
      <button type="submit" className="glass-action glass-primary" disabled={busy || !amount.trim()}>{busy ? "Creating request…" : "Create request QR"}</button>
    </form>}
    {notice && <p role="alert">{notice}</p>}
    {listError && <p role="status">{listError}</p>}
    {!!items?.length && !selected && <ul className="glass-transfer-list" aria-label="Your requests">
      {items.slice(0, 10).map((item) => <li key={item.requestId}>
        <button type="button" className="glass-funding-option" onClick={() => setShown(item.requestId)}>
          <span>{item.label}<small>{STATE_TEXT[item.state]} · <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleDateString()}</time></small></span>
          <span>{(item.amountAtomic ? atomicToDecimal(item.amountAtomic, asset.decimals) : "–")} {asset.symbol}</span>
        </button>
      </li>)}
    </ul>}
    {items && <button type="button" className="glass-underlined" onClick={() => setCheck((count) => count + 1)}>Refresh requests</button>}
  </section>;
}
