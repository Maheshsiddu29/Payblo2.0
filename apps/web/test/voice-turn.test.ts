import assert from "node:assert/strict";
import { test } from "node:test";
import { cancellationMessage, createTurnBuffer, voiceAction } from "../lib/voice-turn.ts";

/**
 * Exercises a natural pause split into two stable provider segments.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A partial was accepted or a turn was dispatched prematurely.
 */
function joinsSegments(): void {
  const buffer = createTurnBuffer();
  buffer.activity(100);
  buffer.revise("Hey Pablo, can you send", 0.1);
  assert.equal(buffer.boundary(1_000), null);
  buffer.commit("Hey Pablo, can you send 100 USDC to", 1_550);
  assert.equal(typeof buffer.boundary(1_710), "number");
  buffer.activity(1_700);
  buffer.revise("Mom", 0.95);
  assert.equal(buffer.boundary(2_000), null);
  buffer.commit("Mom?", 2_010);
  assert.equal(buffer.commit("Mom?", 2_030), false);
  assert.deepEqual(buffer.boundary(2_170), {
    text: "Hey Pablo, can you send 100 USDC to Mom?",
    startedAt: 100,
    endedAt: 1_700,
    committedAt: 2_010,
  });
  assert.equal(buffer.boundary(2_171), null);
}

/**
 * Checks display revisions and a follow-up that starts inside the quiet interval.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - Partial hypotheses leaked into a finalized turn.
 */
function latestStableText(): void {
  const buffer = createTurnBuffer();
  buffer.activity(1);
  buffer.revise("Send 500 USDC to Dad", 0.92);
  buffer.revise("Send 100 USDC to Mom", 0.92);
  assert.equal(buffer.display(), "Send 100 USDC to Mom");
  buffer.commit("Send 100 USDC to Mom.", 200);
  buffer.activity(320);
  assert.equal(typeof buffer.boundary(365), "number");
  buffer.revise("Actually, make it 200", 0.95);
  assert.equal(buffer.boundary(700), null);
  buffer.commit("Actually, make it 200.", 720);
  const result = buffer.boundary(880);
  assert.equal(typeof result === "object" && result?.text, "Send 100 USDC to Mom. Actually, make it 200.");
  buffer.activity(1_000);
  buffer.commit("How much will she receive?", 1_300);
  assert.equal(buffer.display(), "How much will she receive?");
  assert.equal(typeof buffer.boundary(1_800), "object");
}

/**
 * Routes payment, cancellation and questions while ignoring ordinary conversation.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A requested pattern took an unexpected action.
 */
function classifiesTurns(): void {
  assert.equal(voiceAction("Hey Pablo, can you send 100 USDC to Mom?"), "payment");
  assert.equal(voiceAction("Hey Pablo, um, I want to send, uh, five thousand, five thousand USDC to my brother."), "payment");
  assert.equal(voiceAction("Actually, make it 200."), "revise");
  assert.equal(voiceAction("How much will she receive?"), "receive");
  assert.equal(voiceAction("Wait, don’t send."), "cancel");
  assert.equal(voiceAction("Confirm. Wait, don't send."), "cancel");
  assert.equal(voiceAction("Confirm."), "confirm");
  assert.equal(voiceAction("Hey Payblo."), "ignore");
  assert.equal(voiceAction("Can you tell me about sending a postcard?"), "ignore");
}

/**
 * Checks that a complete cancellation takes the short predicted-turn path.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A cancellation was delayed like an unfinished send instruction.
 */
function cancellationLatency(): void {
  const buffer = createTurnBuffer();
  buffer.activity(100);
  buffer.revise("Wait, don't send.", 0.96);
  buffer.commit("Wait, don't send.", 200);
  assert.equal(typeof buffer.boundary(449), "number");
  assert.equal(typeof buffer.boundary(450), "object");
}

/**
 * Replays the reported cancellation both as one turn and as a separate final clause.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - An earlier instruction won, or a duplicate commit produced another turn.
 */
function cancelledCorrection(): void {
  const utterance = `Hey Pablo, um, can you send 300 USDC to Mom?
Actually make it, uh, 200 USDC.
No, actually, actually cancel it for now.`;
  const clauses = utterance.split("\n");
  for (const segments of [[utterance], clauses, [clauses[2]!]]) {
    const buffer = createTurnBuffer();
    assert.equal(buffer.boundary(50), null);
    for (const [index, segment] of segments.entries()) {
      const at = 100 + index * 40;
      buffer.activity(at);
      buffer.revise(segment, index === segments.length - 1 ? 0.95 : 0.2);
      assert.equal(buffer.boundary(at), null);
      buffer.commit(segment, at + 20);
      assert.equal(buffer.commit(segment, at + 25), false);
    }
    const turn = buffer.boundary(580);
    assert.ok(turn && typeof turn === "object");
    assert.equal(turn.text, segments.join(" "));
    assert.equal(voiceAction(turn.text), "cancel");
    assert.equal(buffer.boundary(580), null);
  }
  assert.equal(voiceAction("Please don't cancel it."), "ignore");
  assert.equal(voiceAction("How do I cancel it for now?"), "ignore");
  assert.equal(voiceAction("   "), "ignore");
}

/**
 * Checks that cancellation acknowledges each known submission outcome accurately.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A reply claimed the wrong status for an existing request.
 */
function cancellationStatuses(): void {
  assert.equal(cancellationMessage(null), "Okay, I’ve cancelled that request.");
  assert.match(cancellationMessage("pending"), /already in progress/);
  assert.match(cancellationMessage("settled"), /already accepted/);
  assert.match(cancellationMessage("settled"), /verify the payout status/);
  assert.match(cancellationMessage("unknown"), /can’t verify whether/);
  assert.match(cancellationMessage("failed"), /wasn’t confirmed/);
}

test("committed segments wait for a quiet boundary across a natural pause", joinsSegments);
test("partials replace each other and consecutive turns keep only stable text", latestStableText);
test("payment follow-ups route without treating other speech as payment", classifiesTurns);
test("a complete cancellation can respond within the predicted turn window", cancellationLatency);
test("the reported payment and correction yield one cancellation even when Scribe splits the turn", cancelledCorrection);
test("a cancellation acknowledgement uses the known intent status", cancellationStatuses);

/**
 * Checks that an uncommitted partial expires only after the recognition grace period.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A partial became a turn or a commit left behind a watchdog.
 */
function uncommittedTranscript(): void {
  const buffer = createTurnBuffer();
  assert.equal(buffer.commitTimeout(10), null);
  buffer.activity(20);
  buffer.revise("Send", 0.1, 40);
  assert.equal(buffer.boundary(1_000), null);
  assert.equal(buffer.commitTimeout(4_039), 1);
  buffer.activity(4_000);
  assert.equal(buffer.commitTimeout(4_040), 3_960);
  assert.equal(buffer.commitTimeout(8_000), 0);
  assert.equal(buffer.boundary(8_000), null);
  buffer.commit("Send money to someone.", 8_100);
  assert.equal(buffer.commitTimeout(8_101), null);
  buffer.revise("Send money to someone", 0.95, 8_200);
  assert.equal(buffer.commit("Send money to someone.", 8_300), false);
  assert.equal(buffer.commitTimeout(8_301), null);
  const turn = buffer.boundary(8_700);
  assert.ok(turn && typeof turn === "object");
  assert.equal(turn.text, "Send money to someone.");
}

test("uncommitted partials have an explicit timeout and never become a payment turn", uncommittedTranscript);
