"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { OrderView } from "../app/lib/api";
import { fetchMemory, updateMemory, type MemoryPreference, type ObservedPayment, type PaymentContext } from "../lib/payment-intelligence";
import { money, readable } from "./marketplace";
import { Icon } from "./workspace";
import { customerFetch, REQUEST_STATUS, shortWallet, type RequestView } from "../lib/customer-payments";

const PREFERENCES = { BEST_PRICE: "Best price", BALANCED: "Balanced", CONSERVATIVE: "Conservative" } as const;
const PURPOSES = ["ANY", "RENT_AND_BILLS", "EDUCATION", "FAMILY_SUPPORT", "BUSINESS", "PAYROLL", "PERSONAL_TRANSFER", "OTHER"];
const EVENT_NAMES: Record<string, string> = {
  IntentConsumed: "Wallet authorization recorded", OrderCreated: "Funds locked", OrderLocked: "Funds locked", QuoteAssigned: "Agent assigned",
  PaymentInitiated: "Payout initiated", Settled: "Settlement confirmed", FinalFailureRecorded: "Provider failure verified",
  OrderCancelled: "Order cancelled", Cancelled: "Order cancelled", OrderReopened: "Order reopened",
};
const TESTNET_EXPLORER = "https://hashscan.io/testnet/transaction/";

export type AcceptedPayment = {
  intentId: string;
  orderId: string | null;
  name: string;
  amountUsdc: string;
  purpose: string | null;
  acknowledgedAt: string;
};

/**
 * Formats an observed date with local time and zone.
 * Inputs: value - ISO timestamp or Unix seconds.
 * Returns: Local timestamp or unavailable. Errors: None.
 */
export function localTime(value: string | number | null): string {
  if (value === null) return "Time unavailable";
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? "Time unavailable" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Shows only events and figures evidenced by the API. Review limits are labeled separately.
 * Inputs: view - Observed order. outcome - Optional verified terminal facts. payment - Optional local accepted intent.
 * Returns: Receipt with available chain evidence. Errors: None.
 */
export function OrderReceipt({ view, outcome, payment }: { view: OrderView; outcome?: ObservedPayment; payment?: AcceptedPayment }) {
  const order = view.order;
  const state = order?.state ?? "Awaiting chain observation";
  const testnet = order?.chainId === "296";
  const settlement = view.settlement;
  const provider = settlement?.provider;
  const hcs = settlement?.hcs;
  const isSettled = state === "SETTLED";
  const received = view.direction === "RECEIVED";
  const banner = state === "RECONCILING" || order?.providerStatus === "UNKNOWN" ? "Reconciliation required. Funds remain locked while the outcome is checked."
    : state === "FINAL_FAILED" ? order?.terminalFailureVerified ? "The provider failure was verified." : "A provider failure is awaiting verification."
      : isSettled && (provider === "CASHFREE_SANDBOX" || provider === "RAPYD_SANDBOX") ? "Sandbox payout recorded. No real fiat was delivered."
        : isSettled && provider === "SIMULATOR" ? "Simulated payout recorded. No real fiat was delivered."
          : isSettled && testnet ? "Testnet settlement recorded. Provider environment is unavailable." : readable(state);
  return (
    <div className="content-grid">
      <section className="panel stack">
        <div><p className="overline">{testnet ? "Hedera testnet" : "Payment details"}</p><h2 className="mt-2 text-2xl font-semibold">{received ? "Received payment" : payment?.name ?? "Payment receipt"}</h2></div>
        <p role="status">{banner}</p>
        <dl className="review-rows">
          {!received ? <div><dt>Actual debit</dt><dd>{money(settlement?.debitUsdc ?? outcome?.settledDebitUsdc, "USDC")}</dd></div> : null}
          <div><dt>Recipient amount</dt><dd>{money(settlement?.recipientPaise ?? outcome?.amountInrPaise, "INR")}</dd></div>
          {!received ? <div><dt>Actual service fee</dt><dd>{money(settlement?.feeUsdc, "USDC")}</dd></div> : null}
          <div><dt>Recorded exchange rate</dt><dd>Unavailable</dd></div>
          <div><dt>Purpose</dt><dd>{settlement?.purpose ? readable(settlement.purpose) : payment?.purpose ?? (outcome?.purpose ? readable(outcome.purpose) : "Unavailable")}</dd></div>
          {settlement?.agentEns ? <div><dt>Verified agent</dt><dd>{settlement.agentEns}</dd></div> : null}
          <div><dt>Agent wallet</dt><dd className="identifier">{order?.settler ?? "Unavailable"}</dd></div>
          {view.intent ? <>
            <div><dt>Authorized debit limit</dt><dd>{money(view.intent.maxDebitUsdc, "USDC")}</dd></div>
            <div><dt>Authorized fee limit</dt><dd>{money(view.intent.maxFeeUsdc, "USDC")}</dd></div>
            <div><dt>Authorized minimum</dt><dd>{money(view.intent.minInrPaise, "INR")}</dd></div>
          </> : null}
          <div><dt>Order ID</dt><dd className="identifier">{order?.orderId ?? "Awaiting observation"}</dd></div>
        </dl>
      </section>
      <section className="panel opal stack">
        <h2>Settlement timeline</h2>
        {view.receipts.length ? <ol>{[...view.receipts].sort((a, b) => a.observedAt.localeCompare(b.observedAt)).map((event) => (
          <li className="record" key={`${event.txHash}:${event.logIndex ?? event.kind}`}>
            <div><p>{EVENT_NAMES[event.kind] ?? readable(event.kind)}</p><p className="muted">Observed {localTime(event.observedAt)}</p></div>
            {(event.chainId ?? order?.chainId) === "296" && /^0x[0-9a-f]{64}$/i.test(event.txHash) ? <a className="button" href={TESTNET_EXPLORER + event.txHash} target="_blank" rel="noreferrer">Transaction <Icon name="arrow" size={14} /></a> : null}
          </li>
        ))}</ol> : <p className="muted">No chain events have been recorded for this order.</p>}
        {settlement ? <p className="muted">Settlement confirmed {localTime(Number(settlement.terminalSeconds))}</p> : null}
        {testnet && hcs && /^\d+\.\d+\.\d+-\d+-\d{9}$/.test(hcs.txId) ? (
          <div className="record flex-wrap"><div><p>HCS receipt published</p><p className="muted">{localTime(hcs.publishedAt)}</p><p className="identifier text-xs">{hcs.receiptId}</p></div>
            <a className="button" href={TESTNET_EXPLORER + hcs.txId} target="_blank" rel="noreferrer">HCS evidence</a>
          </div>
        ) : <p className="muted">No verified HCS publication is available.</p>}
      </section>
    </div>
  );
}

/**
 * Lists requests and performs actions from a fresh payer snapshot.
 * Inputs: api - API origin. sessionId - Tab session selector. onReview - Opens wallet review.
 *   onReceipt - Opens the existing receipt. Returns: Scoped request updates. Errors: Shown inline.
 */
function RequestUpdates({ api, sessionId, onReview, onReceipt }: {
  api: string; sessionId: string; onReview: (request: RequestView) => void; onReceipt: (id: string) => void;
}) {
  const [items, setItems] = useState<RequestView[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [status, setStatus] = useState("Loading payment requests…");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const revision = useRef(0);
  const request = items.find((item) => item.id === selected);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    /** Refreshes the list while the screen is open. Inputs: None. Returns: Pending read. Errors: Shown inline. */
    async function refresh(): Promise<void> {
      const before = revision.current;
      try {
        const result = await customerFetch<RequestView[]>(api, sessionId, "/payment-requests", { signal: controller.signal });
        if (!controller.signal.aborted && before === revision.current && !lock.current) {
          setItems(result);
          setStatus("");
        }
      } catch (error) {
        if (!controller.signal.aborted && before === revision.current && !lock.current) {
          setStatus(error instanceof Error ? error.message : "Could not load payment requests.");
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 12_000);
      }
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, sessionId]);

  /** Reviews or declines the current request. Inputs: decline - Whether the payer confirmed decline.
   * Returns: Pending action. Errors: Shown inline.
   */
  async function act(decline: boolean): Promise<void> {
    if (!request || lock.current) return;
    lock.current = true;
    revision.current += 1;
    setBusy(true);
    setStatus("");
    try {
      const path = "/payment-requests/" + encodeURIComponent(request.id);
      const fresh = await customerFetch<RequestView>(api, sessionId, path + (decline ? "/decline" : ""), { method: decline ? "POST" : "GET" });
      setItems((current) => current.map((item) => item.id === fresh.id ? fresh : item));
      setDeclining(false);
      if (!decline && fresh.direction === "INCOMING" &&
          (fresh.status === "PENDING" || fresh.status === "AWAITING_WALLET" && fresh.authorization)) onReview(fresh);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not update the request.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <section className="stack" aria-label="Payment requests">
    <h3 className="panel-title">Payment requests</h3>
    {status ? <p className="muted" role="status">{status}</p> : null}
    {items.length === 0 && !status ? <p className="muted">No incoming or outgoing requests yet.</p> : null}
    {items.map((item) => <button key={item.id} type="button" className="record w-full text-left" aria-expanded={selected === item.id}
      onClick={() => { setSelected(selected === item.id ? null : item.id); setDeclining(false); }} disabled={busy}>
      <span><strong>{item.direction === "INCOMING" ? "From " + shortWallet(item.requesterAddress) : "To " + shortWallet(item.payerAddress)}</strong>
        <span className="muted block">{REQUEST_STATUS[item.status]} · {localTime(item.createdAt)}</span></span>
      <span className="money text-right">{money(item.amount, item.currency)}</span>
    </button>)}
    {request ? <div className="panel opal stack">
      <h3 className="panel-title">{request.direction === "INCOMING" ? "Incoming request" : "Sent request"}</h3>
      <dl className="review-rows">
        <div><dt>From</dt><dd className="identifier">{request.requesterAddress}</dd></div>
        <div><dt>To</dt><dd className="identifier">{request.payerAddress}</dd></div>
        <div><dt>Amount requested</dt><dd>{money(request.amount, request.currency)}</dd></div>
        <div><dt>Purpose</dt><dd>{request.purpose || "Unspecified"}</dd></div>
        <div><dt>Status</dt><dd>{REQUEST_STATUS[request.status]}</dd></div>
        <div><dt>Request expires</dt><dd>{localTime(request.expiresAt)}</dd></div>
      </dl>
      {request.currency === "USDC" ? <p className="muted">Payblo converts the USDC amount to INR before payout.</p> : null}
      {request.direction === "INCOMING" && (request.status === "PENDING" || request.status === "AWAITING_WALLET") ? <div className="button-row">
        <button className="button primary" type="button" disabled={busy} onClick={() => void act(false)}>
          {request.status === "AWAITING_WALLET" ? "Resume wallet review" : "Review payment"}
        </button>
        {request.status === "PENDING" ? <button className="button" type="button" disabled={busy} onClick={() => setDeclining(true)}>Decline</button> : null}
      </div> : null}
      {declining && request.status === "PENDING" ? <div className="stack">
        <p>Decline this payment request?</p>
        <div className="button-row"><button className="button primary" disabled={busy} onClick={() => void act(true)}>Confirm decline</button><button className="button" disabled={busy} onClick={() => setDeclining(false)}>Keep request</button></div>
      </div> : null}
      {request.orderId && (request.status === "PAID" || request.direction === "INCOMING") ? <div>
        <button className="button" type="button" onClick={() => onReceipt(request.orderId!)}>{request.status === "PAID" ? "Open receipt" : "Open payment"}</button>
      </div> : null}
    </div> : null}
  </section>;
}

/**
 * Loads the private Activity, Notifications or Personal Memory view on demand.
 * Inputs: kind - Workspace section. sessionId - Customer session. api - API origin.
 *   payment - Accepted payment from this tab. onSession - Opens session settings.
 * Returns: Evidence-backed records and explicit preference controls. Errors: None.
 */
export function PaymentRecords({ kind, sessionId, api, payment, onSession, onReviewRequest }: {
  kind: "activity" | "memory" | "notifications"; sessionId: string; api: string;
  payment: AcceptedPayment | null; onSession: () => void; onReviewRequest: (request: RequestView) => void;
}) {
  const [context, setContext] = useState<PaymentContext | null>(null);
  const [status, setStatus] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState<"All" | "Payments" | "Requests">("All");
  const [target, setTarget] = useState("");
  const [orderId, setOrderId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<OrderView | null>(null);
  const [orderStatus, setOrderStatus] = useState("");
  const [scope, setScope] = useState("ANY");
  const [preference, setPreference] = useState<MemoryPreference>("BALANCED");
  const [forget, setForget] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const saveLock = useRef(false);

  useEffect(() => {
    if (sessionId === "") return;
    const controller = new AbortController();
    setStatus("Loading verified records…");
    void fetchMemory(api, sessionId, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setContext(data);
      setStatus("");
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setStatus(error instanceof Error ? error.message : "Payment records are unavailable.");
    });
    return () => controller.abort();
  }, [api, sessionId, refresh]);

  useEffect(() => {
    if (orderId === null || sessionId === "") return;
    const controller = new AbortController();
    let timer: number | undefined;
    setReceipt(null);
    setOrderStatus("Reading order evidence…");
    /**
     * Reads the order, then polls only while the lifecycle can still advance.
     * Inputs: None. Returns: The pending read. Errors: None.
     */
    async function readOrder(): Promise<void> {
      try {
        const response = await fetch(`${api}/orders/${encodeURIComponent(orderId ?? "")}`, {
          headers: { "x-payblo-session": sessionId }, signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) {
          if (response.status === 404 && (orderId === payment?.orderId || orderId === payment?.intentId)) {
            setOrderStatus("Waiting for the API to observe the order…");
            timer = window.setTimeout(() => void readOrder(), 5_000);
          } else setOrderStatus(response.status === 404 ? "No order was found for this customer." : "Order evidence is unavailable.");
          return;
        }
        const data = await response.json() as OrderView;
        if (controller.signal.aborted) return;
        setReceipt(data);
        setOrderStatus("");
        if (data.order === null || !["SETTLED", "CANCELLED"].includes(data.order.state)) {
          timer = window.setTimeout(() => void readOrder(), 5_000);
        }
      } catch {
        if (!controller.signal.aborted) setOrderStatus("The order API could not be reached.");
      }
    }
    void readOrder();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, sessionId, orderId, payment?.orderId, payment?.intentId]);

  /**
   * Saves one explicit preference and refreshes the verified snapshot.
   * Inputs: value - Selected preference or null. purpose - Exact selected scope.
   * Returns: Pending edit. Errors: None, failures are shown on screen.
   */
  async function save(value: MemoryPreference | null, purpose: string): Promise<void> {
    if (saveLock.current || sessionId === "") return;
    saveLock.current = true;
    setSaving(true);
    setSaveNote("");
    try {
      if (await updateMemory(api, sessionId, purpose, value)) {
        setSaveNote(value === null ? "Preference forgotten." : "Preference saved.");
        setForget(null);
        setRefresh((current) => current + 1);
      } else setSaveNote("The API could not save the change.");
    } catch {
      setSaveNote("The memory API could not be reached.");
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  /**
   * Opens an order by its exact ID without exposing lookup to other customers.
   * Inputs: event - Lookup form submission. Returns: Nothing. Errors: None.
   */
  function lookup(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const id = target.trim();
    if (/^0x[0-9a-f]{64}$/i.test(id)) setOrderId(id);
    else setOrderStatus("Enter a full order ID.");
  }

  const entries = context?.recentOutcomes ?? [];
  const selected = entries.find((entry) => entry.orderId === orderId && entry.attempt === receipt?.order?.attempt);
  const lastPurpose = entries.find((entry) => entry.status === "SUCCESS")?.purpose;
  const missingAccess = sessionId === "" ? <button className="button" type="button" onClick={onSession}>Set customer session</button> : null;
  if (kind === "memory") return (
    <div className="content-grid">
      <section className="panel stack">
        <h2>Saved preferences</h2>
        {missingAccess ?? <>
          {status ? <p className="muted" role="status">{status}</p> : null}
          {context && Object.keys(context.purposePreferences).length === 0 ? <p className="muted">No saved preferences.</p> : null}
          {Object.entries(context?.purposePreferences ?? {}).map(([purpose, value]) => (
            <div className="record flex-wrap" key={purpose}>
              <div><p className="overline">{purpose === "ANY" ? "All payments" : readable(purpose)}</p><p className="font-semibold">{PREFERENCES[value]}</p><p className="muted">Saved by you</p></div>
              <div className="button-row">
                <button className="button" onClick={() => { setScope(purpose); setPreference(value); document.getElementById("memory-value")?.focus(); }}>Edit</button>
                <button className="button" onClick={() => setForget(purpose)}>Forget</button>
              </div>
              {forget === purpose ? <div className="stack w-full">
                <p>Forget the preference for {purpose === "ANY" ? "all payments" : readable(purpose).toLowerCase()}? Your recorded receipts remain available.</p>
                <div className="button-row"><button className="button primary" disabled={saving} onClick={() => void save(null, purpose)}>Forget preference</button><button className="button" onClick={() => setForget(null)}>Keep preference</button></div>
              </div> : null}
            </div>
          ))}
          <form className="stack" onSubmit={(event) => { event.preventDefault(); void save(preference, scope); }}>
            <label className="field-label">Applies to<select className="field" value={scope} onChange={(event) => setScope(event.target.value)}>
              {PURPOSES.map((purpose) => <option value={purpose} key={purpose}>{purpose === "ANY" ? "All payments" : readable(purpose)}</option>)}
            </select></label>
            <label className="field-label">Preference<select id="memory-value" aria-label="Preference" className="field" value={preference} onChange={(event) => setPreference(event.target.value as MemoryPreference)}>
              {Object.entries(PREFERENCES).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
            </select></label>
            <div><button className="button primary" disabled={saving}>Save preference</button></div>
          </form>
          <p className="muted" role="status">{saveNote}</p>
        </>}
      </section>
      <section className="panel opal stack"><h2>Verified payment history</h2>
        {context ? <dl className="review-rows">
          <div><dt>Recorded settlements · last 30 days</dt><dd>{context.successfulPayments30Days}</dd></div>
          <div><dt>Unresolved payments</dt><dd>{context.unresolvedPayments}</dd></div>
          {lastPurpose ? <div><dt>Last recorded purpose</dt><dd>{readable(lastPurpose)}</dd></div> : null}
        </dl> : <p className="muted">Payment history appears here when verified records are available.</p>}
      </section>
    </div>
  );

  if (orderId !== null) return <div className="stack">
    <div><button className="button" onClick={() => { setOrderId(null); setOrderStatus(""); }}>Back to {kind}</button></div>
    {orderStatus ? <p className="panel" role="status">{orderStatus}</p> : null}
    {receipt ? <OrderReceipt view={receipt} outcome={selected} payment={payment?.orderId === orderId || payment?.intentId === orderId ? payment : undefined} /> : null}
  </div>;

  return (
    <div className="content-grid">
      <section className="panel stack">
        {kind === "activity" ? <div className="segments justify-self-start" role="group" aria-label="Activity filter">
          {(["All", "Payments", "Requests"] as const).map((value) => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{value}</button>)}
        </div> : <h2>In-app updates</h2>}
        {filter !== "Requests" ? <>
          {status ? <p className="muted" role="status">{status}</p> : null}
          {payment && !entries.some((entry) => entry.orderId === payment.orderId) ? (
            <div className="record flex-wrap"><div><strong>{payment.name}</strong><p className="muted">Outgoing · {payment.orderId ? "Funds lock recorded" : "Intent accepted · Awaiting wallet"} · {localTime(payment.acknowledgedAt)}</p></div>
              <div className="text-right"><p className="money">{money(payment.amountUsdc, "USDC")} limit</p><button className="button mt-1" disabled={!sessionId} onClick={() => setOrderId(payment.orderId ?? payment.intentId)}>Open payment</button></div></div>
          ) : null}
          {entries.map((entry) => (
            <div className="record flex-wrap" key={`${entry.orderId}:${entry.attempt}`}>
              <div><p className="font-semibold">{entry.purpose ? readable(entry.purpose) : "Outgoing payment"}</p><p className="muted">Sent · {entry.status === "SUCCESS" ? "Settlement recorded" : "Failed attempt"} · {localTime(Number(entry.terminalSeconds))}</p></div>
              <div className="text-right"><p className="money">{money(entry.settledDebitUsdc, "USDC")}</p><button className="button mt-1" onClick={() => setOrderId(entry.orderId)}>Open receipt</button></div>
            </div>
          ))}
          {!status && entries.length === 0 && !payment ? <p className="muted">{sessionId === "" ? "Set a customer session to see your verified records." : kind === "activity" ? "No verified payments yet." : "No verified payment updates yet."}</p> : null}
          {missingAccess}
        </> : missingAccess}
        {kind === "activity" && filter !== "Payments" && sessionId ? <RequestUpdates api={api} sessionId={sessionId} onReview={onReviewRequest} onReceipt={setOrderId} /> : null}
      </section>
      <section className="panel opal stack">
        {kind === "activity" ? <h2>Find a payment</h2> : null}
        {kind === "activity" ? <form className="stack" onSubmit={lookup}>
          <label className="field-label">Order ID<input className="field identifier" placeholder="0x…" value={target} onChange={(event) => setTarget(event.target.value)} maxLength={66} /></label>
          <button type="submit" className="button" disabled={sessionId === ""}>Look up order</button>
          {orderStatus ? <p className="error-text" role="alert">{orderStatus}</p> : null}
        </form> : sessionId ? <RequestUpdates api={api} sessionId={sessionId} onReview={onReviewRequest} onReceipt={setOrderId} /> : <p className="muted">Set a customer session to see payment requests.</p>}
      </section>
    </div>
  );
}
