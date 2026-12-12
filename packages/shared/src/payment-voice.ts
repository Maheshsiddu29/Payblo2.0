/**
 * Voice conversation for one payment draft.
 *
 * Speech is compiled by the existing payment draft parser. A spoken "confirm"
 * is matched here, not by a model. It is not a wallet signature.
 * Live payout stays off while EX-02 and EX-03 are unresolved.
 */

import { keccak256, toBytes } from "viem";
import { formatRupees, formatUsdc, type PaymentDraft, type PaymentReview, type SpeechPrep } from "./payment-draft.ts";

/** Silence after which a finalized utterance is submitted. Milliseconds. */
export const VOICE_SILENCE_MS = 1_200;

/** How long a spoken preview may be confirmed. Seconds. */
export const CONFIRM_WINDOW_SECONDS = 45n;

/** Debits at or above this native USDC amount need the amount and recipient repeated. */
export const HIGH_VALUE_USDC = 1_000_000_000n;

/** EX-02 and EX-03 are unresolved, so voice cannot start a live payout. */
export const LIVE_PAYOUT_ENABLED = false;

export const CONVERSATION_INTENT = {
  PAYMENT_INTENT: "PAYMENT_INTENT",
  REQUEST_INTENT: "REQUEST_INTENT",
  UPDATE_DRAFT: "UPDATE_DRAFT",
  GENERAL_CONVERSATION: "GENERAL_CONVERSATION",
  CLARIFICATION: "CLARIFICATION",
  AGENT_QUESTION: "AGENT_QUESTION",
  PAYMENT_HISTORY_QUESTION: "PAYMENT_HISTORY_QUESTION",
  CONFIRMATION: "CONFIRMATION",
  CANCELLATION: "CANCELLATION",
  UNKNOWN: "UNKNOWN",
} as const;

export type ConversationIntent = keyof typeof CONVERSATION_INTENT;

export const VoiceState = {
  IDLE: "IDLE",
  LISTENING: "LISTENING",
  INTERPRETING: "INTERPRETING",
  NEEDS_CLARIFICATION: "NEEDS_CLARIFICATION",
  PREVIEW_READY: "PREVIEW_READY",
  AWAITING_CONFIRMATION: "AWAITING_CONFIRMATION",
  AUTHORIZING_WALLET: "AUTHORIZING_WALLET",
  PROCESSING: "PROCESSING",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
  FAILED: "FAILED",
  NEEDS_RECONCILIATION: "NEEDS_RECONCILIATION",
} as const;

export type VoiceState = (typeof VoiceState)[keyof typeof VoiceState];

const NEXT: Readonly<Record<VoiceState, readonly VoiceState[]>> = {
  IDLE: ["LISTENING", "FAILED"],
  LISTENING: ["INTERPRETING", "IDLE", "FAILED", "CANCELLED"],
  INTERPRETING: ["NEEDS_CLARIFICATION", "PREVIEW_READY", "CANCELLED", "FAILED"],
  NEEDS_CLARIFICATION: ["LISTENING", "INTERPRETING", "CANCELLED", "IDLE"],
  PREVIEW_READY: ["AWAITING_CONFIRMATION", "INTERPRETING", "CANCELLED", "LISTENING"],
  AWAITING_CONFIRMATION: ["AUTHORIZING_WALLET", "INTERPRETING", "CANCELLED", "PREVIEW_READY", "FAILED"],
  AUTHORIZING_WALLET: ["COMPLETED", "FAILED", "NEEDS_RECONCILIATION"],
  PROCESSING: ["COMPLETED", "FAILED", "NEEDS_RECONCILIATION"],
  COMPLETED: ["IDLE"],
  CANCELLED: ["IDLE"],
  FAILED: ["IDLE"],
  NEEDS_RECONCILIATION: ["IDLE"],
};

export type VoiceSession = {
  state: VoiceState;
  sessionId: string;
  version: number;
  draft: PaymentDraft | null;
  review: PaymentReview | null;
  previewHash: string | null;
  walletBinding: string | null;
  network: string | null;
  requestUtteranceId: string | null;
  seenFinalIds: readonly string[];
  speaking: boolean;
  spokenSummary: string | null;
  nonce: string | null;
  usedNonce: string | null;
  confirmExpiresAt: bigint | null;
  idempotencyKey: string | null;
  submittedHash: string | null;
  paidContactIds: readonly string[];
  intentId: string | null;
  executionStarted: false;
  message: string | null;
};

export type VoiceEvent =
  | { type: "START_LISTENING" }
  | { type: "STOP" }
  | { type: "CANCEL"; submissionPending: boolean }
  | { type: "MIC_DENIED" }
  | { type: "INTERIM" }
  | { type: "SPEAK_START" }
  | { type: "SPEAK_END" }
  | {
      type: "FINAL";
      id: string;
      text: string;
      speech: SpeechPrep;
      draft: PaymentDraft;
      review: PaymentReview;
      now: bigint;
      walletBinding: string;
      network: string | null;
    }
  | { type: "SPOKEN"; summary: string; nonce: string; expiresAt: bigint }
  | { type: "CONFIRM"; id: string; text: string; now: bigint; walletBinding: string; network: string | null }
  | { type: "WALLET"; ok: boolean; intentId: string | null; orderVerified: boolean; unknown: boolean }
  | { type: "RESET" };

/**
 * Starts a conversation with no draft and no authority.
 *
 * Inputs:
 *   sessionId - Id for this browser tab. It is not a wallet.
 *   paidContactIds - Contacts with verified payments in this tab.
 *
 * Returns:
 *   An IDLE session. executionStarted is false.
 *
 * Errors: None.
 */
export function createVoiceSession(sessionId: string, paidContactIds: readonly string[] = []): VoiceSession {
  return {
    state: "IDLE",
    sessionId,
    version: 0,
    draft: null,
    review: null,
    previewHash: null,
    walletBinding: null,
    network: null,
    requestUtteranceId: null,
    seenFinalIds: [],
    speaking: false,
    spokenSummary: null,
    nonce: null,
    usedNonce: null,
    confirmExpiresAt: null,
    idempotencyKey: null,
    submittedHash: null,
    paidContactIds,
    intentId: null,
    executionStarted: false,
    message: null,
  };
}

/**
 * Moves to the next state when that edge is allowed.
 *
 * Inputs:
 *   session - Current conversation.
 *   next - Requested state.
 *
 * Returns:
 *   The moved session, or null when the edge is not allowed.
 *
 * Errors: None.
 */
function move(session: VoiceSession, next: VoiceState): VoiceSession | null {
  if (!NEXT[session.state].includes(next)) return null;
  return { ...session, state: next };
}

/**
 * Applies one voice event. Interim text and Payblo's own speech do not confirm.
 *
 * Inputs:
 *   session - Current conversation.
 *   event - A listening, transcript, speech, confirmation, or wallet result.
 *
 * Returns:
 *   The next session. Illegal events leave the state unchanged and set message.
 *
 * Errors: None.
 */
export function reduceVoice(session: VoiceSession, event: VoiceEvent): VoiceSession {
  if (event.type === "INTERIM") return session;
  if (event.type === "SPEAK_START") return { ...session, speaking: true };
  if (event.type === "SPEAK_END") return { ...session, speaking: false };
  if (event.type === "RESET") {
    const idle = move(session, "IDLE");
    return idle === null ? { ...session, message: "This conversation cannot be reset from here." } : { ...createVoiceSession(session.sessionId), paidContactIds: session.paidContactIds };
  }
  if (event.type === "MIC_DENIED") {
    if (session.state !== "IDLE" && session.state !== "LISTENING") {
      return { ...session, message: "The microphone is not part of this step." };
    }
    const next = move(session, "FAILED");
    return next === null
      ? session
      : { ...next, message: "Microphone permission was denied. Type the payment or use the form." };
  }
  if (event.type === "START_LISTENING") {
    if (session.speaking) return { ...session, message: "Payblo is speaking." };
    const next = move(session, "LISTENING");
    return next === null ? { ...session, message: "Listening cannot start from this step." } : { ...next, message: null };
  }
  if (event.type === "STOP") {
    if (session.state === "AWAITING_CONFIRMATION") {
      const held = move(session, "PREVIEW_READY");
      return held === null
        ? session
        : { ...held, nonce: null, confirmExpiresAt: null, message: "Voice confirmation was cleared." };
    }
    const stopped = session.state === "LISTENING" ? move(session, "IDLE") : null;
    return stopped === null ? session : { ...stopped, message: "Voice mode is off." };
  }
  if (event.type === "CANCEL") return cancelPreview(session, event.submissionPending);
  if (event.type === "FINAL") return applyFinal(session, event);
  if (event.type === "SPOKEN") return applySpoken(session, event);
  if (event.type === "CONFIRM") return applyConfirm(session, event);
  return applyWallet(session, event);
}

/**
 * Revokes the preview and leaves any already-submitted intent available for reconciliation.
 *
 * Inputs:
 *   session - Current payment conversation.
 *   submissionPending - True when the wallet result may still arrive.
 *
 * Returns: A conversation without voice approval authority.
 *
 * Errors: None.
 */
function cancelPreview(session: VoiceSession, submissionPending: boolean): VoiceSession {
  const awaitingResult = submissionPending && session.state === "AUTHORIZING_WALLET";
  const preserveOutcome = awaitingResult || session.state === "COMPLETED" || session.state === "NEEDS_RECONCILIATION";
  return {
    ...session,
    state: preserveOutcome ? session.state : "CANCELLED",
    // The wallet result still needs the attempted draft and its original binding.
    draft: awaitingResult ? session.draft : null,
    previewHash: awaitingResult ? session.previewHash : null,
    review: null,
    spokenSummary: null,
    requestUtteranceId: null,
    nonce: null,
    usedNonce: null,
    confirmExpiresAt: null,
    idempotencyKey: null,
    message: preserveOutcome ? session.message : "Request cancelled.",
  };
}

/**
 * Compiles one finalized utterance into the single active draft.
 *
 * Inputs:
 *   session - Current conversation.
 *   event - A final transcript and the draft the compiler already produced.
 *
 * Returns:
 *   The next session. A repeated final id is ignored.
 *
 * Errors: None.
 */
function applyFinal(session: VoiceSession, event: Extract<VoiceEvent, { type: "FINAL" }>): VoiceSession {
  if (session.seenFinalIds.includes(event.id)) return session;
  if (session.speaking) return { ...session, seenFinalIds: [...session.seenFinalIds, event.id] };
  if (event.text.trim() === "") return { ...session, seenFinalIds: [...session.seenFinalIds, event.id] };
  const seen = [...session.seenFinalIds, event.id];
  if (session.state === "AWAITING_CONFIRMATION" && !event.speech.cancelled && isConfirmAttempt(event.text) && !isNewPayment(event.text)) {
    return applyConfirm({ ...session, seenFinalIds: seen }, {
      type: "CONFIRM",
      id: event.id,
      text: event.text,
      now: event.now,
      walletBinding: event.walletBinding,
      network: event.network,
    });
  }
  const interpreting = move(session, "INTERPRETING");
  if (interpreting === null) return { ...session, seenFinalIds: seen, message: "A new instruction is not accepted in this step." };
  if (event.speech.cancelled) {
    return cancelPreview({ ...interpreting, seenFinalIds: seen }, false);
  }
  const version = session.version + 1;
  const blocked = event.draft.issues.length > 0 || !event.review.readyToAuthorize;
  const landed = move(interpreting, blocked ? "NEEDS_CLARIFICATION" : "PREVIEW_READY");
  if (landed === null) return interpreting;
  return {
    ...landed,
    seenFinalIds: seen,
    version,
    draft: event.draft,
    review: event.review,
    previewHash: null,
    walletBinding: event.walletBinding,
    network: event.network,
    requestUtteranceId: event.id,
    nonce: null,
    usedNonce: null,
    confirmExpiresAt: null,
    spokenSummary: null,
    idempotencyKey: null,
    message: blocked ? "The draft still needs an answer. Nothing was confirmed." : "Preview is ready to be spoken.",
  };
}

/**
 * Opens confirmation only after the summary has been spoken.
 *
 * Inputs:
 *   session - A session whose preview is ready.
 *   event - The summary text, nonce, and expiry.
 *
 * Returns:
 *   AWAITING_CONFIRMATION, or the same session when the preview is not ready.
 *
 * Errors: None.
 */
function applySpoken(session: VoiceSession, event: Extract<VoiceEvent, { type: "SPOKEN" }>): VoiceSession {
  if (session.state !== "PREVIEW_READY" || session.review?.readyToAuthorize !== true || session.draft === null) {
    return { ...session, message: "There is no complete preview to confirm." };
  }
  const hash = previewHash(session);
  const next = move(session, "AWAITING_CONFIRMATION");
  if (next === null || hash === null) return { ...session, message: "The preview could not be bound." };
  return {
    ...next,
    speaking: false,
    spokenSummary: event.summary,
    nonce: event.nonce,
    confirmExpiresAt: event.expiresAt,
    previewHash: hash,
    message: "Say confirm after this summary. That is not a signature.",
  };
}

/**
 * Accepts one matching confirmation for the current preview hash.
 *
 * Inputs:
 *   session - Conversation that may be awaiting confirmation.
 *   event - A new finalized utterance.
 *
 * Returns:
 *   AUTHORIZING_WALLET, or the same preview with the attempt rejected.
 *
 * Errors: None.
 */
function applyConfirm(session: VoiceSession, event: Extract<VoiceEvent, { type: "CONFIRM" }>): VoiceSession {
  if (session.speaking) return { ...session, message: "Payblo is still speaking." };
  if (session.state !== "AWAITING_CONFIRMATION") return { ...session, message: "There is no preview waiting for confirmation." };
  if (session.requestUtteranceId !== null && event.id === session.requestUtteranceId) {
    return { ...session, message: "Confirmation inside the original request was ignored." };
  }
  if (session.spokenSummary !== null && event.text.trim().toLowerCase() === session.spokenSummary.trim().toLowerCase()) {
    return { ...session, message: "Payblo's own summary cannot confirm a payment." };
  }
  if (session.previewHash === null || session.nonce === null || session.confirmExpiresAt === null || session.draft === null) {
    return { ...session, message: "This preview is not bound." };
  }
  if (event.now > session.confirmExpiresAt) return { ...session, message: "That confirmation expired. Ask for the preview again." };
  if (session.previewHash !== previewHash(session)) return { ...clearConfirmation(session), message: "The payment changed. Review the updated preview." };
  if (session.usedNonce === session.nonce || session.submittedHash === session.previewHash) {
    return { ...session, message: "That confirmation was already used." };
  }
  if (event.walletBinding !== session.walletBinding || event.network !== session.network) {
    return { ...clearConfirmation(session), message: "The wallet or network changed. The preview must be spoken again." };
  }
  const decision = matchConfirm(event.text, session);
  if (!decision.ok) return { ...session, message: decision.reason };
  const next = move(session, "AUTHORIZING_WALLET");
  if (next === null) return session;
  return {
    ...next,
    usedNonce: session.nonce,
    idempotencyKey: `voice-${session.previewHash}`,
    message: "The wallet still has to authorize this intent.",
  };
}

/**
 * Records the wallet result without starting a second payment.
 *
 * Inputs:
 *   session - A session in AUTHORIZING_WALLET.
 *   event - Whether the wallet accepted, and whether an order was verified.
 *
 * Returns:
 *   FAILED, NEEDS_RECONCILIATION, or COMPLETED. executionStarted stays false.
 *
 * Errors: None.
 */
function applyWallet(session: VoiceSession, event: Extract<VoiceEvent, { type: "WALLET" }>): VoiceSession {
  if (session.state !== "AUTHORIZING_WALLET") return { ...session, message: "No wallet authorization is in progress." };
  if (event.unknown) {
    const next = move(session, "NEEDS_RECONCILIATION");
    return next === null
      ? session
      : { ...next, submittedHash: session.previewHash, message: "The outcome is unknown. The same intent must be reconciled, not sent again." };
  }
  if (!event.ok || event.intentId === null) {
    const next = move(session, "FAILED");
    return next === null ? session : { ...next, message: "The wallet did not authorize the intent." };
  }
  if (!event.orderVerified || !LIVE_PAYOUT_ENABLED) {
    const next = move(session, "COMPLETED");
    const paid = session.draft?.contactId === null || session.draft?.contactId === undefined
      ? session.paidContactIds
      : [...session.paidContactIds, session.draft.contactId];
    return next === null
      ? session
      : {
          ...next,
          intentId: event.intentId,
          submittedHash: session.previewHash,
          paidContactIds: event.orderVerified ? paid : session.paidContactIds,
          executionStarted: false,
          message: event.orderVerified
            ? "The order was verified, and live payout execution is still off."
            : "The intent was accepted. No on-chain order was verified, so no payout was started.",
        };
  }
  return { ...session, message: "Live payout is disabled." };
}

/**
 * Drops a confirmation binding after a material change.
 *
 * Inputs:
 *   session - A session that was awaiting confirmation.
 *
 * Returns:
 *   PREVIEW_READY without a nonce, when that move is allowed.
 *
 * Errors: None.
 */
function clearConfirmation(session: VoiceSession): VoiceSession {
  const next = move(session, "PREVIEW_READY");
  if (next === null) return session;
  return { ...next, nonce: null, confirmExpiresAt: null, previewHash: null };
}

/**
 * True when the utterance is trying to confirm rather than state a new payment.
 *
 * Inputs:
 *   text - Finalized transcript.
 *
 * Returns:
 *   True when the word confirm is present and the utterance is not a new send.
 *
 * Errors: None.
 */
function isConfirmAttempt(text: string): boolean {
  return /\bconfirm\b/i.test(text);
}

/**
 * True when the utterance states a payment rather than only confirming one.
 *
 * Inputs:
 *   text - Finalized transcript.
 *
 * Returns:
 *   True when it tells Payblo to send or pay.
 *
 * Errors: None.
 */
function isNewPayment(text: string): boolean {
  return /\b(?:send|pay)\b/i.test(text);
}

/**
 * Decides whether this utterance is an acceptable confirmation.
 *
 * Inputs:
 *   text - Finalized transcript.
 *   session - The bound preview.
 *
 * Returns:
 *   ok true only for a clear affirmative that matches the value rules.
 *
 * Errors: None.
 */
function matchConfirm(text: string, session: VoiceSession): { ok: true } | { ok: false; reason: string } {
  const normalized = text.trim().toLowerCase().replace(/[‘’]/g, "'");
  if (/\b(?:did you confirm|don't confirm|do not confirm|don'?t confirm|wait|don't send|do not send)\b/.test(normalized)) {
    return { ok: false, reason: "That was not a confirmation." };
  }
  const prefix = /^(?:hey\s+(?:payblo|pablo)[,\s]+)?(?:yes[,\s]+)?confirm\b/.exec(normalized);
  if (prefix === null || /\?\s*$/.test(normalized)) {
    return { ok: false, reason: "Say confirm to continue. A model cannot authorize this." };
  }
  const draft = session.draft;
  if (draft === null) return { ok: false, reason: "There is no draft." };
  const high = draft.amountUsdc !== null && BigInt(draft.amountUsdc) >= HIGH_VALUE_USDC;
  const fresh = draft.contactId === null || !session.paidContactIds.includes(draft.contactId);
  const details = normalized.slice(prefix[0].length).replace(/^[,\s]+|[.!\s]+$/g, "");
  if ((high || fresh || details !== "") && !namesAmountAndRecipient(details, draft)) {
    return { ok: false, reason: "Repeat the amount and recipient. Confirm alone is not enough for this payment." };
  }
  return { ok: true };
}

/**
 * Checks that a high-value or new-recipient confirmation repeats both facts.
 *
 * Inputs:
 *   text - Lowercased confirmation.
 *   draft - The preview being confirmed.
 *
 * Returns:
 *   True when the exact amount and recipient name both appear.
 *
 * Errors: None.
 */
function namesAmountAndRecipient(text: string, draft: PaymentDraft): boolean {
  const name = draft.contactName?.toLowerCase() ?? "";
  const conflictingCurrency = draft.amountUsdc !== null ? /\b(?:inr|rupees?|paise)\b|₹/i : /\b(?:usdc|usd|dollars?)\b|\$/i;
  if (name === "" || conflictingCurrency.test(text) || /\b(?:actually|change|instead|make it|or)\b/i.test(text)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "u").test(text)) return false;
  const amount = draft.amountUsdc !== null
    ? formatUsdc(BigInt(draft.amountUsdc))
    : draft.amountInrPaise === null ? null : formatRupees(BigInt(draft.amountInrPaise));
  const tokens = text.match(/-?\d+(?:,\d{3})*(?:\.\d+)?/g) ?? [];
  return amount !== null && tokens.length === 1 && tokens[0]?.replace(/,/g, "").replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") === amount;
}

/**
 * Binds the spoken preview to this session, wallet, and network.
 *
 * Inputs:
 *   session - A preview with a ready review.
 *
 * Returns:
 *   A keccak256 hex hash, or null when the review is not ready.
 *
 * Errors: None.
 */
export function previewHash(session: VoiceSession): string | null {
  const review = session.review;
  if (review?.readyToAuthorize !== true || review.maxDebitUsdc === null || review.maxFeeUsdc === null || review.minInrPaise === null || review.deadlineSeconds === null) {
    return null;
  }
  const canonical = [
    session.sessionId,
    session.walletBinding ?? "",
    session.network ?? "",
    session.version.toString(),
    session.draft?.contactId ?? "",
    session.draft?.amountUsdc ?? "",
    session.draft?.amountInrPaise ?? "",
    review.contactName ?? "",
    review.settlementAsset ?? "",
    review.maxDebitUsdc.toString(),
    review.maxFeeUsdc.toString(),
    review.minInrPaise.toString(),
    review.preference,
    review.deadlineSeconds.toString(),
  ].join("|");
  return keccak256(toBytes(canonical));
}

/**
 * Hashes a customer credential without keeping the credential in the hash input's label.
 *
 * Inputs:
 *   credential - Bearer token or wallet id. Empty when the customer is signed out.
 *
 * Returns:
 *   A keccak256 hex digest.
 *
 * Errors: None.
 */
export function bindWallet(credential: string): string {
  return keccak256(toBytes(`payblo.voice.wallet.${credential}`));
}

/**
 * Hides a payment destination. The raw identifier is not returned.
 *
 * Inputs:
 *   destination - UPI or other recipient identifier.
 *
 * Returns:
 *   A short mask. A value that would still reveal the identifier becomes "saved contact".
 *
 * Errors: None.
 */
export function maskDestination(destination: string): string {
  const trimmed = destination.trim();
  if (trimmed.length < 4 || !trimmed.includes("@")) return "saved contact";
  const [local, domain] = trimmed.split("@");
  if (local === undefined || domain === undefined || local.length < 2) return "saved contact";
  const masked = `${local.slice(0, 1)}•••${local.slice(-1)}@${domain.slice(0, 1)}•••`;
  return masked.toLowerCase() === trimmed.toLowerCase() ? "saved contact" : masked;
}

/**
 * Builds the sentence Payblo speaks before confirmation can open.
 *
 * Inputs:
 *   recipient - Contact name.
 *   mask - Masked destination.
 *   asset - Settlement asset, or a not-configured label.
 *   maxDebit - Debit text.
 *   maxFee - Fee text.
 *   minReceive - Recipient minimum text.
 *   preference - Customer preference.
 *   network - Network label.
 *   expiry - Expiry text.
 *
 * Returns:
 *   One short summary. It tells the customer that confirm is not a signature.
 *
 * Errors: None.
 */
export function paymentSummary(input: {
  recipient: string;
  mask: string;
  asset: string;
  maxDebit: string;
  maxFee: string;
  minReceive: string;
  preference: string;
  network: string;
  expiry: string;
}): string {
  return `Send to ${input.recipient}, destination ${input.mask}. Asset ${input.asset}. Maximum debit ${input.maxDebit}. Maximum fee ${input.maxFee}. Minimum received ${input.minReceive}. Preference ${input.preference}. Network ${input.network}. Expiry ${input.expiry}. Say confirm if this is the payment. Confirm is not a signature.`;
}
