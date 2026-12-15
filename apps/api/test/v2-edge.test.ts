import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Fastify from "fastify";
import { createPool } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { RateLimiter, routeGroup } from "../src/v2/edge.ts";
import { registerV2Routes } from "../src/v2/routes.ts";
import { assertExpectedDatabase, loadV2Config } from "../src/v2/server.ts";

const TOKEN = "t".repeat(40);

function app(config: Record<string, unknown>) {
  const instance = Fastify();
  registerV2Routes(instance, { pool: { query: async () => ({ rows: [] }) }, config } as unknown as V2Context);
  return instance;
}

describe("v2 edge protection", () => {
  it("refuses every API request without the proxy token, before any handler, and exempts health probes", async () => {
    const api = app({ proxyToken: TOKEN });
    for (const url of ["/healthz", "/readyz", "/v2/healthz", "/v2/readyz"]) {
      assert.equal((await api.inject({ method: "GET", url })).statusCode, 200, url);
    }
    const missing = await api.inject({ method: "POST", url: "/v2/auth/challenges", payload: {} });
    assert.equal(missing.statusCode, 403);
    assert.equal(missing.json().error.code, "ORIGIN_NOT_ALLOWED");
    const wrong = await api.inject({ method: "GET", url: "/v2/auth/session", headers: { "x-payblo-proxy-token": "t".repeat(39) } });
    assert.equal(wrong.statusCode, 403);
    const unknown = await api.inject({ method: "GET", url: "/anything" });
    assert.equal(unknown.statusCode, 403, "unknown paths are not revealed either");
    const allowed = await api.inject({ method: "GET", url: "/v2/auth/session", headers: { "x-payblo-proxy-token": TOKEN } });
    assert.equal(allowed.statusCode, 401, "past the proxy check, the session check answers");
  });

  it("limits sign-in attempts per client and trusts the reported client address only with the proxy token", async () => {
    const limits = { authPerMinute: 2, publicPerMinute: 100, generalPerMinute: 100 };
    const withProxy = app({ proxyToken: TOKEN, rateLimits: limits });
    const call = (ip: string) => withProxy.inject({
      method: "POST", url: "/v2/auth/challenges", payload: {}, headers: { "x-payblo-proxy-token": TOKEN, "x-payblo-client-ip": ip },
    });
    assert.notEqual((await call("198.51.100.1")).statusCode, 429);
    assert.notEqual((await call("198.51.100.1")).statusCode, 429);
    const limited = await call("198.51.100.1");
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers["retry-after"], "60");
    assert.equal(limited.json().error.code, "RATE_LIMITED");
    assert.notEqual((await call("198.51.100.2")).statusCode, 429, "another client has its own window");
    const junk = (value: string) => withProxy.inject({
      method: "POST", url: "/v2/auth/challenges", payload: {}, headers: { "x-payblo-proxy-token": TOKEN, "x-payblo-client-ip": value },
    });
    await junk("not-an-ip-1");
    await junk("not-an-ip-2");
    assert.equal((await junk("not-an-ip-3")).statusCode, 429, "a value that is not an IP address falls back to the peer address");

    const direct = app({ rateLimits: limits });
    const spoof = (ip: string) => direct.inject({ method: "POST", url: "/v2/auth/challenges", payload: {}, headers: { "x-payblo-client-ip": ip } });
    await spoof("203.0.113.1");
    await spoof("203.0.113.2");
    assert.equal((await spoof("203.0.113.3")).statusCode, 429, "without a proxy token the header is ignored");
  });

  it("groups routes and bounds its table", () => {
    assert.equal(routeGroup("POST", "/v2/auth/challenges"), "authPerMinute");
    assert.equal(routeGroup("POST", "/v2/auth/sessions"), "authPerMinute");
    assert.equal(routeGroup("GET", "/v2/auth/session"), "generalPerMinute");
    assert.equal(routeGroup("POST", "/v2/payment-links/resolve"), "publicPerMinute");
    assert.equal(routeGroup("GET", "/v2/payment-requests/by-reference/abc/status"), "publicPerMinute");
    const limiter = new RateLimiter({ authPerMinute: 1, publicPerMinute: 1, generalPerMinute: 1 }, 2);
    assert.equal(limiter.allow("a", "generalPerMinute", 0), true);
    assert.equal(limiter.allow("b", "generalPerMinute", 0), true);
    assert.equal(limiter.allow("c", "generalPerMinute", 1), false, "a full table refuses new clients");
    assert.equal(limiter.allow("c", "generalPerMinute", 60_001), true, "ended windows are pruned");
  });
});

describe("v2 startup guards", () => {
  const base = { V2_RPC_URLS: "https://rpc.invalid", V2_WEB_ORIGIN: "https://pay.example.com", V2_DATABASE_NAME: "payblo_v2" };

  it("requires the v2 database name and, in production, a proxy token of at least 32 characters", () => {
    assert.throws(() => loadV2Config({ ...base, V2_DATABASE_NAME: "" }), /V2_DATABASE_NAME/);
    assert.throws(() => loadV2Config({ ...base, NODE_ENV: "production" }), /V2_PROXY_TOKEN is required/);
    assert.throws(() => loadV2Config({ ...base, V2_PROXY_TOKEN: "short" }), /at least 32/);
    assert.throws(() => loadV2Config({ ...base, NODE_ENV: "production", V2_PROXY_TOKEN: TOKEN }), /V2_SIGNING_ENVIRONMENT is required/);
    assert.throws(() => loadV2Config({ ...base, V2_SIGNING_ENVIRONMENT: "both" }), /local or hosted/);
    assert.equal(loadV2Config(base).signingEnvironment, "local");
    const loaded = loadV2Config({ ...base, NODE_ENV: "production", V2_PROXY_TOKEN: TOKEN, V2_SIGNING_ENVIRONMENT: "hosted" });
    assert.equal(loaded.signingEnvironment, "hosted");
    assert.equal(loaded.databaseName, "payblo_v2");
    assert.equal(loaded.config.proxyToken, TOKEN);
    assert.notEqual(loaded.config.rateLimits, null);
  });

  const url = (process.env.TEST_DATABASE_URL ?? "").trim();
  it("refuses to migrate or serve any database but the configured one", { skip: url.length === 0 ? "TEST_DATABASE_URL is not set" : false }, async () => {
    const pool = createPool(url, 1);
    try {
      const actual = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
      await assertExpectedDatabase(pool, actual);
      await assert.rejects(assertExpectedDatabase(pool, "payblo_v2_other"), /Refusing to migrate or serve it/);
    } finally {
      await pool.end();
    }
  });
});
