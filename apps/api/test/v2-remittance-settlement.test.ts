import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parsePreparedTransactionView, parseQuoteSet } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { advancePayout, settleOnce } from "../src/v2/settlement/payouts.ts";
import { DEFAULT_CONVERSION_CONFIG } from "../src/v2/conversion.ts";
import type { SmartFundingConfig } from "../src/v2/smart-funding.ts";
import { WSOL_MINT } from "../src/v2/solana/conversion-tx.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { USDC } from "./v2/world.ts";
import type { Wallet } from "./v2/world.ts";

/**
 * M6.1-B: payouts to a sender-owned, provider-verified remittance recipient through the ONE existing settlement engine
 * (same request, intent, D1 submit, finalized receipt, reservation, payout row, fence, reconciliation). PostgreSQL, the
 * in-memory ledger and the in-memory Rapyd Sandbox; no network, no real or sandbox provider call.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the remittance settlement suite cannot run" : false;
let pool: Pool;
let schema: string;

const RECIPIENT = { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", displayName: "Mum's checking",
  holder: { firstName: "Asha", lastName: "Rao" }, bank: { routingNumber: "011000015", accountNumber: "000987654321" } };

async function remittanceWorld(options: { remittance?: boolean; execution?: boolean; completion?: boolean } = {}) {
  const f = await createFiatWorld(pool, { remittance: options.remittance ?? true, execution: options.execution, completion: options.completion });
  const sender = await f.world.wallet(10_000_000n);
  const call = (w: Wallet, method: "GET" | "POST", url: string, body?: unknown, key: string | null = randomUUID()) => f.world.call(method, url, w, body, method === "GET" ? null : key);
  const recipient = async (w: Wallet = sender) => {
    const r = await call(w, "POST", "/v2/remittance/recipients", RECIPIENT);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as { recipientId: string; version: number };
  };
  const quote = (w: Wallet, recipientId: string, minor = "300", country = "US", currency = "USD") =>
    call(w, "POST", "/v2/remittance/quotes", { country, currency, recipientMinor: minor, recipientId }, null);
  const create = (w: Wallet, quoteId: string, key: string = randomUUID()) => call(w, "POST", "/v2/remittances", { quoteId }, key);
  /** Recipient → executable quote → remittance. */
  const remit = async (w: Wallet = sender, minor = "300") => {
    const rec = await recipient(w);
    const q = await quote(w, rec.recipientId, minor);
    assert.equal(q.status, 200, JSON.stringify(q.json));
    assert.equal(q.json.executable, true, JSON.stringify(q.json));
    const created = await create(w, q.json.quoteId);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return { rec, quoteId: q.json.quoteId as string, remittance: created.json as { remittanceId: string; reference: string; state: string } };
  };
  /** The sender funds the remittance through the existing intent flow and the collection reaches finality. */
  const fund = async (w: Wallet, reference: string) => {
    const intent = await f.world.call("POST", "/v2/payment-intents", w, { cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "PAYMENT_REQUEST", reference } });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    const quotes = await f.world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, w, {});
    const set = parseQuoteSet(quotes.json);
    const prepared = await f.world.prepare(w, intent.json.intentId, set.recommendation.quoteId!);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, w.address as never);
    assert.equal((await f.world.submit(w, intent.json.intentId, view.preparedTransactionId, await f.world.sign(w, view.transaction))).status, 202);
    await reconcileOnce(f.world.ctx);
    f.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(f.world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    return { intentId: intent.json.intentId as string };
  };
  const payoutOf = async (remittanceId: string) => (await f.payoutRow(remittanceId))[0];
  return { f, sender, call, recipient, quote, create, remit, fund, payoutOf };
}

describe("v2 remittance settlement to saved recipients (M6.1-B)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6rs_${randomBytes(6).toString("hex")}`;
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

  it("pays the recipient's provider beneficiary through the existing engine: one create, completion, accounting closed", async () => {
    const r = await remittanceWorld({ execution: true, completion: true });
    const { rec, remittance } = await r.remit();
    assert.equal(remittance.state, "QUOTE_AVAILABLE");
    await r.fund(r.sender, remittance.reference);
    await settleOnce(r.f.world.ctx);
    await settleOnce(r.f.world.ctx);
    const payout = await r.payoutOf(remittance.remittanceId);
    const providerId = (await pool.query(`SELECT provider_beneficiary_id FROM v2_remittance_recipients WHERE recipient_id = $1`, [rec.recipientId])).rows[0].provider_beneficiary_id;
    assert.equal(payout.provider_beneficiary_id, providerId, "the frozen recipient beneficiary, not the merchant one");
    assert.notEqual(payout.provider_beneficiary_id, r.f.rapyd.beneficiaryId);
    assert.equal(payout.request_body.beneficiary, providerId);
    assert.equal(payout.request_body.beneficiary_entity_type, "individual");
    assert.equal(payout.state, "SANDBOX_COMPLETED");
    assert.equal(r.f.rapyd.creates, 1);
    assert.deepEqual((await r.f.usdReservations(remittance.remittanceId)).map((x) => x.state), ["SETTLED"]);
    const view = await r.call(r.sender, "GET", `/v2/remittances/${remittance.remittanceId}`);
    assert.equal(view.json.state, "PROVIDER_REPORTED_COMPLETION_SANDBOX");
    assert.equal(view.json.settlement.simulated, true);
    assert.equal(view.json.recipient.accountLast4, "4321");
    const list = await r.call(r.sender, "GET", "/v2/remittances");
    assert.deepEqual(list.json.items.map((i: { remittanceId: string }) => i.remittanceId), [remittance.remittanceId]);
    // The public status of the request carries no recipient detail.
    const status = await r.f.world.call("GET", `/v2/payment-requests/by-reference/${remittance.reference}/status`, null, undefined, null);
    for (const secret of ["4321", "Asha", "Mum", providerId]) assert.ok(!JSON.stringify(status.json).includes(secret), `public status leaks ${secret}`);
  });

  it("is off unless remittance payouts are enabled: no executable quote, no remittance, and an existing one is only held", async () => {
    const off = await remittanceWorld({ remittance: false });
    const rec = await off.recipient();
    const q = await off.quote(off.sender, rec.recipientId);
    assert.equal(q.json.executable, false);
    assert.equal(q.json.quoteId, null);
    assert.ok(q.json.blockedReasons.includes("REMITTANCE_PAYOUTS_DISABLED"));
    const features = await off.call(off.sender, "GET", "/v2/features");
    assert.equal(features.json.remittance.sandboxPayoutsToRecipients, false);
    // Switched off after funding: recorded, then HELD; nothing sent.
    const on = await remittanceWorld({ execution: true });
    const { remittance } = await on.remit();
    await on.fund(on.sender, remittance.reference);
    on.f.config.remittancePayouts = false;
    await settleOnce(on.f.world.ctx);
    const payout = await on.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "PAYOUT_PENDING");
    assert.equal(on.f.rapyd.creates, 0);
    // Merchant payouts are unaffected by the remittance switch.
    const invoice = await on.f.invoice(450);
    await on.f.payFinal(await on.f.world.wallet(10_000_000n), invoice.request.reference);
    await settleOnce(on.f.world.ctx);
    const merchantPayout = await on.payoutOf(invoice.request.requestId);
    assert.equal(merchantPayout.provider_beneficiary_id, on.f.rapyd.beneficiaryId);
    assert.equal(merchantPayout.request_body.beneficiary_entity_type, "company");
    assert.equal(merchantPayout.state, "PAYOUT_ACCEPTED");
  });

  it("enforces ownership at every step: recipient, quote, remittance, funding", async () => {
    const r = await remittanceWorld();
    const { rec, remittance } = await r.remit();
    const stranger = await r.f.world.wallet(10_000_000n);
    assert.equal((await r.quote(stranger, rec.recipientId)).status, 404);
    const myQuote = await r.quote(r.sender, rec.recipientId);
    assert.equal((await r.create(stranger, myQuote.json.quoteId)).status, 404);
    assert.equal((await r.call(stranger, "GET", `/v2/remittances/${remittance.remittanceId}`)).status, 404);
    assert.deepEqual((await r.call(stranger, "GET", "/v2/remittances")).json.items, []);
    const foreign = await r.f.world.call("POST", "/v2/payment-intents", stranger, { cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "PAYMENT_REQUEST", reference: remittance.reference } });
    assert.equal(parseApiErrorBody(foreign.json).code, "RECIPIENT_INVALID", "only the sender funds a remittance");
    const asMerchant = await r.f.world.call("POST", "/v2/payment-intents", r.sender, { cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: remittance.reference } });
    assert.equal(parseApiErrorBody(asMerchant.json).code, "RECIPIENT_INVALID", "a remittance is never paid as a merchant invoice");
    const invoice = await r.f.invoice(100);
    const remitToInvoice = await r.f.world.call("POST", "/v2/payment-intents", r.sender, { cluster: "solana-devnet", kind: "REMITTANCE", recipient: { type: "PAYMENT_REQUEST", reference: invoice.request.reference } });
    assert.equal(parseApiErrorBody(remitToInvoice.json).code, "FIAT_PAYOUT_DISABLED", "a REMITTANCE intent pays no other request");
  });

  it("freezes the destination at authorization: a rename afterwards changes nothing paid; a change before creation needs a new quote", async () => {
    const r = await remittanceWorld({ execution: true });
    const { rec, remittance } = await r.remit();
    const renamed = await r.call(r.sender, "POST", `/v2/remittance/recipients/${rec.recipientId}/update`, { displayName: "Someone else", expectedVersion: 1 });
    assert.equal(renamed.status, 200);
    await r.fund(r.sender, remittance.reference);
    await settleOnce(r.f.world.ctx);
    const payout = await r.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "PAYOUT_ACCEPTED", "a display-name change is not a payment term");
    assert.equal((await r.call(r.sender, "GET", `/v2/remittances/${remittance.remittanceId}`)).json.recipient.displayName, "Mum's checking", "the authorized snapshot");
    // Changed between quote and creation: refused.
    const q = await r.quote(r.sender, rec.recipientId);
    await r.call(r.sender, "POST", `/v2/remittance/recipients/${rec.recipientId}/update`, { displayName: "Again", expectedVersion: 2 });
    const stale = await r.create(r.sender, q.json.quoteId);
    assert.equal(stale.status, 409);
    assert.equal(parseApiErrorBody(stale.json).code, "INVALID_STATE");
    await assert.rejects(pool.query(`UPDATE v2_settlement_obligations SET terms = '{}'::jsonb WHERE request_id = $1`, [remittance.remittanceId]), /immutable/);
  });

  it("fails closed on a recipient revoked after authorization: review, nothing sent, USD still reserved", async () => {
    const r = await remittanceWorld({ execution: true });
    const { rec, remittance } = await r.remit();
    await r.fund(r.sender, remittance.reference);
    await r.call(r.sender, "POST", `/v2/remittance/recipients/${rec.recipientId}/revoke`, {});
    await settleOnce(r.f.world.ctx);
    const payout = await r.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "RECIPIENT_REVOKED_AFTER_AUTHORIZATION");
    assert.equal(r.f.rapyd.creates, 0);
    assert.deepEqual((await r.f.usdReservations(remittance.remittanceId)).map((x) => x.state), ["ACTIVE"]);
    // Revoked before creation: no quote, no remittance.
    const fresh = await r.recipient();
    const q = await r.quote(r.sender, fresh.recipientId);
    await r.call(r.sender, "POST", `/v2/remittance/recipients/${fresh.recipientId}/revoke`, {});
    assert.equal((await r.create(r.sender, q.json.quoteId)).status, 409);
    assert.equal((await r.quote(r.sender, fresh.recipientId)).status, 409);
  });

  it("refuses to send when the provider's record of the beneficiary no longer matches what was authorized", async () => {
    const r = await remittanceWorld({ execution: true });
    const { rec, remittance } = await r.remit();
    await r.fund(r.sender, remittance.reference);
    const providerId = (await pool.query(`SELECT provider_beneficiary_id FROM v2_remittance_recipients WHERE recipient_id = $1`, [rec.recipientId])).rows[0].provider_beneficiary_id;
    r.f.rapyd.beneficiaries.modify(providerId, { country: "CA" });
    await settleOnce(r.f.world.ctx);
    const payout = await r.payoutOf(remittance.remittanceId);
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "RECIPIENT_PROVIDER_MISMATCH");
    assert.equal(r.f.rapyd.creates, 0);
    // The provider id itself can never be swapped on the recipient (020 trigger) or the obligation (015 trigger).
    await assert.rejects(pool.query(`UPDATE v2_remittance_recipients SET provider_beneficiary_id = $2 WHERE recipient_id = $1`,
      [rec.recipientId, `beneficiary_${randomBytes(16).toString("hex")}`]), /immutable/);
  });

  it("supports only the qualified corridor and amount, and only verified recipients", async () => {
    const r = await remittanceWorld();
    const rec = await r.recipient();
    assert.equal((await r.quote(r.sender, rec.recipientId, "300", "IN", "INR")).status, 400);
    const above = await r.quote(r.sender, rec.recipientId, "451");
    assert.equal(above.json.executable, false);
    assert.ok(above.json.blockedReasons.includes("ABOVE_SANDBOX_PAYOUT_LIMIT"));
    await pool.query(`ALTER TABLE v2_remittance_recipients DISABLE TRIGGER v2_remittance_recipient_guard`);
    try {
      await pool.query(`UPDATE v2_remittance_recipients SET verification_state = 'REJECTED', provider_beneficiary_id = NULL, verified_at = NULL WHERE recipient_id = $1`, [rec.recipientId]);
    } finally {
      await pool.query(`ALTER TABLE v2_remittance_recipients ENABLE TRIGGER v2_remittance_recipient_guard`);
    }
    const unverified = await r.quote(r.sender, rec.recipientId);
    assert.equal(unverified.json.executable, false);
    assert.ok(unverified.json.blockedReasons.includes("RECIPIENT_NOT_VERIFIED"));
  });

  it("binds a quote once: expired → 410, reused → 409, simultaneous creations → one remittance", async () => {
    const r = await remittanceWorld();
    const rec = await r.recipient();
    const q1 = await r.quote(r.sender, rec.recipientId);
    r.f.world.tick(121_000);
    const expired = await r.create(r.sender, q1.json.quoteId);
    assert.equal(expired.status, 410);
    assert.equal(parseApiErrorBody(expired.json).code, "QUOTE_EXPIRED");
    const q2 = await r.quote(r.sender, rec.recipientId);
    const results = await Promise.all([r.create(r.sender, q2.json.quoteId), r.create(r.sender, q2.json.quoteId), r.create(r.sender, q2.json.quoteId)]);
    assert.equal(results.filter((x) => x.status === 201).length, 1, JSON.stringify(results.map((x) => [x.status, x.json?.error?.code])));
    for (const x of results.filter((y) => y.status !== 201)) assert.ok(["INVALID_STATE", "IDEMPOTENCY_IN_PROGRESS"].includes(parseApiErrorBody(x.json).code));
    assert.equal((await r.create(r.sender, q2.json.quoteId)).status, 409, "a used quote is never bound again");
    const n = await pool.query(`SELECT count(*)::int AS n FROM v2_settlement_obligations WHERE remittance_quote_id = $1`, [q2.json.quoteId]);
    assert.equal(n.rows[0].n, 1);
  });

  it("sends one payout for one remittance under duplicate workers and repeated passes", async () => {
    const r = await remittanceWorld({ execution: true });
    const { remittance } = await r.remit();
    await r.fund(r.sender, remittance.reference);
    await Promise.all([settleOnce(r.f.world.ctx), settleOnce(r.f.world.ctx)]);
    const payout = await r.payoutOf(remittance.remittanceId);
    await Promise.all([advancePayout(r.f.world.ctx, payout.payout_id), advancePayout(r.f.world.ctx, payout.payout_id)]);
    await settleOnce(r.f.world.ctx);
    assert.equal((await r.f.payoutRow(remittance.remittanceId)).length, 1);
    assert.equal(r.f.rapyd.creates, 1);
  });
  it("never shows recipient details to the funding advisor (JEV) while the sender funds a remittance", async () => {
    const r = await remittanceWorld();
    const seen: string[] = [];
    r.f.world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: true };
    r.f.world.ctx.jupiter = new FakeJupiter(r.f.world.ledger);
    (r.f.world.ctx as { smartFunding?: SmartFundingConfig }).smartFunding = {
      enabled: true, maxCostPremiumBps: 50n, jev: { enabled: true, apiKey: "test-key", model: "jev-test", timeoutMs: 2_000, endpoint: "https://jev.invalid/v1/systemone" },
      transport: async (request) => {
        seen.push(request.body);
        const body = JSON.parse(request.body);
        const ids = Object.keys(body.questions.funding.criteria);
        return { status: 200, body: JSON.stringify({ model: "jev-test", usage: { input_tokens: 1, output_tokens: 1 },
          answers: { funding: { type: "choice", choice: "ABSTAIN", confidence: 0.9, probabilities: Object.fromEntries(ids.map((id) => [id, id === "ABSTAIN" ? 0.9 : 0.1 / ids.length])) } } }) };
      },
    };
    const sender = await r.f.world.wallet(10_000_000n, 2_000_000_000n);
    const { rec, remittance } = await r.remit(sender);
    const intent = await r.f.world.call("POST", "/v2/payment-intents", sender, { cluster: "solana-devnet", kind: "REMITTANCE",
      recipient: { type: "PAYMENT_REQUEST", reference: remittance.reference }, fundingPreferences: { eligibleFundingMints: [USDC, WSOL_MINT], allowConversion: true, maxSlippageBps: 50 } });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    const quotes = await r.f.world.call("POST", `/v2/payment-intents/${intent.json.intentId}/quotes`, sender, {});
    assert.equal(quotes.status, 200, JSON.stringify(quotes.json));
    assert.ok(seen.length >= 1, "the advisor was consulted (two funding options)");
    const providerId = (await pool.query(`SELECT provider_beneficiary_id FROM v2_remittance_recipients WHERE recipient_id = $1`, [rec.recipientId])).rows[0].provider_beneficiary_id;
    for (const body of seen) {
      for (const secret of [rec.recipientId, providerId, "4321", "Asha", "Rao", "Mum", "011000015", "000987654321"]) {
        assert.ok(!body.includes(secret), `the advisor saw ${secret.slice(0, 6)}…`);
      }
    }
  });
});
