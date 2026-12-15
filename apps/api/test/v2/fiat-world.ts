import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey } from "@solana/kit";
import { parseFiatInvoiceView, parsePreparedTransactionView } from "@payblo/shared/v2";
import { associatedTokenAccount } from "../../src/v2/intents.ts";
import { reconcileOnce } from "../../src/v2/reconcile.ts";
import type { SettlementConfig } from "../../src/v2/settlement/config.ts";
import { createMerchant, issueMerchantAccessToken, registerBeneficiary } from "../../src/v2/settlement/merchant-auth.ts";
import { FakeRapyd, hex } from "./fake-rapyd.ts";
import { ORIGIN, USDC, type Wallet, World } from "./world.ts";

/**
 * The USD bank sandbox settlement fixture, shared by the settlement and
 * concurrency suites. PostgreSQL, the in-memory Solana ledger and an in-memory
 * Rapyd Sandbox; no network, no real keys, no provider calls.
 */

export const WEBHOOK_URL = "https://api.example.com/v2/webhooks/rapyd";

/** What a restarted world reuses from the one before it. */
export type Restart = { world: World; rapyd: FakeRapyd; collection: string; collectionKey: Awaited<ReturnType<typeof generateKeyPair>>; merchantId: string; sessionToken: string; tokenId: string };

/**
 * A world with USD bank settlement: a fresh pinned wallet, beneficiary and
 * sender per test (so pools never share balances), a registered merchant and
 * a merchant session.
 */
export async function createFiatWorld(pool: Pool, options: { available?: bigint; execution?: boolean; completion?: boolean; heldCollection?: "REFUSE" | "AUTHORIZED_HELD_TEST"; webhook?: boolean; restartOf?: Restart; realClock?: boolean;
  /** Saved recipients with this fake as their provider, and V2_REMITTANCE_PAYOUTS=sandbox when true (M6.1-B). */
  remittance?: boolean;
  /** 026: INR remittance (offline fake only). true = enabled with the defaults (150 bps, 25 cents fee cap). */
  inr?: boolean;
  /**
   * Operation-level payout authorization (M6.2.3). "auto" (default) installs a test-only trigger in the suite's schema that
   * authorizes each payout with its own terms the moment it is recorded, standing in for an operator, so suites about
   * other properties keep exercising execution. "manual" installs nothing: payouts stay unsendable until a test
   * authorizes them. A schema uses one mode for all its worlds.
   */
  authorization?: "auto" | "manual" } = {}) {
  if ((options.authorization ?? "auto") === "auto") await installAutoAuthorization(pool);
  const world = options.restartOf === undefined ? await new World(pool).init({ realClock: options.realClock }) : await new World(pool).init({ restartOf: options.restartOf.world });
  const rapyd = options.restartOf?.rapyd ?? new FakeRapyd(() => Math.floor(world.clock.getTime() / 1000), options.available);
  let collection = options.restartOf?.collection;
  let collectionKey = options.restartOf?.collectionKey;
  if (collection === undefined) {
    collectionKey = await generateKeyPair();
    collection = String(await getAddressFromPublicKey(collectionKey.publicKey));
    world.ledger.setToken(await associatedTokenAccount(collection, USDC), collection, USDC, 0n);
  }
  const config: SettlementConfig = {
    collectionWallet: collection,
    pinned: { senderId: rapyd.senderId, beneficiaryId: rapyd.beneficiaryId, walletId: rapyd.walletId },
    poolId: `rapyd-sandbox:${rapyd.walletId}`,
    webhookUrl: options.webhook === false ? null : WEBHOOK_URL,
    limits: { maxPayoutCents: 450n, maxOutstandingCents: 900n, maxCumulativeCents: 2_250n },
    payoutExecution: options.execution ?? false,
    sandboxCompletion: options.completion ?? false,
    // The existing fiat suites are controlled held-payment tests: they collect while execution is off and assert the hold.
    // M6.7 tests pass heldCollection: "REFUSE" to exercise the production default.
    heldCollection: options.heldCollection ?? "AUTHORIZED_HELD_TEST",
    remittancePayouts: options.remittance === true,
    inr: { enabled: options.inr === true, maxMoveBps: 150, providerFeeCapCents: 25n, senderId: rapyd.inrSenderId, confirmationQualified: options.inr === true },
    observationMaxAgeMs: 60_000,
    unresolvedAfterMs: 15 * 60_000,
  };
  world.ctx.settlement = { config, provider: rapyd, webhookCredentials: { accessKey: rapyd.accessKey, secretKey: rapyd.secretKey } };
  if (options.remittance !== undefined) world.ctx.recipients = { enabled: true, provider: rapyd.beneficiaryAdapter };
  let merchantId = options.restartOf?.merchantId;
  let sessionToken = options.restartOf?.sessionToken;
  let tokenId = options.restartOf?.tokenId;
  if (merchantId === undefined) {
    merchantId = await createMerchant(pool, "Corner Coffee", world.clock);
    await registerBeneficiary(pool, rapyd, merchantId, rapyd.beneficiaryId, world.clock);
    const issued = await issueMerchantAccessToken(pool, merchantId, 7, world.clock);
    tokenId = issued.tokenId;
    const session = await world.app.inject({ method: "POST", url: "/v2/merchant/sessions", headers: { origin: ORIGIN }, payload: { accessToken: issued.token } });
    assert.equal(session.statusCode, 201, session.body);
    sessionToken = JSON.parse(session.body).sessionToken as string;
  }
  const m = async (method: "GET" | "POST" | "DELETE", url: string, body?: unknown, key: string | null = randomUUID()) => {
    const headers: Record<string, string> = { origin: ORIGIN, authorization: `Bearer ${sessionToken}` };
    if (key !== null) headers["idempotency-key"] = key;
    const response = await world.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: response.statusCode, json: response.body.length === 0 ? null : JSON.parse(response.body), raw: response.body };
  };
  const invoice = async (cents = 450) => {
    const created = await m("POST", "/v2/merchant/invoices", { amountMinor: cents, label: "Corner Coffee", expiresInSeconds: 900 });
    assert.equal(created.status, 201, created.raw);
    return created.json as { request: { requestId: string; reference: string; recipientWallet: string; amountAtomic: string; paymentCode: string | null }; settlement: { status: string } };
  };
  const view = async (requestId: string) => {
    const read = await m("GET", `/v2/merchant/invoices/${requestId}`, undefined, null);
    assert.equal(read.status, 200, read.raw);
    return parseFiatInvoiceView(read.json);
  };
  /** Customer pays: checkout, prepare, sign, submit. Returns the prepared attempt id. */
  const pay = async (customer: Wallet, reference: string) => {
    const { intentId, quoteId } = await world.checkout(customer, reference);
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const txView = parsePreparedTransactionView(prepared.json, customer.address as never);
    const submitted = await world.submit(customer, intentId, txView.preparedTransactionId, await world.sign(customer, txView.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    return { intentId, attemptId: txView.preparedTransactionId as string };
  };
  /** Customer pays and the collection reaches verified finality. */
  const payFinal = async (customer: Wallet, reference: string) => {
    const paid = await pay(customer, reference);
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "CONFIRMED");
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(paid.attemptId), "FINALIZED");
    return paid;
  };
  const webhook = async (type: string, reference: string, options: { id?: string; timestamp?: number; tamper?: boolean } = {}) => {
    const body = JSON.stringify({ id: options.id ?? `wh_${hex(16)}`, type, data: { merchant_reference_id: reference, status: "x" }, created_at: 1 });
    const headers = rapyd.signWebhook(WEBHOOK_URL, body, options.timestamp ?? Math.floor(world.clock.getTime() / 1000));
    const response = await world.app.inject({ method: "POST", url: "/v2/webhooks/rapyd", headers, payload: options.tamper === true ? body.replace("x", "y") : body });
    return { status: response.statusCode, json: JSON.parse(response.body) };
  };
  const payoutRow = async (requestId: string) => (await pool.query(
    `SELECT p.* FROM v2_usd_payouts p JOIN v2_settlement_obligations o ON o.obligation_id = p.obligation_id WHERE o.request_id = $1`, [requestId])).rows;
  const usdReservations = async (requestId: string) => (await pool.query(
    `SELECT u.state, u.release_reason, u.amount_cents FROM v2_usd_liquidity_reservations u JOIN v2_settlement_obligations o ON o.obligation_id = u.obligation_id
      WHERE o.request_id = $1 ORDER BY u.created_at`, [requestId])).rows;
  return { world, rapyd, config, collection, collectionKey: collectionKey!, merchantId, tokenId: tokenId!, sessionToken: sessionToken!, m, invoice, view, pay, payFinal, webhook, payoutRow, usdReservations };
}

/**
 * Test-only: authorizes every newly recorded payout with exactly its own terms (expiring 23 hours after it was recorded),
 * as an operator would. Never part of a migration or of the service.
 *
 * Inputs:
 *   pool - The suite's pool (its schema is the search path).
 *
 * Returns: Nothing.
 *
 * Errors: DatabaseError from pg.
 */
export async function installAutoAuthorization(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE OR REPLACE FUNCTION test_auto_authorize_payout() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.state = 'PAYOUT_PENDING' THEN
        INSERT INTO v2_payout_authorizations (authorization_id, payout_id, obligation_id, environment, provider, provider_beneficiary_id, currency,
          max_amount_cents, liquidity_reservation_id, pool_id, permitted_state, authorized_by, approval_reference, state, created_at, expires_at)
        VALUES (gen_random_uuid(), NEW.payout_id, NEW.obligation_id, NEW.environment, NEW.provider, NEW.provider_beneficiary_id, NEW.currency,
          NEW.amount_cents, NEW.liquidity_reservation_id, NEW.pool_id, 'PAYOUT_PENDING', 'test:auto', 'fiat-world auto authorization', 'ACTIVE',
          NEW.created_at, NEW.created_at + INTERVAL '23 hours');
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS test_auto_authorize_payout ON v2_usd_payouts;
    CREATE TRIGGER test_auto_authorize_payout AFTER INSERT ON v2_usd_payouts FOR EACH ROW EXECUTE FUNCTION test_auto_authorize_payout();`);
}
