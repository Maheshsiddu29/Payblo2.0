import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { createRapydBeneficiaryAdapter } from "../src/v2/settlement/rapyd-beneficiaries.ts";
import { hex } from "./v2/fake-rapyd.ts";
import { FakeRapydBeneficiaries } from "./v2/fake-rapyd-beneficiaries.ts";
import { type Wallet, World } from "./v2/world.ts";

/**
 * M6.3: sender-owned remittance recipients over PostgreSQL with an in-memory provider. No provider call leaves the
 * process; no payout of any kind exists in this suite.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the recipients suite cannot run" : false;

let pool: Pool;
let schema: string;

/** Test-only bank numbers: a valid ABA checksum routing number and an account number that must never be stored. */
const ROUTING = "011000015";
const ACCOUNT = "000987654321";

const body = (overrides: Record<string, unknown> = {}) => ({
  country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", displayName: "Mum's checking",
  holder: { firstName: "Asha", lastName: "Rao" }, bank: { routingNumber: ROUTING, accountNumber: ACCOUNT }, ...overrides,
});

async function recipientsWorld(enabled = true) {
  const world = await new World(pool).init();
  const provider = new FakeRapydBeneficiaries();
  world.ctx.recipients = { enabled, provider: createRapydBeneficiaryAdapter({ accessKey: "rak_test", secretKey: "rsk_test" }, provider.transport) };
  const owner = await world.wallet(0n);
  const otherDevice: Wallet = await world.wallet(0n, 0n, owner.keyPair);
  const stranger = await world.wallet(0n);
  const create = (wallet: Wallet, payload: unknown = body(), key = randomUUID()) => world.call("POST", "/v2/remittance/recipients", wallet, payload, key);
  return { world, provider, owner, otherDevice, stranger, create };
}

describe("v2 remittance recipients (M6.3)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m6rr_${randomBytes(6).toString("hex")}`;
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

  it("is unavailable unless enabled with a qualified provider", async () => {
    const r = await recipientsWorld(false);
    const created = await r.create(r.owner);
    assert.equal(created.status, 403);
    assert.equal(parseApiErrorBody(created.json).code, "FIAT_PAYOUT_DISABLED");
    r.world.ctx.recipients = { enabled: true, provider: null };
    assert.equal((await r.create(r.owner)).status, 403, "enabled without a provider adapter is still unavailable");
    assert.equal(r.provider.creates().length, 0);
  });

  it("stores only the provider reference, last four digits and a name; the answer is masked; bank numbers are nowhere at rest", async () => {
    const r = await recipientsWorld();
    const key = randomUUID();
    const created = await r.create(r.owner, body(), key);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.accountLast4, "4321");
    assert.equal(created.json.verification.state, "VERIFIED");
    assert.deepEqual(created.json.provider, { name: "rapyd", environment: "SANDBOX" });
    const text = JSON.stringify(created.json);
    for (const secret of [ACCOUNT, ROUTING, "beneficiary_"]) assert.ok(!text.includes(secret), `response leaks ${secret.slice(0, 4)}…`);
    // Nothing stored anywhere in this schema holds the account or routing number.
    const dump = await pool.query(`SELECT string_agg(t::text, '|') AS all FROM (
        SELECT row_to_json(x)::text AS t FROM v2_remittance_recipients x
        UNION ALL SELECT row_to_json(y)::text FROM v2_idempotency_records y) z`);
    assert.ok(!String(dump.rows[0].all).includes(ACCOUNT), "account number at rest");
    assert.ok(!String(dump.rows[0].all).includes(ROUTING), "routing number at rest");
    // A retry with the same key answers with the same recipient and never registers the account twice.
    const replay = await r.create(r.owner, body(), key);
    assert.equal(replay.status, 201);
    assert.equal(replay.json.recipientId, created.json.recipientId);
    assert.equal(r.provider.creates().length, 1);
  });

  it("refuses malformed details without echoing them", async () => {
    const r = await recipientsWorld();
    const badRouting = await r.create(r.owner, body({ bank: { routingNumber: "011000016", accountNumber: ACCOUNT } }));
    assert.equal(badRouting.status, 400);
    assert.ok(!JSON.stringify(badRouting.json).includes(ACCOUNT) && !JSON.stringify(badRouting.json).includes("011000016"));
    assert.equal((await r.create(r.owner, body({ country: "IN", currency: "INR" }))).status, 400, "only the qualified corridor");
    assert.equal((await r.create(r.owner, body({ iban: "x" }))).status, 400, "unknown fields refused");
    assert.equal(r.provider.creates().length, 0);
  });

  it("shows the same recipients on a second device, and nothing to another wallet", async () => {
    const r = await recipientsWorld();
    const created = await r.create(r.owner);
    const id = created.json.recipientId as string;
    const onB = await r.world.call("GET", "/v2/remittance/recipients", r.otherDevice, undefined, null);
    assert.deepEqual(onB.json.items.map((i: { recipientId: string }) => i.recipientId), [id]);
    assert.deepEqual((await r.world.call("GET", "/v2/remittance/recipients", r.stranger, undefined, null)).json.items, []);
    for (const [method, url, payload] of [
      ["GET", `/v2/remittance/recipients/${id}`, undefined],
      ["GET", `/v2/remittance/recipients/${id}/eligibility`, undefined],
      ["POST", `/v2/remittance/recipients/${id}/update`, { displayName: "x", expectedVersion: 1 }],
      ["POST", `/v2/remittance/recipients/${id}/revoke`, {}],
    ] as const) {
      const res = await r.world.call(method, url, r.stranger, payload, method === "GET" ? null : randomUUID());
      assert.equal(res.status, 404, `${method} ${url}`);
    }
    const quote = await r.world.call("POST", "/v2/remittance/quotes", r.stranger, { country: "US", currency: "USD", recipientMinor: "100", recipientId: id }, null);
    assert.equal(quote.status, 404, "a quote cannot name another wallet's recipient");
    assert.equal((await r.world.call("GET", `/v2/remittance/recipients/${id}`, r.owner, undefined, null)).json.version, 1, "unchanged by the stranger");
  });

  it("renames with optimistic concurrency across devices; bank details never change", async () => {
    const r = await recipientsWorld();
    const id = (await r.create(r.owner)).json.recipientId as string;
    const a = await r.world.call("POST", `/v2/remittance/recipients/${id}/update`, r.owner, { displayName: "Mum", expectedVersion: 1 });
    assert.equal(a.status, 200);
    assert.equal(a.json.version, 2);
    const stale = await r.world.call("POST", `/v2/remittance/recipients/${id}/update`, r.otherDevice, { displayName: "Mother", expectedVersion: 1 });
    assert.equal(stale.status, 409);
    assert.equal(parseApiErrorBody(stale.json).code, "INVALID_STATE");
    const bank = await r.world.call("POST", `/v2/remittance/recipients/${id}/update`, r.owner, { bank: { accountNumber: "1111" }, expectedVersion: 2 });
    assert.equal(bank.status, 400);
    await assert.rejects(pool.query(`UPDATE v2_remittance_recipients SET provider_beneficiary_id = $2 WHERE recipient_id = $1`, [id, `beneficiary_${hex(16)}`]),
      /immutable/, "the database refuses identity changes too");
    await assert.rejects(pool.query(`DELETE FROM v2_remittance_recipients WHERE recipient_id = $1`, [id]));
  });

  it("revokes (and on request erases) a recipient: no new use, no restore, history keeps a placeholder", async () => {
    const r = await recipientsWorld();
    const id = (await r.create(r.owner)).json.recipientId as string;
    const revoked = await r.world.call("POST", `/v2/remittance/recipients/${id}/revoke`, r.owner, { erase: true });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.state, "REVOKED");
    assert.equal(revoked.json.displayName, "Removed recipient");
    assert.equal(revoked.json.accountLast4, "----");
    assert.deepEqual((await r.world.call("GET", "/v2/remittance/recipients", r.owner, undefined, null)).json.items, []);
    assert.equal((await r.world.call("GET", "/v2/remittance/recipients?includeRevoked=true", r.owner, undefined, null)).json.items.length, 1);
    assert.equal((await r.world.call("POST", `/v2/remittance/recipients/${id}/update`, r.owner, { displayName: "x", expectedVersion: 2 })).status, 409);
    const quote = await r.world.call("POST", "/v2/remittance/quotes", r.owner, { country: "US", currency: "USD", recipientMinor: "100", recipientId: id }, null);
    assert.equal(quote.status, 409);
    await assert.rejects(pool.query(`UPDATE v2_remittance_recipients SET revoked_at = NULL, erased_at = NULL, display_name = 'x', account_last4 = '1234' WHERE recipient_id = $1`, [id]),
      /cannot be restored/);
    const eligibility = await r.world.call("GET", `/v2/remittance/recipients/${id}/eligibility`, r.owner, undefined, null);
    assert.equal(eligibility.json.eligible, false);
    assert.ok(eligibility.json.blockedReasons.includes("RECIPIENT_REVOKED"));
  });

  it("says plainly why delivery to a saved recipient is unavailable here, and never quotes it as executable", async () => {
    const r = await recipientsWorld();
    const id = (await r.create(r.owner)).json.recipientId as string;
    const eligibility = await r.world.call("GET", `/v2/remittance/recipients/${id}/eligibility`, r.owner, undefined, null);
    assert.equal(eligibility.status, 200);
    assert.equal(eligibility.json.eligible, false);
    assert.equal(eligibility.json.liveExecutable, false);
    // This world has no USD settlement configured: the reason is named (M6.1-B; see v2-remittance-settlement for the enabled path).
    assert.ok(eligibility.json.blockedReasons.includes("SETTLEMENT_UNAVAILABLE"));
    const quote = await r.world.call("POST", "/v2/remittance/quotes", r.owner, { country: "US", currency: "USD", recipientMinor: "100", recipientId: id }, null);
    assert.equal(quote.status, 200, JSON.stringify(quote.json));
    assert.equal(quote.json.executable, false);
    assert.equal(quote.json.recipient.accountLast4, "4321");
    assert.ok(quote.json.blockedReasons.includes("SETTLEMENT_UNAVAILABLE"));
    assert.equal(quote.json.quoteId, null, "nothing executable is stored");
    const mismatch = await r.world.call("POST", "/v2/remittance/quotes", r.owner, { country: "IN", currency: "INR", recipientMinor: "100", recipientId: id }, null);
    assert.equal(mismatch.status, 400);
    // History: authoritative and empty (no remittance was created).
    const history = await r.world.call("GET", "/v2/remittances", r.owner, undefined, null);
    assert.equal(history.status, 200);
    assert.deepEqual(history.json, { items: [] });
  });

  it("keeps recipients on devnet only at the database level", async () => {
    await assert.rejects(pool.query(
      `INSERT INTO v2_remittance_recipients (recipient_id, cluster, owner_wallet, country, currency, delivery_method, provider, environment,
         provider_beneficiary_id, display_name, account_last4, verification_state, verified_at, created_at, updated_at)
       VALUES ($1, 'solana-mainnet', '11111111111111111111111111111111', 'US', 'USD', 'us_standard_ach_bank', 'rapyd', 'SANDBOX', $2, 'x', '1234', 'VERIFIED', now(), now(), now())`,
      [randomUUID(), `beneficiary_${hex(16)}`]), /check/i);
  });
  it("reports feature availability for the session's cluster without any configuration value (M6.7)", async () => {
    const r = await recipientsWorld();
    assert.equal((await r.world.call("GET", "/v2/features", null, undefined, null)).status, 401);
    const features = await r.world.call("GET", "/v2/features", r.owner, undefined, null);
    assert.equal(features.status, 200);
    assert.equal(features.json.cluster, "solana-devnet");
    assert.equal(features.json.payments.sponsoredFees, true);
    assert.equal(features.json.funding.borrowToPay, false);
    assert.equal(features.json.remittance.savedRecipients, true);
    assert.equal(features.json.remittance.executable, false);
    assert.equal(features.json.remittance.liveDelivery, false);
    assert.equal(features.json.usdBankSettlement.available, false);
    const text = JSON.stringify(features.json);
    assert.ok(!/https?:|beneficiary_|ewallet_|sender_|[1-9A-HJ-NP-Za-km-z]{32,44}/.test(text), "no URLs, provider ids or addresses");
  });
});
