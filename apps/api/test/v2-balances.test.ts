import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { CLUSTER_PROFILES, parseApiErrorBody } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { World } from "./v2/world.ts";

/**
 * M6.7 §B: GET /v2/balances. The balance is the session wallet's canonical USDC token account and SOL, read from the chain:
 * - a funded account reads its exact atomic amount; a wallet without a token account reads an authoritative zero
 *   (accountExists: false), which is a fact, not a failure;
 * - a chain read failure is an error response, never a zero balance;
 * - the indicative USD price is display only: an outage or a slow price source never fails or delays the balance.
 */

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

describe("v2 M6.7 wallet balances", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_bal_${randomBytes(6).toString("hex")}`;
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

  it("reads the exact funded amount, and an authoritative zero for a wallet with no token account", async () => {
    const world = await new World(pool).init();
    const funded = await world.wallet(12_345_678n, 5_000_000_000n);
    const read = await world.call("GET", "/v2/balances", funded, undefined, null);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    const asset = CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!;
    assert.equal(read.json.walletAddress, funded.address);
    assert.equal(read.json.cluster, "solana-devnet");
    assert.equal(read.json.solLamports, "5000000000");
    assert.equal(read.json.tokens.length, 1);
    assert.deepEqual({ mint: read.json.tokens[0].mint, decimals: read.json.tokens[0].decimals, amountAtomic: read.json.tokens[0].amountAtomic, accountExists: read.json.tokens[0].accountExists },
      { mint: asset.mint, decimals: asset.decimals, amountAtomic: "12345678", accountExists: true });

    // A wallet whose token account was never created (signed in with a key the ledger does not fund).
    const { generateKeyPair } = await import("@solana/kit");
    const empty = await world.wallet(0n, 0n, await generateKeyPair());
    const zero = await world.call("GET", "/v2/balances", empty, undefined, null);
    assert.equal(zero.status, 200);
    assert.equal(zero.json.tokens[0].amountAtomic, "0");
    assert.equal(zero.json.tokens[0].accountExists, false);
  });

  it("returns an error, never a zero balance, when the chain read fails", async () => {
    const world = await new World(pool).init();
    const wallet = await world.wallet(1_000_000n);
    const rpc = world.ctx.rpc as { getTokenAccount: (account: string) => Promise<unknown> };
    const original = rpc.getTokenAccount.bind(rpc);
    rpc.getTokenAccount = async () => { throw Object.assign(new Error("rpc down"), { code: "RPC_UNAVAILABLE" }); };
    const failed = await world.call("GET", "/v2/balances", wallet, undefined, null);
    assert.ok(failed.status >= 500, `status ${failed.status}`);
    assert.equal(failed.json.tokens, undefined, "no balance body on failure");
    parseApiErrorBody(failed.json);
    rpc.getTokenAccount = original;
    const recovered = await world.call("GET", "/v2/balances", wallet, undefined, null);
    assert.equal(recovered.json.tokens[0].amountAtomic, "1000000", "recovers on the next read");
  });

  it("never waits for or fails on the display-only price", async () => {
    const world = await new World(pool).init();
    const wallet = await world.wallet(2_000_000n);
    world.ctx.prices = { read: () => new Promise(() => { /* never answers */ }) };
    const started = performance.now();
    const slow = await world.call("GET", "/v2/balances", wallet, undefined, null);
    assert.equal(slow.status, 200);
    assert.equal(slow.json.tokens[0].amountAtomic, "2000000");
    assert.equal(slow.json.tokens[0].indicativeUsd, null);
    assert.ok(performance.now() - started < 1_000, "the balance does not wait for the price");
    world.ctx.prices = { read: async () => { throw new Error("price outage"); } };
    const outage = await world.call("GET", "/v2/balances", wallet, undefined, null);
    assert.equal(outage.status, 200);
    assert.equal(outage.json.tokens[0].indicativeUsd, null);
  });

  it("refuses without a session", async () => {
    const world = await new World(pool).init();
    const anonymous = await world.call("GET", "/v2/balances", null, undefined, null);
    assert.equal(anonymous.status, 401);
  });
});
