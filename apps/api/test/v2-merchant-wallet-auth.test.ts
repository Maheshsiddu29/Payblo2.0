import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder } from "@solana/kit";
import { MERCHANT_SIGN_IN_STATEMENT, SIGN_IN_STATEMENT, parseApiErrorBody, parseMerchantSessionView } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { routeGroup } from "../src/v2/edge.ts";
import { heldCollectionFrom } from "../src/v2/settlement/config.ts";
import { linkMerchantWallet, revokeMerchantWalletLink } from "../src/v2/settlement/merchant-auth.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { ORIGIN } from "./v2/world.ts";

/**
 * M6.7 §D: wallet-based merchant sign-in (migration 025) and §C: no new fiat collection while payouts are paused.
 *
 * Covered: first-time (unlinked) wallets are refused; an operator link is the only way in; returning merchants sign in
 * with one signature; challenges are single use, expiring and purpose-bound (a personal sign-in cannot open a merchant
 * and the reverse); replay, wrong signer, expiry, logout, session expiry and link revocation; merchant isolation; the
 * legacy access-token path still works; the held-collection guard refuses before anything is written.
 */

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;

let pool: Pool;
let schema: string;

type Key = { address: string; keyPair: Awaited<ReturnType<typeof generateKeyPair>> };

/** Inputs: None. Returns: A new in-memory key and its address. Errors: None. */
async function key(): Promise<Key> {
  const keyPair = await generateKeyPair();
  return { keyPair, address: String(await getAddressFromPublicKey(keyPair.publicKey)) };
}

/** Inputs: signer - Key. message - Text. Returns: Base58 ed25519 signature. Errors: None. */
async function sign(signer: Key, message: string): Promise<string> {
  return getBase58Decoder().decode(new Uint8Array(await crypto.subtle.sign("Ed25519", signer.keyPair.privateKey, new TextEncoder().encode(message))));
}

describe("v2 M6.7 wallet-based merchant access", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m67_${randomBytes(6).toString("hex")}`;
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

  /** One fiat world plus helpers for the wallet sign-in routes. */
  async function setup(options: Parameters<typeof createFiatWorld>[1] = {}) {
    const f = await createFiatWorld(pool, options);
    const post = async (url: string, body: unknown, headers: Record<string, string> = { origin: ORIGIN }) => {
      const r = await f.world.app.inject({ method: "POST", url, headers, payload: body as object });
      return { status: r.statusCode, json: r.body.length ? JSON.parse(r.body) : null, raw: r.body };
    };
    // M6.7-C: a wallet business session travels with the same wallet's personal session, as the web proxy sends it.
    const personal = new Map<string, string>();
    const as = async (token: string, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) => {
      const headers: Record<string, string> = { origin: ORIGIN, authorization: `Bearer ${token}`, "idempotency-key": randomUUID() };
      if (personal.has(token)) headers["x-payblo-wallet-session"] = personal.get(token)!;
      const r = await f.world.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
      return { status: r.statusCode, json: r.body.length ? JSON.parse(r.body) : null, raw: r.body };
    };
    const challenge = async (wallet: Key) => {
      const c = await post("/v2/merchant/wallet-challenges", { cluster: "solana-devnet", walletAddress: wallet.address });
      assert.equal(c.status, 201, c.raw);
      return c.json as { challengeId: string; message: string; expiresAt: string };
    };
    const signIn = async (wallet: Key, signer: Key = wallet) => {
      const c = await challenge(wallet);
      const result = await post("/v2/merchant/wallet-sessions",
        { challengeId: c.challengeId, cluster: "solana-devnet", walletAddress: wallet.address, signature: await sign(signer, c.message) });
      if (result.status === 201) personal.set(result.json.sessionToken, (await f.world.wallet(0n, 0n, wallet.keyPair)).token);
      return { challenge: c, result };
    };
    return { f, post, as, challenge, signIn };
  }

  it("refuses an unlinked wallet after a valid signature, consumes the challenge, and admits it only after an operator link", async () => {
    const { f, post, signIn } = await setup();
    const owner = await key();
    const first = await signIn(owner);
    assert.equal(first.result.status, 403, first.result.raw);
    assert.equal(parseApiErrorBody(first.result.json).rawCode, "FORBIDDEN");
    assert.equal(first.result.json.sessionToken, undefined);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_merchant_sessions WHERE wallet_address = $1`, [owner.address])).rows[0].n, 0);

    // The operator links the wallet. The earlier (refused) signature cannot be replayed to get in now.
    const linkId = await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test", f.world.clock);
    const replay = await post("/v2/merchant/wallet-sessions", { challengeId: first.challenge.challengeId, cluster: "solana-devnet",
      walletAddress: owner.address, signature: await sign(owner, first.challenge.message) });
    assert.equal(parseApiErrorBody(replay.json).rawCode, "CHALLENGE_INVALID");

    const second = await signIn(owner);
    assert.equal(second.result.status, 201, second.result.raw);
    assert.match(second.result.json.sessionToken, /^[A-Za-z0-9_-]{43}$/);
    const view = parseMerchantSessionView(second.result.json.session);
    assert.equal(view.merchantId, f.merchantId);
    assert.equal(view.access, "WALLET");
    assert.equal(view.walletAddress, owner.address);
    assert.deepEqual(view.settlementDestination, { kind: "US_BANK_ACH", environment: "SANDBOX", displayName: view.settlementDestination!.displayName, accountLast4: "6789" });
    // The fiat test world is a controlled held-payment test (execution off, held collection authorized).
    assert.deepEqual(view.collections, { accepting: true, reason: "PAYOUTS_PAUSED_HELD_TEST" });
    const row = (await pool.query(`SELECT token_id, wallet_link_id, wallet_address, wallet_challenge_id FROM v2_merchant_sessions WHERE session_id = $1`,
      [view.sessionId])).rows[0];
    assert.deepEqual(row, { token_id: null, wallet_link_id: linkId, wallet_address: owner.address, wallet_challenge_id: second.challenge.challengeId });
    // No session token, merchant token or provider id in the visible session view.
    for (const secret of [second.result.json.sessionToken, f.rapyd.beneficiaryId, f.rapyd.senderId, f.rapyd.walletId]) {
      assert.ok(!JSON.stringify(second.result.json.session).includes(secret));
    }
  });

  it("binds the challenge to its purpose, wallet, signer and lifetime: replay, cross-purpose, wrong signer and expiry are refused", async () => {
    const { f, post, challenge, signIn } = await setup();
    const owner = await key();
    const other = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test", f.world.clock);

    const c = await challenge(owner);
    assert.ok(c.message.includes(MERCHANT_SIGN_IN_STATEMENT) && !c.message.includes(SIGN_IN_STATEMENT));
    assert.ok(c.message.startsWith(`${new URL(ORIGIN).host} wants you to sign in with your Solana account:\n${owner.address}\n`));
    assert.match(c.message, /\nChain ID: [^\n]+\nNonce: [0-9a-f]{32}\n/);
    const signature = await sign(owner, c.message);
    const body = { challengeId: c.challengeId, cluster: "solana-devnet", walletAddress: owner.address, signature };
    assert.equal((await post("/v2/merchant/wallet-sessions", body)).status, 201);
    const again = await post("/v2/merchant/wallet-sessions", body);
    assert.equal(parseApiErrorBody(again.json).rawCode, "CHALLENGE_INVALID", "a signature opens at most one session");

    // A merchant challenge cannot open a personal session, and a personal challenge cannot open a merchant session.
    const merchantChallenge = await challenge(owner);
    const crossPersonal = await post("/v2/auth/sessions", { challengeId: merchantChallenge.challengeId, cluster: "solana-devnet",
      walletAddress: owner.address, signature: await sign(owner, merchantChallenge.message) });
    assert.equal(parseApiErrorBody(crossPersonal.json).rawCode, "CHALLENGE_INVALID");
    const personal = await post("/v2/auth/challenges", { cluster: "solana-devnet", walletAddress: owner.address });
    const crossMerchant = await post("/v2/merchant/wallet-sessions", { challengeId: personal.json.challengeId, cluster: "solana-devnet",
      walletAddress: owner.address, signature: await sign(owner, personal.json.message) });
    assert.equal(parseApiErrorBody(crossMerchant.json).rawCode, "CHALLENGE_INVALID");

    // Another key signing the linked wallet's challenge; the linked wallet's challenge presented for another address.
    const forged = await signIn(owner, other);
    assert.equal(parseApiErrorBody(forged.result.json).rawCode, "WALLET_SIGNATURE_INVALID");
    const swapped = await challenge(owner);
    const swap = await post("/v2/merchant/wallet-sessions", { challengeId: swapped.challengeId, cluster: "solana-devnet", walletAddress: other.address,
      signature: await sign(other, swapped.message) });
    assert.equal(parseApiErrorBody(swap.json).rawCode, "CHALLENGE_INVALID");

    // Expiry: 5 minutes.
    const late = await challenge(owner);
    f.world.tick(5 * 60_000 + 1);
    const expired = await post("/v2/merchant/wallet-sessions", { challengeId: late.challengeId, cluster: "solana-devnet", walletAddress: owner.address,
      signature: await sign(owner, late.message) });
    assert.equal(parseApiErrorBody(expired.json).rawCode, "CHALLENGE_INVALID");

    // Origin binding: a sign-in from another origin is refused before anything is read.
    const foreign = await post("/v2/merchant/wallet-challenges", { cluster: "solana-devnet", walletAddress: owner.address }, { origin: "https://evil.example" });
    assert.equal(parseApiErrorBody(foreign.json).rawCode, "ORIGIN_NOT_ALLOWED");
    assert.equal(routeGroup("POST", "/v2/merchant/wallet-challenges"), "authPerMinute");
    assert.equal(routeGroup("POST", "/v2/merchant/wallet-sessions"), "authPerMinute");
  });

  it("returning merchant: logout, session expiry and link revocation end access; the link is the only grant", async () => {
    const { f, as, signIn } = await setup();
    const owner = await key();
    const linkId = await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test", f.world.clock);

    const a = (await signIn(owner)).result.json.sessionToken as string;
    assert.equal((await as(a, "GET", "/v2/merchant/session")).status, 200);
    assert.equal((await as(a, "GET", "/v2/merchant/invoices")).status, 200);
    assert.equal((await as(a, "DELETE", "/v2/merchant/session")).status, 204);
    assert.equal(parseApiErrorBody((await as(a, "GET", "/v2/merchant/invoices")).json).rawCode, "UNAUTHENTICATED", "logout ends the session");

    const b = (await signIn(owner)).result.json.sessionToken as string;
    f.world.tick(8 * 60 * 60_000 + 1);
    assert.equal(parseApiErrorBody((await as(b, "GET", "/v2/merchant/session")).json).rawCode, "SESSION_EXPIRED", "8 h absolute lifetime");

    const c = (await signIn(owner)).result.json.sessionToken as string;
    const d = (await signIn(owner)).result.json.sessionToken as string;
    // b (expired, never signed out), c and d: every unrevoked session of the link is ended.
    assert.equal(await revokeMerchantWalletLink(pool, linkId, "WALLET_LOST", f.world.clock), 3, "revoking the link ends every unrevoked session it opened");
    for (const token of [c, d]) assert.equal(parseApiErrorBody((await as(token, "GET", "/v2/merchant/invoices")).json).rawCode, "UNAUTHENTICATED");
    assert.equal((await signIn(owner)).result.status, 403, "no link, no access");

    // Links are append-only: identity cannot change, a revoked link cannot be reactivated, and nothing can be deleted.
    await assert.rejects(pool.query(`UPDATE v2_merchant_wallet_links SET state = 'ACTIVE', revoked_at = NULL, revoke_reason = NULL WHERE link_id = $1`, [linkId]));
    await assert.rejects(pool.query(`DELETE FROM v2_merchant_wallet_links WHERE link_id = $1`, [linkId]));
    const relinked = await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test relink", f.world.clock);
    await assert.rejects(pool.query(`UPDATE v2_merchant_wallet_links SET wallet_address = $2 WHERE link_id = $1`, [relinked, (await key()).address]));
    await assert.rejects(linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "duplicate", f.world.clock), /already has an active merchant link/);
    // A session row must name exactly one access path.
    await assert.rejects(pool.query(`INSERT INTO v2_merchant_sessions (session_id, merchant_id, token_id, token_hash, created_at, expires_at)
      VALUES ($1, $2, NULL, $3, now(), now() + interval '1 hour')`, [randomUUID(), f.merchantId, randomBytes(32)]));
  });

  it("isolates merchants: a linked wallet sees only its own merchant's invoices; the legacy token path still works", async () => {
    const { f, as, signIn } = await setup();
    const owner = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test", f.world.clock);
    const mine = await f.invoice(100);

    // A second merchant (its own world: a provider beneficiary belongs to one merchant) with its own linked wallet.
    const g = await createFiatWorld(pool);
    const stranger = await key();
    await linkMerchantWallet(pool, g.merchantId, stranger.address, "operator", "M6.7 test", f.world.clock);
    const strangerToken = (await signIn(stranger)).result.json.sessionToken as string;
    const theirs = { json: await g.invoice(100) };
    assert.equal((await as(strangerToken, "GET", "/v2/merchant/session")).json.merchantId, g.merchantId);
    const ownerToken = (await signIn(owner)).result.json.sessionToken as string;
    const list = await as(ownerToken, "GET", "/v2/merchant/invoices");
    const ids = (list.json.invoices ?? list.json.items ?? list.json).map((item: { request: { requestId: string } }) => item.request.requestId);
    assert.ok(ids.includes(mine.request.requestId) && !ids.includes(theirs.json.request.requestId));
    assert.equal((await as(ownerToken, "GET", `/v2/merchant/invoices/${theirs.json.request.requestId}`)).status, 404);
    assert.equal((await as(strangerToken, "GET", `/v2/merchant/invoices/${mine.request.requestId}`)).status, 404);

    // The operator access-token session (unchanged path) still opens the same merchant, and says so.
    const legacy = await f.m("GET", "/v2/merchant/session", undefined, null);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.access, "ACCESS_TOKEN");
    assert.equal(legacy.json.walletAddress, null);
  });

  it("refuses a new fiat collection while payouts are paused unless a held-payment test is authorized; nothing is written", async () => {
    const { f, as, signIn } = await setup({ heldCollection: "REFUSE" });
    const owner = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7 test", f.world.clock);
    const signedIn = (await signIn(owner)).result;
    assert.deepEqual(parseMerchantSessionView(signedIn.json.session).collections, { accepting: false, reason: "PAYOUTS_PAUSED" });
    const token = signedIn.json.sessionToken as string;
    const before = (await pool.query(`SELECT (SELECT count(*) FROM v2_payment_requests)::int AS r, (SELECT count(*) FROM v2_settlement_obligations)::int AS o`)).rows[0];
    const refused = await as(token, "POST", "/v2/merchant/invoices", { amountMinor: 200, label: "Corner Coffee", expiresInSeconds: 300 });
    assert.equal(refused.status, 403, refused.raw);
    assert.equal(parseApiErrorBody(refused.json).rawCode, "FIAT_PAYOUT_DISABLED");
    assert.deepEqual((await pool.query(`SELECT (SELECT count(*) FROM v2_payment_requests)::int AS r, (SELECT count(*) FROM v2_settlement_obligations)::int AS o`)).rows[0], before);
    const wallet = await f.world.wallet(0n);
    const features = await f.world.call("GET", "/v2/features", wallet, undefined, null);
    assert.equal(features.json.usdBankSettlement.acceptingCollections, false);
    assert.equal(features.json.usdBankSettlement.heldCollectionTest, false);

    // Payout execution on: collections are accepted (each payout still needs its own authorization, migration 022).
    f.config.payoutExecution = true;
    assert.equal((await as(token, "POST", "/v2/merchant/invoices", { amountMinor: 200, label: "Corner Coffee", expiresInSeconds: 300 })).status, 201);
    assert.deepEqual((await as(token, "GET", "/v2/merchant/session")).json.collections, { accepting: true, reason: "AVAILABLE" });

    // Explicit held-payment test authorization while paused.
    f.config.payoutExecution = false;
    f.config.heldCollection = "AUTHORIZED_HELD_TEST";
    assert.equal((await as(token, "POST", "/v2/merchant/invoices", { amountMinor: 200, label: "Corner Coffee", expiresInSeconds: 300 })).status, 201);
    assert.equal((await f.world.call("GET", "/v2/features", wallet, undefined, null)).json.usdBankSettlement.heldCollectionTest, true);

    assert.equal(heldCollectionFrom({}), "REFUSE", "production default refuses");
    assert.equal(heldCollectionFrom({ V2_FIAT_HELD_COLLECTION: "authorized-test" }), "AUTHORIZED_HELD_TEST");
    assert.throws(() => heldCollectionFrom({ V2_FIAT_HELD_COLLECTION: "yes" }));
  });
});
