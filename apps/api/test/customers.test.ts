import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { OrderState, ProviderStatus, type Bytes32 } from "@payblo/shared";
import { buildApp } from "../src/app.ts";
import { loadPersistenceConfig } from "../src/config.ts";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import { applyChainObservation, type ChainObservation } from "../src/orders.ts";

const DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const REQUESTER = `0x${"12".repeat(20)}` as const;
const PAYER = `0x${"34".repeat(20)}` as const;
const OUTSIDER = `0x${"56".repeat(20)}` as const;
const VAULT = `0x${"ab".repeat(20)}` as const;
const ASSET = `0x${"cd".repeat(20)}` as const;
const REQUESTER_TOKEN = "r".repeat(32);
const PAYER_TOKEN = "p".repeat(32);
const OUTSIDER_TOKEN = "o".repeat(32);
const SHARED_WALLET_TOKEN = "s".repeat(32);
const API_TOKENS = `${REQUESTER_TOKEN}:requester:${REQUESTER},${PAYER_TOKEN}:payer:${PAYER},${OUTSIDER_TOKEN}:outsider:${OUTSIDER}`;
const configEnv = { RECIPIENT_ENCRYPTION_KEY: "46".repeat(32), API_TOKENS, DATABASE_URL };
let pool: Pool;
let app: FastifyInstance;
let schema: string;

/** Sends one Fastify injection without binding a public port.
 * Inputs: method, url, token, payload - Request fixture. Returns: Response. Errors: Injection failure.
 */
function call(method: "POST" | "GET" | "PUT" | "DELETE" | "OPTIONS", url: string, token?: string, payload?: object) {
  return app.inject({ method, url, headers: { origin: "http://localhost:3000", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(payload ? { payload } : {}) });
}

/** Builds a test request. Inputs: fields - Optional field overrides. Returns: New request fixture. Errors: None. */
function draft(fields: Record<string, unknown> = {}) {
  return { idempotencyKey: randomUUID(), payerAddress: PAYER, recipient: "private.recipient@upi",
    amount: "15000", currency: "INR", purpose: "rent", ...fields };
}

/** Builds existing intent terms for a request or contact.
 * Inputs: source - Scoped destination reference. fields - Optional overrides. Returns: Reviewed intent fixture. Errors: None.
 */
function intent(source: object, fields: Record<string, unknown> = {}) {
  return { ...source, idempotencyKey: randomUUID(), maxDebitUsdc: "2000000", maxFeeUsdc: "10000",
    minInrPaise: "15000", riskPreference: "BALANCED", settlementAsset: ASSET,
    deadlineSeconds: String(Math.floor(Date.now() / 1000) + 600), ...fields };
}

/** Produces a test-only identifier. Inputs: None. Returns: Hex fixture. Errors: None. */
function hex32(): Bytes32 { return `0x${randomBytes(32).toString("hex")}`; }

describe("customer contacts and payment requests (PostgreSQL)", { skip: !DATABASE_URL && "TEST_DATABASE_URL is required" }, () => {
  before(async () => {
    schema = `payblo_customer_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(DATABASE_URL);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(DATABASE_URL, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
    const config = loadPersistenceConfig(configEnv);
    app = buildApp({ deps: { pool, config, market: {
      settlementToken: ASSET, readAgents: async () => [],
      readRate: async (now) => ({
        source: "CHAINLINK", market: "OPEN", paisePerToken: 8_000n, tokenDecimals: 6, observedAt: now,
        fx: { paiseNumerator: 8_000n, usdcDenominator: 1_000_000n, observedAt: now, maxAgeSeconds: 60n },
        inrUsd: { chainId: 296n, updatedAt: now, answer: 1n, decimals: 8, feed: ASSET, description: "Test feed", roundId: 1n },
        usdcUsd: { chainId: 296n, updatedAt: now, answer: 1n, decimals: 8, feed: ASSET, description: "Test feed", roundId: 1n },
      }),
    } } });
  });

  after(async () => {
    await app.close();
    await pool.end();
    const bootstrap = createPool(DATABASE_URL);
    await bootstrap.query(`DROP SCHEMA ${schema} CASCADE`);
    await bootstrap.end();
  });

  it("encrypts contacts, binds revisions and isolates all operations by account", async () => {
    assert.equal((await call("GET", "/contacts")).statusCode, 401);
    const cors = await call("OPTIONS", "/contacts");
    assert.equal(cors.statusCode, 204);
    assert.equal(cors.headers["access-control-allow-methods"], "GET, POST");
    assert.equal((await call("POST", "/contacts", REQUESTER_TOKEN, { name: "Invalid", upi: "wrong" })).statusCode, 422);
    const created = await call("POST", "/contacts", REQUESTER_TOKEN, { name: "Friend", upi: "first.secret@upi", payerAddress: PAYER });
    assert.equal(created.statusCode, 201, created.body);
    const { id, version } = created.json();
    const encrypted = (await pool.query("SELECT recipient_ciphertext, recipient_iv, recipient_tag FROM contacts WHERE id = $1", [id])).rows[0];
    assert.ok(!encrypted.recipient_ciphertext.includes("first.secret@upi"));
    assert.equal(encrypted.recipient_iv.length, 12);
    assert.equal(encrypted.recipient_tag.length, 16);
    assert.ok(!created.body.includes("first.secret"));
    assert.equal((await call("GET", "/contacts", PAYER_TOKEN)).json().contacts.length, 0);
    assert.equal((await call("PUT", `/contacts/${id}`, PAYER_TOKEN, { name: "Intruder", version })).statusCode, 404);
    assert.equal((await call("DELETE", `/contacts/${id}`, PAYER_TOKEN, { version })).statusCode, 404);
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, intent({ contactId: id, contactVersion: version }))).statusCode, 404);
    const update = await call("PUT", `/contacts/${id}`, REQUESTER_TOKEN, { name: "Friend", upi: "second.secret@upi", version });
    assert.equal(update.statusCode, 200, update.body);
    const next = update.json();
    assert.equal(next.version, 2);
    const read = await call("GET", "/contacts", REQUESTER_TOKEN);
    assert.equal(read.json().contacts[0].destination, next.destination);
    assert.ok(!read.body.includes("second.secret"));
    assert.equal((await call("POST", "/intents", REQUESTER_TOKEN, intent({ contactId: id, contactVersion: version }))).statusCode, 409);
    const selected = await call("POST", "/intents", REQUESTER_TOKEN, intent({ contactId: id, contactVersion: next.version }));
    assert.equal(selected.statusCode, 201, selected.body);
    assert.equal((await call("DELETE", `/contacts/${id}`, REQUESTER_TOKEN, { version })).statusCode, 409);
    assert.equal((await call("DELETE", `/contacts/${id}`, REQUESTER_TOKEN, { version: next.version })).statusCode, 204);
    assert.equal((await call("GET", "/orders/" + selected.json().intentId, REQUESTER_TOKEN)).statusCode, 200);
  });

  it("acknowledges one concurrent request and isolates list, review, and decline", async () => {
    assert.equal((await call("POST", "/payment-requests", REQUESTER_TOKEN, draft({ currency: "EUR" }))).statusCode, 422);
    assert.equal((await call("POST", "/payment-requests", REQUESTER_TOKEN, draft({ amount: "0" }))).statusCode, 422);
    assert.equal((await call("POST", "/payment-requests", REQUESTER_TOKEN, draft({ payerAddress: REQUESTER }))).statusCode, 422);
    const payload = draft();
    const sent = await Promise.all([call("POST", "/payment-requests", REQUESTER_TOKEN, payload), call("POST", "/payment-requests", REQUESTER_TOKEN, payload)]);
    assert.deepEqual(sent.map((response) => response.statusCode).sort(), [200, 201]);
    const { id } = sent[0]!.json();
    assert.equal(sent[1]!.json().id, id);
    assert.equal(sent[0]!.json().direction, "OUTGOING");
    assert.ok(!sent[0]!.body.includes(payload.recipient));
    const read = await call("GET", `/payment-requests/${id}`, PAYER_TOKEN);
    assert.equal(read.json().direction, "INCOMING");
    assert.equal(read.json().purpose, "rent");
    assert.equal(read.json().amount, "15000");
    assert.equal((await call("POST", "/payment-requests", REQUESTER_TOKEN, { ...payload, amount: "16000" })).statusCode, 409);
    assert.equal((await call("GET", "/payment-requests", OUTSIDER_TOKEN)).json().length, 0);
    assert.equal((await call("GET", `/payment-requests/${id}`, OUTSIDER_TOKEN)).statusCode, 404);
    assert.equal((await call("POST", "/intents", REQUESTER_TOKEN, intent({ paymentRequestId: id }))).statusCode, 404);
    assert.equal((await call("POST", `/payment-requests/${id}/decline`, REQUESTER_TOKEN)).statusCode, 404);
    assert.equal((await call("POST", `/payment-requests/${id}/decline`, PAYER_TOKEN)).json().status, "DECLINED");
    assert.equal((await call("POST", `/payment-requests/${id}/decline`, PAYER_TOKEN)).json().status, "DECLINED");
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, intent({ paymentRequestId: id }))).statusCode, 409);
    const expires = await call("POST", "/payment-requests", REQUESTER_TOKEN, draft());
    const expiredId = expires.json().id;
    await pool.query("UPDATE payment_requests SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1", [expiredId]);
    assert.equal((await call("GET", `/payment-requests/${expiredId}`, PAYER_TOKEN)).json().status, "EXPIRED");
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, intent({ paymentRequestId: expiredId }))).statusCode, 409);
    assert.equal((await call("POST", `/payment-requests/${expiredId}/decline`, PAYER_TOKEN)).statusCode, 409);
  });

  it("locks one reviewed USDC-denominated authorization and checks the trusted INR floor", async () => {
    const sent = await call("POST", "/payment-requests", REQUESTER_TOKEN, draft({ currency: "USDC", amount: "10000000", purpose: "tuition" }));
    assert.equal(sent.statusCode, 201, sent.body);
    const { id } = sent.json();
    const body = intent({ paymentRequestId: id }, { maxDebitUsdc: "10010000", minInrPaise: "80000" });
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, { ...body, maxDebitUsdc: "10000000" })).statusCode, 422);
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, { ...body, minInrPaise: "79999" })).statusCode, 422);
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, { ...body, recipient: "other@upi" })).statusCode, 422);
    const linked = await Promise.all([call("POST", "/intents", PAYER_TOKEN, body), call("POST", "/intents", PAYER_TOKEN, { ...body, idempotencyKey: randomUUID() })]);
    assert.deepEqual(linked.map((response) => response.statusCode).sort(), [200, 201], linked.map((response) => response.body).join("\n"));
    assert.equal(linked[0]!.json().intentId, linked[1]!.json().intentId);
    const payer = await call("GET", `/payment-requests/${id}`, PAYER_TOKEN);
    assert.equal(payer.json().status, "AWAITING_WALLET");
    assert.equal(payer.json().authorization.intentId, linked[0]!.json().intentId);
    assert.equal((await call("GET", `/payment-requests/${id}`, REQUESTER_TOKEN)).json().authorization, null);
    assert.equal((await call("POST", `/payment-requests/${id}/decline`, PAYER_TOKEN)).statusCode, 409);
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, { ...body, minInrPaise: "81000" })).statusCode, 409);
    const stored = await pool.query("SELECT purpose, recipient_ciphertext FROM intents WHERE intent_id = $1", [payer.json().authorization.intentId]);
    assert.equal(stored.rows[0].purpose, "EDUCATION");
    assert.ok(!stored.rows[0].recipient_ciphertext.includes("private.recipient"));
  });

  it("reveals a receiver receipt only after an observer-backed settlement for its linked intent", async () => {
    const sent = await call("POST", "/payment-requests", REQUESTER_TOKEN, draft());
    const { id } = sent.json();
    assert.equal((await call("POST", "/intents", PAYER_TOKEN, intent({ paymentRequestId: id }, { minInrPaise: "14999" }))).statusCode, 422);
    const linked = await call("POST", "/intents", PAYER_TOKEN, intent({ paymentRequestId: id }));
    assert.equal(linked.statusCode, 201, linked.body);
    const intentId: Bytes32 = linked.json().intentId;
    const orderId = hex32();
    const fields = {
      chainId: 296n, orderId, intentId, ownerAddress: PAYER, vaultAddress: VAULT,
      logIndex: 0, txIndex: 0, settlerAddress: null, providerRefHash: null, providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false, setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: false,
    } as const;
    /** Sends one fixture observation through the existing projection. Inputs: patch - Stage fields.
     * Returns: Completed database transaction. Errors: Projection failure.
     */
    async function observe(patch: Partial<ChainObservation>): Promise<void> {
      await withTransaction(pool, async (tx) => {
        await applyChainObservation(tx, { ...fields, state: OrderState.LOCKED, kind: "OrderCreated", attempt: 0n,
          txHash: hex32(), blockHash: hex32(), blockNumber: 1n, ...patch });
      });
    }
    await observe({});
    const path = `/orders/${orderId}`;
    assert.equal((await call("GET", `/payment-requests/${id}`, REQUESTER_TOKEN)).json().status, "PROCESSING");
    assert.equal((await call("GET", path, REQUESTER_TOKEN)).statusCode, 404);
    await pool.query("UPDATE orders SET state = 'SETTLED' WHERE order_id = $1", [orderId]);
    assert.equal((await call("GET", `/payment-requests/${id}`, REQUESTER_TOKEN)).json().status, "PROCESSING");
    assert.equal((await call("GET", path, REQUESTER_TOKEN)).statusCode, 404);
    await pool.query("UPDATE orders SET state = 'LOCKED' WHERE order_id = $1", [orderId]);
    const attempt = { settlerAddress: OUTSIDER, recordsAttempt: true, attempt: 1n };
    await observe({ ...attempt, state: OrderState.ASSIGNED, kind: "QuoteAssigned", blockNumber: 2n });
    await observe({ ...attempt, state: OrderState.PAYING, kind: "PaymentInitiated", blockNumber: 3n, providerRefHash: hex32(), providerStatus: ProviderStatus.INITIATED });
    await observe({ ...attempt, state: OrderState.SETTLED, kind: "Settled", blockNumber: 4n,
      providerStatus: ProviderStatus.SUCCESS, setsProviderRefHash: false,
      terminalEvidence: { timestampSeconds: BigInt(Math.floor(Date.now() / 1000)), debitUsdc: 2_000_000n } });
    assert.equal((await call("GET", `/payment-requests/${id}`, REQUESTER_TOKEN)).json().status, "PAID");
    const receipt = await call("GET", path, REQUESTER_TOKEN);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.equal(receipt.json().direction, "RECEIVED");
    assert.equal(receipt.json().intent, undefined);
    assert.equal(receipt.json().settlement.debitUsdc, null);
    assert.ok(receipt.json().receipts.some((event: { kind: string }) => event.kind === "Settled"));
    assert.equal((await call("GET", path, OUTSIDER_TOKEN)).statusCode, 404);
    assert.equal((await call("GET", `/orders/${intentId}`, REQUESTER_TOKEN)).statusCode, 404);
    assert.equal((await call("GET", path, PAYER_TOKEN)).statusCode, 200);

    const shared = buildApp({ deps: { pool, config: loadPersistenceConfig({
      ...configEnv, API_TOKENS: API_TOKENS + `,${SHARED_WALLET_TOKEN}:samewallet:${PAYER}`,
    }) } });
    try {
      assert.equal((await shared.inject({ url: path, headers: { authorization: `Bearer ${SHARED_WALLET_TOKEN}` } })).statusCode, 404);
      assert.equal((await shared.inject({ url: `/payment-requests/${id}`, headers: { authorization: `Bearer ${SHARED_WALLET_TOKEN}` } })).statusCode, 404);
    } finally { await shared.close(); }
  });
});
