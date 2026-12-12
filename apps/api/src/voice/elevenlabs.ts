/**
 * ElevenLabs speech for the payment page.
 *
 * The API key stays in this process. The browser receives a single-use
 * Scribe token or an audio clip, never the key. Neither call authorizes a payment.
 */

import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate, RateLimiter } from "../auth.ts";
import type { PersistenceConfig } from "../config.ts";
import { interpretConversation, loadJevConfig, type JevTransport } from "../intelligence/jev.ts";

export const SCRIBE_MODEL = "scribe_v3_live";
export const TTS_MODEL = "eleven_flash_v2_5";
const TOKEN_PATH = "/v1/single-use-token/realtime_scribe";
const USER_PATH = "/v1/user";
const API_ORIGIN = "https://api.elevenlabs.io";
/** Closes a forgotten realtime session. The page also disconnects when hidden. */
const SESSION_SECONDS = 90;
const TOKEN_LIMIT_PER_MINUTE = 8;
const SPEAK_LIMIT_PER_MINUTE = 12;
const MAX_SPEAK_CHARS = 600;
const MAX_AUDIO_BYTES = 1_000_000;

export type ElevenLabsConfig = {
  enabled: boolean;
  apiKey: string | null;
  voiceId: string | null;
};

export type VoiceFailure = {
  ok: false;
  code: "DISABLED" | "MISSING_CREDENTIALS" | "VOICE_NOT_CONFIGURED" | "INVALID_CREDENTIALS" | "RATE_LIMITED" | "CREDITS_EXHAUSTED" | "UPSTREAM" | "TIMEOUT" | "REJECTED";
};

export type VoiceSuccess<T> = { ok: true; value: T };

/**
 * Reads ElevenLabs settings. The key is kept for server calls only.
 *
 * Inputs:
 *   env - Process environment. ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, and
 *   ELEVENLABS_ENABLED are optional.
 *
 * Returns:
 *   enabled - True only when ELEVENLABS_ENABLED is the string true.
 *   apiKey - The key, or null when it is blank.
 *   voiceId - The configured voice, or null when it is blank or not an id.
 *
 * Errors:
 *   Error - If ELEVENLABS_VOICE_ID is present but not a voice id.
 */
export function loadElevenLabsConfig(env: NodeJS.ProcessEnv = process.env): ElevenLabsConfig {
  const voice = (env.ELEVENLABS_VOICE_ID ?? "").trim();
  if (voice.length > 0 && !/^[A-Za-z0-9]{10,40}$/.test(voice)) {
    throw new Error("ELEVENLABS_VOICE_ID is not a voice id");
  }
  const apiKey = (env.ELEVENLABS_API_KEY ?? "").trim();
  return {
    enabled: env.ELEVENLABS_ENABLED === "true",
    apiKey: apiKey.length > 0 ? apiKey : null,
    voiceId: voice.length > 0 ? voice : null,
  };
}

/**
 * Says whether the browser may ask for Scribe or speech. No secret is included.
 *
 * Inputs:
 *   config - Loaded ElevenLabs settings.
 *
 * Returns:
 *   scribe - True when a token can be minted.
 *   speak - True when Flash speech can be requested.
 *
 * Errors: None.
 */
export function voiceStatus(config: ElevenLabsConfig): { scribe: boolean; speak: boolean } {
  return {
    scribe: config.enabled && config.apiKey !== null,
    speak: config.enabled && config.apiKey !== null && config.voiceId !== null,
  };
}

/**
 * Mints one realtime Scribe token.
 *
 * Inputs:
 *   config - Loaded settings. The key is sent only to ElevenLabs.
 *   fetchImpl - HTTP client. Tests pass a stub.
 *   signal - Abandons a token request when its client disconnects.
 *
 * Returns:
 *   The single-use token, or why it was not minted.
 *
 * Errors: None. A network failure is UPSTREAM.
 */
export async function createScribeToken(
  config: ElevenLabsConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<VoiceSuccess<{ token: string }> | VoiceFailure> {
  if (!config.enabled) return { ok: false, code: "DISABLED" };
  if (config.apiKey === null) return { ok: false, code: "MISSING_CREDENTIALS" };
  let response: Response;
  try {
    response = await fetchImpl(`${API_ORIGIN}${TOKEN_PATH}?max_session_duration_seconds=${SESSION_SECONDS}`, {
      method: "POST",
      headers: { "xi-api-key": config.apiKey },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    });
  } catch (error) {
    return { ok: false, code: error instanceof DOMException && error.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM" };
  }
  const mapped = mapStatus(response.status);
  if (mapped !== null) return mapped;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, code: "UPSTREAM" };
  }
  const token = typeof body === "object" && body !== null && "token" in body ? (body as { token: unknown }).token : null;
  if (typeof token !== "string" || token.length < 8 || token.length > 300 || token.includes(config.apiKey)) {
    return { ok: false, code: "UPSTREAM" };
  }
  return { ok: true, value: { token } };
}

/**
 * Speaks one short line with Flash v2.5.
 *
 * Inputs:
 *   config - Loaded settings, including the voice id.
 *   text - Words to speak. An at-sign is rejected so an identifier is not sent.
 *   fetchImpl - HTTP client. Tests pass a stub.
 *   signal - Cancels the upstream request if the client disconnects.
 *
 * Returns:
 *   A stream of mono 16 kHz PCM16 audio, or why speech was not produced.
 *
 * Errors: None. A network failure is UPSTREAM.
 */
export async function speakLine(
  config: ElevenLabsConfig,
  text: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<VoiceSuccess<{ audio: NonNullable<Response["body"]> }> | VoiceFailure> {
  if (!config.enabled) return { ok: false, code: "DISABLED" };
  if (config.apiKey === null) return { ok: false, code: "MISSING_CREDENTIALS" };
  if (config.voiceId === null) return { ok: false, code: "VOICE_NOT_CONFIGURED" };
  const line = text.trim();
  if (line.length === 0 || line.length > MAX_SPEAK_CHARS || line.includes("@")) {
    return { ok: false, code: "REJECTED" };
  }
  let response: Response;
  try {
    response = await fetchImpl(`${API_ORIGIN}/v1/text-to-speech/${config.voiceId}/stream?output_format=pcm_16000`, {
      method: "POST",
      headers: {
        "xi-api-key": config.apiKey,
        "content-type": "application/json",
        accept: "application/octet-stream",
      },
      body: JSON.stringify({ text: line, model_id: TTS_MODEL }),
      signal: signal === undefined ? AbortSignal.timeout(8_000) : AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
  } catch (error) {
    return { ok: false, code: error instanceof DOMException && error.name === "TimeoutError" ? "TIMEOUT" : "UPSTREAM" };
  }
  const mapped = mapStatus(response.status);
  if (mapped !== null) return mapped;
  const type = response.headers.get("content-type") ?? "";
  if (response.body === null || /^(?:text\/|application\/(?:json|problem\+json))/i.test(type)) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, code: "UPSTREAM" };
  }
  let bytes = 0;
  const audio = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    /**
     * Enforces the reply size cap without buffering the generated audio.
     *
     * Inputs:
     *   chunk - Audio bytes received from the provider.
     *   output - Stream controller for the client response.
     *
     * Returns: nothing.
     *
     * Errors: Error - The provider exceeded the reply size limit.
     */
    transform(chunk, output) {
      bytes += chunk.byteLength;
      if (bytes > MAX_AUDIO_BYTES) throw new Error("Voice response exceeded its size limit.");
      output.enqueue(chunk);
    },
  }));
  return { ok: true, value: { audio } };
}

/**
 * Checks the account without generating speech or a transcript.
 *
 * Inputs:
 *   config - Loaded settings.
 *   fetchImpl - HTTP client.
 *
 * Returns:
 *   Whether the key was accepted. The key itself is not returned.
 *
 * Errors: None.
 */
export async function checkCredentials(
  config: ElevenLabsConfig,
  fetchImpl: typeof fetch,
): Promise<{ accepted: boolean; code: VoiceFailure["code"] | "OK" }> {
  if (config.apiKey === null) return { accepted: false, code: "MISSING_CREDENTIALS" };
  let response: Response;
  try {
    response = await fetchImpl(`${API_ORIGIN}${USER_PATH}`, {
      headers: { "xi-api-key": config.apiKey },
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { accepted: false, code: "UPSTREAM" };
  }
  const mapped = mapStatus(response.status);
  if (mapped !== null) return { accepted: false, code: mapped.code };
  return { accepted: true, code: "OK" };
}

/**
 * Maps an ElevenLabs status to a safe failure. Successful statuses return null.
 *
 * Inputs:
 *   status - HTTP status from ElevenLabs.
 *
 * Returns:
 *   A failure, or null when the call succeeded.
 *
 * Errors: None.
 */
function mapStatus(status: number): VoiceFailure | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return { ok: false, code: "INVALID_CREDENTIALS" };
  if (status === 429) return { ok: false, code: "RATE_LIMITED" };
  if (status === 402) return { ok: false, code: "CREDITS_EXHAUSTED" };
  return { ok: false, code: "UPSTREAM" };
}

/**
 * Allows the local payment page to call these routes from another port.
 *
 * Inputs:
 *   request - Incoming request. The Origin header may be absent.
 *   reply - Reply that receives the CORS headers.
 *
 * Returns:
 *   True when the browser should continue. A foreign origin is refused.
 *
 * Errors: None.
 */
function allowPage(request: FastifyRequest, reply: FastifyReply): boolean {
  const origin = request.headers.origin;
  if (typeof origin !== "string") return true;
  let host = "";
  try {
    const url = new URL(origin);
    host = url.hostname;
    if ((url.protocol === "http:" || url.protocol === "https:") && (host === "localhost" || host === "127.0.0.1")) {
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "origin");
      reply.header("access-control-allow-headers", "content-type, accept");
      reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
      return true;
    }
  } catch {
    host = "";
  }
  void reply.code(403).send({ error: "FORBIDDEN", message: "This origin cannot use voice." });
  return false;
}

/**
 * Registers the voice routes. They do not create a payment.
 *
 * Inputs:
 *   app - Fastify instance.
 *   config - Loaded ElevenLabs settings.
 *   fetchImpl - HTTP client used for ElevenLabs.
 *   conversationTransport - Existing JEV transport, injectable for tests.
 *   callers - API bearer configuration for the persistent API. Standalone local voice uses its IP limit.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
export function registerVoiceRoutes(
  app: FastifyInstance,
  config: ElevenLabsConfig,
  fetchImpl: typeof fetch,
  conversationTransport?: JevTransport,
  callers?: PersistenceConfig,
): void {
  const tokens = new RateLimiter(TOKEN_LIMIT_PER_MINUTE);
  const speech = new RateLimiter(SPEAK_LIMIT_PER_MINUTE);
  const interpretation = new RateLimiter(SPEAK_LIMIT_PER_MINUTE);

  /**
   * Checks browser origin and applies the configured bearer authentication to voice calls.
   * Inputs: request - Incoming voice call. reply - Response used to reject unauthorized calls.
   * Returns: Rate-limit key, or null when rejected. Errors: None.
   */
  function voiceCaller(request: FastifyRequest, reply: FastifyReply): string | null {
    if (!allowPage(request, reply)) return null;
    if (!callers) return request.ip;
    const caller = authenticate(callers, request.headers.authorization);
    if (caller) return caller.ownerId;
    void reply.code(401).send({ error: "UNAUTHORIZED" });
    return null;
  }

  app.options("/voice/interpret", async (request, reply) => {
    if (!allowPage(request, reply)) return reply;
    return reply.code(204).send();
  });

  /**
   * Returns a closed advisory voice intent without touching payment state.
   *
   * Inputs:
   *   request - Finalized, redacted utterance and three draft presence flags.
   *   reply - HTTP result.
   *
   * Returns: A typed category or an explicit unavailable response.
   *
   * Errors: None. Configuration failures are returned generically.
   */
  async function interpret(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const caller = voiceCaller(request, reply);
    if (caller === null) return reply;
    const decision = interpretation.take(caller, Date.now());
    if (!decision.allowed) return reply.code(429).send({ error: "RATE_LIMITED" });
    const body = request.body as Record<string, unknown> | null;
    if (typeof body?.utterance !== "string" || body.utterance.trim() === "" || body.utterance.length > 480 ||
        typeof body.hasDraft !== "boolean" || typeof body.missingAmount !== "boolean" || typeof body.missingRecipient !== "boolean") {
      return reply.code(400).send({ error: "INVALID_BODY" });
    }
    try {
      const intent = await interpretConversation(loadJevConfig(), {
        utterance: body.utterance,
        hasDraft: body.hasDraft,
        missingAmount: body.missingAmount,
        missingRecipient: body.missingRecipient,
      }, conversationTransport);
      if (intent !== null) return reply.header("cache-control", "no-store").send({ intent });
    } catch {
      return reply.code(503).send({ error: "INTERPRETATION_UNAVAILABLE" });
    }
    return reply.code(503).send({ error: "INTERPRETATION_UNAVAILABLE" });
  }

  app.post("/voice/interpret", interpret);

  app.get("/voice/status", async (request, reply) => {
    if (voiceCaller(request, reply) === null) return reply;
    return reply.code(200).send(voiceStatus(config));
  });

  app.options("/voice/scribe-token", async (request, reply) => {
    if (!allowPage(request, reply)) return reply;
    return reply.code(204).send();
  });

  app.post("/voice/scribe-token", async (request, reply) => {
    const caller = voiceCaller(request, reply);
    if (caller === null) return reply;
    const decision = tokens.take(caller, Date.now());
    if (!decision.allowed) {
      return reply.code(429).header("retry-after", String(decision.retryAfterSeconds)).send({
        error: "RATE_LIMITED",
        message: "Too many speech sessions.",
      });
    }
    const client = new AbortController();
    /** Cancels token minting. Inputs: None. Returns: Nothing. Errors: None. */
    function disconnect(): void {
      client.abort();
    }
    reply.raw.once("close", disconnect);
    const minted = await createScribeToken(config, fetchImpl, client.signal);
    reply.raw.off("close", disconnect);
    if (client.signal.aborted) return reply.hijack();
    if (!minted.ok) return reply.code(minted.code === "RATE_LIMITED" ? 429 : 503).send(failureBody(minted.code));
    return reply.code(200).header("cache-control", "no-store").send({ token: minted.value.token });
  });

  app.options("/voice/speak", async (request, reply) => {
    if (!allowPage(request, reply)) return reply;
    return reply.code(204).send();
  });

  app.post("/voice/speak", async (request, reply) => {
    const caller = voiceCaller(request, reply);
    if (caller === null) return reply;
    const decision = speech.take(caller, Date.now());
    if (!decision.allowed) {
      return reply.code(429).header("retry-after", String(decision.retryAfterSeconds)).send({
        error: "RATE_LIMITED",
        message: "Too many spoken replies.",
      });
    }
    const body = request.body;
    const text = typeof body === "object" && body !== null && "text" in body ? (body as { text: unknown }).text : null;
    if (typeof text !== "string") {
      return reply.code(400).send({ error: "INVALID_BODY", message: "A text field is required." });
    }
    const client = new AbortController();
    const start = performance.now();

    /**
     * Cancels upstream generation when the browser abandons the HTTP response.
     *
     * Inputs: none.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function disconnect(): void {
      if (!reply.raw.writableFinished) client.abort();
    }

    reply.raw.once("close", disconnect);
    const spoken = await speakLine(config, text, fetchImpl, client.signal);
    if (client.signal.aborted) return reply.hijack();
    if (!spoken.ok) {
      reply.raw.off("close", disconnect);
      return reply.code(spoken.code === "REJECTED" ? 400 : 503).send(failureBody(spoken.code));
    }
    return reply.code(200)
      .header("cache-control", "no-store")
      .header("timing-allow-origin", request.headers.origin ?? "null")
      .header("server-timing", `voice-upstream-headers;dur=${(performance.now() - start).toFixed(1)}`)
      .header("content-type", "application/octet-stream")
      .send(Readable.fromWeb(spoken.value.audio));
  });
}

/**
 * Turns a voice failure into a response that does not contain a secret.
 *
 * Inputs:
 *   code - Failure code from a voice call.
 *
 * Returns:
 *   A short error body.
 *
 * Errors: None.
 */
function failureBody(code: VoiceFailure["code"]): { error: string; message: string } {
  if (code === "DISABLED") return { error: code, message: "ElevenLabs voice is off." };
  if (code === "MISSING_CREDENTIALS") return { error: code, message: "ElevenLabs is not configured." };
  if (code === "VOICE_NOT_CONFIGURED") return { error: code, message: "No ElevenLabs voice id is configured." };
  if (code === "INVALID_CREDENTIALS") return { error: code, message: "ElevenLabs rejected the server credential." };
  if (code === "RATE_LIMITED") return { error: code, message: "ElevenLabs is limiting requests." };
  if (code === "CREDITS_EXHAUSTED") return { error: code, message: "ElevenLabs credits are exhausted." };
  if (code === "REJECTED") return { error: code, message: "That line cannot be spoken." };
  if (code === "TIMEOUT") return { error: code, message: "ElevenLabs took too long to respond." };
  return { error: "UPSTREAM", message: "ElevenLabs could not be reached." };
}

/**
 * Reads the account when ELEVENLABS_SMOKE=1. It does not generate speech.
 *
 * Inputs:
 *   env - Process environment.
 *
 * Returns: nothing. Prints a status line without the key.
 *
 * Errors: None. A failed check is printed and the process exits with 1.
 */
export async function runElevenLabsSmoke(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const loaded = loadElevenLabsConfig(env);
  const status = voiceStatus(loaded);
  console.log(`ElevenLabs loaded enabled=${loaded.enabled} scribe=${status.scribe} speak=${status.speak}`);
  if (env.ELEVENLABS_SMOKE !== "1") {
    console.log("ElevenLabs smoke did not call the API. Set ELEVENLABS_SMOKE=1 to check the credential.");
    return;
  }
  const result = await checkCredentials(loaded, fetch);
  console.log(`ElevenLabs credential check: ${result.code}. No speech was generated.`);
  if (!result.accepted) process.exitCode = 1;
}
