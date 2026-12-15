import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import type { V2Context } from "../src/v2/context.ts";
import { registerV2Routes } from "../src/v2/routes.ts";

function appWith(query: () => Promise<unknown>) {
  const app = Fastify();
  registerV2Routes(app, { pool: { query }, config: {} } as unknown as V2Context);
  return app;
}

test("liveness answers without touching the database", async () => {
  let calls = 0;
  const app = appWith(async () => { calls += 1; return { rows: [] }; });
  const response = await app.inject({ method: "GET", url: "/v2/healthz" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: "ok" });
  assert.equal(calls, 0);
});

test("readiness follows the database and reveals nothing else", async () => {
  const up = await appWith(async () => ({ rows: [] })).inject({ method: "GET", url: "/v2/readyz" });
  assert.equal(up.statusCode, 200);
  assert.deepEqual(up.json(), { status: "ready" });
  const down = await appWith(async () => { throw new Error("connect ECONNREFUSED 10.0.0.1:5432 password=secret"); })
    .inject({ method: "GET", url: "/v2/readyz" });
  assert.equal(down.statusCode, 503);
  assert.deepEqual(down.json(), { status: "unavailable" });
  assert.equal(down.body.includes("secret"), false);
});
