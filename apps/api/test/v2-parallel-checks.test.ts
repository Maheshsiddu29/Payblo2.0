import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { RpcUnavailableError } from "../src/v2/solana/rpc.ts";
import { forgetSponsorHistory } from "../src/v2/sponsor-ledger.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import { USDC, World } from "./v2/world.ts";

/**
 * PERF-01 Step 1, B2: independent checks in prepare and submit run together, but failures are still reported in the
 * original order, and nothing is prepared, signed or sent when any check fails.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

describe("parallel independent checks", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_par_${randomBytes(6).toString("hex")}`;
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
  beforeEach(async () => {
    world = await new World(pool).init();
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
  });

  const preparedPayment = async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    return { customer, intentId, view, signed: await world.sign(customer, view.transaction) };
  };
  const failHistory = () => {
    forgetSponsorHistory(world.ctx);
    world.ledger.getSignaturesForAddress = async () => { throw new Error("history down"); };
  };

  it("submit: an expired block height is still reported before an unreadable sponsor history and recipient", async () => {
    const { customer, intentId, view, signed } = await preparedPayment();
    world.ledger.advance(200n);
    failHistory();
    world.ledger.getTokenAccount = async () => { throw new Error("reads down"); };
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(response.json).code, "TRANSACTION_EXPIRED");
    assert.equal(world.ledger.sent.length, 0);
  });

  it("submit: an unreadable block height is reported before an unreadable sponsor history, as before", async () => {
    const { customer, intentId, view, signed } = await preparedPayment();
    failHistory();
    world.ledger.getBlockHeight = async () => { throw new RpcUnavailableError("down", { category: "TIMEOUT" }); };
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(response.json).code, "RPC_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, 0);
    const attempt = (await pool.query(`SELECT state, signed_bytes FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.deepEqual(attempt, { state: "PREPARED", signed_bytes: null });
  });

  it("prepare: an unavailable sponsor is reported before insufficient funds, as before, and nothing is prepared", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    failHistory();
    world.ledger.setToken(await associatedTokenAccount(customer.address, USDC), customer.address, USDC, 1n);
    const response = await world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(response.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE intent_id = $1`, [intentId])).rows[0].n, 0);
    assert.equal((await world.status(invoice.reference)).payment, "NONE", "no reservation");
  });

  it("submit: the block height, sponsor history and recipient reads overlap", async () => {
    const { customer, intentId, view, signed } = await preparedPayment();
    forgetSponsorHistory(world.ctx);
    const delay = 150;
    const slow = <T extends (...args: never[]) => Promise<unknown>>(fn: T) => (async (...args: Parameters<T>) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return fn(...args);
    }) as T;
    world.ledger.getBlockHeight = slow(world.ledger.getBlockHeight.bind(world.ledger));
    world.ledger.getSignaturesForAddress = slow(world.ledger.getSignaturesForAddress.bind(world.ledger));
    world.ledger.getTokenAccount = slow(world.ledger.getTokenAccount.bind(world.ledger));
    const started = performance.now();
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    const elapsed = performance.now() - started;
    assert.equal(response.status, 202, JSON.stringify(response.json));
    await flushMarks();
    const spans = (await readMarks(pool, intentId)).get("SIGNED_RECORDED" as never)!.detail!.spans as Record<string, [number, number, number]>;
    const sequential = spans["submit.blockHeight"]![0] + spans["submit.sponsorHistory"]![0] + spans["submit.recipientRead"]![0];
    assert.ok(sequential >= 3 * delay - 5, `three checks of ≥ ${delay} ms each (${sequential} ms)`);
    assert.ok(elapsed < sequential, `submit took ${Math.round(elapsed)} ms, less than the ${Math.round(sequential)} ms the checks take one after another`);
  });
});
