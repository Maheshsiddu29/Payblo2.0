import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.ts";
import {
  TTS_MODEL,
  checkCredentials,
  createScribeToken,
  loadElevenLabsConfig,
  speakLine,
  voiceStatus,
  type ElevenLabsConfig,
} from "../src/voice/elevenlabs.ts";

const SECRET = "test-elevenlabs-key-not-real";
const VOICE = "voiceid1234567890";

/**
 * Builds a config for a test. The key is a fixture, not a live credential.
 *
 * Inputs:
 *   overrides - Fields to replace.
 *
 * Returns:
 *   An ElevenLabs config.
 *
 * Errors: None.
 */
function config(overrides: Partial<ElevenLabsConfig> = {}): ElevenLabsConfig {
  return { enabled: true, apiKey: SECRET, voiceId: VOICE, ...overrides };
}

/**
 * Builds a fetch stub that records the call and returns a fixed response.
 *
 * Inputs:
 *   status - HTTP status.
 *   body - JSON body, or raw bytes when binary is true.
 *   binary - True when the body is audio.
 *
 * Returns:
 *   A fetch function and the recorded request.
 *
 * Errors: None.
 */
function stub(status: number, body: string | Uint8Array, binary = false): {
  fetchImpl: typeof fetch;
  seen: { url: string; key: string | null; json: string | null };
} {
  const seen = { url: "", key: null as string | null, json: null as string | null };
  const fetchImpl: typeof fetch = (input, init) => {
    seen.url = String(input);
    const headers = new Headers(init?.headers);
    seen.key = headers.get("xi-api-key");
    seen.json = typeof init?.body === "string" ? init.body : null;
    const payload = typeof body === "string" ? body : Buffer.from(body);
    return Promise.resolve(new Response(payload, {
      status,
      headers: binary ? { "content-type": "audio/mpeg" } : { "content-type": "application/json" },
    }));
  };
  return { fetchImpl, seen };
}

test("ElevenLabs settings load from the environment and stay off by default", () => {
  const off = loadElevenLabsConfig({});
  assert.equal(off.enabled, false);
  assert.equal(off.apiKey, null);
  assert.equal(off.voiceId, null);
  const on = loadElevenLabsConfig({
    ELEVENLABS_ENABLED: "true",
    ELEVENLABS_API_KEY: SECRET,
    ELEVENLABS_VOICE_ID: VOICE,
  });
  assert.equal(on.enabled, true);
  assert.equal(on.apiKey, SECRET);
  assert.equal(on.voiceId, VOICE);
  assert.deepEqual(voiceStatus(on), { scribe: true, speak: true });
  assert.deepEqual(voiceStatus(off), { scribe: false, speak: false });
  assert.throws(() => loadElevenLabsConfig({ ELEVENLABS_VOICE_ID: "bad id" }), /voice id/);
});

test("a scribe token is returned without the server key", async () => {
  const fake = stub(200, JSON.stringify({ token: "sutkn_example" }));
  const minted = await createScribeToken(config(), fake.fetchImpl);
  assert.equal(minted.ok, true);
  if (minted.ok) assert.equal(minted.value.token, "sutkn_example");
  assert.equal(fake.seen.key, SECRET);
  assert.equal(fake.seen.url.includes("realtime_scribe"), true);
  assert.equal(JSON.stringify(minted).includes(SECRET), false);
});

test("an upstream key echo and an invalid credential are refused", async () => {
  const echoed = stub(200, JSON.stringify({ token: SECRET }));
  const refused = await createScribeToken(config(), echoed.fetchImpl);
  assert.deepEqual(refused, { ok: false, code: "UPSTREAM" });
  const denied = stub(401, "{}");
  assert.deepEqual(await createScribeToken(config(), denied.fetchImpl), { ok: false, code: "INVALID_CREDENTIALS" });
  const credits = stub(402, "{}");
  assert.deepEqual(await speakLine(config(), "Hello", credits.fetchImpl), { ok: false, code: "CREDITS_EXHAUSTED" });
});

test("Flash speech uses the configured voice and rejects an identifier", async () => {
  const fake = stub(200, new Uint8Array([1, 2, 3, 4]), true);
  const spoken = await speakLine(config(), "Say confirm. Confirm is not a signature.", fake.fetchImpl);
  assert.equal(spoken.ok, true);
  assert.equal(fake.seen.url.includes(`/text-to-speech/${VOICE}/stream?output_format=pcm_16000`), true);
  if (spoken.ok) {
    const bytes = new Uint8Array(await new Response(spoken.value.audio).arrayBuffer());
    assert.deepEqual([...bytes], [1, 2, 3, 4]);
  }
  assert.equal(fake.seen.json?.includes(TTS_MODEL), true);
  assert.equal(fake.seen.json?.includes(SECRET), false);
  const blocked = await speakLine(config(), "mom.payee@okbank", fake.fetchImpl);
  assert.deepEqual(blocked, { ok: false, code: "REJECTED" });
});

test("the credential check does not generate speech", async () => {
  const fake = stub(200, JSON.stringify({ subscription: { character_count: 1 } }));
  const result = await checkCredentials(config(), fake.fetchImpl);
  assert.equal(result.accepted, true);
  assert.equal(fake.seen.url.endsWith("/v1/user"), true);
  assert.equal(fake.seen.url.includes("text-to-speech"), false);
});

test("voice routes rate limit tokens and never echo the key", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls += 1;
    return Promise.resolve(new Response(JSON.stringify({ token: "sutkn_route" }), { status: 200 }));
  };
  const app = buildApp({ elevenLabs: config(), voiceFetch: fetchImpl });
  try {
    const status = await app.inject({ method: "GET", url: "/voice/status" });
    assert.deepEqual(status.json(), { scribe: true, speak: true });
    assert.equal(JSON.stringify(status.json()).includes(SECRET), false);
    for (let index = 0; index < 8; index += 1) {
      const response = await app.inject({ method: "POST", url: "/voice/scribe-token" });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().token, "sutkn_route");
      assert.equal(JSON.stringify(response.json()).includes(SECRET), false);
    }
    const limited = await app.inject({ method: "POST", url: "/voice/scribe-token" });
    assert.equal(limited.statusCode, 429);
    assert.equal(calls, 8);
    const foreign = await app.inject({
      method: "GET",
      url: "/voice/status",
      headers: { origin: "https://example.com" },
    });
    assert.equal(foreign.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("speech is unavailable when ElevenLabs is disabled", async () => {
  const app = buildApp({ elevenLabs: config({ enabled: false, apiKey: SECRET }) });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/voice/speak",
      payload: { text: "Hello" },
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().error, "DISABLED");
    assert.equal(JSON.stringify(response.json()).includes(SECRET), false);
  } finally {
    await app.close();
  }
});

/**
 * Checks that a provider timeout is safe and distinct from ordinary shutdown.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A timeout leaked details or returned a successful result.
 */
async function providerTimeout(): Promise<void> {
  const timeout: typeof fetch = () => Promise.reject(new DOMException("private provider detail", "TimeoutError"));
  const app = buildApp({ elevenLabs: config(), voiceFetch: timeout });
  try {
    const token = await app.inject({ method: "POST", url: "/voice/scribe-token" });
    const speech = await app.inject({ method: "POST", url: "/voice/speak", payload: { text: "Short reply." } });
    for (const response of [token, speech]) {
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error, "TIMEOUT");
      assert.equal(response.body.includes("private provider detail"), false);
    }
  } finally {
    await app.close();
  }
}

test("provider request timeouts return a safe, distinct error", providerTimeout);

/**
 * Checks that the Flash response exposes the first PCM bytes before upstream EOF.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - Audio was buffered or changed before delivery.
 */
async function progressiveAudio(): Promise<void> {
  let provider!: ReadableStreamDefaultController<Uint8Array>;
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      provider = controller;
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });
  const fetchImpl: typeof fetch = () => Promise.resolve(new Response(upstream));
  const generated = await speakLine(config(), "Short reply.", fetchImpl);
  assert.equal(generated.ok, true);
  if (!generated.ok) return;
  const reader = generated.value.audio.getReader();
  try {
    const first = await reader.read();
    assert.deepEqual(first.value, new Uint8Array([1, 2, 3]));
    provider.enqueue(new Uint8Array([4]));
    provider.close();
    assert.deepEqual((await reader.read()).value, new Uint8Array([4]));
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

test("Flash PCM chunks reach the consumer before provider EOF", { timeout: 1_000 }, progressiveAudio);
