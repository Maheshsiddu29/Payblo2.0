import assert from "node:assert/strict";
import type { Pool } from "pg";
import { WRAPPED_SOL_MINT, parsePreparedTransactionView, parseQuoteSet } from "@payblo/shared/v2";
import { DEFAULT_CONVERSION_CONFIG } from "../../src/v2/conversion.ts";
import { DEFAULT_LENDING_CONFIG } from "../../src/v2/lending.ts";
import { reconcileOnce } from "../../src/v2/reconcile.ts";
import { FakeJupiterLend } from "./fake-lend.ts";
import { type Wallet, World } from "./world.ts";

/**
 * Borrow-to-spend fixture shared by the lending and operation-recovery suites: the payment engine over PostgreSQL,
 * the in-memory ledger (real signatures) and a fake Jupiter Lend vault. No network.
 */

export const SOL_PREFS = { eligibleFundingMints: [WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };

/** Position ids are global on chain, so each world starts at a fresh one (shared across suites in one process). */
let nextPositionId = 11_447 + Math.floor(Math.random() * 1_000_000) * 10;

export async function createLendingWorld(pool: Pool, options: { enabled?: boolean } = {}) {
  const world = await new World(pool).init();
  const lend = new FakeJupiterLend(world.ledger);
  world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: false };
  world.ctx.lending = { ...DEFAULT_LENDING_CONFIG, enabled: options.enabled ?? true };
  world.ctx.lend = lend;
  const firstId = nextPositionId;
  nextPositionId += 10;
  world.ledger.lendNextPositionId = firstId;
  const merchant = await world.wallet(0n);
  const customer = async (lamports = 2_000_000_000n, usdc = 0n) => world.wallet(usdc, lamports);
  const intentFor = async (payer: Wallet, reference: string) => {
    const intent = await world.call("POST", "/v2/payment-intents", payer, {
      cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference }, fundingPreferences: SOL_PREFS,
    });
    assert.equal(intent.status, 201, JSON.stringify(intent.json));
    return intent.json.intentId as string;
  };
  const quotes = async (payer: Wallet, intentId: string) => {
    const response = await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, payer, {});
    assert.equal(response.status, 200, JSON.stringify(response.json));
    return parseQuoteSet(response.json);
  };
  const borrowQuote = async (payer: Wallet, intentId: string) => (await quotes(payer, intentId)).quotes.find((q) => q.route === "JUPITER_LEND_BORROW");
  const prepare = (payer: Wallet, intentId: string, quoteId: string) =>
    world.call("POST", `/v2/payment-intents/${intentId}/prepare`, payer, { quoteId, payerWallet: payer.address });
  /** Quote, prepare, sign, submit and finalize a borrow-to-spend payment. */
  const pay = async (payer: Wallet) => {
    const invoice = await world.invoice(merchant);
    const intentId = await intentFor(payer, invoice.reference);
    const option = (await borrowQuote(payer, intentId))!;
    assert.equal(option.availability, "AVAILABLE", JSON.stringify(option));
    const prepared = await prepare(payer, intentId, option.quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    const submitted = await world.submit(payer, intentId, view.preparedTransactionId, await world.sign(payer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    await reconcileOnce(world.ctx);
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    return { invoice, intentId, option, view };
  };
  return { world, lend, merchant, customer, intentFor, quotes, borrowQuote, prepare, pay, firstId };
}
