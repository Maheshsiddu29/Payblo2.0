import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import { encodeBase58, parseApiErrorBody, parseMerchantReconciliation, parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { classifyObservedTransfer, scanObservedTransfers } from "../src/v2/observed.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { buildPaymentTransaction } from "../src/v2/solana/payment-tx.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * Detection of transfers made outside the checkout that carry a request's
 * reference. They are recorded and classified; none ever marks a request paid.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the observed-transfer suite cannot run" : false;

let pool: Pool;
let schema: string;

/**
 * Sends a transfer from a wallet directly on the ledger, as another wallet
 * app would, with the given references, and finalizes it.
 *
 * Inputs:
 *   world - Test world.
 *   from - Sending wallet (pays its own fee).
 *   destination - Token account credited.
 *   amount - Atomic amount.
 *   references - References appended to the transfer.
 *
 * Returns:
 *   The signature.
 *
 * Errors: Ledger errors.
 */
async function sendOutside(world: World, from: Wallet, destination: string, amount: bigint, references: string[]): Promise<string> {
  const blockhash = await world.ledger.getLatestBlockhash();
  const built = buildPaymentTransaction({
    feePayer: from.address, customer: from.address, customerTokenAccount: await associatedTokenAccount(from.address, USDC),
    recipientTokenAccount: destination, mint: USDC, decimals: 6, amount, references,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 0n,
  });
  const signed = await partiallySignTransaction([from.keyPair], getTransactionDecoder().decode(built.unsignedWire));
  const signature = await world.ledger.land(new Uint8Array(getTransactionEncoder().encode(signed)));
  world.ledger.finalize(signature);
  return signature;
}

describe("v2 transfers outside the checkout", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_obs_${randomBytes(6).toString("hex")}`;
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
  let merchant: Wallet;
  let outsider: Wallet;
  beforeEach(async () => {
    world = await new World(pool).init();
    merchant = await world.wallet(0n);
    outsider = await world.wallet(50_000_000n, 1_000_000n);
  });

  const reconciliation = async (requestId: string) =>
    parseMerchantReconciliation((await world.call("GET", `/v2/payment-requests/${requestId}/reconciliation`, merchant, undefined, null)).json);

  it("records an exact external payment without marking the invoice paid, and blocks collecting again until resolved", async () => {
    const invoice = await world.invoice(merchant);
    const signature = await sendOutside(world, outsider, await associatedTokenAccount(merchant.address, USDC), 4_500_000n, [invoice.reference]);
    const recorded = await scanObservedTransfers(world.ctx);
    assert.deepEqual(recorded.map((r) => [r.signature, r.classification]), [[signature, "EXTERNAL_MATCH"]]);
    assert.deepEqual(await scanObservedTransfers(world.ctx), [], "recorded once");
    const status = await world.status(invoice.reference);
    assert.equal(status.state, "OPEN", "never marked paid automatically");
    assert.equal(status.payment, "VERIFICATION_PENDING");
    assert.equal(status.safeToCollectAnother, false);
    assert.equal((await reconciliation(invoice.requestId)).collection.reason, "EXTERNAL_TRANSFER_UNRESOLVED");

    const customer = await world.wallet(10_000_000n);
    const intent = await world.call("POST", "/v2/payment-intents", customer, { cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: invoice.reference } });
    assert.equal(parseApiErrorBody(intent.json).code, "REQUEST_IN_PROGRESS");

    const resolved = await world.call("POST", `/v2/payment-requests/${invoice.requestId}/observed-transfers/${signature}/resolve`, merchant, {});
    assert.equal(resolved.status, 200, JSON.stringify(resolved.json));
    const after = await world.status(invoice.reference);
    assert.equal(after.payment, "NONE");
    assert.equal(after.state, "OPEN");
    assert.ok(after.statusVersion > status.statusVersion);
  });

  it("classifies a wrong amount as a mismatch", async () => {
    const invoice = await world.invoice(merchant);
    await sendOutside(world, outsider, await associatedTokenAccount(merchant.address, USDC), 4_000_000n, [invoice.reference]);
    assert.deepEqual((await scanObservedTransfers(world.ctx)).map((r) => [r.classification, r.amountAtomic]), [["AMOUNT_MISMATCH", 4_000_000n]]);
    assert.equal((await world.status(invoice.reference)).payment, "AMOUNT_MISMATCH");
  });

  it("classifies a transfer after the invoice was paid through Payblo as a duplicate, and ignores Payblo's own payment", async () => {
    const invoice = await world.invoice(merchant);
    const customer = await world.wallet(10_000_000n);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    parseSubmitResponse((await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction))).json);
    world.ledger.finalizeAll();
    await reconcileOnce(world.ctx);
    assert.deepEqual(await scanObservedTransfers(world.ctx), [], "Payblo's own transfer is not an outside transfer");
    await sendOutside(world, outsider, await associatedTokenAccount(merchant.address, USDC), 4_500_000n, [invoice.reference]);
    assert.deepEqual((await scanObservedTransfers(world.ctx)).map((r) => r.classification), ["DUPLICATE"]);
    const status = await world.status(invoice.reference);
    assert.equal(status.state, "PAID");
    assert.equal(status.payment, "FINALIZED");
    assert.equal((await reconciliation(invoice.requestId)).observedTransfers[0]?.classification, "DUPLICATE");
  });

  it("classifies a transfer after cancellation as late", async () => {
    const invoice = await world.invoice(merchant);
    await world.call("POST", `/v2/payment-requests/${invoice.requestId}/cancel`, merchant, {});
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000) + 60;
    await sendOutside(world, outsider, await associatedTokenAccount(merchant.address, USDC), 4_500_000n, [invoice.reference]);
    assert.deepEqual((await scanObservedTransfers(world.ctx)).map((r) => r.classification), ["LATE"]);
    assert.equal((await world.status(invoice.reference)).state, "CANCELLED");
  });

  it("flags a referenced transfer that did not credit the merchant's settlement account for review", async () => {
    const invoice = await world.invoice(merchant);
    const otherAccount = encodeBase58(randomBytes(32));
    world.ledger.setToken(otherAccount, merchant.address, USDC, 0n);
    await sendOutside(world, outsider, otherAccount, 4_500_000n, [invoice.reference]);
    assert.deepEqual((await scanObservedTransfers(world.ctx)).map((r) => [r.classification, r.amountAtomic]), [["NEEDS_REVIEW", 0n]]);
    assert.equal((await world.status(invoice.reference)).payment, "VERIFICATION_PENDING");
    // The merchant's reconciliation response, with its zero credit, passes the shared validator unchanged.
    const view = await reconciliation(invoice.requestId);
    assert.deepEqual(view.observedTransfers.map((t) => [t.classification, t.amountAtomic]), [["NEEDS_REVIEW", "0"]]);
    assert.equal(view.collection.reason, "EXTERNAL_TRANSFER_UNRESOLVED");
  });

  it("never connects a transfer without the reference to an invoice", async () => {
    const invoice = await world.invoice(merchant);
    await sendOutside(world, outsider, await associatedTokenAccount(merchant.address, USDC), 4_500_000n, []);
    assert.deepEqual(await scanObservedTransfers(world.ctx), []);
    const status = await world.status(invoice.reference);
    assert.equal(status.payment, "NONE");
    assert.equal(status.state, "OPEN");
  });

  it("classifies deterministically", () => {
    const base = { usage: "SINGLE_USE" as const, amount_atomic: "100", state: "OPEN" as const, expires_at: new Date(2_000), updated_at: new Date(1_000) };
    assert.equal(classifyObservedTransfer(base, 100n, 1_500, false), "EXTERNAL_MATCH");
    assert.equal(classifyObservedTransfer(base, 99n, 1_500, false), "AMOUNT_MISMATCH");
    assert.equal(classifyObservedTransfer(base, 100n, 1_500, true), "DUPLICATE");
    assert.equal(classifyObservedTransfer(base, 0n, 1_500, false), "NEEDS_REVIEW");
    assert.equal(classifyObservedTransfer({ ...base, state: "EXPIRED" }, 100n, 2_500, false), "LATE");
    assert.equal(classifyObservedTransfer({ ...base, state: "EXPIRED" }, 100n, 1_500, false), "EXTERNAL_MATCH", "landed before expiry");
    assert.equal(classifyObservedTransfer({ ...base, usage: "REUSABLE", amount_atomic: null }, 7n, 1_500, true), "EXTERNAL_MATCH");
  });
});
