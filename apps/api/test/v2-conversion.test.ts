import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import {
  WRAPPED_SOL_MINT,
  parseApiErrorBody,
  parsePreparedTransactionView,
  parseQuoteSet,
  parseVerifiedReceipt,
} from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { DEFAULT_CONVERSION_CONFIG, conversionAccounts } from "../src/v2/conversion.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import { analyseConversionMessage } from "../src/v2/solana/conversion-tx.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * Atomic SOL-to-USDC funding through the payment engine, against PostgreSQL,
 * the in-memory ledger (which executes the conversion shape with real
 * signatures) and a fake Jupiter. No network.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the conversion suite cannot run" : false;
const SOL_PREFS = { eligibleFundingMints: [WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };

let pool: Pool;
let schema: string;

async function conversionWorld(options: { enabled?: boolean } = {}) {
  const world = await new World(pool).init();
  const jupiter = new FakeJupiter(world.ledger);
  world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: options.enabled ?? true };
  world.ctx.jupiter = jupiter;
  const merchant = await world.wallet(0n);
  /** Customer with SOL and an empty USDC account. */
  const customer = async (lamports = 2_000_000_000n) => world.wallet(0n, lamports);
  const intentFor = async (payer: Wallet, reference: string) => {
    const intent = await world.call("POST", "/v2/payment-intents", payer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference }, fundingPreferences: SOL_PREFS,
    });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    return intent.json.intentId as string;
  };
  const quote = async (payer: Wallet, intentId: string) => {
    const response = await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, payer, {});
    assert.equal(response.status, 200, JSON.stringify(response.json));
    const set = parseQuoteSet(response.json);
    return set.quotes.find((q) => q.route === "JUPITER_V2_EXACT_IN")!;
  };
  const prepare = (payer: Wallet, intentId: string, quoteId: string) =>
    world.call("POST", `/v2/payment-intents/${intentId}/prepare`, payer, { quoteId, payerWallet: payer.address });
  return { world, jupiter, merchant, customer, intentFor, quote, prepare };
}

describe("v2 SOL-funded payments (Jupiter exact input)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_conv_${randomBytes(6).toString("hex")}`;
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

  it("stays unavailable while conversion is disabled", async () => {
    const c = await conversionWorld({ enabled: false });
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = await c.quote(payer, intentId);
    assert.deepEqual([option.availability, option.unavailableReason], ["UNAVAILABLE", "CLUSTER_NOT_SUPPORTED"]);
    assert.equal(c.jupiter.calls, 0);
  });

  it("pays the exact obligation from SOL in one atomic transaction, keeps the surplus with the customer and discloses every fee and rent", async () => {
    const c = await conversionWorld();
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = await c.quote(payer, intentId);
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    const conv = option.conversion!;
    assert.equal(conv.minimumOutputEnforcement, "VERIFIED_IN_TRANSACTION");
    assert.ok(BigInt(conv.minimumOutputAtomic) >= 4_500_000n);
    assert.equal(option.fees!.feePayer, "CUSTOMER");
    // A new wrapped-SOL account is opened and closed in the same transaction: its rent is recoverable and disclosed.
    assert.equal(option.fees!.lamportLiabilities.rentRecoverableLamports, "2039280");
    assert.equal(option.fees!.lamportLiabilities.rentNonRecoverableLamports, "0");
    assert.equal(BigInt(option.fees!.customerLamportsRequired), BigInt(option.customerDebit.amountAtomic!) + BigInt(option.fees!.lamportLiabilities.totalLamports));

    const prepared = await c.prepare(payer, intentId, option.quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    assert.equal(view.terms.route, "JUPITER_V2_EXACT_IN");
    assert.deepEqual(view.signers.map((s) => s.role), ["CUSTOMER"]);
    assert.equal(view.validity.independentlyBroadcastable, true);
    assert.ok(Buffer.from(view.transaction, "base64").length <= 1232);
    const attempt = (await pool.query(`SELECT message_bytes, lookup_tables, debit_mint, debit_atomic, settlement_atomic FROM v2_transactions WHERE prepared_transaction_id = $1`,
      [view.preparedTransactionId])).rows[0];
    const facts = analyseConversionMessage(attempt.message_bytes, attempt.lookup_tables, await conversionAccounts("solana-devnet", payer.address));
    assert.equal(facts.transfer.amount, 4_500_000n);
    assert.equal(facts.swap.inAmount, BigInt(option.customerDebit.amountAtomic!));
    assert.deepEqual([facts.createsWsolAccount, facts.closesWsolAccount], [true, true]);
    assert.deepEqual([attempt.debit_mint, attempt.settlement_atomic], [WRAPPED_SOL_MINT, "4500000"]);

    const solBefore = (await c.world.ledger.getLamports(payer.address)).lamports;
    const submitted = await c.world.submit(payer, intentId, view.preparedTransactionId, await c.world.sign(payer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    // D1: nothing executable reached any endpoint except broadcasts of recorded bytes.
    assert.deepEqual([...new Set(c.world.ledger.exposures.filter((e) => e.executable).map((e) => e.method))].filter((m) => m !== "sendTransaction"), []);
    assert.equal((await reconcileOnce(c.world.ctx)).get(view.preparedTransactionId), "CONFIRMED");
    c.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(c.world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    assert.equal(JSON.stringify((await c.world.pool.query(`SELECT signed_simulation FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].signed_simulation.stage), '"PRE_RECORD"');
    assert.equal((await c.world.status(invoice.reference)).state, "PAID");
    // Latency marks and the execution outcome come out the same as for a direct payment, under this route.
    await flushMarks();
    const marks = await readMarks(pool, intentId);
    for (const stage of ["SUBMIT_RECEIVED", "SIGNED_RECORDED", "BROADCAST_STARTED", "RPC_ACCEPTED", "FINALIZED_OBSERVED"] as const) assert.ok(marks.has(stage), stage);
    const outcome = (await pool.query(`SELECT route, quoted_debit_atomic, actual_debit_atomic FROM v2_execution_outcomes WHERE intent_id = $1`, [intentId])).rows[0];
    assert.equal(outcome?.route, "JUPITER_V2_EXACT_IN");
    assert.equal(outcome.actual_debit_atomic, outcome.quoted_debit_atomic);


    const merchantUsdc = await c.world.ledger.getTokenAccount(await associatedTokenAccount(c.merchant.address, USDC));
    assert.equal(merchantUsdc.amount, 4_500_000n, "the merchant receives exactly the obligation");
    const customerUsdc = await c.world.ledger.getTokenAccount(await associatedTokenAccount(payer.address, USDC));
    const expectedOut = (BigInt(option.customerDebit.amountAtomic!) * 57n) / 1_000n;
    assert.equal(customerUsdc.amount, expectedOut - 4_500_000n, "the surplus stays with the customer");
    const solAfter = (await c.world.ledger.getLamports(payer.address)).lamports;
    const fee = BigInt(option.fees!.lamportLiabilities.signatureFeeLamports) + BigInt(option.fees!.lamportLiabilities.priorityFeeLamports);
    assert.equal(solBefore - solAfter, BigInt(option.customerDebit.amountAtomic!) + fee, "exact SOL input plus the disclosed fee; the temporary rent came back");
    assert.equal((await c.world.ledger.getTokenAccount(await associatedTokenAccount(payer.address, WRAPPED_SOL_MINT))).exists, false);

    const receipts = await c.world.call("GET", `/v2/payment-intents/${intentId}/receipts`, payer, undefined, null);
    const receipt = receipts.json.items.map((r: unknown) => parseVerifiedReceipt(r)).find((r: { status: string }) => r.status === "ACTIVE");
    assert.equal(receipt.customerDebit.symbol, "SOL");
    assert.equal(receipt.conversion.surplusToCustomerAtomic, (expectedOut - 4_500_000n).toString());
    assert.ok(receipt.checks.every((check: { passed: boolean }) => check.passed));
  });

  it("discloses the cluster's live token-account rent, not a remembered figure", async () => {
    const c = await conversionWorld();
    // Mainnet and devnet both read 754,475 lamports for a 165-byte account on 2026-12-14 (was 2,039,280).
    c.world.ledger.tokenAccountRent = 754_475n;
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const option = await c.quote(payer, await c.intentFor(payer, invoice.reference));
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    assert.equal(option.fees!.lamportLiabilities.rentRecoverableLamports, "754475");
  });

  it("never closes or changes an existing wrapped-SOL account", async () => {
    const c = await conversionWorld();
    const payer = await c.customer();
    const wsol = await associatedTokenAccount(payer.address, WRAPPED_SOL_MINT);
    c.world.ledger.setToken(wsol, payer.address, WRAPPED_SOL_MINT, 100_000_000n);
    c.world.ledger.setLamports(wsol, 102_039_280n);
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = await c.quote(payer, intentId);
    assert.equal(option.fees!.lamportLiabilities.rentRecoverableLamports, "0");
    const view = parsePreparedTransactionView((await c.prepare(payer, intentId, option.quoteId)).json, payer.address as never);
    const attempt = (await pool.query(`SELECT message_bytes, lookup_tables FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    const facts = analyseConversionMessage(attempt.message_bytes, attempt.lookup_tables, await conversionAccounts("solana-devnet", payer.address));
    assert.deepEqual([facts.createsWsolAccount, facts.closesWsolAccount], [false, false]);
    await c.world.submit(payer, intentId, view.preparedTransactionId, await c.world.sign(payer, view.transaction));
    await reconcileOnce(c.world.ctx);
    const after = await c.world.ledger.getTokenAccount(wsol);
    assert.deepEqual([after.exists, after.amount], [true, 100_000_000n]);
  });

  it("enforces the minimum output: a worse market refuses before sending, and a fall after sending fails the whole transaction", async () => {
    const c = await conversionWorld();
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = await c.quote(payer, intentId);
    const view = parsePreparedTransactionView((await c.prepare(payer, intentId, option.quoteId)).json, payer.address as never);
    const signed = await c.world.sign(payer, view.transaction);
    c.world.ledger.swapRate = { num: 50n, den: 1_000n };
    const refused = await c.world.submit(payer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(refused.json).code, "SIMULATION_FAILED");
    assert.equal(c.world.ledger.sent.length, 0);
    // The customer broadcasts it anyway at the worse price: the swap fails on chain and the merchant receives nothing.
    await c.world.ledger.land(Buffer.from(signed, "base64"));
    c.world.ledger.finalizeAll();
    await reconcileOnce(c.world.ctx);
    await reconcileOnce(c.world.ctx);
    const merchantUsdc = await c.world.ledger.getTokenAccount(await associatedTokenAccount(c.merchant.address, USDC));
    assert.equal(merchantUsdc.amount, 0n);
    assert.equal((await c.world.status(invoice.reference)).state, "OPEN");
    assert.equal((await c.world.intent(payer, intentId)).state, "FAILED");
  });

  it("recovers a payment the customer's wallet broadcast without Payblo", async () => {
    const c = await conversionWorld();
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = await c.quote(payer, intentId);
    const view = parsePreparedTransactionView((await c.prepare(payer, intentId, option.quoteId)).json, payer.address as never);
    await c.world.ledger.land(Buffer.from(await c.world.sign(payer, view.transaction), "base64"));
    c.world.ledger.finalizeAll();
    await reconcileOnce(c.world.ctx);
    await reconcileOnce(c.world.ctx);
    assert.equal((await c.world.intent(payer, intentId)).state, "FINALIZED");
    assert.equal((await c.world.status(invoice.reference)).state, "PAID");
  });

  it("refuses provider builds outside the qualified shape, without on-chain enforcement, or too large", async () => {
    for (const mode of ["extra-instruction", "unknown-discriminator", "setup-pays-third-party", "oversized", "no-route"] as const) {
      const c = await conversionWorld();
      c.jupiter.mode = mode;
      const payer = await c.customer();
      const invoice = await c.world.invoice(c.merchant);
      const option = await c.quote(payer, await c.intentFor(payer, invoice.reference));
      assert.equal(option.availability, "UNAVAILABLE", mode);
      assert.equal(option.unavailableReason, mode === "no-route" ? "NO_ROUTE" : "ROUTE_NOT_VERIFIED", mode);
    }
    const c = await conversionWorld();
    c.world.ledger.swapIgnoresMinimum = true;
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const option = await c.quote(payer, await c.intentFor(payer, invoice.reference));
    assert.deepEqual([option.availability, option.unavailableReason], ["UNAVAILABLE", "ROUTE_NOT_VERIFIED"], "minimum must be shown to be enforced on chain");
  });

  it("reports a SOL shortfall, refuses a stale quote and a wallet that changed since quoting", async () => {
    const c = await conversionWorld();
    const poor = await c.customer(10_000_000n);
    const invoice = await c.world.invoice(c.merchant);
    const short = await c.quote(poor, await c.intentFor(poor, invoice.reference));
    assert.deepEqual([short.availability, short.unavailableReason, short.shortfalls?.[0]?.balance], ["UNAVAILABLE", "INSUFFICIENT_BALANCE", "LAMPORTS"]);

    const payer = await c.customer();
    const second = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, second.reference);
    const option = await c.quote(payer, intentId);
    c.world.tick(31_000);
    assert.equal(parseApiErrorBody((await c.prepare(payer, intentId, option.quoteId)).json).code, "QUOTE_EXPIRED");

    const fresh = await c.quote(payer, intentId);
    const wsol = await associatedTokenAccount(payer.address, WRAPPED_SOL_MINT);
    c.world.ledger.setToken(wsol, payer.address, WRAPPED_SOL_MINT, 0n);
    assert.equal(parseApiErrorBody((await c.prepare(payer, intentId, fresh.quoteId)).json).code, "QUOTE_UNAVAILABLE");
  });
});
