"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { atomicToDecimal, parseVerifiedReceipt, type VerifiedReceipt } from "@payblo/shared/v2";
import { StatePanel } from "./controls.tsx";
import { displayToken, explorer, ReceiptPanel } from "./presentation.tsx";
import { intentKindLabel, readIntentPage, readReceivedActivity, readRepaymentList, type BoundIntent } from "./recovery-service.ts";
import { api, ServiceError } from "./service.ts";
import { readCoreFeatures } from "./features.ts";
import { useWallet } from "./wallet.tsx";

export const PERSONAL_HISTORY_VIEWS = {
  ALL: "All payments",
  MERCHANT: "Merchant payments",
  SENT: "Sent",
  RECEIVED: "Received",
  REMITTANCE: "Bank remittances",
  BORROWING: "Borrowing and repayments",
} as const;
export type PersonalHistoryView = keyof typeof PERSONAL_HISTORY_VIEWS;

const STATE_TEXT: Record<BoundIntent["state"], string> = {
  CREATED: "Started", QUOTED: "Funding quoted", READY: "Awaiting your approval", PROCESSING: "Verifying on Solana",
  CONFIRMED: "Confirmed · finality pending", FINALIZED: "Completed", REQUIRES_REVIEW: "Requires review",
  FAILED: "Failed", EXPIRED: "Expired", CANCELLED: "Cancelled",
};
const REPAYMENT_TEXT = { PREPARED: "Awaiting your approval", SUBMITTED: "Submitted", CONFIRMED: "Confirmed · finality pending",
  FINALIZED: "Completed", FAILED: "Failed", EXPIRED: "Expired" } as const;

type Received = ReturnType<typeof readReceivedActivity>["items"][number];
type Repayment = ReturnType<typeof readRepaymentList>["items"][number];
type Position = Awaited<ReturnType<typeof readPositions>>[number];
type Row =
  | { key: string; type: "SENT"; at: string; intent: BoundIntent }
  | { key: string; type: "RECEIVED"; at: string; item: Received }
  | { key: string; type: "REPAYMENT"; at: string; item: Repayment };

/** Inputs: value - Core positions list. Returns: Validated positions. Errors: Invalid response. */
async function readPositions(value: unknown) {
  const { readPosition } = await import("./lending.tsx");
  const { readResponseArray, readResponseObject } = await import("@payblo/shared/v2");
  return readResponseArray(readResponseObject(value, "").items, "items", 250, readPosition);
}

/** Inputs: view - History view. Returns: The payer-intent kind it reads, or null for every kind. Errors: None. */
function kindOf(view: PersonalHistoryView) {
  return view === "MERCHANT" ? "MERCHANT" : view === "SENT" ? "P2P" : view === "REMITTANCE" ? "REMITTANCE" : null;
}

/**
 * The person's authoritative payment history from Core: payments they started on any device (merchant payments,
 * transfers and bank remittances, including ones still awaiting approval), payments they received, and their borrowing
 * positions and repayments. Nothing is read from browser storage.
 * Inputs: initialView - View from the link. Returns: Filterable history with receipts and transaction links. Errors: Shown inline.
 */
export function PersonalHistory({ initialView }: { initialView: PersonalHistoryView }) {
  const { session, invalidateSession } = useWallet();
  const [view, setView] = useState<PersonalHistoryView>(initialView);
  const [sent, setSent] = useState<{ items: BoundIntent[]; cursor: string | null } | null>(null);
  const [received, setReceived] = useState<{ items: Received[]; cursor: string | null } | null>(null);
  const [repayments, setRepayments] = useState<Repayment[] | null>(null);
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [error, setError] = useState("");
  const [lendingUnavailable, setLendingUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(0);
  const reader = useRef<AbortController | null>(null);
  const wantsSent = view !== "RECEIVED" && view !== "BORROWING";
  const wantsReceived = view === "ALL" || view === "RECEIVED";
  const wantsLending = view === "ALL" || view === "BORROWING";
  const kind = kindOf(view);

  /** Inputs: cause - Failure. Returns: Nothing. Errors: None. */
  const failed = useCallback((cause: unknown) => {
    if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
    else setError("Payment history is unavailable right now. Check again.");
  }, [invalidateSession]);

  useEffect(() => {
    if (!session) return;
    reader.current?.abort();
    const controller = new AbortController();
    reader.current = controller;
    const { signal } = controller;
    setError("");
    setBusy(true);
    setSent(null);
    setReceived(null);
    const query = new URLSearchParams({ limit: "20", ...(kind ? { kind } : {}) });
    const reads: Promise<unknown>[] = [];
    if (wantsSent) reads.push(api(`payment-intents?${query}`, readIntentPage, { signal }).then((page) => {
      if (signal.aborted) return;
      if (page.items.some((item) => item.cluster !== session.cluster || kind && item.kind !== kind)) throw new Error("History binding mismatch.");
      setSent({ items: page.items, cursor: page.nextCursor });
    }));
    if (wantsReceived) reads.push(api("activity?direction=RECEIVED&limit=20", readReceivedActivity, { signal }).then((page) => {
      if (!signal.aborted) setReceived({ items: page.items.filter((item) => item.kind !== "REMITTANCE"), cursor: page.nextCursor });
    }));
    // Lending is read only where Core says it runs (GET /v2/features), so no request is made for a disabled feature.
    if (wantsLending) reads.push(api("features", readCoreFeatures, { signal }).then((features) => features.repayments
      ? Promise.all([api("lending/repayments", readRepaymentList, { signal }), api("lending/positions", readPositions, { signal })])
      : Promise.reject(new ServiceError("FEATURE_DISABLED", "Borrowing is not available on this network."))).then(([list, found]) => {
      if (signal.aborted) return;
      setRepayments(list.items);
      setPositions(found);
      setLendingUnavailable(false);
    }, (cause: unknown) => {
      if (signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) throw cause;
      // Borrowing is off on networks without a qualified lending route; payments are still listed.
      setLendingUnavailable(true);
      setRepayments([]);
      setPositions([]);
    }));
    void Promise.all(reads).catch((cause: unknown) => { if (!signal.aborted) failed(cause); })
      .finally(() => { if (reader.current === controller) { reader.current = null; setBusy(false); } });
    return () => controller.abort();
  }, [session, kind, wantsSent, wantsReceived, wantsLending, check, failed]);

  /** Inputs: which - List to continue. Returns: Nothing. Errors: Shown inline; loaded rows stay. */
  async function earlier(which: "SENT" | "RECEIVED") {
    if (busy || !session) return;
    setBusy(true);
    try {
      if (which === "SENT" && sent?.cursor) {
        const page = await api(`payment-intents?${new URLSearchParams({ limit: "20", cursor: sent.cursor, ...(kind ? { kind } : {}) })}`, readIntentPage);
        if (page.nextCursor === sent.cursor) throw new Error("Cursor did not advance.");
        setSent({ items: [...sent.items, ...page.items.filter((item) => !sent.items.some((old) => old.intentId === item.intentId))], cursor: page.nextCursor });
      }
      if (which === "RECEIVED" && received?.cursor) {
        const page = await api(`activity?direction=RECEIVED&limit=20&cursor=${received.cursor}`, readReceivedActivity);
        if (page.nextCursor === received.cursor) throw new Error("Cursor did not advance.");
        setReceived({ items: [...received.items, ...page.items.filter((item) => item.kind !== "REMITTANCE" &&
          !received.items.some((old) => old.intentId === item.intentId))], cursor: page.nextCursor });
      }
    } catch (cause) { failed(cause); }
    finally { setBusy(false); }
  }

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    if (wantsSent) for (const intent of sent?.items ?? []) out.push({ key: `s:${intent.intentId}`, type: "SENT", at: intent.createdAt, intent });
    if (wantsReceived) for (const item of received?.items ?? []) out.push({ key: `r:${item.intentId}`, type: "RECEIVED", at: item.occurredAt, item });
    if (wantsLending) for (const item of repayments ?? []) out.push({ key: `p:${item.operationId}`, type: "REPAYMENT", at: item.updatedAt, item });
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }, [sent, received, repayments, wantsSent, wantsReceived, wantsLending]);
  const loaded = (!wantsSent || sent) && (!wantsReceived || received) && (!wantsLending || repayments);

  return <section className="glass-stack" aria-label="Personal payment history">
    <div className="glass-field glass-bank-field">
      <label htmlFor="history-view">Show</label>
      <select id="history-view" value={view} onChange={(event) => setView(event.target.value as PersonalHistoryView)}>
        {Object.entries(PERSONAL_HISTORY_VIEWS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    {error && <><p role="alert">{error}</p>
      <button type="button" className="glass-action glass-secondary" onClick={() => setCheck((count) => count + 1)}>Check again</button></>}
    {!loaded && !error && <StatePanel kind="loading" title="Reading payment history">Checking your payments.</StatePanel>}
    {view === "BORROWING" && positions && positions.length > 0 && <section className="glass-panel glass-stack" aria-label="Borrowing positions">
      <h2>Borrowing positions</h2>
      <ul className="glass-transfer-list">{positions.map((position) => <li key={`${position.vaultId}:${position.positionId}`}>
        <Link className="glass-funding-option" href="/v2/lending">
          <span>Position {position.positionId}<small>{position.state === "OPEN" ? "Open" : "Repaid"}{position.verifiedAt
            ? ` · verified ${new Date(position.verifiedAt).toLocaleString()}` : ""}</small></span>
          <span>{position.debtAtomic !== null ? `${atomicToDecimal(position.debtAtomic, 6)} USDC owed` : "Not yet verified"}</span>
        </Link>
      </li>)}</ul>
    </section>}
    {view === "BORROWING" && lendingUnavailable && <p className="glass-caption">Borrowing is not available on this network.</p>}
    {loaded && rows.length === 0 && !(view === "BORROWING" && positions?.length) && <p>No payments in this view.</p>}
    {rows.length > 0 && <ul className="glass-transfer-list glass-history-list">
      {rows.map((row) => <li key={row.key}><HistoryRow row={row} cluster={session!.cluster} /></li>)}
    </ul>}
    <div className="glass-actions">
      {wantsSent && sent?.cursor && <button type="button" className="glass-action glass-secondary" disabled={busy}
        onClick={() => void earlier("SENT")}>Earlier payments</button>}
      {wantsReceived && received?.cursor && <button type="button" className="glass-action glass-secondary" disabled={busy}
        onClick={() => void earlier("RECEIVED")}>Earlier received payments</button>}
    </div>
    {loaded && <button type="button" className="glass-underlined" disabled={busy} onClick={() => setCheck((count) => count + 1)}>Refresh payment history</button>}
  </section>;
}

/**
 * One history entry. Sent payments open their full record (status timeline, receipt, fees and transaction); received
 * payments show their verified receipt in place; repayments link to the transaction.
 * Inputs: row - Entry. cluster - Network. Returns: The entry. Errors: Receipt failures are shown in place.
 */
function HistoryRow({ row, cluster }: { row: Row; cluster: "solana-devnet" | "solana-mainnet" }) {
  const network = cluster === "solana-devnet" ? "Devnet" : "Mainnet";
  const when = <time dateTime={row.at}>{new Date(row.at).toLocaleString()}</time>;
  if (row.type === "SENT") {
    const { intent } = row;
    const title = intent.recipient.displayName ?? intentKindLabel(intent);
    return <Link href={`/v2/activity?intent=${intent.intentId}`} className="glass-funding-option" data-direction="sent">
      <span>{title}<small>{intentKindLabel(intent)} · {STATE_TEXT[intent.state]} · {when} · {network}{intent.payout?.mode === "SANDBOX" ? " · Sandbox" : ""}</small></span>
      <span>−{displayToken(intent.settlement)}</span>
    </Link>;
  }
  if (row.type === "REPAYMENT") {
    const { item } = row;
    return <div className="glass-funding-option" data-direction="repayment">
      <span>Loan repayment<small>Position {item.positionId} · {REPAYMENT_TEXT[item.state]} · {when}</small></span>
      {item.signature ? <a className="glass-underlined" href={explorer(item.signature, cluster)} target="_blank" rel="noreferrer">View transaction</a> : <span />}
    </div>;
  }
  return <ReceivedRow item={row.item} when={when} network={network} cluster={cluster} />;
}

/** Inputs: item - Received payment. when - Time element. network - Label. cluster - Network. Returns: Entry with its verified receipt on request. Errors: Shown in place. */
function ReceivedRow({ item, when, network, cluster }: { item: Received; when: ReactNode; network: string; cluster: "solana-devnet" | "solana-mainnet" }) {
  const { session } = useWallet();
  const [receipt, setReceipt] = useState<VerifiedReceipt | null>(null);
  const [state, setState] = useState<"idle" | "reading" | "failed">("idle");

  /** Inputs: None. Returns: Nothing. Errors: Shown in place. */
  async function open() {
    if (receipt) { setReceipt(null); return; }
    setState("reading");
    try {
      const value = await api(`payment-intents/${item.intentId}/receipt`, parseVerifiedReceipt);
      if (value.intentId !== item.intentId || value.cluster !== cluster || value.recipientWallet !== session?.walletAddress ||
          value.status !== "ACTIVE" || value.settlement.mint !== item.amount.mint || value.settlement.amountAtomic !== item.amount.amountAtomic) {
        throw new Error("Received receipt binding mismatch.");
      }
      setReceipt(value);
      setState("idle");
    } catch { setState("failed"); }
  }

  const from = item.displayName ?? `${item.address.slice(0, 4)}…${item.address.slice(-4)}`;
  return <div className="glass-stack" data-direction="received">
    <div className="glass-funding-option">
      <span>From {from}<small>{item.kind === "MERCHANT" ? "Invoice payment" : "Received"} · {STATE_TEXT[item.state]} · {when} · {network}</small></span>
      <span>+{displayToken(item.amount)}</span>
    </div>
    {item.receiptId && <button type="button" className="glass-underlined" disabled={state === "reading"} onClick={() => void open()}>
      {receipt ? "Hide received receipt" : state === "reading" ? "Reading receipt…" : "View received receipt"}</button>}
    {state === "failed" && <p role="status">The receipt could not be verified right now.</p>}
    {receipt && <ReceiptPanel receipt={receipt} walletTransfer />}
  </div>;
}
