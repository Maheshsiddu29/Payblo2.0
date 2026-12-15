import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, generateKeyPair, getAddressFromPublicKey, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import { parseApiErrorBody, parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { loadV2Config } from "../src/v2/server.ts";
import { type FailoverEvent, createFailoverRpc, snapshotSlotsAgree } from "../src/v2/solana/failover-rpc.ts";
import { consistentSimulation } from "../src/v2/snapshot.ts";
import type { V2Context } from "../src/v2/context.ts";
import { PaymentTransactionShapeError, buildPaymentTransaction } from "../src/v2/solana/payment-tx.ts";
import { type RpcFailureCategory, type SolanaRpcPort, RpcUnavailableError, classifyRpcFailure, createKitRpc } from "../src/v2/solana/rpc.ts";
import { instrumentRpc, runTraced } from "../src/v2/trace.ts";
import { FakeLedger } from "./v2/fake-ledger.ts";
import { World } from "./v2/world.ts";

/**
 * PERF-01 Step 1, B1: RPC failure classification, per-request deadlines and bounded read-only failover.
 * Broadcasts are never retried or failed over; finality keeps reading each endpoint independently.
 * D1: simulations only ever carry non-executable bytes, so they fail over like reads.
 */

type Degradable = { port: SolanaRpcPort; calls: Map<string, number>; down: Map<string, RpcFailureCategory> };

/**
 * Wraps a port so chosen methods fail with a classified error, and counts every call per method.
 *
 * Inputs:
 *   inner - The port.
 *
 * Returns:
 *   The wrapper, its call counts and the failing methods (method → category; "*" for all).
 *
 * Errors: None.
 */
function degradable(inner: SolanaRpcPort): Degradable {
  const calls = new Map<string, number>();
  const down = new Map<string, RpcFailureCategory>();
  const port = new Proxy(inner, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function" || typeof key !== "string") return value;
      return async (...args: unknown[]) => {
        calls.set(key, (calls.get(key) ?? 0) + 1);
        if ((key === "simulate" || key === "snapshotSimulation") && (args[1] as { sigVerify?: boolean } | undefined)?.sigVerify === true) {
          calls.set("simulate.signed", (calls.get("simulate.signed") ?? 0) + 1);
        }
        const category = down.get(key) ?? down.get("*");
        if (category !== undefined) throw new RpcUnavailableError(`RPC ${key} failed (${category})`, { category, method: key, endpoint: target.label });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { port, calls, down };
}

const sum = (calls: Map<string, number>) => [...calls.values()].reduce((a, b) => a + b, 0);

/**
 * A sponsored payment transaction signed by its customer, as the fee payer's signature withheld and as fully signed.
 *
 * Inputs: None.
 *
 * Returns:
 *   Both wire forms.
 *
 * Errors: None.
 */
async function paymentBytes(): Promise<{ withheld: Uint8Array; executable: Uint8Array }> {
  const [feePayer, customer] = await Promise.all([generateKeyPair(), generateKeyPair()]);
  const [feePayerAddress, customerAddress] = await Promise.all([getAddressFromPublicKey(feePayer.publicKey), getAddressFromPublicKey(customer.publicKey)]);
  const built = buildPaymentTransaction({
    feePayer: feePayerAddress, customer: customerAddress, customerTokenAccount: "11111111111111111111111111111112",
    recipientTokenAccount: "11111111111111111111111111111113", mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6,
    amount: 1n, references: [], blockhash: "11111111111111111111111111111114", lastValidBlockHeight: 10n,
    computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 1n,
  });
  const unsigned = getTransactionDecoder().decode(built.unsignedWire);
  const customerSigned = await partiallySignTransaction([customer], unsigned);
  const withheld = new Uint8Array(getTransactionEncoder().encode(customerSigned));
  const executable = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([feePayer], customerSigned)));
  return { withheld, executable };
}

describe("RPC failure classification", () => {
  it("separates timeouts, rate limits, transport failures, malformed answers and deterministic refusals", () => {
    assert.equal(classifyRpcFailure(new DOMException("deadline", "TimeoutError")).category, "TIMEOUT");
    assert.equal(classifyRpcFailure(new DOMException("aborted", "AbortError")).category, "TIMEOUT");
    const http = (statusCode: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: "x", statusCode });
    assert.deepEqual(classifyRpcFailure(http(429)), { category: "RATE_LIMITED", httpStatus: 429, rpcCode: null });
    assert.deepEqual(classifyRpcFailure(http(503)), { category: "TRANSPORT", httpStatus: 503, rpcCode: null });
    assert.deepEqual(classifyRpcFailure(http(408)), { category: "TRANSPORT", httpStatus: 408, rpcCode: null });
    assert.deepEqual(classifyRpcFailure(http(401)), { category: "REJECTED", httpStatus: 401, rpcCode: null });
    assert.equal(classifyRpcFailure(new TypeError("fetch failed")).category, "TRANSPORT");
    assert.equal(classifyRpcFailure(new SyntaxError("Unexpected token")).category, "MALFORMED");
  });

  it("is retryable for every category except a deterministic refusal", () => {
    for (const category of ["TIMEOUT", "RATE_LIMITED", "TRANSPORT", "MALFORMED"] as const) {
      assert.equal(new RpcUnavailableError("x", { category }).retryable, true, category);
    }
    assert.equal(new RpcUnavailableError("x", { category: "REJECTED" }).retryable, false);
  });
});

describe("createKitRpc against a local HTTP endpoint", () => {
  let server: Server;
  let url: string;
  let mode: "slow" | "429" | "503" | "not-json" | "node-unhealthy" | "invalid-params" | "wrong-shape" | "ok" = "ok";
  let requests = 0;

  before(async () => {
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      requests += 1;
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const id = (JSON.parse(body) as { id: unknown }).id;
        const json = (payload: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(payload)); };
        if (mode === "slow") { setTimeout(() => json({ jsonrpc: "2.0", id, result: 1 }), 1_500); return; }
        if (mode === "429") { response.writeHead(429); response.end("Too Many Requests"); return; }
        if (mode === "503") { response.writeHead(503); response.end("unavailable"); return; }
        if (mode === "not-json") { response.writeHead(200, { "content-type": "application/json" }); response.end("<html>"); return; }
        if (mode === "node-unhealthy") { json({ jsonrpc: "2.0", id, error: { code: -32005, message: "Node is behind by 120 slots" } }); return; }
        if (mode === "invalid-params") { json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid param" } }); return; }
        if (mode === "wrong-shape") { json({ jsonrpc: "2.0", id, result: "not a height" }); return; }
        json({ jsonrpc: "2.0", id, result: 4242 });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    url = `http://127.0.0.1:${address.port}/secret-api-key-path`;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const expectFailure = async (category: RpcFailureCategory, extra: Partial<Record<"httpStatus" | "rpcCode", number>> = {}) => {
    const port = createKitRpc(url, "rpc-test", { deadlinesMs: { getBlockHeight: 300 } });
    const started = performance.now();
    const error = await port.getBlockHeight("confirmed").then(() => null, (cause: unknown) => cause);
    assert.ok(error instanceof RpcUnavailableError, String(error));
    assert.equal(error.category, category);
    assert.equal(error.method, "getBlockHeight");
    assert.equal(error.endpoint, "rpc-test");
    for (const [key, value] of Object.entries(extra)) assert.equal(error[key as "httpStatus" | "rpcCode"], value);
    // Never the URL or its key, in the message or the log fields.
    assert.ok(!error.message.includes("secret-api-key-path") && !JSON.stringify(error.toLog()).includes("127.0.0.1"));
    return performance.now() - started;
  };

  it("answers normally", async () => {
    mode = "ok";
    assert.equal(await createKitRpc(url, "rpc-test").getBlockHeight("confirmed"), 4242n);
  });

  it("enforces the per-method deadline and reports TIMEOUT", async () => {
    mode = "slow";
    const elapsed = await expectFailure("TIMEOUT");
    assert.ok(elapsed < 1_000, `gave up after ${elapsed} ms, not at the 300 ms deadline`);
  });

  it("classifies HTTP 429, HTTP 503, unparseable bodies and JSON-RPC errors", async () => {
    mode = "429"; await expectFailure("RATE_LIMITED", { httpStatus: 429 });
    mode = "503"; await expectFailure("TRANSPORT", { httpStatus: 503 });
    mode = "not-json"; await expectFailure("MALFORMED");
    mode = "node-unhealthy"; await expectFailure("TRANSPORT", { rpcCode: -32005 });
    mode = "invalid-params"; await expectFailure("REJECTED", { rpcCode: -32602 });
    mode = "wrong-shape"; await expectFailure("MALFORMED");
  });

  it("reads the simulation's accounts with one getMultipleAccounts request at one slot", async () => {
    mode = "ok";
    const seen: string[] = [];
    const original = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
    server.removeAllListeners("request");
    server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const { id, method } = JSON.parse(body) as { id: unknown; method: string };
        seen.push(method);
        const reply = (result: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ jsonrpc: "2.0", id, result })); };
        if (method === "getMultipleAccounts") {
          reply({ context: { slot: 77 }, value: [null, { lamports: 5, owner: "11111111111111111111111111111111", data: ["", "base64"], executable: false, rentEpoch: 0, space: 0 }] });
        } else {
          reply({ context: { slot: 77 }, value: { err: null, logs: [], accounts: [null, null], unitsConsumed: 100, returnData: null } });
        }
      });
    });
    try {
      const port = createKitRpc(url, "rpc-test");
      const result = await port.snapshotSimulation(new Uint8Array(Buffer.from("AQ==", "base64")), {
        sigVerify: false, tokenAccounts: ["11111111111111111111111111111112"], lamportAccounts: ["11111111111111111111111111111113"],
      });
      assert.deepEqual(seen.sort(), ["getMultipleAccounts", "simulateTransaction"]);
      assert.equal(result.accountsSlot, 77n);
      assert.equal(result.simulation.slot, 77n);
      assert.equal(result.tokens[0]!.exists, false);
      assert.deepEqual(result.lamports, [5n]);
    } finally {
      server.removeAllListeners("request");
      server.on("request", original);
    }
  });

  it("sends a broadcast exactly once: no client retry, even when the answer times out", async () => {
    mode = "slow";
    requests = 0;
    const port = createKitRpc(url, "rpc-test", { deadlinesMs: { sendTransaction: 200 } });
    const error = await port.sendRaw(new Uint8Array(10)).then(() => null, (cause: unknown) => cause);
    assert.ok(error instanceof RpcUnavailableError && error.category === "TIMEOUT");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(requests, 1);
  });
});

describe("bounded read-only failover", () => {
  const ledger = () => {
    const base = new FakeLedger("rpc-1");
    return { primary: degradable(base), secondary: degradable(base.endpoint("rpc-2")) };
  };

  it("serves a read from the second endpoint when the first fails, then prefers it during the cool-down", async () => {
    const { primary, secondary } = ledger();
    let clock = 0;
    const events: FailoverEvent[] = [];
    const port = createFailoverRpc([primary.port, secondary.port], { nowMs: () => clock, cooldownMs: 15_000, log: (event) => events.push(event) });
    primary.down.set("getBlockHeight", "TIMEOUT");
    assert.equal(typeof (await port.getBlockHeight("confirmed")), "bigint");
    assert.equal(primary.calls.get("getBlockHeight"), 1);
    assert.equal(secondary.calls.get("getBlockHeight"), 1);
    assert.deepEqual(events, [{ service: "v2-rpc", event: "RPC_FAILOVER", method: "getBlockHeight", from: "rpc-1", to: "rpc-2", category: "TIMEOUT", httpStatus: null, rpcCode: null }]);
    // During the cool-down the healthy endpoint is asked first: no deadline is spent on the degraded one.
    clock = 5_000;
    await port.getTokenAccount("11111111111111111111111111111111");
    assert.equal(primary.calls.get("getTokenAccount") ?? 0, 0);
    assert.equal(secondary.calls.get("getTokenAccount"), 1);
    // After the cool-down the primary is first again.
    clock = 16_000;
    primary.down.clear();
    await port.getLamports("11111111111111111111111111111111");
    assert.equal(primary.calls.get("getLamports"), 1);
    assert.equal(secondary.calls.get("getLamports") ?? 0, 0);
  });

  it("tries at most twice: both endpoints failing surfaces one classified error after two calls", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([primary.port, secondary.port], { log: () => undefined });
    primary.down.set("*", "RATE_LIMITED");
    secondary.down.set("*", "TRANSPORT");
    const error = await port.getLatestBlockhash().then(() => null, (cause: unknown) => cause);
    assert.ok(error instanceof RpcUnavailableError);
    assert.equal(error.category, "TRANSPORT");
    assert.equal(error.endpoint, "rpc-2");
    assert.equal(sum(primary.calls) + sum(secondary.calls), 2);
  });

  it("never fails over a deterministic refusal or a non-RPC error", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([primary.port, secondary.port], { log: () => undefined });
    primary.down.set("getTransaction", "REJECTED");
    await assert.rejects(port.getTransaction("x", "confirmed"), (error: unknown) => error instanceof RpcUnavailableError && error.category === "REJECTED");
    assert.equal(sum(secondary.calls), 0);
  });

  it("with one endpoint, retries a read once on the same endpoint after a pause", async () => {
    const { primary } = ledger();
    const pauses: number[] = [];
    const port = createFailoverRpc([primary.port], { sameEndpointBackoffMs: 200, sleep: async (ms) => { pauses.push(ms); }, log: () => undefined });
    primary.down.set("getBlockHeight", "TRANSPORT");
    await assert.rejects(port.getBlockHeight("finalized"));
    assert.equal(primary.calls.get("getBlockHeight"), 2);
    assert.deepEqual(pauses, [200]);
  });

  it("broadcasts once on the primary only, even when it fails and even during a cool-down", async () => {
    const { primary, secondary } = ledger();
    let clock = 0;
    const port = createFailoverRpc([primary.port, secondary.port], { nowMs: () => clock, log: () => undefined });
    primary.down.set("sendRaw", "TIMEOUT");
    await assert.rejects(port.sendRaw(new Uint8Array(1)), (error: unknown) => error instanceof RpcUnavailableError && error.category === "TIMEOUT");
    assert.equal(primary.calls.get("sendRaw"), 1);
    assert.equal(secondary.calls.get("sendRaw") ?? 0, 0);
    // Put the primary into cool-down with a failed read; the broadcast still goes to the primary, once.
    primary.down.set("getBlockHeight", "TIMEOUT");
    await port.getBlockHeight("confirmed");
    clock = 1_000;
    await assert.rejects(port.sendRaw(new Uint8Array(1)));
    assert.equal(primary.calls.get("sendRaw"), 2);
    assert.equal(secondary.calls.get("sendRaw") ?? 0, 0);
  });

  it("fails over a simulation of non-executable bytes and refuses executable bytes before any endpoint is called", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([primary.port, secondary.port], { log: () => undefined });
    primary.down.set("simulate", "TIMEOUT");
    const bytes = await paymentBytes();
    const options = { tokenAccounts: [], lamportAccounts: [] };
    // The fee payer's signature is present: refused locally, no endpoint called.
    await assert.rejects(port.simulate(bytes.executable, { ...options, sigVerify: false }), PaymentTransactionShapeError);
    await assert.rejects(port.simulate(bytes.executable, { ...options, sigVerify: true }), PaymentTransactionShapeError);
    assert.equal(primary.calls.get("simulate") ?? 0, 0);
    assert.equal(secondary.calls.get("simulate") ?? 0, 0);
    // Fee payer signature withheld (customer authorization kept): failed over to the second endpoint.
    await port.simulate(bytes.withheld, { ...options, sigVerify: false });
    assert.equal(primary.calls.get("simulate"), 1);
    assert.equal(secondary.calls.get("simulate"), 1);
  });

  it("after the primary answers a snapshot at two slots, takes snapshots from the secondary for the cool-down", async () => {
    const { primary, secondary } = ledger();
    // The primary's account read lags its simulation by one slot, as measured on a load-balanced provider.
    let skew = 1n;
    const skewed: SolanaRpcPort = new Proxy(primary.port, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (key !== "snapshotSimulation") return value;
        return async (...args: unknown[]) => {
          const snap = await (value as (...a: unknown[]) => Promise<Awaited<ReturnType<SolanaRpcPort["snapshotSimulation"]>>>).apply(target, args);
          return { ...snap, accountsSlot: snap.simulation.slot - skew };
        };
      },
    });
    let clock = 0;
    const port = createFailoverRpc([skewed, secondary.port], { nowMs: () => clock, cooldownMs: 15_000, log: () => undefined });
    const bytes = await paymentBytes();
    const options = { tokenAccounts: [], lamportAccounts: [], sigVerify: false };
    const first = await port.snapshotSimulation(bytes.withheld, options);
    assert.equal(snapshotSlotsAgree(first), false, "the inconsistent answer is returned for the caller to refuse");
    assert.equal(primary.calls.get("snapshotSimulation"), 1);
    // The caller's retry goes to the secondary, whose answer is consistent.
    assert.equal(snapshotSlotsAgree(await port.snapshotSimulation(bytes.withheld, options)), true);
    assert.equal(secondary.calls.get("snapshotSimulation"), 1);
    // consistentSimulation (the engine's guard) accepts within its attempts, never a mixed-slot answer.
    clock = 20_000;
    const accepted = await consistentSimulation({ rpc: port } as unknown as V2Context, bytes.withheld,
      { sigVerify: false, tokenAccounts: [], lamportAccounts: [] });
    assert.equal(accepted.simulation.endpoint, "rpc-2");
    assert.equal(primary.calls.get("snapshotSimulation"), 2, "after the cool-down the primary is asked again");
    // A secondary that is down falls back to the primary within the same call.
    secondary.down.set("snapshotSimulation", "TIMEOUT");
    skew = 0n;
    assert.equal(snapshotSlotsAgree(await port.snapshotSimulation(bytes.withheld, options)), true);
    assert.equal(primary.calls.get("snapshotSimulation"), 3);
    // Other reads keep preferring the primary: only snapshots moved.
    await port.getBlockHeight("confirmed");
    assert.equal(primary.calls.get("getBlockHeight"), 1);
    assert.equal(secondary.calls.get("getBlockHeight") ?? 0, 0);
  });

  it("keeps a simulation snapshot on one endpoint and fails it over whole", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([primary.port, secondary.port], { log: () => undefined });
    primary.down.set("snapshotSimulation", "TIMEOUT");
    const bytes = await paymentBytes();
    const options = { tokenAccounts: [], lamportAccounts: [] };
    await port.snapshotSimulation(bytes.withheld, { ...options, sigVerify: false });
    assert.equal(secondary.calls.get("snapshotSimulation"), 1, "snapshot failed over whole");
    assert.equal(secondary.calls.get("getTokenAccount") ?? 0, 0, "no account read left on another endpoint");
    await assert.rejects(port.snapshotSimulation(bytes.executable, { ...options, sigVerify: false }), PaymentTransactionShapeError);
    assert.equal(secondary.calls.get("snapshotSimulation"), 1, "executable bytes reached no endpoint");
  });

  it("never fails over a simulation that ran and reported an execution error", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([primary.port, secondary.port], { log: () => undefined });
    const bytes = await paymentBytes();
    // The fake knows neither the blockhash nor the accounts: the simulation runs and reports an error.
    const result = await port.simulate(bytes.withheld, { tokenAccounts: [], lamportAccounts: [], sigVerify: false });
    assert.notEqual(result.err, null);
    assert.equal(primary.calls.get("simulate"), 1);
    assert.equal(secondary.calls.get("simulate") ?? 0, 0);
  });

  it("counts failures by category, failovers and retries in the active trace", async () => {
    const { primary, secondary } = ledger();
    const port = createFailoverRpc([instrumentRpc(primary.port), instrumentRpc(secondary.port)], { log: () => undefined });
    primary.down.set("getBlockHeight", "RATE_LIMITED");
    const { trace } = await runTraced(async () => port.getBlockHeight("confirmed"));
    const summary = trace.summary();
    assert.equal(summary.counts["rpc.fail.rateLimited"], 1);
    assert.equal(summary.counts["rpc.failovers"], 1);
    assert.equal(summary.counts["rpc.calls"], 2);
    assert.ok(summary.spans["rpc.getBlockHeight@rpc-2"]);
  });

  it("refuses duplicate endpoint labels and duplicate configured URLs", () => {
    const base = new FakeLedger("rpc-1");
    assert.throws(() => createFailoverRpc([base, base.endpoint("rpc-1")]), /distinct/);
    const env = { V2_RPC_URLS: "https://a.example/,https://A.example", V2_DATABASE_NAME: "payblo_v2", V2_WEB_ORIGIN: "https://pay.example.com" };
    assert.throws(() => loadV2Config(env), /same endpoint more than once/);
  });
});

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

describe("payments with a degraded primary endpoint", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_rpc_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  let world: World;
  let primary: Degradable;
  let secondary: Degradable;
  beforeEach(async () => {
    const ledger = new FakeLedger("rpc-1");
    primary = degradable(ledger);
    secondary = degradable(ledger.endpoint("rpc-2"));
    world = new World(pool);
    world.ledger = ledger;
    await world.init({ rpc: [primary.port, secondary.port], failover: true });
    world.ledger.setLamports(world.feePayer!, 1_000_000_000n);
  });

  it("completes quote, prepare and submit on the second endpoint while the first times out on reads", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    for (const method of ["getTokenAccount", "getLamports", "getLatestBlockhash", "getBlockHeight", "getSignaturesForAddress", "getTransaction"]) {
      primary.down.set(method, "TIMEOUT");
    }
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, customer.address as never);
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    assert.equal(parseSubmitResponse(submitted.json).state, "SUBMITTED");
    // Broadcast went once, to the primary only. No signature-verifying simulation ran anywhere, and no endpoint
    // received executable bytes except through that one broadcast, after the record.
    assert.equal(primary.calls.get("sendRaw"), 1);
    assert.equal(secondary.calls.get("sendRaw") ?? 0, 0);
    assert.equal((primary.calls.get("simulate.signed") ?? 0) + (secondary.calls.get("simulate.signed") ?? 0), 0);
    assert.deepEqual(world.ledger.exposures.filter((e) => e.executable).map((e) => `${e.method}@${e.endpoint}`), ["sendTransaction@rpc-1"]);
    assert.ok((secondary.calls.get("getTokenAccount") ?? 0) > 0);
  });

  it("does not finalize on one endpoint read twice: finality waits until both endpoints answer", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const submitted = parseSubmitResponse((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).json);
    world.ledger.finalize(submitted.signature);
    // The primary cannot read finalized transactions; the confirmed read fails over, but finality needs both endpoints.
    primary.down.set("getTransaction", "TRANSPORT");
    const firstPass = (await reconcileOnce(world.ctx)).get(view.preparedTransactionId);
    assert.notEqual(firstPass, "FINALIZED");
    const finalizedRows = await pool.query(`SELECT state FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId]);
    assert.notEqual(finalizedRows.rows[0].state, "FINALIZED");
    primary.down.clear();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
  });

  it("leaves an attempt SIGNED, unsent elsewhere, when the broadcast outcome is unknown, and rebroadcasts the same bytes", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    primary.down.set("sendRaw", "TIMEOUT");
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    assert.equal(parseSubmitResponse(submitted.json).state, "SIGNED");
    assert.equal(primary.calls.get("sendRaw"), 1);
    assert.equal(secondary.calls.get("sendRaw") ?? 0, 0);
    const recorded = (await pool.query(`SELECT signed_bytes FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].signed_bytes;
    primary.down.clear();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    // The rebroadcast sent the recorded bytes, unchanged.
    const after = (await pool.query(`SELECT signed_bytes, state FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.ok(Buffer.from(after.signed_bytes).equals(Buffer.from(recorded)));
  });

  it("refuses with a retryable error when both endpoints are down, with nothing prepared", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    primary.down.set("*", "TIMEOUT");
    secondary.down.set("*", "RATE_LIMITED");
    const prepared = await world.prepare(customer, intentId, quoteId);
    // The sponsor check runs first and treats an unreadable chain as "cannot sponsor now" (existing precedence).
    assert.ok(["RPC_UNAVAILABLE", "SPONSOR_UNAVAILABLE"].includes(parseApiErrorBody(prepared.json).code), JSON.stringify(prepared.json));
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE intent_id = $1`, [intentId])).rows[0].n, 0);
  });
});
