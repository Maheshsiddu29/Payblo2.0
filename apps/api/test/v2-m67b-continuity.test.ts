import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parseMerchantReconciliation, parsePreparedTransactionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { USDC, World, type Wallet } from "./v2/world.ts";

/**
 * M6.7-B §B financial evidence for checkout continuity (plan R1, R2, R3, R6, R7): the frontend may now keep several
 * invoices open per merchant and asks Core to cancel a payer's intent after an explicit wallet decline. These tests show
 * Core alone decides whether a reservation is released, that a release never coincides with an attempt that can land,
 * and that independent invoices are paid exactly once each with no interference. No network: in-memory ledger.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

describe("M6.7-B checkout continuity: decline cancellation and independent invoices", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m67b_${randomBytes(6).toString("hex")}`;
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

  /** Inputs: world, customer, reference. Returns: Prepared view, intent and quote ids. Errors: Assertion failure. */
  async function prepared(world: World, customer: Wallet, reference: string) {
    const { intentId, quoteId } = await world.checkout(customer, reference);
    const response = await world.prepare(customer, intentId, quoteId);
    assert.equal(response.status, 201, JSON.stringify(response.json));
    return { intentId, quoteId, view: parsePreparedTransactionView(response.json, customer.address as never) };
  }

  /** Inputs: requestId. Returns: Reservation rows for the request. Errors: Database failure. */
  async function reservations(requestId: string) {
    return (await pool.query<{ state: string; release_reason: string | null; intent_id: string }>(
      `SELECT state, release_reason, intent_id FROM v2_request_reservations WHERE request_id = $1 ORDER BY created_at`, [requestId])).rows;
  }

  it("R2: only the payer can cancel; a replayed key replays the answer; a reused key for another intent is refused", async () => {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const stranger = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId } = await prepared(world, customer, invoice.reference);

    for (const other of [stranger, merchant]) {
      const refused = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, other, {});
      assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.json));
      assert.equal((await world.status(invoice.reference)).payment, "RESERVED", "another wallet cannot release the reservation");
    }
    const key = randomUUID();
    const first = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {}, key);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.state, "CANCELLED");
    const replay = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {}, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.json, first.json, "the recorded answer is replayed");
    const second = await prepared(world, customer, invoice.reference);
    const reused = await world.call("POST", `/v2/payment-intents/${second.intentId}/cancel`, customer, {}, key);
    assert.equal(parseApiErrorBody(reused.json).code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal((await world.status(invoice.reference)).payment, "RESERVED", "the reused key released nothing");
    assert.equal(world.ledger.sent.length, 0);
  });

  it("R1: cancel and submit of the same attempt race; exactly one wins, and a release never coexists with a broadcast", async (t) => {
    const wins = { cancel: 0, submit: 0 };
    for (let round = 0; round < 12; round++) {
      const world = await new World(pool).init();
      const merchant = await world.wallet(0n);
      const customer = await world.wallet(10_000_000n);
      const invoice = await world.invoice(merchant);
      const { intentId, view } = await prepared(world, customer, invoice.reference);
      const signed = await world.sign(customer, view.transaction);
      // Staggered starts so both orders occur: submit simulates before committing, so an immediate cancel always wins.
      const delay = (round % 6) * 15;
      const [cancel, submit] = await Promise.all([
        new Promise((resolve) => setTimeout(resolve, delay)).then(() => world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {})),
        world.submit(customer, intentId, view.preparedTransactionId, signed),
      ]);
      const rows = await reservations(invoice.requestId);
      assert.equal(rows.length, 1);
      if (cancel.status === 200) {
        assert.notEqual(submit.status, 202, `round ${round}: both succeeded`);
        assert.ok(["PREPARED_TRANSACTION_SUPERSEDED", "INVALID_STATE", "REQUEST_IN_PROGRESS", "RESERVATION_RELEASED", "REQUEST_NOT_PAYABLE"]
          .includes(parseApiErrorBody(submit.json).code), JSON.stringify(submit.json));
        assert.equal(world.ledger.sent.length, 0, "a cancelled attempt is never broadcast");
        assert.deepEqual([rows[0]!.state, rows[0]!.release_reason], ["RELEASED", "NOT_AUTHORISED"]);
        wins.cancel++;
      } else {
        assert.equal(submit.status, 202, JSON.stringify(submit.json));
        assert.equal(parseApiErrorBody(cancel.json).code, "INVALID_STATE", JSON.stringify(cancel.json));
        assert.equal(rows[0]!.state, "ACTIVE", "the submitted attempt keeps its reservation");
        assert.equal(world.ledger.sent.length, 1);
        wins.submit++;
      }
      assert.deepEqual(world.errors, []);
    }
    t.diagnostic(`race outcomes: ${JSON.stringify(wins)}`);
    assert.ok(wins.cancel > 0 && wins.submit > 0, `both orders exercised: ${JSON.stringify(wins)}`);
  });

  it("R2: a cancelled decline records NEVER_COSIGNED, releases NOT_AUTHORISED, reserves no sponsorship, and the merchant sees it", async () => {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, view } = await prepared(world, customer, invoice.reference);
    const usageBefore = Number((await pool.query(`SELECT count(*) FROM v2_sponsor_usage`)).rows[0].count);
    const cancel = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {});
    assert.equal(cancel.status, 200);
    const attempt = (await pool.query(`SELECT state, non_inclusion_proof, signature FROM v2_transactions WHERE prepared_transaction_id = $1`,
      [view.preparedTransactionId])).rows[0];
    assert.equal(attempt.state, "ABANDONED");
    assert.deepEqual(attempt.non_inclusion_proof, { kind: "NEVER_COSIGNED", cancelled: true });
    assert.equal(attempt.signature, null);
    assert.equal(Number((await pool.query(`SELECT count(*) FROM v2_sponsor_usage`)).rows[0].count), usageBefore, "no sponsorship consumed");
    const reconciliation = parseMerchantReconciliation((await world.call("GET", `/v2/payment-requests/${invoice.requestId}/reconciliation`, merchant, undefined, null)).json);
    assert.equal(reconciliation.status.payment, "NONE");
    assert.equal(reconciliation.collection.safeToCollectAnother, true);
    const latest = reconciliation.attempts.at(0)!;
    assert.deepEqual([latest.intentState, latest.attemptState, latest.signature, latest.reservation.state, latest.reservation.releaseReason],
      ["CANCELLED", "ABANDONED", null, "RELEASED", "NOT_AUTHORISED"], "the merchant can tell the customer declined");
    // A reconciler pass changes nothing about a cancelled attempt.
    await reconcileOnce(world.ctx);
    assert.equal((await world.status(invoice.reference)).payment, "NONE");
  });

  it("R3/R6/R7: three open invoices for one merchant; X declined, Y paid while Z is created; each settles exactly once", async () => {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const alice = await world.wallet(10_000_000n);
    const bob = await world.wallet(10_000_000n);
    const x = await world.invoice(merchant, "1000000");
    const y = await world.invoice(merchant, "2000000");
    const merchantAta = String(await associatedTokenAccount(merchant.address, USDC));
    const before = world.ledger.tokens.get(merchantAta)?.amount ?? 0n;

    const ax = await prepared(world, alice, x.reference);
    const by = await prepared(world, bob, y.reference);
    // Alice declines X; Core releases it. Bob's reservation on Y is untouched.
    assert.equal((await world.call("POST", `/v2/payment-intents/${ax.intentId}/cancel`, alice, {})).status, 200);
    assert.equal((await world.status(x.reference)).payment, "NONE");
    assert.equal((await world.status(y.reference)).payment, "RESERVED");
    // The merchant creates Z while Y is in flight.
    const z = await world.invoice(merchant, "3000000");
    const paid = await world.submit(bob, by.intentId, by.view.preparedTransactionId, await world.sign(bob, by.view.transaction));
    assert.equal(paid.status, 202, JSON.stringify(paid.json));
    await world.ledger.landQueued();
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    await reconcileOnce(world.ctx);
    assert.equal((await world.status(y.reference)).payment, "FINALIZED");
    assert.equal((await world.status(x.reference)).payment, "NONE");
    assert.equal((await world.status(z.reference)).payment, "NONE");
    // Merchant cancels X (no reservation): allowed. Cancelling Y (paid) is refused.
    assert.equal((await world.call("POST", `/v2/payment-requests/${x.requestId}/cancel`, merchant, {})).status, 200);
    assert.equal(parseApiErrorBody((await world.call("POST", `/v2/payment-requests/${y.requestId}/cancel`, merchant, {})).json).code, "INVALID_STATE");
    // Exactly one broadcast for these three invoices, and one credit of Y's amount. (The reconciler serves the whole
    // shared test schema, so attempts left by other tests may be rebroadcast through this ledger; only ours are counted.)
    const ours = new Set((await pool.query<{ signature: string }>(`SELECT t.signature FROM v2_transactions t JOIN v2_payment_intents i ON i.intent_id = t.intent_id
      WHERE i.payment_request_id = ANY($1) AND t.signature IS NOT NULL`, [[x.requestId, y.requestId, z.requestId]])).rows.map((r) => r.signature));
    assert.equal(ours.size, 1, "only Y's attempt was ever signed");
    assert.equal(world.ledger.sent.filter((signature) => ours.has(signature)).length, 1, "Y broadcast exactly once");
    assert.equal((world.ledger.tokens.get(merchantAta)?.amount ?? 0n) - before, 2_000_000n, "merchant credited exactly Y's amount once");
    const settled = (await pool.query(`SELECT request_id, state FROM v2_request_reservations WHERE request_id = ANY($1) ORDER BY created_at`,
      [[x.requestId, y.requestId, z.requestId]])).rows;
    assert.deepEqual(settled.map((r) => [r.request_id === y.requestId ? "Y" : r.request_id === x.requestId ? "X" : "Z", r.state]),
      [["X", "RELEASED"], ["Y", "SETTLED"]]);
    // Alice can pay X again only if it were still open; it is cancelled now, so a new intent is refused.
    const again = await world.call("POST", "/v2/payment-intents", alice, { cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: x.reference } });
    assert.ok(again.status >= 400, JSON.stringify(again.json));
    assert.deepEqual(world.errors, []);
  });

  it("I1: the merchant cannot cancel an invoice while a customer's attempt holds it (any attempt state that can land)", async () => {
    const world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, view } = await prepared(world, customer, invoice.reference);
    const reserved = await world.call("POST", `/v2/payment-requests/${invoice.requestId}/cancel`, merchant, {});
    assert.equal(parseApiErrorBody(reserved.json).code, "REQUEST_IN_PROGRESS");
    world.ledger.sendMode = "acceptThenTimeout";
    assert.equal((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).status, 202);
    const uncertain = await world.call("POST", `/v2/payment-requests/${invoice.requestId}/cancel`, merchant, {});
    assert.equal(parseApiErrorBody(uncertain.json).code, "REQUEST_IN_PROGRESS", "an uncertain (sent, unconfirmed) attempt keeps the invoice");
    assert.equal(parseApiErrorBody((await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {})).json).code, "INVALID_STATE");
    assert.deepEqual((await reservations(invoice.requestId)).map((r) => r.state), ["ACTIVE"]);
  });
});
