import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { type SignatureSubscriber, createFinalityWatch, webSocketUrlOf } from "../src/v2/finality-watch.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import { World } from "./v2/world.ts";

/**
 * PERF-01 Step 1, B3: adaptive finality polling and subscription triggers. Every decision stays in reconcileAttempt
 * (finality on every verifier, every receipt check); statuses and notifications only trigger it.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

const until = async (condition: () => Promise<boolean> | boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("finality watch", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_watch_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  let world: World;
  beforeEach(async () => {
    world = await new World(pool).init();
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
  });
  afterEach(() => world.ctx.finalityWatch?.stop());

  const pay = async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const submitted = parseSubmitResponse((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).json);
    return { intentId, attemptId: view.preparedTransactionId as string, signature: submitted.signature as string, reference: invoice.reference };
  };
  const stateOf = async (attemptId: string) =>
    (await pool.query(`SELECT state FROM v2_transactions WHERE prepared_transaction_id = $1`, [attemptId])).rows[0].state as string;

  it("confirms and finalizes from batched status checks, without waiting for the 2 s loop", async () => {
    world.ctx.finalityWatch = createFinalityWatch(world.ctx, { intervalMs: 20, maxChecks: 200 });
    const paid = await pay();
    assert.equal(world.ctx.finalityWatch.size(), 1);
    await until(async () => (await stateOf(paid.attemptId)) === "CONFIRMED");
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    await until(() => world.ctx.finalityWatch!.size() === 0);
    await flushMarks();
    const marks = await readMarks(pool, paid.intentId);
    const confirmed = marks.get("CONFIRMED_OBSERVED" as never)!;
    assert.equal(confirmed.quality, "OBSERVED", "confirmation observed on its own, not bounded by finality");
    assert.equal((confirmed.detail as { pollIntervalMs: number }).pollIntervalMs, 20);
  });

  it("covers every pending payment with one status request per tick", async () => {
    world.ledger.sendMode = "accept"; // accepted, not landed yet
    world.ctx.finalityWatch = createFinalityWatch(world.ctx, { intervalMs: 20, maxChecks: 10_000 });
    await pay(); await pay(); await pay();
    world.ledger.statusBatches.length = 0;
    await until(() => world.ledger.statusBatches.length >= 3);
    // Three pending signatures, one request per tick carrying all three.
    assert.deepEqual([...new Set(world.ledger.statusBatches)], [3]);
  });

  it("records nothing from a notification alone, and never finalizes on one verifier", async () => {
    let notify: (() => void) | null = null;
    const subscriber: SignatureSubscriber = { label: "fake-1", subscribe: (_signature, handlers) => { notify = handlers.onNotify; } };
    world.ctx.finalityWatch = createFinalityWatch(world.ctx, { intervalMs: 10_000, subscribers: [subscriber] });
    world.ledger.sendMode = "accept";
    const paid = await pay();
    // A notification for a transaction no endpoint can read changes nothing.
    notify!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await stateOf(paid.attemptId), "SUBMITTED");
    // Landed and finalized, but the second verifier cannot read it at finalized: never FINALIZED, no receipt.
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    const second = world.ctx.verifierRpcs[1]!;
    const read = second.getTransaction.bind(second);
    second.getTransaction = async (signature, commitment) => commitment === "finalized" ? null : read(signature, commitment);
    notify!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.notEqual(await stateOf(paid.attemptId), "FINALIZED");
    // At most a CONFIRMED receipt from the one verifier that has it; never a finalized one.
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_receipts WHERE intent_id = $1 AND commitment = 'finalized'`, [paid.intentId])).rows[0].n, 0);
  });

  it("finds a payment by polling when the subscription never notifies or fails to start", async () => {
    const silent: SignatureSubscriber = { label: "fake-1", subscribe: () => undefined };
    const broken: SignatureSubscriber = { label: "fake-2", subscribe: () => { throw new Error("socket closed"); } };
    world.ctx.finalityWatch = createFinalityWatch(world.ctx, { intervalMs: 20, maxChecks: 200, subscribers: [silent, broken] });
    const paid = await pay();
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
  });

  it("stops watching after its checks run out; the 2 s loop still finalizes", async () => {
    world.ledger.sendMode = "accept";
    world.ctx.finalityWatch = createFinalityWatch(world.ctx, { intervalMs: 10, maxChecks: 3 });
    const paid = await pay();
    await until(() => world.ctx.finalityWatch!.size() === 0);
    assert.equal(await stateOf(paid.attemptId), "SUBMITTED");
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    assert.equal(await stateOf(paid.attemptId), "FINALIZED");
  });

  it("derives WebSocket URLs without changing host, path or key", () => {
    assert.equal(webSocketUrlOf("https://devnet.example.com/v1?api-key=abc"), "wss://devnet.example.com/v1?api-key=abc");
    assert.equal(webSocketUrlOf("http://127.0.0.1:8899"), "ws://127.0.0.1:8899/");
    assert.throws(() => webSocketUrlOf("ftp://x"));
  });
});
