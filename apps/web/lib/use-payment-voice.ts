"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormInput } from "@payblo/shared";
import { ScribeError, startScribe, type ScribeSession } from "./scribe";
import { createTurnBuffer, type VoiceTurn } from "./voice-turn";
import { playBrowser, shouldUseBrowserPlayback } from "./voice-playback";

type Phase = "IDLE" | "LISTENING" | "PROCESSING" | "SPEAKING" | "AWAITING_CONFIRMATION" | "ERROR";
type TranscriptEntry = { id: number; speaker: "You" | "Payblo"; text: string };
type Engine = "ElevenLabs" | "Browser";
export type VoiceReply = {
  text: string;
  onSpoken?: () => void;
  interpret?: (signal: AbortSignal) => Promise<string | null>;
};
type SpeechRow = ArrayLike<{ transcript: string }> & { isFinal: boolean };
type Recognizer = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechRow> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  start: () => void;
  abort: () => void;
};

const API = "/api/payblo";
const ECHO_GUARD_MS = 160;
const PCM_RATE = 16_000;
const MIN_START_BYTES = 1_280;
const MAX_REPLY_BYTES = 1_000_000;
export const DEV_VOICE_TIMING = process.env.NODE_ENV === "development";
const NO_COMMIT = "I didn’t get a complete transcript. Please say that again.";
const SUSPEND_ERRORS = new Set(["microphone", "DISABLED", "MISSING_CREDENTIALS"]);
const REASONS: Record<string, string> = {
  microphone: "Check your microphone and browser permissions.",
  DISABLED: "ElevenLabs voice is disabled on the server.",
  MISSING_CREDENTIALS: "ElevenLabs voice is not configured.",
  VOICE_NOT_CONFIGURED: "Set an ElevenLabs voice ID to enable spoken replies.",
  INVALID_CREDENTIALS: "ElevenLabs rejected the server credential.",
  auth_error: "ElevenLabs rejected the session token.",
  CREDITS_EXHAUSTED: "ElevenLabs credits are exhausted.",
  quota_exceeded: "ElevenLabs credits are exhausted.",
  RATE_LIMITED: "ElevenLabs is rate limiting voice requests.",
  rate_limited: "ElevenLabs is rate limiting voice requests.",
  timeout: "ElevenLabs took too long to respond.",
  TIMEOUT: "ElevenLabs took too long to respond.",
};

/**
 * Measures a voice stage locally using timestamps only.
 *
 * Inputs:
 *   name - Fixed metric name.
 *   start - Start time in performance milliseconds.
 *   end - End time in performance milliseconds. Defaults to now.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
export function measureVoice(name: string, start: number | null, end = performance.now()): void {
  if (!DEV_VOICE_TIMING || start === null || end < start) return;
  const metric = `payblo.voice.${name}`;
  performance.clearMeasures(metric);
  performance.measure(metric, { start, end });
}

/**
 * Exposes local, redacted stage evidence without dumping utterances into the console.
 *
 * Inputs:
 *   stage - Fixed stage name.
 *   fields - Counts, typed status, and field-presence flags.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
export function traceConversation(stage: string, fields: Record<string, unknown>): void {
  if (!DEV_VOICE_TIMING) return;
  performance.clearMarks(`payblo.conversation.${stage}`);
  performance.mark(`payblo.conversation.${stage}`, { detail: fields });
}

/**
 * Keeps only routing vocabulary in a development transcript or reply sample.
 *
 * Inputs:
 *   text - Raw, normalized, or generated text kept in the current tab.
 *
 * Returns: A redacted token shape for local diagnostics.
 *
 * Errors: None.
 */
export function traceWords(text: string): string | undefined {
  if (!DEV_VOICE_TIMING) return undefined;
  const vocabulary = /^(?:i|i'm|send|sending|pay|paying|money|transfer|transferring|request|amount|usdc|inr|usd|coin|rupee|rupees|indian|currency|receive|recipient|confirm|cancel|actually|who|which|how|to|from|or|again|quote|draft)$/i;
  return text.split(/\s+/).slice(0, 30).map((token) => {
    const word = token.replace(/^[,.!?;:]+|[,.!?;:]+$/g, "");
    return vocabulary.test(word) ? word.toLowerCase() : /^-?\d[\d,.]*$/.test(word) ? "[amount]" : "[…]";
  }).join(" ");
}

/**
 * Owns microphone capture, turn assembly, playback, and provider switches.
 *
 * Inputs:
 *   onTurn - Accepts a finalized turn and returns its immediate reply.
 *   isAwaiting - Whether the payment reducer has bound a spoken preview.
 *   onStop - Clears any voice confirmation on a full stop.
 *   onCandidate - Prepares replaceable text in memory without changing the payment preview.
 *   sessionId - Selects the tab's optional customer session for voice rate limiting.
 *
 * Returns: Voice state, transcript display, diagnostics, and user controls.
 *
 * Errors: None. Local and provider failures are visible to the user.
 */
export function usePaymentVoice(
  onTurn: (text: string, form?: FormInput | null, channel?: "voice" | "typed") => VoiceReply | null,
  isAwaiting: () => boolean,
  onStop: () => void,
  onCandidate: (text: string) => void,
  sessionId: string,
) {
  const [phase, setPhase] = useState<Phase>("IDLE");
  const [enabled, setEnabled] = useState(false);
  const [muted, setMuted] = useState(false);
  const [connected, setConnected] = useState(false);
  const [turns, setTurns] = useState<TranscriptEntry[]>([]);
  const [engine, setEngine] = useState<Engine>("ElevenLabs");
  const [speakingEngine, setSpeakingEngine] = useState<Engine>("ElevenLabs");
  const [browserPlayback, setBrowserPlayback] = useState(false);
  const [note, setNote] = useState("");
  const [transcript, setTranscript] = useState("");
  const [replyText, setReplyText] = useState("");
  const [draftTranscript, setDraftTranscript] = useState("");
  const [counts, setCounts] = useState({ connections: 0, fallbacks: 0 });
  const [latency, setLatency] = useState<{ p50: number; p95: number; samples: number } | null>(null);
  const latest = useRef({ onTurn, isAwaiting, onStop, onCandidate, sessionId });
  const runtime = useRef({
    phase: "IDLE" as Phase,
    engine: "ElevenLabs" as Engine,
    speakingEngine: "ElevenLabs" as Engine,
    browserPlayback: false,
    enabled: false,
    muted: false,
    session: null as ScribeSession | null,
    connection: null as AbortController | null,
    opening: false,
    recognition: null as Recognizer | null,
    recognitionStopping: false,
    playback: null as AbortController | null,
    typedReply: null as AbortController | null,
    output: null as AudioContext | null,
    outputMeter: null as AnalyserNode | null,
    meterSamples: new Float32Array(256),
    micLevel: 0,
    micAt: 0,
    responseTimes: [] as number[],
    timer: 0,
    resumeTimer: 0,
    turn: createTurnBuffer(),
    firstPartial: false,
    firstAudioAt: null as number | null,
    pending: null as VoiceReply | null,
    transcriptId: 0,
    captureAt: null as number | null,
  });
  const state = runtime.current;
  useLayoutEffect(() => {
    latest.current = { onTurn, isAwaiting, onStop, onCandidate, sessionId };
  });

  /**
   * Updates the phase used by both the UI and async handlers.
   *
   * Inputs:
   *   next - Next voice phase.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function move(next: Phase): void {
    state.phase = next;
    setPhase(next);
  }

  /**
   * Checks whether an incoming transcript can be accepted.
   *
   * Inputs: none.
   *
   * Returns: True only during active capture in a visible tab.
   *
   * Errors: None.
   */
  function accepting(): boolean {
    return state.enabled && !state.muted && document.visibilityState === "visible" &&
      (state.phase === "LISTENING" || state.phase === "AWAITING_CONFIRMATION");
  }

  /**
   * Discards buffered fragments and gates the recognizer before any playback.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function pause(): void {
    window.clearTimeout(state.timer);
    window.clearTimeout(state.resumeTimer);
    state.resumeTimer = 0;
    state.turn = createTurnBuffer();
    state.firstPartial = false;
    state.firstAudioAt = null;
    state.micLevel = 0;
    state.session?.setCapture(false);
    const recognizer = state.recognition;
    if (recognizer !== null && !state.recognitionStopping) {
      state.recognitionStopping = true;
      recognizer.onresult = recognizer.onerror = recognizer.onspeechstart = recognizer.onspeechend = null;
      recognizer.abort();
    }
    setDraftTranscript("");
  }

  /**
   * Invalidates callbacks and releases the current provider connection.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function disconnect(): void {
    state.connection?.abort();
    state.connection = null;
    state.session = null;
    setConnected(false);
  }

  /**
   * Stops voice and invalidates all in-flight recognition and playback callbacks.
   *
   * Inputs:
   *   next - Phase to display after shutdown.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function stop(next: Phase = "IDLE"): void {
    state.enabled = false;
    state.muted = false;
    setMuted(false);
    state.pending = null;
    setEnabled(false);
    move(next);
    pause();
    disconnect();
    state.playback?.abort();
    state.playback = null;
    state.typedReply?.abort();
    state.typedReply = null;
    const output = state.output;
    state.output = null;
    state.outputMeter = null;
    if (output !== null) void output.close().catch(() => undefined);
    latest.current.onStop();
  }

  /**
   * Finishes a turn only from stable commits and plays its reply.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None. Playback failures are handled by playReply.
   */
  function settle(): void {
    if (!accepting()) return;
    const now = performance.now();
    const result = state.turn.boundary(now);
    if (result === null) {
      const wait = state.turn.commitTimeout(now);
      if (wait === null) return;
      if (wait > 0) {
        state.timer = window.setTimeout(settle, wait);
        return;
      }
      measureVoice("commit-timeout", state.firstAudioAt);
      setNote(NO_COMMIT);
      latest.current.onStop();
      pause();
      disconnect();
      resume();
      return;
    }
    if (typeof result === "number") {
      state.timer = window.setTimeout(settle, result);
      return;
    }
    setTranscript(result.text);
    const said = { id: ++state.transcriptId, speaker: "You", text: result.text } as const;
    setTurns((list) => [...list.slice(-39), said]);
    traceConversation("final", { input: "voice", text: traceWords(result.text), quietMs: Math.round(now - result.committedAt) });
    setNote((value) => value === NO_COMMIT ? "" : value);
    measureVoice("speech-end-to-commit", result.endedAt, result.committedAt);
    measureVoice("turn-completion", result.committedAt, now);
    move("PROCESSING");
    pause();
    state.typedReply?.abort();
    state.typedReply = null;
    state.pending = null;
    let reply: VoiceReply | null;
    try {
      reply = latest.current.onTurn(result.text);
    } catch {
      latest.current.onStop();
      reply = { text: "I couldn’t read that payment request. Please try again." };
    }
    measureVoice("response-generation", now);
    if (reply === null) resume();
    else void playReply(reply, result);
  }

  /**
   * Refreshes live transcript display and schedules the quiet-boundary check.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function schedule(): void {
    setDraftTranscript(state.turn.display());
    window.clearTimeout(state.timer);
    settle();
  }

  /**
   * Captures one browser recognition session after an actual Scribe failure.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None. Unsupported browsers and browser errors stop voice.
   */
  function startBrowser(): void {
    if (!accepting() || state.recognition !== null) return;
    const host = window as Window & {
      SpeechRecognition?: new () => Recognizer;
      webkitSpeechRecognition?: new () => Recognizer;
    };
    const Recognition = host.SpeechRecognition ?? host.webkitSpeechRecognition;
    if (Recognition === undefined) {
      setNote((reason) => `${reason} Browser recognition is unavailable.`.trim());
      stop("ERROR");
      return;
    }
    const recognizer = new Recognition();
    const finalRows = new Set<number>();
    state.recognition = recognizer;
    recognizer.lang = "en-US";
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.onspeechstart = () => {
      if (state.recognition !== recognizer || !accepting()) return;
      const now = performance.now();
      if (state.firstAudioAt === null) measureVoice("microphone-onset", state.captureAt, now);
      state.firstAudioAt ??= now;
      state.turn.activity(now);
    };
    recognizer.onspeechend = () => {
      if (state.recognition === recognizer && accepting()) state.turn.activity(performance.now());
    };
    recognizer.onresult = ({ resultIndex, results }) => {
      if (state.recognition !== recognizer || !accepting()) return;
      let interim = "";
      for (let i = resultIndex; i < results.length; i += 1) {
        const row = results[i];
        const text = row?.[0]?.transcript ?? "";
        if (row?.isFinal) {
          if (finalRows.has(i)) continue;
          finalRows.add(i);
          const added = state.turn.commit(text, performance.now());
          traceConversation("commit", { text: traceWords(text), added });
        } else {
          interim += text;
        }
      }
      if (interim.trim() !== "") {
        if (!state.firstPartial) measureVoice("first-partial", state.firstAudioAt);
        state.firstPartial = true;
        state.turn.revise(interim, null);
        traceConversation("recognition", { provider: "browser", length: interim.length });
        latest.current.onCandidate(state.turn.display());
      }
      schedule();
    };
    recognizer.onerror = ({ error }) => {
      if (state.recognition !== recognizer || error === "no-speech" || error === "aborted") return;
      setNote(error === "not-allowed" ? REASONS.microphone! : "Browser speech recognition failed.");
      stop("ERROR");
    };
    recognizer.onend = () => {
      if (state.recognition !== recognizer) return;
      state.recognition = null;
      state.recognitionStopping = false;
      if (accepting() && state.resumeTimer === 0) resume(200);
    };
    try {
      recognizer.start();
      state.captureAt = performance.now();
    } catch {
      state.recognition = null;
      setNote("Browser speech recognition could not start.");
      stop("ERROR");
    }
  }

  /**
   * Starts one Scribe connection and classifies actual provider failures.
   *
   * Inputs: none.
   *
   * Returns: A promise that settles after startup.
   *
   * Errors: None. Expected failures are shown and may switch recognition provider.
   */
  async function connect(): Promise<void> {
    if (state.opening || state.connection !== null || state.recognition !== null || !accepting()) return;
    const connection = new AbortController();
    state.connection = connection;
    state.opening = true;
    const startedAt = performance.now();

    /**
     * Cleans up once and resumes recognition only for the current attempt.
     *
     * Inputs:
     *   reason - Safe failure code, or null for ordinary provider shutdown.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function closed(reason: string | null): void {
      if (state.connection !== connection) return;
      disconnect();
      if (reason !== null && SUSPEND_ERRORS.has(reason)) {
        setNote(REASONS[reason] ?? "Voice is unavailable.");
        stop("ERROR");
        return;
      }
      if (reason !== null) {
        state.engine = "Browser";
        setEngine("Browser");
        setCounts((value) => ({ ...value, fallbacks: value.fallbacks + 1 }));
        setNote(REASONS[reason] ?? "ElevenLabs recognition failed.");
      }
      if (accepting()) {
        pause();
        resume(reason === null ? 300 : 0);
      }
    }

    // This request overlaps microphone setup and never carries the API credential.
    const token = fetch(`${API}/voice/scribe-token`, {
      method: "POST",
      headers: latest.current.sessionId ? { "x-payblo-session": latest.current.sessionId } : {},
      signal: AbortSignal.any([connection.signal, AbortSignal.timeout(9_000)]),
    }).then(async (response) => {
      const body: { token?: unknown; error?: unknown } | null = await response.json().catch(() => null);
      if (!response.ok || typeof body?.token !== "string") {
        const code = typeof body?.error === "string" && Object.hasOwn(REASONS, body.error) ? body.error : "connection";
        throw new ScribeError(code);
      }
      return body.token;
    });
    try {
      const session = await startScribe(token, {
        onOpen: (durationMs) => {
          if (state.connection !== connection) return;
          const now = performance.now();
          measureVoice("websocket-connect", now - durationMs, now);
          setCounts((value) => ({ ...value, connections: value.connections + 1 }));
        },
        onLevel: (rms) => {
          if (!accepting() || state.connection !== connection) return;
          state.micLevel = rms;
          state.micAt = performance.now();
        },
        onAudio: (at) => {
          if (!accepting() || state.connection !== connection) return;
          if (state.firstAudioAt === null) measureVoice("microphone-onset", state.captureAt, at);
          state.firstAudioAt ??= at;
          state.turn.activity(at);
        },
        onPartial: (text, probability) => {
          if (!accepting() || state.connection !== connection || text.trim() === "") return;
          if (!state.firstPartial) measureVoice("first-partial", state.firstAudioAt);
          state.firstPartial = true;
          state.turn.revise(text, probability);
          traceConversation("recognition", { provider: "scribe", text: traceWords(text), probability });
          latest.current.onCandidate(state.turn.display());
          schedule();
        },
        onCommitted: (text) => {
          if (!accepting() || state.connection !== connection) return;
          const added = state.turn.commit(text, performance.now());
          traceConversation("commit", { text: traceWords(text), added });
          schedule();
        },
        onClose: closed,
      }, connection.signal);
      if (state.connection !== connection) {
        session.stop();
        return;
      }
      measureVoice("connection-ready", startedAt);
      state.session = session;
      setConnected(true);
      if (accepting()) {
        state.captureAt = performance.now();
        session.setCapture(true);
      }
    } catch (error) {
      closed(error instanceof ScribeError ? error.reason : error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "connection");
    } finally {
      state.opening = false;
      if (accepting() && state.connection === null) {
        window.clearTimeout(state.resumeTimer);
        resume(state.engine === "ElevenLabs" ? 300 : 0);
      }
    }
  }

  /**
   * Resumes the current provider, keeping a healthy Scribe socket open.
   *
   * Inputs:
   *   delay - Microphone resume delay in milliseconds.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function resume(delay = 0, playedUntil?: number): void {
    if (!state.enabled || state.muted || document.visibilityState !== "visible") return;
    window.clearTimeout(state.resumeTimer);
    move(latest.current.isAwaiting() ? "AWAITING_CONFIRMATION" : "LISTENING");
    /**
     * Starts capture when the current turn permits it.
     *
     * Inputs: none.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function begin(): void {
      state.resumeTimer = 0;
      if (!accepting()) return;
      if (state.engine === "Browser") startBrowser();
      else if (state.session === null) void connect();
      else {
        state.captureAt = performance.now();
        state.session.setCapture(true);
      }
      if (playedUntil !== undefined) measureVoice("listening-resume", playedUntil);
    }
    if (delay > 0) state.resumeTimer = window.setTimeout(begin, delay);
    else begin();
  }

  /**
   * Plays a single cancellable reply and opens confirmation only on completion.
   *
   * Inputs:
   *   reply - Short reply and optional callback bound to the active payment preview.
   *   turn - Timing of the finalized customer turn.
   *
   * Returns: A promise that settles when playback ends, fails, or is cancelled.
   *
   * Errors: None. Failures are shown locally.
   */
  async function playReply(reply: VoiceReply, turn: VoiceTurn): Promise<void> {
    const playback = new AbortController();
    state.playback = playback;
    const readyAt = performance.now();
    let audioStarted = false;
    /**
     * Checks whether the reply still owns the playback channel.
     *
     * Inputs: none.
     *
     * Returns: True when this request has not been superseded or stopped.
     *
     * Errors: None.
     */
    function isCurrent(): boolean {
      return state.playback === playback && !playback.signal.aborted;
    }

    /**
     * Marks when the current reply becomes audible.
     *
     * Inputs:
     *   at - Playback request timestamp in performance milliseconds.
     *   audibleAt - Estimated audio-output timestamp in performance milliseconds.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function played(at: number, audibleAt = performance.now()): void {
      if (!isCurrent()) return;
      move("SPEAKING");
      if (audioStarted) return;
      audioStarted = true;
      measureVoice("playback-start", at, audibleAt);
      measureVoice("speech-end-to-response", turn.endedAt, audibleAt);
      if (!DEV_VOICE_TIMING || turn.endedAt === null || audibleAt < turn.endedAt) return;
      state.responseTimes.push(audibleAt - turn.endedAt);
      if (state.responseTimes.length > 100) state.responseTimes.shift();
      const samples = state.responseTimes.length;
      const ranked = [...state.responseTimes].sort((left, right) => left - right);
      setLatency({ p50: Math.round(ranked[Math.ceil(samples * 0.5) - 1]!), p95: Math.round(ranked[Math.ceil(samples * 0.95) - 1]!), samples });
    }
    /**
     * Streams one reply with the current provider and existing fallback policy.
     *
     * Inputs:
     *   text - Local reply selected for speech.
     *
     * Returns: A promise that settles when playback completes.
     *
     * Errors: Error - Neither the selected output nor its permitted fallback played.
     */
    async function speak(text: string): Promise<void> {
      let heard = false;
      if (state.speakingEngine === "ElevenLabs") {
        const start = performance.now();
        if (!audioStarted) measureVoice("tts-dispatch", readyAt, start);
        try {
          if (state.output === null) throw new Error("Audio output is unavailable.");
          await playEleven(text, state.output, playback.signal, latest.current.sessionId, (at) => {
            if (!audioStarted) measureVoice("tts-first-audio", start, at);
          }, played, state.outputMeter);
          heard = true;
        } catch (error) {
          if (!isCurrent()) return;
          if (!(error instanceof ScribeError)) throw error;
          if (!shouldUseBrowserPlayback(error.reason, state.browserPlayback, audioStarted)) throw error;
          if (window.speechSynthesis === undefined || typeof SpeechSynthesisUtterance !== "function") {
            throw new Error("Browser synthesis unavailable.");
          }
          state.speakingEngine = "Browser";
          setSpeakingEngine("Browser");
          setCounts((value) => ({ ...value, fallbacks: value.fallbacks + 1 }));
          setNote("ElevenLabs Flash credits are exhausted. Browser playback is active.");
        }
      }
      if (!heard) await playBrowser(text, playback.signal, played);
    }
    try {
      const spoken = await reply.interpret?.(playback.signal).catch(() => null) ?? reply.text;
      if (!isCurrent()) return;
      setReplyText(spoken);
      const delivered = { id: ++state.transcriptId, speaker: "Payblo", text: spoken } as const;
      setTurns((list) => [...list.slice(-39), delivered]);
      traceConversation("response", { input: "voice", text: traceWords(spoken), advisory: spoken !== reply.text });
      await speak(spoken);
      if (isCurrent()) reply.onSpoken?.();
    } catch (error) {
      if (isCurrent()) {
        const reason = error instanceof ScribeError ? REASONS[error.reason] : undefined;
        setNote(reason ? reason + " The reply is available on screen." : "Speech playback failed. Review the reply on screen.");
      }
    } finally {
      if (isCurrent()) {
        state.playback = null;
        const doneAt = performance.now();
        measureVoice("reply-complete", readyAt, doneAt);
        resume(ECHO_GUARD_MS, doneAt);
        const next = state.pending;
        if (next !== null) window.setTimeout(() => {
          if (state.pending === next) announce(next);
        }, ECHO_GUARD_MS);
      }
    }
  }

  /**
   * Speaks a reply that no customer turn produced, such as payment intelligence that arrived after
   * the acknowledgement. It never interrupts a reply or a customer who is speaking: it waits for the
   * current reply to finish, and a new customer turn discards it.
   *
   * Inputs:
   *   reply - Short reply. onSpoken runs only after it is fully played.
   *
   * Returns: nothing.
   *
   * Errors: None. Playback failures are shown locally, as for any reply.
   */
  function announce(reply: VoiceReply): void {
    if (!state.enabled) return;
    if (state.playback !== null || !accepting() || state.turn.display() !== "") {
      state.pending = reply;
      return;
    }
    state.pending = null;
    move("PROCESSING");
    pause();
    setReplyText(reply.text);
    void playReply(reply, { text: reply.text, startedAt: null, endedAt: null, committedAt: performance.now() });
  }

  /**
   * Clears stale speech and partial input before a typed or form action.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function interrupt(clearReply = true): void {
    state.pending = null;
    state.typedReply?.abort();
    state.typedReply = null;
    if (!state.enabled) return;
    const hasBufferedSpeech = state.turn.display() !== "";
    state.playback?.abort();
    state.playback = null;
    if (clearReply) setReplyText("");
    pause();
    if (hasBufferedSpeech) disconnect();
    resume(ECHO_GUARD_MS);
  }

  /**
   * Submits a typed turn through the same handler used by finalized recognition.
   *
   * Inputs:
   *   text - Explicitly submitted natural-language text.
   *   form - Optional payment form fields.
   *
   * Returns: nothing. Typed replies are displayed locally.
   *
   * Errors: None. Interpretation failures use the local question.
   */
  function read(text: string, form: FormInput | null): void {
    interrupt(false);
    const controller = new AbortController();
    state.typedReply = controller;
    traceConversation("final", { input: "typed", text: traceWords(text) });
    try {
      const reply = latest.current.onTurn(text, form, "typed");
      if (reply === null) return;
      if (!reply.interpret) {
        setReplyText(reply.text);
        traceConversation("response", { input: "typed", text: traceWords(reply.text) });
      } else void reply.interpret(controller.signal).catch(() => null).then((resolved) => {
        if (state.typedReply !== controller || controller.signal.aborted) return;
        const selected = resolved ?? reply.text;
        setReplyText(selected);
        traceConversation("response", { input: "typed", text: traceWords(selected), advisory: resolved !== null });
      });
    } catch {
      latest.current.onStop();
      setReplyText("I couldn’t read that payment request. Please try again.");
    }
  }

  /**
   * Toggles opt-in voice mode and resets provider choices on a fresh start.
   *
   * Inputs:
   *   active - True to start ElevenLabs recognition.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function toggle(active: boolean): void {
    if (active && state.enabled) return;
    if (!active) {
      stop();
      return;
    }
    state.enabled = true;
    setNote("");
    try {
      state.output = new AudioContext();
      state.outputMeter = state.output.createAnalyser();
      state.outputMeter.fftSize = state.meterSamples.length;
      state.outputMeter.connect(state.output.destination);
      void state.output.resume().catch(() => undefined);
    } catch {
      setNote("Audio output is unavailable in this browser.");
    }
    state.engine = state.speakingEngine = "ElevenLabs";
    setEnabled(true);
    setEngine("ElevenLabs");
    setSpeakingEngine("ElevenLabs");
    setTranscript("");
    setTurns([]);
    setReplyText("");
    resume();
  }

  /**
   * Mutes microphone capture without interrupting speech playback or clearing finalized turns.
   * Inputs: None. Returns: Nothing. Errors: None.
   */
  function toggleMute(): void {
    if (!state.enabled) return;
    state.muted = !state.muted;
    setMuted(state.muted);
    if (state.muted) {
      pause();
      // A committed fragment still in flight cannot safely enter a later turn.
      disconnect();
    } else if (state.playback === null) {
      resume();
    }
  }

  useEffect(() => {
    /**
     * Releases the microphone when the page leaves the foreground.
     *
     * Inputs: none.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function visibility(): void {
      if (document.visibilityState === "hidden" && state.enabled) stop();
    }

    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      if (state.enabled) stop();
    };
  }, []);

  /**
   * Samples actual Scribe microphone energy or ElevenLabs playback audio for the orb.
   * Inputs: None. Returns: Normalized signal amplitude, or zero without a meter. Errors: None.
   */
  const level = useCallback((): number => {
    if (state.phase === "SPEAKING" && state.speakingEngine === "ElevenLabs" && state.outputMeter !== null) {
      state.outputMeter.getFloatTimeDomainData(state.meterSamples);
      let energy = 0;
      for (const sample of state.meterSamples) energy += sample * sample;
      return Math.min(1, Math.sqrt(energy / state.meterSamples.length) * 7);
    }
    return !state.muted && performance.now() - state.micAt < 250 ? Math.min(1, state.micLevel * 7) : 0;
  }, [state]);

  /** Clears prior-customer audio and transcript state. Inputs: None. Returns: Nothing. Errors: None. */
  function clearTranscript(): void {
    stop();
    setTurns([]);
    setTranscript("");
    setReplyText("");
    setNote("");
  }

  /**
   * Changes playback consent for this tab without changing the transcription provider.
   * Inputs: allow - Whether browser fallback is allowed. Returns: Nothing. Errors: None.
   */
  function allowBrowserPlayback(allow: boolean): void {
    state.browserPlayback = allow;
    setBrowserPlayback(allow);
    if (!allow && state.speakingEngine === "Browser") {
      interrupt(false);
      state.speakingEngine = "ElevenLabs";
      setSpeakingEngine("ElevenLabs");
      setNote("Browser playback is off. Replies are available on screen.");
    }
  }

  return { phase, enabled, muted, connected, level, clearTranscript, turns, engine, speakingEngine, browserPlayback, allowBrowserPlayback, note, transcript, draftTranscript, replyText, counts, latency, toggle, toggleMute, interrupt, read, announce };
}

/**
 * Schedules PCM chunks as soon as they arrive and stops scheduled audio on abort.
 *
 * Inputs:
 *   text - Reply text.
 *   output - Audio context primed by the voice-mode gesture.
 *   signal - Playback cancellation signal.
 *   firstAudio - Receives the first response-body timestamp.
 *   playing - Receives the scheduling and estimated audible output timestamps.
 *   meter - Optional analyser on the existing output graph.
 *   sessionId - Tab session selector, when signed in.
 *
 * Returns: A promise that resolves only after all scheduled samples play.
 *
 * Errors:
 *   ScribeError - The provider failed before playback could start.
 *   Error - The output failed or the audio stream ended mid-reply.
 */
async function playEleven(
  text: string,
  output: AudioContext,
  signal: AbortSignal,
  sessionId: string,
  firstAudio: (at: number) => void,
  playing: (at: number, audibleAt: number) => void,
  meter: AnalyserNode | null,
): Promise<void> {
  const request = new AbortController();
  const requestSignal = AbortSignal.any([signal, request.signal, AbortSignal.timeout(9_000)]);
  const queued = new Set<AudioBufferSourceNode>();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes = 0;
  let remainder = new Uint8Array(0);
  let nextTime = 0;
  let onset = 0;
  let playingTimer = 0;
  let drained: (() => void) | undefined;
  let scheduled = false;
  let reading = true;
  const end = new Promise<void>((resolve) => { drained = resolve; });

  /**
   * Removes scheduled samples and releases the waiting playback task on cancellation.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function stopAudio(): void {
    window.clearTimeout(playingTimer);
    for (const node of queued) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    queued.clear();
    drained?.();
  }

  /**
   * Queues complete little-endian samples and keeps any trailing half-sample.
   *
   * Inputs:
   *   last - True when the provider has closed the audio response.
   *
   * Returns: nothing.
   *
   * Errors: Error - An audio frame could not be scheduled.
   */
  function queueSamples(last: boolean): void {
    if (!scheduled && !last && remainder.length < MIN_START_BYTES) return;
    const length = remainder.length >> 1;
    if (length === 0) return;
    const buffer = output.createBuffer(1, length, PCM_RATE);
    const data = buffer.getChannelData(0);
    const view = new DataView(remainder.buffer, remainder.byteOffset, remainder.byteLength);
    for (let index = 0; index < length; index += 1) data[index] = view.getInt16(index * 2, true) / 32768;
    remainder = remainder.slice(length * 2);
    const node = output.createBufferSource();
    node.buffer = buffer;
    node.connect(meter ?? output.destination);
    const start = performance.now();
    const time = Math.max(nextTime, output.currentTime + (scheduled ? 0.008 : 0.035));
    const firstSample = onset === 0 ? data.findIndex((sample) => Math.abs(sample) >= 0.003) : -1;
    if (firstSample >= 0) {
      const timestamp = output.getOutputTimestamp?.();
      const playTime = time + firstSample / PCM_RATE;
      onset = timestamp?.performanceTime && timestamp.contextTime !== undefined
        ? Math.max(start, timestamp.performanceTime + (playTime - timestamp.contextTime) * 1_000)
        : start + (playTime - output.currentTime + (output.outputLatency || output.baseLatency || 0)) * 1_000;
      playingTimer = window.setTimeout(() => playing(start, onset), Math.max(0, onset - performance.now()));
    }
    node.onended = () => {
      queued.delete(node);
      node.disconnect();
      if (!reading && queued.size === 0) drained?.();
    };
    node.start(time);
    queued.add(node);
    nextTime = time + buffer.duration;
    scheduled = true;
  }

  signal.addEventListener("abort", stopAudio, { once: true });
  try {
    let response: Response;
    try {
      response = await fetch(`${API}/voice/speak`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(sessionId ? { "x-payblo-session": sessionId } : {}) },
        body: JSON.stringify({ text }),
        signal: requestSignal,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new ScribeError(error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "connection");
    }
    if (!response.ok || response.body === null) {
      const body: { error?: unknown } | null = await response.json().catch(() => null);
      const code = typeof body?.error === "string" && (body.error === "REJECTED" || Object.hasOwn(REASONS, body.error))
        ? body.error : "connection";
      throw new ScribeError(code);
    }
    if (!response.headers.get("content-type")?.startsWith("application/octet-stream")) throw new ScribeError("connection");
    // The context was resumed when voice mode was enabled, alongside token and microphone setup.
    if (output.state !== "running") {
      let timeout = 0;
      try {
        await Promise.race([output.resume(), new Promise<never>((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error("Audio output could not start.")), 1_000);
        })]);
      } finally {
        window.clearTimeout(timeout);
      }
      signal.throwIfAborted();
    }
    reader = response.body.getReader();
    for (;;) {
      const chunk = await reader.read().catch((error: unknown) => {
        if (!scheduled && !signal.aborted) throw new ScribeError("connection");
        throw error;
      });
      signal.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) continue;
      if (bytes === 0) firstAudio(performance.now());
      bytes += chunk.value.byteLength;
      if (bytes > MAX_REPLY_BYTES) throw new Error("Speech response exceeded its size limit.");
      const joined = new Uint8Array(remainder.length + chunk.value.length);
      joined.set(remainder);
      joined.set(chunk.value, remainder.length);
      remainder = joined;
      queueSamples(false);
    }
    if (bytes === 0) throw new ScribeError("connection");
    queueSamples(true);
    if (remainder.length !== 0 || onset === 0) throw new Error("The audio stream did not contain a complete audible reply.");
    reading = false;
    if (queued.size > 0) {
      let timeout = 0;
      try {
        await Promise.race([end, new Promise<never>((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error("Speech playback timed out.")), 20_000);
        })]);
      } finally {
        window.clearTimeout(timeout);
      }
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", stopAudio);
    request.abort();
    reader?.releaseLock();
    stopAudio();
  }
}
