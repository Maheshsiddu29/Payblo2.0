/**
 * Allows browser playback only for an opted-in reply that received a Flash credit error before audio.
 * Inputs: reason - Playback error code. enabled - User consent. started - Whether audio already played.
 * Returns: True when the browser may speak the reply. Errors: None.
 */
export function shouldUseBrowserPlayback(reason: string, enabled: boolean, started: boolean): boolean {
  return enabled && !started && reason === "CREDITS_EXHAUSTED";
}

/**
 * Plays the same reply using browser speech after generation fails.
 *
 * Inputs:
 *   text - Reply text.
 *   signal - Playback cancellation signal.
 *   playing - Receives the browser speech request timestamp.
 *
 * Returns: A promise that resolves only after playback completes.
 *
 * Errors:
 *   Error - Browser synthesis is unavailable or failed.
 */
export async function playBrowser(text: string, signal: AbortSignal, playing: (at: number) => void): Promise<void> {
  signal.throwIfAborted();
  if (window.speechSynthesis === undefined) throw new Error("Browser synthesis unavailable.");
  const speech = new SpeechSynthesisUtterance(text);
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("Playback timed out.")), 20_000);
    const abort = () => finish(signal.reason);

    /**
     * Clears a completed or cancelled browser speech attempt.
     *
     * Inputs:
     *   error - Failure when the browser did not finish playback.
     *
     * Returns: nothing.
     *
     * Errors: None. Rejects the owning promise on failure.
     */
    function finish(error?: unknown): void {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      speech.onstart = speech.onend = speech.onerror = null;
      if (error === undefined) resolve();
      else {
        window.speechSynthesis.cancel();
        reject(error);
      }
    }

    const start = performance.now();
    signal.addEventListener("abort", abort, { once: true });
    let started = false;
    speech.onstart = () => {
      started = true;
      playing(start);
    };
    speech.onend = () => finish(started ? undefined : new Error("Playback never started."));
    speech.onerror = () => finish(new Error("Browser speech failed."));
    window.speechSynthesis.speak(speech);
  });
}
