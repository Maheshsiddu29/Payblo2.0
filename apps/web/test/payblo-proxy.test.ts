import assert from "node:assert/strict";
import test from "node:test";
import { GET, POST } from "../app/api/payblo/[...path]/route.ts";

const ORIGIN = "https://payblo.example";
const SERVER = "server-fixture-credential";
const CUSTOMER = "customer-fixture-credential";

/** Makes an HTTPS request to the route handler. Inputs: path - Route segments. init - Request options.
 * Returns: Route response. Errors: Unexpected handler failure propagates. */
function send(path: string[], init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("origin")) headers.set("origin", ORIGIN);
  if (init.body) headers.set("content-type", "application/json");
  const request = new Request(`${ORIGIN}/api/payblo/${path.join("/")}`, { ...init, headers });
  return (request.method === "GET" ? GET : POST)(request, { params: Promise.resolve({ path }) });
}

test("HTTPS proxy validates origins, never grants the guest bearer to customer routes, and binds cookies to tabs", async (t) => {
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${CUSTOMER}`);
    assert.equal(headers.has("origin"), false);
    assert.equal(headers.has("cookie"), false);
    return Response.json({ contacts: [], wallet: "customer" });
  });
  process.env.PAYBLO_API_URL = "https://api.payblo.example";
  process.env.PAYBLO_API_TOKEN = SERVER;

  assert.equal((await send(["contacts"], { headers: { authorization: `Bearer ${SERVER}` } })).status, 401);
  assert.equal((await send(["webhooks", "payout"], { method: "POST" })).status, 404);
  assert.equal((await send(["session"], { method: "POST", headers: { origin: "https://foreign.example" } })).status, 403);
  const signedIn = await send(["session"], { method: "POST", body: JSON.stringify({ token: CUSTOMER }) });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.getSetCookie()[0] ?? "";
  assert.match(cookie, /HttpOnly; SameSite=Strict; Secure/);
  assert.equal(cookie.includes(CUSTOMER), false);
  const payload = await signedIn.text();
  assert.equal(payload.includes(CUSTOMER) || payload.includes(SERVER), false);
  const { sessionId } = JSON.parse(payload) as { sessionId: string };
  const pair = cookie.split(";")[0] ?? "";
  assert.equal((await send(["contacts"], { headers: { cookie: pair, "x-payblo-session": sessionId } })).status, 200);
  assert.equal((await send(["contacts"], { headers: { cookie: pair, "x-payblo-session": "0".repeat(32) } })).status, 401);
  assert.equal((await send(["contacts"], { headers: { cookie: pair.replace(sessionId, "0".repeat(32)), "x-payblo-session": "0".repeat(32) } })).status, 401);
});

test("guest voice forwards the server bearer and returns the first PCM bytes before EOF", async (t) => {
  const signal = new AbortController();
  let upstream: ReadableStreamDefaultController<Uint8Array> | undefined;
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${SERVER}`);
    assert.equal(init.signal?.aborted, false);
    assert.equal(init.redirect, "error");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller; },
    }), { headers: { "content-type": "application/octet-stream" } });
  });
  process.env.PAYBLO_API_URL = "https://api.payblo.example";
  process.env.PAYBLO_API_TOKEN = SERVER;
  const response = await send(["voice", "speak"], { method: "POST", body: '{"text":"Hello"}', signal: signal.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const reader = response.body!.getReader();
  upstream?.enqueue(Uint8Array.of(1, 2));
  assert.deepEqual(await reader.read(), { done: false, value: Uint8Array.of(1, 2) });
  upstream?.close();
  assert.equal((await reader.read()).done, true);
});
