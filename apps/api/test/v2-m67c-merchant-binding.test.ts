import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder } from "@solana/kit";
import { parseApiErrorBody } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { redactSecrets } from "../src/v2/redact.ts";
import { WALLET_SESSION_HEADER, linkMerchantWallet, revokeMerchantWalletLink } from "../src/v2/settlement/merchant-auth.ts";
import { createFiatWorld } from "./v2/fiat-world.ts";
import { ORIGIN } from "./v2/world.ts";

/**
 * M6.7-C §A: Core binds every wallet-opened business session to the caller's live personal wallet session.
 *
 * Distinguished here: connecting a wallet (nothing server-side), proving ownership (a signed personal or merchant
 * challenge), the merchant session (signed merchant statement + operator link), authorization to one business (session
 * merchant scope), and revocation/expiry of each. A business session token alone, or with another wallet's personal
 * session, or after personal sign-out or expiry, authorizes nothing; a client-supplied wallet address is never accepted
 * in place of a session. Sign-out still works with the business token alone. The access-token path is unchanged.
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

describe("v2 M6.7-C merchant session bound to the personal wallet session", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_m67c_bind_${randomBytes(6).toString("hex")}`;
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

  /** One fiat world plus a call helper that sends the business token and, optionally, a personal-session header. */
  async function setup() {
    const f = await createFiatWorld(pool);
    const call = async (business: string, personal: string | null, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) => {
      const headers: Record<string, string> = { origin: ORIGIN, authorization: `Bearer ${business}`, "idempotency-key": randomUUID() };
      if (personal !== null) headers[WALLET_SESSION_HEADER] = personal;
      const r = await f.world.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
      return { status: r.statusCode, json: r.body.length ? JSON.parse(r.body) : null, raw: r.body };
    };
    /** The wallet signs in personally (ownership proof #1) and to the business (ownership proof #2 + operator link). */
    const signInBoth = async (wallet: Key) => {
      const personal = (await f.world.wallet(0n, 0n, wallet.keyPair)).token;
      const c = await f.world.app.inject({ method: "POST", url: "/v2/merchant/wallet-challenges", headers: { origin: ORIGIN },
        payload: { cluster: "solana-devnet", walletAddress: wallet.address } });
      const challenge = JSON.parse(c.body) as { challengeId: string; message: string };
      const s = await f.world.app.inject({ method: "POST", url: "/v2/merchant/wallet-sessions", headers: { origin: ORIGIN },
        payload: { challengeId: challenge.challengeId, cluster: "solana-devnet", walletAddress: wallet.address, signature: await sign(wallet, challenge.message) } });
      assert.equal(s.statusCode, 201, s.body);
      return { personal, business: JSON.parse(s.body).sessionToken as string };
    };
    const code = (r: { json: unknown }) => parseApiErrorBody(r.json).rawCode;
    return { f, call, signInBoth, code };
  }

  it("a business token alone, a malformed header, a client-supplied wallet address or a token of the wrong kind authorizes nothing", async () => {
    const { f, call, signInBoth, code } = await setup();
    const owner = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7-C test", f.world.clock);
    const invoice = await f.invoice(100);
    const { personal, business } = await signInBoth(owner);

    assert.equal((await call(business, personal, "GET", "/v2/merchant/session")).status, 200, "bound: same wallet, live personal session");
    for (const path of ["/v2/merchant/session", "/v2/merchant/invoices", `/v2/merchant/invoices/${invoice.request.requestId}`,
      `/v2/merchant/invoices/${invoice.request.requestId}/reconciliation`]) {
      const alone = await call(business, null, "GET", path);
      assert.equal(alone.status, 401, `${path} without the personal session`);
      assert.equal(code(alone), "UNAUTHENTICATED");
      assert.ok(!alone.raw.includes("amountMinor") && !alone.raw.includes(f.merchantId), "a refusal carries no business data");
    }
    // A wallet address in place of a session (the client knows its own connected address) is not proof of ownership.
    assert.equal((await call(business, owner.address, "GET", "/v2/merchant/invoices")).status, 401);
    // Random 43-character value, the business token itself, and the personal token presented as a business bearer.
    assert.equal((await call(business, randomBytes(32).toString("base64url"), "GET", "/v2/merchant/invoices")).status, 401);
    assert.equal((await call(business, business, "GET", "/v2/merchant/invoices")).status, 401, "a business token is not a personal session");
    assert.equal((await call(personal, personal, "GET", "/v2/merchant/invoices")).status, 401, "a personal token is not a business session");

    // Mutations: create and cancel are refused without the binding and nothing is written.
    const before = (await pool.query(`SELECT (SELECT count(*) FROM v2_payment_requests)::int AS r, (SELECT count(*) FROM v2_settlement_obligations)::int AS o`)).rows[0];
    assert.equal((await call(business, null, "POST", "/v2/merchant/invoices", { amountMinor: 200, label: "Corner Coffee", expiresInSeconds: 300 })).status, 401);
    assert.equal((await call(business, null, "POST", `/v2/merchant/invoices/${invoice.request.requestId}/cancel`)).status, 401);
    assert.deepEqual((await pool.query(`SELECT (SELECT count(*) FROM v2_payment_requests)::int AS r, (SELECT count(*) FROM v2_settlement_obligations)::int AS o`)).rows[0], before);
    assert.equal((await pool.query(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [invoice.request.requestId])).rows[0].state, "OPEN");
    // With the binding both work.
    assert.equal((await call(business, personal, "POST", "/v2/merchant/invoices", { amountMinor: 200, label: "Corner Coffee", expiresInSeconds: 300 })).status, 201);
    assert.equal((await call(business, personal, "POST", `/v2/merchant/invoices/${invoice.request.requestId}/cancel`)).status, 200);

    // The header is a credential: it is redacted wherever a header line could be logged.
    assert.ok(!redactSecrets(`x-payblo-wallet-session: ${personal}`).includes(personal));
  });

  it("wallet switching: another wallet's personal session cannot drive this wallet's business session, even for a wallet linked elsewhere", async () => {
    const { f, call, signInBoth, code } = await setup();
    const g = await createFiatWorld(pool);
    const a = await key();
    const b = await key();
    await linkMerchantWallet(pool, f.merchantId, a.address, "operator", "M6.7-C A", f.world.clock);
    await linkMerchantWallet(pool, g.merchantId, b.address, "operator", "M6.7-C B", f.world.clock);
    const invoiceA = await f.invoice(100);
    const invoiceB = await g.invoice(100);
    const sa = await signInBoth(a);
    const sb = await signInBoth(b);
    const unlinked = (await f.world.wallet(0n)).token;

    // Same browser switches its personal wallet from A to B (or to an unlinked wallet) while A's business cookie remains.
    for (const other of [sb.personal, unlinked]) {
      const r = await call(sa.business, other, "GET", `/v2/merchant/invoices/${invoiceA.request.requestId}`);
      assert.equal(r.status, 401, r.raw);
      assert.equal(code(r), "UNAUTHENTICATED");
    }
    // B's own business session reads only B, never A (scope unchanged), and A's session cannot be pointed at B's invoice.
    assert.equal((await call(sb.business, sb.personal, "GET", `/v2/merchant/invoices/${invoiceA.request.requestId}`)).status, 404);
    assert.equal((await call(sa.business, sa.personal, "GET", `/v2/merchant/invoices/${invoiceB.request.requestId}`)).status, 404);
    assert.equal((await call(sb.business, sb.personal, "POST", `/v2/merchant/invoices/${invoiceA.request.requestId}/cancel`)).status, 404);
    assert.equal((await pool.query(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [invoiceA.request.requestId])).rows[0].state, "OPEN");
    // Switching back to A restores A's business (the business session was never handed to B).
    assert.equal((await call(sa.business, sa.personal, "GET", "/v2/merchant/session")).json.merchantId, f.merchantId);
  });

  it("personal sign-out, personal expiry, business expiry and link revocation each end business access; sign-out of the business needs no binding", async () => {
    const { f, call, signInBoth, code } = await setup();
    const owner = await key();
    const linkId = await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7-C test", f.world.clock);

    // Personal sign-out (revocation of the ownership session) ends business access at once.
    const one = await signInBoth(owner);
    assert.equal((await call(one.business, one.personal, "GET", "/v2/merchant/invoices")).status, 200);
    const out = await f.world.app.inject({ method: "DELETE", url: "/v2/auth/session", headers: { origin: ORIGIN, authorization: `Bearer ${one.personal}` } });
    assert.equal(out.statusCode, 204, out.body);
    assert.equal(code(await call(one.business, one.personal, "GET", "/v2/merchant/invoices")), "UNAUTHENTICATED", "personal sign-out ends business use");
    // A new personal session of the same wallet re-binds (the wallet proves ownership again).
    const again = (await f.world.wallet(0n, 0n, owner.keyPair)).token;
    assert.equal((await call(one.business, again, "GET", "/v2/merchant/invoices")).status, 200);

    // Personal expiry: a personal session older than the business session lapses first and takes business access with it.
    const early = (await f.world.wallet(0n, 0n, owner.keyPair)).token;
    f.world.tick(4 * 60 * 60_000);
    const two = await signInBoth(owner);
    f.world.tick(4 * 60 * 60_000 + 1);
    assert.equal(code(await call(two.business, early, "GET", "/v2/merchant/invoices")), "UNAUTHENTICATED", "expired personal session refused");
    assert.equal((await call(two.business, two.personal, "GET", "/v2/merchant/invoices")).status, 200, "the business session itself is still valid");

    // Business expiry is still reported as such, before the binding is looked at.
    f.world.tick(4 * 60 * 60_000);
    assert.equal(code(await call(two.business, (await f.world.wallet(0n, 0n, owner.keyPair)).token, "GET", "/v2/merchant/session")), "SESSION_EXPIRED");

    // Revoked association: a live, matching personal session does not keep a revoked link's business session alive.
    const three = await signInBoth(owner);
    assert.equal((await call(three.business, three.personal, "GET", "/v2/merchant/invoices")).status, 200);
    await revokeMerchantWalletLink(pool, linkId, "SECURITY", f.world.clock);
    assert.equal(code(await call(three.business, three.personal, "GET", "/v2/merchant/invoices")), "UNAUTHENTICATED");

    // Business sign-out needs only the business token (it can only reduce access) and is final.
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7-C relink", f.world.clock);
    const four = await signInBoth(owner);
    assert.equal((await call(four.business, null, "DELETE", "/v2/merchant/session")).status, 204);
    assert.equal(code(await call(four.business, four.personal, "GET", "/v2/merchant/invoices")), "UNAUTHENTICATED");
  });

  it("replay: a consumed merchant challenge cannot mint a second business session, and a personal session from another cluster or revoked state never binds", async () => {
    const { f, call, signInBoth } = await setup();
    const owner = await key();
    await linkMerchantWallet(pool, f.merchantId, owner.address, "operator", "M6.7-C test", f.world.clock);
    const c = JSON.parse((await f.world.app.inject({ method: "POST", url: "/v2/merchant/wallet-challenges", headers: { origin: ORIGIN },
      payload: { cluster: "solana-devnet", walletAddress: owner.address } })).body) as { challengeId: string; message: string };
    const body = { challengeId: c.challengeId, cluster: "solana-devnet", walletAddress: owner.address, signature: await sign(owner, c.message) };
    const first = await f.world.app.inject({ method: "POST", url: "/v2/merchant/wallet-sessions", headers: { origin: ORIGIN }, payload: body });
    const replay = await f.world.app.inject({ method: "POST", url: "/v2/merchant/wallet-sessions", headers: { origin: ORIGIN }, payload: body });
    assert.equal(first.statusCode, 201);
    assert.equal(parseApiErrorBody(JSON.parse(replay.body)).rawCode, "CHALLENGE_INVALID");

    const { personal, business } = await signInBoth(owner);
    // A personal session cannot be on another cluster than the challenge its wallet signed (schema: foreign key to the
    // challenge's wallet and cluster); Core also compares the session's cluster with its own and the business session's.
    const sessionRow = (await pool.query(`SELECT session_id FROM v2_sessions WHERE wallet_address = $1 ORDER BY created_at DESC LIMIT 1`, [owner.address])).rows[0];
    await assert.rejects(pool.query(`UPDATE v2_sessions SET cluster = 'solana-mainnet' WHERE session_id = $1`, [sessionRow.session_id]), /foreign key/);
    assert.equal((await call(business, personal, "GET", "/v2/merchant/invoices")).status, 200);
    await pool.query(`UPDATE v2_sessions SET revoked_at = $2, revoke_reason = 'SIGN_OUT' WHERE session_id = $1`, [sessionRow.session_id, f.world.clock]);
    assert.equal((await call(business, personal, "GET", "/v2/merchant/invoices")).status, 401, "revoked personal session");
  });

  it("the operator access-token path (no wallet) is unchanged and needs no personal session", async () => {
    const { f } = await setup();
    const legacy = await f.m("GET", "/v2/merchant/session", undefined, null);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.access, "ACCESS_TOKEN");
    assert.equal((await f.m("GET", "/v2/merchant/invoices", undefined, null)).status, 200);
  });
});
