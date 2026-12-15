"use client";

import Link from "next/link";
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import {
  CLUSTER_PROFILES, FundingRoute, WRAPPED_SOL_MINT, atomicFromBigInt, atomicToDecimal, buildCheckoutUrl, parsePaymentLinkResolution,
  parsePreparedTransactionView, parseSubmitResponse, parseUuid, parseVerifiedReceipt,
  type AtomicAmount, type FundingQuote, type PaymentLinkResolution, type PreparedTransactionView,
  type ClientTimings, type SolanaAddress, type VerifiedReceipt,
} from "@payblo/shared/v2";
import { NetworkBadge, WalletPanel } from "./account.tsx";
import { ActionLink, StatePanel, Toolbar } from "./controls.tsx";
import { displayToken, displayUsd, explorer, ReceiptPanel } from "./presentation.tsx";
import { readBoundIntent, readBoundPayerRecovery, type BoundIntent } from "./recovery-service.ts";
import { receiptMatchesPayment } from "./payment-record.ts";
import { readFundingQuotes, type FundingOption, type FundingQuoteSet } from "./funding-intelligence.ts";
import { FundingDetails, FundingRisk, RouteTerms, fundingName, fundingRecommendation, isExecutableFundingQuote, matchesFundingReview } from "./smart-funding.tsx";
import { readCheckoutStatus, type CheckoutStatus } from "./bank-service.ts";
import type { Remittance } from "./remittance-service.ts";
import { BankProgress } from "./bank-progress.tsx";
import { measuredMs, noteInvoiceRendered, reportTimings, takeScan } from "./checkout-timings.ts";
import { RECIPIENT_REFUSALS, recipientRefusal, type RecipientRefusal } from "./recipient-refusal.ts";
import { held, intentInterval, requestInterval, requestVersion, useVersionedPoll, versionOf } from "./poll.ts";
import { api, errorMessage, ServiceError, signPreparedWire } from "./service.ts";
import { useWalletBalance } from "./wallet-balance.ts";
import { Sheet } from "./interaction.tsx";
import { useWallet } from "./wallet.tsx";
import { isExplicitWalletDecline } from "./wallet-decline.ts";
import { CheckoutSkeleton, FundingSkeleton } from "./checkout-skeleton.tsx";
import { clearFundingSnapshot, fundingKey, takeHandedOffStatus } from "./checkout-handoff.ts";

type WalletTransfer = { id: string; recipient: SolanaAddress; amountAtomic: AtomicAmount; intentId?: string };

type Draft = { createKey: string; allowSol?: boolean; intentId?: string; prepare?: { quoteId: string; key: string; route?: FundingQuote["route"] }; submittingAttempt?: string; submissionVersion?: number };
type Submission = { attempt: string; key: string; signedTransaction: string };
type PayTiming = { intentId: string; tapped: number; signed?: number; durations: ClientTimings["durations"] };
const QUOTE_ERRORS = ["QUOTE_UNAVAILABLE", "QUOTE_EXPIRED", "TRANSACTION_EXPIRED", "PREPARED_TRANSACTION_SUPERSEDED", "SPONSOR_UNAVAILABLE",
  "PRICE_PROTECTION_REJECTED", "REQUOTE_REQUIRED", "PRICE_DEVIATION_ACCEPTANCE_REQUIRED"];
const INTERRUPTED_ACTION = "The action was interrupted. Check this payment’s status before authorizing again.";
/** Inputs: reference - Merchant request reference. Returns: Authenticated payment checkout. Errors: Shown inline. */
export function Checkout({ reference }: { reference: SolanaAddress }) {
  const wallet = useWallet();
  const [preview, setPreview] = useState<CheckoutStatus | null>(null);
  const openingStatus = preview?.reference === reference && preview.cluster === wallet.cluster ? preview : null;
  return <main id="payblo-content" tabIndex={-1} className="glass-phone glass-flow glass-checkout glass-backdrop" data-backdrop="review">
    <Toolbar title="Payment request" back="/v2/home" close="/v2/home" />
    {wallet.session ? <PaymentFlow key={`${wallet.session.walletAddress}:${wallet.session.cluster}:${reference}`} reference={reference} initialStatus={openingStatus} /> : wallet.loading
      ? <CheckoutSkeleton label="Loading wallet access." />
      : <GuestInvoice reference={reference} onStatus={setPreview} />}
  </main>;
}

/** Inputs: name - Invoice label. amount - Display amount. sandbox - Whether settlement is simulated. mainnet - Whether the bound invoice is on mainnet. Returns: Checkout summary. Errors: None. */
function InvoiceSummary({ name, amount, sandbox, mainnet, reference }: { name?: string | null; amount?: string | null; sandbox: boolean; mainnet: boolean; reference?: string }) {
  // Decode-to-invoice is measured when the invoice's name and amount are on screen (FE-M6.4 performance).
  useEffect(() => { if (reference && name && amount) noteInvoiceRendered(reference); }, [reference, name, amount]);
  return <>
    <section className="glass-flow-intro">
      {mainnet && <NetworkBadge />}
      {name ? <h2>{name}</h2> : <span className="glass-skeleton glass-skeleton-title" aria-hidden="true" />}
      {amount ? <p className="glass-value">{amount}</p> : !name
        ? <span className="glass-skeleton glass-skeleton-amount" aria-hidden="true" /> : null}
      {!name && <span className="glass-visually-hidden" role="status">Reading invoice details</span>}
    </section>
    {sandbox && <p className="glass-caption">USD bank settlement · Rapyd Sandbox · No actual bank credit</p>}
  </>;
}

/** Inputs: reference - Invoice reference. Returns: Public invoice summary and wallet access. Errors: Recoverable status failures are shown inline. */
function GuestInvoice({ reference, onStatus }: { reference: SolanaAddress; onStatus: (value: CheckoutStatus) => void }) {
  const { cluster } = useWallet();
  const read = useCallback(async (signal: AbortSignal, afterVersion?: number) => {
    const status = await api(`payment-requests/by-reference/${reference}/status${held(afterVersion)}`, readCheckoutStatus, { signal });
    if (status.reference !== reference || status.cluster !== cluster) throw new Error("Invoice status binding mismatch.");
    return status;
  }, [reference, cluster]);
  const { value, error } = useVersionedPoll(reference, read, requestVersion, requestInterval, read);
  useEffect(() => { if (value) onStatus(value); }, [value, onStatus]);

  if (!value) return error
    ? <StatePanel title="Invoice unavailable">{errorMessage(error)}</StatePanel>
    : <CheckoutSkeleton />;

  return <>
    <InvoiceSummary name={value.label} amount={value.pricing ? displayUsd(value.pricing.amountMinor)
      : value.amountAtomic && `${atomicToDecimal(value.amountAtomic, value.asset.decimals)} ${value.asset.symbol}`}
      sandbox={Boolean(value.settlement)} mainnet={value.cluster === "solana-mainnet"} reference={reference} />
    {value.purpose === "REMITTANCE" ? <ActionLink href="/v2/send">Open bank remittance history</ActionLink>
      : value.state === "EXPIRED" || value.state === "CANCELLED"
      ? <StatePanel title={value.state === "EXPIRED" ? "Invoice expired" : "Invoice cancelled"}>Ask the merchant for an active invoice.</StatePanel>
      : <WalletPanel />}
  </>;
}

/**
 * Opens a transfer review from the wallet-scoped Send history.
 * Inputs: transfer - Exact recipient and USDC atomic amount. onRepeat - Starts a new review after a finalized transfer.
 * Returns: The checkout keyed to this transfer.
 * Errors: Shown by the checkout.
 */
export function WalletTransferCheckout({ transfer, onRepeat }: { transfer: WalletTransfer; onRepeat?: () => void }) {
  return <PaymentFlow key={transfer.id} transfer={transfer} onRepeat={onRepeat} />;
}

/** Inputs: remittance - An authenticated and bound sandbox remittance. Returns: The standard wallet authorization flow. Errors: Shown by checkout. */
export function RemittanceCheckout({ remittance }: { remittance: Remittance }) {
  return <PaymentFlow reference={remittance.reference} initialStatus={null} remittance={remittance} />;
}

/**
 * Reuses one authorization and verification flow for invoices and wallet transfers.
 * Inputs: reference and initialStatus - Invoice identity and optional verified preview. transfer and onRepeat - Wallet draft and repeat action.
 * Returns: Funding, signing, recovery and receipt controls for the bound payment.
 * Errors: Invalid or interrupted actions preserve the previous verified state.
 */
function PaymentFlow({ reference, transfer, onRepeat, initialStatus, remittance }:
  { reference: SolanaAddress; initialStatus: CheckoutStatus | null; remittance?: Remittance; transfer?: never; onRepeat?: never } |
  { reference?: never; initialStatus?: never; remittance?: never; transfer: WalletTransfer; onRepeat?: () => void }) {
  const wallet = useWallet();
  const session = wallet.session!;
  const path = "payment-intents";
  const storageKey = `payblo-v2:checkout:${session.cluster}:${session.walletAddress}:${reference ?? `send:${transfer.id}`}`;
  const terms = CLUSTER_PROFILES[session.cluster].settlementAssets[0]!;

  /** Inputs: value - Parsed intent. Returns: Whether it belongs to the current checkout. Errors: None. */
  const matchesIntent = useCallback((value: BoundIntent) => value.cluster === session.cluster && (transfer
    ? value.kind === "P2P" && value.recipient.source === "WALLET" && value.paymentRequest === null &&
      value.recipient.walletAddress === transfer.recipient && value.settlement.amountAtomic === transfer.amountAtomic &&
      value.settlement.mint === terms.mint && value.settlement.decimals === terms.decimals && value.settlement.symbol === terms.symbol
    : value.paymentRequest?.reference === reference && (remittance
      ? value.kind === "REMITTANCE" && value.paymentRequest?.requestId === remittance.remittanceId &&
        value.settlement.amountAtomic === remittance.amount.collectionUsdcAtomic && value.settlement.mint === terms.mint
      : value.kind !== "REMITTANCE")), [reference, session.cluster, terms, transfer, remittance]);
  const journal = useRef<Draft | null>(null);
  const pending = useRef<Submission | null>(null);
  // M6.6 D-08: quote deadlines on this device's clock, from the server's own validity window (expiresAt - createdAt)
  // measured from arrival. A phone whose clock is minutes off can still pay; Core still refuses truly expired quotes.
  const quoteDeadlines = useRef(new Map<string, number>());
  const deadlineOf = (quote: { quoteId: string; expiresAt: string | null }) =>
    quoteDeadlines.current.get(quote.quoteId) ?? (quote.expiresAt === null ? Infinity : Date.parse(quote.expiresAt));
  const autoQuoted = useRef(false);
  const lock = useRef(false);
  const timing = useRef<PayTiming | null>(null);
  const timingSent = useRef<string | null>(null);
  const reviewAt = useRef<number | undefined>(undefined);
  const scanToReview = useRef<number | undefined>(undefined);
  const [chosenId, setChosenId] = useState("");
  const [borrowId, setBorrowId] = useState<string | null>(null);
  const [action, setAction] = useState<"retry" | "refresh" | null>(null);
  const [verifySubmission, setVerifySubmission] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);
  const [reload, setReload] = useState(0);
  const [resolution, setResolution] = useState<PaymentLinkResolution | null>(null);
  const [invoice, setInvoice] = useState<CheckoutStatus | null>(initialStatus ?? null);
  const [journalReady, setJournalReady] = useState(false);
  const recoveredTransferId = transfer?.intentId;
  const [intentId, setIntentId] = useState<string | null>(recoveredTransferId ?? null);
  const [intentSnapshot, setIntentSnapshot] = useState<BoundIntent | null>(null);
  const [quotes, setQuotes] = useState<FundingQuoteSet | null>(null);
  const [prepared, setPrepared] = useState<PreparedTransactionView | null>(null);
  const [receipt, setReceipt] = useState<VerifiedReceipt | null>(null);
  const [notice, setNotice] = useState("");
  const [refusal, setRefusal] = useState<RecipientRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  // M6.7-B: Core cancelled the declined payment and reopened the invoice; shown until the customer pays again.
  const [declined, setDeclined] = useState(false);
  const [check, setCheck] = useState(0);
  const read = useCallback(async (signal: AbortSignal, afterVersion?: number) => {
    const value = await api(`${path}/${intentId}${held(afterVersion)}`, readBoundIntent, { signal });
    if (value.intentId !== intentId || !matchesIntent(value)) {
      throw new Error("Payment binding mismatch");
    }
    return value;
  }, [intentId, matchesIntent]);
  const readIntent = useCallback((signal: AbortSignal) => {
    void check;
    return read(signal);
  }, [read, check]);
  const holdIntent = useCallback((signal: AbortSignal, afterVersion: number) => {
    void check;
    return read(signal, afterVersion);
  }, [read, check]);
  const poll = useVersionedPoll(intentId, readIntent, versionOf, intentInterval, holdIntent);
  const intent = poll.value && (!intentSnapshot || poll.value.version >= intentSnapshot.version) ? poll.value : intentSnapshot;

  const readInvoice = useCallback(async (signal: AbortSignal, afterVersion?: number) => {
    if (!reference) throw new Error("A wallet transfer has no invoice.");
    const status = await api(`payment-requests/by-reference/${reference}/status${held(afterVersion)}`, readCheckoutStatus, { signal });
    if (status.reference !== reference || status.cluster !== session.cluster) throw new Error("Invoice status binding mismatch.");
    return status;
  }, [reference, session.cluster]);
  // One held read per viewer: the payment's own status while it is open, the invoice's settlement after it.
  const intentOpen = intentId !== null && (!intent || Number.isFinite(intentInterval(intent)));
  const statusPoll = useVersionedPoll(invoice ? reference ?? null : null, readInvoice, requestVersion, requestInterval,
    intentOpen ? undefined : readInvoice);
  const status = statusPoll.value && statusPoll.value.statusVersion >= (invoice?.statusVersion ?? 0) ? statusPoll.value : invoice;
  const settlement = status?.settlement;
  const invalidateSession = wallet.invalidateSession;
  const balanceKey = fundingKey(session.cluster, session.walletAddress);

  useEffect(() => {
    const controller = new AbortController();
    let canPersist = true;
    try {
      const prior = JSON.parse(localStorage.getItem(storageKey) ?? "null") as Draft | null;
      if (prior && recoveredTransferId && prior.intentId !== recoveredTransferId) throw new Error("Payment binding mismatch.");
      if (prior) {
        parseUuid(prior.createKey, "action");
        if (prior.prepare) {
          parseUuid(prior.prepare.quoteId, "quote");
          parseUuid(prior.prepare.key, "prepare");
          if (prior.prepare.route && !Object.values(FundingRoute).includes(prior.prepare.route)) throw new Error("Invalid journal route.");
        }
        if (prior.submittingAttempt) parseUuid(prior.submittingAttempt, "submission");
        journal.current = prior;
        setVerifySubmission(Boolean(prior.submittingAttempt));
        if (prior.intentId) setIntentId(parseUuid(prior.intentId, "intent"));
      }
      if (!prior && recoveredTransferId) {
        journal.current = { createKey: crypto.randomUUID(), intentId: recoveredTransferId };
      }
      setJournalReady(true);
    } catch {
      canPersist = false;
      journal.current = null;
      setJournalReady(false);
      setNotice("Local recovery storage is unavailable. You can check the original payment here.");
    }
    const signal = controller.signal;
    // Independent reads run together (UX-PERF-01 C1) and are evaluated in their original order: the invoice status
    // (reused from the code lookup when it just happened), the payer's recovery lookup, and the link terms.
    if (!reference) return;
    const handed = takeHandedOffStatus(reference, session.cluster);
    const statusRead = handed ? Promise.resolve(handed) : readInvoice(signal);
    const recoveryRead = journal.current?.intentId ? Promise.resolve(null)
      : api(`${path}/by-reference/${reference}`, readBoundPayerRecovery, { signal }).catch((cause: unknown) => {
        if (cause instanceof ServiceError && cause.code === "NOT_FOUND") return null;
        throw cause;
      });
    const linkRead = remittance || journal.current?.intentId || handed && handed.state !== "OPEN" ? null
      : api("payment-links/resolve", parsePaymentLinkResolution, {
        method: "POST", body: { url: buildCheckoutUrl(location.origin, reference) }, signal,
      });
    // Only consumed when the invoice is open; otherwise its result (or refusal) is ignored.
    recoveryRead.catch(() => undefined);
    linkRead?.catch(() => undefined);
    void statusRead.then(async (status) => {
      if (signal.aborted) return;
      setInvoice((prior) => prior && prior.statusVersion > status.statusVersion ? prior : status);
      if (!journal.current?.intentId) {
        const recovered = await recoveryRead;
        if (signal.aborted) return;
        // M6.7-B: an intent the payer cancelled (Core cancels only when nothing can land) on an invoice Core reports open
        // and safe to collect is finished; a new attempt starts from a new intent instead of resuming it.
        const finished = recovered?.intent.state === "CANCELLED" && status.state === "OPEN" && status.safeToCollectAnother;
        if (recovered && !finished) {
          const value = recovered.intent;
          if (recovered.reference !== reference || !matchesIntent(value) || value.settlement.amountAtomic !== status.amountAtomic) {
            throw new Error("Recovered payment binding mismatch.");
          }
          const draft = { ...journal.current, createKey: journal.current?.createKey ?? crypto.randomUUID(), intentId: value.intentId };
          if (canPersist) {
            try { localStorage.setItem(storageKey, JSON.stringify(draft)); }
            catch { setJournalReady(false); }
          }
          journal.current = draft;
          setIntentId(value.intentId);
          setIntentSnapshot(value);
          if (recovered.receipt && receiptMatchesPayment(recovered.receipt, value)) setReceipt(recovered.receipt);
          if (value.nextAction === "SIGN_AND_SUBMIT" && value.currentAttempt?.independentlyBroadcastable && !draft.prepare) {
            setNotice("A payment was prepared in another browser. Check its status before attempting another payment.");
          }
        }
      }
      if (status.state !== "OPEN" || journal.current?.intentId || !linkRead) return;
      const value = await linkRead;
      if (value.request?.reference !== reference || value.cluster !== session.cluster || value.amountEditable ||
          value.amountAtomic === null || value.amountAtomic !== status.amountAtomic) {
        throw new Error("This invoice does not have fixed settlement terms on this network.");
      }
      if (String(value.request.purpose) === "REMITTANCE") {
        setNotice("Open this remittance from your bank delivery history.");
        return;
      }
      if (!signal.aborted) setResolution(value);
    }).catch((cause: unknown) => {
      if (signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else if (!journal.current?.intentId) setNotice(errorMessage(cause));
    });
    return () => controller.abort();
  }, [reference, recoveredTransferId, session.cluster, storageKey, readInvoice, matchesIntent, remittance, reload, invalidateSession]);

  useEffect(() => {
    if (poll.value && (!intentSnapshot || poll.value.version > intentSnapshot.version)) setIntentSnapshot(poll.value);
    if (poll.error instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(poll.error.code)) invalidateSession();
    if (!poll.value || !journal.current?.submittingAttempt ||
        poll.value.version < (journal.current.submissionVersion ?? 0)) return;
    const attempt = poll.value.currentAttempt;
    const same = attempt?.attemptId === journal.current.submittingAttempt;
    if (same && !attempt?.signature && poll.value.nextAction === "SIGN_AND_SUBMIT") return;
    pending.current = null;
    const { submittingAttempt: _completed, submissionVersion: _version, ...draft } = journal.current;
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
      journal.current = draft;
      setVerifySubmission(false);
    } catch { /* Keep the conservative recovery marker if storage becomes unavailable. */ }
  }, [poll.value, poll.error, intentSnapshot, storageKey, invalidateSession]);

  useEffect(() => {
    if (!intent?.receiptId || !["CONFIRMED", "FINALIZED"].includes(intent.state)) return;
    const controller = new AbortController();
    void api(`${path}/${intent.intentId}/receipt`, parseVerifiedReceipt, { signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return;
      if (!receiptMatchesPayment(value, intent)) throw new Error("Receipt does not match this payment.");
      setReceipt(value);
    }).catch(() => { if (!controller.signal.aborted) setNotice("Receipt could not be read. Refresh to check it again."); });
    return () => controller.abort();
  }, [intent?.receiptId, intent?.intentId, intent?.state, intent?.currentAttempt?.attemptId, intent?.currentAttempt?.signature, reference, check]);

  /** Inputs: draft - Ownership-scoped actions and identifiers. Returns: Nothing. Errors: Storage errors stop payment actions. */
  function save(draft: Draft) {
    localStorage.setItem(storageKey, JSON.stringify(draft));
    journal.current = draft;
  }

  /** Inputs: work - Explicit UI action. Returns: Nothing. Errors: Preserve last known status on failure. */
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (!transfer) { await work(); return; }
      if (!navigator.locks) throw new ServiceError("INVALID_STATE", "This browser cannot coordinate transfer recovery across tabs.");
      await navigator.locks.request(storageKey, { ifAvailable: true }, async (lease) => {
        if (!lease) throw new ServiceError("INVALID_STATE", "This transfer is open in another tab.");
        const prior = JSON.parse(localStorage.getItem(storageKey) ?? "null") as Draft | null;
        if (prior && (prior.intentId !== journal.current?.intentId || prior.submittingAttempt !== journal.current?.submittingAttempt)) {
          if (prior.intentId) parseUuid(prior.intentId, "intent");
          if (prior.submittingAttempt) parseUuid(prior.submittingAttempt, "attempt");
          journal.current = prior;
          setIntentId(prior.intentId ?? null);
          setVerifySubmission(Boolean(prior.submittingAttempt));
          setCheck((count) => count + 1);
          throw new ServiceError("INVALID_STATE", "This transfer changed in another tab. Check the current status.");
        }
        await work();
      });
    } catch (cause) {
      if (cause instanceof ServiceError && (RECIPIENT_REFUSALS as readonly string[]).includes(cause.code) && !intentId) {
        // Terminal for this recipient: no skeleton, no funding action, one clear reason (FE-M6.4 §7).
        setRefusal(cause.code as RecipientRefusal);
        setQuotes(null);
        setPrepared(null);
      } else if (cause instanceof ServiceError) {
        if (["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
        if (QUOTE_ERRORS.includes(cause.code)) { setAction("refresh"); setPrepared(null); setQuotes(null); }
        if (["SIGNING_INTERRUPTED", "WALLET_RESULT", "TRANSACTION_MISMATCH"].includes(cause.code)) setAction("retry");
        if (["REQUEST_IN_PROGRESS", "REQUEST_ALREADY_PAID", "DUPLICATE_PAYMENT", "OUTCOME_PENDING"].includes(cause.code)) {
          setQuotes(null);
          setPrepared(null);
          setCheck((count) => count + 1);
        }
        setNotice(cause.code === "SPONSOR_UNAVAILABLE"
          ? "Payblo fee coverage is unavailable. Request fresh funding options and approve the new terms."
          : cause.code === "SIGNING_DECLINED" ? "" : cause.message);
        if (cause.code === "SPONSOR_UNAVAILABLE") { setPrepared(null); setQuotes(null); }
      } else setNotice(INTERRUPTED_ACTION);
    } finally { lock.current = false; setBusy(false); setAuthorizing(false); }
  }

  /** Inputs: None. Returns: Latest payer-owned intent. Errors: Network, session or binding failures. */
  async function refresh() {
    const value = await read(AbortSignal.timeout(20_000));
    if (intent && value.version < intent.version) throw new Error("Stale payment state");
    setIntentSnapshot(value);
    return value;
  }

  /** Inputs: None. Returns: Nothing. Errors: No new attempt is offered while a payment needs verification. */
  async function funding() {
    if (pending.current || journal.current?.submittingAttempt) throw new Error("Pending submission");
    let value = intentId ? await refresh() : null;
    if (value === null) {
      if (!transfer) {
        if (!remittance && !resolution?.request) return;
        const latest = await readInvoice(AbortSignal.timeout(20_000));
        setInvoice(latest);
        if (latest.state !== "OPEN" || !latest.safeToCollectAnother) return;
      }
      const draft = journal.current ?? { createKey: transfer?.id ?? crypto.randomUUID(), allowSol: session.cluster === "solana-mainnet" };
      save(draft);
      value = await api(path, readBoundIntent, { method: "POST", key: draft.createKey, body: {
        cluster: session.cluster, kind: remittance ? "REMITTANCE" : resolution?.request?.purpose === "MERCHANT" ? "MERCHANT" : "P2P",
        ...(transfer ? { recipient: { type: "WALLET", walletAddress: transfer.recipient },
          recipientAmount: { kind: "TOKEN", mint: terms.mint, amountAtomic: transfer.amountAtomic } }
          : { recipient: { type: "PAYMENT_REQUEST", reference } }),
        ...(draft.allowSol ? { fundingPreferences: { eligibleFundingMints: [WRAPPED_SOL_MINT], preferredFundingMint: null,
          allowConversion: true, maxSlippageBps: 50 } } : {}),
      } });
      if (!matchesIntent(value) || !transfer && !remittance && (!resolution || value.recipient.walletAddress !== resolution.recipientWallet ||
          value.settlement.amountAtomic !== resolution.amountAtomic || value.settlement.mint !== resolution.asset.mint)) {
        throw new Error("Payment terms mismatch");
      }
      save({ ...draft, intentId: value.intentId });
      setIntentId(value.intentId);
      setIntentSnapshot(value);
    }
    if (value.nextAction !== "GET_QUOTES" && value.nextAction !== "PREPARE" &&
        !(value.nextAction === "SIGN_AND_SUBMIT" && !value.currentAttempt?.independentlyBroadcastable)) return;
    const options = await api(`${path}/${value.intentId}/quotes`, readFundingQuotes, { method: "POST" });
    if (options.intentId !== value.intentId || options.quotes.some((quote) => quote.cluster !== value?.cluster ||
        quote.settlement.mint !== value?.settlement.mint || quote.settlement.amountAtomic !== value?.settlement.amountAtomic ||
        quote.settlement.decimals !== value?.settlement.decimals || quote.settlement.symbol !== value?.settlement.symbol)) {
      throw new Error("Funding terms mismatch");
    }
    setPrepared(null);
    setAction(null);
    setChosenId("");
    setBorrowId(null);
    const arrived = Date.now();
    quoteDeadlines.current = new Map(options.quotes.flatMap((quote) => quote.expiresAt === null ? []
      : [[quote.quoteId, arrived + Date.parse(quote.expiresAt) - Date.parse(quote.createdAt)] as [string, number]]));
    setQuotes(options);
  }

  /** Inputs: option - Quoted route, or null to recover. Returns: Nothing. Errors: Invalid or replaced attempts fail closed. */
  async function prepare(option: FundingOption | null) {
    const value = await refresh();
    if (!journal.current || pending.current || journal.current.submittingAttempt) throw new Error("Payment needs status verification");
    let action = journal.current.prepare;
    if (option) {
      if (value.nextAction !== "PREPARE" && !(value.nextAction === "SIGN_AND_SUBMIT" && !value.currentAttempt?.independentlyBroadcastable && !pending.current)) return;
      if (option.expiresAt && deadlineOf(option) <= Date.now()) {
        throw new ServiceError("QUOTE_EXPIRED", "This quote expired. Refresh the quote before paying.");
      }
      if (!isExecutableFundingQuote(option, deadlineOf(option)) || option.route === "JUPITER_LEND_BORROW" && borrowId !== option.quoteId) return;
      action = { quoteId: option.quoteId, route: option.route, key: action?.quoteId === option.quoteId ? action.key : crypto.randomUUID() };
      save({ ...journal.current, prepare: action });
    } else if (value.nextAction !== "SIGN_AND_SUBMIT" || !action) return;
    if (!action) return;
    const result = await api(`${path}/${value.intentId}/prepare`, (data) => parsePreparedTransactionView(data, session.walletAddress),
      { method: "POST", key: action.key, body: { quoteId: action.quoteId, payerWallet: session.walletAddress } });
    if (result.intentId !== value.intentId || result.cluster !== value.cluster || result.quoteId !== action.quoteId ||
        (!option && result.preparedTransactionId !== value.currentAttempt?.attemptId) ||
        result.review.recipientWallet !== value.recipient.walletAddress || result.review.recipientTokenAccount !== value.recipient.tokenAccount ||
        result.review.settlement.amountAtomic !== value.settlement.amountAtomic || result.review.settlement.mint !== value.settlement.mint ||
        result.terms.route !== (action.route ?? "DIRECT") ||
        (result.terms.route !== "DIRECT" && (result.cluster !== "solana-mainnet" || result.feePayer.role !== "CUSTOMER")) ||
        (option && !matchesFundingReview(option, result)) ||
        ![value.reference, ...value.externalReferences].every((item) => result.review.references.includes(item))) {
      throw new Error("Prepared payment terms mismatch");
    }
    setPrepared(result);
    const latest = await refresh();
    return latest.nextAction === "SIGN_AND_SUBMIT" && latest.currentAttempt?.attemptId === result.preparedTransactionId ? result : null;
  }

  /** Inputs: submission - Same signed bytes and action key on retry. Returns: Nothing. Errors: Polling remains active. */
  async function submit(submission: Submission) {
    try {
      const value = await api(`${path}/${intentId}/submit`, parseSubmitResponse, { method: "POST", key: submission.key,
        body: { preparedTransactionId: submission.attempt, signedTransaction: submission.signedTransaction } });
      if (value.intentId !== intentId || value.preparedTransactionId !== submission.attempt) throw new Error("Invalid submission response");
      if (timing.current?.intentId === intentId) {
        const duration = measuredMs(timing.current.signed);
        timing.current.durations.SIGNED_TO_SUBMIT_RESPONSE_MS = duration;
        if (timingSent.current === intentId && intentId) reportTimings(intentId, { SIGNED_TO_SUBMIT_RESPONSE_MS: duration });
      }
      pending.current = null;
      setPrepared(null);
      setQuotes(null);
    } catch (cause) {
      if (cause instanceof ServiceError && ["SPONSOR_UNAVAILABLE", "TRANSACTION_EXPIRED", "PREPARED_TRANSACTION_SUPERSEDED",
        "TRANSACTION_MISMATCH", "SIGNER_MISMATCH"].includes(cause.code)) {
        pending.current = null;
        if (journal.current) {
          const { submittingAttempt: _rejected, submissionVersion: _version, ...draft } = journal.current;
          save(draft);
          setVerifySubmission(false);
        }
      }
      setCheck((count) => count + 1);
      if (cause instanceof ServiceError && cause.code === "RPC_UNAVAILABLE") {
        throw new ServiceError(cause.code, "Solana verification was temporarily unavailable. Check status or retry the same submission.", cause.retryAfterSeconds);
      }
      throw cause;
    }
    setCheck((count) => count + 1);
  }

  /**
   * M6.7-B: forget a finished (cancelled) intent so the next Pay starts a new one. Never while a signed submission is
   * recorded on this device. Inputs: None. Returns: Nothing. Errors: Storage failure (propagated).
   */
  function startOver() {
    if (pending.current || journal.current?.submittingAttempt) return;
    save({ createKey: crypto.randomUUID(), ...(journal.current?.allowSol === undefined ? {} : { allowSol: journal.current.allowSol }) });
    setIntentId(null);
    setIntentSnapshot(null);
    setPrepared(null);
    setQuotes(null);
    setAction(null);
    setReceipt(null);
    setVerifySubmission(false);
    // Fresh funding options load on their own (creating an intent and quotes reserves nothing; only Pay does).
    autoQuoted.current = false;
    setReload((count) => count + 1);
  }

  /**
   * M6.7-B §B: after an explicit wallet decline, asks Core to cancel this payer's intent. Core alone decides: it releases
   * the invoice only when no attempt can land (a Payblo-paid attempt Payblo never co-signed, or none), and refuses
   * (OUTCOME_PENDING, INVALID_STATE) for anything that could still be sent. Nothing is released on this device's word.
   * Inputs: id - The intent whose approval was declined. Returns: Never. Errors: Always a ServiceError describing the outcome.
   */
  async function releaseAfterDecline(id: string): Promise<never> {
    let cancelled: BoundIntent | null = null;
    let refusal: unknown = null;
    try {
      cancelled = await api(`${path}/${id}/cancel`, readBoundIntent, { method: "POST", key: crypto.randomUUID() });
    } catch (cause) { refusal = cause; }
    if (cancelled && cancelled.intentId === id && cancelled.state === "CANCELLED" && matchesIntent(cancelled)) {
      startOver();
      setDeclined(true);
      throw new ServiceError("SIGNING_DECLINED", "You declined in your wallet. Nothing was sent, and the invoice is open again.");
    }
    setCheck((count) => count + 1);
    if (refusal instanceof ServiceError && refusal.code === "OUTCOME_PENDING") {
      throw new ServiceError("SIGNING_DECLINED_PENDING", "You declined in your wallet. Your wallet may still be able to send an earlier approval, so the invoice reopens once Payblo proves it cannot.");
    }
    throw new ServiceError("SIGNING_DECLINED_UNCONFIRMED", "You declined in your wallet. Nothing was sent by Payblo. Check status before paying again.");
  }

  /** Inputs: None. Returns: Nothing. Errors: Wallet does not return the exact prepared message or server terms changed. */
  async function authorize(option: FundingQuote | null) {
    const value = await refresh();
    if (pending.current) {
      if (value.nextAction === "SIGN_AND_SUBMIT" && value.currentAttempt?.attemptId === pending.current.attempt) await submit(pending.current);
      return;
    }
    if (journal.current?.submittingAttempt) return;
    const exactReview = prepared && value.nextAction === "SIGN_AND_SUBMIT" &&
      value.currentAttempt?.attemptId === prepared.preparedTransactionId ? prepared : null;
    if (!exactReview && option?.route !== "DIRECT") {
      if (option || journal.current?.prepare) await prepare(option);
      return;
    }
    const review = exactReview ?? await prepare(option);
    if (!review) return;
    try {
      setAuthorizing(true);
      const signingStarted = performance.now();
      const signed = await signPreparedWire(review.transaction, review.messageSha256, review.signers.length, wallet.sign);
      const signedAt = performance.now();
      setAuthorizing(false);
      if (timing.current?.intentId === value.intentId) {
        timing.current.signed = signedAt;
        timing.current.durations.WALLET_SIGNING_MS = measuredMs(signingStarted, signedAt);
      }
      const submission = { attempt: review.preparedTransactionId, key: crypto.randomUUID(),
        signedTransaction: btoa(String.fromCharCode(...signed)) };
      if (!journal.current) throw new Error("Missing payment journal");
      save({ ...journal.current, submittingAttempt: submission.attempt, submissionVersion: review.intentVersion });
      pending.current = submission;
      setVerifySubmission(true);
      await submit(submission);
    } catch (cause) {
      if (!(cause instanceof ServiceError) && !pending.current) {
        // M6.7-B: an explicit decline on a merchant invoice asks Core to reopen the invoice now (Core decides).
        if (isExplicitWalletDecline(cause) && reference && !remittance && !transfer) await releaseAfterDecline(review.intentId);
        // M6.6 D-06: signing failed before a signed transaction existed, so nothing can have been sent.
        throw new ServiceError("SIGNING_INTERRUPTED", "The wallet did not approve this payment. Nothing was sent. Tap Pay to try again.");
      }
      throw cause;
    }
  }

  const active = prepared && intent?.nextAction === "SIGN_AND_SUBMIT" &&
    intent.currentAttempt?.attemptId === prepared.preparedTransactionId ? prepared : null;
  const state = intent?.state;
  const visibleReceipt = (status || transfer) && receipt?.status === "ACTIVE" && receipt.receiptId === intent?.receiptId &&
    ((state === "FINALIZED" && intent.complete && receipt.complete && receipt.commitment === "finalized") ||
      (state === "CONFIRMED" && !receipt.complete)) ? receipt : null;
  const successful = visibleReceipt?.complete === true;
  const choices = (quotes?.quotes ?? []).filter((quote) => isExecutableFundingQuote(quote, deadlineOf(quote)));
  const regular = choices.filter((item) => item.route !== "JUPITER_LEND_BORROW");
  const loans = choices.filter((item) => item.route === "JUPITER_LEND_BORROW");
  const recommended = quotes && fundingRecommendation(quotes, choices);
  const choice = loans.find((item) => item.quoteId === borrowId) ??
    regular.find((item) => item.quoteId === chosenId) ?? recommended ?? regular[0] ?? null;
  const mayPrepare = intent?.nextAction === "PREPARE" ||
    (intent?.nextAction === "SIGN_AND_SUBMIT" && !intent.currentAttempt?.independentlyBroadcastable);
  const launchable = intent?.nextAction === "SIGN_AND_SUBMIT" || mayPrepare;
  // M6.7-B: a cancelled intent (Core cancels only when nothing can land) on an invoice that is open and safe to collect.
  const restartable = Boolean(reference && !remittance && !transfer && state === "CANCELLED" && status?.state === "OPEN" &&
    status.safeToCollectAnother && !verifySubmission && !journal.current?.submittingAttempt);
  const unresolved = verifySubmission || state === "PROCESSING" || state === "CONFIRMED" || state === "REQUIRES_REVIEW";
  const invoiceOpen = transfer ? true : status?.state === "OPEN" && (!status.expiresAt || Date.parse(status.expiresAt) > Date.now());
  const mayContinue = transfer || status?.safeToCollectAnother || intent?.nextAction === "SIGN_AND_SUBMIT";
  const mayQuote = Boolean(journalReady && !refusal && !unresolved && invoiceOpen && mayContinue && (!intentId ? resolution || transfer || remittance
    : intent?.nextAction === "GET_QUOTES" || mayPrepare));
  // M6.6 D-07: the direct quote says the wallet cannot cover the payment; show the shortfall instead of an empty card.
  const shortfall = quotes && choices.length === 0 && !active
    ? quotes.quotes.find((quote) => quote.route === "DIRECT" && quote.unavailableReason === "INSUFFICIENT_BALANCE") ?? null : null;
  const mayPay = journalReady && !unresolved && invoiceOpen && mayContinue && launchable && (active || choice && mayPrepare);
  const name = remittance?.recipient.displayName ?? status?.label ?? resolution?.label ?? intent?.recipient.displayName;
  const amount = status?.pricing ? displayUsd(status.pricing.amountMinor)
    : intent ? displayToken(intent.settlement)
    : status?.amountAtomic && `${atomicToDecimal(status.amountAtomic, status.asset.decimals)} ${status.asset.symbol}`;
  const debit = active?.review.customerDebit ?? (choice?.customerDebit.amountAtomic
    ? { ...choice.customerDebit, amountAtomic: choice.customerDebit.amountAtomic } : null);
  const feePayer = visibleReceipt?.feePayer.role ?? active?.review.feePayer.role ?? choice?.fees?.feePayer;
  const fundingAsset = debit ?? choice?.customerDebit ?? quotes?.quotes.find((quote) => quote.route === "DIRECT")?.customerDebit;
  // Start the display-only balance read alongside funding, then keep it enabled through payment actions.
  const balance = useWalletBalance(session, {
    enabled: Boolean(quotes || active || (journalReady && !refusal && !unresolved && invoiceOpen && mayContinue)),
    onSessionEnded: invalidateSession,
  });
  const balances = balance.state.kind === "available" || balance.state.kind === "zero" ? balance.state.raw : null;

  const fundingBalance = balances?.tokens.find((token) => token.mint === fundingAsset?.mint && token.decimals === fundingAsset.decimals);
  const fee = feePayer === "PAYBLO" ? "Covered by Payblo" : "Paid by you";
  const feeLamports = active?.review.customerNetworkFeeLamports ?? (choice?.fees
    ? atomicFromBigInt(BigInt(choice.fees.lamportLiabilities.signatureFeeLamports) + BigInt(choice.fees.lamportLiabilities.priorityFeeLamports))
    : null);
  // The funding panel's place is held from the first render of an open invoice until quotes arrive, so the panel
  // never pushes the details and actions down when it appears (UX-PERF-01 D3).
  const awaitingFunding = !refusal && !quotes && !active && !unresolved && !successful && invoiceOpen &&
    (mayQuote || (!intentId && !resolution && !remittance && !notice));
  // Keep the same stage through finality. Opening the receipt is an explicit layout change.
  const stage = useNonShrinkingHeight(!showReceipt && (invoiceOpen || unresolved || successful));
  // The status content inside the stage holds its own height too, so the record link and actions after it never move
  // up while the payment advances (measured CLS source in FE-M6.3: "Open payment record", 0.162).
  const statusArea = useNonShrinkingHeight(!showReceipt && (invoiceOpen || unresolved || successful));
  const feeLabel = !successful && feePayer === "CUSTOMER" && feeLamports
    ? `${fee} · ${atomicToDecimal(feeLamports, 9)} SOL` : fee;

  // A completed payment or a closed invoice makes the balance snapshot stale.
  useEffect(() => {
    if (successful || (status && status.state !== "OPEN")) clearFundingSnapshot(balanceKey);
  }, [successful, status, balanceKey]);

  /** Inputs: None. Returns: Starts the initial quote read. Errors: Shown inline by the action handler. */
  const loadInitialFunding = useEffectEvent(() => {
    autoQuoted.current = true;
    void run(funding);
  });

  useEffect(() => {
    if (autoQuoted.current || !mayQuote || busy || quotes || intent?.nextAction === "SIGN_AND_SUBMIT" || journal.current?.prepare) return;
    loadInitialFunding();
  }, [mayQuote, busy, quotes, intent?.nextAction]);

  useEffect(() => {
    if (!quotes || active || unresolved) return;
    const expiresAt = Math.min(...quotes.quotes.flatMap((item) => item.expiresAt === null ? [] : [deadlineOf(item)]));
    if (!Number.isFinite(expiresAt)) return;
    const timer = setTimeout(() => {
      setQuotes(null);
      setBorrowId(null);
      setAction("refresh");
      setNotice("A funding quote expired. Refresh the quotes before paying.");
    }, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [quotes, active, unresolved]);

  useEffect(() => {
    if (!mayPay || reviewAt.current !== undefined) return;
    reviewAt.current = performance.now();
    if (reference) scanToReview.current = measuredMs(takeScan(reference), reviewAt.current);
  }, [mayPay, reference]);

  useEffect(() => {
    if (!visibleReceipt || !timing.current || timing.current.intentId !== visibleReceipt.intentId ||
        timingSent.current === visibleReceipt.intentId) return;
    const frame = requestAnimationFrame(() => {
      if (timing.current?.intentId !== visibleReceipt.intentId) return;
      timingSent.current = visibleReceipt.intentId;
      reportTimings(visibleReceipt.intentId, {
        ...timing.current.durations, PAY_TAP_TO_RECEIPT_MS: measuredMs(timing.current.tapped),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [visibleReceipt]);

  /** Inputs: None. Returns: Nothing. Errors: Authorization remains bound to the selected quote or recorded attempt. */
  function pay() {
    if (!intentId || !mayPay || lock.current) return;
    setDeclined(false);
    const tapped = performance.now();
    timing.current = { intentId, tapped, durations: {
      SCAN_TO_REVIEW_MS: scanToReview.current, REVIEW_TO_PAY_TAP_MS: measuredMs(reviewAt.current, tapped),
    } };
    void run(() => authorize(choice));
  }

  return <>
    {transfer && <dl className="glass-details glass-transfer-summary">
      <div><dt>Recipient receives</dt><dd>{atomicToDecimal(transfer.amountAtomic, terms.decimals)} {terms.symbol}</dd></div>
      <div><dt>Recipient wallet</dt><dd className="glass-address">{transfer.recipient}</dd></div>
    </dl>}
    {!transfer && <InvoiceSummary name={name ?? (notice ? "Payment request" : null)} amount={amount}
      sandbox={Boolean(settlement) || Boolean(remittance)} mainnet={session.cluster === "solana-mainnet"} reference={reference} />}
    {/* The record link has a reserved line above the changing status, so it never moves (measured FE-M6.3 CLS source). */}
    {(intentId || invoiceOpen) && <p className="glass-record-slot">
      {intentId && <Link className="glass-underlined" href={`/v2/activity?intent=${intentId}`} aria-label="Open payment record">Payment record</Link>}
    </p>}
    <div className="glass-stage" ref={stage.ref} style={stage.style}>
    <div className="glass-stage-status" ref={statusArea.ref} style={statusArea.style}
      data-settlement={settlement || remittance ? "bank" : undefined} data-open={invoiceOpen || unresolved ? "true" : undefined}>
    {successful && <div role="status"><h2 className="glass-confirmation-title">{settlement ? "Crypto payment verified" : "Payment successful"}</h2></div>}
    {!successful && !unresolved && (mayPay || quotes) && !shortfall && <section className="glass-panel glass-stack glass-funding-reserve">
      <h3>Funding method</h3>
      {(active || choice) && <p className="glass-funding-name">{fundingName(active?.terms.route ?? choice!.route)}</p>}
      {recommended && !active && choice?.quoteId === recommended.quoteId && <p className="glass-caption">{quotes?.recommendation.explanation}</p>}
      {!active && regular.length + loans.length > 1 && <Sheet trigger="Change funding method" title="Funding methods" disabled={busy}>
        <div className="glass-stack" role="group" aria-label="Available funding methods">
          {regular.map((option) => <button type="button" key={option.quoteId} className="glass-funding-option"
            aria-pressed={choice?.quoteId === option.quoteId}
            onClick={(event) => {
              setChosenId(option.quoteId); setBorrowId(null); setPrepared(null);
              event.currentTarget.closest("dialog")?.close();
            }}><span>{fundingName(option.route)}{recommended?.quoteId === option.quoteId && <small>Suggested</small>}</span>
            <span>{displayToken({ ...option.customerDebit, amountAtomic: option.customerDebit.amountAtomic! })}</span></button>)}
          {loans.map((loan) => <details key={loan.quoteId} className="glass-payment-details">
            <summary>{fundingName(loan.route)}{borrowId === loan.quoteId ? " · Selected" : ""}</summary>
            <RouteTerms quote={loan} walletTransfer={Boolean(transfer)} />
            {quotes && <FundingRisk quotes={quotes} quoteId={loan.quoteId} />}
            <button type="button" className="glass-action glass-secondary" disabled={busy || borrowId === loan.quoteId}
              onClick={(event) => {
                setBorrowId(loan.quoteId); setPrepared(null);
                event.currentTarget.closest("dialog")?.close();
              }}>Choose borrow to pay</button>
          </details>)}
        </div>
      </Sheet>}
      <dl className="glass-details">
        {/* Always laid out while there is a debit: the display-only balance arrives later into its slot. */}
        {debit && <div><dt>Wallet balance</dt><dd>{debit.symbol === "SOL" && balances ? `${atomicToDecimal(balances.solLamports, 9)} SOL`
          : fundingBalance ? displayToken(fundingBalance) : balance.state.kind === "unavailable" && !balance.state.retrying
            ? <button type="button" className="glass-underlined" onClick={balance.refresh}>Unavailable · check again</button> : <PendingValue />}</dd></div>}
        {debit && <div><dt>Exact debit</dt><dd>{displayToken(debit)}</dd></div>}
        {feePayer && <div><dt>Network fee</dt><dd>{feeLabel}</dd></div>}
      </dl>
      {active && active.terms.route !== "DIRECT" && <RouteTerms prepared={active} walletTransfer={Boolean(transfer)} />}
      {!active && choice?.route === "JUPITER_V2_EXACT_IN" && <LazyDetails summary="Conversion and fees">
        <RouteTerms quote={choice} walletTransfer={Boolean(transfer)} />
      </LazyDetails>}
      {!active && loans.length > 0 && regular.length + loans.length === 1 && <LazyDetails summary="Borrowing terms and risk">
        <RouteTerms quote={loans[0]} walletTransfer={Boolean(transfer)} />
        {quotes && <FundingRisk quotes={quotes} quoteId={loans[0]!.quoteId} />}
        <button type="button" className="glass-action glass-secondary" disabled={busy || Boolean(borrowId)}
          onClick={() => setBorrowId(loans[0]!.quoteId)}>Choose borrow to pay</button>
      </LazyDetails> }
      {mayPay && !wallet.attached && <WalletPanel />}
      {mayPay && <button className="glass-action glass-primary" type="button" disabled={busy || !wallet.attached}
        onClick={pay}>{authorizing ? "Awaiting wallet approval…" : busy ? "Preparing…" : active && active.terms.route !== "DIRECT" ? "Authorize payment"
          : !active && choice?.route !== "DIRECT" ? "Review payment" : transfer ? "Send USDC" : remittance ? "Authorize sandbox funding" : "Pay"}</button>}
    </section>}
    {settlement && (unresolved || successful || !invoiceOpen) && <BankProgress settlement={settlement} remittance={Boolean(remittance)} />}
    {verifySubmission && state !== "PROCESSING" && state !== "CONFIRMED" && state !== "FINALIZED" && state !== "REQUIRES_REVIEW" && <StatePanel kind="loading" title={busy ? "Sending payment" : "Checking submission"}>
      {/* M6.6 D-05: an in-flight submit is not a recovery state; recovery wording appears only once the outcome is uncertain. */}
      {busy ? "Keep this page open. Payblo is sending your approved payment." : "Payblo is checking whether your signed payment was received."}
    </StatePanel>}
    {state === "PROCESSING" && <StatePanel kind="loading" title={intent?.currentAttempt?.state === "SUBMITTED" ? "Payment submitted" : "Verifying payment"}>
      Checking the payment on Solana.
    </StatePanel>}
    {state === "REQUIRES_REVIEW" && <StatePanel title="Payment requires review">Keep this invoice for status checks. Do not send another payment.</StatePanel>}
    {state === "CONFIRMED" && !settlement && <StatePanel title={visibleReceipt ? "Payment confirmed" : "Verifying payment"}>Finality is pending.</StatePanel>}
    {visibleReceipt && !successful && transfer && <button type="button" className="glass-action glass-secondary"
      aria-expanded={showReceipt} onClick={() => setShowReceipt((open) => !open)}>
      {showReceipt ? "Hide confirmed receipt" : "View confirmed receipt"}
    </button>}
    {state === "FINALIZED" && !successful && <StatePanel kind="loading" title="Checking receipt">Reading final verification.</StatePanel>}
    {!unresolved && status && !mayContinue && status.state === "OPEN" &&
      <StatePanel title="Invoice payment in progress">Check the invoice status before paying.</StatePanel>}
    {!intent && !settlement && status?.state === "PAID" && <StatePanel title="Invoice paid">The payment has finalized.</StatePanel>}
    {!intent && (status?.state === "EXPIRED" || status?.state === "CANCELLED") &&
      <StatePanel title={status.state === "EXPIRED" ? "Invoice expired" : "Invoice cancelled"}>Ask the merchant for an active invoice.</StatePanel>}
    {(state === "FAILED" || state === "EXPIRED" || state === "CANCELLED") && !restartable &&
      <StatePanel title={`Payment ${state.toLowerCase()}`}>{intent?.failure?.message ?? "Ask the merchant to check this invoice."}</StatePanel>}
    {declined && !unresolved && !restartable && <p className="glass-panel" role="status" data-testid="declined-reopened">
      You declined in your wallet. Nothing was sent, and the invoice is open again.</p>}
    {restartable && <section className="glass-stack" aria-label="Payment declined">
      <StatePanel title="Payment not sent">Nothing was sent. The invoice is open again.</StatePanel>
      <button type="button" className="glass-action glass-primary" disabled={busy} onClick={() => {
        try { startOver(); } catch { setNotice("Local recovery storage is unavailable."); }
      }}>Pay again</button>
    </section>}
    {shortfall && !unresolved && <StatePanel title="Not enough balance">
      {(shortfall.shortfalls ?? []).map((short) => <span key={short.symbol + short.balance} className="glass-block">
        Needs {atomicToDecimal(short.requiredAtomic, short.decimals)} {short.symbol}; this wallet has {atomicToDecimal(short.availableAtomic, short.decimals)} {short.symbol}.{" "}
      </span>)}
      Add funds to this wallet, then check your balance again. Nothing has been charged.
    </StatePanel>}
    {quotes && choices.length === 0 && !active && !unresolved && !shortfall && <p className="glass-caption">
      Payblo has no executable funding quote for this payment.
    </p>}
    {refusal && (() => {
      const shown = recipientRefusal(refusal, Boolean(transfer), session.cluster === "solana-devnet" ? "Solana Devnet" : "Solana");
      return <section className="glass-stack" aria-label="Payment unavailable">
        <StatePanel title={shown.title}>{shown.text}</StatePanel>
        <div className="glass-actions">
          {shown.recheck && <button type="button" className="glass-action glass-secondary" disabled={busy} onClick={() => {
            // The refused creation made no payment, and Core replays an idempotency key's answer: check with a new key.
            if (journal.current && !journal.current.intentId) {
              try { save({ ...journal.current, createKey: crypto.randomUUID() }); }
              catch { setNotice("Local recovery storage is unavailable."); return; }
            }
            setRefusal(null);
            void run(funding);
          }}>Check again</button>}
          {!transfer && <ActionLink href="/v2/scan" secondary>Scan another QR</ActionLink>}
        </div>
      </section>;
    })()}
    {!refusal && (awaitingFunding || !transfer && !status && !intent && !notice) && <FundingSkeleton />}
    {notice && !(successful || notice === INTERRUPTED_ACTION && intent?.currentAttempt?.signature) &&
      <p className="glass-panel" role="alert">{notice}</p>}
    {Boolean(poll.error || statusPoll.error) && <p role="status">Status check interrupted. Showing the last verified update.</p>}
    </div>
    {successful && <div className="glass-actions glass-receipt-actions">
      {!transfer && <ActionLink href="/v2/home">Done</ActionLink>}
      <button type="button" className="glass-action glass-secondary" aria-expanded={showReceipt}
        onClick={() => setShowReceipt((open) => !open)}>{showReceipt ? "Hide Receipt" : "View Receipt"}</button>
      {transfer && onRepeat && <button type="button" className="glass-underlined" onClick={onRepeat}>Review another transfer for this amount</button>}
    </div>}
    {quotes && !unresolved && !successful && <LazyDetails summary="Funding details">
      <div className="glass-stack"><FundingDetails quotes={quotes} quote={choice} choices={choices} /></div>
    </LazyDetails>}
    {!successful && <footer className="glass-actions">
      {mayQuote && !mayPay && <button type="button" className="glass-action glass-primary" disabled={busy}
        onClick={() => void run(funding)}>{shortfall ? "Check balance again" : quotes || intent || action === "refresh" ? "Refresh quote" : "Check funding methods"}</button>}
      {verifySubmission && !busy && pending.current && intent?.nextAction === "SIGN_AND_SUBMIT" && <button type="button"
        className="glass-action glass-secondary" disabled={busy} onClick={() => void run(() => authorize(null))}>Retry submission</button>}
      {!active && !quotes && !unresolved && invoiceOpen && intent?.nextAction === "SIGN_AND_SUBMIT" && journal.current?.prepare &&
        <button type="button" className="glass-action glass-secondary" disabled={busy}
          onClick={() => void run(async () => { await prepare(null); })}>Recover prepared payment</button>}
      {!(busy && verifySubmission) && (intentId && (unresolved || state === "FINALIZED" || notice || poll.error) || !resolution && !intentId && notice ||
        status?.safeToCollectAnother === false && status.state === "OPEN" && !mayContinue) &&
        <button type="button" className="glass-action glass-secondary" disabled={busy} onClick={() => {
          if (intentId) {
            setCheck((count) => count + 1);
            void run(async () => { await refresh(); });
          } else {
            setNotice("");
            setReload((count) => count + 1);
          }
        }}>Check Status</button>}
    </footer>}
    </div>
    {visibleReceipt && showReceipt && <ReceiptPanel receipt={visibleReceipt} fiat={Boolean(settlement)} walletTransfer={Boolean(transfer)} manageLoan />}
    {status && !successful && <LazyDetails summary="Payment Details">
      <div className="glass-stack">
        {(intent?.recipient.walletAddress || resolution?.recipientWallet) &&
          <dl className="glass-details">
            <div><dt>{settlement ? "Payblo collection wallet" : "Settlement wallet"}</dt>
              <dd className="glass-address">{intent?.recipient.walletAddress ?? resolution?.recipientWallet}</dd></div>
            {intent?.recipient.tokenAccount && <div><dt>Settlement token account</dt><dd className="glass-address">{intent.recipient.tokenAccount}</dd></div>}
          </dl>}
        {status.expiresAt && <p className="glass-caption">Invoice expires <time dateTime={status.expiresAt}>{new Date(status.expiresAt).toLocaleString()}</time></p>}
        {visibleReceipt ? <ReceiptPanel receipt={visibleReceipt} fiat={Boolean(settlement)} manageLoan />
          : intent?.currentAttempt?.signature && <a className="glass-underlined"
            href={explorer(intent.currentAttempt.signature, session.cluster)} target="_blank" rel="noreferrer">View transaction</a>}
      </div>
    </LazyDetails>}
  </>;
}

/** A value that is still being read, in its final place. Inputs: None. Returns: Placeholder. Errors: None. */
function PendingValue() {
  return <span className="glass-skeleton glass-skeleton-value" role="img" aria-label="Loading" />;
}

/**
 * Keeps an element at least as tall as it has been while `active`, so replacing its contents with shorter ones does
 * not move what follows. Height only ever grows while active; it is released when active ends.
 * Inputs: active - Whether to hold the height. Returns: Ref and style for the element. Errors: None.
 */
function useNonShrinkingHeight(active: boolean) {
  const element = useRef<HTMLDivElement | null>(null);
  const [minHeight, setMinHeight] = useState(0);
  useEffect(() => {
    if (!active) {
      setMinHeight(0);
      return;
    }
    const node = element.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const height = Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height);
      setMinHeight((previous) => height > previous ? height : previous);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);
  return { ref: element, style: active && minHeight > 0 ? { minHeight } : undefined };
}

/**
 * A collapsed details panel whose contents render only once it is first opened, so the checkout's first paint does
 * not build them.
 * Inputs: summary - Heading. children - Contents. Returns: Details element. Errors: None.
 */
function LazyDetails({ summary, children }: { summary: string; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  return <details className="glass-panel glass-payment-details" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>{summary}</summary>
    {opened && children}
  </details>;
}
