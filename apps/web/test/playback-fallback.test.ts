import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { playBrowser, shouldUseBrowserPlayback } from "../lib/voice-playback.ts";

/**
 * Tests the opt-in policy at the point where Flash playback fails.
 * Inputs: None. Returns: Nothing. Errors: AssertionError when unintended speech is allowed.
 */
function creditFallback(): void {
  assert.equal(shouldUseBrowserPlayback("CREDITS_EXHAUSTED", true, false), true);
  assert.equal(shouldUseBrowserPlayback("CREDITS_EXHAUSTED", false, false), false);
  assert.equal(shouldUseBrowserPlayback("CREDITS_EXHAUSTED", true, true), false);
  for (const code of ["RATE_LIMITED", "TIMEOUT", "INVALID_CREDENTIALS", "quota_exceeded"]) {
    assert.equal(shouldUseBrowserPlayback(code, true, false), false);
  }
}

test("browser replies require opt-in and an unheard Flash credits failure", creditFallback);

/**
 * Exercises browser synthesis with isolated browser API stubs, including cancellation.
 * Inputs: t - Test context that restores the platform globals after the test.
 * Returns: Nothing. Errors: AssertionError when completion or cancellation is misreported.
 */
async function browserPlayback(t: TestContext): Promise<void> {
  class Utterance {
    readonly text: string;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;

    /** Creates a local speech request. Inputs: text - Reply text. Returns: Utterance. Errors: None. */
    constructor(text: string) {
      this.text = text;
    }
  }

  const speak = t.mock.fn<(speech: Utterance) => void>();
  const cancel = t.mock.fn();
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { setTimeout, clearTimeout, speechSynthesis: { speak, cancel } },
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", { configurable: true, value: Utterance });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "SpeechSynthesisUtterance");
  });

  const start = t.mock.fn();
  const completed = playBrowser("Review your payment in Payblo.", new AbortController().signal, start);
  const first = speak.mock.calls[0]?.arguments[0];
  assert.ok(first);
  assert.equal(first.text, "Review your payment in Payblo.");
  first.onstart?.();
  first.onend?.();
  await completed;
  assert.equal(start.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 0);

  const controller = new AbortController();
  const interrupted = playBrowser("Another reply.", controller.signal, start);
  controller.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  const second = speak.mock.calls[1]?.arguments[0];
  assert.ok(second);
  assert.equal(second.onend, null);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(cancel.mock.callCount(), 1);
}

test("browser playback reports actual audio start and cancels superseded replies", browserPlayback);
