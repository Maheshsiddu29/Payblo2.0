import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import {
  CLUSTER_PROFILES,
  NOMINAL_USD_CONVENTION,
  NOMINAL_USD_CONVENTION_VERSION,
  type ReferencePrice,
  parseApiErrorBody,
  parseMerchantReconciliation,
  parsePayerRecoveryView,
  parsePaymentIntentView,
  parsePreparedTransactionView,
  parsePublicRequestStatus,
  parseQuoteSet,
  parseSubmitResponse,
  parseVerifiedReceipt,
} from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { sponsorAvailable } from "../src/v2/quotes.ts";
import { buildPaymentTransaction } from "../src/v2/solana/payment-tx.ts";
import type { PriceSource } from "../src/v2/market/coingecko.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { expireRequests } from "../src/v2/requests.ts";
import { registerV2Routes } from "../src/v2/routes.ts";
import { ORIGIN, USDC, type Wallet, World } from "./v2/world.ts";

/**
 * End-to-end tests of the direct-USDC payment engine through its HTTP
 * routes, against PostgreSQL and an in-memory ledger that verifies real
 * ed25519 signatures. No network, no funded wallet: every key is generated
 * in memory for the test and discarded.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the v2 payment suite cannot run" : false;

let pool: Pool;
let schema: string;

describe("v2 direct USDC payments", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_pay_${randomBytes(6).toString("hex")}`;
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
  });

  it("signs in only with a signature over the issued message, bound to its wallet and cluster", async () => {
    const keyPair = await generateKeyPair();
    const address = String(await getAddressFromPublicKey(keyPair.publicKey));
    const challenge = await world.call("POST", "/v2/auth/challenges", null, { cluster: "solana-devnet", walletAddress: address });
    const lines = String(challenge.json.message).split("\n");
    assert.deepEqual(lines.filter((line) => line.startsWith("Chain ID: ")), ["Chain ID: solana:devnet"]);
    assert.ok(!lines.some((line) => line.includes(CLUSTER_PROFILES["solana-devnet"].genesisHash.slice(0, 32))));
    const sign = async (text: string) => getBase58Decoder().decode(new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, new TextEncoder().encode(text))));
    const body = { challengeId: challenge.json.challengeId, cluster: "solana-devnet", walletAddress: address, signature: await sign(challenge.json.message) };
    const otherCluster = await world.call("POST", "/v2/auth/sessions", null, { ...body, cluster: "solana-mainnet" });
    assert.equal(parseApiErrorBody(otherCluster.json).code, "CHALLENGE_INVALID");
    const wrongMessage = await world.call("POST", "/v2/auth/sessions", null, { ...body, signature: await sign("something else") });
    assert.equal(parseApiErrorBody(wrongMessage.json).code, "WALLET_SIGNATURE_INVALID");
    assert.equal((await world.call("POST", "/v2/auth/sessions", null, body)).status, 201);
    const replay = await world.call("POST", "/v2/auth/sessions", null, body);
    assert.equal(parseApiErrorBody(replay.json).code, "CHALLENGE_INVALID");
  });

  it("pays a single-use invoice: reserve, Payblo signs last, record, broadcast, confirm, finalize", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    assert.equal(invoice.checkoutUrl, `${ORIGIN}/pay/${invoice.reference}`);
    assert.equal(invoice.solanaPayUrl, null);
    assert.equal((await world.status(invoice.reference)).payment, "NONE");

    const { intentId, quoteId, set } = await world.checkout(customer, invoice.reference);
    assert.equal(set.quotes[0]!.fees?.feePayer, "PAYBLO");
    assert.equal(set.quotes[0]!.economics?.status, "AVAILABLE");
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, customer.address as never);
    assert.equal(view.signers.at(-1)?.role, "PAYBLO");
    assert.equal(view.validity.independentlyBroadcastable, false);
    const reserved = await world.status(invoice.reference);
    assert.equal(reserved.payment, "RESERVED");
    assert.equal(reserved.safeToCollectAnother, false);

    // A wallet that adds a signature for the fee payer, or changes bytes, is refused.
    const signed = await world.sign(customer, view.transaction);
    const tampered = Buffer.from(signed, "base64");
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    const mismatch = await world.submit(customer, intentId, view.preparedTransactionId, tampered.toString("base64"));
    assert.equal(parseApiErrorBody(mismatch.json).code, "TRANSACTION_MISMATCH");
    assert.equal(world.ledger.sent.length, 0);

    const submitted = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    const response = parseSubmitResponse(submitted.json);
    assert.equal(response.state, "SUBMITTED");
    assert.deepEqual(world.ledger.sent, [response.signature]);
    // The recorded bytes carry the customer's and Payblo's signatures; Payblo's is the transaction id.
    const recorded = (await pool.query(`SELECT signed_bytes, signature FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.equal(recorded.signature, response.signature);

    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "CONFIRMED");
    const confirmed = await world.intent(customer, intentId);
    assert.equal(confirmed.state, "CONFIRMED");
    assert.equal(confirmed.complete, false);
    assert.equal((await world.status(invoice.reference)).payment, "CONFIRMED");
    const cancel = await world.call("POST", `/v2/payment-requests/${invoice.requestId}/cancel`, merchant, {});
    assert.equal(parseApiErrorBody(cancel.json).code, "REQUEST_IN_PROGRESS");

    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    const finalized = await world.intent(customer, intentId);
    assert.equal(finalized.state, "FINALIZED");
    assert.equal(finalized.complete, true);
    const paid = await world.status(invoice.reference);
    assert.equal(paid.state, "PAID");
    assert.equal(paid.payment, "FINALIZED");
    assert.ok(paid.statusVersion > reserved.statusVersion);

    const receipts = await world.call("GET", `/v2/payment-intents/${intentId}/receipts`, customer, undefined, null);
    const history = receipts.json.items.map((item: unknown) => parseVerifiedReceipt(item));
    assert.deepEqual(history.map((r: { status: string; commitment: string }) => `${r.status}:${r.commitment}`).sort(), ["ACTIVE:finalized", "SUPERSEDED:confirmed"]);
    const merchantView = await world.call("GET", `/v2/payment-requests/${invoice.requestId}/reconciliation`, merchant, undefined, null);
    const reconciliation = parseMerchantReconciliation(merchantView.json);
    assert.equal(reconciliation.authoritativeAttempt?.reservation.state, "SETTLED");
    assert.equal(reconciliation.collection.reason, "ALREADY_PAID");
    const usage = (await pool.query(`SELECT state, charged_lamports FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.equal(usage.state, "CHARGED");
    const balance = await world.ledger.getTokenAccount(await associatedTokenAccount(merchant.address, USDC));
    assert.equal(balance.amount, 4_500_000n);
  });

  it("lets only one of two customers reserve an invoice and never co-signs or broadcasts the losing submission", async () => {
    const merchant = await world.wallet(0n);
    const alice = await world.wallet(10_000_000n);
    const bob = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const a = await world.checkout(alice, invoice.reference);
    const b = await world.checkout(bob, invoice.reference);
    const [pa, pb] = await Promise.all([world.prepare(alice, a.intentId, a.quoteId), world.prepare(bob, b.intentId, b.quoteId)]);
    const statuses = [pa.status, pb.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const [winner, loser, winnerIntent, loserIntent, winnerQuote, loserQuote, winnerResponse, loserResponse] =
      pa.status === 201 ? [alice, bob, a.intentId, b.intentId, a.quoteId, b.quoteId, pa, pb] : [bob, alice, b.intentId, a.intentId, b.quoteId, a.quoteId, pb, pa];
    const loserError = parseApiErrorBody(loserResponse.json);
    assert.equal(loserError.code, "REQUEST_IN_PROGRESS");
    assert.equal(loserError.details?.kind, "REQUEST_STATUS");

    // The winner signs but walks away; cancelling releases the invoice because Payblo never co-signed.
    const winnerView = parsePreparedTransactionView(winnerResponse.json, winner.address as never);
    const winnerSigned = await world.sign(winner, winnerView.transaction);
    const cancelled = await world.call("POST", `/v2/payment-intents/${winnerIntent}/cancel`, winner, {});
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal((await world.status(invoice.reference)).payment, "NONE");

    // The other customer can now reserve and pay.
    const second = await world.prepare(loser, loserIntent, loserQuote);
    assert.equal(second.status, 201, JSON.stringify(second.json));
    // The earlier customer's still-valid signed transaction is refused and never broadcast.
    const late = await world.submit(winner, winnerIntent, winnerView.preparedTransactionId, winnerSigned);
    assert.ok(["PREPARED_TRANSACTION_SUPERSEDED", "INVALID_STATE", "REQUEST_IN_PROGRESS"].includes(parseApiErrorBody(late.json).code), JSON.stringify(late.json));
    assert.equal(world.ledger.sent.length, 0);
    void winnerQuote;

    const view = parsePreparedTransactionView(second.json, loser.address as never);
    const ok = await world.submit(loser, loserIntent, view.preparedTransactionId, await world.sign(loser, view.transaction));
    assert.equal(ok.status, 202);
    assert.equal(world.ledger.sent.length, 1);
  });

  it("serialises duplicate submissions of one attempt and returns the recorded signature", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    const results = await Promise.all([1, 2, 3].map(() => world.submit(customer, intentId, view.preparedTransactionId, signed)));
    const accepted = results.filter((r) => r.status === 202).map((r) => parseSubmitResponse(r.json).signature);
    assert.ok(accepted.length >= 1);
    assert.equal(new Set(accepted).size, 1, "every accepted response names the same transaction");
    for (const r of results.filter((x) => x.status !== 202)) {
      assert.ok(["DUPLICATE_PAYMENT", "PREPARED_TRANSACTION_SUPERSEDED", "INVALID_STATE"].includes(parseApiErrorBody(r.json).code), JSON.stringify(r.json));
    }
    assert.equal(new Set(world.ledger.sent).size, 1);
    const attempts = await pool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE intent_id = $1 AND signature IS NOT NULL`, [intentId]);
    assert.equal(attempts.rows[0].n, 1);
  });

  it("recovers from a lost submit response without asking the customer to sign again", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    world.ledger.sendMode = "throw";
    const key = randomUUID();
    const first = await world.submit(customer, intentId, view.preparedTransactionId, signed, key);
    assert.equal(first.status, 202);
    assert.equal(parseSubmitResponse(first.json).state, "SIGNED");
    const replay = await world.submit(customer, intentId, view.preparedTransactionId, signed, key);
    assert.equal(replay.headers["idempotent-replayed"], "true");
    assert.deepEqual(replay.json, first.json);
    const newKey = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseSubmitResponse(newKey.json).signature, parseSubmitResponse(first.json).signature);
    const waiting = await world.intent(customer, intentId);
    assert.equal(waiting.nextAction, "WAIT");
    assert.equal(waiting.currentAttempt?.signature, parseSubmitResponse(first.json).signature);

    world.ledger.sendMode = "land";
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "CONFIRMED");
  });

  it("derives next actions from the chain for interrupted signing and replaces only an attempt that cannot land", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const first = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    assert.equal((await world.intent(customer, intentId)).nextAction, "SIGN_AND_SUBMIT");
    world.ledger.advance(151n);
    assert.equal((await world.intent(customer, intentId)).nextAction, "PREPARE");
    const expired = await world.submit(customer, intentId, first.preparedTransactionId, await world.sign(customer, first.transaction));
    assert.equal(parseApiErrorBody(expired.json).code, "TRANSACTION_EXPIRED");
    const fresh = await world.checkout(customer, invoice.reference).catch(() => null);
    assert.equal(fresh, null, "the customer's own intent still holds the invoice");
    const quotes = parseQuoteSet((await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, customer, {})).json);
    const second = await world.prepare(customer, intentId, quotes.recommendation.quoteId!);
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.equal(parsePreparedTransactionView(second.json, customer.address as never).attemptNumber, 2);
    const states = await pool.query(`SELECT attempt_number, state, non_inclusion_proof->>'kind' AS proof FROM v2_transactions WHERE intent_id = $1 ORDER BY attempt_number`, [intentId]);
    assert.deepEqual(states.rows.map((r) => `${r.attempt_number}:${r.state}:${r.proof}`), ["1:ABANDONED:NEVER_COSIGNED", "2:PREPARED:null"]);
    void quoteId;
  });

  it("keeps a disappeared confirmation under review and re-quotes only after proof of non-inclusion", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const response = parseSubmitResponse((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).json);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "CONFIRMED");

    world.ledger.rollback(response.signature);
    world.tick(61_000);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REQUIRES_REVIEW");
    const review = await world.intent(customer, intentId);
    assert.equal(review.state, "REQUIRES_REVIEW");
    assert.equal(review.nextAction, "WAIT");
    const pending = await world.status(invoice.reference);
    assert.equal(pending.payment, "VERIFICATION_PENDING");
    assert.equal(pending.safeToCollectAnother, false);
    const receipts = (await world.call("GET", `/v2/payment-intents/${intentId}/receipts`, customer, undefined, null)).json.items;
    assert.equal(parseVerifiedReceipt(receipts[0]).status, "INVALIDATED");
    const again = await world.prepare(customer, intentId, quoteId);
    assert.ok([409].includes(again.status));

    // Before the block-height cutoff nothing is concluded from missing history: the same bytes are rebroadcast.
    world.ledger.sendMode = "accept";
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    assert.equal((await world.intent(customer, intentId)).state, "REQUIRES_REVIEW");
    world.ledger.advance(200n);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "DROPPED");
    const requoted = await world.intent(customer, intentId);
    assert.equal(requoted.state, "QUOTED");
    const free = await world.status(invoice.reference);
    assert.equal(free.payment, "NONE");
    assert.equal(free.safeToCollectAnother, true);
    const proof = (await pool.query(`SELECT non_inclusion_proof FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].non_inclusion_proof;
    assert.equal(proof.kind, "SIGNATURE_ABSENT_AFTER_CUTOFF");
    assert.equal(proof.reads.length, 2);
  });

  it("records a verified on-chain failure and reports collecting again as safe", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    world.ledger.failNextLanding = true;
    await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "WAITING", "a failure is recorded only once final");
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FAILED");
    const status = await world.status(invoice.reference);
    assert.equal(status.payment, "FAILED");
    assert.equal(status.safeToCollectAnother, true);
    assert.equal((await world.intent(customer, intentId)).state, "FAILED");
  });

  it("treats a customer-paid attempt as broadcastable by the wallet until it is found or proven absent", async () => {
    world = await new World(pool).init({ sponsored: false });
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n, 1_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId, set } = await world.checkout(customer, invoice.reference);
    assert.equal(set.quotes[0]!.fees?.feePayer, "CUSTOMER");
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    assert.equal(view.validity.independentlyBroadcastable, true);
    const blocked = await world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(blocked.json).code, "OUTCOME_PENDING");
    const cancel = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {});
    assert.equal(parseApiErrorBody(cancel.json).code, "OUTCOME_PENDING");

    // The wallet broadcasts on its own; Payblo finds it by the intent reference.
    await world.ledger.land(Buffer.from(await world.sign(customer, view.transaction), "base64"));
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "CONFIRMED");
    assert.equal((await world.status(invoice.reference)).payment, "CONFIRMED");
  });

  it("abandons an unbroadcast customer-paid attempt only after the cutoff and a reference search", async () => {
    world = await new World(pool).init({ sponsored: false });
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n, 1_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "WAITING");
    world.ledger.advance(200n);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "ABANDONED");
    const status = await world.status(invoice.reference);
    assert.equal(status.payment, "NONE");
    assert.equal(status.safeToCollectAnother, true);
  });

  it("enforces per-wallet sponsorship caps atomically across concurrent submissions", async () => {
    world = await new World(pool).init({ hourlyCap: 1 });
    const customer = await world.wallet(50_000_000n);
    const prepared = [];
    for (let i = 0; i < 2; i += 1) {
      const merchant = await world.wallet(0n);
      const invoice = await world.invoice(merchant);
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      prepared.push({ intentId, view, signed: await world.sign(customer, view.transaction) });
    }
    const results = await Promise.all(prepared.map((p) => world.submit(customer, p.intentId, p.view.preparedTransactionId, p.signed)));
    assert.deepEqual(results.map((r) => r.status).sort(), [202, 503]);
    assert.equal(parseApiErrorBody(results.find((r) => r.status === 503)!.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, 1);
  });

  it("refuses the losing sponsored submission with SPONSOR_UNAVAILABLE when the winner lands between its balance reads and its simulation", async () => {
    world = await new World(pool).init({ hourlyCap: 1 });
    const customer = await world.wallet(50_000_000n);
    const prepared = [];
    for (let i = 0; i < 2; i += 1) {
      const invoice = await world.invoice(await world.wallet(0n));
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      prepared.push({ intentId, view, signed: await world.sign(customer, view.transaction) });
    }
    const [loser, winner] = prepared as [typeof prepared[0], typeof prepared[0]];
    const budgetBefore = (await pool.query(`SELECT COALESCE(SUM(reserved_lamports + spent_lamports), 0)::text AS used FROM v2_sponsor_budgets`)).rows[0].used;
    let winnerResult: Awaited<ReturnType<World["submit"]>> | null = null;
    world.ledger.beforeSignedSimulation = async () => {
      winnerResult = await world.submit(customer, winner.intentId, winner.view.preparedTransactionId, winner.signed);
    };
    const lost = await world.submit(customer, loser.intentId, loser.view.preparedTransactionId, loser.signed);
    assert.equal(winnerResult!.status, 202, JSON.stringify(winnerResult!.json));
    assert.equal(lost.status, 503, JSON.stringify(lost.json));
    assert.equal(parseApiErrorBody(lost.json).code, "SPONSOR_UNAVAILABLE");
    // Exactly one transaction was signed by Payblo, recorded and broadcast.
    assert.equal(world.ledger.sent.length, 1);
    const attempt = (await pool.query(`SELECT state, signature, signed_bytes, fee_payer_role FROM v2_transactions WHERE prepared_transaction_id = $1`,
      [loser.view.preparedTransactionId])).rows[0];
    assert.deepEqual([attempt.state, attempt.signature, attempt.signed_bytes, attempt.fee_payer_role], ["PREPARED", null, null, "PAYBLO"]);
    assert.equal((await world.intent(customer, loser.intentId)).state, "READY");
    const usage = (await pool.query(`SELECT prepared_transaction_id FROM v2_sponsor_usage WHERE payer_wallet = $1`, [customer.address])).rows;
    assert.deepEqual(usage.map((u) => u.prepared_transaction_id), [winner.view.preparedTransactionId]);
    const budget = (await pool.query(`SELECT reserved_lamports, spent_lamports, limit_lamports FROM v2_sponsor_budgets`)).rows;
    for (const row of budget) assert.ok(BigInt(row.reserved_lamports) + BigInt(row.spent_lamports) <= BigInt(row.limit_lamports));
    const budgetAfter = (await pool.query(`SELECT COALESCE(SUM(reserved_lamports + spent_lamports), 0)::text AS used FROM v2_sponsor_budgets`)).rows[0].used;
    const winnerReserve = (await pool.query(`SELECT reserved_lamports FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [winner.view.preparedTransactionId])).rows[0].reserved_lamports;
    assert.equal(BigInt(budgetAfter) - BigInt(budgetBefore), BigInt(winnerReserve), "only the winner's fee is reserved");
  });

  it("does not refuse a sponsored payment because another customer's payment moved the shared fee payer's balance meanwhile", async () => {
    world = await new World(pool).init();
    const [first, second] = [await world.wallet(10_000_000n), await world.wallet(10_000_000n)];
    const ready: { customer: Wallet; intentId: string; view: ReturnType<typeof parsePreparedTransactionView>; signed: string }[] = [];
    for (const customer of [first, second]) {
      const invoice = await world.invoice(await world.wallet(0n));
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      ready.push({ customer, intentId, view, signed: await world.sign(customer, view.transaction) });
    }
    let other: Awaited<ReturnType<World["submit"]>> | null = null;
    world.ledger.beforeSignedSimulation = async () => {
      other = await world.submit(ready[1]!.customer, ready[1]!.intentId, ready[1]!.view.preparedTransactionId, ready[1]!.signed);
    };
    const result = await world.submit(ready[0]!.customer, ready[0]!.intentId, ready[0]!.view.preparedTransactionId, ready[0]!.signed);
    assert.equal(other!.status, 202, JSON.stringify(other!.json));
    assert.equal(result.status, 202, JSON.stringify(result.json));
    assert.equal(world.ledger.sent.length, 2);
  });

  it("prepares a payment even when another payment to the same merchant lands during preparation", async () => {
    world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const [a, b] = [await world.wallet(10_000_000n), await world.wallet(10_000_000n)];
    const [ia, ib] = [await world.invoice(merchant), await world.invoice(merchant)];
    const cb = await world.checkout(b, ib.reference);
    const vb = parsePreparedTransactionView((await world.prepare(b, cb.intentId, cb.quoteId)).json, b.address as never);
    const sb = await world.sign(b, vb.transaction);
    const ca = await world.checkout(a, ia.reference);
    let other: Awaited<ReturnType<World["submit"]>> | null = null;
    world.ledger.beforeUnsignedSimulation = async () => { other = await world.submit(b, cb.intentId, vb.preparedTransactionId, sb); };
    const prepared = await world.prepare(a, ca.intentId, ca.quoteId);
    assert.equal(other!.status, 202, JSON.stringify(other!.json));
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
  });

  it("recovers the signed-in wallet's own payment by invoice reference in a fresh browser, and refuses any other wallet", async () => {
    world = await new World(pool).init();
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const stranger = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const recover = (wallet: Wallet | null) => world.call("GET", `/v2/payment-intents/by-reference/${invoice.reference}`, wallet, undefined, null);

    assert.equal(parseApiErrorBody((await recover(customer)).json).code, "NOT_FOUND", "nothing to recover before a payment exists");
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    // Active attempt: the prepared payment is found, with its next action, and no receipt yet.
    const active = parsePayerRecoveryView((await recover(customer)).json);
    assert.equal(active.intent.intentId, intentId);
    assert.equal(active.intent.state, "READY");
    assert.equal(active.receipt, null);

    await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    await reconcileOnce(world.ctx);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    // Completed payment: the finalized receipt is returned.
    const done = parsePayerRecoveryView((await recover(customer)).json);
    assert.equal(done.intent.state, "FINALIZED");
    assert.equal(done.receipt?.commitment, "finalized");
    assert.equal(done.receipt?.complete, true);

    // Another wallet, and no session at all, learn nothing.
    const other = await recover(stranger);
    assert.equal(other.status, 404);
    assert.equal(parseApiErrorBody(other.json).code, "NOT_FOUND");
    assert.ok(!JSON.stringify(other.json).includes(intentId));
    assert.equal((await recover(null)).status, 401);
    const merchantView = await recover(merchant);
    assert.equal(merchantView.status, 404, "the merchant uses the reconciliation view, not the payer's recovery");
  });

  it("returns a retryable 503 and records and sends nothing when no consistent chain snapshot can be read", async () => {
    world = await new World(pool).init();
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(await world.wallet(0n));
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    let moves = 0;
    const keepMoving = async () => { moves += 1; world.ledger.advance(1n); world.ledger.beforeSignedSimulation = keepMoving; };
    world.ledger.beforeSignedSimulation = keepMoving;
    const result = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    world.ledger.beforeSignedSimulation = null;
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.equal(parseApiErrorBody(result.json).code, "RPC_UNAVAILABLE");
    assert.equal(parseApiErrorBody(result.json).retryable, true);
    assert.equal(moves, 4, "bounded retries");
    assert.equal(world.ledger.sent.length, 0);
    const attempt = (await pool.query(`SELECT state, signature FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.deepEqual([attempt.state, attempt.signature], ["PREPARED", null]);
    assert.equal((await pool.query(`SELECT 1 FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rowCount, 0);
    // The same signed bytes go through once the chain is readable again, with the same Payblo-paid terms.
    const retried = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(retried.status, 202, JSON.stringify(retried.json));
    assert.equal((await pool.query(`SELECT fee_payer_role FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].fee_payer_role, "PAYBLO");
  });

  it("never lets two customers' racing sponsored submissions exceed the daily sponsor budget", async () => {
    world = await new World(pool).init();
    world.ctx.config.dailyBudgetLamports = 20_000n;
    world.clock = new Date("2026-12-20T10:00:00.000Z");
    const ready: { customer: Wallet; intentId: string; view: ReturnType<typeof parsePreparedTransactionView>; signed: string }[] = [];
    for (let i = 0; i < 2; i += 1) {
      const customer = await world.wallet(10_000_000n);
      const invoice = await world.invoice(await world.wallet(0n));
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      ready.push({ customer, intentId, view, signed: await world.sign(customer, view.transaction) });
    }
    let other: Awaited<ReturnType<World["submit"]>> | null = null;
    world.ledger.beforeSignedSimulation = async () => {
      other = await world.submit(ready[1]!.customer, ready[1]!.intentId, ready[1]!.view.preparedTransactionId, ready[1]!.signed);
    };
    const first = await world.submit(ready[0]!.customer, ready[0]!.intentId, ready[0]!.view.preparedTransactionId, ready[0]!.signed);
    assert.deepEqual([first.status, other!.status].sort(), [202, 503]);
    assert.equal(parseApiErrorBody((first.status === 503 ? first : other!).json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, 1);
    const budget = (await pool.query(`SELECT limit_lamports, reserved_lamports, spent_lamports FROM v2_sponsor_budgets WHERE period_start = '2026-12-20'`)).rows;
    assert.equal(budget.length, 1);
    assert.ok(BigInt(budget[0].reserved_lamports) + BigInt(budget[0].spent_lamports) <= BigInt(budget[0].limit_lamports));
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_sponsor_usage WHERE period_start = '2026-12-20'`)).rows[0].n, 1);
  });

  it("creates USD invoices with separate price and settlement, and pauses them outside the reference band", async () => {
    const merchant = await world.wallet(0n);
    const body = {
      cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", mint: USDC, label: "Cart", expiresInSeconds: 600,
      pricing: { currency: "USD", amountMinor: "450", convention: NOMINAL_USD_CONVENTION, acceptedConventionVersion: NOMINAL_USD_CONVENTION_VERSION },
    };
    const created = await world.call("POST", "/v2/payment-requests", merchant, body);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.amountAtomic, "4500000");
    assert.equal(created.json.pricing.amountMinor, "450");
    assert.equal(created.json.pricing.referenceCheck.usdcUsdPrice, "0.999884");
    const depegged = await new World(pool).init({ usdcPrice: "0.97" });
    const refused = await depegged.call("POST", "/v2/payment-requests", await depegged.wallet(0n), body);
    assert.equal(parseApiErrorBody(refused.json).code, "USD_PRICING_UNAVAILABLE");
    const outage = await new World(pool).init({ usdcPrice: null });
    assert.equal(parseApiErrorBody((await outage.call("POST", "/v2/payment-requests", await outage.wallet(0n), body)).json).code, "USD_PRICING_UNAVAILABLE");
  });

  it("replays idempotent mutations, refuses key reuse, checks the origin, and expires only unreserved invoices", async () => {
    const merchant = await world.wallet(0n);
    const body = { cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", amountMode: "FIXED", amountAtomic: "1000000", mint: USDC, label: "A", expiresInSeconds: 60 };
    const key = randomUUID();
    const first = await world.call("POST", "/v2/payment-requests", merchant, body, key);
    const second = await world.call("POST", "/v2/payment-requests", merchant, body, key);
    assert.deepEqual(second.json, first.json);
    const reused = await world.call("POST", "/v2/payment-requests", merchant, { ...body, label: "B" }, key);
    assert.equal(parseApiErrorBody(reused.json).code, "IDEMPOTENCY_KEY_REUSED");
    const foreign = await world.app.inject({ method: "POST", url: "/v2/payment-requests", payload: body,
      headers: { origin: "https://evil.example", authorization: `Bearer ${merchant.token}`, "idempotency-key": randomUUID() } });
    assert.equal(parseApiErrorBody(JSON.parse(foreign.body)).code, "ORIGIN_NOT_ALLOWED");
    // GET /v2/activity is implemented since M6 (738e9ac): a wallet with no signed payment has an empty page.
    const activity = await world.call("GET", "/v2/activity", merchant, undefined, null);
    assert.equal(activity.status, 200);
    assert.deepEqual(activity.json, { items: [], nextCursor: null });

    const customer = await world.wallet(10_000_000n);
    const reservedInvoice = await world.invoice(merchant, "1000000", 60);
    const { intentId, quoteId } = await world.checkout(customer, reservedInvoice.reference);
    assert.equal((await world.prepare(customer, intentId, quoteId)).status, 201);
    world.tick(61_000);
    await expireRequests(world.ctx);
    assert.equal((await world.status(first.json.reference)).state, "EXPIRED");
    assert.equal((await world.status(reservedInvoice.reference)).state, "OPEN", "a reserved invoice waits for its payment");
  });

  it("never switches the fee payer when sponsorship becomes unavailable after the customer approved the terms", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n, 1_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const disable = () => pool.query(
      `INSERT INTO v2_sponsor_budgets (cluster, sponsor_address, period_start, limit_lamports, disabled, updated_at)
       VALUES ('solana-devnet', $1, $2::date, 1000000, true, $3)
       ON CONFLICT (cluster, sponsor_address, period_start) DO UPDATE SET disabled = true`,
      [world.feePayer, world.clock.toISOString().slice(0, 10), world.clock]);
    const enable = () => pool.query(`UPDATE v2_sponsor_budgets SET disabled = false WHERE sponsor_address = $1`, [world.feePayer]);

    await disable();
    const refused = await world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(refused.json).code, "SPONSOR_UNAVAILABLE");
    const none = await pool.query(`SELECT count(*)::int AS n FROM v2_transactions WHERE intent_id = $1`, [intentId]);
    assert.equal(none.rows[0].n, 0, "no customer-paid transaction was prepared in its place");

    await enable();
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    await disable();
    const blocked = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(blocked.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, 0);
    const attempt = (await pool.query(`SELECT state, fee_payer_role, signature FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    assert.deepEqual(attempt, { state: "PREPARED", fee_payer_role: "PAYBLO", signature: null });
    await enable();
  });

  it("counts fees the shared sponsor key paid for another deployment against the daily budget", async () => {
    // Fees on chain fall into today's period; the budget fits exactly two sponsored payments.
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    world.ctx.config.dailyBudgetLamports = 24_000n;
    const worst = 12_000n;
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(20_000_000n);

    // This deployment's own landed payment is counted once, as its reservation, not again from the chain.
    const invoice = await world.invoice(merchant);
    const own = await world.checkout(customer, invoice.reference);
    const ownView = parsePreparedTransactionView((await world.prepare(customer, own.intentId, own.quoteId)).json, customer.address as never);
    const ownSubmit = parseSubmitResponse((await world.submit(customer, own.intentId, ownView.preparedTransactionId, await world.sign(customer, ownView.transaction))).json);
    assert.notEqual(await world.ledger.getTransaction(ownSubmit.signature, "confirmed"), null, "the own payment is on chain");
    assert.equal(await sponsorAvailable(world.ctx, worst), true, "own reservation 12,000 + next 12,000 fits 24,000");

    // A second payment is approved and prepared with Payblo paying the fee.
    const second = await world.invoice(merchant);
    const next = await world.checkout(customer, second.reference);
    const nextView = parsePreparedTransactionView((await world.prepare(customer, next.intentId, next.quoteId)).json, customer.address as never);
    assert.equal(nextView.terms.feePayer.role, "PAYBLO");
    const signed = await world.sign(customer, nextView.transaction);

    // Another deployment, with its own database, spends from the same key.
    const outsider = await world.wallet(1_000_000n);
    const blockhash = await world.ledger.getLatestBlockhash();
    const built = buildPaymentTransaction({
      feePayer: world.feePayer!, customer: outsider.address, customerTokenAccount: await associatedTokenAccount(outsider.address, USDC),
      recipientTokenAccount: await associatedTokenAccount(merchant.address, USDC), mint: USDC, decimals: 6, amount: 1n, references: [],
      blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 100_000n,
    });
    const outside = await partiallySignTransaction([outsider.keyPair, world.ctx.feePayer!.keyPair], getTransactionDecoder().decode(built.unsignedWire));
    await world.ledger.land(new Uint8Array(getTransactionEncoder().encode(outside)));
    const sentBefore = world.ledger.sent.length;

    assert.equal(await sponsorAvailable(world.ctx, worst), false, "the other deployment's fee is counted");
    const refused = await world.submit(customer, next.intentId, nextView.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(refused.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, sentBefore, "nothing was sent");
    const attempt = (await pool.query(`SELECT state, fee_payer_role FROM v2_transactions WHERE prepared_transaction_id = $1`, [nextView.preparedTransactionId])).rows[0];
    assert.deepEqual(attempt, { state: "PREPARED", fee_payer_role: "PAYBLO" }, "the terms were not switched to customer-paid");
  });

  it("stops sponsorship when the chain shows another runtime signing with the key after its designation", async () => {
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    world.ctx.feePayer!.signingSince = new Date(world.clock.getTime() - 60_000);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(20_000_000n);

    // This deployment's own sponsored payment, recorded before broadcast, never trips the breaker.
    const invoice = await world.invoice(merchant);
    const own = await world.checkout(customer, invoice.reference);
    const ownView = parsePreparedTransactionView((await world.prepare(customer, own.intentId, own.quoteId)).json, customer.address as never);
    await world.submit(customer, own.intentId, ownView.preparedTransactionId, await world.sign(customer, ownView.transaction));
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), true);

    const second = await world.invoice(merchant);
    const next = await world.checkout(customer, second.reference);
    const nextView = parsePreparedTransactionView((await world.prepare(customer, next.intentId, next.quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, nextView.transaction);

    // A second runtime signs with the same key.
    const outsider = await world.wallet(1_000_000n);
    const blockhash = await world.ledger.getLatestBlockhash();
    const built = buildPaymentTransaction({
      feePayer: world.feePayer!, customer: outsider.address, customerTokenAccount: await associatedTokenAccount(outsider.address, USDC),
      recipientTokenAccount: await associatedTokenAccount(merchant.address, USDC), mint: USDC, decimals: 6, amount: 1n, references: [],
      blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 0n,
    });
    await world.ledger.land(new Uint8Array(getTransactionEncoder().encode(
      await partiallySignTransaction([outsider.keyPair, world.ctx.feePayer!.keyPair], getTransactionDecoder().decode(built.unsignedWire)))));
    const sentBefore = world.ledger.sent.length;

    assert.equal(await sponsorAvailable(world.ctx, 12_000n), false, "a large budget does not matter: the conflict stops sponsorship");
    const refused = await world.submit(customer, next.intentId, nextView.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(refused.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, sentBefore, "nothing was sent");

    // After the operator designates again, earlier spending only counts against the budget.
    world.ctx.feePayer!.signingSince = new Date(world.clock.getTime() + 1_000);
    world.tick(2_000);
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000) - 2;
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), true);
  });

  it("refuses sponsorship when the sponsor's chain history cannot be read", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    const signed = await world.sign(customer, view.transaction);
    const original = world.ledger.getSignaturesForAddress.bind(world.ledger);
    world.ledger.getSignaturesForAddress = async () => { throw new Error("history unavailable"); };
    try {
      assert.equal(await sponsorAvailable(world.ctx, 12_000n), false);
      const refused = await world.submit(customer, intentId, view.preparedTransactionId, signed);
      assert.equal(parseApiErrorBody(refused.json).code, "SPONSOR_UNAVAILABLE");
      assert.equal(world.ledger.sent.length, 0);
    } finally {
      world.ledger.getSignaturesForAddress = original;
    }
  });

  it("keeps reservations, attempts and recovery across a process restart", async () => {
    const merchant = await world.wallet(0n);
    const alice = await world.wallet(10_000_000n);
    const bob = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const a = await world.checkout(alice, invoice.reference);
    const b = await world.checkout(bob, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(alice, a.intentId, a.quoteId)).json, alice.address as never);
    const signed = await world.sign(alice, view.transaction);
    world.ledger.sendMode = "throw";
    assert.equal(parseSubmitResponse((await world.submit(alice, a.intentId, view.preparedTransactionId, signed)).json).state, "SIGNED");

    // The server restarts: new routes, new context, same database and chain. Sessions persist.
    const restarted = await new World(pool).init({ restartOf: world });
    assert.equal(parseApiErrorBody((await restarted.prepare(bob, b.intentId, b.quoteId)).json).code, "REQUEST_IN_PROGRESS");
    assert.equal((await restarted.status(invoice.reference)).payment, "PROCESSING");
    restarted.ledger.sendMode = "land";
    assert.equal((await reconcileOnce(restarted.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    assert.equal((await reconcileOnce(restarted.ctx)).get(view.preparedTransactionId), "CONFIRMED");
  });

  it("keeps fee reservations and the budget exact through finality and through a drop", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(20_000_000n);
    const budget = async () => (await pool.query(
      `SELECT reserved_lamports::text AS reserved, spent_lamports::text AS spent FROM v2_sponsor_budgets WHERE sponsor_address = $1`, [world.feePayer])).rows[0];
    const pay = async () => {
      const invoice = await world.invoice(merchant);
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
      return { view, response: parseSubmitResponse((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).json) };
    };
    const first = await pay();
    assert.equal((await budget()).reserved, first.view.terms.paybloMaxFeeLamports);
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(first.view.preparedTransactionId), "FINALIZED");
    const fee = (await world.ledger.getTransaction(first.response.signature, "finalized"))!.fee;
    assert.deepEqual(await budget(), { reserved: "0", spent: fee.toString() });

    world.ledger.sendMode = "accept";
    const second = await pay();
    assert.equal((await budget()).reserved, second.view.terms.paybloMaxFeeLamports);
    world.ledger.queued.clear();
    world.ledger.advance(200n);
    assert.equal((await reconcileOnce(world.ctx)).get(second.view.preparedTransactionId), "DROPPED");
    assert.deepEqual(await budget(), { reserved: "0", spent: fee.toString() });
  });

  it("with a single RPC endpoint, waits for an extra margin and a second read before proving non-inclusion", async () => {
    world = await new World(pool).init({ verifiers: 1 });
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    world.ledger.sendMode = "accept";
    await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    world.ledger.queued.clear();
    world.ledger.advance(200n);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "WAITING", "inside the extra margin");
    world.ledger.advance(200n);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "WAITING", "first absent read");
    world.tick(10_000);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "WAITING", "second read too soon");
    world.tick(25_000);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "DROPPED");
    assert.equal((await world.status(invoice.reference)).safeToCollectAnother, true);
  });

  it("never releases an invoice because RPC history is missing or RPC fails", async () => {
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    world.ledger.sendMode = "accept";
    await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    world.ledger.queued.clear();
    // History is empty but the block height has not passed the cutoff: keep waiting.
    for (let i = 0; i < 3; i += 1) assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    // An RPC failure is an error, never a conclusion.
    const original = world.ledger.getBlockHeight.bind(world.ledger);
    world.ledger.getBlockHeight = async () => { throw new Error("rpc down"); };
    world.ledger.advance(500n);
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "ERROR");
    world.ledger.getBlockHeight = original;
    assert.equal((await world.status(invoice.reference)).payment, "PROCESSING");
    // A second endpoint that still sees the transaction blocks the proof.
    const landed = await world.ledger.endpoint("other").land(Buffer.from(
      (await pool.query(`SELECT signed_bytes FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].signed_bytes)).catch(() => null);
    assert.equal(landed, null, "bytes past their block height cannot land");
  });
});
