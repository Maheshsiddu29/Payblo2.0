import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import pg, { type Pool } from "pg";
import { parseApiErrorBody, parsePaymentIntentView, parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { StatusNotifier, listenForStatusEvents } from "../src/v2/long-poll.ts";
import { World } from "./v2/world.ts";

/**
 * PERF-01 Step 1, B3: versioned long-polling. Without the parameters a read is byte-identical to before; with them
 * the read waits for a committed status event, a timeout, or answers at once when already newer or over the bounds.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

describe("versioned long-polling", { skip }, () => {
  let pool: Pool;
  let schema: string;
  let stopListening: () => void;
  let notifier: StatusNotifier;
  before(async () => {
    schema = `payblo_v2_lp_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
    notifier = new StatusNotifier({ maxHeld: 3 });
    stopListening = listenForStatusEvents(async () => {
      const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await client.connect();
      return client;
    }, notifier);
    await new Promise((resolve) => setTimeout(resolve, 200)); // LISTEN established
  });
  after(async () => {
    stopListening();
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  let world: World;
  beforeEach(async () => {
    world = await new World(pool).init();
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    world.ctx.statusNotifier = notifier;
  });

  const opened = async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    return { customer, intentId, quoteId, reference: invoice.reference as string };
  };
  const get = async (url: string, wallet: Parameters<World["call"]>[2]) => {
    const started = performance.now();
    const response = await world.call("GET", url, wallet, undefined, null);
    return { ...response, ms: performance.now() - started };
  };

  it("answers exactly as before without the parameters", async () => {
    const { customer, intentId } = await opened();
    world.ctx.statusNotifier = null;
    const plain = await world.app.inject({ method: "GET", url: `/v2/payment-intents/${intentId}`, headers: { origin: "https://pay.example.com", authorization: `Bearer ${customer.token}` } });
    world.ctx.statusNotifier = notifier;
    const again = await world.app.inject({ method: "GET", url: `/v2/payment-intents/${intentId}`, headers: { origin: "https://pay.example.com", authorization: `Bearer ${customer.token}` } });
    assert.equal(again.body, plain.body);
    assert.equal(again.statusCode, plain.statusCode);
  });

  it("answers at once when the version is already newer", async () => {
    const { customer, intentId } = await opened();
    const response = await get(`/v2/payment-intents/${intentId}?afterVersion=0&waitMs=20000`, customer);
    assert.equal(response.status, 200);
    assert.ok(response.ms < 1_000);
  });

  it("wakes on the commit of a status change, and only then", async () => {
    const { customer, intentId, quoteId, reference } = await opened();
    const current = parsePaymentIntentView((await world.call("GET", `/v2/payment-intents/${intentId}`, customer, undefined, null)).json).version;
    const status = (await world.call("GET", `/v2/payment-requests/by-reference/${reference}/status`, null, undefined, null)).json.statusVersion as number;
    const held = get(`/v2/payment-intents/${intentId}?afterVersion=${current}&waitMs=20000`, customer);
    const heldStatus = get(`/v2/payment-requests/by-reference/${reference}/status?afterVersion=${status}&waitMs=20000`, null);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(notifier.held, 2, "both requests are waiting");
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201);
    const [intent, publicStatus] = await Promise.all([held, heldStatus]);
    assert.ok(parsePaymentIntentView(intent.json).version > current);
    assert.ok(intent.ms < 3_000, `woke after ${Math.round(intent.ms)} ms`);
    assert.ok((publicStatus.json.statusVersion as number) > status);
    assert.equal(publicStatus.json.payment, "RESERVED");
    assert.equal(notifier.held, 0);
  });

  it("times out with the unchanged view", async () => {
    const { customer, intentId } = await opened();
    const current = await world.call("GET", `/v2/payment-intents/${intentId}`, customer, undefined, null);
    const response = await get(`/v2/payment-intents/${intentId}?afterVersion=${current.json.version}&waitMs=300`, customer);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, current.json);
    assert.ok(response.ms >= 250 && response.ms < 2_000);
  });

  it("answers at once beyond the held-request bound", async () => {
    const { customer, intentId } = await opened();
    const version = (await world.call("GET", `/v2/payment-intents/${intentId}`, customer, undefined, null)).json.version;
    const url = `/v2/payment-intents/${intentId}?afterVersion=${version}&waitMs=1500`;
    const holding = [get(url, customer), get(url, customer), get(url, customer)];
    await new Promise((resolve) => setTimeout(resolve, 150));
    const overflow = await get(url, customer);
    assert.ok(overflow.ms < 500, "the fourth request is not held");
    await Promise.all(holding);
  });

  it("re-reads on its own when a notification is lost", async () => {
    const { customer, intentId, quoteId } = await opened();
    world.ctx.statusNotifier = new StatusNotifier({ recheckMs: 100 }); // never signalled
    const version = (await world.call("GET", `/v2/payment-intents/${intentId}`, customer, undefined, null)).json.version;
    const held = get(`/v2/payment-intents/${intentId}?afterVersion=${version}&waitMs=10000`, customer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const response = await held;
    assert.ok(response.json.version > version);
    assert.ok(response.ms < 2_000);
  });

  it("refuses malformed or excessive parameters", async () => {
    const { customer, intentId } = await opened();
    for (const query of ["afterVersion=1", "waitMs=100", "afterVersion=-1&waitMs=100", "afterVersion=1&waitMs=25001", "afterVersion=x&waitMs=1"]) {
      const response = await world.call("GET", `/v2/payment-intents/${intentId}?${query}`, customer, undefined, null);
      assert.equal(response.status, 400, query);
      assert.equal(parseApiErrorBody(response.json).code, "VALIDATION_FAILED");
    }
  });
});
