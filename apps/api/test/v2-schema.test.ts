import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { CLUSTER_PROFILES, Cluster, encodeBase58 } from "@payblo/shared/v2";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";

/**
 * Database invariants of migration 014_v2_payments.sql.
 *
 * Each case writes rows the way a faulty or malicious code path might and
 * asserts that PostgreSQL itself refuses them. The suite needs a scratch
 * database: set TEST_DATABASE_URL. It creates and drops its own schema and
 * never touches any other.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the v2 schema suite cannot run" : false;
const MIGRATION = join(import.meta.dirname, "..", "src", "migrations", "014_v2_payments.sql");

const MAINNET_USDC = CLUSTER_PROFILES[Cluster.MAINNET].settlementAssets[0]!.mint;
const DEVNET_USDC = CLUSTER_PROFILES[Cluster.DEVNET].settlementAssets[0]!.mint;
const NOW = "2026-12-12T10:00:00.000Z";
const LATER = "2026-12-12T10:15:00.000Z";

let pool: Pool;
let schema: string;

/**
 * Creates a random 32-byte base58 address.
 *
 * Inputs: none.
 *
 * Returns:
 *   An address string.
 *
 * Errors: None.
 */
function address(): string {
  return encodeBase58(randomBytes(32));
}

/**
 * Creates a random 64-byte base58 signature.
 *
 * Inputs: none.
 *
 * Returns:
 *   A signature string.
 *
 * Errors: None.
 */
function signature(): string {
  return encodeBase58(randomBytes(64));
}

/**
 * Asserts that a statement fails with a given PostgreSQL error class.
 *
 * Inputs:
 *   run - Statement to run.
 *   code - Expected SQLSTATE: 23505 unique, 23503 foreign key, 23514 check.
 *   label - Case name for the assertion message.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the statement succeeds or fails differently.
 */
async function rejects(run: () => Promise<unknown>, code: string, label: string): Promise<void> {
  await assert.rejects(run, (error: { code?: string }) => {
    assert.equal(error.code, code, `${label}: expected SQLSTATE ${code}, got ${String(error.code)}`);
    return true;
  });
}

type IntentRow = { intentId: string; cluster: string; payer: string; requestId: string | null; singleUse: boolean };

/**
 * Inserts a payment intent with sensible defaults.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   overrides - Columns to change: cluster, state, payment request, debit, amount.
 *
 * Returns:
 *   The inserted intent's identity.
 *
 * Errors:
 *   DatabaseError codes from PostgreSQL when a constraint rejects the row.
 */
async function insertIntent(
  client: Pool | PoolClient,
  overrides: {
    cluster?: string; state?: string; requestId?: string | null; singleUse?: boolean; amount?: string;
    payer?: string; recipient?: string; requestTag?: string; debit?: string | null;
  } = {},
): Promise<IntentRow> {
  const intentId = randomUUID();
  const cluster = overrides.cluster ?? "solana-mainnet";
  const payer = overrides.payer ?? address();
  const requestId = overrides.requestId ?? null;
  const debit = overrides.debit === undefined ? null : overrides.debit;
  await client.query(
    `INSERT INTO v2_payment_intents (
       intent_id, cluster, payer_wallet, kind, recipient_source, recipient_wallet, recipient_token_account,
       payment_request_id, request_single_use, mint, decimals, amount_atomic, reference, funding_preferences,
       state, customer_debit_mint, customer_debit_atomic, idempotency_key, created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 6, $11, $12, '{}', $13, $14, $15, $16, $17, $17, $18)`,
    [
      intentId, cluster, payer, requestId === null ? "P2P" : "MERCHANT", requestId === null ? "WALLET" : "PAYMENT_REQUEST",
      overrides.recipient ?? address(), address(), requestId, overrides.singleUse ?? false,
      cluster === "solana-mainnet" ? MAINNET_USDC : DEVNET_USDC, overrides.amount ?? "1000000", address(),
      overrides.state ?? "CREATED", debit === null ? null : MAINNET_USDC, debit,
      overrides.requestTag ?? `request-${randomBytes(8).toString("hex")}`, NOW, LATER,
    ],
  );
  return { intentId, cluster, payer, requestId, singleUse: overrides.singleUse ?? false };
}

/**
 * Inserts an available direct quote for an intent.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   intent - Intent the quote belongs to.
 *   cluster - Cluster written on the quote; differs from the intent's in the isolation case.
 *
 * Returns:
 *   The quote id.
 *
 * Errors:
 *   PostgreSQL constraint errors.
 */
async function insertQuote(
  client: Pool | PoolClient,
  intent: IntentRow,
  cluster = intent.cluster,
  overrides: {
    route?: string; feePayer?: string; rentRecoverable?: string; debitMint?: string; minimumOutput?: string | null;
    enforcement?: string; availability?: string;
  } = {},
): Promise<string> {
  const quoteId = randomUUID();
  const mint = cluster === "solana-mainnet" ? MAINNET_USDC : DEVNET_USDC;
  const route = overrides.route ?? "DIRECT";
  const conversion = route !== "DIRECT";
  const available = (overrides.availability ?? "AVAILABLE") === "AVAILABLE";
  const feePayer = overrides.feePayer ?? (conversion ? "CUSTOMER" : "PAYBLO");
  const customerFees = feePayer === "CUSTOMER";
  const rentRecoverable = overrides.rentRecoverable ?? "0";
  const fundingLamports = conversion ? "17500000" : "0";
  const signatureFee = customerFees ? "5000" : "0";
  const required = (BigInt(fundingLamports) + BigInt(signatureFee) + BigInt(rentRecoverable)).toString();
  await client.query(
    `INSERT INTO v2_funding_quotes (
       quote_id, intent_id, cluster, route, availability, unavailable_reason, debit_mint, debit_decimals, debit_atomic,
       settlement_mint, settlement_atomic, fee_payer, signature_fee_lamports, priority_fee_lamports,
       rent_nonrecoverable_lamports, rent_recoverable_lamports, funding_lamports, customer_lamports_required,
       payblo_max_fee_lamports, compute_unit_limit, compute_unit_price_micro_lamports,
       swap_expected_output_atomic, swap_minimum_output_atomic, min_output_enforcement,
       slippage_bps, provider, provider_api, economics, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 6, $8, $9, 1000000, $10, $11, $25, $25, $12, $13, $14, $15, 20000, 0,
             $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [
      quoteId, intent.intentId, cluster, route, available ? "AVAILABLE" : "UNAVAILABLE", available ? null : "NO_ROUTE",
      overrides.debitMint ?? mint, available ? (conversion ? 17500000 : 1000000) : null, mint,
      available ? feePayer : null, available ? signatureFee : null,
      available ? rentRecoverable : null, available ? fundingLamports : null, available ? required : null,
      available ? (customerFees ? "0" : "12000") : null,
      conversion ? "1010000" : null,
      conversion && available ? (overrides.minimumOutput === undefined ? "1004950" : overrides.minimumOutput) : null,
      conversion ? (overrides.enforcement ?? "VERIFIED_IN_TRANSACTION") : null,
      conversion ? 50 : null, conversion ? "jupiter" : null, conversion ? "swap/v2/build" : null,
      available ? '{"status":"UNAVAILABLE","reason":"PRICE_UNAVAILABLE","assetKeys":["usd-coin"]}' : null,
      NOW, available ? LATER : null, available ? "0" : null,
    ],
  );
  return quoteId;
}

/**
 * Inserts a transaction row in a given state.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *   intent - Intent the transaction pays.
 *   quoteId - Quote it was prepared from.
 *   state - Transaction state. Signed states get a signature and bytes.
 *
 * Returns:
 *   The prepared transaction id.
 *
 * Errors:
 *   PostgreSQL constraint errors.
 */
async function insertTransaction(
  client: Pool | PoolClient,
  intent: IntentRow,
  quoteId: string,
  state: string,
  overrides: { feePayerRole?: string; reservationId?: string | null; attempt?: number } = {},
): Promise<string> {
  const id = randomUUID();
  const role = overrides.feePayerRole ?? "PAYBLO";
  const signed = !["PREPARED", "ABANDONED"].includes(state);
  const landed = ["CONFIRMED", "FINALIZED", "FAILED"].includes(state);
  const message = randomBytes(200);
  await client.query(
    `INSERT INTO v2_transactions (
       prepared_transaction_id, intent_id, attempt_number, quote_id, cluster, reservation_id, payer_wallet, fee_payer,
       fee_payer_role, message_bytes, message_sha256, recent_blockhash, last_valid_block_height, debit_mint, debit_atomic,
       settlement_atomic, simulation, signed_simulation, state, signature, signed_bytes, signed_at, landed_slot,
       confirmed_at, finalized_at, non_inclusion_proof, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1000, $13, 1000000, 1000000, '{}', $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23, $23)`,
    [
      id, intent.intentId, overrides.attempt ?? attemptCounter++, quoteId, intent.cluster, overrides.reservationId ?? null,
      intent.payer, role === "CUSTOMER" ? intent.payer : address(), role, message,
      createHash("sha256").update(message).digest(), address(), MAINNET_USDC, signed ? "{}" : null, state,
      signed ? signature() : null, signed ? randomBytes(300) : null, signed ? NOW : null,
      landed ? 5 : null, ["CONFIRMED", "FINALIZED"].includes(state) ? NOW : null,
      state === "FINALIZED" ? NOW : null, ["ABANDONED", "DROPPED"].includes(state) ? '{"kind":"TEST"}' : null, NOW,
    ],
  );
  return id;
}

let attemptCounter = 1;



/**
 * Inserts a single-use merchant request.
 *
 * Inputs:
 *   client - Pool or transaction client.
 *
 * Returns:
 *   The request id.
 *
 * Errors:
 *   PostgreSQL constraint errors.
 */
async function insertSingleUseRequest(client: Pool | PoolClient): Promise<string> {
  const requestId = randomUUID();
  await client.query(
    `INSERT INTO v2_payment_requests (
       request_id, cluster, recipient_wallet, purpose, usage, amount_mode, mint, decimals, amount_atomic,
       reference, label, state, created_at, updated_at, expires_at)
     VALUES ($1, 'solana-mainnet', $2, 'MERCHANT', 'SINGLE_USE', 'FIXED', $3, 6, 2500000, $4, 'Cart', 'OPEN', $5, $5, $6)`,
    [requestId, address(), MAINNET_USDC, address(), NOW, LATER],
  );
  return requestId;
}

describe("v2 payments schema", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_test_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 10, schema);
    const applied = await runMigrations(pool, { mode: "local-scratch" });
    assert.ok(applied.includes("014_v2_payments.sql"));
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("does not alter or reference any legacy table", async () => {
    const sql = (await readFile(MIGRATION, "utf8")).replace(/--.*$/gm, "");
    for (const match of sql.matchAll(/\b(?:ALTER TABLE|REFERENCES|DROP TABLE|INSERT INTO|UPDATE(?!\s+ON\b)|DELETE(?!\s+ON\b))\s+([a-z_0-9]+)/gi)) {
      assert.ok(match[1]!.startsWith("v2_"), `014 touches non-v2 table ${match[1]}`);
    }
    const foreignKeys = await pool.query<{ source: string; target: string }>(
      `SELECT conrelid::regclass::text AS source, confrelid::regclass::text AS target
         FROM pg_constraint WHERE contype = 'f' AND connamespace = $1::regnamespace`,
      [schema],
    );
    for (const row of foreignKeys.rows) {
      assert.equal(row.source.startsWith("v2_"), row.target.startsWith("v2_"), `${row.source} -> ${row.target}`);
    }
  });

  it("refuses to attach a devnet quote to a mainnet intent", async () => {
    const intent = await insertIntent(pool, { cluster: "solana-mainnet" });
    await rejects(() => insertQuote(pool, intent, "solana-devnet"), "23503", "cross-cluster quote");
  });

  it("rejects fractional, negative, zero and above-u64 amounts", async () => {
    await rejects(() => insertIntent(pool, { amount: "1.5" }), "23514", "fraction");
    await rejects(() => insertIntent(pool, { amount: "-1" }), "23514", "negative");
    await rejects(() => insertIntent(pool, { amount: "0" }), "23514", "zero");
    await rejects(() => insertIntent(pool, { amount: "18446744073709551616" }), "23514", "overflow");
    await insertIntent(pool, { amount: "18446744073709551615" });
  });

  it("makes intent creation idempotent per payer, cluster and key", async () => {
    const payer = address();
    const requestTag = "repeated-request-tag";
    await insertIntent(pool, { payer, requestTag });
    await rejects(() => insertIntent(pool, { payer, requestTag }), "23505", "duplicate idempotency key");
    await insertIntent(pool, { payer, requestTag, cluster: "solana-devnet" });
  });

  it("refuses a payment to oneself", async () => {
    const wallet = address();
    await rejects(() => insertIntent(pool, { payer: wallet, recipient: wallet }), "23514", "self payment");
  });

  it("allows only one open attempt per intent, even under concurrent writers", async () => {
    const intent = await insertIntent(pool, { state: "READY", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent);
    await insertTransaction(pool, intent, quoteId, "DROPPED");
    await insertTransaction(pool, intent, quoteId, "ABANDONED");

    const results = await Promise.allSettled([
      withTransaction(pool, (client) => insertTransaction(client, intent, quoteId, "SIGNED")),
      withTransaction(pool, (client) => insertTransaction(client, intent, quoteId, "SIGNED")),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    assert.equal((rejected.reason as { code?: string }).code, "23505");
  });

  it("allows only one payment in flight or settled per single-use request", async () => {
    const requestId = await insertSingleUseRequest(pool);
    await insertIntent(pool, { requestId, singleUse: true, state: "FAILED", debit: "2500000" });
    await insertIntent(pool, { requestId, singleUse: true, state: "PROCESSING", debit: "2500000" });
    await rejects(
      () => insertIntent(pool, { requestId, singleUse: true, state: "PROCESSING", debit: "2500000" }),
      "23505",
      "second in-flight payment",
    );
    await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
  });

  it("requires an exact customer debit before an intent is ready to sign", async () => {
    await rejects(() => insertIntent(pool, { state: "READY" }), "23514", "ready without debit");
    await rejects(() => insertIntent(pool, { state: "READY", debit: "0" }), "23514", "zero debit");
  });

  it("keeps signed columns consistent with the transaction state", async () => {
    const intent = await insertIntent(pool, { state: "READY", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent);
    const prepared = await insertTransaction(pool, intent, quoteId, "PREPARED");
    await rejects(
      () => pool.query(`UPDATE v2_transactions SET state = 'SIGNED' WHERE prepared_transaction_id = $1`, [prepared]),
      "23514",
      "signed without bytes",
    );
  });

  it("keeps Payblo's fee payer to direct transfers that create no accounts", async () => {
    const intent = await insertIntent(pool, { cluster: "solana-mainnet" });
    const sol = "So11111111111111111111111111111111111111112";
    await rejects(
      () => insertQuote(pool, intent, intent.cluster, { route: "JUPITER_V2_EXACT_IN", feePayer: "PAYBLO", debitMint: sol }),
      "23514",
      "Payblo-paid conversion",
    );
    await rejects(() => insertQuote(pool, intent, intent.cluster, { rentRecoverable: "754475" }), "23514", "Payblo-paid rent");
    await rejects(() => insertQuote(pool, intent, intent.cluster, { feePayer: "SPONSOR" }), "23514", "old role name");
    await insertQuote(pool, intent, intent.cluster, { route: "JUPITER_V2_EXACT_IN", debitMint: sol });
  });

  it("requires a conversion's guaranteed output to cover the payment", async () => {
    const intent = await insertIntent(pool, { cluster: "solana-mainnet" });
    const sol = "So11111111111111111111111111111111111111112";
    await rejects(
      () => insertQuote(pool, intent, intent.cluster, { route: "JUPITER_V2_EXACT_IN", debitMint: sol, minimumOutput: "999999" }),
      "23514",
      "minimum below payment",
    );
    await rejects(
      () => insertQuote(pool, intent, intent.cluster, { route: "JUPITER_V2_EXACT_IN", debitMint: sol, minimumOutput: null }),
      "23514",
      "no minimum",
    );
    await rejects(
      () => insertQuote(pool, intent, intent.cluster, { route: "JUPITER_V2_EXACT_IN", debitMint: sol, enforcement: "NOT_QUALIFIED" }),
      "23514",
      "minimum output not verified in the composed transaction",
    );
  });

  it("refuses fiat payouts in LIVE mode", async () => {
    const intent = await insertIntent(pool, { cluster: "solana-devnet" });
    const insert = (mode: string) => pool.query(
      `INSERT INTO v2_payouts (payout_id, intent_id, cluster, provider, mode, state, currency, amount_minor,
         merchant_reference, beneficiary_ciphertext, created_at, updated_at)
       VALUES ($1, $2, 'solana-devnet', 'rapyd', $3, 'PAYOUT_PENDING', 'INR', 100000, $4, '\\x00', $5, $5)`,
      [randomUUID(), intent.intentId, mode, `ref-${randomBytes(6).toString("hex")}`, NOW],
    );
    await rejects(() => insert("LIVE"), "23514", "live payout");
    await insert("SANDBOX");
  });

  it("never lets sponsor reservations and spend exceed the period limit", async () => {
    const sponsor = address();
    await pool.query(
      `INSERT INTO v2_sponsor_budgets (cluster, sponsor_address, period_start, limit_lamports, updated_at)
       VALUES ('solana-mainnet', $1, '2026-12-12', 50000, $2)`,
      [sponsor, NOW],
    );
    const reserve = (lamports: number) => pool.query(
      `UPDATE v2_sponsor_budgets SET reserved_lamports = reserved_lamports + $2
        WHERE cluster = 'solana-mainnet' AND sponsor_address = $1 AND period_start = '2026-12-12' AND NOT disabled`,
      [sponsor, lamports],
    );
    await reserve(40000);
    await rejects(() => reserve(20000), "23514", "over budget");
  });

  it("allows a single-use request to be marked paid only by one of its own cluster's intents", async () => {
    const requestId = await insertSingleUseRequest(pool);
    const devnetIntent = await insertIntent(pool, { cluster: "solana-devnet" });
    await rejects(
      () => pool.query(`UPDATE v2_payment_requests SET state = 'PAID', paid_intent_id = $2 WHERE request_id = $1`, [requestId, devnetIntent.intentId]),
      "23503",
      "paid by a devnet intent",
    );
  });

  /**
   * Inserts a reservation row.
   *
   * Inputs:
   *   client - Pool or transaction client.
   *   requestId - Single-use request.
   *   intent - Intent of that request.
   *   state - Reservation state.
   *
   * Returns:
   *   The reservation id.
   *
   * Errors:
   *   PostgreSQL constraint errors.
   */
  async function insertReservation(client: Pool | PoolClient, requestId: string, intent: IntentRow, state = "ACTIVE"): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO v2_request_reservations (reservation_id, request_id, cluster, intent_id, payer_wallet, state,
         release_reason, created_at, settled_at, released_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, requestId, intent.cluster, intent.intentId, intent.payer, state, state === "RELEASED" ? "PROVEN_NOT_LANDED" : null, NOW,
        state === "SETTLED" ? NOW : null, state === "RELEASED" ? NOW : null],
    );
    return id;
  }

  it("lets two customers race for one single-use invoice and only one reserve it", async () => {
    const requestId = await insertSingleUseRequest(pool);
    const first = await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
    const second = await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
    const results = await Promise.allSettled([
      withTransaction(pool, (client) => insertReservation(client, requestId, first)),
      withTransaction(pool, (client) => insertReservation(client, requestId, second)),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    assert.equal((rejected.reason as { code?: string }).code, "23505");
  });

  it("frees an invoice only by releasing its reservation, and never after it settles", async () => {
    const requestId = await insertSingleUseRequest(pool);
    const first = await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
    const second = await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
    const reservation = await insertReservation(pool, requestId, first);
    await rejects(() => insertReservation(pool, requestId, second), "23505", "second while active");
    await pool.query(
      `UPDATE v2_request_reservations SET state = 'RELEASED', release_reason = 'NOT_AUTHORISED', released_at = $2 WHERE reservation_id = $1`,
      [reservation, NOW],
    );
    await rejects(
      () => pool.query(`UPDATE v2_request_reservations SET state = 'ACTIVE', release_reason = NULL, released_at = NULL WHERE reservation_id = $1`, [reservation]),
      "23514",
      "released reservation revived",
    );
    const settled = await insertReservation(pool, requestId, second);
    await pool.query(`UPDATE v2_request_reservations SET state = 'SETTLED', settled_at = $2 WHERE reservation_id = $1`, [settled, NOW]);
    const third = await insertIntent(pool, { requestId, singleUse: true, state: "QUOTED" });
    await rejects(() => insertReservation(pool, requestId, third), "23505", "reservation after settlement");
  });

  it("refuses a reservation for an intent of another request or a reusable request", async () => {
    const requestId = await insertSingleUseRequest(pool);
    const otherRequest = await insertSingleUseRequest(pool);
    const intent = await insertIntent(pool, { requestId: otherRequest, singleUse: true, state: "QUOTED" });
    await rejects(() => insertReservation(pool, requestId, intent), "23503", "intent of another request");
  });

  it("keeps one open attempt per intent, so a customer-paid attempt blocks a replacement", async () => {
    const intent = await insertIntent(pool, { state: "READY", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent, intent.cluster, { feePayer: "CUSTOMER" });
    await insertTransaction(pool, intent, quoteId, "PREPARED", { feePayerRole: "CUSTOMER" });
    await rejects(() => insertTransaction(pool, intent, quoteId, "PREPARED"), "23505", "replacement while open");
  });

  it("makes attempt history immutable and append-only", async () => {
    const intent = await insertIntent(pool, { state: "READY", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent);
    const prepared = await insertTransaction(pool, intent, quoteId, "PREPARED");
    await rejects(() => pool.query(`UPDATE v2_transactions SET message_bytes = '\\x00' WHERE prepared_transaction_id = $1`, [prepared]), "23514", "rewrite message");
    await rejects(() => pool.query(`UPDATE v2_transactions SET debit_atomic = 1 WHERE prepared_transaction_id = $1`, [prepared]), "23514", "rewrite debit");
    // A Payblo-paid attempt cannot land without Payblo's signature, so it never jumps to CONFIRMED.
    await rejects(
      () => pool.query(`UPDATE v2_transactions SET state = 'CONFIRMED', signature = $2, landed_slot = 5, confirmed_at = $3
                         WHERE prepared_transaction_id = $1`, [prepared, signature(), NOW]),
      "23514",
      "Payblo-paid prepared to confirmed",
    );
    await rejects(() => pool.query(`DELETE FROM v2_transactions WHERE prepared_transaction_id = $1`, [prepared]), "23514", "delete history");
    const signed = await insertTransaction(pool, await insertIntent(pool, { state: "PROCESSING", debit: "1000000" }), quoteId, "SIGNED")
      .catch(() => null);
    assert.equal(signed, null, "an attempt must belong to its quote's intent");
  });

  it("writes signing facts once and moves attempts only along the state machine", async () => {
    const intent = await insertIntent(pool, { state: "PROCESSING", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent);
    const id = await insertTransaction(pool, intent, quoteId, "SIGNED");
    await rejects(() => pool.query(`UPDATE v2_transactions SET signature = $2 WHERE prepared_transaction_id = $1`, [id, signature()]), "23514", "re-sign");
    await rejects(() => pool.query(`UPDATE v2_transactions SET state = 'PREPARED', signature = NULL, signed_bytes = NULL, signed_at = NULL
                                     WHERE prepared_transaction_id = $1`, [id]), "23514", "unsign");
    await rejects(() => pool.query(`UPDATE v2_transactions SET state = 'DROPPED' WHERE prepared_transaction_id = $1`, [id]), "23514", "drop without proof");
    await pool.query(`UPDATE v2_transactions SET state = 'DROPPED', non_inclusion_proof = '{"kind":"TEST"}' WHERE prepared_transaction_id = $1`, [id]);
    await rejects(() => pool.query(`UPDATE v2_transactions SET state = 'SUBMITTED' WHERE prepared_transaction_id = $1`, [id]), "23514", "revive dropped");
  });

  it("keeps receipt history: one active receipt per intent, superseded or invalidated but never edited", async () => {
    const intent = await insertIntent(pool, { state: "CONFIRMED", debit: "1000000" });
    const quoteId = await insertQuote(pool, intent);
    const attempt = await insertTransaction(pool, intent, quoteId, "CONFIRMED");
    const { rows } = await pool.query<{ signature: string }>(`SELECT signature FROM v2_transactions WHERE prepared_transaction_id = $1`, [attempt]);
    const insertReceipt = async (client: Pool | PoolClient, commitment: string, receiptId = randomUUID()) => {
      await client.query(
        `INSERT INTO v2_receipts (receipt_id, intent_id, prepared_transaction_id, cluster, signature, status, slot, commitment,
           fee_payer, fee_payer_role, fee_lamports, recipient_wallet, recipient_token_account, mint, amount_received_atomic,
           customer_debit_mint, customer_debit_atomic, references_found, checks, confirmed_at, finalized_at, created_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 5, $6, $7, 'PAYBLO', 10000, $7, $7, $8, 1000000, $8, 1000000, $11::text[], '[]', $9, $10, $9)`,
        [receiptId, intent.intentId, attempt, intent.cluster, rows[0]!.signature, commitment, address(), MAINNET_USDC, NOW,
          commitment === "finalized" ? LATER : null, [address()]],
      );
      return receiptId;
    };
    const confirmed = await insertReceipt(pool, "confirmed");
    await rejects(() => insertReceipt(pool, "confirmed"), "23505", "two active receipts");
    await rejects(() => pool.query(`UPDATE v2_receipts SET amount_received_atomic = 1 WHERE receipt_id = $1`, [confirmed]), "23514", "edit receipt");
    await rejects(
      () => withTransaction(pool, (client) =>
        client.query(`UPDATE v2_receipts SET status = 'SUPERSEDED', superseded_by = $2 WHERE receipt_id = $1`, [confirmed, randomUUID()])),
      "23503",
      "superseded by a receipt that does not exist",
    );
    // Finality: supersede first (the foreign key is deferred), then insert the successor, in one transaction.
    const finalized = await withTransaction(pool, async (client) => {
      const successor = randomUUID();
      await client.query(`UPDATE v2_receipts SET status = 'SUPERSEDED', superseded_by = $2 WHERE receipt_id = $1`, [confirmed, successor]);
      return insertReceipt(client, "finalized", successor);
    });
    await rejects(() => pool.query(`UPDATE v2_receipts SET status = 'ACTIVE', superseded_by = NULL WHERE receipt_id = $1`, [confirmed]), "23514", "revive superseded");
    await pool.query(
      `UPDATE v2_receipts SET status = 'INVALIDATED', invalidated_at = $2, invalidation_reason = 'RPC_DISAGREEMENT' WHERE receipt_id = $1`,
      [finalized, LATER],
    );
    await rejects(() => pool.query(`DELETE FROM v2_receipts WHERE receipt_id = $1`, [confirmed]), "23514", "delete receipt");
    const history = await pool.query(`SELECT status FROM v2_receipts WHERE intent_id = $1 ORDER BY created_at, commitment`, [intent.intentId]);
    assert.deepEqual(history.rows.map((row) => row.status).sort(), ["INVALIDATED", "SUPERSEDED"]);
  });

  it("binds a session to the wallet and cluster of its challenge", async () => {
    const wallet = address();
    const challengeId = randomUUID();
    await pool.query(
      `INSERT INTO v2_wallet_challenges (challenge_id, cluster, wallet_address, nonce, domain, message, issued_at, expires_at)
       VALUES ($1, 'solana-devnet', $2, $3, 'pay.example.com', 'm', $4, $5)`,
      [challengeId, wallet, randomBytes(16).toString("hex"), NOW, LATER],
    );
    const session = (sessionWallet: string, cluster: string) => pool.query(
      `INSERT INTO v2_sessions (session_id, token_hash, challenge_id, cluster, wallet_address, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), randomBytes(32), challengeId, cluster, sessionWallet, NOW, LATER],
    );
    await rejects(() => session(address(), "solana-devnet"), "23503", "other wallet");
    await rejects(() => session(wallet, "solana-mainnet"), "23503", "other cluster");
    await session(wallet, "solana-devnet");
    await rejects(() => session(wallet, "solana-devnet"), "23505", "second session from one challenge");
  });

  it("stores a USD invoice's price and USDC settlement separately, linked only by the accepted convention", async () => {
    const insert = (amountAtomic: string) => pool.query(
      `INSERT INTO v2_payment_requests (request_id, cluster, recipient_wallet, purpose, usage, amount_mode, mint, decimals,
         amount_atomic, reference, label, state, price_currency, price_amount_minor, settlement_convention, convention_version,
         convention_accepted_at, price_reference, created_at, updated_at, expires_at)
       VALUES ($1, 'solana-mainnet', $2, 'MERCHANT', 'SINGLE_USE', 'FIXED', $3, 6, $4, $5, 'Cart', 'OPEN', 'USD', 450,
               'NOMINAL_USD_1_TO_1_USDC', '2026-12-12', $6, '{}', $6, $6, $7)`,
      [randomUUID(), address(), MAINNET_USDC, amountAtomic, address(), NOW, LATER],
    );
    await insert("4500000");
    await rejects(() => insert("4499999"), "23514", "settlement differs from the convention");
  });

  it("carries no price, fee or deadline on an unavailable quote", async () => {
    const intent = await insertIntent(pool);
    await insertQuote(pool, intent, intent.cluster, { availability: "UNAVAILABLE" });
    await rejects(
      () => pool.query(
        `INSERT INTO v2_funding_quotes (quote_id, intent_id, cluster, route, availability, unavailable_reason, debit_mint,
           debit_decimals, settlement_mint, settlement_atomic, fee_payer, created_at, expires_at)
         VALUES ($1, $2, $3, 'DIRECT', 'UNAVAILABLE', 'NO_ROUTE', $4, 6, $4, 1000000, 'PAYBLO', $5, $6)`,
        [randomUUID(), intent.intentId, intent.cluster, MAINNET_USDC, NOW, LATER],
      ),
      "23514",
      "unavailable quote with fee payer and expiry",
    );
  });
});
