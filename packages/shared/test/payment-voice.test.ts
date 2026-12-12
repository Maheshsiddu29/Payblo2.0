import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePaymentDraft, reviewPayment, type PaymentDraft, type PaymentReview, type SessionContact, type SpeechPrep } from "../src/payment-draft.ts";
import {
  HIGH_VALUE_USDC,
  LIVE_PAYOUT_ENABLED,
  bindWallet,
  createVoiceSession,
  maskDestination,
  reduceVoice,
  type VoiceSession,
} from "../src/payment-voice.ts";

const MOM: SessionContact = { id: "c-mom", name: "Mom", upi: "mom.payee@okbank" };
const ASSET = `0x${"ab".repeat(20)}`;
const NOW = 1_700_000_000n;
const FX = { paiseNumerator: 8_300n, usdcDenominator: 1_000_000n, observedAt: NOW, maxAgeSeconds: 60n };
const FEE = { feeUsdc: 1_000_000n };
const WALLET = bindWallet("customer-token");
const NETWORK = "configured-testnet";

/**
 * Compiles a prompt into the pieces a voice final event needs.
 *
 * Inputs:
 *   prompt - Customer instruction.
 *   amountUsdc - Optional replacement used for a high-value draft.
 *
 * Returns:
 *   The speech reading, draft, and review.
 *
 * Errors: None.
 */
function compiled(prompt: string, amountUsdc?: string): { speech: SpeechPrep; draft: PaymentDraft; review: PaymentReview } {
  const result = compilePaymentDraft({
    prompt,
    contacts: [MOM],
    lastPayment: null,
    form: null,
    selectedContactId: null,
  });
  const draft = amountUsdc === undefined ? result.draft : { ...result.draft, amountUsdc };
  return { speech: result.speech, draft, review: reviewPayment(draft, FX, FEE, NOW, ASSET) };
}

/**
 * Puts a session on a spoken preview for a small new recipient.
 *
 * Inputs:
 *   prompt - Instruction that should price with the test rate.
 *
 * Returns:
 *   A session in AWAITING_CONFIRMATION.
 *
 * Errors:
 *   AssertionError - If the preview never became ready.
 */
function awaiting(prompt = "Send 10 USDC to Mom."): VoiceSession {
  const piece = compiled(prompt);
  assert.equal(piece.review.readyToAuthorize, true);
  let session = reduceVoice(createVoiceSession("tab-1"), { type: "START_LISTENING" });
  session = reduceVoice(session, {
    type: "FINAL",
    id: "utterance-1",
    text: prompt,
    speech: piece.speech,
    draft: piece.draft,
    review: piece.review,
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  });
  assert.equal(session.state, "PREVIEW_READY");
  return reduceVoice(session, {
    type: "SPOKEN",
    summary: "Send to Mom. Say confirm if this is the payment.",
    nonce: "nonce-1",
    expiresAt: NOW + 45n,
  });
}

test("an interim transcript and a duplicate final do not create another draft", () => {
  let session = reduceVoice(createVoiceSession("tab-1"), { type: "START_LISTENING" });
  session = reduceVoice(session, { type: "INTERIM" });
  assert.equal(session.version, 0);
  assert.equal(session.draft, null);
  const piece = compiled("Send 10 USDC to Mom.");
  const final = {
    type: "FINAL" as const,
    id: "once",
    text: "Send 10 USDC to Mom.",
    speech: piece.speech,
    draft: piece.draft,
    review: piece.review,
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  };
  session = reduceVoice(session, final);
  session = reduceVoice(session, final);
  assert.equal(session.version, 1);
  assert.equal(session.state, "PREVIEW_READY");
});

test("confirm does nothing without a preview, inside the request, or while Payblo is speaking", () => {
  let session = reduceVoice(createVoiceSession("tab-1"), { type: "START_LISTENING" });
  session = reduceVoice(session, { type: "CONFIRM", id: "c1", text: "confirm", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(session.state, "LISTENING");
  session = awaiting();
  const embedded = reduceVoice(session, { type: "CONFIRM", id: "utterance-1", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(embedded.state, "AWAITING_CONFIRMATION");
  const speaking = reduceVoice({ ...session, speaking: true }, { type: "CONFIRM", id: "c2", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(speaking.state, "AWAITING_CONFIRMATION");
  const ownWords = reduceVoice(session, {
    type: "CONFIRM",
    id: "c3",
    text: session.spokenSummary ?? "",
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  });
  assert.equal(ownWords.state, "AWAITING_CONFIRMATION");
});

test("a new recipient must repeat the amount and recipient, and a bare confirm is not enough", () => {
  const session = awaiting();
  const bare = reduceVoice(session, { type: "CONFIRM", id: "c2", text: "confirm", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(bare.state, "AWAITING_CONFIRMATION");
  const named = reduceVoice(session, { type: "CONFIRM", id: "c3", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(named.state, "AUTHORIZING_WALLET");
  assert.equal(named.executionStarted, false);
  assert.equal(named.idempotencyKey?.startsWith("voice-"), true);
});

test("negated, expired, and replayed confirmations are rejected", () => {
  const session = awaiting();
  const negated = reduceVoice(session, { type: "CONFIRM", id: "c2", text: "Don't confirm", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(negated.state, "AWAITING_CONFIRMATION");
  const question = reduceVoice(session, { type: "CONFIRM", id: "c3", text: "Did you confirm?", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(question.state, "AWAITING_CONFIRMATION");
  const expired = reduceVoice(session, { type: "CONFIRM", id: "c4", text: "confirm 10 USDC to Mom", now: NOW + 46n, walletBinding: WALLET, network: NETWORK });
  assert.equal(expired.state, "AWAITING_CONFIRMATION");
  const accepted = reduceVoice(session, { type: "CONFIRM", id: "c5", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  const replay = reduceVoice(accepted, { type: "CONFIRM", id: "c6", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(replay.state, "AUTHORIZING_WALLET");
  assert.equal(replay.idempotencyKey, accepted.idempotencyKey);
});

test("a correction or a wallet change clears the confirmation", () => {
  const session = awaiting();
  const changed = compiled("Send 12 USDC to Mom.");
  const corrected = reduceVoice(session, {
    type: "FINAL",
    id: "utterance-2",
    text: "Send 12 USDC to Mom.",
    speech: changed.speech,
    draft: changed.draft,
    review: changed.review,
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  });
  assert.equal(corrected.nonce, null);
  assert.notEqual(corrected.version, session.version);
  assert.equal(corrected.state, "PREVIEW_READY");
  const moved = reduceVoice(session, { type: "CONFIRM", id: "c2", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: bindWallet("other-token"), network: NETWORK });
  assert.equal(moved.state, "PREVIEW_READY");
  assert.equal(moved.nonce, null);
});

test("wallet rejection, an unknown outcome, and a second submit do not start a payout", () => {
  assert.equal(LIVE_PAYOUT_ENABLED, false);
  const session = reduceVoice(awaiting(), { type: "CONFIRM", id: "c2", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  const rejected = reduceVoice(session, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown: false });
  assert.equal(rejected.state, "FAILED");
  assert.equal(rejected.executionStarted, false);
  const unknown = reduceVoice(session, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown: true });
  assert.equal(unknown.state, "NEEDS_RECONCILIATION");
  const again = reduceVoice(unknown, { type: "CONFIRM", id: "c3", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(again.state, "NEEDS_RECONCILIATION");
  const accepted = reduceVoice(session, { type: "WALLET", ok: true, intentId: `0x${"11".repeat(32)}`, orderVerified: false, unknown: false });
  assert.equal(accepted.state, "COMPLETED");
  assert.equal(accepted.executionStarted, false);
  assert.equal(accepted.intentId, `0x${"11".repeat(32)}`);
});

test("a high-value payment and a denied microphone stay unauthorized", () => {
  const piece = compiled("Send 10 USDC to Mom.", HIGH_VALUE_USDC.toString());
  let session = reduceVoice(createVoiceSession("tab-1"), { type: "START_LISTENING" });
  session = reduceVoice(session, {
    type: "FINAL",
    id: "big",
    text: "Send 1000 USDC to Mom.",
    speech: piece.speech,
    draft: piece.draft,
    review: piece.review,
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  });
  session = reduceVoice(session, { type: "SPOKEN", summary: "high value", nonce: "n", expiresAt: NOW + 45n });
  const bare = reduceVoice(session, { type: "CONFIRM", id: "c2", text: "confirm", now: NOW, walletBinding: WALLET, network: NETWORK });
  assert.equal(bare.state, "AWAITING_CONFIRMATION");
  const denied = reduceVoice(createVoiceSession("tab-1"), { type: "MIC_DENIED" });
  assert.equal(denied.state, "FAILED");
  assert.equal(denied.draft, null);
});

test("a destination mask and a wallet binding do not reveal the UPI or the token", () => {
  const mask = maskDestination(MOM.upi);
  assert.equal(mask.includes("mom.payee"), false);
  assert.equal(mask.includes("@okbank"), false);
  const bound = bindWallet("customer-token");
  assert.equal(bound.includes("customer-token"), false);
  assert.notEqual(bound, bindWallet("other-token"));
});

/**
 * Checks that confirmation requires the exact active amount and cancellation supersedes it.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - An incorrect amount confirmed or cancellation retained authority.
 */
function confirmationMatchesAndCancels(): void {
  const session = awaiting("Send 10.5 USDC to Mom.");
  for (const text of ["confirm 110.5 USDC to Mom", "confirm 10 USDC to Mom", "confirm 10.5 USDC to Mother", "confirm 10.5 USDC to Mom?"]) {
    const rejected = reduceVoice(session, { type: "CONFIRM", id: "bad", text, now: NOW, walletBinding: WALLET, network: NETWORK });
    assert.equal(rejected.state, "AWAITING_CONFIRMATION");
  }
  const text = "Confirm 10.5 USDC to Mom. Wait, don’t send.";
  const cancelled = reduceVoice(session, {
    ...compiled(text),
    type: "FINAL",
    id: "cancel",
    text,
    now: NOW,
    walletBinding: WALLET,
    network: NETWORK,
  });
  assert.equal(cancelled.state, "CANCELLED");
  assert.equal(cancelled.draft, null);
  assert.equal(cancelled.previewHash, null);
  assert.equal(cancelled.nonce, null);
}

test("confirmation matches the exact current draft and cancellation revokes the preview", confirmationMatchesAndCancels);

/**
 * Exercises cancellation before submission and while a wallet result is outstanding.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - Authorization survived cancellation or a submitted result was lost.
 */
function cancelAtSubmissionBoundary(): void {
  const idle = reduceVoice(createVoiceSession("tab-1"), { type: "CANCEL", submissionPending: false });
  assert.equal(idle.state, "CANCELLED");
  const preview = awaiting();
  const confirmation = { type: "CONFIRM" as const, id: "c2", text: "confirm 10 USDC to Mom", now: NOW, walletBinding: WALLET, network: NETWORK };
  const authorized = reduceVoice(preview, confirmation);
  assert.equal(authorized.state, "AUTHORIZING_WALLET");
  for (const session of [preview, authorized]) {
    const cancelled = reduceVoice(session, { type: "CANCEL", submissionPending: false });
    assert.equal(cancelled.state, "CANCELLED");
    assert.equal(cancelled.draft, null);
    assert.equal(cancelled.review, null);
    assert.equal(cancelled.nonce, null);
    assert.equal(cancelled.previewHash, null);
    assert.equal(cancelled.idempotencyKey, null);
    assert.equal(reduceVoice(cancelled, confirmation).state, "CANCELLED");
  }
  const inFlight = reduceVoice(authorized, { type: "CANCEL", submissionPending: true });
  assert.equal(inFlight.state, "AUTHORIZING_WALLET");
  assert.equal(inFlight.review, null);
  assert.equal(inFlight.nonce, null);
  const completed = reduceVoice(inFlight, { type: "WALLET", ok: true, intentId: "fixture-intent", orderVerified: false, unknown: false });
  const settled = reduceVoice(completed, { type: "CANCEL", submissionPending: false });
  assert.equal(settled.state, "COMPLETED");
  assert.equal(settled.intentId, "fixture-intent");
  assert.equal(settled.submittedHash, authorized.previewHash);
  assert.equal(settled.draft, null);
}

test("cancelling revokes the preview and preserves the result of an in-flight submission", cancelAtSubmissionBoundary);
