import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import Fastify from "fastify";
import { RpcUnavailableError, createKitRpc } from "../src/v2/solana/rpc.ts";
import { redactSecrets, registerSecrets, safeUrl, serializeError, v2LoggerOptions } from "../src/v2/redact.ts";

/**
 * M6.1 regression: no credential survives into logs, error responses or startup messages. The secrets here are
 * random per run (never real), so a leak cannot be confused with a fixture.
 */
const KEY = randomBytes(18).toString("hex"); // 36 characters, Helius-shaped length
const JEV = `ts_${randomBytes(40).toString("base64url")}`;

describe("secret redaction (M6.1)", () => {
  it("redacts RPC and WebSocket URLs carrying an api key, by shape alone", () => {
    for (const url of [`https://mainnet.helius-rpc.com/?api-key=${KEY}`, `wss://devnet.helius-rpc.com/?api-key=${KEY}&x=1`, `https://rpc.example/x?apiKey=${KEY}`,
      `https://rpc.example/x?token=${KEY}#frag`]) {
      const out = redactSecrets(`request to ${url} failed, reason: connect ECONNREFUSED`);
      assert.ok(!out.includes(KEY), out);
      assert.match(out, /\[redacted\]/);
    }
    assert.equal(safeUrl(`https://user:pw@mainnet.helius-rpc.com/v0/?api-key=${KEY}`), "https://mainnet.helius-rpc.com/v0/");
  });

  it("redacts userinfo, bearer tokens, secret-named JSON fields and header lines", () => {
    const text = [`postgres://payblo:${KEY}@db.internal:5432/payblo`, `Authorization: Bearer ${KEY}`, `{"apiKey":"${KEY}","secret_key":"${KEY}"}`,
      `x-api-key=${KEY}`, `access_key: ${KEY}`].join("\n");
    assert.ok(!redactSecrets(text).includes(KEY), redactSecrets(text));
  });

  it("redacts registered secret values wherever they appear, even unshaped", () => {
    registerSecrets([JEV, `https://mainnet.helius-rpc.com/?api-key=${KEY}`]);
    assert.ok(!redactSecrets(`model call failed with key ${JEV} in a message`).includes(JEV));
    assert.ok(!redactSecrets(`path /keys/${KEY}/status`).includes(KEY), "the key inside a registered URL is registered on its own");
    registerSecrets(["short", null, undefined]);
    assert.equal(redactSecrets("a short word stays"), "a short word stays", "short values are never registered");
  });

  it("serialises an RPC failure and its whole cause chain without the key", async () => {
    // A real kit transport against a closed loopback port, with a key in the URL: the failure's cause names the URL.
    const rpc = createKitRpc(`http://127.0.0.1:9/?api-key=${KEY}`, "rpc-test", { deadlinesMs: { getGenesisHash: 2_000 } });
    const error = await rpc.getGenesisHash().then(() => null, (e: unknown) => e);
    assert.ok(error instanceof RpcUnavailableError);
    assert.ok(!error.message.includes(KEY), "the wrapped message names method and category only");
    const serialised = JSON.stringify(serializeError(error));
    assert.ok(!serialised.includes(KEY), serialised.slice(0, 300));
    assert.ok(!JSON.stringify(error.toLog()).includes(KEY));
    const nested = new Error("outer", { cause: new Error(`inner https://x/?api-key=${KEY}`, { cause: `deep ${KEY}` }) });
    assert.ok(!JSON.stringify(serializeError(nested)).includes(KEY));
  });

  it("keeps the key out of the server's request log when a handler fails with it, and out of the 500 answer", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: v2LoggerOptions({ write: (line) => lines.push(line) }) });
    app.get("/boom", async () => {
      throw new Error("upstream failed", { cause: new Error(`fetch https://mainnet.helius-rpc.com/?api-key=${KEY} refused`) });
    });
    app.get("/headers", async (request) => {
      request.log.info({ req: { headers: { authorization: `Bearer ${KEY}` } } }, "headers");
      return { ok: true };
    });
    const boom = await app.inject({ method: "GET", url: "/boom" });
    await app.inject({ method: "GET", url: "/headers", headers: { authorization: `Bearer ${KEY}` } });
    await app.close();
    assert.equal(boom.statusCode, 500);
    assert.ok(!boom.body.includes(KEY), "the error answer never carries it");
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok(!line.includes(KEY), line.slice(0, 300));
  });
});
