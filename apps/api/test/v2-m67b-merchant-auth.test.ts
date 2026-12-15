import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder } from "@solana/kit";
import { parseApiErrorBody } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { linkMerchantWallet, revokeMerchantWalletLink } from "../src/v2/settlement/merchant-auth.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { ORIGIN } from "./v2/world.ts";

/**
 * M6.7-B §F: wallet-based business authentication, beyond the M6.7 suite: concurrent challenge consumption, concurrent
 * operator links, a wallet moved from merchant A to merchant B, cross-merchant reads and mutations on specific invoices,
 * disabled merchants, the operator audit trail, and provider credentials never leaving the server.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

type Key = { address: string; keyPair: Awaited<ReturnType<typeof generateKeyPair>> };
async function key(): Promise<Key> {
  const keyPair = await generateKeyPair();
  return { keyPair, address: String(await getAddressFromPublicKey(keyPair.publicKey)) };
}
async function sign(signer: Key, message: string): Promise<string> {
  return getBase58Decoder().decode(new Uint8Array(await crypto.subtle.sign("Ed25519", signer.keyPair.privateKey, new TextEncoder().encode(message))));
}

describe("v2 M6.7-B merchant authentication qualification", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m67b_auth_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 30, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  async function setup() {
    const f = await createFiatWorld(pool);
    const post = async (url: string, body: unknown) => {
      const r = await f.world.app.inject({ method: "POST", url, headers: { origin: ORIGIN }, payload: body as object });
      return { status: r.statusCode, json: r.body.length ? JSON.parse(r.body) : null, raw: r.body };
    };
    // M6.7-C: a wallet business session travels with the same wallet's personal session, as the web proxy sends it.
    const personal = new Map<string, string>();
    const as = async (token: string, method: "GET" | "POST" | "DELETE", url: string) => {
      const headers: Record<string, string> = { origin: ORIGIN, authorization: `Bearer ${token}`, "idempotency-key": randomUUID() };
      if (personal.has(token)) headers["x-payblo-wallet-session"] = personal.get(token)!;
      const r = await f.world.app.inject({ method, url, headers });
      return { status: r.statusCode, json: r.body.length ? JSON.parse(r.body) : null, raw: r.body };
    };
    const signedChallenge = async (wallet: Key) => {
      const c = await post("/v2/merchant/wallet-challenges", { cluster: "solana-devnet", walletAddress: wallet.address });
      assert.equal(c.status, 201, c.raw);
      return { challengeId: c.json.challengeId, cluster: "solana-devnet", walletAddress: wallet.address, signature: await sign(wallet, c.json.message) };
    };
    const signIn = async (wallet: Key) => {
      const result = await post("/v2/merchant/wallet-sessions", await signedChallenge(wallet));
      if (result.status === 201) personal.set(result.json.sessionToken, (await f.world.wallet(0n, 0n, wallet.keyPair)).token);
      return result;
    };
    return { f, post, as, signedChallenge, signIn };
  }

  it("one signed challenge presented eight times at once opens exactly one session", async () => {
    const { f, post, signedChallenge } = await setup();
    const owner = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7-B test", f.world.clock);
    const body = await signedChallenge(owner);
    const results = await Promise.all(Array.from({ length: 8 }, () => post("/v2/merchant/wallet-sessions", body)));
    assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => [r.status, r.json?.error?.code])));
    for (const r of results.filter((x) => x.status !== 201)) assert.equal(parseApiErrorBody(r.json).rawCode, "CHALLENGE_INVALID");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_merchant_sessions WHERE wallet_challenge_id = $1`, [body.challengeId])).rows[0].n, 1);
  });

  it("two operators linking the same wallet to two merchants at once: exactly one link becomes active", async () => {
    const { f } = await setup();
    const g = await createFiatWorld(pool);
    const wallet = await key();
    const outcomes = await Promise.allSettled([
      linkMerchantWallet(pool, f.merchantId, wallet.address, "operator", "race A", f.world.clock),
      linkMerchantWallet(pool, g.merchantId, wallet.address, "operator", "race B", f.world.clock),
    ]);
    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1, JSON.stringify(outcomes.map((o) => o.status)));
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_merchant_wallet_links WHERE wallet_address = $1 AND state = 'ACTIVE'`, [wallet.address])).rows[0].n, 1);
  });

  it("a wallet moved from merchant A to merchant B: A's sessions end, B gets B only, and no B session reads or changes A's invoices", async () => {
    const { f, as, signIn } = await setup();
    const g = await createFiatWorld(pool);
    const wallet = await key();
    const linkA = await linkMerchantWallet(pool, f.merchantId, wallet.address, "operator", "move test A", f.world.clock);
    const invoiceA = await f.invoice(100);
    const sessionA = (await signIn(wallet)).json.sessionToken as string;
    assert.equal((await as(sessionA, "GET", `/v2/merchant/invoices/${invoiceA.request.requestId}`)).status, 200);

    assert.equal(await revokeMerchantWalletLink(pool, linkA, "MERCHANT_REQUEST", f.world.clock), 1);
    await linkMerchantWallet(pool, g.merchantId, wallet.address, "operator", "move test B", f.world.clock);
    assert.equal(parseApiErrorBody((await as(sessionA, "GET", "/v2/merchant/invoices")).json).rawCode, "UNAUTHENTICATED", "the A session ended with its link");

    const sessionB = (await signIn(wallet)).json.sessionToken as string;
    assert.equal((await as(sessionB, "GET", "/v2/merchant/session")).json.merchantId, g.merchantId);
    for (const path of ["", "/reconciliation", "/settlement-receipt"]) {
      assert.equal((await as(sessionB, "GET", `/v2/merchant/invoices/${invoiceA.request.requestId}${path}`)).status, 404, `read ${path || "detail"}`);
    }
    const cancel = await as(sessionB, "POST", `/v2/merchant/invoices/${invoiceA.request.requestId}/cancel`);
    assert.equal(cancel.status, 404, cancel.raw);
    assert.equal((await pool.query(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [invoiceA.request.requestId])).rows[0].state, "OPEN", "A's invoice untouched");
    const listB = await as(sessionB, "GET", "/v2/merchant/invoices");
    assert.ok(!listB.raw.includes(invoiceA.request.requestId));
  });

  it("a disabled merchant: existing wallet sessions stop working and a new sign-in is refused", async () => {
    const { f, as, signIn } = await setup();
    const wallet = await key();
    await linkMerchantWallet(pool, f.merchantId, wallet.address, "operator", "disable test", f.world.clock);
    const session = (await signIn(wallet)).json.sessionToken as string;
    await pool.query(`UPDATE v2_merchants SET disabled_at = $2 WHERE merchant_id = $1`, [f.merchantId, f.world.clock]);
    assert.equal(parseApiErrorBody((await as(session, "GET", "/v2/merchant/invoices")).json).rawCode, "UNAUTHENTICATED");
    assert.equal((await signIn(wallet)).status, 403);
    await assert.rejects(linkMerchantWallet(pool, f.merchantId, (await key()).address, "operator", "after disable", f.world.clock), /disabled/);
  });

  it("operator association changes are auditable: who, under which approval, when, and why revoked; nothing is overwritten", async () => {
    const { f } = await setup();
    const wallet = await key();
    const linkId = await linkMerchantWallet(pool, f.merchantId, wallet.address, "operator", "OWNER-APPROVAL M6.7-B test", f.world.clock);
    await revokeMerchantWalletLink(pool, linkId, "SECURITY", f.world.clock);
    await assert.rejects(revokeMerchantWalletLink(pool, linkId, "OPERATOR", f.world.clock), /already revoked/);
    const row = (await pool.query(`SELECT merchant_id, wallet_address, state, linked_by, approval_reference, created_at, revoked_at, revoke_reason
      FROM v2_merchant_wallet_links WHERE link_id = $1`, [linkId])).rows[0];
    assert.deepEqual({ ...row, created_at: undefined, revoked_at: undefined }, { merchant_id: f.merchantId, wallet_address: wallet.address, state: "REVOKED",
      linked_by: "operator", approval_reference: "OWNER-APPROVAL M6.7-B test", created_at: undefined, revoked_at: undefined, revoke_reason: "SECURITY" });
    assert.ok(row.created_at instanceof Date && row.revoked_at instanceof Date);
    await assert.rejects(pool.query(`UPDATE v2_merchant_wallet_links SET approval_reference = 'rewritten' WHERE link_id = $1`, [linkId]));
    await assert.rejects(pool.query(`UPDATE v2_merchant_wallet_links SET revoke_reason = 'OPERATOR' WHERE link_id = $1`, [linkId]));
    await assert.rejects(linkMerchantWallet(pool, f.merchantId, wallet.address, "Operator With Spaces", "x", f.world.clock));
  });

  it("provider credentials and provider identifiers never appear in any merchant response", async () => {
    const { f, as, signIn } = await setup();
    const wallet = await key();
    await linkMerchantWallet(pool, f.merchantId, wallet.address, "operator", "secrets test", f.world.clock);
    const session = await signIn(wallet);
    const token = session.json.sessionToken as string;
    const invoice = await f.invoice(100);
    await f.payFinal(await f.world.wallet(10_000_000n), invoice.request.reference);
    const bodies = [session.raw.replace(token, ""), ...(await Promise.all([
      as(token, "GET", "/v2/merchant/session"), as(token, "GET", "/v2/merchant/invoices"),
      as(token, "GET", `/v2/merchant/invoices/${invoice.request.requestId}`), as(token, "GET", `/v2/merchant/invoices/${invoice.request.requestId}/reconciliation`),
      as(token, "GET", "/v2/features"),
    ])).map((r) => r.raw)];
    for (const body of bodies) {
      for (const secret of [f.rapyd.accessKey, f.rapyd.secretKey, f.rapyd.senderId, f.rapyd.walletId, f.rapyd.beneficiaryId]) {
        assert.ok(!body.includes(secret), `no provider credential or identifier in a merchant response (${body.slice(0, 80)})`);
      }
      assert.doesNotMatch(body, /sender_[0-9a-f]{32}|ewallet_[0-9a-f]{32}|beneficiary_[0-9a-f]{32}|rak_|rsk_/);
    }
  });
});
