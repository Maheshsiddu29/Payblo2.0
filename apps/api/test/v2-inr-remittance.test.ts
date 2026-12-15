import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parsePreparedTransactionView, parseQuoteSet } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { settleOnce, resolveReviewAsFailed } from "../src/v2/settlement/payouts.ts";
import { inrQuoteTerms, parseRate } from "../src/v2/settlement/inr.ts";
import { authorizeRefund, executeRefund, reconcileRefund, recordRefundObligations } from "../src/v2/settlement/refunds.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { USDC } from "./v2/world.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import type { Wallet } from "./v2/world.ts";

/**
 * Phase I INR personal remittance (migration 026) over the ONE existing settlement engine.
 *
 * OFFLINE ONLY: PostgreSQL, the in-memory ledger and the in-memory Rapyd fake (test/v2/fake-rapyd.ts), whose INR
 * behaviour is MODELLED on the historical Sandbox INR payout. Nothing here is provider evidence and none of it satisfies
 * remittance acceptance; that needs the separately approved read-only check and an authorized Sandbox payout.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the INR remittance suite cannot run" : false;
let pool: Pool;
let schema: string;

const RECIPIENT = { country: "IN", currency: "INR", deliveryMethod: "in_ach_bank", displayName: "Amma savings",
  holder: { firstName: "Lakshmi", lastName: "Rao" }, bank: { ifsc: "HDFC0001234", accountNumber: "50100012345678" } };

async function inrWorld(options: { inr?: boolean; execution?: boolean; completion?: boolean } = {}) {
  const f = await createFiatWorld(pool, { remittance: true, inr: options.inr ?? true, execution: options.execution, completion: options.completion });
  const sender = await f.world.wallet(10_000_000n);
  const call = (w: Wallet, method: "GET" | "POST", url: string, body?: unknown, key: string | null = randomUUID()) => f.world.call(method, url, w, body, method === "GET" ? null : key);
  const recipient = async (w: Wallet = sender, body: unknown = RECIPIENT) => call(w, "POST", "/v2/remittance/recipients", body);
  const quote = (w: Wallet, recipientId: string, paise: string) => call(w, "POST", "/v2/remittance/quotes", { country: "IN", currency: "INR", recipientMinor: paise, recipientId }, null);
  const remit = async (paise = "10000") => {
    const rec = await recipient();
    assert.equal(rec.status, 201, JSON.stringify(rec.json));
    const q = await quote(sender, rec.json.recipientId, paise);
    assert.equal(q.status, 200, JSON.stringify(q.json));
    assert.equal(q.json.executable, true, JSON.stringify(q.json));
    const created = await call(sender, "POST", "/v2/remittances", { quoteId: q.json.quoteId });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return { rec: rec.json, quote: q.json, remittance: created.json };
  };
  const fund = async (w: Wallet, reference: string) => {
    const intent = await f.world.call("POST", "/v2/payment-intents", w, { cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "PAYMENT_REQUEST", reference } });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    const set = parseQuoteSet((await f.world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, w, {})).json);
    const prepared = await f.world.prepare(w, intent.json.intentId, set.recommendation.quoteId!);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, w.address as never);
    assert.equal((await f.world.submit(w, intent.json.intentId, view.preparedTransactionId, await f.world.sign(w, view.transaction))).status, 202);
    await reconcileOnce(f.world.ctx);
    f.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(f.world.ctx)).get(view.preparedTransactionId), "FINALIZED");
  };
  const payoutOf = async (remittanceId: string) => (await f.payoutRow(remittanceId))[0];
  return { f, sender, call, recipient, quote, remit, fund, payoutOf };
}

describe("v2 INR personal remittance (Phase I, migration 026; offline fake)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_inr_${randomBytes(6).toString("hex")}`;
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

  it("quote arithmetic is exact integers: conversion + protection + fee cap = total = what the sender pays", () => {
    const rate = parseRate("84.7241778352")!;
    const r = inrQuoteTerms(10_000n, { rate, sellCents: 119n }, { maxMoveBps: 150, providerFeeCapCents: 25n });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.terms.conversionCents, 119n);
    assert.equal(r.terms.rateProtectionCents, 2n, "ceil(119 * 150 / 10000)");
    assert.equal(r.terms.debitMaxCents, 146n);
    assert.equal(r.terms.collectionAtomic, 1_460_000n);
    // A provider indication that does not convert back to the INR amount within a cent is refused.
    assert.deepEqual(inrQuoteTerms(10_000n, { rate, sellCents: 125n }, { maxMoveBps: 150, providerFeeCapCents: 25n }), { ok: false, reason: "INDICATIVE_FX_INCONSISTENT" });
    assert.deepEqual(inrQuoteTerms(99n, { rate, sellCents: 1n }, { maxMoveBps: 150, providerFeeCapCents: 25n }), { ok: false, reason: "INR_AMOUNT_OUT_OF_RANGE" });
  });

  it("registers an Indian bank recipient (IFSC) through the provider registration, storing last four digits only", async () => {
    const w = await inrWorld();
    const bad = await w.recipient(w.sender, { ...RECIPIENT, bank: { ifsc: "HDFC1234", accountNumber: "50100012345678" } });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    assert.equal(bad.json.error.field, "bank.ifsc");
    const ok = await w.recipient();
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.country, "IN");
    assert.equal(ok.json.deliveryMethod, "in_ach_bank");
    assert.equal(ok.json.accountLast4, "5678");
    const row = (await pool.query(`SELECT * FROM v2_remittance_recipients WHERE recipient_id = $1`, [ok.json.recipientId])).rows[0];
    for (const secret of ["50100012345678", "HDFC0001234"]) assert.ok(!JSON.stringify(row).includes(secret), "bank identifiers are never stored");
  });

  it("offers an executable INR quote with the full breakdown only when enabled", async () => {
    const off = await inrWorld({ inr: false });
    const rec = await off.recipient();
    const q = await off.quote(off.sender, rec.json.recipientId, "10000");
    assert.equal(q.json.executable, false);
    assert.equal(q.json.quoteId, null);
    assert.ok(q.json.blockedReasons.includes("INR_REMITTANCE_DISABLED"));

    const on = await inrWorld();
    const rec2 = await on.recipient();
    const quote = await on.quote(on.sender, rec2.json.recipientId, "10000");
    assert.equal(quote.json.kind, "INR_FX_BOUNDED_USD_DEBIT");
    assert.equal(quote.json.recipientAmount.currency, "INR");
    assert.equal(quote.json.recipientAmount.minor, "10000");
    const inr = quote.json.inr;
    assert.equal(BigInt(inr.conversionMinor) + BigInt(inr.rateProtectionMinor) + BigInt(inr.providerFeeMaxMinor), BigInt(inr.totalMinor));
    assert.equal(quote.json.collectionUsdcAtomic, (BigInt(inr.totalMinor) * 10_000n).toString());
    assert.equal(inr.residualPolicy, "RETURNED_TO_CUSTOMER");
    assert.ok(quote.json.expiresAt !== null);
    // Configurable amounts: the smallest and a mid amount quote; one whose total exceeds the Sandbox payout cap does not.
    assert.equal((await on.quote(on.sender, rec2.json.recipientId, "100")).json.executable, true);
    assert.equal((await on.quote(on.sender, rec2.json.recipientId, "25050")).json.executable, true);
    const tooBig = await on.quote(on.sender, rec2.json.recipientId, "45000");
    assert.equal(tooBig.json.executable, false);
    assert.ok(tooBig.json.blockedReasons.includes("ABOVE_SANDBOX_PAYOUT_LIMIT"), JSON.stringify(tooBig.json.blockedReasons));
    assert.ok((await on.quote(on.sender, rec2.json.recipientId, "99")).json.blockedReasons.includes("INR_AMOUNT_OUT_OF_RANGE"));
  });

  it("pays exactly the INR amount, confirms FX once within bounds, debits at most what was authorized, and reconciles", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const before = w.f.rapyd.availableCents;
    const { quote, remittance } = await w.remit("10000");
    assert.equal(remittance.recipientAmount.currency, "INR");
    assert.equal(remittance.recipientAmount.minor, "10000");
    assert.equal(remittance.amount.minor, quote.inr.totalMinor, "the sender pays the authorized total");
    await w.fund(w.sender, remittance.reference);
    for (let i = 0; i < 4; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "SANDBOX_COMPLETED", payout.review_reason);
    assert.equal(payout.payout_currency, "INR");
    assert.equal(payout.payout_minor, "10000");
    assert.equal(payout.amount_cents, quote.inr.totalMinor, "reserved and authorized: the maximum USD debit");
    assert.equal(payout.request_body.payout_currency, "INR");
    assert.equal(payout.request_body.payout_amount, "100.00");
    assert.equal(payout.request_body.confirm_automatically, false);
    assert.equal(payout.request_body.payout_method_type, "in_ach_bank");
    assert.equal(payout.submit_count, 1);
    assert.equal(payout.confirm_count, 1);
    assert.ok(BigInt(payout.confirmed_debit_cents) <= BigInt(payout.amount_cents));
    assert.equal(w.f.rapyd.creates, 1);
    assert.equal(w.f.rapyd.confirms, 1);
    assert.equal(w.f.rapyd.completes, 1);
    assert.equal(before - w.f.rapyd.availableCents, BigInt(payout.confirmed_debit_cents), "the wallet is debited exactly the confirmed debit");
    const provider = w.f.rapyd.onlyPayout();
    assert.equal(provider.paid_amount, 100, "the recipient is paid exactly INR 100.00");
    assert.deepEqual((await w.f.usdReservations(remittance.remittanceId)).map((x: { state: string }) => x.state), ["SETTLED"]);
    const receipt = (await pool.query(`SELECT * FROM v2_settlement_receipts WHERE payout_id = $1`, [payout.payout_id])).rows[0];
    assert.equal(receipt.payout_currency, "INR");
    assert.equal(receipt.payout_minor, "10000");
    assert.equal(receipt.usd_debit_cents, payout.confirmed_debit_cents);
    assert.equal(receipt.delivery_claim, "SIMULATED_NO_BANK_CREDIT");
    const view = await w.call(w.sender, "GET", `/v2/remittances/${remittance.remittanceId}`);
    assert.equal(view.json.state, "PROVIDER_REPORTED_COMPLETION_SANDBOX");
    assert.equal(view.json.inr.totalMinor ?? quote.inr.totalMinor, quote.inr.totalMinor);
  });

  it("never confirms when the provider rate moved beyond the bound: no debit, review", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.rapyd.inrPayoutRate = w.f.rapyd.inrRate * 0.97;
    const before = w.f.rapyd.availableCents;
    for (let i = 0; i < 4; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "INR_FX_RATE_MOVED");
    assert.equal(w.f.rapyd.confirms, 0);
    assert.equal(w.f.rapyd.availableCents, before, "an unconfirmed payout debits nothing");
    assert.equal(payout.confirmed_debit_cents, null);
    // The provider later expires the unconfirmed payout. The review is sticky: the status update alone changes nothing.
    w.f.rapyd.setStatus(w.f.rapyd.onlyPayout().id, "Expired");
    await settleOnce(w.f.world.ctx);
    const still = await w.payoutOf(remittance.remittanceId);
    assert.equal(still.state, "RECONCILIATION_REQUIRED");
    assert.equal(still.provider_status, "Expired", "the read is recorded as evidence");
    assert.deepEqual((await w.f.usdReservations(remittance.remittanceId)).map((x: { state: string }) => x.state), ["ACTIVE"]);
    // A failed status alone is not refund eligibility: without the operator's wallet-ledger evidence the review stays.
    assert.deepEqual(await resolveReviewAsFailed(w.f.world.ctx, still.payout_id, { operator: "owner", approval: "test", ledgerEvidence: "" }),
      { outcome: "REFUSED", reason: "LEDGER_EVIDENCE_REQUIRED" });
    assert.equal((await w.payoutOf(remittance.remittanceId)).state, "RECONCILIATION_REQUIRED");
    // Explicit operator reconciliation: a verified, never-confirmed failure releases the USD reservation; nothing moved.
    assert.deepEqual(await resolveReviewAsFailed(w.f.world.ctx, still.payout_id, { operator: "owner", approval: "test", ledgerEvidence: "wallet ledger read: no debit" }), { outcome: "RESOLVED_FAILED" });
    const failed = await w.payoutOf(remittance.remittanceId);
    assert.equal(failed.state, "PAYOUT_FAILED");
    assert.deepEqual((await w.f.usdReservations(remittance.remittanceId)).map((x: { state: string }) => x.state), ["RELEASED"]);
    assert.equal(w.f.rapyd.availableCents, before);
  });

  it("fails closed until the INR sender is configured and the unconfirmed-FX flow is qualified (R1)", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const rec = await w.recipient();
    w.f.config.inr = { ...w.f.config.inr!, confirmationQualified: false };
    const q = await w.quote(w.sender, rec.json.recipientId, "10000");
    assert.equal(q.json.executable, false);
    assert.ok(q.json.blockedReasons.includes("INR_FX_CONFIRMATION_UNQUALIFIED"), JSON.stringify(q.json.blockedReasons));
    w.f.config.inr = { ...w.f.config.inr!, confirmationQualified: true, senderId: null };
    const q2 = await w.quote(w.sender, rec.json.recipientId, "10000");
    assert.ok(q2.json.blockedReasons.includes("INR_SENDER_NOT_CONFIGURED"));
    const features = await w.call(w.sender, "GET", "/v2/features");
    assert.equal(features.json.remittance.inrSandbox, false);
  });

  it("refuses to send through a sender whose purpose code is not inward_remittance", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.rapyd.inrSenderPurpose = "salary";
    await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(payout.review_reason, "INR_SENDER_PURPOSE_INVALID");
    assert.equal(w.f.rapyd.creates, 0);
  });

  it("never confirms a provider fee above the cap", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.rapyd.inrFeeCents = 30;
    for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(payout.review_reason, "INR_FX_FEE_ABOVE_CAP");
    assert.equal(w.f.rapyd.confirms, 0);
  });

  it("confirms a small, in-bound rate movement and records the higher actual debit (still within the maximum)", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { quote, remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.rapyd.inrPayoutRate = w.f.rapyd.inrRate * 0.99;
    for (let i = 0; i < 4; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "SANDBOX_COMPLETED", payout.review_reason);
    assert.ok(BigInt(payout.confirmed_debit_cents) > BigInt(quote.inr.conversionMinor));
    assert.ok(BigInt(payout.confirmed_debit_cents) <= BigInt(quote.inr.totalMinor));
  });

  it("is idempotent: concurrent workers and a lost confirmation answer still mean one create and one confirmation", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.rapyd.confirmMode = "lost";
    await Promise.all([settleOnce(w.f.world.ctx), settleOnce(w.f.world.ctx), settleOnce(w.f.world.ctx)]);
    for (let i = 0; i < 3; i++) await Promise.all([settleOnce(w.f.world.ctx), settleOnce(w.f.world.ctx)]);
    w.f.rapyd.confirmMode = "ok";
    for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(w.f.rapyd.creates, 1);
    assert.equal(w.f.rapyd.confirms, 1, "a lost confirmation answer is never resent");
    assert.equal(payout.state, "SANDBOX_COMPLETED", payout.review_reason);
  });

  it("an authentication refusal of the confirmation is never resent and debits nothing", async () => {
    const w = await inrWorld({ execution: true, completion: true });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    const before = w.f.rapyd.availableCents;
    w.f.rapyd.confirmMode = "authentication";
    for (let i = 0; i < 4; i++) await Promise.all([settleOnce(w.f.world.ctx), settleOnce(w.f.world.ctx)]);
    w.f.rapyd.confirmMode = "ok";
    for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
    const payout = await w.payoutOf(remittance.remittanceId);
    assert.equal(w.f.rapyd.creates, 1);
    assert.equal(w.f.rapyd.confirms, 1, "a refused confirmation is never sent again");
    assert.equal(payout.confirm_count, 1);
    assert.equal(w.f.rapyd.availableCents, before, "nothing debited");
    assert.notEqual(payout.state, "SANDBOX_COMPLETED");
  });

  describe("Rapyd Sandbox lifecycle: an unconfirmed payout is not served by id or by reference", () => {
    /** Creates and funds a remittance, runs one pass (the create), and returns it still unconfirmed. */
    async function created(w: Awaited<ReturnType<typeof inrWorld>>) {
      w.f.rapyd.sandboxLifecycle = true;
      const { quote, remittance } = await w.remit("10000");
      await w.fund(w.sender, remittance.reference);
      await settleOnce(w.f.world.ctx);
      let payout = await w.payoutOf(remittance.remittanceId);
      for (let i = 0; i < 3 && payout.provider_payout_id === null; i++) { await settleOnce(w.f.world.ctx); payout = await w.payoutOf(remittance.remittanceId); }
      return { quote, remittance, payout };
    }
    const refunds = async (payoutId: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM v2_customer_refunds WHERE payout_id = $1`, [payoutId])).rows[0].n);

    it("confirms once from the recorded create response, then reconciles the readable record and completes exactly", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const before = w.f.rapyd.availableCents;
      const { remittance } = await created(w);
      for (let i = 0; i < 5; i++) await settleOnce(w.f.world.ctx);
      const payout = await w.payoutOf(remittance.remittanceId);
      assert.equal(payout.state, "SANDBOX_COMPLETED", payout.review_reason);
      assert.equal(w.f.rapyd.creates, 1);
      assert.equal(w.f.rapyd.confirms, 1);
      assert.equal(payout.confirm_count, 1);
      assert.equal(before - w.f.rapyd.availableCents, BigInt(payout.confirmed_debit_cents), "debit reconciled exactly");
      assert.equal(payout.fx_terms.debitCents, payout.confirmed_debit_cents);
    });

    it("an unserved unconfirmed payout is not a lost payout: no review while waiting with execution off", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { remittance, payout } = await created(w);
      assert.equal(payout.provider_status, "Confirmation");
      w.f.world.ctx.settlement!.config.payoutExecution = false;
      for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(after.state, "PAYOUT_ACCEPTED");
      assert.equal(after.review_reason, null);
      assert.equal(w.f.rapyd.confirms, 0);
    });

    it("never confirms from a create response older than the confirmation window: review, no debit, no refund", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const before = w.f.rapyd.availableCents;
      const { remittance, payout } = await created(w);
      assert.equal(payout.confirm_count, 0);
      w.f.world.tick(61_000);
      for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(after.state, "RECONCILIATION_REQUIRED");
      assert.equal(after.review_reason, "INR_CONFIRMATION_WINDOW_ELAPSED");
      assert.equal(w.f.rapyd.confirms, 0);
      assert.equal(w.f.rapyd.availableCents, before);
      assert.equal(await refunds(after.payout_id), 0, "no automatic refund while the provider outcome is unresolved");
    });

    it("never confirms from altered evidence: a recorded record that no longer matches its digest is review", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { remittance, payout } = await created(w);
      await pool.query(`UPDATE v2_usd_payouts SET last_evidence = jsonb_set(last_evidence, '{record,sender_amount}', '0.5') WHERE payout_id = $1`, [payout.payout_id]);
      for (let i = 0; i < 2; i++) await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(after.state, "RECONCILIATION_REQUIRED");
      assert.equal(after.review_reason, "PROVIDER_LOST_PAYOUT");
      assert.equal(w.f.rapyd.confirms, 0);
    });

    it("a recorded create outside the authorized economics is never confirmed", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      w.f.rapyd.inrFeeCents = 30;
      const { remittance } = await created(w);
      for (let i = 0; i < 2; i++) await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(after.state, "RECONCILIATION_REQUIRED");
      assert.match(after.review_reason, /^INR_FX_/);
      assert.equal(w.f.rapyd.confirms, 0);
    });

    it("a lost confirmation answer is never resent; the confirmed record becomes readable and reconciles", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { remittance } = await created(w);
      w.f.rapyd.confirmMode = "lost";
      for (let i = 0; i < 3; i++) await Promise.all([settleOnce(w.f.world.ctx), settleOnce(w.f.world.ctx)]);
      w.f.rapyd.confirmMode = "ok";
      for (let i = 0; i < 4; i++) await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(w.f.rapyd.confirms, 1);
      assert.equal(after.state, "SANDBOX_COMPLETED", after.review_reason);
    });

    it("a crash after the fence (confirmation never answered, still unconfirmed) waits, then reviews; never resent", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { remittance, payout } = await created(w);
      // The fence committed (terms from the recorded create response) and the process died before the call was sent.
      await pool.query(`UPDATE v2_usd_payouts SET confirm_count = 1, confirm_requested_at = $2,
          fx_terms = jsonb_build_object('rate', last_evidence->'record'->>'fx_rate', 'senderCents', round((last_evidence->'record'->>'sender_amount')::numeric * 100)::text,
            'feeCents', '0', 'debitCents', round((last_evidence->'record'->>'ewallet_amount')::numeric * 100)::text),
          confirmed_debit_cents = round((last_evidence->'record'->>'ewallet_amount')::numeric * 100) WHERE payout_id = $1`,
        [payout.payout_id, w.f.world.clock]);
      await settleOnce(w.f.world.ctx);
      assert.equal((await w.payoutOf(remittance.remittanceId)).state, "PAYOUT_ACCEPTED");
      w.f.world.tick(w.f.world.ctx.settlement!.config.unresolvedAfterMs + 1);
      await settleOnce(w.f.world.ctx);
      const after = await w.payoutOf(remittance.remittanceId);
      assert.equal(after.state, "RECONCILIATION_REQUIRED");
      assert.equal(after.review_reason, "INR_CONFIRMATION_UNRESOLVED");
      assert.equal(w.f.rapyd.confirms, 0, "never sent after a crash past the fence");
      assert.equal(await refunds(after.payout_id), 0);
    });
  });

  it("holds INR payouts while payout execution is off (nothing sent)", async () => {
    const w = await inrWorld({ execution: false });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    await settleOnce(w.f.world.ctx);
    assert.equal((await w.payoutOf(remittance.remittanceId)).state, "PAYOUT_PENDING");
    assert.equal(w.f.rapyd.creates, 0);
  });

  it("the database refuses a debit above the authorized maximum, a second confirmation and an unconfirmed INR completion", async () => {
    const w = await inrWorld({ execution: true, completion: false });
    const { remittance } = await w.remit("10000");
    await w.fund(w.sender, remittance.reference);
    w.f.config.inr = { ...w.f.config.inr!, enabled: false };
    await settleOnce(w.f.world.ctx);
    const pending = await w.payoutOf(remittance.remittanceId);
    assert.equal(pending.state, "PAYOUT_PENDING", "INR off: held before any provider call");
    w.f.config.inr = { ...w.f.config.inr!, enabled: true };
    await settleOnce(w.f.world.ctx);
    const accepted = await w.payoutOf(remittance.remittanceId);
    assert.equal(accepted.state, "PAYOUT_ACCEPTED");
    const id = accepted.payout_id;
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET state = 'SANDBOX_COMPLETED', completed_at = now() WHERE payout_id = $1`, [id]), /v2_usd_payouts_inr_completion/);
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET confirm_count = 1, confirm_requested_at = now(), fx_terms = '{}', confirmed_debit_cents = amount_cents + 1 WHERE payout_id = $1`, [id]),
      /v2_usd_payouts_confirmed_debit/);
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET payout_minor = 20000 WHERE payout_id = $1`, [id]), /immutable/);
    await settleOnce(w.f.world.ctx);
    const confirmed = await w.payoutOf(remittance.remittanceId);
    assert.equal(confirmed.confirm_count, 1);
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET confirm_count = 2 WHERE payout_id = $1`, [id]), /confirm_count_check/);
    await assert.rejects(pool.query(`UPDATE v2_usd_payouts SET confirmed_debit_cents = 1 WHERE payout_id = $1`, [id]), /written once/);
  });

  it("USD payouts keep their terms; a provider debit above the USD amount is never accepted", async () => {
    const f = await createFiatWorld(pool, { execution: true, completion: true });
    const invoice = await f.invoice(300);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    await settleOnce(f.world.ctx);
    const payout = (await f.payoutRow(invoice.request.requestId))[0];
    assert.equal(payout.payout_currency, "USD");
    assert.equal(payout.payout_minor, null);
    assert.equal(payout.request_body.payout_currency, "USD");
    assert.ok(!("confirm_automatically" in payout.request_body), "the USD request body is unchanged");
    // The provider now reports a wallet debit above the amount (a fee): the payout needs review, never completion.
    const record = f.rapyd.onlyPayout();
    record.sender_amount = 3.05;
    record.ewallets[0]!.amount = 3.05;
    await settleOnce(f.world.ctx);
    const after = (await f.payoutRow(invoice.request.requestId))[0];
    assert.equal(after.state, "RECONCILIATION_REQUIRED");
    assert.equal(after.review_reason, "PROVIDER_RECORD_MISMATCH:SENDER_AMOUNT");
  });

  describe("customer refunds (migration 027): unused allowances and failed payouts are returned, never kept", () => {
    const refundOf = async (requestId: string) => (await pool.query(`SELECT * FROM v2_customer_refunds WHERE request_id = $1`, [requestId])).rows;
    const balance = async (w: Awaited<ReturnType<typeof inrWorld>>, owner: string) => w.f.world.ledger.tokens.get(await associatedTokenAccount(owner, USDC))!.amount;
    const signer = (w: Awaited<ReturnType<typeof inrWorld>>) => ({ address: w.f.collection, keyPair: w.f.collectionKey });
    const auth = (w: Awaited<ReturnType<typeof inrWorld>>, r: { refund_id: string; amount_atomic: string; destination_wallet: string }, over: Partial<{ amountAtomic: string; destinationWallet: string }> = {}) =>
      authorizeRefund(w.f.world.ctx, r.refund_id, { by: "owner", approval: "test approval", amountAtomic: r.amount_atomic, destinationWallet: r.destination_wallet, expiresInSeconds: 1800, ...over });

    it("owes the unused allowance to the original payer, exactly, once the provider debit is reconciled; then refunds it once", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { quote, remittance } = await w.remit("10000");
      await w.fund(w.sender, remittance.reference);
      w.f.world.ledger.setLamports(w.f.collection, 1_000_000n);
      for (let i = 0; i < 4; i++) await settleOnce(w.f.world.ctx);
      const payout = await w.payoutOf(remittance.remittanceId);
      assert.equal(payout.state, "SANDBOX_COMPLETED");
      const [refund] = await refundOf(remittance.remittanceId);
      const unused = BigInt(quote.inr.totalMinor) - BigInt(payout.confirmed_debit_cents);
      assert.ok(unused > 0n);
      assert.equal(refund.reason, "UNUSED_FX_ALLOWANCE");
      assert.equal(refund.amount_atomic, (unused * 10_000n).toString(), "exact convention arithmetic: unused cents x 10,000 atomic");
      assert.equal(refund.destination_wallet, w.sender.address, "the wallet that signed the payment");
      assert.equal(refund.state, "OWED");
      assert.equal(refund.basis.paybloFeeCents, "0");
      assert.equal(await recordRefundObligations(w.f.world.ctx), 0, "never a second obligation");
      const view = await w.call(w.sender, "GET", `/v2/remittances/${remittance.remittanceId}`);
      assert.equal(view.json.costs.maxCollectionMinor, quote.inr.totalMinor);
      assert.equal(view.json.costs.reconciledProviderDebitMinor, payout.confirmed_debit_cents);
      assert.equal(view.json.costs.finalCustomerCostMinor, payout.confirmed_debit_cents);
      assert.equal(view.json.costs.refundOwedMinor, unused.toString());
      assert.equal(view.json.refund.state, "OWED");

      // Never sent without an individual authorization whose terms match exactly, nor by any key but the collection wallet's.
      assert.equal((await executeRefund(w.f.world.ctx, refund.refund_id, signer(w), w.f.world.ledger)).reason, "STATE_OWED");
      await assert.rejects(auth(w, refund, { amountAtomic: (BigInt(refund.amount_atomic) + 1n).toString() }), /differs/);
      await assert.rejects(auth(w, refund, { destinationWallet: w.f.collection }), /differs/);
      await auth(w, refund);
      const other = await w.f.world.wallet(0n);
      assert.equal((await executeRefund(w.f.world.ctx, refund.refund_id, { address: other.address, keyPair: other.keyPair }, w.f.world.ledger)).reason, "SIGNER_NOT_COLLECTION_WALLET");

      // A landing that fails returns the refund to AUTHORIZED with the attempt recorded; the next attempt pays it once.
      const before = await balance(w, w.sender.address);
      w.f.world.ledger.failNextLanding = true;
      const failed = await executeRefund(w.f.world.ctx, refund.refund_id, signer(w), w.f.world.ledger);
      if (failed.outcome === "PENDING") { w.f.world.ledger.finalizeAll(); assert.equal((await reconcileRefund(w.f.world.ctx, refund.refund_id, w.f.world.ledger)).outcome, "RETURNED_UNRESOLVED"); }
      else assert.equal(failed.outcome, "RETURNED_UNRESOLVED");
      assert.equal((await refundOf(remittance.remittanceId))[0].state, "AUTHORIZED");
      const first = await executeRefund(w.f.world.ctx, refund.refund_id, signer(w), w.f.world.ledger);
      if (first.outcome === "PENDING") { w.f.world.ledger.finalizeAll(); await reconcileRefund(w.f.world.ctx, refund.refund_id, w.f.world.ledger); }
      const done = (await refundOf(remittance.remittanceId))[0];
      assert.equal(done.state, "FINALIZED");
      assert.equal(await balance(w, w.sender.address) - before, BigInt(refund.amount_atomic), "the payer received exactly the refund");
      const attempts = (await pool.query(`SELECT outcome FROM v2_customer_refund_attempts WHERE refund_id = $1 ORDER BY created_at`, [refund.refund_id])).rows.map((r) => r.outcome);
      assert.deepEqual(attempts, ["FAILED", "FINALIZED"]);
      assert.equal((await executeRefund(w.f.world.ctx, refund.refund_id, signer(w), w.f.world.ledger)).reason, "STATE_FINALIZED", "never twice");
      await assert.rejects(pool.query(`UPDATE v2_customer_refunds SET amount_atomic = amount_atomic + 1 WHERE refund_id = $1`, [refund.refund_id]), /immutable|final/);
      const after = await w.call(w.sender, "GET", `/v2/remittances/${remittance.remittanceId}`);
      assert.equal(after.json.refund.state, "FINALIZED");
      assert.equal(after.json.refund.signature, done.signature);
    });

    it("refunds the whole collection for a failed payout the provider never debited; owes nothing while the outcome is uncertain", async () => {
      const w = await inrWorld({ execution: true, completion: true });
      const { quote, remittance } = await w.remit("10000");
      await w.fund(w.sender, remittance.reference);
      w.f.rapyd.inrPayoutRate = w.f.rapyd.inrRate * 0.97;
      for (let i = 0; i < 3; i++) await settleOnce(w.f.world.ctx);
      assert.equal((await w.payoutOf(remittance.remittanceId)).state, "RECONCILIATION_REQUIRED");
      assert.deepEqual(await refundOf(remittance.remittanceId), [], "no refund while the provider outcome is open");
      w.f.rapyd.setStatus(w.f.rapyd.onlyPayout().id, "Expired");
      await settleOnce(w.f.world.ctx);
      assert.deepEqual(await refundOf(remittance.remittanceId), [], "a status update alone does not resolve the review");
      const payout = await w.payoutOf(remittance.remittanceId);
      assert.equal(payout.state, "RECONCILIATION_REQUIRED");
      assert.deepEqual(await resolveReviewAsFailed(w.f.world.ctx, payout.payout_id, { operator: "owner", approval: "test", ledgerEvidence: "wallet ledger read: no debit" }), { outcome: "RESOLVED_FAILED" });
      await settleOnce(w.f.world.ctx);
      const [refund] = await refundOf(remittance.remittanceId);
      assert.equal(refund.reason, "PAYOUT_FAILED");
      assert.equal(refund.amount_atomic, (BigInt(quote.inr.totalMinor) * 10_000n).toString());
      // The database refuses anything beyond the collection, whatever the code does.
      await assert.rejects(pool.query(`INSERT INTO v2_customer_refunds SELECT gen_random_uuid(), obligation_id, request_id, collection_receipt_id, payout_id, cluster, mint,
        source_wallet, source_token_account, destination_wallet, destination_token_account, 1, 'UNUSED_FX_ALLOWANCE', basis, basis_sha256, reference || 'x', 'OWED', now(), now()
        FROM v2_customer_refunds WHERE refund_id = $1`, [refund.refund_id]), /exceed|terminal|check/);
    });
  });
});
