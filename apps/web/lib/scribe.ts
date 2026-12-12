const SOCKET_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const SAMPLE_RATE = 16_000;
const START_TIMEOUT_MS = 7_000;
const PROVIDER_ERRORS = new Set([
  "auth_error", "quota_exceeded", "transcriber_error", "input_error", "invalid_request",
  "error", "unaccepted_terms", "rate_limited", "queue_overflow", "resource_exhausted", "chunk_size_exceeded",
]);

export type ScribeHandlers = {
  onOpen: (durationMs: number) => void;
  onAudio: (at: number) => void;
  onLevel?: (rms: number) => void;
  onPartial: (text: string, turnProbability: number | null) => void;
  onCommitted: (text: string) => void;
  onClose: (reason: string | null) => void;
};

export type ScribeSession = {
  setCapture: (enabled: boolean) => void;
  stop: () => void;
};

export class ScribeError extends Error {
  readonly reason: string;
  /**
   * Carries a safe provider failure code or a local microphone failure.
   *
   * Inputs:
   *   reason - Known failure code.
   *
   * Returns: The error.
   *
   * Errors: None.
   */
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Encodes mono PCM16 and detects activity for timing and turn buffering.
 *
 * Inputs:
 *   samples - Mono samples in the range -1 to 1.
 *
 * Returns: Base64 little-endian audio and normalized root-mean-square energy.
 *
 * Errors: None.
 */
function encodeFrame(samples: Float32Array): { audio: string; rms: number } {
  let bytes = "";
  let energy = 0;
  for (const input of samples) {
    const sample = Math.max(-1, Math.min(1, input));
    const pcm = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    bytes += String.fromCharCode(pcm & 0xff, (pcm >> 8) & 0xff);
    energy += sample * sample;
  }
  return { audio: btoa(bytes), rms: Math.sqrt(energy / samples.length) };
}

/**
 * Opens a single-use Scribe v3 Live session with matching capture and wire formats.
 *
 * Inputs:
 *   token - In-flight single-use token request.
 *   handlers - Readiness, activity, transcript and close callbacks.
 *   signal - Cancels startup or shuts down the existing session.
 *
 * Returns: A ready session with a microphone gate and idempotent shutdown.
 *
 * Errors:
 *   ScribeError - Microphone, audio graph, provider, or connection failure.
 *   AbortError - The caller discarded this session.
 */
export async function startScribe(
  token: Promise<string>,
  handlers: ScribeHandlers,
  signal: AbortSignal,
): Promise<ScribeSession> {
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: ScriptProcessorNode | undefined;
  let mute: GainNode | undefined;
  let socket: WebSocket | undefined;
  let capture = false;
  let stopped = false;
  let receivedAudio = false;
  let capturedBefore = false;
  let lastCommit = "";
  let heardPartial = false;

  /**
   * Releases the microphone and closes the socket without calling onClose.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function stop(): void {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", stop);
    if (processor !== undefined) processor.onaudioprocess = null;
    for (const node of [processor, source, mute]) node?.disconnect();
    for (const track of stream?.getTracks() ?? []) track.stop();
    if (context !== undefined) void context.close().catch(() => undefined);
    if (socket === undefined) return;
    socket.onmessage = socket.onerror = socket.onclose = socket.onopen = null;
    socket.close(1000);
  }

  /**
   * Disables both microphone tracks and audio transmission during replies.
   *
   * Inputs:
   *   enabled - True when the assistant is accepting microphone input.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function setCapture(enabled: boolean): void {
    if (capture === enabled || stopped) return;
    capture = enabled;
    receivedAudio = enabled && !capturedBefore;
    capturedBefore ||= enabled;
    heardPartial = false;
    if (enabled) lastCommit = "";
    for (const track of stream?.getAudioTracks() ?? []) track.enabled = enabled;
  }

  signal.throwIfAborted();
  signal.addEventListener("abort", stop, { once: true });
  // Handle early token rejection while the user responds to microphone permission.
  void token.catch(() => undefined);
  try {
    try {
      context = new AudioContext({ sampleRate: SAMPLE_RATE });
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      for (const track of stream.getAudioTracks()) {
        track.enabled = false;
        track.onended = () => {
          if (!stopped) handlers.onClose("microphone");
        };
      }
      await context.resume();
    } catch {
      for (const track of stream?.getTracks() ?? []) track.stop();
      signal.throwIfAborted();
      throw new ScribeError("microphone");
    }
    signal.throwIfAborted();
    const credential = await token;
    signal.throwIfAborted();
    if (context.sampleRate !== SAMPLE_RATE) throw new ScribeError("microphone");
    source = context.createMediaStreamSource(stream);
    processor = context.createScriptProcessor(2048, 1, 1);
    mute = context.createGain();
    mute.gain.value = 0;
    const query = new URLSearchParams({
      model_id: "scribe_v3_live",
      token: credential,
      audio_format: "pcm_16000",
      language_code: "en",
      commit_strategy: "turn_prediction",
      vad_silence_threshold_secs: "1.5",
    });
    const socketAt = performance.now();
    const connection = new WebSocket(`${SOCKET_URL}?${query}`);
    socket = connection;
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const timeout = window.setTimeout(() => finish("timeout"), START_TIMEOUT_MS);
      const abort = () => finish("aborted");

      /**
       * Resolves the initial handshake or routes a safe disconnect reason.
       *
       * Inputs:
       *   reason - Provider failure code, or null for a normal close.
       *
       * Returns: nothing.
       *
       * Errors: None. Startup errors reject the handshake promise.
       */
      function finish(reason: string | null): void {
        window.clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        if (ready) handlers.onClose(reason);
        else reject(signal.aborted ? signal.reason : new ScribeError(reason ?? "connection"));
      }

      signal.addEventListener("abort", abort, { once: true });
      connection.onopen = () => {
        handlers.onOpen(performance.now() - socketAt);
      };
      connection.onerror = () => finish("connection");
      connection.onclose = ({ code }) => finish(code === 1000 || code === 1001 ? null : "connection");
      connection.onmessage = ({ data }) => {
        if (stopped || typeof data !== "string") return;
        let message: { message_type?: string; text?: string; turn_probability?: number };
        try {
          message = JSON.parse(data);
        } catch {
          finish("invalid_response");
          return;
        }
        if (message === null || typeof message !== "object") return;
        const kind = message.message_type ?? "";
        if (kind === "session_started") {
          ready = true;
          window.clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          resolve();
        } else if (kind === "session_time_limit_exceeded" || kind === "insufficient_audio_activity") {
          finish(null);
        } else if (PROVIDER_ERRORS.has(kind)) {
          finish(kind);
        } else if (ready && capture && receivedAudio && typeof message.text === "string") {
          const text = message.text.trim();
          if (kind === "partial_transcript" && text !== "") {
            heardPartial = true;
            handlers.onPartial(text, message.turn_probability ?? null);
          }
          if (kind === "committed_transcript" && (text !== lastCommit || heardPartial)) {
            lastCommit = text;
            heardPartial = false;
            handlers.onCommitted(text);
          }
        }
      };
    });

    signal.throwIfAborted();
    processor.onaudioprocess = (event) => {
      if (!capture || stopped || socket?.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 64 * 1024) {
        handlers.onClose("connection");
        return;
      }
      const { audio, rms } = encodeFrame(event.inputBuffer.getChannelData(0));
      handlers.onLevel?.(rms);
      // The gate opens on new input after playback. It ignores lingering partials while the mic is quiet.
      if (rms > Math.sqrt(0.00002)) {
        receivedAudio = true;
        handlers.onAudio(performance.now());
      }
      socket.send(JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: audio,
        sample_rate: SAMPLE_RATE,
      }));
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
    return { setCapture, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
