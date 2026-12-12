import type { SubmitLock } from "@payblo/shared";

const PREDICTED_QUIET_MS = 350;
const OTHER_QUIET_MS = 650;
const CONTINUATION_QUIET_MS = 1_650;
const COMMIT_TIMEOUT_MS = 4_000;
const CANCEL_COMMAND = /(?:^|[.!?;,\n]\s*|\bno\s+)(?:(?:no|actually|wait|sorry|please|um+|uh+)[,\s]+)*(?:(?:can|could|would) you\s+)?cancel(?:\s+(?:it|that|this|(?:the|this|that) payment))?(?:\s+(?:for now|please))?\s*(?=$|[.!?;,\n])/i;

export type VoiceTurn = {
  text: string;
  startedAt: number | null;
  endedAt: number | null;
  committedAt: number;
};

/**
 * Removes an optional wake phrase or a greeting ahead of a spoken instruction.
 *
 * Inputs:
 *   text - Recognition text, including provider punctuation.
 *
 * Returns: Text suitable for classifying a turn inside an active session.
 *
 * Errors: None.
 */
export function withoutGreeting(text: string): string {
  return text.replace(/[‘’]/g, "'").trim()
    .replace(/^(?:hey|hi|hello)\s+(?:payblo|pablo)\b[,.:!?\s]*/i, "")
    .replace(/^(?:hey|hi|hello)[,.!:?]+\s*/i, "").trim();
}

/**
 * Identifies speech that trails off before stating a complete thought.
 *
 * Inputs:
 *   raw - Committed recognition text.
 *
 * Returns: True for fillers and syntactically unfinished segments.
 *
 * Errors: None.
 */
export function incompleteSpeech(raw: string): boolean {
  const words = withoutGreeting(raw).replace(/[^\p{L}\p{N}' -]+$/u, "").trim();
  return /^(?:(?:um+|uh+|hmm+|er+|ah+|actually|well|so|you know|let me think)[,\s]*)+$/i.test(words) ||
    /\b(?:to|from|my|and|or|for|make it|actually|um+|uh+)$/i.test(words) ||
    /^(?:u[ .-]+s(?:[ .-]+d)?|i(?:'m| am)\s+(?:sending|paying|transferring))$/i.test(words);
}

/**
 * Holds committed segments until a separate, quiet conversation boundary.
 *
 * Inputs: none.
 *
 * Returns: A buffer for one recognition cycle. Partial text is for display only.
 *
 * Errors: None.
 */
export function createTurnBuffer() {
  let segments: string[] = [];
  let partial = "";
  let predicted = false;
  let pendingPartial = false;
  let partialStartedAt = 0;
  let startedAt: number | null = null;
  let endedAt: number | null = null;
  let committedAt = 0;
  let endedBeforeCommit: number | null = null;

  return {
    /**
     * Records approximate speech onset and end from microphone energy.
     *
     * Inputs:
     *   now - Most recent audible frame, in performance milliseconds.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    activity(now: number): void {
      startedAt ??= now;
      endedAt = now;
    },

    /**
     * Updates display text and the prediction for the current segment.
     *
     * Inputs:
     *   text - Latest replaceable transcript.
     *   probability - Scribe's end-of-turn probability, or null.
     *   now - Arrival time in performance milliseconds.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    revise(text: string, probability: number | null, now = performance.now()): void {
      if (text.trim() === "") return;
      if (!pendingPartial) partialStartedAt = now;
      partial = text.trim();
      pendingPartial = true;
      predicted = probability !== null && probability >= 0.9;
    },

    /**
     * Adds stable text while ignoring a repeated commit event.
     *
     * Inputs:
     *   text - Committed segment.
     *   now - Arrival time, in performance milliseconds.
     *
     * Returns: True if the buffer changed.
     *
     * Errors: None.
     */
    commit(text: string, now: number): boolean {
      const segment = text.trim();
      if (segment === "") return false;
      const repeated = segment === segments.at(-1);
      if (repeated && (partial === "" || partial.replace(/[.!?]+$/, "") !== segment.replace(/[.!?]+$/, ""))) return false;
      pendingPartial = false;
      partial = "";
      if (!repeated) segments.push(segment);
      committedAt = now;
      endedBeforeCommit = endedAt;
      return !repeated;
    },

    /**
     * Keeps an uncommitted segment out of payment handling while waiting for Scribe.
     *
     * Inputs:
     *   now - Current time in performance milliseconds.
     *
     * Returns: Milliseconds before reporting a missing commit, or null without a partial.
     *
     * Errors: None.
     */
    commitTimeout(now: number): number | null {
      return pendingPartial ? Math.max(0, Math.max(endedAt ?? 0, partialStartedAt) + COMMIT_TIMEOUT_MS - now) : null;
    },

    /**
     * Produces the current speech-to-text display without rewriting the words.
     *
     * Inputs: none.
     *
     * Returns: Committed text followed by the current partial.
     *
     * Errors: None.
     */
    display(): string {
      return [...segments, partial].filter(Boolean).join(" ");
    },

    /**
     * Yields a single committed turn after a quiet boundary.
     *
     * Inputs:
     *   now - Current time in performance milliseconds.
     *
     * Returns: A finalized turn, or a delay in milliseconds before the next check.
     *
     * Errors: None.
     */
    boundary(now: number): VoiceTurn | number | null {
      if (segments.length === 0 || pendingPartial) return null;
      const text = segments.join(" ");
      const cancelled = voiceAction(text) === "cancel" && !/\bwait\s*[,.!?]*$/i.test(text);
      const continuation = !cancelled && (incompleteSpeech(text) || /\b(?:send|pay|wait)\s*[,.:!?]*$/i.test(text) ||
        /\b(?:send|pay)\b.*\b(?:\d[\d,]*(?:\.\d+)?|hundred|thousand|usdc|inr)\s*[,.:!?]*$/i.test(text) &&
          !/\bto\s+(?:my\s+)?[a-z][a-z'-]*\b/i.test(text));
      const quiet = continuation ? CONTINUATION_QUIET_MS : predicted ? PREDICTED_QUIET_MS : OTHER_QUIET_MS;
      // A predicted commit can arrive after the needed quiet interval has already elapsed.
      const readyAt = Math.max(committedAt + 160, (endedAt ?? committedAt) + quiet);
      if (readyAt > now) return readyAt - now;
      const turn = { text, startedAt, endedAt: endedBeforeCommit, committedAt };
      segments = [];
      partial = "";
      predicted = false;
      startedAt = null;
      endedAt = null;
      committedAt = 0;
      endedBeforeCommit = null;
      return turn;
    },
  };
}

/**
 * Recognizes supported follow-ups before routing a voice turn to the compiler.
 *
 * Inputs:
 *   text - Finalized voice transcript.
 *
 * Returns: The supported conversation action, or "ignore" for unrelated speech.
 *
 * Errors: None.
 */
export function voiceAction(text: string): "cancel" | "receive" | "revise" | "payment" | "confirm" | "ignore" {
  const words = withoutGreeting(text);
  if (CANCEL_COMMAND.test(words) || /\b(?:don'?t send|do not send|never ?mind|forget it)\b/i.test(words) ||
    /^(?:wait|stop)[.!?]*$/i.test(words)) return "cancel";
  if (/^(?:and\s+)?(?:how much|what amount)\b.*\b(?:receive|get)\b[^.!?]*[.!?]*$/i.test(words)) return "receive";
  if (/^(?:(?:actually|sorry)[,.:!?\s]+)?(?:make it|change (?:it|the amount) to)\b/i.test(words)) return "revise";
  if (/^(?:(?:um+|uh+|please)[,\s]+)*(?:(?:can|could|would) you |i (?:want|need|would like) to )?(?:send|pay)\b/i.test(words) ||
    /^(?:i want|make sure)\b[^.!?]+\bto receive\b/i.test(words) ||
    /\b(?:skip|bypass)\b.*\b(?:wallet|authorization|review)\b/i.test(words)) return "payment";
  if (/\bconfirm\b/i.test(words)) return "confirm";
  return "ignore";
}

/**
 * Acknowledges a cancellation using only the submission status known to this tab.
 *
 * Inputs:
 *   status - Local intent submission phase, unknown outcome, or null before submission.
 *
 * Returns: One acknowledgement suitable for both the screen and speech.
 *
 * Errors: None.
 */
export function cancellationMessage(status: SubmitLock["phase"] | "unknown" | null): string {
  switch (status) {
    case "pending": return "That payment request is already in progress. I’m waiting for the result.";
    case "settled": return "That payment request was already accepted. I can’t cancel it here or verify the payout status.";
    case "unknown": return "I can’t verify whether that payment request went through.";
    case "failed": return "I’ve cleared the draft. The payment request wasn’t confirmed.";
    case null: return "Okay, I’ve cancelled that request.";
  }
}
