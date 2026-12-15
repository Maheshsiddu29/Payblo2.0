import assert from "node:assert/strict";
import test from "node:test";
import { trustedClientIp } from "../app/api/payblo-v2/proxy-policy.ts";
import { api, ServiceError } from "../app/(glass)/v2/service.ts";

test("only a selected public ingress may supply a bare client IP", () => {
  const headers = new Headers({
    "x-payblo-client-ip": "198.51.100.1",
    "x-forwarded-for": "198.51.100.2",
    "x-envoy-external-address": "2001:db8::1",
    "x-vercel-forwarded-for": "198.51.100.3",
  });
  assert.equal(trustedClientIp(headers, {}), undefined);
  assert.equal(trustedClientIp(headers, { VERCEL: "1" }), "198.51.100.3");
  const northflank = { PAYBLO_V2_CLIENT_IP_SOURCE: "northflank" };
  assert.equal(trustedClientIp(headers, northflank), "2001:db8::1");
  for (const value of ["198.51.100.1, 198.51.100.2", "127.0.0.1:80", "fe80::1%lo0"]) {
    headers.set("x-envoy-external-address", value);
    assert.equal(trustedClientIp(headers, northflank), undefined);
  }
});

test("429 blocks the API quota through Retry-After, including a new read before the deadline", async (t) => {
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  const fetcher = t.mock.method(globalThis, "fetch", async (url: string) =>
    url.endsWith("/auth/challenges") || url.endsWith("/auth/sessions")
      ? new Response(null, { status: 429, headers: { "Retry-After": "75" } })
      : Response.json({}));
  const read = (data: unknown) => data;
  await assert.rejects(api("auth/challenges", read, { method: "POST" }), (error) =>
    error instanceof ServiceError && error.code === "RATE_LIMITED" && error.retryAfterSeconds === 75);
  clock.mock.mockImplementation(() => start + 74_000);
  await assert.rejects(api("auth/sessions", read, { method: "POST" }), (error) =>
    error instanceof ServiceError && error.retryAfterSeconds === 1);
  assert.equal(fetcher.mock.callCount(), 1);
  await api("auth/session", read);
  assert.equal(fetcher.mock.callCount(), 2);
  clock.mock.mockImplementation(() => start + 75_000);
  await assert.rejects(api("auth/sessions", read, { method: "POST" }), ServiceError);
  assert.equal(fetcher.mock.callCount(), 3);
});
