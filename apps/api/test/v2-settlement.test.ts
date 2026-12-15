import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import Fastify from "fastify";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey } from "@solana/kit";
import {
  PAYOUT_HELD_TEXT,
  FIAT_SETTLEMENT_STATUSES,
  SANDBOX_PAYOUT_COMPLETED_TEXT,
  deriveFiatSettlementStatus,
  parseApiErrorBody,
  parseMerchantSessionView,
  WRAPPED_SOL_MINT,
  parseFiatInvoiceView,
  parseQuoteSet,
  parsePreparedTransactionView,
  parsePublicRequestStatus,
  parseSettlementReceiptView,
} from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { registerV2Routes } from "../src/v2/routes.ts";
import { createDevnetCollectionWallet, collectionBindingPathFor } from "../src/v2/settlement/collection-wallet.ts";
import { type SettlementConfig, loadSettlement } from "../src/v2/settlement/config.ts";
import { createMerchant, issueMerchantAccessToken, registerBeneficiary, revokeMerchantAccessToken } from "../src/v2/settlement/merchant-auth.ts";
import { collectionMismatch, settleOnce } from "../src/v2/settlement/payouts.ts";
import { createPayoutDispatcher } from "../src/v2/settlement/dispatcher.ts";
import { REMITTANCE_STATES, evaluateCorridor, quoteRemittance, remittanceStateOf } from "../src/v2/remittance.ts";
import { PgSharedBudget, ProviderRateLimiter } from "../src/v2/settlement/rate-limit.ts";
import { StatusNotifier, listenForStatusEvents } from "../src/v2/long-poll.ts";
import { Client as PgClient } from "pg";
import { refreshLiquidityInBackground } from "../src/v2/settlement/liquidity.ts";
import type { ObligationRow } from "../src/v2/settlement/status.ts";
import { FakeRapyd, hex } from "./v2/fake-rapyd.ts";
import { type Restart, WEBHOOK_URL, createFiatWorld } from "./v2/fiat-world.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { DEFAULT_CONVERSION_CONFIG } from "../src/v2/conversion.ts";
import { ORIGIN, USDC, type Wallet, World } from "./v2/world.ts";

/**
 * USD bank sandbox settlement, end to end through the HTTP routes:
 * PostgreSQL, the in-memory Solana ledger (real ed25519 signatures) and an
 * in-memory Rapyd Sandbox. No network, no real keys, no provider calls.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the settlement suite cannot run" : false;

let pool: Pool;
let schema: string;

/** The shared fixture over this suite's schema. */
const fiatWorld = (options: Parameters<typeof createFiatWorld>[1] = {}) => createFiatWorld(pool, options);

describe("v2 USD bank sandbox settlement", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_usd_${randomBytes(6).toString("hex")}`;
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

  it("settles a $4.50 invoice: reserve, collect, verify final, pay out only when enabled, complete in sandbox, combined receipt", async () => {
    const f = await fiatWorld();
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    assert.equal(created.request.recipientWallet, f.collection, "the customer pays the settlement collection wallet, not a merchant wallet");
    assert.equal(created.request.amountAtomic, "4500000");
    assert.equal(created.settlement.status, "AWAITING_PAYMENT");

    const publicBefore = await f.world.call("GET", `/v2/payment-requests/by-reference/${created.request.reference}/status`, null, undefined, null);
    assert.equal(publicBefore.json.settlement.status, "AWAITING_PAYMENT");
    for (const secret of [f.rapyd.beneficiaryId, f.rapyd.senderId, f.rapyd.walletId, "6789", "000123456789", "500000005", "beneficiary", "PaybloSandboxMerchant"]) {
      assert.ok(!JSON.stringify(publicBefore.json).includes(secret), `public status leaks ${secret}`);
    }

    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    const prepared = await f.world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    let view = await f.view(created.request.requestId);
    assert.equal(view.settlement.status, "AWAITING_CUSTOMER_AUTHORIZATION");
    assert.deepEqual(view.settlement.liquidity, { state: "RESERVED", amountCents: 450 });
    assert.equal(view.settlement.beneficiary.accountLast4, "6789");

    const txView = parsePreparedTransactionView(prepared.json, customer.address as never);
    await f.world.submit(customer, intentId, txView.preparedTransactionId, await f.world.sign(customer, txView.transaction));
    assert.equal((await reconcileOnce(f.world.ctx)).get(txView.preparedTransactionId), "CONFIRMED");
    view = await f.view(created.request.requestId);
    assert.equal(view.request.status.payment, "CONFIRMED", "merchant acceptance happens at verified confirmation");
    assert.equal(view.settlement.status, "BLOCKCHAIN_SUBMITTED");
    assert.equal(view.settlement.payout, "NOT_CREATED");
    assert.equal((await settleOnce(f.world.ctx))?.size, 0, "no payout before finality");
    assert.equal((await f.payoutRow(created.request.requestId)).length, 0);

    f.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(f.world.ctx)).get(txView.preparedTransactionId), "FINALIZED");
    // Execution is off by default: the payout is recorded with its identity and digest, and nothing is sent.
    const held = await settleOnce(f.world.ctx);
    assert.deepEqual([...held!.values()], ["HELD"]);
    assert.equal(f.rapyd.creates, 0);
    const [pending] = await f.payoutRow(created.request.requestId);
    assert.equal(pending.state, "PAYOUT_PENDING");
    assert.match(pending.merchant_reference, /^pb_[0-9a-f]{37}$/);
    assert.equal(pending.request_body.payout_amount, "4.50");
    assert.equal(pending.request_body.beneficiary, f.rapyd.beneficiaryId);
    assert.equal((await f.view(created.request.requestId)).settlement.status, "PAYOUT_PENDING");

    f.config.payoutExecution = true;
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["ACCEPTED"]);
    assert.equal(f.rapyd.creates, 1);
    assert.equal((await f.view(created.request.requestId)).settlement.status, "PAYOUT_ACCEPTED");
    // Completion stays a separate switch.
    await settleOnce(f.world.ctx);
    assert.equal(f.rapyd.completes, 0);

    f.config.sandboxCompletion = true;
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["COMPLETED"]);
    assert.equal(f.rapyd.completes, 1);
    view = await f.view(created.request.requestId);
    assert.equal(view.settlement.status, "SANDBOX_PAYOUT_COMPLETED");
    assert.equal(view.settlement.statusText, SANDBOX_PAYOUT_COMPLETED_TEXT);
    assert.equal(view.settlement.statusText, "Sandbox payout completed — simulated USD delivery, no actual bank credit.");
    assert.equal(view.settlement.liquidity.state, "SETTLED");
    assert.equal(view.settlement.payoutEvidence?.deliveryClaim, "SIMULATED_NO_BANK_CREDIT");

    const receipt = await f.m("GET", `/v2/merchant/invoices/${created.request.requestId}/settlement-receipt`, undefined, null);
    assert.equal(receipt.status, 200, receipt.raw);
    const parsedReceipt = parseSettlementReceiptView(receipt.json);
    assert.equal(parsedReceipt.collection.signature, view.settlement.collectionEvidence?.signature);
    assert.throws(() => parseSettlementReceiptView({ ...receipt.json, deliveryClaim: "BANK_CREDITED" }), /deliveryClaim/);
    assert.throws(() => parseSettlementReceiptView({ ...receipt.json, payout: { ...receipt.json.payout, environment: "PRODUCTION" } }), /environment/);
    // The currency is explicit on the wire, comes from the payout row, and nothing but USD is accepted.
    assert.equal(receipt.json.payout.currency, "USD");
    assert.equal(parsedReceipt.payout.currency, "USD");
    assert.throws(() => parseSettlementReceiptView({ ...receipt.json, payout: { ...receipt.json.payout, currency: "EUR" } }), /payout\.currency/);
    assert.throws(() => parseSettlementReceiptView({ ...receipt.json, payout: { ...receipt.json.payout, currency: null } }), /payout\.currency/);
    // A receipt from an API that predates the field still reads as USD cents.
    const { currency: _omitted, ...legacyPayout } = receipt.json.payout;
    assert.equal(parseSettlementReceiptView({ ...receipt.json, payout: legacyPayout }).payout.currency, "USD");
    assert.equal(receipt.json.payout.providerStatus, "Completed");
    assert.equal(receipt.json.deliveryClaim, "SIMULATED_NO_BANK_CREDIT");
    assert.ok(!/BANK_CREDITED|bank credit(?!\))/i.test(receipt.raw.replace("no actual bank credit", "")), "nothing claims a bank credit");

    const stages = (await pool.query(`SELECT stage FROM v2_settlement_marks m JOIN v2_settlement_obligations o ON o.obligation_id = m.obligation_id
      WHERE o.request_id = $1`, [created.request.requestId])).rows.map((r) => r.stage).sort();
    assert.deepEqual(stages, ["COLLECTION_FINALIZED_OBSERVED", "MERCHANT_PAYOUT_NOTIFIED", "PAYOUT_ACCEPTED_OBSERVED", "PAYOUT_CREATE_SENT",
      "PAYOUT_RECORDED", "SANDBOX_COMPLETION_OBSERVED", "SANDBOX_COMPLETION_REQUESTED"]);
    const collected = await f.world.ledger.getTokenAccount(await associatedTokenAccount(f.collection, USDC));
    assert.equal(collected.amount, 4_500_000n);
  });

  it("settles a USD bank invoice funded with SOL through the same obligation", async () => {
    const f = await fiatWorld({ execution: true });
    f.world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: true };
    f.world.ctx.jupiter = new FakeJupiter(f.world.ledger);
    const payer = await f.world.wallet(0n, 2_000_000_000n);
    const created = await f.invoice(450);
    const intent = await f.world.call("POST", "/v2/payment-intents", payer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: created.request.reference },
      fundingPreferences: { eligibleFundingMints: [WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 },
    });
    const quotes = parseQuoteSet((await f.world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, payer, {})).json);
    const option = quotes.quotes.find((q) => q.route === "JUPITER_V2_EXACT_IN")!;
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    const prepared = await f.world.call("POST", `/v2/payment-intents/${intent.json.intentId}/prepare`, payer, { quoteId: option.quoteId, payerWallet: payer.address });
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const reservation = (await f.usdReservations(created.request.requestId))[0];
    assert.equal(reservation.state, "ACTIVE");
    const debit = (await pool.query(`SELECT debit_mint, debit_atomic FROM v2_usd_liquidity_reservations u JOIN v2_settlement_obligations o ON o.obligation_id = u.obligation_id
      WHERE o.request_id = $1`, [created.request.requestId])).rows[0];
    assert.deepEqual([debit.debit_mint, debit.debit_atomic], [WRAPPED_SOL_MINT, option.customerDebit.amountAtomic]);
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    await f.world.submit(payer, intent.json.intentId, view.preparedTransactionId, await f.world.sign(payer, view.transaction));
    await reconcileOnce(f.world.ctx);
    f.world.ledger.finalizeAll();
    await reconcileOnce(f.world.ctx);
    const collected = await f.world.ledger.getTokenAccount(await associatedTokenAccount(f.collection, USDC));
    assert.equal(collected.amount, 4_500_000n, "the collection wallet receives exactly the obligation");
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["ACCEPTED"]);
    assert.equal((await f.payoutRow(created.request.requestId))[0].amount_cents, "450");
  });

  it("refuses to prepare when free sandbox USD is insufficient, before the customer can authorise anything", async () => {
    // Advisory: with too little free USD, no invoice is created at all.
    const short = await fiatWorld({ available: 100n });
    const refused = await short.m("POST", "/v2/merchant/invoices", { amountMinor: 450, label: "Corner Coffee", expiresInSeconds: 900 });
    assert.equal(refused.status, 503);
    assert.equal(parseApiErrorBody(refused.json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE merchant_id = $1`, [short.merchantId])).rows[0].n, 0);
    // Authoritative: the balance falls after creation; prepare refreshes and refuses.
    const f = await fiatWorld();
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    f.rapyd.availableCents = 100n;
    f.world.tick(31_000);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    const prepared = await f.world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 503);
    assert.equal(parseApiErrorBody(prepared.json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE");
    assert.equal((await pool.query(`SELECT 1 FROM v2_transactions WHERE intent_id = $1`, [intentId])).rowCount, 0);
    assert.equal((await f.usdReservations(created.request.requestId)).length, 0);
  });

  it("lets only one of two concurrent preparations reserve the same provider balance", async () => {
    const f = await fiatWorld({ available: 600n });
    const [a, b] = [await f.world.wallet(10_000_000n), await f.world.wallet(10_000_000n)];
    const [one, two] = [await f.invoice(450), await f.invoice(450)];
    const [ca, cb] = [await f.world.checkout(a, one.request.reference), await f.world.checkout(b, two.request.reference)];
    const results = await Promise.all([f.world.prepare(a, ca.intentId, ca.quoteId), f.world.prepare(b, cb.intentId, cb.quoteId)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 503]);
    assert.equal(parseApiErrorBody(results.find((r) => r.status === 503)!.json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE");
    const active = await pool.query(`SELECT count(*)::int AS n FROM v2_usd_liquidity_reservations WHERE pool_id = $1 AND state = 'ACTIVE'`, [f.config.poolId]);
    assert.equal(active.rows[0].n, 1);
  });

  it("reserves nothing for an expired quote", async () => {
    const f = await fiatWorld();
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    f.world.tick(121_000);
    const prepared = await f.world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(prepared.json).code, "QUOTE_EXPIRED");
    assert.equal((await f.usdReservations(created.request.requestId)).length, 0);
  });

  it("releases the USD reservation when the customer declines in the wallet and cancels", async () => {
    const f = await fiatWorld();
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    assert.equal((await f.world.prepare(customer, intentId, quoteId)).status, 201);
    const cancelled = await f.world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {});
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal((await f.usdReservations(created.request.requestId))[0].state, "ACTIVE", "released only by the worker, from the recorded proof");
    await settleOnce(f.world.ctx);
    assert.deepEqual((await f.usdReservations(created.request.requestId)).map((r) => `${r.state}:${r.release_reason}`), ["RELEASED:NOT_AUTHORISED"]);
    const view = await f.view(created.request.requestId);
    assert.equal(view.settlement.status, "AWAITING_PAYMENT");
    assert.equal(view.settlement.liquidity.state, "RELEASED");
  });

  it("never pays out a failed blockchain collection and releases its USD on the verified failure", async () => {
    const f = await fiatWorld({ execution: true, completion: true });
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    f.world.ledger.failNextLanding = true;
    const { attemptId } = await f.pay(customer, created.request.reference);
    await reconcileOnce(f.world.ctx);
    f.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(f.world.ctx)).get(attemptId), "FAILED");
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(created.request.requestId)).length, 0);
    assert.equal(f.rapyd.creates, 0);
    assert.deepEqual((await f.usdReservations(created.request.requestId)).map((r) => `${r.state}:${r.release_reason}`), ["RELEASED:VERIFIED_FAILURE"]);
    assert.equal((await f.view(created.request.requestId)).settlement.status, "AWAITING_PAYMENT");
  });

  it("refuses a collection to any destination but the obligation's collection wallet", async () => {
    const f = await fiatWorld();
    const created = await f.invoice(450);
    const obligation = (await pool.query<ObligationRow>(`SELECT * FROM v2_settlement_obligations WHERE request_id = $1`, [created.request.requestId])).rows[0]!;
    const good = {
      receipt_id: randomUUID(), intent_id: "i", status: "ACTIVE", commitment: "finalized", recipient_wallet: obligation.collection_wallet,
      recipient_token_account: obligation.collection_token_account, mint: obligation.mint, amount_received_atomic: obligation.settlement_atomic,
      signature: "s", slot: "1", finalized_at: new Date(), cluster: "solana-devnet",
    };
    assert.equal(collectionMismatch(obligation, good, "i"), null);
    assert.equal(collectionMismatch(obligation, { ...good, recipient_wallet: f.rapyd.walletId }, "i"), "COLLECTION_WALLET");
    assert.equal(collectionMismatch(obligation, { ...good, recipient_token_account: "x" }, "i"), "COLLECTION_TOKEN_ACCOUNT");
    assert.equal(collectionMismatch(obligation, { ...good, amount_received_atomic: "4499999" }, "i"), "AMOUNT");
    assert.equal(collectionMismatch(obligation, { ...good, commitment: "confirmed" }, "i"), "NOT_FINALIZED");
    // The database refuses an obligation for a request that pays anyone but the collection wallet.
    const walletMerchant = await f.world.wallet(0n);
    const direct = await f.world.invoice(walletMerchant);
    await assert.rejects(pool.query(
      `INSERT INTO v2_settlement_obligations (obligation_id, request_id, cluster, merchant_id, beneficiary_id, settlement_mode, environment, provider, pool_id,
         collection_wallet, collection_token_account, mint, usd_amount_cents, settlement_atomic, terms, terms_sha256, created_at)
       SELECT $1, $2, cluster, merchant_id, beneficiary_id, settlement_mode, environment, provider, pool_id, collection_wallet, collection_token_account, mint,
              usd_amount_cents, settlement_atomic, terms, terms_sha256, created_at FROM v2_settlement_obligations WHERE request_id = $3`,
      [randomUUID(), direct.requestId, created.request.requestId]),
    (error: { code?: string }) => error.code === "23514");
    // Obligations are immutable.
    await assert.rejects(pool.query(`UPDATE v2_settlement_obligations SET collection_wallet = collection_token_account WHERE request_id = $1`, [created.request.requestId]),
      (error: { code?: string }) => error.code === "23514");
  });

  it("records one payout per finalized collection, even when the worker runs twice at once", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await Promise.all([settleOnce(f.world.ctx), settleOnce(f.world.ctx)]);
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(created.request.requestId)).length, 1);
    assert.equal(f.rapyd.creates, 1);
    const [row] = await f.payoutRow(created.request.requestId);
    await assert.rejects(pool.query(
      `INSERT INTO v2_usd_payouts (payout_id, obligation_id, collection_receipt_id, liquidity_reservation_id, pool_id, provider, environment, payout_method,
         merchant_reference, provider_sender_id, provider_beneficiary_id, provider_wallet_id, amount_cents, currency, request_body, request_sha256, state, created_at, updated_at)
       SELECT $1, obligation_id, collection_receipt_id, liquidity_reservation_id, pool_id, provider, environment, payout_method, $2, provider_sender_id,
              provider_beneficiary_id, provider_wallet_id, amount_cents, currency, request_body, request_sha256, 'PAYOUT_PENDING', created_at, updated_at
         FROM v2_usd_payouts WHERE payout_id = $3`, [randomUUID(), `pb_${hex(18)}${"0"}`, row.payout_id]),
    (error: { code?: string }) => error.code === "23505");
  });

  it("recovers a lost create response by reference lookup, without a second payout", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.createMode = "lost";
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["SUBMITTED"]);
    assert.equal((await f.view(created.request.requestId)).settlement.status, "PAYOUT_PENDING");
    f.rapyd.createMode = "ok";
    f.world.tick(120_000);
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["ACCEPTED"]);
    assert.equal(f.rapyd.creates, 1, "the lookup found the payout; nothing was sent again");
    assert.equal(f.rapyd.onlyPayout().status, "Created");
  });

  it("after a crash once the provider executed, a restarted worker binds the payout instead of sending again", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.createMode = "crash-after-execute";
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "SUBMITTED", "the fence committed before the call");
    f.rapyd.createMode = "ok";
    const restarted = await fiatWorld({ execution: true, completion: true, restartOf: f });
    await settleOnce(restarted.world.ctx);
    await settleOnce(restarted.world.ctx);
    assert.equal(f.rapyd.creates, 1);
    assert.equal((await restarted.view(created.request.requestId)).settlement.status, "SANDBOX_PAYOUT_COMPLETED");
  });

  it("authenticates callbacks, deduplicates them, ignores order and only ever triggers an authoritative read", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    const [row] = await f.payoutRow(created.request.requestId);
    assert.equal(row.state, "PAYOUT_ACCEPTED");

    // Invalid signature, stale timestamp: refused, nothing stored, nothing read.
    const readsBefore = f.rapyd.reads;
    assert.equal((await f.webhook("PAYOUT_COMPLETED", row.merchant_reference, { tamper: true })).status, 401);
    assert.equal((await f.webhook("PAYOUT_COMPLETED", row.merchant_reference, { timestamp: Math.floor(f.world.clock.getTime() / 1000) - 400 })).status, 401);
    assert.equal(f.rapyd.reads, readsBefore);
    assert.equal((await pool.query(`SELECT 1 FROM v2_usd_payout_events WHERE merchant_reference = $1`, [row.merchant_reference])).rowCount, 0);

    // A COMPLETED callback while the provider still says Created changes nothing: the read decides.
    const early = await f.webhook("PAYOUT_COMPLETED", row.merchant_reference);
    assert.deepEqual([early.status, early.json.outcome], [200, "UNCHANGED"]);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "PAYOUT_ACCEPTED");

    f.rapyd.setStatus(row.provider_payout_id, "Completed", true);
    const id = `wh_${hex(16)}`;
    const done = await f.webhook("PAYOUT_COMPLETED", row.merchant_reference, { id });
    assert.deepEqual([done.status, done.json.outcome], [200, "COMPLETED"]);
    const reads = f.rapyd.reads;
    assert.equal((await f.webhook("PAYOUT_COMPLETED", row.merchant_reference, { id })).json.outcome, "DUPLICATE");
    assert.equal(f.rapyd.reads, reads, "a replay is not read again");
    // A late CREATED callback cannot move a completed payout backwards.
    assert.equal((await f.webhook("PAYOUT_CREATED", row.merchant_reference)).json.outcome, "UNCHANGED");
    assert.equal((await f.view(created.request.requestId)).settlement.status, "SANDBOX_PAYOUT_COMPLETED");
    assert.equal((await f.webhook("PAYOUT_COMPLETED", `pb_${hex(18)}0`)).json.outcome, "UNKNOWN_REFERENCE");

    const unconfigured = await fiatWorld({ webhook: false });
    const refused = await unconfigured.webhook("PAYOUT_COMPLETED", row.merchant_reference);
    assert.equal(refused.status, 503);
  });

  it("logs why a callback was refused or ignored, as categories and sanitized shapes, never secrets or bank data", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    const [row] = await f.payoutRow(created.request.requestId);
    const lines: string[] = [];
    const { Writable } = await import("node:stream");
    const Fastify = (await import("fastify")).default;
    const app = Fastify({ logger: { level: "info", stream: new Writable({ write(chunk, _e, done) { lines.push(String(chunk)); done(); } }) } });
    registerV2Routes(app, f.world.ctx);
    const now = Math.floor(f.world.clock.getTime() / 1000);
    const send = async (body: string, headers: Record<string, string>) => app.inject({ method: "POST", url: "/v2/webhooks/rapyd", headers, payload: body });
    const good = JSON.stringify({ id: `wh_${hex(16)}`, type: "PAYOUT_UPDATED", data: { merchant_reference_id: row.merchant_reference, beneficiary: { account_number: "000123456789" } } });
    const signed = f.rapyd.signWebhook(WEBHOOK_URL, good, now);
    assert.equal((await send(good, { ...signed, signature: "A" + signed.signature!.slice(1) })).statusCode, 401);
    const ignoredBody = JSON.stringify({ token: `wh_${hex(16)}`, type: "PAYMENT_COMPLETED", data: { merchant_reference_id: "x", beneficiary: { account_number: "000123456789" } } });
    assert.equal((await send(ignoredBody, f.rapyd.signWebhook(WEBHOOK_URL, ignoredBody, now))).statusCode, 200);
    const logged = lines.filter((l) => l.includes("rapyd webhook not processed")).map((l) => JSON.parse(l).rapydWebhook);
    assert.deepEqual(logged.map((d) => d.outcome), ["REJECTED", "IGNORED"]);
    assert.equal(logged[0].reason, "SIGNATURE_MISMATCH");
    assert.equal(logged[0].headers.salt.length, 24);
    assert.deepEqual(logged[1].recognition, { idField: "ABSENT", tokenField: "VALID", type: "PAYMENT_COMPLETED", typeRecognized: false, referenceFormat: "OTHER" });
    const all = lines.join("");
    for (const secret of [signed.salt!, signed.signature!, "000123456789", good, row.merchant_reference]) assert.ok(!all.includes(secret), "no salt, signature, body, bank data or reference in logs");
  });

  it("accepts Rapyd callbacks without the proxy token but keeps every other route behind it", async () => {
    const f = await fiatWorld();
    const app = Fastify();
    registerV2Routes(app, { ...f.world.ctx, config: { ...f.world.ctx.config, proxyToken: "p".repeat(40) } });
    const callback = await app.inject({ method: "POST", url: "/v2/webhooks/rapyd", headers: { "content-type": "application/json" }, payload: "{}" });
    assert.equal(callback.statusCode, 401, "reaches signature verification");
    const merchant = await app.inject({ method: "GET", url: "/v2/merchant/session", headers: { authorization: `Bearer ${f.sessionToken}` } });
    assert.equal(merchant.statusCode, 403);
  });

  it("records a failed provider payout from the provider's own record and a definite rejection after a lookup", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    f.rapyd.setStatus(f.rapyd.onlyPayout().id, "Error");
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["FAILED"]);
    const view = await f.view(created.request.requestId);
    assert.equal(view.settlement.status, "PAYOUT_FAILED");
    assert.equal(view.settlement.actions.payoutRecovery, "OPERATOR_REVIEW");
    assert.equal(view.settlement.actions.customerMayPayAgain, false, "a payout failure never asks the customer to pay again");
    assert.equal(view.request.status.state, "PAID");
    assert.deepEqual((await f.usdReservations(created.request.requestId)).map((r) => `${r.state}:${r.release_reason}`), ["RELEASED:PAYOUT_FAILED_VERIFIED"]);

    const g = await fiatWorld({ execution: true });
    const second = await g.invoice(300);
    await g.payFinal(await g.world.wallet(10_000_000n), second.request.reference);
    g.rapyd.createMode = "reject";
    assert.deepEqual([...(await settleOnce(g.world.ctx))!.values()], ["FAILED"]);
    assert.equal((await g.payoutRow(second.request.requestId))[0].failure_code, "PROVIDER_REJECTED:ERROR_PAYOUT_INVALID");
    assert.equal(g.rapyd.creates, 1);
  });

  it("never re-sends an unanswered create: it waits for evidence, then requires reconciliation with liquidity still reserved", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    // The call failed before the provider recorded anything (equivalent to a crash just after the fence).
    f.rapyd.createMode = "no-record-timeout";
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["SUBMITTED"]);
    f.rapyd.createMode = "ok";
    for (const [step, total] of [[1, 1], [4, 5], [9, 14]] as const) {
      f.world.tick(step * 60_000);
      assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["WAITING"], `still waiting after an empty lookup (${total} min)`);
    }
    assert.equal(f.rapyd.creates, 1, "one create call, ever");
    f.world.tick(60_000);
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["REVIEW"]);
    const [row] = await f.payoutRow(created.request.requestId);
    assert.deepEqual([row.state, row.review_reason, row.submit_count], ["RECONCILIATION_REQUIRED", "NO_PROVIDER_RECORD_AFTER_SEND", 1]);
    assert.equal((await f.usdReservations(created.request.requestId))[0].state, "ACTIVE", "liquidity stays reserved while the outcome is unknown");
    const view = await f.view(created.request.requestId);
    assert.equal(view.settlement.status, "RECONCILIATION_REQUIRED");
    assert.deepEqual(view.settlement.actions, { cancelInvoice: false, resolveObservedTransfers: false, customerMayPayAgain: false, payoutRecovery: "OPERATOR_REVIEW" });
    await settleOnce(f.world.ctx);
    assert.equal(f.rapyd.creates, 1);
    // The database refuses a second send outright.
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET submit_count = 2 WHERE payout_id = $1`, [row.payout_id]), (error: { code?: string }) => error.code === "23514");
  });

  it("binds a payout that became visible late after a lost response, without sending again", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.createMode = "lost";
    await settleOnce(f.world.ctx);
    // The provider holds the payout, but its reference listing lags behind.
    f.rapyd.lookupDelay = 3;
    for (let i = 0; i < 3; i += 1) {
      f.world.tick(60_000);
      assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["WAITING"]);
    }
    f.world.tick(60_000);
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["ACCEPTED"]);
    assert.equal(f.rapyd.creates, 1);
    assert.equal(f.rapyd.payouts.size, 1);
  });

  it("lets exactly one of two concurrent workers send a payout", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    // Rewind to a recorded, unsent payout and race two runtimes over the same database and provider.
    const [row] = await f.payoutRow(created.request.requestId);
    assert.equal(row.state, "PAYOUT_ACCEPTED");
    const g = await fiatWorld({ execution: true });
    const second = await g.invoice(300);
    await g.payFinal(await g.world.wallet(10_000_000n), second.request.reference);
    g.config.payoutExecution = false;
    await settleOnce(g.world.ctx);
    g.config.payoutExecution = true;
    g.rapyd.createDelayMs = 50;
    g.rapyd.preflightDelayMs = 100;
    const twin = await fiatWorld({ execution: true, restartOf: g });
    const outcomes = await Promise.all([settleOnce(g.world.ctx), settleOnce(twin.world.ctx), settleOnce(g.world.ctx)]);
    // All three workers loaded the payout as PAYOUT_PENDING and passed their checks; only the fence decides.
    assert.deepEqual(outcomes.map((o) => [...o!.values()][0]).sort(), ["ACCEPTED", "UNCHANGED", "UNCHANGED"]);
    assert.equal(g.rapyd.creates, 1);
    assert.equal(g.rapyd.payouts.size, 1);
    assert.equal((await g.payoutRow(second.request.requestId))[0].state, "PAYOUT_ACCEPTED");
  });

  it("caps outstanding and cumulative sandbox exposure, and the breaker stops a recorded payout from being sent", async () => {
    const f = await fiatWorld({ available: 100_000n });
    const customers = [await f.world.wallet(10_000_000n), await f.world.wallet(10_000_000n), await f.world.wallet(10_000_000n)];
    const statuses = [];
    for (const customer of customers.slice(0, 2)) {
      const invoice = await f.invoice(450);
      const { intentId, quoteId } = await f.world.checkout(customer, invoice.request.reference);
      statuses.push((await f.world.prepare(customer, intentId, quoteId)).status);
    }
    assert.deepEqual(statuses, [201, 201]);
    // 900 cents outstanding at most: the third invoice is refused when created (advisory), nothing is created.
    const third = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 450, label: "Corner Coffee", expiresInSeconds: 900 });
    assert.equal(parseApiErrorBody(third.json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE", "900 cents outstanding at most");

    const g = await fiatWorld({ available: 100_000n });
    g.config.limits.maxCumulativeCents = 450n;
    const first = await g.invoice(450);
    await g.payFinal(await g.world.wallet(10_000_000n), first.request.reference);
    const next = await g.m("POST", "/v2/merchant/invoices", { amountMinor: 100, label: "Corner Coffee", expiresInSeconds: 900 });
    assert.equal(parseApiErrorBody(next.json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE", "cumulative cap");

    // Recorded but not sent; then another runtime spends from the pinned wallet.
    await settleOnce(g.world.ctx);
    g.world.tick(1_000);
    g.rapyd.addForeign(50);
    g.config.payoutExecution = true;
    assert.deepEqual([...(await settleOnce(g.world.ctx))!.values()], ["HELD"]);
    assert.equal(g.rapyd.creates, 0);
    assert.match((await pool.query(`SELECT breaker_reason FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [g.config.poolId])).rows[0].breaker_reason, /^FOREIGN_PAYOUT/);
  });

  it("publishes a new status version, without bank details, for every payout transition", async () => {
    const f = await fiatWorld({ execution: true, completion: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    const status = async () => parsePublicRequestStatus((await f.world.call("GET", `/v2/payment-requests/by-reference/${created.request.reference}/status`, null, undefined, null)).json);
    const before = await status();
    assert.equal(before.settlement?.status, "BLOCKCHAIN_VERIFIED");
    await settleOnce(f.world.ctx);
    const accepted = await status();
    assert.ok(accepted.statusVersion > before.statusVersion);
    assert.equal(accepted.settlement?.status, "PAYOUT_ACCEPTED");
    await settleOnce(f.world.ctx);
    const after = await status();
    assert.ok(after.statusVersion > before.statusVersion);
    assert.equal(after.settlement?.status, "SANDBOX_PAYOUT_COMPLETED");
    const events = (await pool.query(`SELECT e.version, e.payload FROM v2_status_events e JOIN v2_payment_requests r ON r.request_id = e.subject_id
      WHERE r.request_id = $1 AND e.stream = 'request' ORDER BY e.version`, [created.request.requestId])).rows;
    const payoutStates = events.map((e) => e.payload.settlement?.payout);
    for (const state of ["PAYOUT_PENDING", "PAYOUT_ACCEPTED", "SANDBOX_COMPLETED"]) assert.ok(payoutStates.includes(state), `event for ${state}`);
    assert.deepEqual(events.map((e) => Number(e.version)), events.map((_, i) => i + 1), "versions are contiguous");
    for (const e of events) assert.ok(!JSON.stringify(e.payload).includes(f.rapyd.beneficiaryId) && !JSON.stringify(e.payload).includes("6789"));
  });

  it("keeps USD bank invoices away from the collection wallet, unrelated wallets and other merchants", async () => {
    const f = await fiatWorld();
    const other = await fiatWorld();
    const customer = await f.world.wallet(10_000_000n);
    const created = await f.invoice(450);
    const requestId = created.request.requestId;
    // Someone holding the collection wallet's key signs in as that wallet.
    const asCollection = await f.world.wallet(0n, 0n, f.collectionKey);
    const stranger = await f.world.wallet(0n);
    for (const wallet of [asCollection, stranger]) {
      for (const [method, url, body] of [
        ["GET", `/v2/payment-requests/${requestId}`, undefined],
        ["POST", `/v2/payment-requests/${requestId}/cancel`, {}],
        ["GET", `/v2/payment-requests/${requestId}/reconciliation`, undefined],
        ["POST", `/v2/payment-requests/${requestId}/observed-transfers/${"5".repeat(88)}/resolve`, {}],
      ] as const) {
        const response = await f.world.call(method, url, wallet, body);
        assert.equal(response.status, 404, `${wallet === asCollection ? "collection wallet" : "stranger"} ${method} ${url}: ${JSON.stringify(response.json)}`);
      }
    }
    // Another merchant's session sees none of it.
    const otherMerchant = other.sessionToken;
    for (const [method, url] of [
      ["GET", `/v2/merchant/invoices/${requestId}`], ["POST", `/v2/merchant/invoices/${requestId}/cancel`],
      ["GET", `/v2/merchant/invoices/${requestId}/reconciliation`], ["GET", `/v2/merchant/invoices/${requestId}/settlement-receipt`],
      ["POST", `/v2/merchant/invoices/${requestId}/observed-transfers/${"5".repeat(88)}/resolve`],
    ] as const) {
      const response = await f.world.app.inject({ method, url, headers: { origin: ORIGIN, authorization: `Bearer ${otherMerchant}`, "idempotency-key": randomUUID() },
        ...(method === "POST" ? { payload: {} } : {}) });
      assert.equal(response.statusCode, 404, `other merchant ${method} ${url}`);
    }
    assert.equal(((await other.m("GET", "/v2/merchant/invoices", undefined, null)).json.items as unknown[]).length, 0);

    // The payer can follow their own payment; the collection wallet cannot read its receipts.
    const paid = await f.payFinal(customer, created.request.reference);
    assert.equal((await f.world.call("GET", `/v2/payment-intents/${paid.intentId}/receipts`, customer, undefined, null)).status, 200);
    assert.equal((await f.world.call("GET", `/v2/payment-intents/${paid.intentId}/receipts`, asCollection, undefined, null)).status, 404);
    assert.equal((await f.world.call("GET", `/v2/payment-intents/${paid.intentId}`, asCollection, undefined, null)).status, 404);
    // The invoice's own merchant reconciles it through merchant routes.
    const reconciliation = await f.m("GET", `/v2/merchant/invoices/${requestId}/reconciliation`, undefined, null);
    assert.equal(reconciliation.status, 200, reconciliation.raw);
    assert.equal(reconciliation.json.authoritativeAttempt.reservation.state, "SETTLED");
  });

  it("lets only the invoice's merchant cancel it, and only while no payment holds it", async () => {
    const f = await fiatWorld();
    const open = await f.invoice(450);
    assert.equal((await f.view(open.request.requestId)).settlement.actions.cancelInvoice, true);
    assert.match(String(open.request.paymentCode), /^[0-9]{6}$/u, "a bank-settled invoice gets a six-digit code too");
    assert.equal((await f.view(open.request.requestId)).request.paymentCode, open.request.paymentCode, "the same code on every read");
    const cancelled = await f.m("POST", `/v2/merchant/invoices/${open.request.requestId}/cancel`, {});
    assert.equal(cancelled.status, 200, cancelled.raw);
    assert.equal(parseFiatInvoiceView(cancelled.json).request.paymentCode, null, "a cancelled invoice's code is never shown again");
    assert.equal(parseFiatInvoiceView(cancelled.json).request.status.state, "CANCELLED");
    assert.equal(parseFiatInvoiceView(cancelled.json).settlement.status, "INVOICE_CLOSED");

    const held = await f.invoice(450);
    const customer = await f.world.wallet(10_000_000n);
    const { intentId, quoteId } = await f.world.checkout(customer, held.request.reference);
    assert.equal((await f.world.prepare(customer, intentId, quoteId)).status, 201);
    const view = await f.view(held.request.requestId);
    assert.deepEqual([view.settlement.actions.cancelInvoice, view.settlement.actions.customerMayPayAgain], [false, false]);
    const refused = await f.m("POST", `/v2/merchant/invoices/${held.request.requestId}/cancel`, {});
    assert.equal(parseApiErrorBody(refused.json).code, "REQUEST_IN_PROGRESS");
    // A transfer that reached the collection wallet outside the checkout blocks cancellation until it is resolved.
    const outside = await f.invoice(300);
    const signature = "4".repeat(88);
    await pool.query(`INSERT INTO v2_observed_transfers (signature, request_id, cluster, classification, mint, amount_atomic, commitment, slot, observed_at)
      VALUES ($1, $2, 'solana-devnet', 'EXTERNAL_MATCH', $3, 3000000, 'finalized', 1, now())`, [signature, outside.request.requestId, USDC]);
    const blocked = await f.view(outside.request.requestId);
    assert.deepEqual([blocked.settlement.actions.cancelInvoice, blocked.settlement.actions.resolveObservedTransfers], [false, true]);
    assert.equal(parseApiErrorBody((await f.m("POST", `/v2/merchant/invoices/${outside.request.requestId}/cancel`, {})).json).code, "REQUEST_IN_PROGRESS");
    const resolved = await f.m("POST", `/v2/merchant/invoices/${outside.request.requestId}/observed-transfers/${signature}/resolve`, {});
    assert.equal(resolved.status, 200, resolved.raw);
    assert.equal((await f.m("POST", `/v2/merchant/invoices/${outside.request.requestId}/cancel`, {})).status, 200);
  });

  it("resumes reconciliation after a restart", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "PAYOUT_ACCEPTED");
    const restarted = await fiatWorld({ execution: true, completion: true, restartOf: f });
    assert.deepEqual([...(await settleOnce(restarted.world.ctx))!.values()], ["COMPLETED"]);
    assert.equal(f.rapyd.creates, 1);
  });

  it("stops reservations when the provider shows spending from the pinned wallet that this database did not make", async () => {
    const f = await fiatWorld();
    const created = await f.invoice(450);
    f.rapyd.addForeign(100);
    // The creation-time observation is under 30 s old; prepare refreshes once it is older (as it always has).
    f.world.tick(31_000);
    const customer = await f.world.wallet(10_000_000n);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    const prepared = await f.world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(prepared.json).code, "SETTLEMENT_UNAVAILABLE");
    const breaker = (await pool.query(`SELECT breaker_reason FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [f.config.poolId])).rows[0].breaker_reason;
    assert.match(breaker, /^FOREIGN_PAYOUT_FROM_POOL_WALLET:payout_/);
  });

  it("counts older unresolved foreign payouts at their USD debit, and refuses to guess one without a USD debit", async () => {
    const f = await fiatWorld({ available: 1_000n });
    const created = await f.invoice(450);
    const poolCreated = Math.floor(f.world.clock.getTime() / 1000);
    // An unresolved payout from before this pool existed, debiting 600 USD cents: 1000 - 600 leaves 400, below 450.
    const old = f.rapyd.addForeign(600, "Created", poolCreated - 3600);
    f.world.tick(31_000);
    const customer = await f.world.wallet(10_000_000n);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    assert.equal(parseApiErrorBody((await f.world.prepare(customer, intentId, quoteId)).json).code, "SETTLEMENT_LIQUIDITY_UNAVAILABLE");
    f.rapyd.setStatus(old, "Completed", true);
    f.world.tick(31_000);
    const retry = await f.world.checkout(customer, created.request.reference).catch(() => null);
    const prepared = retry === null ? await f.world.prepare(customer, intentId, quoteId) : await f.world.prepare(customer, retry.intentId, retry.quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));

    const g = await fiatWorld();
    const other = await g.invoice(450);
    const inr = g.rapyd.addForeign(10_000, "Created", Math.floor(g.world.clock.getTime() / 1000) - 3600);
    const record = g.rapyd.payouts.get(inr)!;
    record.sender_currency = "INR";
    g.world.tick(31_000);
    const c2 = await g.world.wallet(10_000_000n);
    const q2 = await g.world.checkout(c2, other.request.reference);
    assert.equal(parseApiErrorBody((await g.world.prepare(c2, q2.intentId, q2.quoteId)).json).code, "SETTLEMENT_UNAVAILABLE");
    const breaker = (await pool.query(`SELECT breaker_reason FROM v2_usd_liquidity_pools WHERE pool_id = $1`, [g.config.poolId])).rows[0].breaker_reason;
    assert.match(breaker, /^FOREIGN_PAYOUT_WITHOUT_USD_DEBIT:payout_/);
  });

  it("merchant access: token only in a body, hashed at rest, expiring, revocable, no wallet, no bank changes through invoices", async () => {
    const f = await fiatWorld();
    const session = await f.m("GET", "/v2/merchant/session", undefined, null);
    assert.equal(session.status, 200);
    parseMerchantSessionView(session.json);
    const stored = (await pool.query(`SELECT token_hash FROM v2_merchant_sessions WHERE merchant_id = $1`, [f.merchantId])).rows[0].token_hash as Buffer;
    assert.equal(stored.length, 32);
    assert.ok(!stored.toString("utf8").includes(f.sessionToken));

    const bad = await f.world.app.inject({ method: "POST", url: "/v2/merchant/sessions", headers: { origin: ORIGIN }, payload: { accessToken: "A".repeat(43) } });
    assert.equal(bad.statusCode, 401);
    const inQuery = await f.world.app.inject({ method: "POST", url: `/v2/merchant/sessions?accessToken=${"A".repeat(43)}`, headers: { origin: ORIGIN }, payload: {} });
    assert.equal(inQuery.statusCode, 400);
    const changeBank = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 450, label: "x", expiresInSeconds: 900, beneficiary: "beneficiary_" + "0".repeat(32) });
    assert.equal(parseApiErrorBody(changeBank.json).code, "VALIDATION_FAILED");
    const tooMuch = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 451, label: "x", expiresInSeconds: 900 });
    assert.equal(parseApiErrorBody(tooMuch.json).code, "VALIDATION_FAILED");
    const wallet = await f.world.wallet(0n);
    const asWallet = await f.world.app.inject({ method: "GET", url: "/v2/merchant/session", headers: { authorization: `Bearer ${wallet.token}` } });
    assert.equal(asWallet.statusCode, 401, "a wallet session is not a merchant session");

    f.world.tick(8 * 3600 * 1000 + 1000);
    assert.equal(parseApiErrorBody((await f.m("GET", "/v2/merchant/session", undefined, null)).json).code, "SESSION_EXPIRED");
    await revokeMerchantAccessToken(pool, f.tokenId, "OPERATOR", f.world.clock);
    assert.equal((await f.m("GET", "/v2/merchant/session", undefined, null)).status, 401);
  });

  it("refreshes the provider observation in the background only while an invoice is open, so prepare reads no provider inline", async () => {
    const f = await fiatWorld();
    let providerReads = 0;
    const read = f.rapyd.readWalletUsd.bind(f.rapyd);
    f.rapyd.readWalletUsd = async (walletId: string) => { providerReads += 1; return read(walletId); };
    // No open invoice, no reservation: no provider call at all.
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), false);
    assert.equal(providerReads, 0);
    const created = await f.invoice(450);
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), false, "creation's advisory check just observed");
    f.world.tick(21_000);
    const before = providerReads;
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), true, "open invoice, observation older than 20 s");
    assert.equal(providerReads, before + 1);
    f.world.tick(10_000);
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), false, "still fresh at 10 s");
    f.world.tick(11_000);
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), true, "refreshed once older than 20 s");
    const refreshed = providerReads;
    // Prepare within the freshness window makes no provider call.
    const customer = await f.world.wallet(10_000_000n);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    assert.equal((await f.world.prepare(customer, intentId, quoteId)).status, 201);
    assert.equal(providerReads, refreshed, "prepare used the background observation");
  });

  it("still refuses on a stale observation when the provider cannot be read, whatever the background did", async () => {
    const f = await fiatWorld();
    const created = await f.invoice(450);
    f.world.tick(21_000);
    assert.equal(await refreshLiquidityInBackground(f.world.ctx), true);
    f.world.tick(61_000);
    f.rapyd.readWalletUsd = async () => { throw new Error("provider down"); };
    await assert.rejects(refreshLiquidityInBackground(f.world.ctx));
    const customer = await f.world.wallet(10_000_000n);
    const { intentId, quoteId } = await f.world.checkout(customer, created.request.reference);
    const prepared = await f.world.prepare(customer, intentId, quoteId);
    assert.equal(parseApiErrorBody(prepared.json).code, "SETTLEMENT_UNAVAILABLE");
    assert.equal((await f.usdReservations(created.request.requestId)).length, 0);
  });

  it("lets two invoices pass the advisory check at creation, but only one be prepared when capacity is for one", async () => {
    const f = await fiatWorld({ available: 600n });
    const created = await Promise.all([f.invoice(450), f.invoice(450)]);
    const [a, b] = [await f.world.wallet(10_000_000n), await f.world.wallet(10_000_000n)];
    const [ca, cb] = [await f.world.checkout(a, created[0].request.reference), await f.world.checkout(b, created[1].request.reference)];
    const results = await Promise.all([f.world.prepare(a, ca.intentId, ca.quoteId), f.world.prepare(b, cb.intentId, cb.quoteId)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 503]);
    // An idempotent replay of a created invoice is unaffected by the check (capacity is now used by the reservation).
    const key = randomUUID();
    const first = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 100, label: "Corner Coffee", expiresInSeconds: 900 }, key);
    const replay = await f.m("POST", "/v2/merchant/invoices", { amountMinor: 100, label: "Corner Coffee", expiresInSeconds: 900 }, key);
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.json, first.json);
  });

  it("words a held payout as held, for the merchant and the public status, while execution is off", async () => {
    const f = await fiatWorld();
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    await settleOnce(f.world.ctx);
    const view = await f.view(created.request.requestId);
    assert.equal(view.settlement.payout, "PAYOUT_PENDING");
    assert.equal(view.settlement.statusText, PAYOUT_HELD_TEXT);
    const status = await f.world.status(created.request.reference);
    assert.equal(status.settlement?.statusText, PAYOUT_HELD_TEXT);
    assert.equal(f.rapyd.creates, 0, "nothing sent");
    // With execution switched on but nothing sent yet, the pending payout is about to be created.
    f.config.payoutExecution = true;
    assert.equal((await f.view(created.request.requestId)).settlement.statusText, "Sandbox USD payout is being created.");
  });

  it("is sandbox and devnet only, with every execution switch off by default and no bank-credit state anywhere", async () => {
    const dir = await mkdtemp(join(tmpdir(), "payblo-collection-"));
    const created = await createDevnetCollectionWallet(join(dir, "wallet"));
    const env = {
      V2_USD_SETTLEMENT: "sandbox", V2_RAPYD_ENVIRONMENT: "sandbox", V2_USD_COLLECTION_BINDING_PATH: collectionBindingPathFor(created.keyPath),
      RAPYD_ACCESS_KEY: "rak_test", RAPYD_SECRET_KEY: "rsk_test", V2_RAPYD_USD_SENDER_ID: `sender_${hex(16)}`,
      V2_RAPYD_USD_BENEFICIARY_ID: `beneficiary_${hex(16)}`, V2_RAPYD_USD_WALLET_ID: `ewallet_${hex(16)}`,
    };
    const loaded = await loadSettlement(env, "solana-devnet", (async () => { throw new Error("no network in tests"); }) as never);
    assert.equal(loaded?.config.payoutExecution, false);
    assert.equal(loaded?.config.sandboxCompletion, false);
    assert.equal(loaded?.config.collectionWallet, created.address);
    assert.equal(await loadSettlement({}, "solana-devnet"), null);
    await assert.rejects(loadSettlement(env, "solana-mainnet"), /solana-devnet/);
    await assert.rejects(loadSettlement({ ...env, V2_RAPYD_ENVIRONMENT: "production" }, "solana-devnet"), /sandbox/);
    await assert.rejects(loadSettlement({ ...env, V2_USD_SETTLEMENT: "live" }, "solana-devnet"), /sandbox/);
    await assert.rejects(loadSettlement({ ...env, V2_USD_MAX_OUTSTANDING_CENTS: "999999" }, "solana-devnet"), /cents/);

    await assert.rejects(pool.query(`INSERT INTO v2_merchants (merchant_id, cluster, display_name, settlement_mode, created_at) VALUES ($1, 'solana-mainnet', 'x', 'USD_BANK_SANDBOX', now())`,
      [randomUUID()]), (error: { code?: string }) => error.code === "23514");
    await assert.rejects(pool.query(`INSERT INTO v2_usd_liquidity_pools (pool_id, provider, environment, provider_wallet_id, currency, created_at, updated_at)
      VALUES ($1, 'rapyd', 'LIVE', $2, 'USD', now(), now())`, [`rapyd-sandbox:ewallet_${"a".repeat(32)}`, `ewallet_${"a".repeat(32)}`]),
    (error: { code?: string }) => error.code === "23514");
    assert.ok(!(FIAT_SETTLEMENT_STATUSES as readonly string[]).some((s) => /CREDIT/.test(s)));
    assert.equal(deriveFiatSettlementStatus({ requestState: "PAID", liquidity: "SETTLED", collection: "VERIFIED_FINALIZED", payout: "SANDBOX_COMPLETED" }).statusText,
      SANDBOX_PAYOUT_COMPLETED_TEXT);
  });

  // P0-3: event-driven dispatch. Deterministic: PostgreSQL, the in-memory ledger and the in-memory Rapyd Sandbox.
  it("dispatches the payout as soon as the finalized collection commits, woken by the committed status notification", async () => {
    const f = await fiatWorld({ execution: true, completion: true });
    const notifier = new StatusNotifier();
    const dispatcher = createPayoutDispatcher(f.world.ctx);
    notifier.onSignal((key) => dispatcher.onStatusKey(key));
    const stop = listenForStatusEvents(async () => { const c = new PgClient({ connectionString: TEST_DATABASE_URL }); await c.connect(); return c; }, notifier);
    try {
      await new Promise((resolve) => setTimeout(resolve, 150)); // LISTEN established
      const created = await f.invoice(450);
      const paid = await f.pay(await f.world.wallet(10_000_000n), created.request.reference);
      assert.equal((await reconcileOnce(f.world.ctx)).get(paid.attemptId), "CONFIRMED");
      await dispatcher.idle();
      assert.equal((await f.payoutRow(created.request.requestId)).length, 0, "nothing at confirmed: payouts wait for finality");
      f.world.ledger.finalizeAll();
      assert.equal((await reconcileOnce(f.world.ctx)).get(paid.attemptId), "FINALIZED");
      // No settleOnce: only the notification of the committed PAID state can have started this.
      for (let i = 0; i < 100 && f.rapyd.completes === 0; i += 1) { await new Promise((resolve) => setTimeout(resolve, 20)); await dispatcher.idle(); }
      assert.equal(f.rapyd.creates, 1);
      assert.equal(f.rapyd.completes, 1);
      assert.equal((await f.view(created.request.requestId)).settlement.status, "SANDBOX_PAYOUT_COMPLETED");
      const first = dispatcher.timings().find((t) => t.recordedNow);
      assert.ok(first !== undefined && first.outcome === "COMPLETED", JSON.stringify(dispatcher.timings()));
    } finally {
      stop();
    }
  });

  it("absorbs duplicate and concurrent wake-ups from two dispatchers and the recovery worker: one payout, one create", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.createDelayMs = 30;
    const a = createPayoutDispatcher(f.world.ctx);
    const b = createPayoutDispatcher(f.world.ctx); // a second process
    const id = created.request.requestId;
    await Promise.all([a.wake(id), a.wake(id), a.wake(id), b.wake(id), b.wake(id), settleOnce(f.world.ctx), settleOnce(f.world.ctx)]);
    await Promise.all([a.idle(), b.idle()]);
    assert.equal((await f.payoutRow(id)).length, 1);
    assert.equal(f.rapyd.creates, 1, "exactly one create call across every path");
    assert.equal((await f.payoutRow(id))[0].submit_count, 1);
  });

  it("a lost wake-up costs latency only: the recovery worker records and sends the payout", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    assert.equal((await f.payoutRow(created.request.requestId)).length, 0, "no dispatcher: the notification was lost");
    assert.deepEqual([...(await settleOnce(f.world.ctx))!.values()], ["ACCEPTED"]);
    assert.equal(f.rapyd.creates, 1);
  });

  it("never records or sends a payout before the collection is finalized, and holds it while execution is off", async () => {
    const off = await fiatWorld({ execution: false });
    const created = await off.invoice(450);
    const paid = await off.pay(await off.world.wallet(10_000_000n), created.request.reference);
    const dispatcher = createPayoutDispatcher(off.world.ctx);
    assert.equal((await reconcileOnce(off.world.ctx)).get(paid.attemptId), "CONFIRMED");
    await dispatcher.wake(created.request.requestId);
    assert.equal((await off.payoutRow(created.request.requestId)).length, 0, "confirmed is not final");
    off.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(off.world.ctx)).get(paid.attemptId), "FINALIZED");
    await dispatcher.wake(created.request.requestId);
    const [row] = await off.payoutRow(created.request.requestId);
    assert.equal(row.state, "PAYOUT_PENDING");
    assert.equal(off.rapyd.creates, 0, "the execution switch is off");
    assert.equal(dispatcher.timings().at(-1)?.outcome, "HELD");
  });

  it("with the provider budget exhausted, fences nothing and sends nothing; the payout waits PAYOUT_PENDING for room", async () => {
    const f = await fiatWorld({ execution: true });
    let clock = 0;
    const limiter = new ProviderRateLimiter({ budget: 10, windowMs: 60_000, reserve: 3, maxWaitMs: 0, nowMs: () => clock, sleep: async () => undefined });
    f.world.ctx.settlement = { ...f.world.ctx.settlement!, limiter };
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    for (let i = 0; i < 10; i += 1) await limiter.acquire("payout");
    const dispatcher = createPayoutDispatcher(f.world.ctx);
    await dispatcher.wake(created.request.requestId);
    const [row] = await f.payoutRow(created.request.requestId);
    assert.equal(row.state, "PAYOUT_PENDING");
    assert.equal(row.submit_count, 0, "no fence without a provider slot");
    assert.equal(f.rapyd.creates, 0);
    assert.equal(dispatcher.timings().at(-1)?.outcome, "HELD");
    clock = 60_000; // the window rolls over
    await dispatcher.wake(created.request.requestId);
    assert.equal(f.rapyd.creates, 1);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "PAYOUT_ACCEPTED");
  });

  it("holds the payout when free provider liquidity no longer covers it, without sending", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.availableCents = 100n;
    const dispatcher = createPayoutDispatcher(f.world.ctx);
    await dispatcher.wake(created.request.requestId);
    assert.equal(dispatcher.timings().at(-1)?.outcome, "HELD");
    assert.equal(f.rapyd.creates, 0);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "PAYOUT_PENDING");
  });

  it("after a create that never reached the provider, never sends again: it waits, then requires reconciliation", async () => {
    const f = await fiatWorld({ execution: true });
    const created = await f.invoice(450);
    await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
    f.rapyd.createMode = "no-record-timeout";
    const dispatcher = createPayoutDispatcher(f.world.ctx);
    await dispatcher.wake(created.request.requestId);
    assert.equal((await f.payoutRow(created.request.requestId))[0].state, "SUBMITTED");
    f.rapyd.createMode = "ok";
    await dispatcher.wake(created.request.requestId);
    await settleOnce(f.world.ctx);
    assert.equal(f.rapyd.creates, 1, "a duplicate wake-up and the recovery pass only look it up");
    f.world.tick(16 * 60_000);
    await settleOnce(f.world.ctx);
    const [row] = await f.payoutRow(created.request.requestId);
    assert.equal(row.state, "RECONCILIATION_REQUIRED");
    assert.equal(row.review_reason, "NO_PROVIDER_RECORD_AFTER_SEND");
    assert.equal(f.rapyd.creates, 1);
  });

  it("after a lost create response or a crash once the provider executed, binds the provider record without a second create", async () => {
    for (const mode of ["lost", "crash-after-execute"] as const) {
      const f = await fiatWorld({ execution: true });
      const created = await f.invoice(450);
      await f.payFinal(await f.world.wallet(10_000_000n), created.request.reference);
      f.rapyd.createMode = mode;
      await createPayoutDispatcher(f.world.ctx).wake(created.request.requestId);
      assert.equal((await f.payoutRow(created.request.requestId))[0].state, "SUBMITTED", mode);
      f.rapyd.createMode = "ok";
      const restarted = await fiatWorld({ execution: true, restartOf: f });
      await createPayoutDispatcher(restarted.world.ctx).wake(created.request.requestId);
      await settleOnce(restarted.world.ctx);
      assert.equal(f.rapyd.creates, 1, mode);
      assert.equal((await f.payoutRow(created.request.requestId))[0].state, "PAYOUT_ACCEPTED", mode);
    }
  });



  // P0-5 remittance: corridors, settlement-route evaluation, quotes and the lifecycle. Reads only; nothing reserved.
  it("evaluates remittance corridors honestly: one sandbox provider, never live, INR indicative only", async () => {
    const f = await fiatWorld({ execution: false });
    const customer = await f.world.wallet(10_000_000n);
    const us = await f.world.call("GET", "/v2/remittance/corridors/us/usd?preference=FASTEST", customer, undefined, null);
    assert.equal(us.status, 200, JSON.stringify(us.json));
    assert.equal(us.json.decision, "ONLY_ROUTE");
    assert.equal(us.json.advisor, "NOT_CONSULTED");
    assert.equal(us.json.advisorReason, "SINGLE_PROVIDER");
    assert.equal(us.json.liveRecommendation, false);
    assert.equal(us.json.routes.length, 1);
    assert.equal(us.json.routes[0].environment, "SANDBOX");
    assert.equal(us.json.routes[0].liveExecutable, false);
    assert.equal(us.json.routes[0].instantRail, false);
    assert.ok(us.json.routes[0].blockedReasons.includes("PAYOUT_EXECUTION_SWITCH_OFF"));
    assert.ok(us.json.routes[0].blockedReasons.includes("PRODUCTION_PROVIDER_ACCESS_REQUIRED"));
    for (const secret of [f.rapyd.beneficiaryId, f.rapyd.senderId, f.rapyd.walletId, f.rapyd.accessKey]) assert.ok(!JSON.stringify(us.json).includes(secret));
    assert.equal((await f.world.call("GET", "/v2/remittance/corridors/us/usd", null, undefined, null)).status, 401, "signed-in customers only");
    assert.equal((await f.world.call("GET", "/v2/remittance/corridors/fr/eur", customer, undefined, null)).status, 400);

    const inr = await evaluateCorridor(f.world.ctx, { country: "IN", currency: "INR" });
    assert.equal(inr.decision, "NO_ROUTE");
    assert.equal(inr.routes[0]!.quoteKind, "INDICATIVE_FX_NOT_EXECUTABLE");
    const mainnetLike = await evaluateCorridor({ ...f.world.ctx, settlement: null, cluster: "solana-mainnet" } as never, { country: "US", currency: "USD" });
    assert.equal(mainnetLike.decision, "NO_ROUTE", "no fiat route is offered on mainnet");
  });

  it("quotes USD at the nominal 1:1 convention within the sandbox limit, and INR only as an indicative, non-executable figure", async () => {
    const f = await fiatWorld({ execution: true });
    const customer = await f.world.wallet(10_000_000n);
    const ok = await f.world.call("POST", "/v2/remittance/quotes", customer, { country: "US", currency: "USD", recipientMinor: "450" });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.collectionUsdcAtomic, "4500000");
    assert.equal(ok.json.executable, true);
    assert.equal(ok.json.kind, "NOMINAL_USD_1_TO_1_USDC");
    assert.ok(ok.json.validUntil !== null);
    const above = await quoteRemittance(f.world.ctx, { country: "US", currency: "USD", recipientMinor: "451" });
    assert.equal(above.executable, false);
    assert.ok(above.blockedReasons.includes("ABOVE_SANDBOX_PAYOUT_LIMIT"));
    const fx = (async (url: string) => {
      assert.match(String(url), /\/v1\/fx_rates\?action_type=payout&buy_currency=INR&sell_currency=USD&fixed_side=buy&amount=1000.00/);
      return new Response(JSON.stringify({ status: { status: "SUCCESS" }, data: { action_type: "payout", buy_currency: "INR", sell_currency: "USD", fixed_side: "buy",
        buy_amount: 1000, sell_amount: 11.91, rate: 83.9631, date: "2026-12-14" } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const inr = await quoteRemittance(f.world.ctx, { country: "IN", currency: "INR", recipientMinor: "100000" }, fx);
    assert.equal(inr.executable, false);
    assert.equal(inr.collectionUsdcAtomic, null, "no executable USDC figure from an indicative rate");
    assert.equal(inr.indicative?.usdMinor, "1191");
    assert.equal(inr.validUntil, null);
    await assert.rejects(quoteRemittance(f.world.ctx, { country: "US", currency: "USD", recipientMinor: "0" }), /whole amount/);
  });

  it("maps every settlement status to a remittance state, with no delivered state and no delivery at collection", () => {
    assert.ok(!(REMITTANCE_STATES as readonly string[]).some((state) => /DELIVER|CREDIT/.test(state)));
    assert.equal(remittanceStateOf("BLOCKCHAIN_VERIFIED", true), "CRYPTO_VERIFIED");
    assert.equal(remittanceStateOf("PAYOUT_PENDING", false), "FIAT_DISPATCH_ELIGIBLE");
    assert.equal(remittanceStateOf("PAYOUT_PENDING", true), "FIAT_PAYOUT_SUBMITTED");
    assert.equal(remittanceStateOf("SANDBOX_PAYOUT_COMPLETED", true), "PROVIDER_REPORTED_COMPLETION_SANDBOX");
    for (const status of FIAT_SETTLEMENT_STATUSES) assert.ok((REMITTANCE_STATES as readonly string[]).includes(remittanceStateOf(status, true)));
  });

  // Opt-in synthetic workload (FIAT_DISPATCH_BENCH_OUT=<file>): the same N finalized collections through the old 5 s
  // polling worker and through the event-driven dispatcher (with the 5 s worker still running as recovery), real
  // clock, in-memory provider with zero latency, so only internal scheduling is measured. Nothing leaves the process.
  it("measures receipt commit to payout initiation: 5 s polling versus event-driven dispatch", { skip: (process.env.FIAT_DISPATCH_BENCH_OUT ?? "") === "" }, async () => {
    const N = Number(process.env.FIAT_DISPATCH_BENCH_N ?? "20");
    const results: Record<string, unknown[]> = { poll: [], event: [] };
    for (const mode of ["poll", "event"] as const) {
      const f = await fiatWorld({ execution: true, realClock: true, available: 10_000_000n });
      f.world.ctx.settlement!.config.limits.maxCumulativeCents = 1_000_000n;
      f.world.ctx.settlement!.config.limits.maxOutstandingCents = 1_000_000n;
      if (process.env.FIAT_DISPATCH_BENCH_SHARED === "1") {
        // M6.5: the create's slot is taken from the budget shared across instances (one PostgreSQL decision before the fence).
        const limiter = new ProviderRateLimiter({ budget: 10_000, windowMs: 300_000, reserve: 30 });
        limiter.useShared(new PgSharedBudget(pool, "rapyd", "SANDBOX", `bench-${mode}`));
        f.world.ctx.settlement!.limiter = limiter;
      }
      const notifier = new StatusNotifier();
      const signalled = new Map<string, number>();
      notifier.onSignal((key) => { if (!signalled.has(key)) signalled.set(key, Date.now()); });
      const dispatcher = createPayoutDispatcher(f.world.ctx);
      if (mode === "event") notifier.onSignal((key) => dispatcher.onStatusKey(key));
      const stop = listenForStatusEvents(async () => { const c = new PgClient({ connectionString: TEST_DATABASE_URL }); await c.connect(); return c; }, notifier);
      let settling = false;
      const worker = setInterval(() => { if (settling) return; settling = true; void settleOnce(f.world.ctx).catch(() => undefined).finally(() => { settling = false; }); }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        for (let i = 0; i < N; i += 1) {
          const created = await f.invoice(450);
          const paid = await f.pay(await f.world.wallet(10_000_000n), created.request.reference);
          await reconcileOnce(f.world.ctx);
          f.world.ledger.finalizeAll();
          signalled.clear();
          await reconcileOnce(f.world.ctx);
          const receipt = (await pool.query(`SELECT created_at FROM v2_receipts WHERE intent_id = $1 AND status = 'ACTIVE' AND commitment = 'finalized'`, [paid.intentId])).rows[0];
          const deadline = Date.now() + 15_000;
          let marks: Record<string, Date> = {};
          while (Date.now() < deadline) {
            const rows = (await pool.query(`SELECT m.stage, m.at FROM v2_settlement_marks m JOIN v2_settlement_obligations o ON o.obligation_id = m.obligation_id WHERE o.request_id = $1`, [created.request.requestId])).rows;
            marks = Object.fromEntries(rows.map((r: { stage: string; at: Date }) => [r.stage, r.at]));
            if (marks.PAYOUT_ACCEPTED_OBSERVED !== undefined) break;
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          const t0 = (receipt.created_at as Date).getTime();
          const since = (d: Date | undefined) => (d === undefined ? null : d.getTime() - t0);
          const notified = signalled.get(`request:${created.request.requestId}`);
          results[mode]!.push({ i, receiptToMerchantNotifiedMs: notified === undefined ? null : notified - t0, receiptToPayoutRecordedMs: since(marks.PAYOUT_RECORDED),
            receiptToCreateSentMs: since(marks.PAYOUT_CREATE_SENT), receiptToAcceptedMs: since(marks.PAYOUT_ACCEPTED_OBSERVED) });
        }
      } finally {
        clearInterval(worker);
        stop();
        await dispatcher.idle();
      }
      assert.equal(f.rapyd.creates, N, `${mode}: one create per payment`);
    }
    const { writeFile } = await import("node:fs/promises");
    await writeFile(process.env.FIAT_DISPATCH_BENCH_OUT!, JSON.stringify({ at: new Date().toISOString(), n: N, provider: "in-memory FakeRapyd, 0 ms latency (synthetic)", results }, null, 2) + "\n");
  });

});
