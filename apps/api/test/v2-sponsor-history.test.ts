import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import { parseApiErrorBody, parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { periodStart, quoteIntent, sponsorAvailable } from "../src/v2/quotes.ts";
import { buildPaymentTransaction } from "../src/v2/solana/payment-tx.ts";
import { FULL_RESCAN_MS, forgetSponsorHistory, sharedSpent, sponsorFeesOnChain, sponsorScanSince } from "../src/v2/sponsor-ledger.ts";
import { runTraced } from "../src/v2/trace.ts";
import { USDC, World } from "./v2/world.ts";

/**
 * PERF-01 Step 1, B2: incremental sponsor history. Every refresh must classify exactly the set a full scan would,
 * and anything that cannot be established fails closed (no sponsorship, nothing sent).
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

describe("incremental sponsor history", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_sponsor_${randomBytes(6).toString("hex")}`;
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
  let wire: { sponsorPaid: Uint8Array; otherPaid: Uint8Array };
  let serial = 0;
  beforeEach(async () => {
    world = await new World(pool).init();
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    const other = await world.wallet(1_000_000n);
    const blockhash = await world.ledger.getLatestBlockhash();
    const build = (feePayer: string) => buildPaymentTransaction({
      feePayer, customer: other.address, customerTokenAccount: "11111111111111111111111111111112",
      recipientTokenAccount: "11111111111111111111111111111113", mint: USDC, decimals: 6, amount: 1n, references: [],
      blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 0n,
    }).unsignedWire;
    wire = { sponsorPaid: build(world.feePayer!), otherPaid: build(other.address) };
  });

  /** Puts sponsor-touching transactions on the fake chain directly (no signing), newest last. */
  const inject = (count: number, options: { paidBySponsor?: boolean; fee?: bigint; blockTimeSec?: number } = {}) => {
    const signatures: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const signature = `inj${(serial += 1).toString().padStart(8, "0")}${"1".repeat(30)}`;
      world.ledger.transactions.set(signature, {
        wire: options.paidBySponsor === false ? wire.otherPaid : wire.sponsorPaid, slot: world.ledger.slot, err: null,
        fee: options.fee ?? 5_000n, commitment: "confirmed", balances: [], keys: [world.feePayer!],
        blockTime: options.blockTimeSec ?? world.ledger.blockTimeSec,
      } as never);
      signatures.push(signature);
    }
    return signatures;
  };
  const since = () => sponsorScanSince(world.ctx, periodStart(world.clock));
  /** What a process with no history would compute now (the pre-B2 full scan). */
  const fullScan = async () => {
    const fresh = await new World(pool).init({ restartOf: world });
    return (await sponsorFeesOnChain(fresh.ctx, since())).map((r) => `${r.signature}:${r.fee}`).sort();
  };
  const incremental = async () => (await sponsorFeesOnChain(world.ctx, since())).map((r) => `${r.signature}:${r.fee}`).sort();

  it("equals the full scan after 0, 1 and 1,500 new signatures, listing only what is newer than the checkpoint", async () => {
    inject(3);
    inject(2, { paidBySponsor: false });
    assert.deepEqual(await incremental(), await fullScan());
    world.ledger.listCalls.length = 0;
    // 0 new: one list call, bounded by the checkpoint, without the slot read.
    assert.deepEqual(await incremental(), await fullScan());
    const own = world.ledger.listCalls.filter((c) => c.account === world.feePayer);
    assert.ok(own[0]!.until !== undefined && own[0]!.withContextSlot === false);
    // 1 new.
    inject(1);
    const { trace } = await runTraced(async () => incremental());
    assert.equal(trace.summary().counts["sponsor.uncachedFetches"], 1, "only the new signature is fetched");
    assert.deepEqual(await incremental(), await fullScan());
    // 1,500 new: two pages bounded by the checkpoint.
    inject(1_500);
    world.ledger.listCalls.length = 0;
    const result = await incremental();
    assert.deepEqual(result, await fullScan());
    const pages = world.ledger.listCalls.slice(0, 2);
    assert.ok(pages.every((c) => c.until !== undefined) && pages[1]!.before !== undefined);
    assert.equal(result.length, 3 + 1 + 1_500);
  });

  it("detects a foreign signer that appears after the checkpoint", async () => {
    world.ctx.feePayer!.signingSince = new Date(world.clock.getTime() - 60_000);
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), true);
    inject(1); // paid by the key, unknown to this deployment's database
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), false);
  });

  it("does not trust a checkpoint the node no longer lists (fork or a node behind): full scan", async () => {
    inject(4);
    const newest = inject(1)[0]!;
    await incremental();
    world.ledger.transactions.delete(newest); // dropped
    inject(2);
    const { trace, result } = await runTraced(async () => incremental());
    assert.equal(trace.summary().counts["sponsor.checkpointResets"], 1);
    assert.deepEqual(result, await fullScan());
    assert.ok(!result.some((r) => r.startsWith(newest)));
  });

  it("follows the UTC day boundary: yesterday's fees drop out exactly as in a full scan", async () => {
    world.clock = new Date("2026-12-12T23:59:00.000Z");
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    inject(3);
    assert.equal((await incremental()).length, 3);
    world.clock = new Date("2026-12-13T00:00:30.000Z");
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    inject(2);
    const today = await incremental();
    assert.equal(today.length, 2);
    assert.deepEqual(today, await fullScan());
  });

  it("starts with a full scan after a restart and gives the same answer", async () => {
    inject(5);
    const beforeRestart = await incremental();
    forgetSponsorHistory(world.ctx);
    const { trace, result } = await runTraced(async () => incremental());
    assert.equal(trace.summary().counts["sponsor.fullScans"], 1);
    assert.deepEqual(result, beforeRestart);
  });

  it("fails closed on an RPC outage or an unreadable transaction, without advancing the checkpoint", async () => {
    inject(2);
    await incremental();
    const fresh = inject(1)[0]!;
    const list = world.ledger.getSignaturesForAddress.bind(world.ledger);
    world.ledger.getSignaturesForAddress = async () => { throw new Error("outage"); };
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), false);
    world.ledger.getSignaturesForAddress = list;
    const read = world.ledger.getTransaction.bind(world.ledger);
    world.ledger.getTransaction = async (signature, commitment) => signature === fresh ? null : read(signature, commitment);
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), false, "a listed but unreadable transaction stops sponsorship");
    world.ledger.getTransaction = read;
    const result = await incremental();
    assert.ok(result.some((r) => r.startsWith(fresh)), "the signature is classified once readable");
    assert.deepEqual(result, await fullScan());
  });

  it("shares one refresh between concurrent callers", async () => {
    inject(3);
    await incremental();
    inject(1);
    world.ledger.listCalls.length = 0;
    const results = await Promise.all(Array.from({ length: 6 }, () => incremental()));
    assert.equal(world.ledger.listCalls.filter((c) => c.account === world.feePayer).length, 1);
    for (const r of results) assert.deepEqual(r, results[0]);
  });

  it("rebuilds a checkpoint older than the rescan bound with a full scan", async () => {
    inject(2);
    await incremental();
    world.tick(FULL_RESCAN_MS + 1);
    world.ledger.blockTimeSec = Math.floor(world.clock.getTime() / 1000);
    const { trace } = await runTraced(async () => incremental());
    assert.equal(trace.summary().counts["sponsor.fullScans"], 1);
  });

  it("answers a quote from a recent snapshot, but prepare and submit always refresh and refuse a newer foreign spend", async () => {
    world.ctx.feePayer!.signingSince = new Date(world.clock.getTime() - 60_000);
    const merchant = await world.wallet(0n);
    const customer = await world.wallet(10_000_000n);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const view = parsePreparedTransactionView((await world.prepare(customer, intentId, quoteId)).json, customer.address as never);
    // A second runtime spends with the key after the last refresh.
    inject(1);
    world.ledger.listCalls.length = 0;
    // Indicative: within the snapshot age the quote does not read the chain.
    await quoteIntent(world.ctx, { walletAddress: customer.address, cluster: "solana-devnet" } as never, intentId, { fundingMints: null } as never).catch(() => undefined);
    assert.equal(world.ledger.listCalls.filter((c) => c.account === world.feePayer).length, 0);
    // Authoritative: submit refreshes, sees the foreign spend, and sends nothing.
    const refused = await world.submit(customer, intentId, view.preparedTransactionId, await world.sign(customer, view.transaction));
    assert.equal(parseApiErrorBody(refused.json).code, "SPONSOR_UNAVAILABLE");
    assert.equal(world.ledger.sent.length, 0);
  });

  it("keeps sponsor reservations exact under concurrent submits when the budget fits one payment", async () => {
    world.ctx.config.dailyBudgetLamports = 12_000n;
    const merchant = await world.wallet(0n);
    const customers = await Promise.all([world.wallet(10_000_000n), world.wallet(10_000_000n), world.wallet(10_000_000n)]);
    const prepared = [];
    for (const customer of customers) {
      const invoice = await world.invoice(merchant);
      const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
      const response = await world.prepare(customer, intentId, quoteId);
      if (response.status !== 201) continue;
      const view = parsePreparedTransactionView(response.json, customer.address as never);
      prepared.push({ customer, intentId, view, signed: await world.sign(customer, view.transaction) });
    }
    assert.ok(prepared.length >= 2, "at least two prepared before any reservation");
    const results = await Promise.all(prepared.map((p) => world.submit(p.customer, p.intentId, p.view.preparedTransactionId, p.signed)));
    const accepted = results.filter((r) => r.status === 202);
    assert.equal(accepted.length, 1, JSON.stringify(results.map((r) => r.json)));
    assert.equal(world.ledger.sent.length, 1);
    assert.equal(parseSubmitResponse(accepted[0]!.json).state, "SUBMITTED");
    const reserved = (await pool.query(`SELECT reserved_lamports, spent_lamports FROM v2_sponsor_budgets WHERE sponsor_address = $1`, [world.feePayer])).rows[0];
    assert.ok(BigInt(reserved.reserved_lamports) + BigInt(reserved.spent_lamports) <= 12_000n);
    // The chain view agrees: one sponsored transaction counted once.
    assert.ok((await sharedSpent(world.ctx, pool, periodStart(world.clock), 0n)) <= 12_000n);
  });

  it("keeps the pre-B2 behaviour for a foreign landing signed with the key (end to end)", async () => {
    world.ctx.feePayer!.signingSince = new Date(world.clock.getTime() - 60_000);
    const merchant = await world.wallet(0n);
    const outsider = await world.wallet(1_000_000n);
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), true);
    const blockhash = await world.ledger.getLatestBlockhash();
    const built = buildPaymentTransaction({
      feePayer: world.feePayer!, customer: outsider.address, customerTokenAccount: await associatedTokenAccount(outsider.address, USDC),
      recipientTokenAccount: await associatedTokenAccount(merchant.address, USDC), mint: USDC, decimals: 6, amount: 1n, references: [],
      blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: 20_000, computeUnitPriceMicroLamports: 0n,
    });
    await world.ledger.land(new Uint8Array(getTransactionEncoder().encode(
      await partiallySignTransaction([outsider.keyPair, world.ctx.feePayer!.keyPair], getTransactionDecoder().decode(built.unsignedWire)))));
    assert.equal(await sponsorAvailable(world.ctx, 12_000n), false);
  });
});
