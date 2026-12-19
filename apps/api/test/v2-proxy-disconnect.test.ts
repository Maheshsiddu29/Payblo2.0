// Regression test for GHSA-xf8g-mcp2-r5vm (fastify < 5.12.9): an early client disconnect during an async
// onRequest hook could let the route handler run after the hook had already refused the request.
// Loopback only: no database, no RPC, no credentials. A recording onRoute wrapper notes every protected
// handler that runs; an unauthenticated request must never reach one.
import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { V2Context } from "../src/v2/context.ts";
import { registerV2Routes } from "../src/v2/routes.ts";

const TOKEN = "x".repeat(48);
const TARGETS = ["GET /v2/balances HTTP/1.1", "GET /v2/intents HTTP/1.1", "GET /v2/merchant/requests HTTP/1.1"];
const ROUNDS = 50; // 3 targets x 50 rounds = 150 disconnecting requests per mode
const DELAYS_MS = [0, 1, 5, 10, 15, 20];

interface Harness {
  app: FastifyInstance;
  port: number;
  handlerRuns: string[];
  arm(): void;
}

async function harness(withAsyncOnSend: boolean): Promise<Harness> {
  let armed = false;
  const handlerRuns: string[] = [];
  const ctx = { pool: { query: async () => ({ rows: [] }) }, config: { proxyToken: TOKEN, rateLimits: null } } as unknown as V2Context;
  const app = Fastify({ logger: false, bodyLimit: 16_384 });
  // onRoute adds no request-lifecycle hook, so it does not change the behaviour under test.
  app.addHook("onRoute", (route) => {
    const inner = route.handler as (...args: unknown[]) => unknown;
    route.handler = function (this: unknown, ...args: unknown[]) {
      if (armed) handlerRuns.push(`${String(route.method)} ${route.url}`);
      return inner.apply(this, args);
    } as typeof route.handler;
  });
  registerV2Routes(app, ctx);
  if (withAsyncOnSend) {
    // The advisory's precondition: a later async hook that holds the reply while it does I/O.
    app.addHook("onSend", async (_request, _reply, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return payload;
    });
  }
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as net.AddressInfo).port;
  return { app, port, handlerRuns, arm: () => { armed = true; } };
}

function disconnectingRequest(port: number, line: string, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`${line}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      if (delayMs === 0) setImmediate(() => socket.destroy());
      else setTimeout(() => socket.destroy(), delayMs);
    });
    socket.on("close", () => resolve());
    socket.on("error", () => resolve());
  });
}

async function runMode(withAsyncOnSend: boolean): Promise<{ attempts: number; runs: string[]; refused: number; detectorRuns: number }> {
  const h = await harness(withAsyncOnSend);
  try {
    h.arm();
    let attempts = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const line of TARGETS) {
        await disconnectingRequest(h.port, line, DELAYS_MS[round % DELAYS_MS.length]!);
        attempts += 1;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const runs = [...h.handlerRuns];
    // A connected unauthenticated request is refused by the hook.
    const refused = (await fetch(`http://127.0.0.1:${h.port}/v2/balances`)).status;
    assert.equal(h.handlerRuns.length, runs.length, "a refused request must not run a handler");
    // Detector check: with the proxy token, the request passes the hook and the wrapper records the handler.
    await fetch(`http://127.0.0.1:${h.port}/v2/balances`, { headers: { "x-payblo-proxy-token": TOKEN } });
    return { attempts, runs, refused, detectorRuns: h.handlerRuns.length - runs.length };
  } finally {
    await h.app.close();
  }
}

describe("v2 proxy-token hook under early client disconnects (GHSA-xf8g-mcp2-r5vm)", () => {
  it("as shipped: no protected handler runs for unauthenticated requests that disconnect early", async () => {
    const result = await runMode(false);
    assert.equal(result.attempts, 150);
    assert.equal(result.refused, 403);
    assert.equal(result.detectorRuns, 1, "the handler wrapper must record an authenticated request");
    assert.deepEqual(result.runs, []);
  });

  it("positive control: with an async onSend hook holding the reply, no protected handler runs either", async () => {
    // On fastify 5.12.8 this mode ran protected handlers (150 of 450 attempts in the P00-R harness).
    const result = await runMode(true);
    assert.equal(result.attempts, 150);
    assert.equal(result.refused, 403);
    assert.equal(result.detectorRuns, 1, "the handler wrapper must record an authenticated request");
    assert.deepEqual(result.runs, []);
  });
});
