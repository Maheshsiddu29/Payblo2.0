import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { WRAPPED_SOL_MINT, parsePreparedTransactionView, parseQuoteSet, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { DEFAULT_CONVERSION_CONFIG } from "../src/v2/conversion.ts";
import { DEFAULT_LENDING_CONFIG } from "../src/v2/lending.ts";
import { type FinalityWatch, type SignatureSubscriber, createFinalityWatch } from "../src/v2/finality-watch.ts";
import { hasFinalizedEvidence } from "../src/v2/finality-evidence.ts";
import { type SettlementLogEvent, reconcileOnce } from "../src/v2/reconcile.ts";
import { type LandedTransaction, RpcUnavailableError } from "../src/v2/solana/rpc.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import type { FakeLedger } from "./v2/fake-ledger.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { FakeJupiterLend } from "./v2/fake-lend.ts";
import { type Wallet, World } from "./v2/world.ts";

/**
 * P0 settlement acceleration: the event-driven settlement observer and the per-endpoint finality step it triggers.
 * Every case runs the real engine against PostgreSQL and the in-memory ledger (two verifier endpoints reading one
 * chain), with faults injected per endpoint. No network.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;
const SOL_PREFS = { eligibleFundingMints: [WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };

const until = async (condition: () => Promise<boolean> | boolean, ms = 4_000) => {
  const end = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unavailable = (category: "TIMEOUT" | "RATE_LIMITED" | "TRANSPORT", method: string, endpoint: string) =>
  new RpcUnavailableError(`RPC ${method} failed (${category})`, { category, method, endpoint, httpStatus: category === "RATE_LIMITED" ? 429 : null });

/** A WebSocket subscriber under test control: records handlers per signature. */
class ControlledSubscriber implements SignatureSubscriber {
  readonly calls: { signature: string; handlers: { onAck(): void; onNotify(): void; onEnd(): void } }[] = [];
  readonly label: string;
  private readonly behaviour: (call: number, handlers: { onAck(): void; onNotify(): void; onEnd(): void }) => void;
  constructor(label: string, behaviour: (call: number, handlers: { onAck(): void; onNotify(): void; onEnd(): void }) => void = () => undefined) {
    this.label = label;
    this.behaviour = behaviour;
  }
  subscribe(signature: string, handlers: { onAck(): void; onNotify(): void; onEnd(): void }) {
    this.calls.push({ signature, handlers });
    this.behaviour(this.calls.length, handlers);
  }
}

describe("settlement observer", { skip }, () => {
  let pool: Pool;
  let schema: string;
  const watches: FinalityWatch[] = [];
  before(async () => {
    schema = `payblo_v2_obs_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 30, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });
  afterEach(() => {
    for (const watch of watches.splice(0)) watch.stop();
  });

  const newWorld = async (options: Parameters<World["init"]>[0] = {}) => {
    const world = await new World(pool).init(options);
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    return world;
  };
  const observe = (world: World, options: Parameters<typeof createFinalityWatch>[1] = {}) => {
    const watch = createFinalityWatch(world.ctx, { intervalMs: 20, random: () => 0, ...options });
    world.ctx.finalityWatch = watch;
    watches.push(watch);
    return watch;
  };
  const endpoint = (world: World, index: number) => world.ctx.verifierRpcs[index] as FakeLedger;
  const pay = async (world: World) => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    const response = parseSubmitResponse(submitted.json);
    return { intentId, attemptId: view.preparedTransactionId as string, signature: response.signature as string, reference: invoice.reference, customer };
  };
  const stateOf = async (attemptId: string) =>
    (await pool.query(`SELECT state FROM v2_transactions WHERE prepared_transaction_id = $1`, [attemptId])).rows[0].state as string;
  const intentEvents = async (intentId: string) =>
    (await pool.query(`SELECT payload FROM v2_status_events WHERE stream = 'intent' AND subject_id = $1 ORDER BY version`, [intentId])).rows.map((r) => r.payload);
  const requestPaidEvents = async (reference: string) => (await pool.query(
    `SELECT count(*)::int AS n FROM v2_status_events e JOIN v2_payment_requests r ON r.request_id = e.subject_id
      WHERE e.stream = 'request' AND r.reference = $1 AND e.payload->>'state' = 'PAID'`, [reference])).rows[0].n as number;
  const receipts = async (intentId: string) =>
    (await pool.query(`SELECT status, commitment FROM v2_receipts WHERE intent_id = $1 ORDER BY created_at`, [intentId])).rows as { status: string; commitment: string }[];
  /** Counts each endpoint's getTransaction calls at finalized that returned the transaction. */
  const countFoundReads = (port: FakeLedger) => {
    const counter = { found: 0, absent: 0 };
    const read = port.getTransaction.bind(port);
    port.getTransaction = async (signature, commitment) => {
      const result = await read(signature, commitment);
      if (commitment === "finalized") counter[result === null ? "absent" : "found"] += 1;
      return result;
    };
    return counter;
  };

  it("finalizes immediate finality from every verifier without the 2 s loop, reading each endpoint's transaction once", async () => {
    const world = await newWorld();
    const watch = observe(world);
    const reads = [countFoundReads(endpoint(world, 0)), countFoundReads(endpoint(world, 1))];
    let genesisReads = 0;
    for (const port of world.ctx.verifierRpcs as FakeLedger[]) {
      const genesis = port.getGenesisHash.bind(port);
      port.getGenesisHash = async () => { genesisReads += 1; return genesis(); };
    }
    // The cluster finalizes in the same instant the transaction lands.
    const send = world.ledger.sendRaw.bind(world.ledger);
    world.ledger.sendRaw = async (bytes) => { const signature = await send(bytes); world.ledger.finalizeAll(); return signature; };
    const paid = await pay(world);
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    await until(() => watch.size() === 0);
    assert.deepEqual(reads.map((r) => r.found), [1, 1], "each endpoint's finalized transaction is read once and reused");
    assert.ok(genesisReads <= 2, `genesis is read once per endpoint, not per pass (${genesisReads})`);
    assert.deepEqual((await receipts(paid.intentId)).filter((r) => r.status === "ACTIVE").map((r) => r.commitment), ["finalized"]);
    await flushMarks();
    const finalized = (await readMarks(pool, paid.intentId)).get("FINALIZED_OBSERVED" as never)!;
    const observations = (finalized.detail as { endpointObservations: { endpoint: string; via: string }[] }).endpointObservations;
    assert.deepEqual(observations.map((o) => o.endpoint).sort(), ["fake-1", "fake-2"]);
  });

  it("catches a transaction that finalized before its subscription was acknowledged, by a catch-up read after the ack", async () => {
    const world = await newWorld();
    const subscribers = [new ControlledSubscriber("fake-1"), new ControlledSubscriber("fake-2")];
    // Polling far apart: only the catch-up read after an acknowledgement can find it in time.
    const watch = observe(world, { intervalMs: 60_000, subscribers });
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    await sleep(50); // the first (empty) poll has run
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    for (const s of subscribers) s.calls[0]!.handlers.onAck(); // acknowledged after finality; the endpoint never notifies
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED", 2_000);
    assert.equal(watch.stats!().endpoints.reduce((n, e) => n + e.notifications, 0), 0, "found without any notification");
  });

  it("finalizes by polling when subscriptions never acknowledge or notify", async () => {
    const world = await newWorld();
    observe(world, { subscribers: [new ControlledSubscriber("fake-1"), new ControlledSubscriber("fake-2", () => { throw new Error("refused"); })] });
    const paid = await pay(world);
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
  });

  it("treats duplicate and out-of-order events as one: one finalization, one receipt, one merchant notification", async () => {
    const world = await newWorld();
    const subscribers = [new ControlledSubscriber("fake-1"), new ControlledSubscriber("fake-2")];
    const watch = observe(world, { intervalMs: 60_000, subscribers });
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    // A notification before the transaction exists anywhere (out of order): nothing is recorded.
    subscribers[0]!.calls[0]!.handlers.onNotify();
    await sleep(60);
    assert.equal(await stateOf(paid.attemptId), "SUBMITTED");
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    for (let i = 0; i < 5; i += 1) for (const s of subscribers) s.calls[0]!.handlers.onNotify();
    watch.watch(paid.attemptId, paid.signature); // a duplicate watch of the same signature
    for (const s of subscribers) s.calls[0]!.handlers.onEnd(); // a late close after the notification
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    await sleep(100);
    assert.deepEqual((await receipts(paid.intentId)).map((r) => `${r.status}:${r.commitment}`), ["ACTIVE:finalized"]);
    assert.equal((await intentEvents(paid.intentId)).filter((p) => p.state === "FINALIZED").length, 1);
    assert.equal(await requestPaidEvents(paid.reference), 1, "the merchant is told PAID exactly once");
    assert.ok(watch.stats!().duplicateTriggers > 0);
    // D1: the observer never sends anything; the one executable exposure is the engine's single broadcast.
    assert.deepEqual(world.ledger.exposures.filter((e) => e.executable).map((e) => e.method), ["sendTransaction"]);
  });

  it("reconnects and resubscribes after a WebSocket drop, with backoff, and still finalizes", async () => {
    const world = await newWorld();
    const make = (label: string) => new ControlledSubscriber(label, (call, handlers) => {
      if (call === 1) setTimeout(() => handlers.onEnd(), 5); // the socket drops before acknowledging
      else setTimeout(() => handlers.onAck(), 5);
    });
    const subscribers = [make("fake-1"), make("fake-2")];
    const watch = observe(world, { intervalMs: 60_000, subscribers });
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    await until(() => subscribers.every((s) => s.calls.length >= 2), 2_000);
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    for (const s of subscribers) s.calls.at(-1)!.handlers.onNotify();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    assert.ok(watch.stats!().endpoints.every((e) => e.resubscribes >= 1));
  });

  for (const [index, label] of [[0, "primary"], [1, "secondary"]] as const) {
    it(`keeps a payment pending (never in review) through a ${label} RPC outage and finalizes when it recovers`, async () => {
      const world = await newWorld({ failover: true });
      const logs: SettlementLogEvent[] = [];
      world.ctx.settlementLog = (event) => logs.push(event);
      const watch = observe(world);
      const down = endpoint(world, index);
      let outage = true;
      const statuses = down.getSignatureStatuses.bind(down);
      const read = down.getTransaction.bind(down);
      down.getSignatureStatuses = async (s) => { if (outage) throw unavailable("TIMEOUT", "getSignatureStatuses", down.label); return statuses(s); };
      down.getTransaction = async (s, c) => { if (outage) throw unavailable("TIMEOUT", "getTransaction", down.label); return read(s, c); };
      const paid = await pay(world);
      world.ledger.finalizeAll();
      await until(async () => (await stateOf(paid.attemptId)) === "CONFIRMED");
      world.tick(120_000); // well past the grace period: an unreadable endpoint is not a disagreement
      await reconcileOnce(world.ctx).catch(() => undefined);
      await sleep(100);
      assert.equal(await stateOf(paid.attemptId), "CONFIRMED", "pending, not REQUIRES_REVIEW and never FINALIZED on one verifier");
      assert.equal((await world.status(paid.reference)).payment, "CONFIRMED", "the merchant sees confirmed, never paid");
      assert.ok(logs.some((e) => e.event === "PENDING" && e.reason === "RPC_UNAVAILABLE" &&
        e.endpoints.some((a) => a.endpoint === down.label && a.evidence === "UNAVAILABLE" && a.category === "TIMEOUT")));
      assert.ok(watch.stats!().endpoints.find((e) => e.endpoint === down.label)!.statusFailures > 0);
      outage = false;
      await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED", 15_000);
      assert.equal(logs.filter((e) => e.event === "REQUIRES_REVIEW").length, 0);
    });
  }

  it("backs off a rate-limited endpoint with jitter and still finalizes", async () => {
    const world = await newWorld();
    const watch = observe(world, { random: () => 0.5 });
    const limited = endpoint(world, 1);
    // Status reads are refused for the whole run; transaction reads are refused three times, then answered.
    let transactionRefusals = 3;
    limited.getSignatureStatuses = async () => { throw unavailable("RATE_LIMITED", "getSignatureStatuses", limited.label); };
    const read = limited.getTransaction.bind(limited);
    limited.getTransaction = async (s, c) => {
      if (transactionRefusals > 0) { transactionRefusals -= 1; throw unavailable("RATE_LIMITED", "getTransaction", limited.label); }
      return read(s, c);
    };
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    await sleep(1_000); // pending for a second: the refused endpoint is backed off, not hammered
    const during = watch.stats!().endpoints;
    const healthy = during.find((e) => e.endpoint === "fake-1")!;
    const backedOff = during.find((e) => e.endpoint === "fake-2")!;
    assert.equal(backedOff.lastFailure, "RATE_LIMITED");
    assert.ok(backedOff.statusRequests <= 3, `a rate-limited endpoint is polled at most a few times a second (${backedOff.statusRequests})`);
    assert.ok(healthy.statusRequests > 3 * backedOff.statusRequests, `${healthy.statusRequests} vs ${backedOff.statusRequests}`);
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED", 15_000);
    assert.ok(watch.stats!().endpoints.find((e) => e.endpoint === "fake-2")!.rateLimited >= 2);
  });

  it("waits for a lagging verifier with stale data instead of moving to review (TX-A), then finalizes", async () => {
    const world = await newWorld();
    const logs: SettlementLogEvent[] = [];
    world.ctx.settlementLog = (event) => logs.push(event);
    observe(world);
    const lagging = endpoint(world, 1);
    let lag = true;
    const statuses = lagging.getSignatureStatuses.bind(lagging);
    const read = lagging.getTransaction.bind(lagging);
    lagging.getSignatureStatuses = async (s) => (lag ? s.map(() => null) : statuses(s)); // behind: has not seen the slot
    lagging.getTransaction = async (s, c) => (lag && c === "finalized" ? null : read(s, c));
    const paid = await pay(world);
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "CONFIRMED");
    await sleep(150);
    assert.equal(await stateOf(paid.attemptId), "CONFIRMED");
    assert.ok(logs.some((e) => e.event === "PENDING" && e.reason === "AWAITING_VERIFIER"));
    lag = false;
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    assert.equal(logs.filter((e) => e.event === "REQUIRES_REVIEW").length, 0);
  });

  it("moves a verifier that never returns a finalized transaction to review only past the grace period, with reason and endpoints", async () => {
    const world = await newWorld();
    const logs: SettlementLogEvent[] = [];
    world.ctx.settlementLog = (event) => logs.push(event);
    const lagging = endpoint(world, 1);
    const read = lagging.getTransaction.bind(lagging);
    lagging.getTransaction = async (s, c) => (c === "finalized" ? null : read(s, c));
    const paid = await pay(world);
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "CONFIRMED");
    world.tick(30_000);
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "WAITING", "within the grace period: pending");
    world.tick(31_000);
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "REQUIRES_REVIEW");
    const review = (await intentEvents(paid.intentId)).find((p) => p.state === "REQUIRES_REVIEW")!.review;
    assert.deepEqual(review, { reason: "ENDPOINT_DISAGREEMENT", endpoints: [{ endpoint: "fake-1", evidence: "FOUND" }, { endpoint: "fake-2", evidence: "ABSENT" }] });
    const invalidated = (await pool.query(`SELECT invalidation_reason FROM v2_receipts WHERE intent_id = $1 AND status = 'INVALIDATED'`, [paid.intentId])).rows;
    assert.deepEqual(invalidated.map((r) => r.invalidation_reason), ["RPC_DISAGREEMENT"]);
    assert.ok(logs.some((e) => e.event === "REQUIRES_REVIEW" && e.reason === "ENDPOINT_DISAGREEMENT"));
    assert.equal((await world.status(paid.reference)).payment, "VERIFICATION_PENDING");
  });

  it("moves conflicting endpoint evidence to review and never finalizes it", async () => {
    const world = await newWorld();
    const other = endpoint(world, 1);
    const read = other.getTransaction.bind(other);
    other.getTransaction = async (s, c) => {
      const landed = await read(s, c);
      return landed === null ? null : { ...landed, slot: landed.slot + 7n };
    };
    const paid = await pay(world);
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "REQUIRES_REVIEW");
    assert.equal((await intentEvents(paid.intentId)).find((p) => p.state === "REQUIRES_REVIEW")!.review.reason, "CONFLICTING_EVIDENCE");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_receipts WHERE intent_id = $1 AND commitment = 'finalized'`, [paid.intentId])).rows[0].n, 0);
  });

  it("moves mismatched transaction effects to review (TRANSACTION_MISMATCH)", async () => {
    const world = await newWorld();
    for (const port of world.ctx.verifierRpcs as FakeLedger[]) {
      const read = port.getTransaction.bind(port);
      port.getTransaction = async (s, c) => {
        const landed = await read(s, c);
        if (landed === null) return null;
        // The recipient received one atomic unit less than the payment.
        const tokenBalances = landed.tokenBalances.map((b, i) => (i === landed.tokenBalances.length - 1 ? b : b));
        const recipient = tokenBalances.findIndex((b) => b.post > b.pre);
        tokenBalances[recipient] = { ...tokenBalances[recipient]!, post: tokenBalances[recipient]!.post - 1n };
        return { ...landed, tokenBalances } satisfies LandedTransaction;
      };
    }
    const logs: SettlementLogEvent[] = [];
    world.ctx.settlementLog = (event) => logs.push(event);
    const paid = await pay(world);
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "REQUIRES_REVIEW");
    assert.equal((await intentEvents(paid.intentId)).find((p) => p.state === "REQUIRES_REVIEW")!.review.reason, "TRANSACTION_MISMATCH");
    assert.ok(logs.some((e) => e.reason === "TRANSACTION_MISMATCH"));
    assert.notEqual((await world.status(paid.reference)).payment, "FINALIZED");
  });

  it("records a definitive on-chain execution failure as FAILED through the observer", async () => {
    const world = await newWorld();
    observe(world);
    world.ledger.failNextLanding = true;
    const paid = await pay(world);
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FAILED");
    const intent = (await pool.query(`SELECT state, failure_code FROM v2_payment_intents WHERE intent_id = $1`, [paid.intentId])).rows[0];
    assert.deepEqual(intent, { state: "FAILED", failure_code: "TRANSACTION_FAILED_ON_CHAIN" });
    assert.equal((await world.status(paid.reference)).safeToCollectAnother, true);
  });

  it("recovers unresolved payments after a restart and finalizes them", async () => {
    const first = await newWorld();
    first.ledger.sendMode = "accept";
    const paid = await pay(first);
    // The process restarts: same database, same chain, a new context and observer.
    const restarted = await new World(pool).init({ restartOf: first });
    const watch = observe(restarted);
    assert.ok((await watch.recover!()) >= 1);
    await first.ledger.landQueued();
    first.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
  });

  it("retries after a receipt write fails: nothing is paid until the receipt commits, and it commits once", async () => {
    const world = await newWorld();
    const send = world.ledger.sendRaw.bind(world.ledger);
    world.ledger.sendRaw = async (bytes) => { const signature = await send(bytes); world.ledger.finalizeAll(); return signature; };
    const paid = await pay(world);
    let failures = 1;
    const connect = pool.connect.bind(pool);
    world.ctx.pool = new Proxy(pool, {
      get(target, key) {
        if (key === "connect") {
          return async () => {
            const client = await connect();
            return new Proxy(client, {
              get(c, k) {
                if (k === "query") {
                  return (text: unknown, ...rest: unknown[]) => {
                    if (failures > 0 && typeof text === "string" && text.includes("INSERT INTO v2_receipts")) {
                      failures -= 1;
                      return Promise.reject(new Error("injected receipt write failure"));
                    }
                    return (c.query as (...a: unknown[]) => unknown)(text, ...rest);
                  };
                }
                const value = Reflect.get(c, k);
                return typeof value === "function" ? value.bind(c) : value;
              },
            }) as PoolClient;
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const watch = observe(world);
    await watch.recover!();
    await until(() => failures === 0);
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    assert.deepEqual((await receipts(paid.intentId)).map((r) => `${r.status}:${r.commitment}`), ["ACTIVE:finalized"]);
    assert.equal(await requestPaidEvents(paid.reference), 1);
    world.ctx.pool = pool;
  });

  it("lets two workers observe one payment: it is finalized, charged and announced exactly once", async () => {
    const a = await newWorld();
    a.ledger.sendMode = "accept";
    const watchA = observe(a);
    const paid = await pay(a);
    const b = await new World(pool).init({ restartOf: a });
    const watchB = observe(b);
    await watchB.recover!();
    assert.equal(watchA.size() + watchB.size(), 2, "both workers watch the same signature");
    await a.ledger.landQueued();
    a.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "FINALIZED");
    await until(() => watchA.size() === 0 && watchB.size() === 0);
    const all = await receipts(paid.intentId);
    assert.equal(all.filter((r) => r.status === "ACTIVE").length, 1);
    assert.equal(all.filter((r) => r.commitment === "finalized").length, 1);
    assert.equal((await intentEvents(paid.intentId)).filter((p) => p.state === "FINALIZED").length, 1);
    assert.equal(await requestPaidEvents(paid.reference), 1);
    const usage = (await pool.query(`SELECT state FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [paid.attemptId])).rows;
    assert.deepEqual(usage.map((r) => r.state), ["CHARGED"]);
    assert.deepEqual(a.ledger.exposures.filter((e) => e.executable).map((e) => e.method), ["sendTransaction"], "one broadcast, by the engine, never by an observer");
  });

  it("keeps clusters apart: an observer for another cluster neither recovers nor shares evidence", async () => {
    const world = await newWorld();
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    const mainnet = { ...world.ctx, cluster: "solana-mainnet" as const, finalityWatch: null };
    const other = createFinalityWatch(mainnet, { intervalMs: 20 });
    watches.push(other);
    assert.equal(await other.recover!(), 0);
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    observe(world);
    await world.ctx.finalityWatch!.recover!();
    await until(async () => (await stateOf(paid.attemptId)) === "CONFIRMED" || (await stateOf(paid.attemptId)) === "FINALIZED");
    assert.equal(hasFinalizedEvidence(mainnet, "fake-1", paid.signature), false);
  });

  it("records nothing from a notification alone, and never finalizes or pays on one verifier", async () => {
    const world = await newWorld();
    const subscriber = new ControlledSubscriber("fake-1");
    observe(world, { intervalMs: 60_000, subscribers: [subscriber] });
    world.ledger.sendMode = "accept";
    const paid = await pay(world);
    subscriber.calls[0]!.handlers.onNotify();
    await sleep(100);
    assert.equal(await stateOf(paid.attemptId), "SUBMITTED");
    assert.equal((await receipts(paid.intentId)).length, 0);
    const second = endpoint(world, 1);
    const read = second.getTransaction.bind(second);
    second.getTransaction = async (signature, commitment) => (commitment === "finalized" ? null : read(signature, commitment));
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(paid.attemptId)) === "CONFIRMED");
    await sleep(100);
    assert.equal(await stateOf(paid.attemptId), "CONFIRMED");
    assert.deepEqual((await receipts(paid.intentId)).map((r) => `${r.status}:${r.commitment}`), ["ACTIVE:confirmed"]);
    assert.notEqual((await world.status(paid.reference)).payment, "FINALIZED");
  });

  it("settles a Jupiter conversion payment through the same observer", async () => {
    const world = await newWorld();
    world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: true };
    world.ctx.jupiter = new FakeJupiter(world.ledger);
    observe(world);
    const merchant = await world.wallet(0n);
    const payer = await world.wallet(0n, 2_000_000_000n);
    const invoice = await world.invoice(merchant);
    const intentId = await intentFor(world, payer, invoice.reference);
    const option = (parseQuoteSet((await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, payer, {})).json)).quotes.find((q) => q.route === "JUPITER_V2_EXACT_IN")!;
    assert.equal(option.availability, "AVAILABLE");
    const attemptId = await signAndSubmit(world, payer, intentId, option.quoteId);
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(attemptId)) === "FINALIZED");
    const receipt = (await pool.query(`SELECT checks, swap_output_atomic FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE'`, [intentId])).rows[0];
    assert.ok((receipt.checks as { passed: boolean }[]).every((c) => c.passed));
    assert.ok(BigInt(receipt.swap_output_atomic) >= 4_500_000n);
  });

  it("settles a Jupiter Lend borrow-to-pay payment through the same observer", async () => {
    const world = await newWorld();
    world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: false };
    world.ctx.lending = { ...DEFAULT_LENDING_CONFIG, enabled: true };
    world.ctx.lend = new FakeJupiterLend(world.ledger);
    world.ledger.lendNextPositionId = 77_000;
    observe(world);
    const merchant = await world.wallet(0n);
    const payer = await world.wallet(0n, 2_000_000_000n);
    const invoice = await world.invoice(merchant);
    const intentId = await intentFor(world, payer, invoice.reference);
    const option = (parseQuoteSet((await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, payer, {})).json)).quotes.find((q) => q.route === "JUPITER_LEND_BORROW")!;
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    const attemptId = await signAndSubmit(world, payer, intentId, option.quoteId);
    world.ledger.finalizeAll();
    await until(async () => (await stateOf(attemptId)) === "FINALIZED");
    const receipt = (await pool.query(`SELECT checks FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE'`, [intentId])).rows[0];
    assert.ok((receipt.checks as { passed: boolean }[]).every((c) => c.passed));
  });

  const intentFor = async (world: World, payer: Wallet, reference: string) => {
    const intent = await world.call("POST", "/v2/payment-intents", payer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference }, fundingPreferences: SOL_PREFS,
    });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    return intent.json.intentId as string;
  };
  const signAndSubmit = async (world: World, payer: Wallet, intentId: string, quoteId: string) => {
    const prepared = await world.call("POST", `/v2/payment-intents/${intentId}/prepare`, payer, { quoteId, payerWallet: payer.address });
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    const submitted = await world.submit(payer, intentId, view.preparedTransactionId, await world.sign(payer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    return view.preparedTransactionId as string;
  };
});
