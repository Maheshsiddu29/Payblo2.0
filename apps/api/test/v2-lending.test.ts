import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { WRAPPED_SOL_MINT, parsePreparedTransactionView, parseQuoteSet, parseVerifiedReceipt } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { DEFAULT_CONVERSION_CONFIG, conversionAccounts } from "../src/v2/conversion.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { DEFAULT_LENDING_CONFIG, analyseLendMessage, analyseRepayMessage, buildLendTransaction, buildRepayTransaction } from "../src/v2/lending.ts";
import { PaymentTransactionShapeError } from "../src/v2/solana/payment-tx.ts";
import { i128le } from "./v2/fake-lend.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { flushMarks, readMarks } from "../src/v2/timings.ts";
import { FakeJupiterLend } from "./v2/fake-lend.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";
import { SOL_PREFS, createLendingWorld } from "./v2/lending-world.ts";

/**
 * Borrow-to-spend through the payment engine, against PostgreSQL, the
 * in-memory ledger (which executes the borrow and repayment shapes with real
 * signatures) and a fake Jupiter Lend vault. No network.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the lending suite cannot run" : false;

let pool: Pool;
let schema: string;

/** The shared fixture over this suite's schema. */
const lendingWorld = (options: { enabled?: boolean } = {}) => createLendingWorld(pool, options);

describe("v2 borrow-to-spend (Jupiter Lend)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_lend_${randomBytes(6).toString("hex")}`;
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

  it("offers no borrowing while lending is disabled and never calls the provider", async () => {
    const c = await lendingWorld({ enabled: false });
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    assert.equal(await c.borrowQuote(payer, intentId), undefined);
    assert.equal(c.lend.calls, 0);
  });

  it("borrows exactly the payment against exactly the quoted collateral in one transaction, discloses every cost and verifies the position", async () => {
    const c = await lendingWorld();
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const set = await c.quotes(payer, intentId);
    const option = set.quotes.find((q) => q.route === "JUPITER_LEND_BORROW")!;
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    assert.deepEqual(set.quotes.filter((q) => q.availability === "AVAILABLE").map((q) => q.quoteId), [option.quoteId]);
    assert.deepEqual([set.recommendation.mode, set.recommendation.quoteId], ["NONE", null], "the only priced option is borrowing");
    assert.deepEqual(set.decision?.eligibleQuoteIds, []);
    assert.ok(set.decision?.excluded.some((quote) => quote.quoteId === option.quoteId && quote.reason === "BORROWING_NEVER_RECOMMENDED"));
    const beforeExplicitBorrow = (await pool.query(
      "SELECT state, attempt_count, selected_quote_id FROM v2_payment_intents WHERE intent_id = $1", [intentId])).rows[0];
    assert.deepEqual(beforeExplicitBorrow, { state: "QUOTED", attempt_count: 0, selected_quote_id: null });
    const terms = option.borrow!;
    assert.equal(terms.borrowAtomic, "4500000");
    assert.equal(terms.explicitSelectionRequired, true);
    assert.equal(terms.positionId, null, "a first borrow opens a position");
    assert.equal(terms.liquidationPenaltyUnit, "UNVERIFIED");
    assert.ok(terms.loanToValuePermille <= 250, `LTV ${terms.loanToValuePermille}`);
    assert.ok(terms.priceFallToLiquidationPermille >= 500);
    assert.equal(terms.positionOpeningLamports, "13600000", "the measured cost of opening the position");
    assert.equal(option.fees!.lamportLiabilities.rentNonRecoverableLamports, "13600000");
    assert.equal(option.fees!.lamportLiabilities.rentRecoverableLamports, "2039280");
    assert.equal(BigInt(option.customerDebit.amountAtomic!), BigInt(terms.collateralAtomic) + 1n);
    // Over the repayment horizon the comparable cost includes financing; the conservative cost adds the liquidation exposure.
    assert.equal(option.economics!.status, "AVAILABLE");
    const econ = option.economics as Extract<typeof option.economics, { status: "AVAILABLE" }>;
    assert.ok(BigInt(econ.conservativeCostUsdMicros) > BigInt(econ.expectedCostUsdMicros));
    assert.ok(BigInt(econ.principal.amountAtomic) > 4_500_000n, "principal is the repayment, with financing");

    const prepared = await c.prepare(payer, intentId, option.quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    assert.equal(view.terms.route, "JUPITER_LEND_BORROW");
    assert.deepEqual(view.signers.map((s) => s.role), ["CUSTOMER"]);
    const attempt = (await pool.query(`SELECT message_bytes, lookup_tables FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    const facts = analyseLendMessage(attempt.message_bytes, attempt.lookup_tables, { ...(await conversionAccounts("solana-devnet", payer.address)), vaultId: 1 });
    assert.deepEqual([facts.newCollateral, facts.newDebt, facts.transfer.amount], [BigInt(terms.collateralAtomic), 4_500_000n, 4_500_000n]);
    assert.equal(facts.openedPositionId, c.firstId);
    assert.deepEqual([facts.createsWsolAccount, facts.closesWsolAccount], [true, true]);

    const solBefore = (await c.world.ledger.getLamports(payer.address)).lamports;
    const submitted = await c.world.submit(payer, intentId, view.preparedTransactionId, await c.world.sign(payer, view.transaction));
    // D1: nothing executable reached any endpoint except broadcasts of recorded bytes.
    assert.deepEqual([...new Set(c.world.ledger.exposures.filter((e) => e.executable).map((e) => e.method))].filter((m) => m !== "sendTransaction"), []);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    await reconcileOnce(c.world.ctx);
    c.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(c.world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    assert.equal((await c.world.status(invoice.reference)).state, "PAID");
    // Latency marks and the execution outcome come out the same as for a direct payment, under this route.
    await flushMarks();
    const marks = await readMarks(pool, intentId);
    for (const stage of ["SUBMIT_RECEIVED", "SIGNED_RECORDED", "BROADCAST_STARTED", "RPC_ACCEPTED", "FINALIZED_OBSERVED"] as const) assert.ok(marks.has(stage), stage);
    const outcome = (await pool.query(`SELECT route, quoted_debit_atomic, actual_debit_atomic FROM v2_execution_outcomes WHERE intent_id = $1`, [intentId])).rows[0];
    assert.equal(outcome?.route, "JUPITER_LEND_BORROW");
    assert.equal(outcome.actual_debit_atomic, outcome.quoted_debit_atomic);


    assert.equal((await c.world.ledger.getTokenAccount(await associatedTokenAccount(c.merchant.address, USDC))).amount, 4_500_000n);
    assert.equal((await c.world.ledger.getTokenAccount(await associatedTokenAccount(payer.address, USDC))).amount, 0n, "the loan paid the merchant");
    const solAfter = (await c.world.ledger.getLamports(payer.address)).lamports;
    const l = option.fees!.lamportLiabilities;
    assert.equal(solBefore - solAfter, BigInt(option.customerDebit.amountAtomic!) + BigInt(l.signatureFeeLamports) + BigInt(l.priorityFeeLamports)
      + BigInt(l.rentNonRecoverableLamports), "collateral, rounding, fees and the position cost; the temporary account rent came back");

    const receipts = await c.world.call("GET", `/v2/payment-intents/${intentId}/receipts`, payer, undefined, null);
    const receipt = receipts.json.items.map((r: unknown) => parseVerifiedReceipt(r)).find((r: { status: string }) => r.status === "ACTIVE");
    assert.ok(receipt.checks.every((check: { passed: boolean }) => check.passed), JSON.stringify(receipt.checks));
    assert.equal(receipt.conversion, null);
    assert.deepEqual(receipt.borrow, { vaultId: 1, positionId: c.firstId, collateralLamports: terms.collateralAtomic, borrowedAtomic: "4500000" });

    const position = (await pool.query(`SELECT * FROM v2_lend_positions WHERE owner_wallet = $1`, [payer.address])).rows[0];
    assert.deepEqual([position.position_id, position.state, position.verified_collateral_atomic, position.verified_debt_atomic],
      [c.firstId, "OPEN", terms.collateralAtomic, "4500001"]);
    const listed = await c.world.call("GET", "/v2/lending/positions", payer, undefined, null);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.items[0].debtAtomic, "4500001");
  });

  it("reuses an existing position: no new position, no opening cost, collateral sized for the whole position", async () => {
    const c = await lendingWorld();
    const payer = await c.customer(3_000_000_000n);
    const first = await c.pay(payer);
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = (await c.borrowQuote(payer, intentId))!;
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    assert.equal(option.borrow!.positionId, c.firstId);
    assert.equal(option.borrow!.positionOpeningLamports, "0");
    assert.ok(option.borrow!.loanToValuePermille <= 250);
    const view = parsePreparedTransactionView((await c.prepare(payer, intentId, option.quoteId)).json, payer.address as never);
    const attempt = (await pool.query(`SELECT message_bytes, lookup_tables FROM v2_transactions WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0];
    const facts = analyseLendMessage(attempt.message_bytes, attempt.lookup_tables, { ...(await conversionAccounts("solana-devnet", payer.address)), vaultId: 1 });
    assert.equal(facts.openedPositionId, null);
    await c.world.submit(payer, intentId, view.preparedTransactionId, await c.world.sign(payer, view.transaction));
    await reconcileOnce(c.world.ctx);
    c.world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(c.world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    const p = c.world.ledger.lendPositions.get(payer.address)!;
    assert.equal(p.borrow, 9_000_002n);
    assert.equal(p.supply, BigInt(first.option.borrow!.collateralAtomic) + BigInt(option.borrow!.collateralAtomic));
  });

  for (const mode of ["debt-differs", "collateral-differs", "third-party-signer"] as const) {
    it(`refuses provider instructions that do not match the plan (${mode})`, async () => {
      const c = await lendingWorld();
      c.lend.mode = mode;
      const payer = await c.customer();
      const invoice = await c.world.invoice(c.merchant);
      const intentId = await c.intentFor(payer, invoice.reference);
      const option = (await c.borrowQuote(payer, intentId))!;
      assert.deepEqual([option.availability, option.unavailableReason], ["UNAVAILABLE", "ROUTE_NOT_VERIFIED"]);
    });
  }

  it("refuses a payment below the vault's minimum borrowing and reports a SOL shortfall exactly", async () => {
    const c = await lendingWorld();
    c.lend.vault = { ...c.lend.vault, minimumBorrowing: 5_000_000n };
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    let option = (await c.borrowQuote(payer, await c.intentFor(payer, invoice.reference)))!;
    assert.deepEqual([option.availability, option.unavailableReason], ["UNAVAILABLE", "ROUTE_NOT_VERIFIED"]);
    c.lend.vault = { ...c.lend.vault, minimumBorrowing: 1_000_000n };
    const poor = await c.customer(100_000_000n);
    const invoice2 = await c.world.invoice(c.merchant);
    option = (await c.borrowQuote(poor, await c.intentFor(poor, invoice2.reference)))!;
    assert.deepEqual([option.availability, option.unavailableReason], ["UNAVAILABLE", "INSUFFICIENT_BALANCE"]);
    assert.equal(option.shortfalls![0]!.balance, "LAMPORTS");
  });

  it("refuses to prepare when the position changed after the quote", async () => {
    const c = await lendingWorld();
    const payer = await c.customer();
    const invoice = await c.world.invoice(c.merchant);
    const intentId = await c.intentFor(payer, invoice.reference);
    const option = (await c.borrowQuote(payer, intentId))!;
    c.world.ledger.lendPositions.set(payer.address, { id: 77, supply: 1n, borrow: 0n });
    const prepared = await c.prepare(payer, intentId, option.quoteId);
    assert.equal(prepared.status, 422, JSON.stringify(prepared.json));
    assert.equal(prepared.json.error.code, "QUOTE_UNAVAILABLE");
  });

  it("repays everything and returns all collateral as SOL, signed by the customer; a different transaction is refused", async () => {
    const c = await lendingWorld();
    const payer = await c.customer();
    const { option } = await c.pay(payer);
    const collateral = BigInt(option.borrow!.collateralAtomic);
    // The customer later holds USDC to repay; a little interest accrued.
    c.world.ledger.setToken(await associatedTokenAccount(payer.address, USDC), payer.address, USDC, 6_000_000n);
    c.world.ledger.lendAccruedInterest = 30n;

    const prepared = await c.world.call("POST", `/v2/lending/positions/1/${c.firstId}/repay`, payer, {});
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    assert.equal(prepared.json.debtAtomic, "4500001");
    assert.equal(prepared.json.collateralLamports, collateral.toString());
    assert.equal(prepared.json.collateralReturnsAs, "SOL");
    assert.ok(BigInt(prepared.json.maxRepayAtomic) >= 4_500_031n);

    const signed = await c.world.sign(payer, prepared.json.transaction);
    const other = await c.customer();
    const foreign = await c.world.call("POST", `/v2/lending/repayments/${prepared.json.operationId}/submit`, other, { signedTransaction: signed });
    assert.equal(foreign.status, 404, "another session cannot submit this repayment");
    // An unsigned (or wrongly signed) transaction is refused before anything is sent.
    const sentBefore = c.world.ledger.sent.length;
    const unsigned = await c.world.call("POST", `/v2/lending/repayments/${prepared.json.operationId}/submit`, payer, { signedTransaction: prepared.json.transaction });
    assert.equal(unsigned.status, 422, JSON.stringify(unsigned.json));
    assert.equal(unsigned.json.error.code, "SIGNER_MISMATCH");
    assert.equal(c.world.ledger.sent.length, sentBefore);

    const solBefore = (await c.world.ledger.getLamports(payer.address)).lamports;
    const submitted = await c.world.call("POST", `/v2/lending/repayments/${prepared.json.operationId}/submit`, payer, { signedTransaction: signed });
    // D1: nothing executable reached any endpoint except broadcasts of recorded bytes.
    assert.deepEqual([...new Set(c.world.ledger.exposures.filter((e) => e.executable).map((e) => e.method))].filter((m) => m !== "sendTransaction"), []);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    c.world.ledger.finalizeAll();
    const status = await c.world.call("GET", `/v2/lending/repayments/${prepared.json.operationId}`, payer, undefined, null);
    assert.equal(status.json.state, "FINALIZED", JSON.stringify(status.json));
    assert.equal(status.json.position.state, "REPAID");
    const solAfter = (await c.world.ledger.getLamports(payer.address)).lamports;
    assert.equal(solAfter - solBefore, collateral - BigInt(prepared.json.networkFeeLamports), "all collateral back as SOL, less the network fee");
    assert.equal((await c.world.ledger.getTokenAccount(await associatedTokenAccount(payer.address, USDC))).amount, 6_000_000n - 4_500_031n);
  });

  it("accepts only the exact borrow and repayment shapes", async () => {
    const c = await lendingWorld();
    const payer = await c.customer();
    const accounts = await conversionAccounts("solana-devnet", payer.address);
    const recipient = await associatedTokenAccount(c.merchant.address, USDC);
    const ops = await c.lend.operateInstructions({ vaultId: 1, positionId: 0, colAmount: 300_000_000n, debtAmount: 4_500_000n, signer: payer.address });
    const tables = Object.fromEntries(await Promise.all(ops.lookupTableAddresses.map(async (t) => [t, await c.lend.readLookupTable(t)] as const)));
    const base = { accounts, recipientTokenAccount: recipient, payment: 4_500_000n, references: [payer.address], collateral: 300_000_000n, wsolExists: false,
      lendInstructions: ops.instructions, lookupTables: tables, blockhash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", lastValidBlockHeight: 2_000n,
      computeUnitLimit: 400_000, computeUnitPriceMicroLamports: 1_000n };
    const analyse = (built: { messageBytes: Uint8Array }) => analyseLendMessage(built.messageBytes, tables, { ...accounts, vaultId: 1 });
    const ok = analyse(buildLendTransaction(base));
    assert.deepEqual([ok.newCollateral, ok.newDebt, ok.wrapLamports, ok.openedPositionId], [300_000_000n, 4_500_000n, 300_000_001n, c.firstId]);
    // The wrap must cover exactly the deposit and its rounding.
    assert.throws(() => analyse(buildLendTransaction({ ...base, collateral: 299_999_999n })), PaymentTransactionShapeError);
    // An existing wrapped-SOL account is never closed; a created one always is.
    const existing = analyse(buildLendTransaction({ ...base, wsolExists: true }));
    assert.deepEqual([existing.createsWsolAccount, existing.closesWsolAccount], [false, false]);
    assert.throws(() => analyse(buildLendTransaction({ ...base, wsolExists: true, closeWsol: true })), PaymentTransactionShapeError);
    assert.throws(() => analyse(buildLendTransaction({ ...base, wsolExists: false, closeWsol: false })), PaymentTransactionShapeError);
    // Nothing may follow but the close, and the transfer must follow the operate.
    const extra = { ...ops.instructions[1]!, data: Buffer.concat([Buffer.from("d96ad06374972a87", "hex"), i128le(1n), i128le(1n), Buffer.alloc(9)]).toString("base64") };
    assert.throws(() => analyse(buildLendTransaction({ ...base, lendInstructions: [...ops.instructions, extra] })), PaymentTransactionShapeError);
    // A repayment never deposits or borrows.
    const repayOps = await c.lend.operateInstructions({ vaultId: 1, positionId: 5, colAmount: -(2n ** 127n), debtAmount: -(2n ** 127n), signer: payer.address });
    const repayBase = { accounts, wsolExists: false, lendInstructions: repayOps.instructions, lookupTables: tables, blockhash: base.blockhash,
      lastValidBlockHeight: 2_000n, computeUnitLimit: 400_000, computeUnitPriceMicroLamports: 1_000n };
    const repay = analyseRepayMessage(buildRepayTransaction(repayBase).messageBytes, tables, { ...accounts, vaultId: 1 });
    assert.deepEqual([repay.newCollateral, repay.newDebt, repay.closesWsolAccount], [-(2n ** 127n), -(2n ** 127n), true]);
    const borrowing = await c.lend.operateInstructions({ vaultId: 1, positionId: 5, colAmount: -1n, debtAmount: 1n, signer: payer.address });
    assert.throws(() => analyseRepayMessage(buildRepayTransaction({ ...repayBase, lendInstructions: borrowing.instructions }).messageBytes, tables,
      { ...accounts, vaultId: 1 }), PaymentTransactionShapeError);
  });

  it("refuses to prepare a repayment without enough USDC", async () => {
    const c = await lendingWorld();
    const payer = await c.customer();
    await c.pay(payer);
    const prepared = await c.world.call("POST", `/v2/lending/positions/1/${c.firstId}/repay`, payer, {});
    assert.equal(prepared.status, 422, JSON.stringify(prepared.json));
    assert.equal(prepared.json.error.code, "INSUFFICIENT_FUNDS");
  });
});
