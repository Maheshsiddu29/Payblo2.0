import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parseDeliveryMethodsView, parseRegistrationResult, parseRegistrationView, parseSavedRecipientView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { REPLAY_WINDOW_MS, SESSION_TTL_MS, STALE_SUBMIT_MS, reconcileRecipient, recoverRegistrations } from "../src/v2/beneficiary-registration.ts";
import { createRapydBeneficiaryAdapter } from "../src/v2/settlement/rapyd-beneficiaries.ts";
import { ProviderRateLimiter, rateLimitedTransport } from "../src/v2/settlement/rate-limit.ts";
import { FakeRapydBeneficiaries } from "./v2/fake-rapyd-beneficiaries.ts";
import { type Wallet, World } from "./v2/world.ts";

/**
 * M6.2.2 beneficiary registration: the real Rapyd adapter over deterministic Sandbox-shaped fixtures (no network, no
 * provider write of any kind), PostgreSQL for the durable registration record.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the beneficiary registration suite cannot run" : false;

let pool: Pool;
let schema: string;

/** Synthetic test numbers: a checksum-valid ABA routing number and an account number that must never be at rest. */
const ABA = "011000015";
const ACCOUNT = "000987654321";
const FIELDS = { first_name: "Asha", last_name: "Rao", bank_account_type: "CHECKING", account_number: ACCOUNT, aba: ABA };

async function regWorld(options: { budget?: { budget: number; reserve: number } } = {}) {
  const world = await new World(pool).init();
  const provider = new FakeRapydBeneficiaries();
  const credentials = { accessKey: "rak_test", secretKey: "rsk_test" };
  let transport = provider.transport;
  if (options.budget !== undefined) {
    const limiter = new ProviderRateLimiter({ budget: options.budget.budget, windowMs: 300_000, reserve: options.budget.reserve });
    transport = rateLimitedTransport(limiter, provider.transport);
    world.ctx.settlement = { limiter } as never;
  }
  world.ctx.recipients = { enabled: true, provider: createRapydBeneficiaryAdapter(credentials, transport) };
  const owner = await world.wallet(0n);
  const stranger = await world.wallet(0n);
  const start = (w: Wallet = owner, body: unknown = { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank" }) =>
    world.call("POST", "/v2/remittance/beneficiary-registrations", w, body, null);
  const submit = (registrationId: string, key: string, fields: Record<string, string> = FIELDS, w: Wallet = owner, displayName = "Mum's checking") =>
    world.call("POST", `/v2/remittance/beneficiary-registrations/${registrationId}/submit`, w, { displayName, fields }, key);
  const read = (registrationId: string, w: Wallet = owner) => world.call("GET", `/v2/remittance/beneficiary-registrations/${registrationId}`, w, undefined, null);
  const row = async (registrationId: string) => (await pool.query(`SELECT * FROM v2_beneficiary_registrations WHERE registration_id = $1`, [registrationId])).rows[0];
  const started = async () => {
    const s = await start();
    assert.equal(s.status, 201, JSON.stringify(s.json));
    return s.json.registrationId as string;
  };
  return { world, provider, owner, stranger, start, submit, read, row, started };
}

/** Every stored row in this schema that could hold a bank number. */
async function atRest(): Promise<string> {
  const dump = await pool.query(`SELECT string_agg(t, '|') AS all FROM (
      SELECT row_to_json(a)::text AS t FROM v2_beneficiary_registrations a
      UNION ALL SELECT row_to_json(b)::text FROM v2_remittance_recipients b
      UNION ALL SELECT row_to_json(c)::text FROM v2_idempotency_records c
      UNION ALL SELECT row_to_json(d)::text FROM v2_status_events d) z`);
  return String(dump.rows[0].all ?? "");
}

describe("v2 beneficiary registration (M6.2.2)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_benreg_${randomBytes(6).toString("hex")}`;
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

  it("discovers delivery methods, marks the supported one, and refuses unsupported destinations", async () => {
    const r = await regWorld();
    const us = await r.world.call("GET", "/v2/remittance/delivery-methods?country=US&currency=USD", r.owner, undefined, null);
    assert.equal(us.status, 200, JSON.stringify(us.json));
    parseDeliveryMethodsView(us.json);
    assert.deepEqual(us.json.methods.map((m: { method: string; supported: boolean }) => [m.method, m.supported]),
      [["us_standard_ach_bank", true], ["us_wires_bank", false]]);
    const gb = await r.world.call("GET", "/v2/remittance/delivery-methods?country=GB&currency=GBP", r.owner, undefined, null);
    assert.deepEqual([gb.status, gb.json.supported, gb.json.methods.length], [200, false, 0], "an unsupported pairing is an empty list, not an error");
    const zz = await r.world.call("GET", "/v2/remittance/delivery-methods?country=ZZ&currency=USD", r.owner, undefined, null);
    assert.equal(parseApiErrorBody(zz.json).code, "CORRIDOR_UNSUPPORTED");
    const wire = await r.start(r.owner, { country: "US", currency: "USD", deliveryMethod: "us_wires_bank" });
    assert.equal(parseApiErrorBody(wire.json).code, "CORRIDOR_UNSUPPORTED");
    const inr = await r.start(r.owner, { country: "IN", currency: "INR", deliveryMethod: "us_standard_ach_bank" });
    assert.equal(parseApiErrorBody(inr.json).code, "CORRIDOR_UNSUPPORTED");
    assert.equal(r.provider.creates().length, 0);
  });

  it("persists the registration with the provider's required fields before any provider write", async () => {
    const r = await regWorld();
    const s = await r.start();
    assert.equal(s.status, 201);
    assert.equal(parseRegistrationView(s.json).state, "AWAITING_DETAILS");
    assert.deepEqual(s.json.fields.map((f: { name: string; collected: boolean; sensitive: boolean; required: boolean }) => [f.name, f.required, f.collected, f.sensitive]), [
      ["first_name", true, true, false], ["last_name", true, true, false], ["bank_account_type", true, true, false],
      ["account_number", true, true, true], ["aba", true, true, true], ["date_of_birth", false, false, true],
    ], "optional provider fields are not collected");
    assert.deepEqual(s.json.verification, { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false });
    const row = await r.row(s.json.registrationId);
    assert.match(row.provider_reference, /^pbr_[0-9a-f]{32}$/);
    assert.match(row.provider_idempotency_key, /^pbri_[0-9a-f]{32}$/);
    assert.equal(r.provider.creates().length, 0);
    // A provider that starts requiring a field Payblo does not collect stops new registrations.
    r.provider.requiredFields = [...r.provider.requiredFields, { name: "identification_value", regex: "", is_required: true, type: "string" }];
    assert.equal(parseApiErrorBody((await r.start()).json).code, "CORRIDOR_UNSUPPORTED");
  });

  it("registers once, binds the provider's answer, stores no bank number, and answers masked", async () => {
    const r = await regWorld();
    const id = await r.started();
    const key = randomUUID();
    const done = await r.submit(id, key);
    assert.equal(done.status, 201, JSON.stringify(done.json));
    assert.equal(parseRegistrationResult(done.json).registration.state, "REGISTERED");
    const listed = await r.world.call("GET", "/v2/remittance/recipients", r.owner, undefined, null);
    for (const item of listed.json.items) parseSavedRecipientView(item);
    assert.equal(done.json.recipient.accountLast4, "4321");
    assert.deepEqual([done.json.recipient.verification.method, done.json.recipient.verification.accountOwnershipVerified, done.json.recipient.verification.providerState],
      ["PROVIDER_REGISTRATION", false, "IN_SYNC"]);
    const [create] = r.provider.creates();
    const row = await r.row(id);
    assert.equal(create!.idempotency, row.provider_idempotency_key, "Payblo's own provider idempotency key");
    assert.equal(create!.body!.merchant_reference_id, row.provider_reference);
    assert.equal(create!.body!.date_of_birth, undefined, "only collected fields are sent");
    const text = JSON.stringify(done.json);
    for (const secret of [ACCOUNT, ABA, "beneficiary_", "pbr_", "pbri_"]) assert.ok(!text.includes(secret), `response leaks ${secret.slice(0, 5)}`);
    // The provider echoed the full account number (as the real Sandbox does); none of it is at rest.
    assert.equal(r.provider.store.get(row.provider_beneficiary_id)!.account_number, ACCOUNT);
    const rest = await atRest();
    assert.ok(!rest.includes(ACCOUNT) && !rest.includes(ABA), "bank numbers at rest");
    assert.equal(row.provider_snapshot.account_last4, "4321");
    // Same key, same details: the same answer, no second write.
    const again = await r.submit(id, key);
    assert.equal(again.status, 201);
    assert.equal(again.json.recipient.recipientId, done.json.recipient.recipientId);
    // Same key, different details: refused, no write.
    const other = await r.submit(id, key, { ...FIELDS, account_number: "000111222333" });
    assert.equal(parseApiErrorBody(other.json).code, "INVALID_STATE");
    assert.equal(r.provider.creates().length, 1);
  });

  it("validates with the provider's own rules before any write, and errors never echo values", async () => {
    const r = await regWorld();
    const id = await r.started();
    for (const [fields, field] of [
      [{ ...FIELDS, first_name: "Al" }, "fields.first_name"], [{ ...FIELDS, last_name: "O'Neil" }, "fields.last_name"],
      [{ ...FIELDS, aba: "011000016" }, "fields.aba"], [{ ...FIELDS, bank_account_type: "BROKERAGE" }, "fields.bank_account_type"],
      [{ ...FIELDS, date_of_birth: "01/01/1990" }, "fields.date_of_birth"], [{ first_name: "Asha" }, "fields.last_name"],
    ] as const) {
      const bad = await r.submit(id, randomUUID(), fields as Record<string, string>);
      assert.equal(bad.status, 400, JSON.stringify(bad.json));
      assert.equal(parseApiErrorBody(bad.json).field, field);
      assert.ok(!JSON.stringify(bad.json).includes(ACCOUNT) && !JSON.stringify(bad.json).includes("011000016"));
    }
    assert.equal(r.provider.creates().length, 0);
    assert.equal((await r.row(id)).state, "AWAITING_DETAILS");
  });

  it("enforces ownership at every boundary", async () => {
    const r = await regWorld();
    const id = await r.started();
    assert.equal((await r.read(id, r.stranger)).status, 404);
    assert.equal((await r.submit(id, randomUUID(), FIELDS, r.stranger)).status, 404);
    await r.submit(id, randomUUID());
    const recipientId = (await r.row(id)).recipient_id;
    assert.equal((await r.world.call("GET", `/v2/remittance/recipients/${recipientId}`, r.stranger, undefined, null)).status, 404);
    assert.deepEqual((await r.world.call("GET", "/v2/remittance/recipients", r.stranger, undefined, null)).json.items, []);
    assert.equal(r.provider.creates().length, 1);
  });

  it("concurrent submits of one registration make one provider write", async () => {
    const r = await regWorld();
    const id = await r.started();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => r.submit(id, key)));
    const statuses = results.map((x) => x.status);
    assert.equal(r.provider.creates().length, 1);
    assert.ok(statuses.every((s) => s === 201 || s === 409), statuses.join(","));
    assert.ok(statuses.includes(201));
    assert.equal((await r.row(id)).state, "REGISTERED");
  });

  it("a lost response is never retried blindly: only the same details under the same key replay once, with the same provider key", async () => {
    const r = await regWorld();
    const id = await r.started();
    const key = randomUUID();
    r.provider.mode = "lost-after-create";
    const lost = await r.submit(id, key);
    assert.equal(parseApiErrorBody(lost.json).code, "REGISTRATION_OUTCOME_UNKNOWN");
    assert.equal((await r.row(id)).state, "OUTCOME_UNKNOWN");
    assert.equal(r.provider.store.size, 1, "the provider did create it");
    r.provider.mode = "ok";
    // Different details, or another key: refused, nothing written.
    assert.equal(parseApiErrorBody((await r.submit(id, key, { ...FIELDS, last_name: "Raoo" })).json).code, "REGISTRATION_OUTCOME_UNKNOWN");
    assert.equal(parseApiErrorBody((await r.submit(id, randomUUID())).json).code, "REGISTRATION_OUTCOME_UNKNOWN");
    assert.equal(r.provider.creates().length, 1);
    const replay = await r.submit(id, key);
    assert.equal(replay.status, 201, JSON.stringify(replay.json));
    const creates = r.provider.creates();
    assert.equal(creates.length, 2);
    assert.equal(creates[0]!.idempotency, creates[1]!.idempotency, "same provider idempotency key");
    assert.equal(creates[0]!.body!.merchant_reference_id, creates[1]!.body!.merchant_reference_id);
    assert.equal(r.provider.store.size, 1, "no duplicate provider beneficiary");
    assert.equal((await r.row(id)).provider_beneficiary_id, [...r.provider.store.keys()][0]);
  });

  it("past the replay window, or after one replay, an unknown outcome goes to manual review and nothing is written", async () => {
    const r = await regWorld();
    const id = await r.started();
    const key = randomUUID();
    r.provider.mode = "timeout";
    assert.equal(parseApiErrorBody((await r.submit(id, key)).json).code, "REGISTRATION_OUTCOME_UNKNOWN");
    assert.equal(parseApiErrorBody((await r.submit(id, key)).json).code, "REGISTRATION_OUTCOME_UNKNOWN", "the one replay also timed out");
    assert.equal((await r.row(id)).submit_count, 2);
    r.provider.mode = "ok";
    assert.equal(parseApiErrorBody((await r.submit(id, key)).json).code, "INVALID_STATE");
    assert.equal((await r.row(id)).state, "MANUAL_REVIEW");
    assert.equal(r.provider.creates().length, 2);
    // Window: a second registration, first attempt lost, replayed too late.
    const id2 = await r.started();
    const key2 = randomUUID();
    r.provider.mode = "server-error";
    await r.submit(id2, key2);
    r.provider.mode = "ok";
    r.world.tick(REPLAY_WINDOW_MS + 1_000);
    assert.equal(parseApiErrorBody((await r.submit(id2, key2)).json).code, "INVALID_STATE");
    assert.equal((await r.row(id2)).review_reason, "OUTCOME_UNKNOWN_UNRESOLVED");
    assert.equal(r.provider.creates().length, 3);
  });

  it("classifies provider answers: 429/5xx/timeout unknown, 401 and a local budget refusal not sent, 400 rejected, a foreign reference to review", async () => {
    for (const mode of ["http-429", "server-error", "timeout", "no-id"] as const) {
      const r = await regWorld();
      const id = await r.started();
      r.provider.mode = mode;
      const answer = await r.submit(id, randomUUID());
      assert.equal(answer.status, 409, `${mode}: ${JSON.stringify(answer.json)}`);
      assert.equal(parseApiErrorBody(answer.json).code, "REGISTRATION_OUTCOME_UNKNOWN", mode);
      assert.equal((await r.row(id)).state, "OUTCOME_UNKNOWN", mode);
    }
    {
      const r = await regWorld();
      const id = await r.started();
      r.provider.mode = "http-401";
      const key = randomUUID();
      assert.equal(parseApiErrorBody((await r.submit(id, key)).json).code, "PROVIDER_UNAVAILABLE");
      const row = await r.row(id);
      assert.deepEqual([row.state, row.submit_count], ["AWAITING_DETAILS", 0], "provably not sent: back to awaiting details");
      r.provider.mode = "ok";
      assert.equal((await r.submit(id, key)).status, 201, "the same key then completes it");
    }
    {
      // Budget 2 with 1 reserved for payouts: registration (background class) gets one slot. Discovery spends it; the
      // start's required-fields read is then refused before sending, and the payout reserve is never touched.
      const r = await regWorld({ budget: { budget: 2, reserve: 1 } });
      assert.equal((await r.world.call("GET", "/v2/remittance/delivery-methods?country=US&currency=USD", r.owner, undefined, null)).status, 200);
      const refused = await r.start();
      assert.equal(refused.status, 429, JSON.stringify(refused.json));
      assert.equal(parseApiErrorBody(refused.json).code, "RATE_LIMITED");
      assert.equal(r.provider.calls.length, 1, "only the discovery read reached the provider");
    }
    {
      const r = await regWorld();
      const id = await r.started();
      r.provider.mode = "reject";
      const rejected = await r.submit(id, randomUUID());
      assert.equal(parseApiErrorBody(rejected.json).code, "RECIPIENT_INVALID");
      assert.ok(!JSON.stringify(rejected.json).includes("echo of input"), "the provider's message is not passed on");
      const row = await r.row(id);
      assert.deepEqual([row.state, row.failure_code, row.recipient_id], ["REJECTED", "ERROR_CREATE_BENEFICIARY_INVALID_FIELDS", null]);
    }
    {
      const r = await regWorld();
      const id = await r.started();
      r.provider.mode = "wrong-reference";
      assert.equal(parseApiErrorBody((await r.submit(id, randomUUID())).json).code, "INVALID_STATE");
      const row = await r.row(id);
      assert.deepEqual([row.state, row.review_reason, row.recipient_id], ["MANUAL_REVIEW", "PROVIDER_REFERENCE", null], "never bound to a record that is not ours");
    }
  });

  it("expires unsubmitted sessions and surfaces a submission whose process died", async () => {
    const r = await regWorld();
    const id = await r.started();
    r.world.tick(SESSION_TTL_MS + 1_000);
    assert.equal(parseApiErrorBody((await r.submit(id, randomUUID())).json).code, "REGISTRATION_EXPIRED");
    assert.equal((await r.row(id)).state, "EXPIRED");
    const id2 = await r.started();
    // A crash between the fence and the provider's answer leaves SUBMITTING; recovery makes it OUTCOME_UNKNOWN.
    await pool.query(`UPDATE v2_beneficiary_registrations SET state = 'SUBMITTING', submit_count = 1, submit_key = 'crashed-key', details_salt = $2,
      details_fingerprint = $3, first_submitted_at = $4, last_submitted_at = $4 WHERE registration_id = $1`, [id2, randomBytes(16), randomBytes(32), r.world.clock]);
    r.world.tick(STALE_SUBMIT_MS + 1_000);
    const id3 = await r.started();
    assert.equal((await recoverRegistrations(r.world.ctx)).unknown, 1);
    assert.equal((await r.row(id2)).state, "OUTCOME_UNKNOWN");
    r.world.tick(SESSION_TTL_MS + 1_000);
    const later = await recoverRegistrations(r.world.ctx);
    assert.deepEqual([later.expired, later.review], [1, 1], JSON.stringify(later));
    assert.equal((await r.row(id3)).state, "EXPIRED");
    assert.equal((await r.row(id2)).state, "MANUAL_REVIEW", "never resolved by its sender within the replay window");
    assert.equal(r.provider.creates().length, 0);
  });

  it("detects provider-side modification or removal, blocks the recipient for good, and keeps history after revocation", async () => {
    const r = await regWorld();
    const id = await r.started();
    const done = await r.submit(id, randomUUID());
    const recipientId = done.json.recipient.recipientId as string;
    const providerId = (await r.row(id)).provider_beneficiary_id as string;
    assert.equal(await reconcileRecipient(r.world.ctx, recipientId), "IN_SYNC");
    r.provider.modify(providerId, { account_number: "000999998888" });
    assert.equal(await reconcileRecipient(r.world.ctx, recipientId), "PROVIDER_CHANGED");
    r.provider.modify(providerId, { account_number: ACCOUNT });
    assert.equal(await reconcileRecipient(r.world.ctx, recipientId), "PROVIDER_CHANGED", "never restored");
    await assert.rejects(pool.query(`UPDATE v2_remittance_recipients SET provider_state = 'IN_SYNC' WHERE recipient_id = $1`, [recipientId]), /not restored/);
    const eligibility = await r.world.call("GET", `/v2/remittance/recipients/${recipientId}/eligibility`, r.owner, undefined, null);
    assert.ok(eligibility.json.blockedReasons.includes("RECIPIENT_PROVIDER_CHANGED"), JSON.stringify(eligibility.json));
    // A second recipient whose provider record disappears.
    const id2 = await r.started();
    const second = await r.submit(id2, randomUUID(), { ...FIELDS, account_number: "000555666777" });
    r.provider.store.delete((await r.row(id2)).provider_beneficiary_id);
    assert.equal(await reconcileRecipient(r.world.ctx, second.json.recipient.recipientId), "PROVIDER_MISSING");
    // Revocation keeps the registration and recipient rows (history), and stops new use.
    const revoked = await r.world.call("POST", `/v2/remittance/recipients/${recipientId}/revoke`, r.owner, { erase: true });
    assert.equal(revoked.json.state, "REVOKED");
    assert.equal((await r.row(id)).state, "REGISTERED", "the registration record is preserved");
    await assert.rejects(pool.query(`DELETE FROM v2_beneficiary_registrations WHERE registration_id = $1`, [id]));
  });

  it("keeps identity immutable and states final in the database", async () => {
    const r = await regWorld();
    const id = await r.started();
    await r.submit(id, randomUUID());
    await assert.rejects(pool.query(`UPDATE v2_beneficiary_registrations SET provider_beneficiary_id = $2 WHERE registration_id = $1`,
      [id, `beneficiary_${randomBytes(16).toString("hex")}`]), /written once/);
    await assert.rejects(pool.query(`UPDATE v2_beneficiary_registrations SET provider_reference = 'pbr_${"0".repeat(32)}' WHERE registration_id = $1`, [id]), /immutable/);
    await assert.rejects(pool.query(`UPDATE v2_beneficiary_registrations SET state = 'OUTCOME_UNKNOWN' WHERE registration_id = $1`, [id]), /not allowed/);
    await assert.rejects(pool.query(`INSERT INTO v2_beneficiary_registrations (registration_id, cluster, owner_wallet, provider, environment, country, currency, entity_type,
        delivery_method, field_spec, field_spec_sha256, provider_reference, provider_idempotency_key, state, created_at, expires_at, updated_at)
      SELECT $1, 'solana-mainnet', owner_wallet, provider, environment, country, currency, entity_type, delivery_method, field_spec, field_spec_sha256,
        'pbr_${"1".repeat(32)}', 'pbri_${"1".repeat(32)}', 'AWAITING_DETAILS', created_at, expires_at, updated_at FROM v2_beneficiary_registrations WHERE registration_id = $2`,
      [randomUUID(), id]), /check/i, "mainnet registrations cannot exist");
  });

  it("is unavailable off devnet or without a qualified adapter", async () => {
    const r = await regWorld();
    r.world.ctx.recipients = { enabled: true, provider: null };
    assert.equal(parseApiErrorBody((await r.start()).json).code, "FIAT_PAYOUT_DISABLED");
    r.world.ctx.recipients = { enabled: false, provider: createRapydBeneficiaryAdapter({ accessKey: "a", secretKey: "b" }, r.provider.transport) };
    assert.equal(parseApiErrorBody((await r.start()).json).code, "FIAT_PAYOUT_DISABLED");
    assert.equal(r.provider.calls.length, 0);
  });
});
