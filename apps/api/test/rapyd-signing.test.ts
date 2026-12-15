import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { RapydError, requestWith } from "../src/providers/rapyd.ts";
import { createRapydUsdPort } from "../src/v2/settlement/rapyd-usd.ts";

/**
 * Rapyd request signing (INR-Q1 2026-12-15: POST /v1/payouts/confirm/{id} with a "{}" body was refused with HTTP 401).
 * Rapyd Request Signatures: signature = BASE64(HEX(HMAC-SHA256(secret, lower(method) + path + salt + timestamp + access + secret + body))),
 * where an empty body is the empty string, never "{}", and the transmitted body is exactly the signed body.
 * Signatures here are recomputed by an independent implementation (the openssl command line), never by the code under test.
 */
const CREDENTIALS = { accessKey: "AK_TEST_vector", secretKey: "SK_TEST_vector" };

/** Independent signature: openssl HMAC-SHA256 hex digest, then base64 of that hex text (Rapyd's documented encoding). */
function independentSignature(method: string, path: string, salt: string, timestamp: string, body: string): string {
  const hex = execFileSync("openssl", ["dgst", "-sha256", "-hmac", CREDENTIALS.secretKey], {
    input: method.toLowerCase() + path + salt + timestamp + CREDENTIALS.accessKey + CREDENTIALS.secretKey + body,
  }).toString().trim().split(/\s+/).at(-1)!;
  return Buffer.from(hex, "ascii").toString("base64");
}

type Captured = { method: string; url: URL; headers: Headers; body: RequestInit["body"]; hasBodyKey: boolean };

/** A transport that records the exact outgoing request and answers with `respond`. */
function capture(respond: (c: Captured) => Response | Promise<Response>) {
  const requests: Captured[] = [];
  const transport: typeof fetch = async (input, init) => {
    const c: Captured = { method: String(init?.method), url: new URL(String(input)), headers: new Headers(init?.headers),
      body: init?.body, hasBodyKey: init !== undefined && Object.hasOwn(init, "body") };
    requests.push(c);
    return respond(c);
  };
  return { requests, transport };
}

const ok = (data: unknown) => new Response(JSON.stringify({ status: { status: "SUCCESS", error_code: "" }, data }), { status: 200 });
const PAYOUT = "payout_0123456789abcdef0123456789abcdef";

/** Every captured request: signed bytes = transmitted bytes, verified independently. */
function assertSignedAsSent(c: Captured, expectedBody: string) {
  const sent = c.body === undefined || c.body === null ? "" : String(c.body);
  assert.equal(sent, expectedBody, "transmitted body");
  const salt = c.headers.get("salt")!, timestamp = c.headers.get("timestamp")!;
  assert.match(salt, /^[0-9a-f]{16}$/, "salt: 16 hex characters (Rapyd: 8-16 characters)");
  assert.match(timestamp, /^\d{10}$/, "timestamp: Unix seconds");
  assert.ok(Math.abs(Number(timestamp) - Date.now() / 1000) < 60, "timestamp is current");
  assert.equal(c.headers.get("access_key"), CREDENTIALS.accessKey);
  assert.equal(c.headers.get("content-type"), "application/json");
  assert.equal(c.headers.get("signature"), independentSignature(c.method, c.url.pathname + c.url.search, salt, timestamp, sent), "signature over the transmitted body");
}

describe("Rapyd request signing", () => {
  it("independent vectors: the openssl implementation reproduces fixed values (empty body differs from {})", () => {
    const path = `/v1/payouts/confirm/${PAYOUT}`;
    // Computed with `openssl dgst -sha256 -hmac SK_TEST_vector | base64` on 2026-12-15.
    assert.equal(independentSignature("POST", path, "0123456789abcdef", "1797367000", ""),
      "MDY5MDZkMmRkODVlZDYzZWFiNTExZjBiZTRkNGIyNTNmZTViODQzNTIwMWJhNWZkZTQ5NDA4YzBhZWVkYzdmZQ==");
    assert.equal(independentSignature("POST", path, "0123456789abcdef", "1797367000", "{}"),
      "MjA5MTE0YjY5MTIzNGIyNGU0ODk0MzliNDlkOWUyYTc2ODJiZWMzYWMxNzQzZDE0ZDAxNDZhNzg4MjQ5MWYwYg==");
    assert.equal(independentSignature("POST", "/v1/payouts", "0123456789abcdef", "1797367000", '{"amount":"2.00","currency":"USD"}'),
      "MTRjMmIzMjBkNjY0ZGI1MDJmY2Y1YmU1MmMzODA1OGMzZWU4NzRiMTZlMGY2ZWIyNWQ1ZWNmY2ExMzgxNjU0Mg==");
    assert.equal(independentSignature("GET", "/v1/ewallets/ewallet_00000000000000000000000000000001/accounts", "0123456789abcdef", "1797367000", ""),
      "MTM1ZWNhNDY2YTRjZjIxZmVjMWY4YmM0NDYyNGEzZTNkOTYwYTc5OTg3OTkwZmU2MTJmZjFmZWRiZGIzZjA2ZA==");
  });

  it("bodyless POST: no payload is transmitted and the empty string is signed", async () => {
    const { requests, transport } = capture(() => ok({ id: PAYOUT }));
    await requestWith(CREDENTIALS, transport)("POST", `/v1/payouts/confirm/${PAYOUT}`, undefined, "pbc_key");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.hasBodyKey, false, "no body key on the request");
    assertSignedAsSent(requests[0]!, "");
    assert.equal(requests[0]!.headers.get("idempotency"), "pbc_key");
  });

  it("a payload with no fields is never sent or signed as {}", async () => {
    const { requests, transport } = capture(() => ok({ id: PAYOUT }));
    await requestWith(CREDENTIALS, transport)("POST", `/v1/payouts/confirm/${PAYOUT}`, {}, "pbc_key");
    assert.equal(requests[0]!.hasBodyKey, false);
    assertSignedAsSent(requests[0]!, "");
  });

  it("ordinary JSON POST keeps its exact compact body, signed byte for byte", async () => {
    const { requests, transport } = capture(() => ok({ id: "payout_x" }));
    const payload = { payout_amount: "2.00", payout_currency: "USD", confirm_automatically: false, ewallets: [{ ewallet: "ewallet_1", percent: 100 }] };
    await requestWith(CREDENTIALS, transport)("POST", "/v1/payouts", payload, "pbu_key");
    assertSignedAsSent(requests[0]!, JSON.stringify(payload));
    assert.deepEqual(JSON.parse(String(requests[0]!.body)), payload);
  });

  it("GET signs the path with its exact query and sends no body", async () => {
    const { requests, transport } = capture(() => ok([]));
    await requestWith(CREDENTIALS, transport)("GET", "/v1/payouts?merchant_reference_id=pbq_inr_1&limit=2");
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.hasBodyKey, false);
    assert.equal(requests[0]!.url.search, "?merchant_reference_id=pbq_inr_1&limit=2");
    assertSignedAsSent(requests[0]!, "");
  });

  it("INR FX confirmation (rapyd-usd confirmPayout): bodyless POST to the documented path, idempotency key, independent signature", async () => {
    const { requests, transport } = capture(() => ok({ id: PAYOUT, status: "Created", amount: 100, payout_currency: "INR", sender_amount: 1.18,
      sender_currency: "USD", merchant_reference_id: "pbq_inr_1", ewallets: [{ ewallet_id: "ewallet_1", amount: 1.18, percent: 100 }] }));
    await createRapydUsdPort(CREDENTIALS, transport).confirmPayout(PAYOUT, "pbx_confirm_key");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "POST");
    assert.equal(requests[0]!.url.pathname, `/v1/payouts/confirm/${PAYOUT}`);
    assert.equal(requests[0]!.hasBodyKey, false);
    assert.equal(requests[0]!.headers.get("idempotency"), "pbx_confirm_key");
    assertSignedAsSent(requests[0]!, "");
  });

  it("USD Sandbox completion: bodyless POST /v1/payouts/complete/{id}/{amount}", async () => {
    const { requests, transport } = capture(() => ok({ id: PAYOUT, status: "Completed" }));
    await createRapydUsdPort(CREDENTIALS, transport).completeSandboxPayout(PAYOUT, "2.00", "pbc_complete_key");
    assert.equal(requests[0]!.url.pathname, `/v1/payouts/complete/${PAYOUT}/2.00`);
    assert.equal(requests[0]!.hasBodyKey, false);
    assertSignedAsSent(requests[0]!, "");
  });

  it("an authentication refusal (401/403) is a definite authentication error, sent once", async () => {
    for (const status of [401, 403]) {
      const { requests, transport } = capture(() => new Response(JSON.stringify({ status: { status: "ERROR", error_code: "UNAUTHENTICATED_API_CALL" } }), { status }));
      await assert.rejects(createRapydUsdPort(CREDENTIALS, transport).confirmPayout(PAYOUT, "k"),
        (e: unknown) => e instanceof RapydError && e.kind === "authentication");
      assert.equal(requests.length, 1, "never retried by the transport");
    }
  });

  it("a timeout or unreadable answer is uncertain for POST and unavailable for GET; nothing is retried", async () => {
    const lost = capture(() => { throw new Error("socket hang up"); });
    await assert.rejects(createRapydUsdPort(CREDENTIALS, lost.transport).confirmPayout(PAYOUT, "k"), (e: unknown) => e instanceof RapydError && e.kind === "uncertain");
    assert.equal(lost.requests.length, 1);
    const garbled = capture(() => new Response("<html>gateway</html>", { status: 502 }));
    await assert.rejects(requestWith(CREDENTIALS, garbled.transport)("GET", "/v1/payouts/" + PAYOUT), (e: unknown) => e instanceof RapydError && e.kind === "unavailable");
    assert.equal(garbled.requests.length, 1);
    const late = capture(() => new Promise<Response>((_r, reject) => setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), 5)));
    await assert.rejects(requestWith(CREDENTIALS, late.transport)("POST", `/v1/payouts/confirm/${PAYOUT}`, undefined, "k"),
      (e: unknown) => e instanceof RapydError && e.kind === "uncertain");
    assert.equal(late.requests.length, 1);
  });
});
