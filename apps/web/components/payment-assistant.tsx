"use client";

/**
 * Customer payment page. The compiler builds a draft. The customer authorizes
 * it, if at all, through the existing POST /intents route.
 */

import {
  CONFIRM_WINDOW_SECONDS,
  bindWallet,
  compilePaymentDraft,
  createVoiceSession,
  formatRupees,
  formatUsdc,
  maskDestination,
  postReviewedIntent,
  reduceVoice,
  reviewPayment,
  toIntentRequest,
  type CompileInput,
  type ConversationIntent,
  type IntentSubmission,
  type FormInput,
  type LastPayment,
  type PaymentDraft,
  type PaymentReview,
  type SessionContact,
  type SubmitLock,
  type VoiceSession,
} from "@payblo/shared";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { createWalletClient, custom, type EIP1193Provider } from "viem";
import type { IntentView } from "../app/lib/api";
import { LockButton } from "../app/pay/lock-button";
import { LockStatus } from "../app/lock/[hash]/lock-status";
import { measureVoice, traceConversation, traceWords, usePaymentVoice, type VoiceReply } from "../lib/use-payment-voice";
import { conversationTurn, draftReply, interpretationInput, mergeDraft, traceDraft, type ConversationState } from "../lib/conversation";
import { cancellationMessage } from "../lib/voice-turn";
import { fetchInsight, intelligenceAction, marketPricing, savePreference, savePurpose, type PaymentInsight } from "../lib/payment-intelligence";
import { asContact, customerFetch, shortWallet, type Contact, type ContactRecord, type RequestView } from "../lib/customer-payments";
import { Marketplace, money, readable } from "./marketplace";
import { localTime, PaymentRecords, type AcceptedPayment } from "./payment-records";
import { Icon, VIEWS, Workspace, type View } from "./workspace";

const EXAMPLES = {
  SEND: ["Hey Payblo, send 100 dollars worth of INR to Mom.", "Send 50 USDC to Alex.", "I want Mom to receive 5,000 INR."],
  REQUEST: ["Request 5,000 rupees from my brother for rent.", "Request 25 USDC from Alex."],
} as const;
const PREFERENCE_LABEL = { BALANCED: "Balanced", AGGRESSIVE: "Best price", CONSERVATIVE: "Conservative" } as const;
const PREF_INSTRUCTIONS = { BALANCED: "balanced", AGGRESSIVE: "best price", CONSERVATIVE: "most reliable" } as const;
const API = "/api/payblo";
const VAULT = process.env.NEXT_PUBLIC_VAULT_ADDRESS?.trim() ?? "";
const CHAIN = Number.parseInt(process.env.NEXT_PUBLIC_CHAIN_ID ?? "296", 10);
const EXPLORER = process.env.NEXT_PUBLIC_EXPLORER_TX_URL ?? "https://hashscan.io/testnet/transaction/";
const TITLES = { activity: "Activity", contacts: "Contacts", agents: "Agent marketplace", memory: "Personal memory", notifications: "Notifications" };

/**
 * Reads the configured settlement asset. An empty value stays empty.
 *
 * Inputs: none.
 *
 * Returns:
 *   The public asset address, or null when it was not configured.
 *
 * Errors: None.
 */
function settlementAsset(): string | null {
  const value = process.env.NEXT_PUBLIC_SETTLEMENT_ASSET?.trim() ?? "";
  return value === "" ? null : value;
}

/**
 * Reads the configured network label. An empty value stays empty.
 *
 * Inputs: none.
 *
 * Returns:
 *   The public network name, or null when it was not configured.
 *
 * Errors: None.
 */
function settlementNetwork(): string | null {
  const value = process.env.NEXT_PUBLIC_SETTLEMENT_NETWORK?.trim() ?? "";
  return value === "" ? null : value;
}

/**
 * Renders one review figure.
 *
 * Inputs:
 *   label - Field name.
 *   value - Text to show. Unavailable stays visible.
 *
 * Returns:
 *   A labeled row.
 *
 * Errors: None.
 */
function ReviewRow({ label, value }: { label: string; value: string }): ReactNode {
  return (
    <div><dt>{label}</dt>
      <dd className={label === "Destination" ? "identifier" : undefined}>{value}</dd>
    </div>
  );
}

/**
 * Accepts an exact wallet acknowledgment only if it matches the reviewed terms.
 * Inputs: value - API payload. id - Acknowledged intent ID. terms - Reviewed request.
 * Returns: Wallet fields, or null for missing or mismatched terms. Errors: None.
 */
function walletAcknowledgment(value: unknown, id: string, terms: IntentSubmission): IntentView | null {
  if (typeof value !== "object" || value === null) return null;
  const ack = value as Partial<IntentView>;
  if (ack.intentId !== id || !/^0x[0-9a-f]{40}$/i.test(ack.ownerAddress ?? "") ||
      !/^0x[0-9a-f]{64}$/i.test(ack.recipientCommitment ?? "") ||
      !/^0x[0-9a-f]{40}$/i.test(ack.settlementAsset ?? "") ||
      ack.settlementAsset?.toLowerCase() !== terms.settlementAsset.toLowerCase() ||
      ack.maxDebitUsdc !== terms.maxDebitUsdc || ack.maxFeeUsdc !== terms.maxFeeUsdc ||
      ack.minInrPaise !== terms.minInrPaise || ack.riskPreference !== terms.riskPreference ||
      ack.deadlineSeconds !== terms.deadlineSeconds || typeof ack.state !== "string" ||
      (ack.orderId !== null && !/^0x[0-9a-f]{64}$/i.test(ack.orderId ?? ""))) return null;
  return ack as IntentView;
}

/**
 * Checks whether an observed rate or review is no longer current.
 * Inputs: deadline - Effective Unix seconds or null. Returns: Expiry state. Errors: None.
 */
function expired(deadline: bigint | null): boolean {
  return deadline !== null && BigInt(Math.floor(Date.now() / 1000)) >= deadline;
}

/**
 * Payment assistant with a scoped contact book and payment requests.
 *
 * Inputs: initialView - Starting workspace section.
 *
 * Returns:
 *   The instruction field, contact chips, preview, review, and activity list.
 *
 * Errors: None. Authorization failures are shown as text.
 */
export function PaymentAssistant({ initialView }: { initialView: string }): ReactNode {
  const [view, setView] = useState<View>(VIEWS.some(([key]) => key === initialView) ? initialView as View : "payments");
  const [action, setAction] = useState<"SEND" | "REQUEST">("SEND");
  const [mode, setMode] = useState<"voice" | "type">("voice");
  const [editorNotice, setEditorNotice] = useState("");
  const [compare, setCompare] = useState(false);
  const [tokenDraft, setTokenDraft] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [sessionVersion, setSessionVersion] = useState(0);
  const [wallet, setWallet] = useState<string | null>(null);
  const [walletNote, setWalletNote] = useState("");
  const [walletBusy, setWalletBusy] = useState(false);
  const [contactSearch, setContactSearch] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [contactDialog, setContactDialog] = useState<"edit" | "remove">("edit");
  const [dismissed, setDismissed] = useState(false);
  const [purposeCorrection, setPurposeCorrection] = useState("");
  const [quoteExpired, setQuoteExpired] = useState(false);
  const [loadingInsight, setLoadingInsight] = useState(false);
  const [accepted, setAccepted] = useState<AcceptedPayment | null>(null);
  const [walletIntent, setWalletIntent] = useState<IntentView | null>(null);
  const [lockHash, setLockHash] = useState<string | null>(null);
  const [lockFailed, setLockFailed] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const walletDialogRef = useRef<HTMLDialogElement>(null);
  const contactDialogRef = useRef<HTMLDialogElement>(null);
  const quoteButtonRef = useRef<HTMLButtonElement>(null);
  const compareRef = useRef<HTMLDivElement>(null);
  const [prompt, setPrompt] = useState("");
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [customerWallet, setCustomerWallet] = useState<string | null>(null);
  const [sessionBusy, setSessionBusy] = useState(false);
  const sessionLock = useRef(false);
  const [contactBusy, setContactBusy] = useState(false);
  const contactLock = useRef(false);
  const [contactPayer, setContactPayer] = useState("");
  const [requestPayer, setRequestPayer] = useState("");
  const [requestUpi, setRequestUpi] = useState("");
  const [requestNote, setRequestNote] = useState("");
  const [sendingRequest, setSendingRequest] = useState(false);
  const [sentRequest, setSentRequest] = useState<RequestView | null>(null);
  const [reviewedRequest, setReviewedRequest] = useState<RequestView | null>(null);
  const requestReviewRef = useRef<RequestView | null>(null);
  const sendRequestRef = useRef<{ signature: string; key: string } | null>(null);
  const requestLock = useRef(false);
  const activeSession = useRef("");
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [contactName, setContactName] = useState("");
  const [contactUpi, setContactUpi] = useState("");
  const [contactError, setContactError] = useState("");
  const [lastPayment, setLastPayment] = useState<LastPayment | null>(null);
  const [form, setForm] = useState<FormInput>({
    contactId: null,
    amount: "",
    currency: "USDC",
    preference: null,
    maxFeeUsdc: null,
  });
  const [sessionId, setSessionId] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [lock, setLock] = useState<SubmitLock | null>(null);
  const [authMessage, setAuthMessage] = useState("");
  const [intentId, setIntentId] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ConversationState>(() => ({
    intent: "UNKNOWN", draft: null, confirmation: createVoiceSession("payblo-tab"),
  }));
  const [insight, setInsight] = useState<PaymentInsight | null>(null);
  const [insightNote, setInsightNote] = useState("");
  const finalRef = useRef<{ text: string; speech: ReturnType<typeof compilePaymentDraft>["speech"]; draft: PaymentDraft } | null>(null);
  const insightRef = useRef<{ serial: number; text: string; purpose: string | null; insight: PaymentInsight | null }>({ serial: 0, text: "", purpose: null, insight: null });
  const asset = settlementAsset();
  const network = settlementNetwork();
  const conversationRef = useRef(conversation);
  const insightRequest = useRef<AbortController | null>(null);
  const submitRef = useRef<SubmitLock | null>(null);
  const serialRef = useRef(0);
  const candidate = useRef<{
    text: string;
    contacts: SessionContact[];
    lastPayment: LastPayment | null;
    selectedContactId: string | null;
    result: ReturnType<typeof compilePaymentDraft>;
  } | null>(null);
  const voice = usePaymentVoice(acceptTurn, () => conversationRef.current.confirmation.state === "AWAITING_CONFIRMATION", clearVoiceConfirmation, prepareCandidate, sessionId);
  const session = conversation.confirmation;
  const draft = conversation.draft?.intent === "SEND" ? conversation.draft.payment : null;
  const review = draft === null ? null : session.review;

  /**
   * Synchronizes the payment reducer before another callback can read its state.
   *
   * Inputs:
   *   next - Updated draft and its confirmation state.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function updateConversation(next: ConversationState): void {
    conversationRef.current = next;
    setConversation(next);
  }

  /**
   * Applies a wallet or playback event to the current shared conversation.
   *
   * Inputs:
   *   next - Result of the deterministic confirmation reducer.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function updateSession(next: VoiceSession): void {
    updateConversation({ ...conversationRef.current, confirmation: next });
  }

  /**
   * Resolves contacts and parses a changing transcript into a replaceable local result.
   *
   * Inputs:
   *   text - Latest tentative transcript assembled with any committed segments.
   *
   * Returns: nothing. The visible draft and confirmation are updated by finalized turns only.
   *
   * Errors: None.
   */
  function prepareCandidate(text: string): void {
    if (text.length > 2_000) return;
    const turn = conversationTurn(text, conversationRef.current.draft, contacts);
    if (turn.intent !== "PAYMENT_INTENT" || candidate.current?.text === turn.text) return;
    const start = performance.now();
    try {
      const result = compilePaymentDraft({ prompt: turn.text, contacts, lastPayment, form: null, selectedContactId });
      candidate.current = { text: turn.text, contacts, lastPayment, selectedContactId, result };
    } catch {
      candidate.current = null;
    }
    measureVoice("speculative-compile", start);
  }

  /**
   * Clears the spoken preview before stopping voice or editing a payment.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function clearVoiceConfirmation(): void {
    candidate.current = null;
    const current = conversationRef.current.confirmation;
    if (current.state === "AUTHORIZING_WALLET" && submitRef.current?.phase !== "pending") {
      updateSession({ ...current, state: "PREVIEW_READY", nonce: null, usedNonce: null,
        confirmExpiresAt: null, previewHash: null, idempotencyKey: null });
    } else {
      const next = reduceVoice(current, { type: "STOP" });
      if (next !== current) updateSession(next);
    }
  }

  /**
   * Cancels the active draft and acknowledges the latest known submission status.
   *
   * Inputs: none.
   *
   * Returns: The same reply displayed in the voice conversation.
   *
   * Errors: None. An active submission stays locked and can report its result.
   */
  function cancelVoice(): { text: string } {
    const current = conversationRef.current.confirmation;
    const phase = submitRef.current?.phase ?? null;
    const status = conversationRef.current.draft?.intent === "REQUEST" ? null
      : uncertain || current.state === "NEEDS_RECONCILIATION" ? "unknown" : phase;
    const text = cancellationMessage(status);
    updateConversation({ intent: "UNKNOWN", draft: null, confirmation: reduceVoice(current, { type: "CANCEL", submissionPending: phase === "pending" }) });
    clearInsight();
    if (phase === null) setAuthMessage("");
    return { text };
  }

  /**
   * Interprets unfamiliar wording in parallel with the first spoken reply.
   *
   * Inputs:
   *   input - Finalized, redacted text and local field-presence flags.
   *   signal - Aborts when playback or the voice session is superseded.
   *   nextQuestion - Local clarification for a genuinely missing draft field.
   *
   * Returns: Local wording for a recognized advisory category, or null.
   *
   * Errors: None. The immediate local reply remains available on service failure.
   */
  async function interpret(input: ReturnType<typeof interpretationInput>, signal: AbortSignal, nextQuestion: string | null): Promise<string | null> {
    const at = performance.now();
    try {
      const response = await fetch(`${API}/voice/interpret`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(sessionId ? { "x-payblo-session": sessionId } : {}) },
        body: JSON.stringify(input),
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_250)]),
      });
      if (!response.ok) { traceConversation("interpretation", { status: response.status }); return null; }
      const result: { intent?: ConversationIntent } = await response.json();
      traceConversation("interpretation", { intent: result.intent });
      switch (result.intent) {
        case "PAYMENT_INTENT": return nextQuestion ?? (input.hasDraft
          ? "Tell me whether you want to change this draft or start a new payment."
          : "Who would you like to send money to?");
        case "REQUEST_INTENT": return "Tell me the amount, currency, and who should pay the request.";
        case "UPDATE_DRAFT": return nextQuestion ?? (input.hasDraft ? "Which part of the draft should I change?" : "Tell me which payment you want to change.");
        case "AGENT_QUESTION": return "I don’t have verified quotes yet, so I can’t recommend an agent.";
        case "GENERAL_CONVERSATION": return "I can help with payments and related questions.";
        case "PAYMENT_HISTORY_QUESTION": return "Ask about the last request from this tab. I don’t have full payment history here.";
        case "CONFIRMATION": return "Review the payment before saying confirm.";
        case "CANCELLATION": return "Say cancel it to clear the active draft.";
        default: return null;
      }
    } catch {
      return null;
    } finally {
      measureVoice("interpretation", at);
    }
  }

  /**
   * Responds to one finalized turn. Only deterministic payment instructions enter the reducer.
   *
   * Inputs:
   *   text - Stable speech or an explicit typed submission.
   *   formInput - Optional fields from the payment form.
   *   channel - Input channel for playback of background advice.
   *
   * Returns: A local reply and, for a complete preview, a callback bound to that preview.
   *
   * Errors: None. Unexpected failures are reported by the voice hook.
   */
  function acceptTurn(text: string, formInput: FormInput | null = null, channel: "voice" | "typed" = "voice"): VoiceReply | null {
    const before = conversationRef.current;
    const routingAt = performance.now();
    const classified = conversationTurn(text, before.draft, contacts);
    const turn = formInput !== null && classified.intent !== "CANCELLATION"
      ? { ...classified, intent: "PAYMENT_INTENT" as const } : classified;
    if (turn.intent === "REQUEST_INTENT" || turn.intent === "PAYMENT_INTENT") {
      setAction(turn.intent === "REQUEST_INTENT" ? "REQUEST" : "SEND");
      if (channel === "voice") setPrompt(text);
    }
    if (turn.intent === "CANCELLATION") setPrompt("");
    measureVoice("wake-and-route", routingAt);
    // Editing a complete typed instruction must not inherit removed payment terms.
    const editable = channel === "typed" && (turn.intent === "REQUEST_INTENT" || turn.intent === "PAYMENT_INTENT")
      ? { ...before, draft: null } : before;
    const reply = applyTurn(turn, editable, formInput, channel === "voice", text);
    traceConversation("decision", {
      normalized: traceWords(turn.text), intent: turn.intent,
      update: turn.update, before: traceDraft(before), after: traceDraft(conversationRef.current),
      response: reply === null ? "none" : reply.interpret ? "advisory" : "local",
    });
    return reply;
  }

  /**
   * Applies a classified turn to the shared typed and spoken state.
   *
   * Inputs:
   *   turn - Local classification with explicit field evidence.
   *   before - Conversation before this turn.
   *   formInput - Optional typed form fields.
   *   speak - Whether market advice may be played when ready.
   *   raw - Finalized words used to classify the payment purpose.
   *
   * Returns: One selected reply, or null for a fragment.
   *
   * Errors: None. Compiler results remain subject to wallet review.
   */
  function applyTurn(turn: ReturnType<typeof conversationTurn>, before: ConversationState, formInput: FormInput | null, speak: boolean, raw: string): VoiceReply | null {
    const previous = before.draft;
    let current = before.confirmation;
    if (turn.intent === "FRAGMENT") return null;
    if (requestLock.current) return { text: "Payblo is waiting for the request acknowledgment." };
    if (turn.intent === "CANCELLATION") {
      clearRequestReview();
      return cancelVoice();
    }
    if (turn.intent === "REQUEST_INTENT" || turn.intent === "PAYMENT_INTENT" && formInput === null) clearRequestReview();
    if (requestReviewRef.current && turn.intent === "UPDATE_DRAFT" && turn.update !== "preference") {
      return { text: "The requester set those payment terms. Return to Activity to review a different request." };
    }
    const intelligence = intelligenceAction(turn.text);
    if (intelligence?.kind === "remember") return rememberPreference(intelligence.preference, turn.text, speak);
    if (turn.intent === "GENERAL_CONVERSATION" || turn.intent === "CLARIFICATION" || turn.intent === "AGENT_QUESTION" || turn.intent === "PAYMENT_HISTORY_QUESTION") {
      updateConversation({ ...before, intent: "QUESTION" });
    }
    if (turn.intent === "GENERAL_CONVERSATION") {
      const help = "I can draft payments in USDC or INR, change a draft, and explain what’s needed before you authorize it.";
      return { text: turn.topic === "thanks" ? "You’re welcome." : turn.topic === "greeting" ? "Hi. How can I help with a payment?" : help };
    }
    if (turn.intent === "AGENT_QUESTION" || intelligence?.kind === "why") {
      const known = insightRef.current.insight;
      return { text: known === null || known.lines.length === 0
        ? "I don’t have a verified agent comparison for this draft yet." : known.lines.join(" ") };
    }
    if (turn.intent === "PAYMENT_HISTORY_QUESTION") {
      if (lastPayment === null) return { text: "I don’t have a previously accepted payment request in this tab." };
      const amount = lastPayment.amountUsdc !== null ? `${formatUsdc(BigInt(lastPayment.amountUsdc))} USDC`
        : lastPayment.amountInrPaise !== null ? `${formatRupees(BigInt(lastPayment.amountInrPaise))} rupees` : null;
      return { text: amount === null ? "The last payment request was accepted. Its payout status is unverified."
        : `The last accepted request was for ${amount}. Its payout status is unverified.` };
    }
    if (turn.intent === "CLARIFICATION") {
      if (turn.topic === "recap") return { text: previous !== null ? "Here’s what I understood. " + draftReply(previous).text
        : current.state === "CANCELLED" ? "I understood that you wanted to cancel the request." : "I don’t have an active payment draft yet." };
      if (turn.topic === "fees") {
        const fee = current.review?.maxFeeUsdc;
        return { text: fee == null ? "I don’t have a fee estimate for this payment yet." : `The current estimate uses up to ${formatUsdc(fee)} USDC in fees.` };
      }
      const amount = current.review?.readyToAuthorize === true ? current.review.minInrPaise : null;
      return { text: amount === null ? "I don’t have a confirmed exchange rate for this payment yet." : `They’ll receive at least ${formatRupees(amount)} rupees.` };
    }
    if (turn.intent === "UNKNOWN") {
      updateConversation({ ...before, intent: "UNKNOWN" });
      const input = interpretationInput(turn.text, previous, contacts);
      const nextQuestion = previous !== null && previous.lastQuestion !== null ? draftReply(previous).text : null;
      return {
        text: previous === null ? "I didn’t catch a payment instruction. What would you like help with?"
          : nextQuestion ?? "What would you like to change or check about this draft?",
        ...(input.utterance ? { interpret: (signal: AbortSignal) => interpret(input, signal, nextQuestion) } : {}),
      };
    }
    if (submitRef.current?.phase === "pending" || current.state === "NEEDS_RECONCILIATION") {
      return { text: "The previous payment request is still being checked." };
    }
    const now = BigInt(Math.floor(Date.now() / 1000));
    const walletBinding = bindWallet(sessionId);
    const id = `voice-${++serialRef.current}`;
    if (turn.intent === "CONFIRMATION") {
      if (current.state !== "AWAITING_CONFIRMATION") {
        return { text: "There’s no spoken preview waiting for confirmation." };
      }
      const next = reduceVoice(current, { type: "CONFIRM", text: turn.text, id, now, walletBinding, network });
      updateSession(next);
      return { text: next.state === "AUTHORIZING_WALLET" ? "Use Authorize payment to continue with your wallet."
        : next.message ?? "Please review the draft on screen." };
    }
    if (turn.intent === "UPDATE_DRAFT" && submitRef.current?.phase === "settled" && previous?.intent !== "REQUEST") {
      return { text: "That request was already accepted. To make another payment, start a new draft." };
    }
    if (turn.intent === "UPDATE_DRAFT" && previous === null) return { text: "Tell me which payment you want to change." };

    if (current.state === "AUTHORIZING_WALLET") current = createVoiceSession(current.sessionId, current.paidContactIds);
    if (current.state === "CANCELLED" || current.state === "COMPLETED" || current.state === "FAILED") current = reduceVoice(current, { type: "RESET" });
    if (current.state === "IDLE") current = reduceVoice(current, { type: "START_LISTENING" });
    if (current.state === "AWAITING_CONFIRMATION") current = reduceVoice(current, { type: "STOP" });

    const compileAt = performance.now();
    const active = submitRef.current?.phase === "settled" && previous?.intent === "SEND" ? null : previous;
    const tentative = candidate.current;
    candidate.current = null;
    const requestRecipient = requestReviewRef.current;
    const reviewContacts = requestRecipient === null ? contacts : [{ id: requestRecipient.id, name: shortWallet(requestRecipient.requesterAddress), upi: "" }, ...contacts];
    const merged = mergeDraft(active, turn, { prompt: turn.text, contacts: reviewContacts, lastPayment, form: formInput, selectedContactId },
      (input: CompileInput) => tentative?.text === input.prompt && tentative.contacts === input.contacts &&
        tentative.lastPayment === input.lastPayment && tentative.selectedContactId === input.selectedContactId && input.form === null
        ? tentative.result : compilePaymentDraft(input));
    measureVoice("compile", compileAt);
    traceConversation("compiler", { issueKinds: merged.compiled.draft.issues.map(({ kind }) => kind),
      hasContact: merged.compiled.draft.contactId !== null, hasAmount: merged.compiled.draft.amountUsdc !== null || merged.compiled.draft.amountInrPaise !== null });
    if (merged.compiled.speech.cancelled) return cancelVoice();
    if (merged.draft.intent === "REQUEST") {
      if (turn.intent === "REQUEST_INTENT" || turn.update === "recipient") setRequestPayer("");
      setSentRequest(null);
      setRequestNote("");
      clearInsight();
      updateConversation({ intent: "REQUEST", draft: merged.draft,
        confirmation: reduceVoice(before.confirmation, { type: "CANCEL", submissionPending: false }) });
      return { text: merged.reply };
    }
    const payment = merged.draft.payment;
    const priced = reviewPayment(payment, null, null, now, asset);
    const next = reduceVoice(current, {
      type: "FINAL", id, text: formInput !== null && turn.text === "" ? "Send payment" : turn.text, speech: merged.compiled.speech, draft: payment,
      review: priced, now, walletBinding, network,
    });
    updateConversation({ intent: "SEND", draft: merged.draft, confirmation: next });
    submitRef.current = null;
    setLock(null);
    setIntentId(null);
    setAuthMessage("");
    const fresh = active === null || active.intent !== "SEND";
    const correction = turn.update === "purpose" ? merged.draft.purpose : null;
    const previousText = insightRef.current.text;
    if (fresh) clearInsight();
    if (next.draft === payment) {
      finalRef.current = { text: formInput !== null && turn.text === "" ? "Send payment" : turn.text, speech: merged.compiled.speech, draft: payment };
      const evidence = turn.purpose !== undefined || correction !== null || fresh || previousText === "" ? raw : previousText;
      refreshInsight(evidence, payment, priced, { speak, ...(correction === null ? {} : { correction }) });
    }
    const confirmation = confirmationReply(next);
    if (confirmation !== null) return confirmation;
    return { text: merged.reply };
  }

  /**
   * Builds the spoken confirmation summary for a ready preview and opens confirmation after it plays.
   *
   * Inputs:
   *   next - Session in PREVIEW_READY with a ready review.
   *
   * Returns:
   *   The summary reply, or null when the review lacks an amount.
   *
   * Errors: None.
   */
  function confirmationReply(next: VoiceSession): { text: string; onSpoken: () => void } | null {
    if (next.state !== "PREVIEW_READY" || next.review?.readyToAuthorize !== true || next.draft === null) return null;
    const { maxDebitUsdc, maxFeeUsdc, minInrPaise } = next.review;
    if (maxDebitUsdc === null || maxFeeUsdc === null || minInrPaise === null) return null;
    const summary = `For ${next.draft.contactName}, up to ${formatUsdc(maxDebitUsdc)} USDC including a ${formatUsdc(maxFeeUsdc)} USDC fee. They’ll receive at least ${formatRupees(minInrPaise)} rupees. Say confirm to continue.`;
    return {
      text: summary,
      onSpoken: () => {
        if (conversationRef.current.confirmation !== next) return;
        const spoken = reduceVoice(next, {
          type: "SPOKEN",
          summary,
          nonce: crypto.randomUUID(),
          expiresAt: BigInt(Math.floor(Date.now() / 1000)) + CONFIRM_WINDOW_SECONDS,
        });
        updateSession(spoken);
      },
    };
  }

  /**
   * Applies an indicative reference rate and fee to the draft they were priced for.
   *
   * A voice preview that was waiting only for a rate is re-reduced with the priced review, and its
   * confirmation summary is returned so it can be spoken after the advice. Nothing is confirmed here.
   *
   * Inputs:
   *   current - Draft the insight was requested for.
   *   insight - API insight.
   *
   * Returns:
   *   The confirmation reply when a voice preview became ready, otherwise null.
   *
   * Errors: None.
   */
  function applyPricing(current: PaymentDraft, insight: PaymentInsight): { text: string; onSpoken: () => void } | null {
    const priced = marketPricing(insight);
    if (priced === null) return null;
    const session = conversationRef.current.confirmation;
    const final = finalRef.current;
    if (final === null || final.draft !== current || session.draft !== current || session.review?.readyToAuthorize === true ||
        (session.state !== "NEEDS_CLARIFICATION" && session.state !== "PREVIEW_READY")) return null;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const repriced = reviewPayment(current, priced.fx, priced.fee, now, asset);
    if (requestReviewRef.current?.id === current.contactId && repriced.deadlineSeconds !== null && requestReviewRef.current) {
      const expires = BigInt(Math.floor(new Date(requestReviewRef.current.expiresAt).valueOf() / 1000));
      if (expires < repriced.deadlineSeconds) repriced.deadlineSeconds = expires;
      if (expires <= now) return null;
    }
    if (!repriced.readyToAuthorize) return null;
    serialRef.current += 1;
    const next = reduceVoice(session, {
      type: "FINAL",
      id: `voice-${serialRef.current}`,
      text: final.text,
      speech: final.speech,
      draft: current,
      review: repriced,
      now,
      walletBinding: bindWallet(sessionId),
      network,
    });
    updateSession(next);
    return confirmationReply(next);
  }

  /**
   * Requests purpose, memory and risk advice for a finalized request without delaying its reply.
   *
   * Inputs:
   *   text - The finalized instruction. Partial transcripts are never sent.
   *   current - Draft the advice belongs to.
   *   priced - Its review, for the debit ceiling, or null.
   *   options.correction - Spoken purpose correction, or undefined.
   *   options.speak - True to announce material findings after the current reply.
   *
   * Returns: nothing. A superseded or failed request changes nothing but the note.
   *
   * Errors: None.
   */
  function refreshInsight(
    text: string,
    current: PaymentDraft,
    priced: PaymentReview | null,
    options: { correction?: string; speak: boolean },
  ): void {
    const state = insightRef.current;
    state.serial += 1;
    const serial = state.serial;
    insightRequest.current?.abort();
    insightRequest.current = null;
    state.insight = null;
    if (options.correction !== undefined || conversationRef.current.draft?.purpose !== null && text !== state.text) state.purpose = null;
    setInsight(null);
    setInsightNote("");
    setDismissed(false);
    setQuoteExpired(false);
    setLoadingInsight(false);
    state.text = text;
    if (sessionId.trim() === "") {
      setInsightNote("Enter the customer session token to load purpose and payment history.");
      return;
    }
    const contact = contacts.find((item) => item.id === current.contactId);
    const paymentRequest = requestReviewRef.current?.id === current.contactId ? requestReviewRef.current : null;
    const request = new AbortController();
    insightRequest.current = request;
    setLoadingInsight(true);
    void fetchInsight(fetch, API, sessionId, {
      text,
      final: true,
      riskPreference: current.preference,
      preferenceSource: current.preferenceSource,
      ...(paymentRequest ? { paymentRequestId: paymentRequest.id }
        : contact?.record ? { contactId: contact.id, contactVersion: contact.record.version }
          : contact?.upi ? { recipient: contact.upi } : {}),
      ...(priced?.maxDebitUsdc != null ? { debitUsdc: priced.maxDebitUsdc.toString() } : {}),
      ...(state.purpose === null ? {} : { purpose: state.purpose }),
      ...(options.correction === undefined ? {} : { purposeCorrection: options.correction }),
      ...(current.amountUsdc === null ? {} : { amountUsdc: current.amountUsdc }),
      ...(current.amountInrPaise === null ? {} : { amountInrPaise: current.amountInrPaise }),
      ...(current.maxFeeUsdc === null ? {} : { maxFeeUsdc: current.maxFeeUsdc }),
      ...(current.maxDebitUsdc === null ? {} : { maxDebitUsdc: current.maxDebitUsdc }),
      ...(current.expirySeconds === null ? {} : { expirySeconds: current.expirySeconds }),
    }, request.signal).then((result) => {
      if (request.signal.aborted || insightRef.current.serial !== serial ||
          conversationRef.current.draft?.payment !== current) return;
      setLoadingInsight(false);
      if (!result.ok) {
        const note = result.reason === "PURPOSE_UNCLEAR" ? "Which purpose? For example education, rent and bills, or family support."
          : result.reason === "UNAUTHORIZED" ? "The session token was not accepted, so payment history is unavailable."
          : result.reason === "SKIPPED" ? "" : "Payment intelligence is unavailable right now. The payment can still be reviewed.";
        setInsightNote(note);
        return;
      }
      insightRef.current.insight = result.insight;
      if (result.insight.purposeSource === "USER_CONFIRMED") insightRef.current.purpose = result.insight.purpose;
      setInsight(result.insight);
      setInsightNote("");
      const confirmation = applyPricing(current, result.insight);
      if (options.speak) {
        const text = [result.insight.announce, confirmation?.text].filter((part): part is string => part !== null && part !== undefined).join(" ");
        if (text !== "") voice.announce(confirmation === null ? { text } : { text, onSpoken: confirmation.onSpoken });
      }
    });
  }

  /**
   * Clears advisory results and any pending quote when their draft is replaced.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function clearInsight(): void {
    insightRequest.current?.abort();
    insightRequest.current = null;
    finalRef.current = null;
    insightRef.current = { serial: insightRef.current.serial + 1, text: "", purpose: null, insight: null };
    setInsight(null);
    setInsightNote("");
    setLoadingInsight(false);
    setCompare(false);
  }

  /**
   * Saves an explicit payment preference without modifying payment authority.
   *
   * Inputs:
   *   preference - The requested persistent risk preference.
   *   text - The finalized instruction describing its scope.
   *   speak - Whether voice is active for the submitted turn.
   *
   * Returns: An immediate reply about saving the preference.
   *
   * Errors: None. A failed save is reported as a note.
   */
  function rememberPreference(preference: Parameters<typeof savePreference>[3], text: string, speak: boolean): { text: string } {
    if (sessionId.trim() === "") return { text: "Enter your session token first, so I can use your payment history." };
    const forDraft = conversationRef.current.draft;
    void savePreference(fetch, API, sessionId, preference, text).then((result) => {
      const reply = result === "SAVED" ? "Saved. I'll suggest it for matching payments. It won't change a payment you've already authorized."
        : result === "PURPOSE_UNCLEAR" ? "I couldn't tell which kind of payment that preference is for."
        : "I couldn't save that preference.";
      setInsightNote(reply);
      if (speak && conversationRef.current.draft === forDraft) voice.announce({ text: reply });
    });
    return { text: "Saving that preference." };
  }

  /**
   * Applies the suggested purpose preference through the payment compiler, before authorization.
   *
   * Inputs: none.
   *
   * Returns: nothing. The customer still reviews and authorizes the changed draft.
   *
   * Errors: None.
   */
  function applySuggestion(): void {
    const preference = insight?.riskSuggestion?.suggested;
    if (preference === undefined || submitRef.current !== null) return;
    voice.read(`Use the ${PREF_INSTRUCTIONS[preference]}.`, null);
  }

  /**
   * Masks the selected contact without reading the identifier aloud.
   *
   * Inputs:
   *   contactId - Session contact id, or null.
   *
   * Returns:
   *   A masked destination, or "saved contact" when none is selected.
   *
   * Errors: None.
   */
  function maskFor(contactId: string | null): string {
    if (requestReviewRef.current?.id === contactId) return "Requester’s sandbox UPI";
    const contact = contacts.find((item) => item.id === contactId);
    return contact === undefined ? "Saved contact" : contact.record ? contact.record.destination ?? "No saved UPI"
      : contact.upi ? maskDestination(contact.upi) : "No saved UPI";
  }

  /**
   * Saves or updates a scoped contact, or keeps an unsigned-in draft contact in memory.
   * Inputs: event - Contact form submission. Returns: Pending save. Errors: Shown in the dialog.
   */
  async function addContact(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (frozen || contactLock.current || sessionLock.current) return;
    const name = contactName.trim();
    const upi = contactUpi.trim();
    const payerAddress = contactPayer.trim();
    const previous = contacts.find((contact) => contact.id === editId);
    if (name === "" || name.length > 40 || /[@\x00-\x1f]/.test(name)) {
      setContactError("Enter a name or nickname of up to 40 characters.");
      return;
    }
    if (upi && !/^[a-z0-9._-]+@[a-z0-9]+$/i.test(upi)) {
      setContactError("Enter a valid sandbox UPI identifier.");
      return;
    }
    if (payerAddress && !/^0x[0-9a-f]{40}$/i.test(payerAddress)) {
      setContactError("Enter a valid payer wallet address.");
      return;
    }
    if (!upi && !payerAddress && !previous?.record?.destination) {
      setContactError("Enter a sandbox UPI or payer wallet address.");
      return;
    }
    if (contacts.some((contact) => contact.id !== editId && contact.name.toLowerCase() === name.toLowerCase())) {
      setContactError("A contact with this name already exists.");
      return;
    }
    contactLock.current = true;
    setContactBusy(true);
    try {
      let saved: Contact;
      if (sessionId) {
        const path = previous?.record ? "/contacts/" + previous.id : "/contacts";
        const record = await customerFetch<ContactRecord>(API, sessionId, path, { method: previous?.record ? "PUT" : "POST" }, {
          name, payerAddress: payerAddress || null, ...(upi ? { upi } : {}),
          ...(previous?.record ? { version: previous.record.version } : {}),
        });
        saved = asContact(record);
      } else saved = { id: previous?.id ?? crypto.randomUUID(), name, upi, payerAddress: payerAddress || null };
      if (activeSession.current !== sessionId) return;
      setContacts((current) => previous ? current.map((contact) => contact.id === previous.id ? saved : contact) : [...current, saved]);
      if (editId !== null && (editId === selectedContactId || editId === conversationRef.current.draft?.payment.contactId)) invalidateDraft(true);
      contactDialogRef.current?.close();
      setContactUpi("");
      setContactError("");
    } catch (error) {
      if (activeSession.current === sessionId) setContactError(error instanceof Error ? error.message : "Could not save this contact.");
    } finally {
      contactLock.current = false;
      setContactBusy(false);
    }
  }

  /**
   * Uses the same compiler for typed prompts and forms and replaces voice preview authority.
   *
   * Inputs:
   *   nextPrompt - Text from the keyboard or a suggestion.
   *   withForm - Whether to include the payment form.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function readInstruction(nextPrompt: string, withForm = false): void {
    setPrompt(nextPrompt);
    setEditorNotice("");
    const text = !withForm && action === "REQUEST" && conversationRef.current.draft === null && /^\s*[₹$\d]/.test(nextPrompt)
      ? `Request ${nextPrompt}` : nextPrompt;
    if (!withForm) {
      const intent = conversationTurn(text, conversationRef.current.draft, contacts).intent;
      if (action === "REQUEST" && intent === "PAYMENT_INTENT" || action === "SEND" && intent === "REQUEST_INTENT") {
        setEditorNotice(action === "REQUEST" ? "Enter a request instruction, or switch to Send." : "Enter a payment instruction, or switch to Request.");
        return;
      }
    }
    voice.read(text, withForm ? form : null);
  }

  /**
   * Submits the reviewed draft once. A second click is ignored while it is open.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None. A refused request is shown without the recipient identifier.
   */
  async function authorize(): Promise<void> {
    if (sessionLock.current) return;
    if (expired(quoteDeadline)) { setQuoteExpired(true); return; }
    const current = conversationRef.current.confirmation;
    const active = current.state === "AUTHORIZING_WALLET" ? current : null;
    if (current.state === "NEEDS_RECONCILIATION" || current.state === "CANCELLED" ||
        current.draft !== null && current.draft !== draft ||
        active !== null && active.walletBinding !== bindWallet(sessionId)) return;
    const lock = submitRef.current;
    const currentDraft = active?.draft ?? draft;
    const currentReview = active?.review ?? review;
    if (currentDraft === null || currentReview === null || !currentReview.readyToAuthorize || lock?.phase === "pending" || lock?.phase === "settled") {
      return;
    }
    const contact = contacts.find((item) => item.id === currentDraft.contactId);
    const linked = requestReviewRef.current?.id === currentDraft.contactId ? requestReviewRef.current : null;
    if (contact === undefined && linked === null) {
      setAuthMessage("Choose a payout contact again.");
      return;
    }
    if (sessionId.trim() === "") {
      setAuthMessage("Enter the customer session token. This page cannot sign for you.");
      return;
    }
    const key = active?.idempotencyKey ?? lock?.key ?? crypto.randomUUID();
    let body;
    try {
      const destination = linked ? { paymentRequestId: linked.id } : contact?.record
        ? { contactId: contact.id, contactVersion: contact.record.version } : contact?.upi ?? "";
      body = toIntentRequest(currentReview, destination, key);
    } catch {
      setAuthMessage("The draft is not ready to authorize.");
      return;
    }
    const { purpose, text: purposeEvidence } = insightRef.current;
    const pending: SubmitLock = { phase: "pending", key };
    submitRef.current = pending;
    setLock(pending);
    if (voice.enabled) voice.toggle(false);
    else voice.interrupt();
    let result;
    const response: { body?: Response } = {};
    /**
     * Keeps the original acknowledgment available to the existing wallet component.
     * Inputs: input - API request. init - POST options.
     * Returns: Original response for the shared idempotency helper. Errors: Fetch failures propagate.
     */
    const acknowledge: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-payblo-session", sessionId);
      const original = await fetch(input, { ...init, headers });
      response.body = original.clone();
      return original;
    };
    try {
      result = await postReviewedIntent(acknowledge, `${API}/intents`, null, body, lock);
    } catch {
      if (active !== null) updateSession(reduceVoice(conversationRef.current.confirmation, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown: true }));
      setUncertain(true);
      setAuthMessage("The outcome is unknown. The same intent must be reconciled, not sent again.");
      return;
    }
    const errorPayload = result.intentId === null
      ? await response.body?.json().catch(() => null) as { error?: unknown; message?: unknown } | null | undefined
      : null;
    const unknown = errorPayload?.error === "UPSTREAM" || result.error === "The execution API could not be reached." ||
      result.error === "The response did not include an intent id.";
    if (unknown) setUncertain(true);
    submitRef.current = unknown ? pending : result.lock;
    setLock(submitRef.current);
    if (result.intentId === null) {
      if (active !== null) updateSession(reduceVoice(conversationRef.current.confirmation, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown }));
      setAuthMessage(unknown ? "The intent outcome is unknown. Reconcile it before attempting another payment."
        : typeof errorPayload?.message === "string" ? errorPayload.message : result.error ?? "Authorization did not complete.");
      return;
    }
    setIntentId(result.intentId);
    const acknowledged = await response.body?.json().catch(() => null);
    const confirmed = walletAcknowledgment(acknowledged, result.intentId, body);
    setWalletIntent(confirmed?.state === "RECEIVED" && confirmed.orderId === null ? confirmed : null);
    setAccepted({ intentId: result.intentId, orderId: confirmed?.orderId ?? null, name: contact?.name ?? (linked ? shortWallet(linked.requesterAddress) : "Recipient"),
      purpose: linked?.purpose || (conversationRef.current.draft?.purpose ?? purpose), amountUsdc: body.maxDebitUsdc, acknowledgedAt: new Date().toISOString() });
    if (!linked && purpose !== null) void savePurpose(fetch, API, sessionId, result.intentId, { purpose });
    else if (!linked && purposeEvidence !== "") void savePurpose(fetch, API, sessionId, result.intentId, { text: purposeEvidence, final: true });
    if (active !== null) updateSession(reduceVoice(conversationRef.current.confirmation, { type: "WALLET", ok: true, intentId: result.intentId, orderVerified: false, unknown: false }));
    if (contact) setLastPayment({
      contactId: contact.id,
      amountUsdc: currentDraft.amountUsdc,
      amountInrPaise: currentDraft.amountInrPaise,
    });
    setAuthMessage(
      confirmed?.orderId ? "An order already exists for this intent. Open Activity to follow it."
        : confirmed?.state === "RECEIVED" ? "Intent accepted. Review and sign in your wallet to lock funds."
          : "Intent accepted. Wallet details are unavailable for this intent.",
    );
  }

  const requestDraft = conversation.draft?.intent === "REQUEST" ? conversation.draft : null;
  const market = insight?.market ?? null;
  const comparison = market?.status === "INDICATIVE" || market?.status === "MARKET_CLOSED" ? market : null;
  const rate = comparison?.rate;
  const pricing = insight === null ? null : marketPricing(insight);
  const rateDeadline = pricing === null ? null : pricing.fx.observedAt + pricing.fx.maxAgeSeconds;
  const reviewDeadline = review?.deadlineSeconds ?? null;
  const quoteDeadline = rateDeadline !== null && (reviewDeadline === null || rateDeadline < reviewDeadline) ? rateDeadline : reviewDeadline;
  const requestAmount = requestDraft?.amount.amountUsdc ?? requestDraft?.amount.amountInrPaise ?? null;
  const requestCurrency = requestDraft?.amount.amountUsdc != null ? "USDC" : "INR";
  const payerAddress = requestPayer.trim() || contacts.find((item) => item.id === requestDraft?.payment.contactId)?.payerAddress || "";
  const pending = lock?.phase === "pending";
  const frozen = pending || uncertain || walletIntent !== null || lockHash !== null;
  const suggested = comparison?.status === "INDICATIVE" ? comparison.quotes?.find((quote) =>
    quote.strategy === comparison.recommended && quote.eligible && quote.ensName !== null) : undefined;
  const reason = suggested === undefined ? null : comparison?.quotes?.filter((quote) => quote.eligible).length === 1
    ? "The only eligible offer in this comparison." : comparison?.profile === "BEST_PRICE"
      ? "Highest recipient amount among eligible offers." : comparison?.profile === "CONSERVATIVE"
        ? "Ranks highest with more weight on estimated failure risk." : comparison?.profile === "BALANCED"
          ? "Ranks highest when balancing recipient amount and estimated failure risk." : null;
  const example = EXAMPLES[action][0];
  const displayedContact = contacts.find((item) => item.id === selectedContactId);
  const voiceState = voice.muted ? "Muted" : voice.phase === "ERROR" ? "Error" :
    voice.phase === "SPEAKING" ? "Speaking" : voice.phase === "PROCESSING" ? "Processing" :
      voice.enabled && voice.engine === "ElevenLabs" && !voice.connected ? "Connecting" :
        voice.phase === "AWAITING_CONFIRMATION" || voice.enabled && session.state === "AUTHORIZING_WALLET" ? "Awaiting confirmation" :
          voice.enabled && (session.state === "NEEDS_CLARIFICATION" || requestDraft?.lastQuestion) ? "Awaiting clarification" :
            voice.enabled ? "Listening" : voice.turns.length > 0 ? "Disconnected" : "Ready";
  const orb = voiceState === "Muted" ? "muted" : voiceState === "Error" ? "error" : voiceState === "Speaking" ? "speaking"
    : voiceState === "Processing" || voiceState === "Connecting" ? "processing" : voiceState === "Awaiting confirmation" ? "confirmation"
      : voiceState === "Listening" || voiceState === "Awaiting clarification" ? "listening" : "ready";

  const readLevel = voice.level;
  useEffect(() => {
    const element = orbRef.current;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!element || motion.matches || !["listening", "speaking", "confirmation"].includes(orb)) return;
    let frame = 0;
    let envelope = 0;
    let last = performance.now();
    /**
     * Scales the ribbon using measured audio with independent attack and release.
     * Inputs: now - Frame timestamp in milliseconds. Returns: Nothing. Errors: None.
     */
    function animate(now: number): void {
      if (!element || motion.matches) return;
      const next = readLevel();
      const weight = 1 - Math.exp(-(now - last) / (next > envelope ? 45 : 180));
      envelope += (next - envelope) * weight;
      element.style.setProperty("--orb-scale", String(1 + envelope * .045));
      last = now;
      frame = window.requestAnimationFrame(animate);
    }
    frame = window.requestAnimationFrame(animate);
    return () => { window.cancelAnimationFrame(frame); element.style.removeProperty("--orb-scale"); };
  }, [orb, mode, view, readLevel]);

  useEffect(() => {
    /** Reads the workspace view after browser Back or Forward. Inputs: None. Returns: Nothing. Errors: None. */
    function onPop(): void {
      const next = new URLSearchParams(window.location.search).get("view");
      setView(VIEWS.some(([key]) => key === next) ? next as View : "payments");
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (view !== "payments" && voice.enabled) voice.toggle(false);
  }, [view, voice.enabled, voice.toggle]);

  useEffect(() => {
    if (quoteDeadline === null || rateDeadline === null) return;
    const delay = Math.max(Number(quoteDeadline) * 1000 - Date.now(), 0);
    const timer = window.setTimeout(() => {
      setQuoteExpired(true);
      clearVoiceConfirmation();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [quoteDeadline, rateDeadline]);

  /**
   * Keeps the tab’s draft while navigating between sections.
   * Inputs: next - Target section. Returns: Nothing. Errors: None.
   */
  function navigate(next: View): void {
    if (next === view) return;
    if (next !== "payments" && voice.enabled) voice.toggle(false);
    window.history.pushState(null, "", next === "payments" ? "/" : "/?view=" + next);
    setView(next);
    window.scrollTo({ top: 0 });
  }

  /**
   * Releases capture when moving into the editor and keeps the finalized instruction.
   * Inputs: next - Interaction mode. moveFocus - Whether to focus the editor.
   * Returns: Nothing. Errors: None.
   */
  function changeMode(next: "voice" | "type", moveFocus = false): void {
    if (next === "type" && voice.enabled) voice.toggle(false);
    setMode(next);
    if (moveFocus) window.requestAnimationFrame(() => editorRef.current?.focus());
  }

  /**
   * Invalidates the old authorization and estimate when terms are changed.
   * Inputs: clearDraft - Also discards incomplete payment or request fields.
   * Returns: Nothing. Errors: None.
   */
  function invalidateDraft(clearDraft = false): void {
    if (frozen) return;
    voice.interrupt();
    const current = conversationRef.current;
    const next = createVoiceSession(current.confirmation.sessionId, current.confirmation.paidContactIds);
    if (clearDraft) {
      clearRequestReview();
      setSentRequest(null);
      setRequestNote("");
      setRequestPayer("");
      updateConversation({ intent: "UNKNOWN", draft: null, confirmation: next });
    }
    else updateSession(next);
    clearInsight();
    setAuthMessage("");
    setIntentId(null);
    setQuoteExpired(false);
  }

  /**
   * Updates explicit form inputs and clears any authorizable earlier review.
   * Inputs: fields - Edited payout fields. Returns: Nothing. Errors: None.
   */
  function editForm(fields: FormInput): void {
    if (review !== null) invalidateDraft();
    setForm(fields);
  }

  /**
   * Switches the requested action and removes any incompatible review.
   * Inputs: next - Send or Request. Returns: Nothing. Errors: None.
   */
  function changeAction(next: "SEND" | "REQUEST"): void {
    if (action === next || frozen || sendingRequest) return;
    invalidateDraft(true);
    setEditorNotice("");
    setAction(next);
  }

  /**
   * Fills the editor with an example and leaves compilation to the Preview action.
   * Inputs: text - Example instruction. Returns: Nothing. Errors: None.
   */
  function fillExample(text: string): void {
    if (frozen) return;
    invalidateDraft(true);
    setPrompt(text);
    setEditorNotice("");
    changeMode("type", true);
  }

  /**
   * Selects a recipient without compiling, submitting or signing a payment.
   * Inputs: id - Saved contact ID or null. Returns: Nothing. Errors: None.
   */
  function chooseContact(id: string | null): void {
    if (frozen || id === selectedContactId) return;
    invalidateDraft(true);
    setSelectedContactId(id);
    setForm((current) => ({ ...current, contactId: id }));
  }

  /**
   * Opens contact editing or removal without exposing full identifiers in the list.
   * Inputs: contact - Optional existing contact. task - Dialog action. Returns: Nothing. Errors: None.
   */
  function openContact(contact?: Contact, task: "edit" | "remove" = "edit"): void {
    if (sessionBusy) return;
    setEditId(contact?.id ?? null);
    setContactName(contact?.name ?? "");
    setContactUpi(contact?.upi ?? "");
    setContactPayer(contact?.payerAddress ?? "");
    setContactError("");
    setContactDialog(task);
    contactDialogRef.current?.showModal();
  }

  /** Removes one scoped contact. Inputs: None. Returns: Pending removal. Errors: Shown in the dialog. */
  async function removeContact(): Promise<void> {
    const contact = contacts.find((item) => item.id === editId);
    if (!contact || frozen || contactLock.current || sessionLock.current) return;
    contactLock.current = true;
    setContactBusy(true);
    try {
      if (contact.record) await customerFetch(API, sessionId, "/contacts/" + contact.id, { method: "DELETE" }, { version: contact.record.version });
      if (activeSession.current !== sessionId) return;
      if (selectedContactId === editId || conversationRef.current.draft?.payment.contactId === editId) invalidateDraft(true);
      if (selectedContactId === editId) setSelectedContactId(null);
      if (form.contactId === editId) setForm({ ...form, contactId: null });
      setContacts((items) => items.filter((item) => item.id !== editId));
      contactDialogRef.current?.close();
    } catch (error) {
      setContactError(error instanceof Error ? error.message : "Could not remove this contact.");
    } finally {
      contactLock.current = false;
      setContactBusy(false);
    }
  }

  /** Discards the payer's local review reference. Inputs: None. Returns: Nothing. Errors: None. */
  function clearRequestReview(): void {
    requestReviewRef.current = null;
    setReviewedRequest(null);
  }

  /**
   * Reuses the normal compiler and wallet review for an authenticated incoming request.
   * Inputs: request - Latest payer-only view. Returns: Nothing. Errors: None.
   */
  function openRequestReview(request: RequestView): void {
    if (frozen || request.direction !== "INCOMING") return;
    invalidateDraft(true);
    changeMode("type");
    setAction("SEND");
    setPrompt("");
    requestReviewRef.current = request;
    setReviewedRequest(request);
    navigate("payments");
    if (request.authorization) {
      setWalletIntent(request.authorization);
      setIntentId(request.authorization.intentId);
      setAccepted({ intentId: request.authorization.intentId, orderId: null, name: shortWallet(request.requesterAddress),
        amountUsdc: request.authorization.maxDebitUsdc, purpose: request.purpose, acknowledgedAt: new Date().toISOString() });
      setAuthMessage("Review the existing authorization limits before signing in your wallet.");
      return;
    }
    const amount = request.currency === "INR" ? formatRupees(BigInt(request.amount)) : formatUsdc(BigInt(request.amount));
    applyTurn({ intent: "PAYMENT_INTENT", text: "", ...(request.purpose ? { purpose: request.purpose } : {}) },
      conversationRef.current, { contactId: request.id, amount, currency: request.currency, preference: null, maxFeeUsdc: null }, false, "Payment request");
  }

  /** Sends the reviewed request once. Inputs: None. Returns: Pending submission. Errors: Shown on the draft. */
  async function sendRequest(): Promise<void> {
    if (!requestDraft || requestAmount === null || sendingRequest || requestLock.current || sessionLock.current || sessionId === "" || sentRequest) return;
    const draft = conversationRef.current.draft;
    const terms = { payerAddress, recipient: requestUpi.trim(), amount: requestAmount, currency: requestCurrency, purpose: requestDraft.purpose ?? "" };
    const signature = JSON.stringify({ ...terms, recipient: terms.recipient.toLowerCase(), payerAddress: terms.payerAddress.toLowerCase() });
    if (sendRequestRef.current?.signature !== signature) sendRequestRef.current = { signature, key: crypto.randomUUID() };
    requestLock.current = true;
    setSendingRequest(true);
    setRequestNote("");
    try {
      const result = await customerFetch<RequestView>(API, sessionId, "/payment-requests", { method: "POST" },
        { ...terms, idempotencyKey: sendRequestRef.current.key });
      if (activeSession.current !== sessionId || conversationRef.current.draft !== draft) return;
      setSentRequest(result);
      sendRequestRef.current = null;
      setRequestUpi("");
    } catch (error) {
      if (activeSession.current === sessionId) setRequestNote(error instanceof Error ? error.message : "Could not send the request. Try the same draft again.");
    } finally {
      requestLock.current = false;
      setSendingRequest(false);
    }
  }

  /**
   * Opens wallet and customer session controls.
   * Inputs: None. Returns: Nothing. Errors: None.
   */
  function openWallet(): void {
    setTokenDraft("");
    setSessionError("");
    walletDialogRef.current?.showModal();
  }

  /**
   * Connects the browser wallet for an address and testnet check.
   * Inputs: None. Returns: Pending connection. Errors: None, shown in the dialog.
   */
  async function connectWallet(): Promise<void> {
    const provider = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    setWallet(null);
    if (!provider) { setWalletNote("A browser wallet was not detected."); return; }
    setWalletBusy(true);
    setWalletNote("");
    try {
      const client = createWalletClient({ transport: custom(provider) });
      const [account] = await client.requestAddresses();
      if (!account) setWalletNote("No wallet account was selected.");
      else if (await client.getChainId() !== 296) setWalletNote("Switch your wallet to Hedera testnet and reconnect.");
      else {
        setWallet(account);
        setWalletNote("Wallet connected on Hedera testnet.");
      }
    } catch {
      setWalletNote("Wallet connection was cancelled or unavailable.");
    } finally {
      setWalletBusy(false);
    }
  }

  /**
   * Exchanges the entered credential for this tab's session and refreshes its contact book.
   * Inputs: event - Session form submission. Returns: Pending session update. Errors: Shown in the dialog.
   */
  async function saveSession(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (frozen || submitRef.current?.phase === "pending" || contactLock.current || requestLock.current || sessionLock.current) return;
    sessionLock.current = true;
    setSessionBusy(true);
    setSessionError("");
    const credential = tokenDraft.trim();
    setTokenDraft("");
    try {
      const result = await customerFetch<{ sessionId: string; book: { wallet: string; contacts: ContactRecord[] } | null }>(
        API, sessionId, "/session", { method: "POST", signal: AbortSignal.timeout(10_000) }, { token: credential },
      );
      if (sessionId) setPrompt("");
      voice.clearTranscript();
      invalidateDraft(true);
      setEditorNotice("");
      setPurposeCorrection("");
      setContactName("");
      setContactUpi("");
      setContactPayer("");
      setContactError("");
      setContactSearch("");
      setEditId(null);
      submitRef.current = null;
      setLock(null);
      activeSession.current = result.sessionId;
      setSessionId(result.sessionId);
      setContacts(result.book?.contacts.map(asContact) ?? []);
      setSelectedContactId(null);
      setForm((current) => ({ ...current, contactId: null }));
      setCustomerWallet(result.book?.wallet ?? null);
      setRequestUpi("");
      setRequestPayer("");
      sendRequestRef.current = null;
      setSessionVersion((version) => version + 1);
      setAccepted(null);
      setLastPayment(null);
      walletDialogRef.current?.close();
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : "Could not save the customer session.");
    } finally {
      sessionLock.current = false;
      setSessionBusy(false);
    }
  }

  /**
   * Reprices the same draft without carrying authorization across expiry.
   * Inputs: None. Returns: Nothing. Errors: None.
   */
  function refreshPreview(): void {
    const current = conversationRef.current.confirmation;
    const text = insightRef.current.text;
    if (!current.draft || !finalRef.current || !text || frozen) return;
    const unpriced = reviewPayment(current.draft, null, null, BigInt(Math.floor(Date.now() / 1000)), asset);
    updateSession({ ...current, state: "NEEDS_CLARIFICATION", review: unpriced, nonce: null, usedNonce: null, previewHash: null, confirmExpiresAt: null, idempotencyKey: null });
    refreshInsight(text, current.draft, unpriced, { speak: false });
  }

  /**
   * Opens quote comparison and moves keyboard focus to its first action.
   * Inputs: open - Whether comparison is shown. Returns: Nothing. Errors: None.
   */
  function showComparison(open: boolean): void {
    setCompare(open);
    window.requestAnimationFrame(() => {
      if (open) compareRef.current?.focus();
      else quoteButtonRef.current?.focus();
    });
  }

  /**
   * Adds the wallet transaction to this tab’s activity once the lock is observed.
   * Inputs: orderId - Event-backed order ID. Returns: Nothing. Errors: None.
   */
  const observeOrder = useCallback((orderId: string): void => {
    setAccepted((current) => current === null || current.orderId === orderId ? current : { ...current, orderId });
  }, []);

  const contactsPanel = (
    <section className="panel opal stack">
      <div><h2 className="panel-title">Choose a contact</h2><p className="muted">{contacts.length ? sessionId ? "Saved sandbox contacts" : "Draft contacts in this tab" : "Add a sandbox contact to start a draft."}</p></div>
      {contacts.length ? <div>{contacts.slice(0, 3).map((contact) => (
        <button className="contact-row" type="button" disabled={frozen} key={contact.id} aria-pressed={selectedContactId === contact.id} onClick={() => chooseContact(contact.id)}>
          <span className="avatar">{contact.name.slice(0, 2).toUpperCase()}</span><span><strong>{contact.name}</strong><small className="muted">{contact.record?.destination || contact.upi ? "INR · Sandbox UPI" : "Payer wallet"}</small></span><Icon name="arrow" size={15} />
        </button>
      ))}</div> : null}
      <div className="button-row">
        <button className="button" onClick={() => openContact()} disabled={frozen || sessionBusy}><Icon name="plus" size={16} />Add contact</button>
        {contacts.length ? <button className="button" onClick={() => navigate("contacts")}>View all</button> : null}
      </div>
    </section>
  );

  return (
    <Workspace active={view} onNavigate={navigate} wallet={
      <button className="icon-button" type="button" onClick={openWallet} aria-label={wallet ? "Connected wallet and customer session" : "Wallet and customer session"} title={wallet ?? "Wallet and customer session"}><Icon name="wallet" /></button>
    }>
      <main className="stage" id="main-content">
        <header className="page-heading">
          <h1>{view === "payments" ? action === "SEND" ? "Send money" : "Request money" : TITLES[view]}</h1>
          {view === "payments" ? <p>{action === "SEND" ? "Start with a voice instruction or type it in your own words." : "Say who you want to request money from, or type it below."}</p>
            : view === "agents" ? <p>Compare settlement agents using observed performance and verified identities.</p>
              : view === "activity" ? <p>Follow your payments and their settlement evidence.</p>
                : view === "memory" ? <p>Manage what Payblo remembers about the way you pay.</p> : null}
        </header>
        {view === "activity" || view === "memory" || view === "notifications" ? (
          <PaymentRecords key={view + "-" + sessionVersion} kind={view} sessionId={sessionId} api={API} payment={accepted} onSession={openWallet} onReviewRequest={openRequestReview} />
        ) : view === "agents" ? (
          <Marketplace market={market} lines={insight?.lines ?? []} detail />
        ) : view === "contacts" ? (
          <div className="content-grid">
            <section className="panel opal stack">
              <div className="button-row justify-between"><h2 className="panel-title">Saved contacts</h2><button className="button" disabled={frozen || sessionBusy} onClick={() => openContact()}><Icon name="plus" size={16} />Add contact</button></div>
              <label className="field-label">Search contacts<input className="field" type="search" value={contactSearch} onChange={(event) => setContactSearch(event.target.value)} /></label>
              {contacts.length === 0 ? <p className="muted" role="status">{sessionBusy ? "Loading saved contacts…" : "No saved contacts yet."}</p> : null}
              {contacts.length > 0 && !contacts.some((item) => item.name.toLowerCase().includes(contactSearch.trim().toLowerCase())) ? <p className="muted">No contacts match your search.</p> : null}
              <div>{contacts.filter((item) => item.name.toLowerCase().includes(contactSearch.trim().toLowerCase())).map((contact) => (
                <button className="contact-row" key={contact.id} aria-pressed={selectedContactId === contact.id} onClick={() => chooseContact(contact.id)} disabled={frozen}>
                  <span className="avatar">{contact.name.slice(0, 2).toUpperCase()}</span><span><strong>{contact.name}</strong><small className="muted">{maskFor(contact.id)}</small></span><Icon name="arrow" size={16} />
                </button>
              ))}</div>
            </section>
            <section className="panel stack">
              <h2>Contact details</h2>
              {displayedContact ? <>
                <p className="text-lg font-semibold">{displayedContact.name}</p>
                <dl className="review-rows"><ReviewRow label="Environment" value="Sandbox demo" /><ReviewRow label="Payout currency" value="INR" /><ReviewRow label="Destination" value={maskFor(displayedContact.id)} />{displayedContact.payerAddress ? <ReviewRow label="Payer wallet" value={displayedContact.payerAddress} /> : null}</dl>
                <div className="button-row"><button className="button primary" onClick={() => navigate("payments")}>Choose contact</button><button className="button" disabled={frozen} onClick={() => openContact(displayedContact)}>Edit contact</button><button className="button" disabled={frozen} onClick={() => openContact(displayedContact, "remove")}>Remove</button></div>
              </> : <p className="muted">Select a contact to view or edit their details.</p>}
            </section>
          </div>
        ) : (
          <div className="stack">
            {reviewedRequest ? <section className="panel stack" aria-label="Review incoming request">
              <h2>Pay an incoming request</h2>
              <dl className="review-rows">
                <ReviewRow label="Requester" value={reviewedRequest.requesterAddress} />
                <ReviewRow label="Requested amount" value={money(reviewedRequest.amount, reviewedRequest.currency)} />
                <ReviewRow label="Purpose" value={reviewedRequest.purpose || "Unspecified"} />
              </dl>
              {reviewedRequest.currency === "USDC" ? <p className="muted">This request is denominated in USDC and pays out in INR.</p> : null}
              {walletIntent && reviewedRequest.authorization ? <dl className="review-rows">
                <ReviewRow label="Maximum debit" value={money(walletIntent.maxDebitUsdc, "USDC")} />
                <ReviewRow label="Maximum fee" value={money(walletIntent.maxFeeUsdc, "USDC")} />
                <ReviewRow label="Minimum payout" value={money(walletIntent.minInrPaise, "INR")} />
                <ReviewRow label="Valid until" value={localTime(Number(walletIntent.deadlineSeconds))} />
              </dl> : null}
              <div><button className="button" type="button" disabled={frozen} onClick={() => { invalidateDraft(true); navigate("activity"); }}>Back to requests</button></div>
            </section> : <div className="content-grid">
              <section className="panel composer" aria-label="Payment instruction">
                <div className="composer-controls">
                  <div className="segments" role="group" aria-label="Payment action">
                    <button type="button" aria-pressed={action === "SEND"} disabled={frozen} onClick={() => changeAction("SEND")}>Send</button>
                    <button type="button" aria-pressed={action === "REQUEST"} disabled={frozen} onClick={() => changeAction("REQUEST")}>Request</button>
                  </div>
                  <div className="segments" role="group" aria-label="Interaction mode">
                    <button type="button" aria-pressed={mode === "voice"} onClick={() => changeMode("voice")}><Icon name="mic" size={15} />Voice</button>
                    <button type="button" aria-pressed={mode === "type"} onClick={() => changeMode("type")}><Icon name="type" size={16} />Type</button>
                  </div>
                </div>
                {mode === "voice" ? (
                  <>
                    <div className="voice-field" data-state={orb}>
                      <span className="status-pill" role="status"><span />{voiceState === "Ready" ? "Ready · Mic off" : voiceState}</span>
                      <div ref={orbRef} className="orb" aria-hidden="true" />
                    </div>
                    <div className="composer-footer">
                      <h2>{voice.enabled ? "Voice session" : action === "SEND" ? "Speak a payment." : "Speak a request."}</h2>
                      {voice.enabled ? <p className="muted">{voiceState === "Connecting" ? "Connecting to ElevenLabs…" : (voice.muted ? "Mic muted" : voiceState === "Speaking" || voiceState === "Processing" ? "Mic paused" : "Mic on") + " · " + voice.engine + " recognition · " + voice.speakingEngine + " replies"}</p>
                        : <button className="example justify-self-start" disabled={frozen} onClick={() => fillExample(example)}>Try “{example}” <Icon name="arrow" size={15} /></button>}
                      <div className="button-row">
                        {voice.enabled ? <>
                          {voiceState !== "Connecting" ? <button className="button" type="button" onClick={voice.toggleMute}>{voice.muted ? "Unmute mic" : "Mute mic"}</button> : null}
                          <button className="button" type="button" onClick={() => voice.toggle(false)}>{voiceState === "Connecting" ? "Cancel connection" : "End session"}</button>
                          <button className="button" type="button" onClick={() => changeMode("type", true)}>Continue by typing</button>
                        </> : <>
                          <button className="button primary" type="button" disabled={frozen} onClick={() => voice.toggle(true)}><Icon name="mic" size={16} />{voiceState === "Error" || voiceState === "Disconnected" ? "Reconnect" : "Start voice session"}</button>
                          {voiceState === "Error" || voiceState === "Disconnected" ? <button className="button" type="button" onClick={() => changeMode("type", true)}>Continue by typing</button> : null}
                        </>}
                      </div>
                      <label className="muted">
                        <input type="checkbox" checked={voice.browserPlayback} onChange={(event) => voice.allowBrowserPlayback(event.target.checked)} />
                        {" Use browser speech when ElevenLabs playback credits run out"}
                      </label>
                      {voice.note ? <p className="muted" role="status">{voice.note}</p> : null}
                      {session.state === "AWAITING_CONFIRMATION" ? <p className="muted">Say “confirm” with the amount and recipient if this is a new contact.</p> : null}
                    </div>
                  </>
                ) : (
                  <form onSubmit={(event) => { event.preventDefault(); readInstruction(prompt); }}>
                    <label className="field-label" htmlFor="payment-instruction">Payment instruction</label>
                    <textarea id="payment-instruction" className="editor" ref={editorRef} value={prompt} maxLength={1000} disabled={frozen || sendingRequest} placeholder={example} onChange={(event) => {
                      if (review !== null || requestDraft !== null) invalidateDraft();
                      setPrompt(event.target.value);
                      setEditorNotice("");
                    }} />
                    <div className="button-row justify-between">
                      <label className="field-label">Contact
                        <select aria-label="Contact" value={selectedContactId ?? ""} className="field" disabled={frozen} onChange={(event) => chooseContact(event.target.value || null)}>
                          <option value="">From your instruction</option>
                          {contacts.map((contact) => <option key={contact.id} value={contact.id}>{contact.name}</option>)}
                        </select>
                      </label>
                      <button className="button primary self-end" disabled={frozen || prompt.trim() === ""} type="submit">{action === "SEND" ? "Preview payment" : "Preview request"}<Icon name="arrow" size={16} /></button>
                    </div>
                    <details className="mt-3"><summary className="example">Example instructions</summary><ul>{EXAMPLES[action].map((text) => <li key={text}><button className="example" disabled={frozen} type="button" onClick={() => fillExample(text)}>{text}</button></li>)}</ul></details>
                    {editorNotice ? <p className="error-text mt-2" role="status">{editorNotice}</p>
                      : voice.replyText ? <p className="muted mt-2" role="status">{voice.replyText}</p> : null}
                  </form>
                )}
              </section>
              <aside className="stack">
                {mode === "voice" && (voice.enabled || voice.turns.length > 0) ? (
                  <section className="panel opal transcript" aria-label="Live transcript" ref={(element) => { if (element) element.scrollTop = element.scrollHeight; }}>
                    <h2>Live transcript</h2>
                    <ol role="log" aria-live="polite" aria-relevant="additions">
                      {voice.turns.map((turn) => <li key={turn.id}><strong className="overline">{turn.speaker}</strong><p>{turn.text}</p></li>)}
                    </ol>
                    {voice.draftTranscript ? <p className="muted" aria-live="off">You · {voice.draftTranscript}</p> : voice.turns.length === 0 ? <p className="muted">Your conversation will appear here.</p> : null}
                  </section>
                ) : contactsPanel}
                <section className="panel opal"><Icon name="shield" size={19} /><h2 className="mt-3">You stay in control</h2><p className="muted">Review every payment before signing in your wallet. This workspace uses testnet funds and sandbox recipients.</p></section>
              </aside>
            </div>}
            {requestDraft ? (
              <section className="panel stack" aria-label="Request preview">
                <div><p className="overline">Draft request</p><h2 className="mt-1 text-xl font-semibold">Request preview</h2></div>
                <p className="money text-3xl">{requestDraft.amount.amountUsdc !== null ? money(requestDraft.amount.amountUsdc, "USDC") : money(requestDraft.amount.amountInrPaise, "INR")}</p>
                <dl className="review-rows">
                  <ReviewRow label="Requester" value={customerWallet ?? "Set a customer session"} />
                  <ReviewRow label="Intended payer" value={requestDraft.payment.contactName ?? requestDraft.recipient ?? "Enter a payer wallet below"} />
                  <ReviewRow label="Purpose" value={requestDraft.purpose ?? "Unspecified"} />
                  <ReviewRow label="Status" value={sentRequest ? "Sent · Awaiting payer" : "Draft · Unsent"} />
                  {sentRequest ? <ReviewRow label="Expires" value={localTime(sentRequest.expiresAt)} /> : null}
                </dl>
                {requestCurrency === "USDC" ? <p className="muted">Payblo converts the requested USDC amount to INR before payout.</p> : null}
                {sentRequest ? <div><button className="button primary" type="button" onClick={() => navigate("activity")}>View in Activity</button></div> : <>
                  <label className="field-label">Payer wallet address<input className="field identifier" value={requestPayer} placeholder={payerAddress || "0x…"}
                    autoComplete="off" maxLength={42} disabled={sendingRequest} onChange={(event) => setRequestPayer(event.target.value)} /></label>
                  <label className="field-label">Your sandbox UPI<input className="field" value={requestUpi} autoComplete="off" spellCheck={false}
                    maxLength={120} disabled={sendingRequest} onChange={(event) => setRequestUpi(event.target.value)} /></label>
                  {requestNote ? <p className="error-text" role="alert">{requestNote}</p> : null}
                  <div className="button-row">
                    {sessionId ? <button className="button primary" type="button" disabled={sendingRequest || requestAmount === null ||
                      !/^0x[0-9a-f]{40}$/i.test(payerAddress) || !requestUpi.trim() ||
                      requestDraft.payment.issues.some((issue) => issue.kind !== "NEEDS_CLARIFICATION" && issue.field !== "recipient")}
                      onClick={() => void sendRequest()}>{sendingRequest ? "Sending…" : "Send request"}</button>
                      : <button className="button primary" type="button" onClick={openWallet}>Set customer session</button>}
                    <button className="button" disabled={sendingRequest} onClick={() => changeMode("type", true)}>Edit instruction</button>
                    <button className="button" disabled={sendingRequest} onClick={() => { invalidateDraft(true); setPrompt(""); setRequestUpi(""); }}>Cancel draft</button>
                  </div>
                </>}
              </section>
            ) : null}
            {draft !== null ? (
              <>
                <div className="content-grid">
                  <section className="panel stack" aria-label="Payment preview">
                    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-xl font-semibold">Payment preview</h2><span className="status-pill">{quoteExpired ? "Expired" : "Indicative preview"}</span></div>
                    <div className="review-amounts">
                      <div><p className="overline">Maximum debit</p><strong className="money">{money(review?.maxDebitUsdc, "USDC")}</strong></div>
                      <div><p className="overline">Expected recipient amount</p><strong className="money accent">{money(suggested?.recipientPaise, "INR")}</strong></div>
                    </div>
                    <dl className="review-rows">
                      <ReviewRow label="Recipient" value={draft.contactName ?? "Needs an answer"} />
                      <ReviewRow label="Instruction amount" value={draft.amountUsdc === null ? money(draft.amountInrPaise, "INR") : money(draft.amountUsdc, "USDC")} />
                      <ReviewRow label="Destination" value={maskFor(draft.contactId)} />
                      <ReviewRow label="Fee included in budget" value={money(suggested?.feeUsdc, "USDC")} />
                      <ReviewRow label="Authorized fee ceiling" value={money(review?.maxFeeUsdc, "USDC")} />
                      <ReviewRow label="Minimum recipient amount" value={money(review?.minInrPaise, "INR")} />
                      <ReviewRow label="Reference rate" value={rate ? "1 USDC ≈ " + money(rate.paisePerToken, "INR") : "Unavailable"} />
                      {rate ? <ReviewRow label="Oracle updated" value={localTime(rate.inrUsdUpdatedAt)} /> : null}
                      <ReviewRow label="Purpose" value={reviewedRequest?.purpose || (insight && insight.purpose !== "UNKNOWN" ? readable(insight.purpose) : conversation.draft?.purpose ?? "Unspecified")} />
                      <ReviewRow label="Environment" value="Hedera testnet · Sandbox recipient" />
                      <ReviewRow label="Review valid until" value={quoteDeadline === null ? "Unavailable" : localTime(Number(quoteDeadline))} />
                    </dl>
                    <label className="field-label">Settlement preference
                      <select aria-label="Settlement preference" className="field" disabled={frozen} value={draft.preference} onChange={(event) => voice.read("Use the " + PREF_INSTRUCTIONS[event.target.value as keyof typeof PREF_INSTRUCTIONS] + ".", null)}>
                        {Object.entries(PREFERENCE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                      </select>
                    </label>
                    {draft.issues.map((issue) => <p className={issue.kind === "NEEDS_CLARIFICATION" ? "muted" : "error-text"} key={issue.text}>{issue.text}</p>)}
                    {conversation.draft?.lastQuestion === "receivingCurrency" ? <button className="button justify-self-start" disabled={frozen} onClick={() => voice.read("The recipient should receive INR.", null)}>Use INR for payout</button> : null}
                    {review?.blockers.map((blocker) => <p className="muted" key={blocker}>{blocker}</p>)}
                    {draft.notes.map((note) => <p className="muted" key={note}>{note}</p>)}
                    {loadingInsight ? <p className="muted" role="status">Preparing payment preview…</p> : null}
                    {quoteExpired ? <p className="error-text" role="status">This preview expired. Refresh and review the new terms.</p> : null}
                    <div className="button-row">
                      {walletIntent === null && !lockHash ? <button className="button primary" type="button" disabled={review?.readyToAuthorize !== true || quoteExpired || frozen || lock?.phase === "settled" || CHAIN !== 296 || !/^0x[0-9a-f]{40}$/i.test(VAULT)} onClick={() => void authorize()}>
                        {pending ? "Preparing wallet…" : uncertain ? "Reconciliation required" : "Continue to wallet"}<Icon name="arrow" size={16} />
                      </button> : null}
                      {quoteExpired || reviewedRequest && lock?.phase === "failed" ? <button className="button" type="button" onClick={refreshPreview} disabled={frozen}>Refresh preview</button> : null}
                      {!reviewedRequest ? <button className="button" disabled={frozen} type="button" onClick={() => { invalidateDraft(); changeMode("type", true); }}>Edit instruction</button> : null}
                      <button className="button" disabled={frozen} type="button" onClick={() => { clearRequestReview(); cancelVoice(); setPrompt(""); }}>Cancel</button>
                    </div>
                    {!/^0x[0-9a-f]{40}$/i.test(VAULT) || CHAIN !== 296 ? <p className="muted">Wallet authorization needs a configured Hedera testnet vault.</p> : null}
                    {sessionId === "" ? <button className="button justify-self-start" onClick={openWallet}>Set customer session</button> : null}
                  </section>
                  <div className="stack">
                    <section className="panel opal stack">
                      <p className="overline">Recommended agent</p>
                      <h2>{suggested?.ensName ?? "Recommendation unavailable"}</h2>
                      {reason ? <p className="muted">{reason}</p> : null}
                      {suggested?.terminalSamples === 0 ? <p className="muted">Verified settlement history is insufficient.</p> : null}
                      <button ref={quoteButtonRef} className="button justify-self-start" type="button" onClick={() => showComparison(!compare)} aria-expanded={compare}>{compare ? "Hide offers" : "Compare agents"} <Icon name="arrow" size={16} /></button>
                    </section>
                    {!dismissed && (insight !== null || insightNote !== "") ? (
                      <section className="panel stack" aria-label="Payment intelligence">
                        <div className="button-row justify-between"><h2 className="panel-title">Payment intelligence</h2><button className="icon-button" aria-label="Dismiss suggestion" onClick={() => setDismissed(true)}><Icon name="close" size={16} /></button></div>
                        {insight?.purposeSource ? <p className="muted">{readable(insight.purpose)} · {insight.purposeSource === "EXPLICIT" ? "Stated by you" : insight.purposeSource === "USER_CONFIRMED" ? "Corrected by you" : "Inferred"}</p> : null}
                        <ul className="muted space-y-2">{insight?.lines.map((line) => <li key={line}>{line}</li>)}</ul>
                        {insightNote ? <p className="muted" role="status">{insightNote}</p> : null}
                        {insight?.riskSuggestion && !frozen ? <button className="button justify-self-start" onClick={applySuggestion}>Apply {PREFERENCE_LABEL[insight.riskSuggestion.suggested]}</button> : null}
                        {!reviewedRequest ? <form className="stack" onSubmit={(event) => {
                          event.preventDefault();
                          if (!frozen && purposeCorrection.trim()) { voice.read("Purpose is " + purposeCorrection.trim(), null); setPurposeCorrection(""); }
                        }}>
                          <label className="field-label">Correct payment purpose<input className="field" value={purposeCorrection} maxLength={70} onChange={(event) => setPurposeCorrection(event.target.value)} placeholder="For example, rent" disabled={frozen} /></label>
                          <div className="button-row"><button className="button" type="submit" disabled={frozen || !purposeCorrection.trim()}>Update purpose</button><button className="button" type="button" onClick={() => navigate("memory")}>Manage memory</button></div>
                        </form> : null}
                      </section>
                    ) : null}
                  </div>
                </div>
                {compare ? <div tabIndex={-1} ref={compareRef}><Marketplace market={market} lines={insight?.lines ?? []} onBack={() => showComparison(false)} /></div> : null}
              </>
            ) : null}
            {authMessage || walletIntent || lockHash ? <section className="panel stack" aria-label="Wallet authorization">
              <h2>Wallet authorization</h2>
              {authMessage ? <p className="muted" role="status">{authMessage}</p> : null}
              {intentId ? <p className="identifier text-xs">{intentId}</p> : null}
              {lockHash ? <>
                <LockStatus hash={lockHash} rpcUrl={process.env.NEXT_PUBLIC_CHAIN_RPC_URL ?? ""} explorerTxUrl={EXPLORER} expectedVault={VAULT} expectedIntent={walletIntent?.intentId} onOrder={observeOrder} onReverted={setLockFailed} />
                {accepted?.orderId || lockFailed ? <div className="button-row">{accepted?.orderId ? <button className="button primary" onClick={() => navigate("activity")}>Open Activity</button> : null}<button className="button" onClick={() => { setLockHash(null); setLockFailed(false); setWalletIntent(null); clearRequestReview(); cancelVoice(); setPrompt(""); setAuthMessage(""); }}>New payment</button></div> : null}
              </> : walletIntent ? <>
                <LockButton intent={walletIntent} vaultAddress={VAULT} chainId={CHAIN} quoteDeadline={quoteDeadline?.toString()} onSubmitted={setLockHash}
                  onCancel={() => { setWalletIntent(null); clearRequestReview(); cancelVoice(); setAuthMessage("Wallet review closed. The accepted intent remains available in Activity."); }} />
              </> : null}
            </section> : null}
            {action === "SEND" && !frozen && !reviewedRequest ? <>
              <details className="panel">
        <summary className="flex min-h-11 items-center text-sm font-semibold">Enter INR payout details manually</summary>
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            readInstruction(prompt, true);
          }}
        >
          <label className="field-label">
            Contact
            <select className="field" value={form.contactId ?? ""} onChange={(event) => editForm({ ...form, contactId: event.target.value === "" ? null : event.target.value })}>
              <option value="">Prompt or chip</option>
              {contacts.map((contact) => <option key={contact.id} value={contact.id}>{contact.name}</option>)}
            </select>
          </label>
          <label className="field-label">
            Preference
            <select
              className="field"
              value={form.preference ?? ""}
              onChange={(event) => editForm({
                ...form,
                preference: event.target.value === "" ? null : event.target.value as FormInput["preference"],
              })}
            >
              <option value="">Balanced, unless the instruction says otherwise</option>
              <option value="BALANCED">Balanced</option>
              <option value="AGGRESSIVE">Best rate</option>
              <option value="CONSERVATIVE">Most reliable</option>
            </select>
          </label>
          <label className="field-label">
            Amount
            <input className="field" inputMode="decimal" value={form.amount} onChange={(event) => editForm({ ...form, amount: event.target.value })} />
          </label>
          <label className="field-label">
            Currency
            <select className="field" value={form.currency} onChange={(event) => editForm({ ...form, currency: event.target.value === "INR" ? "INR" : "USDC" })}>
              <option value="USDC">USDC</option>
              <option value="INR">INR</option>
            </select>
          </label>
          <button className="button sm:col-span-2" type="submit">Preview this form</button>
        </form>
      </details>
              <Link href="/pay" className="example justify-self-start">Open wallet payout form <Icon name="arrow" size={15} /></Link>
            </> : null}
          </div>
        )}
      </main>

      <dialog ref={walletDialogRef} className="dialog panel stack" aria-labelledby="wallet-settings-title">
        <div className="dialog-header"><h2 id="wallet-settings-title">Wallet and session</h2><button type="button" className="icon-button" aria-label="Close wallet settings" onClick={() => walletDialogRef.current?.close()}><Icon name="close" /></button></div>
        <p className="muted">Hedera testnet</p>
        {wallet ? <p className="identifier text-sm">{wallet}</p> : null}
        <div><button className="button" type="button" disabled={walletBusy} onClick={() => void connectWallet()}>{walletBusy ? "Connecting…" : wallet ? "Reconnect wallet" : "Connect wallet"}</button></div>
        {walletNote ? <p className="muted" role="status">{walletNote}</p> : null}
        <form className="stack" onSubmit={(event) => void saveSession(event)}>
          <label className="field-label">Customer session token<input className="field" type="password" autoComplete="off" value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} disabled={frozen} /></label>
          <p className="muted">Your session loads offers, payment history and saved preferences for this tab.</p>
          {sessionError ? <p className="error-text" role="alert">{sessionError}</p> : null}
          <div><button className="button primary" type="submit" disabled={frozen || contactBusy || sendingRequest || sessionBusy}>Save session</button></div>
        </form>
      </dialog>
      <dialog ref={contactDialogRef} className="dialog panel opal stack" aria-labelledby="contact-editor-title">
        <div className="dialog-header"><h2 id="contact-editor-title">{contactDialog === "remove" ? "Remove contact?" : editId ? "Edit contact" : "Add sandbox contact"}</h2><button type="button" className="icon-button" aria-label="Close contact dialog" onClick={() => contactDialogRef.current?.close()}><Icon name="close" /></button></div>
        {contactDialog === "remove" ? <><p>Remove {contactName}? Recorded payments stay in Activity.</p>{contactError ? <p className="error-text" role="alert">{contactError}</p> : null}<div className="button-row"><button className="button primary" type="button" disabled={contactBusy} onClick={() => void removeContact()}>Remove contact</button><button className="button" type="button" onClick={() => contactDialogRef.current?.close()}>Keep contact</button></div></>
          : <form className="stack" onSubmit={(event) => void addContact(event)}>
            <label className="field-label">Name or nickname<input className="field" value={contactName} maxLength={40} autoComplete="off" onChange={(event) => setContactName(event.target.value)} required /></label>
            <label className="field-label">Sandbox UPI<input className="field" value={contactUpi} maxLength={120} autoComplete="off" spellCheck={false} onChange={(event) => setContactUpi(event.target.value)}
              placeholder={contacts.find((item) => item.id === editId)?.record?.destination ?? ""} /></label>
            <label className="field-label">Payer wallet for requests<input className="field identifier" value={contactPayer} maxLength={42} autoComplete="off" onChange={(event) => setContactPayer(event.target.value)} /></label>
            <p className="muted">{sessionId ? "Your contact book is private. Leave an existing UPI blank to keep it." : "Set a customer session to save contacts across tabs."}</p>
            {contactError ? <p className="error-text" role="alert">{contactError}</p> : null}
            <div><button className="button primary" type="submit" disabled={contactBusy}>Save contact</button></div>
          </form>}
      </dialog>
    </Workspace>
  );
}
