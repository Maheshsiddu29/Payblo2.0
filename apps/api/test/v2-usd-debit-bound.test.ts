import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { createPool, runMigrations } from "../src/db.ts";
import { resolveReviewAsFailed, settleOnce } from "../src/v2/settlement/payouts.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";

/** PAY-07 hotfix: a USD payout whose provider record states a debit other than its amount never completes. Offline fake only. */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;
let pool: Pool;
let schema: string;

describe("v2 USD payout debit bound", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_debit_${randomBytes(6).toString("hex")}`;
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

  for (const [field, value] of [["sender_amount", 3.05], ["ewallet", 3.05]] as const) {
    it(`a provider ${field} above the amount sends the payout to review and no completion is requested`, async () => {
      const f = await createFiatWorld(pool, { execution: true, completion: false });
      const invoice = await f.invoice(300);
      await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
      await settleOnce(f.world.ctx);
      const record = f.rapyd.onlyPayout();
      if (field === "sender_amount") record.sender_amount = value; else record.ewallets[0]!.amount = value;
      f.config.sandboxCompletion = true;
      await settleOnce(f.world.ctx);
      const payout = (await f.payoutRow(invoice.request.requestId))[0];
      assert.equal(payout.state, "RECONCILIATION_REQUIRED");
      assert.equal(payout.review_reason, `PROVIDER_RECORD_MISMATCH:${field === "sender_amount" ? "SENDER_AMOUNT" : "WALLET_DEBIT"}`);
      assert.equal(f.rapyd.completes, 0, "the completion step is never sent");
    });
  }

  it("a provider record without sender_amount is a mismatch (fail closed), not agreement", async () => {
    const f = await createFiatWorld(pool, { execution: true, completion: false });
    const invoice = await f.invoice(250);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    await settleOnce(f.world.ctx);
    delete (f.rapyd.onlyPayout() as Partial<{ sender_amount: number }>).sender_amount;
    f.config.sandboxCompletion = true;
    await settleOnce(f.world.ctx);
    const payout = (await f.payoutRow(invoice.request.requestId))[0];
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "PROVIDER_RECORD_MISMATCH:SENDER_AMOUNT");
    assert.equal(f.rapyd.completes, 0);
  });

  it("a mismatch review is sticky: a later agreeing record never re-enables completion", async () => {
    const f = await createFiatWorld(pool, { execution: true, completion: false });
    const invoice = await f.invoice(300);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    await settleOnce(f.world.ctx);
    const record = f.rapyd.onlyPayout();
    record.sender_amount = 3.05;
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(invoice.request.requestId))[0].state, "RECONCILIATION_REQUIRED");
    record.sender_amount = 3;
    f.config.sandboxCompletion = true;
    for (let i = 0; i < 3; i++) await settleOnce(f.world.ctx);
    const payout = (await f.payoutRow(invoice.request.requestId))[0];
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "PROVIDER_RECORD_MISMATCH:SENDER_AMOUNT");
    assert.equal(f.rapyd.completes, 0);
  });

  it("any financial review is sticky: an unrecognised status review is not cleared by a later normal status or completion", async () => {
    const f = await createFiatWorld(pool, { execution: true, completion: false });
    const invoice = await f.invoice(300);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    await settleOnce(f.world.ctx);
    const record = f.rapyd.onlyPayout();
    record.status = "Mystery";
    await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(invoice.request.requestId))[0].state, "RECONCILIATION_REQUIRED");
    record.status = "Completed"; record.paid_amount = 3;
    f.config.sandboxCompletion = true;
    for (let i = 0; i < 3; i++) await settleOnce(f.world.ctx);
    const payout = (await f.payoutRow(invoice.request.requestId))[0];
    assert.equal(payout.state, "RECONCILIATION_REQUIRED");
    assert.equal(payout.review_reason, "UNRECOGNISED_PROVIDER_STATUS:Mystery");
    assert.equal(payout.provider_status, "Completed", "the later read is still recorded as evidence");
    assert.equal(f.rapyd.completes, 0);
    // The explicit resolution path never applies to a USD payout (the provider may have debited): it stays in review.
    assert.deepEqual(await resolveReviewAsFailed(f.world.ctx, payout.payout_id, { operator: "owner", approval: "test", ledgerEvidence: "wallet ledger read: no debit" }),
      { outcome: "REFUSED", reason: "POSSIBLE_PROVIDER_DEBIT" });
    assert.equal((await f.payoutRow(invoice.request.requestId))[0].state, "RECONCILIATION_REQUIRED");
  });

  it("an exact debit (amount, no fee) completes as before", async () => {
    const f = await createFiatWorld(pool, { execution: true, completion: true });
    const invoice = await f.invoice(200);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    for (let i = 0; i < 3; i++) await settleOnce(f.world.ctx);
    assert.equal((await f.payoutRow(invoice.request.requestId))[0].state, "SANDBOX_COMPLETED");
  });
});
