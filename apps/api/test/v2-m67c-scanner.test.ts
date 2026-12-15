import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { SCAN_TIERS, createObservedScanner, scanIntervalMs, scanObservedTransfers } from "../src/v2/observed.ts";
import { type FailoverEvent, createFailoverRpc } from "../src/v2/solana/failover-rpc.ts";
import { buildPaymentTransaction } from "../src/v2/solana/payment-tx.ts";
import { type RpcFailureCategory, type SolanaRpcPort, RpcUnavailableError } from "../src/v2/solana/rpc.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * M6.7-C Phase 1 (code only): the periodic outside-transfer scanner lists OPEN invoices every pass and closed ones on a
 * 5 min / 60 min tier, without the unused context-slot read, paced, and backs off on a rate limit instead of failing
 * over. Checked: nothing the full scan would record is missed (open, recently closed, older, after a restart and after
 * RPC failures), each transfer is recorded once, classifications are the full scan's, and the payment-path port still
 * fails over.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

/** Inputs: world, sender, destination, amount, references. Returns: signature of a finalized outside transfer. Errors: Ledger errors. */
async function sendOutside(world: World, from: Wallet, destination: string, amount: bigint, references: string[]): Promise<string> {
  const blockhash = await world.ledger.getLatestBlockhash();
  const built = buildPaymentTransaction({
    feePayer: from.address, customer: from.address, customerTokenAccount: await associatedTokenAccount(from.address, USDC),
    recipientTokenAccount: destination, mint: USDC, decimals: 6, amount, references,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 0n,
  });
  const signed = await partiallySignTransaction([from.keyPair], getTransactionDecoder().decode(built.unsignedWire));
  const signature = await world.ledger.land(new Uint8Array(getTransactionEncoder().encode(signed)));
  world.ledger.finalize(signature);
  return signature;
}

type Recorded = { method: string; at: number; options: unknown };

/** Wraps a port, records each call and its options, and can fail chosen methods with a category. */
function instrumented(inner: SolanaRpcPort, at: () => number = () => 0) {
  const calls: Recorded[] = [];
  const down = new Map<string, { category: RpcFailureCategory; times: number }>();
  const port = new Proxy(inner, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function" || typeof key !== "string") return value;
      return async (...args: unknown[]) => {
        calls.push({ method: key, at: at(), options: args[2] });
        const failure = down.get(key);
        if (failure !== undefined && failure.times > 0) {
          failure.times -= 1;
          throw new RpcUnavailableError(`RPC ${key} failed`, { category: failure.category, method: key, endpoint: target.label });
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { port, calls, down };
}

describe("v2 M6.7-C Phase 1 observed-transfer scanner", { skip }, () => {
  // Each test gets its own schema: the scanner reads every request in the window, so other tests' invoices would count.
  const schemas: string[] = [];
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    for (const name of schemas) await teardown.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    await teardown.end();
  });

  let world: World;
  let merchant: Wallet;
  let outsider: Wallet;
  let merchantAccount: string;
  beforeEach(async () => {
    await pool?.end();
    schema = `payblo_v2_m67c_scan_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
    world = await new World(pool).init();
    merchant = await world.wallet(0n);
    outsider = await world.wallet(500_000_000n, 1_000_000n);
    merchantAccount = await associatedTokenAccount(merchant.address, USDC);
  });

  /** No pacing waits in tests (pacing itself is checked separately). */
  const fast = () => createObservedScanner(world.ctx, { minRequestSpacingMs: 0 });
  /** Advance the world clock by one 30 s pass and run it. */
  const passAfter = async (scanner: ReturnType<typeof fast>, ms = 30_000) => { world.tick(ms); return scanner.pass(); };
  const recordedFor = async (requestId: string) =>
    (await pool.query(`SELECT signature, classification FROM v2_observed_transfers WHERE request_id = $1`, [requestId])).rows;

  it("tiers: OPEN every pass, closed under 24 h every 5 min, older every 60 min", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    assert.equal(scanIntervalMs({ state: "OPEN", updated_at: new Date(now - 3 * 86_400_000) }, now), 0);
    assert.equal(scanIntervalMs({ state: "PAID", updated_at: new Date(now - 60_000) }, now), SCAN_TIERS.recentClosedMs);
    assert.equal(scanIntervalMs({ state: "EXPIRED", updated_at: new Date(now - 23 * 3_600_000) }, now), 5 * 60_000);
    assert.equal(scanIntervalMs({ state: "CANCELLED", updated_at: new Date(now - 25 * 3_600_000) }, now), 60 * 60_000);
  });

  it("an outside transfer to an OPEN invoice is recorded in the very next pass, once, without the context-slot read", async () => {
    const probe = instrumented(world.ctx.rpc);
    world.ctx.rpc = probe.port;
    const scanner = fast();
    const invoice = await world.invoice(merchant);
    assert.deepEqual(await scanner.pass(), []);
    await sendOutside(world, outsider, merchantAccount, 4_500_000n, [invoice.reference]);
    assert.deepEqual((await passAfter(scanner))!.map((r) => r.classification), ["EXTERNAL_MATCH"]);
    assert.deepEqual(await passAfter(scanner), [], "recorded once");
    assert.equal((await recordedFor(invoice.requestId)).length, 1);
    const lists = probe.calls.filter((c) => c.method === "getSignaturesForAddress");
    assert.ok(lists.length >= 3, "the OPEN invoice was listed on every pass");
    for (const call of lists) assert.equal((call.options as { withContextSlot?: boolean }).withContextSlot, false, "S2: no getSlot per list");
    // The open invoice now shows the unresolved outside transfer (cancel is refused until it is resolved).
    assert.equal((await world.status(invoice.reference)).payment, "VERIFICATION_PENDING");
  });

  it("late transfers to closed invoices are found within their tier, classified exactly as the full scan would, and never missed", async () => {
    const probe = instrumented(world.ctx.rpc);
    world.ctx.rpc = probe.port;
    const scanner = fast();
    const older = await world.invoice(merchant);
    assert.equal((await world.call("POST", `/v2/payment-requests/${older.requestId}/cancel`, merchant, {})).status, 200);
    world.tick(2 * 86_400_000); // older closed two days ago
    merchant = await world.wallet(0n, 0n, merchant.keyPair); // the 8 h personal session lapsed meanwhile
    const recent = await world.invoice(merchant);
    assert.equal((await world.call("POST", `/v2/payment-requests/${recent.requestId}/cancel`, merchant, {})).status, 200);
    assert.deepEqual(await scanner.pass(), [], "first pass lists both (never listed since start)");

    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000) + 10;
    const lateRecent = await sendOutside(world, outsider, merchantAccount, 1_000_000n, [recent.reference]);
    const lateOlder = await sendOutside(world, outsider, merchantAccount, 2_000_000n, [older.reference]);

    // Recently closed: found at the first pass at or after 5 min (minus half a pass of slack), not before 4.5 min.
    let foundRecentAt: number | null = null;
    let foundOlderAt: number | null = null;
    for (let elapsed = 30_000; elapsed <= 61 * 60_000; elapsed += 30_000) {
      const out = (await passAfter(scanner))!;
      if (out.some((r) => r.signature === lateRecent)) foundRecentAt = elapsed;
      if (out.some((r) => r.signature === lateOlder)) foundOlderAt = elapsed;
    }
    assert.ok(foundRecentAt !== null && foundRecentAt >= 4.5 * 60_000 && foundRecentAt <= 5 * 60_000, `recent closed found at ${foundRecentAt}`);
    assert.ok(foundOlderAt !== null && foundOlderAt >= 59.5 * 60_000 && foundOlderAt <= 60 * 60_000, `older closed found at ${foundOlderAt}`);
    assert.deepEqual((await recordedFor(recent.requestId)).map((r) => r.classification), ["LATE"]);
    assert.deepEqual((await recordedFor(older.requestId)).map((r) => r.classification), ["LATE"]);
    // The full scan (the pre-Phase-1 behaviour) finds nothing more: the tiered scanner missed nothing.
    assert.deepEqual(await scanObservedTransfers(world.ctx), []);
    // Lists over the hour: the recently closed invoice ~12 times, the older one ~1-2 times (instead of 120 each).
    const listsOf = (reference: string) => probe.calls.filter((c) => c.method === "getSignaturesForAddress" && JSON.stringify(c).includes(reference)).length;
    assert.ok(listsOf(recent.reference) <= 14, `recent listed ${listsOf(recent.reference)}`);
    assert.ok(listsOf(older.reference) <= 3, `older listed ${listsOf(older.reference)}`);
  });

  it("after a restart (empty schedule) every invoice in the window is due again, so a transfer made while down is found", async () => {
    const closed = await world.invoice(merchant);
    await world.call("POST", `/v2/payment-requests/${closed.requestId}/cancel`, merchant, {});
    const first = fast();
    await first.pass();
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000) + 10;
    const signature = await sendOutside(world, outsider, merchantAccount, 1_000_000n, [closed.reference]);
    world.tick(30_000);
    assert.deepEqual(await first.pass(), [], "the old process would wait for the 5 min tier");
    const restarted = fast(); // new process: nothing listed yet
    assert.deepEqual((await restarted.pass())!.map((r) => r.signature), [signature]);
  });

  it("an RPC failure leaves the invoice due (retried next pass); other invoices in the pass proceed", async () => {
    const probe = instrumented(world.ctx.rpc);
    world.ctx.rpc = probe.port;
    const scanner = fast();
    const a = await world.invoice(merchant);
    const b = await world.invoice(merchant);
    await sendOutside(world, outsider, merchantAccount, 4_500_000n, [a.reference]);
    await sendOutside(world, outsider, merchantAccount, 4_500_000n, [b.reference]);
    probe.down.set("getTransaction", { category: "TRANSPORT", times: 1 });
    const out = (await scanner.pass())!;
    assert.equal(out.length, 1, "one invoice recorded, the failed one skipped");
    const out2 = (await passAfter(scanner))!;
    assert.equal(out.length + out2.length, 2, "the failed invoice is recorded on the next pass");
    assert.equal((await recordedFor(a.requestId)).length + (await recordedFor(b.requestId)).length, 2);
  });

  it("S4: a rate limit ends the pass and pauses the scanner; the background view never fails over on 429 while the payment path still does", async () => {
    let clock = 0;
    const events: FailoverEvent[] = [];
    const one = instrumented(world.ledger);
    const two = instrumented(world.ledger.endpoint("rpc-2"));
    world.ctx.rpc = createFailoverRpc([one.port, two.port], { nowMs: () => clock, cooldownMs: 15_000, log: (e) => events.push(e) });
    assert.ok(world.ctx.rpc.background !== undefined);
    const scanner = createObservedScanner(world.ctx, { minRequestSpacingMs: 0, rateLimitBackoffMs: 10_000 });
    const invoices = [await world.invoice(merchant), await world.invoice(merchant), await world.invoice(merchant)];
    await sendOutside(world, outsider, merchantAccount, 4_500_000n, [invoices[2]!.reference]);

    one.down.set("getSignaturesForAddress", { category: "RATE_LIMITED", times: 1 });
    assert.deepEqual(await scanner.pass(), [], "first list throttled: the pass stops");
    assert.equal(two.calls.filter((c) => c.method === "getSignaturesForAddress").length, 0, "no fail-over read on rpc-2");
    assert.equal(one.calls.filter((c) => c.method === "getSignaturesForAddress").length, 1, "the rest of the pass was not attempted");
    assert.deepEqual(events.map((e) => [e.event, e.category]), [["RPC_BACKOFF", "RATE_LIMITED"]]);
    world.tick(5_000);
    assert.deepEqual(await scanner.pass(), [], "paused for the back-off");
    assert.equal(one.calls.length + two.calls.length, 1);
    world.tick(5_001);
    clock = 20_000; // primary cool-down over
    assert.deepEqual((await scanner.pass())!.map((r) => r.classification), ["EXTERNAL_MATCH"], "resumes and finds the transfer");

    // Payment-path reads on the same port still fail over on 429 (decisions keep the second endpoint).
    one.down.set("getSignaturesForAddress", { category: "RATE_LIMITED", times: 1 });
    await world.ctx.rpc.getSignaturesForAddress(invoices[0]!.reference, "confirmed");
    assert.equal(events.at(-1)!.event, "RPC_FAILOVER");
    // A background TRANSPORT failure (a node down) still fails over: recovery after RPC failures is kept.
    clock = 40_000;
    one.down.set("getSignaturesForAddress", { category: "TRANSPORT", times: 1 });
    await world.ctx.rpc.background!.getSignaturesForAddress(invoices[0]!.reference, "finalized", { withContextSlot: false });
    assert.equal(events.at(-1)!.event, "RPC_FAILOVER");
  });

  it("S3: the scanner's requests are spaced at least 250 ms apart; passes never overlap", async () => {
    let virtual = 0;
    const probe = instrumented(world.ctx.rpc, () => virtual);
    world.ctx.rpc = probe.port;
    const scanner = createObservedScanner(world.ctx, { monotonicMs: () => virtual, sleep: async (ms) => { virtual += ms; } });
    for (let i = 0; i < 6; i++) await world.invoice(merchant);
    const pending = scanner.pass();
    assert.equal(await scanner.pass(), null, "a pass started while one runs is skipped");
    await pending;
    const times = probe.calls.map((c) => c.at);
    assert.equal(times.length, 6);
    for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 250, `spacing ${times[i]! - times[i - 1]!}`);
    // Within any 1 s window at most 4 scanner requests: under a 10 requests/s provider limit.
    for (let i = 0; i < times.length; i++) assert.ok(times.filter((t) => t >= times[i]! && t < times[i]! + 1000).length <= 4);
  });

  it("the per-pass budget never drops an OPEN invoice and serves overdue closed invoices first", async () => {
    const scanner = createObservedScanner(world.ctx, { minRequestSpacingMs: 0, maxRequestsPerPass: 3 });
    const open = [await world.invoice(merchant), await world.invoice(merchant)];
    const closed: { requestId: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const inv = await world.invoice(merchant);
      await world.call("POST", `/v2/payment-requests/${inv.requestId}/cancel`, merchant, {});
      closed.push(inv);
    }
    await scanner.pass();
    for (const inv of open) assert.ok(scanner.lastListed.has(inv.requestId));
    assert.equal(closed.filter((inv) => scanner.lastListed.has(inv.requestId)).length, 1, "budget 3 = 2 open + 1 closed");
    await passAfter(scanner);
    await passAfter(scanner);
    await passAfter(scanner);
    assert.equal(closed.filter((inv) => scanner.lastListed.has(inv.requestId)).length, 4, "the backlog drains, one per pass here");
  });
});
