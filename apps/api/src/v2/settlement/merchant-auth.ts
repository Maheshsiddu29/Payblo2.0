import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { getBase58Encoder } from "@solana/kit";
import {
  type ChallengeRequest, type ChallengeResponse, type Cluster, type MerchantCollectionAvailability, type MerchantSessionView,
  type MerchantSettlementDestination, type SessionRequest, CHALLENGE_TTL_SECONDS, NONCE_BYTES, buildSignInMessage, challengeBindsTo,
  parseSolanaAddress,
} from "@payblo/shared/v2";
import { withTransaction } from "../../db.ts";
import { type V2Context, V2Error, lockOne, newId, sha256 } from "../context.ts";
import { verifyMessageSignature } from "../solana/payment-tx.ts";
import type { RapydUsdPort } from "./rapyd-usd.ts";
import { USD_PAYOUT_METHOD, canonicalDigest } from "./rapyd-usd.ts";

/**
 * Demonstration merchant authentication for USD bank merchants, who have no
 * wallet. The operator issues a random access token bound to one merchant;
 * the merchant exchanges it, in a request body, for a short session whose
 * token the web app keeps only in an HttpOnly cookie. Only SHA-256 digests of
 * either token are stored. Tokens expire and can be revoked; revoking an
 * access token revokes its sessions.
 *
 * This is not production onboarding: there is no self-service sign-up, no
 * recovery and no second factor.
 */

/** Session lifetime. Never longer than the access token that created it. */
export const MERCHANT_SESSION_TTL_SECONDS = 8 * 60 * 60;
/** Default and maximum access-token lifetime. */
export const ACCESS_TOKEN_DEFAULT_DAYS = 7;
export const ACCESS_TOKEN_MAX_DAYS = 30;

export type MerchantPrincipal = {
  sessionId: string; merchantId: string; displayName: string; cluster: Cluster;
  /** How the session was opened (M6.7). */
  access: "WALLET" | "ACCESS_TOKEN";
  /** The linked wallet of a WALLET session; null for an access-token session. */
  walletAddress: string | null;
};

/**
 * 32 random bytes as base64url: 43 characters, about 256 bits.
 *
 * Inputs: none.
 *
 * Returns:
 *   A new token.
 *
 * Errors: None.
 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Creates a USD bank sandbox merchant.
 *
 * Inputs:
 *   pool - Database pool.
 *   displayName - Shown to customers on invoices.
 *   now - Time.
 *
 * Returns:
 *   The merchant id.
 *
 * Errors:
 *   DatabaseError - Constraint violation (for example an empty name).
 */
export async function createMerchant(pool: Pool, displayName: string, now: Date): Promise<string> {
  const merchantId = newId();
  await pool.query(
    `INSERT INTO v2_merchants (merchant_id, cluster, display_name, settlement_mode, created_at) VALUES ($1, 'solana-devnet', $2, 'USD_BANK_SANDBOX', $3)`,
    [merchantId, displayName, now]);
  return merchantId;
}

/**
 * Issues an access token. The caller shows it once to the operator and never logs it.
 *
 * Inputs:
 *   pool - Database pool.
 *   merchantId - Merchant.
 *   days - Lifetime, 1..30.
 *   now - Time.
 *
 * Returns:
 *   Token id, the token and its expiry.
 *
 * Errors:
 *   Error - Lifetime out of range or unknown merchant.
 */
export async function issueMerchantAccessToken(pool: Pool, merchantId: string, days: number, now: Date): Promise<{ tokenId: string; token: string; expiresAt: Date }> {
  if (!Number.isInteger(days) || days < 1 || days > ACCESS_TOKEN_MAX_DAYS) throw new Error(`access token lifetime must be 1 to ${ACCESS_TOKEN_MAX_DAYS} days`);
  const token = newToken();
  const tokenId = newId();
  const expiresAt = new Date(now.getTime() + days * 86_400_000);
  await pool.query(
    `INSERT INTO v2_merchant_access_tokens (token_id, merchant_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)`,
    [tokenId, merchantId, sha256(token), now, expiresAt]);
  return { tokenId, token, expiresAt };
}

/**
 * Revokes an access token and every session created from it.
 *
 * Inputs:
 *   pool - Database pool.
 *   tokenId - Token id.
 *   reason - OPERATOR, SECURITY or ROTATED.
 *   now - Time.
 *
 * Returns:
 *   Number of sessions revoked.
 *
 * Errors:
 *   Error - Unknown token.
 */
export async function revokeMerchantAccessToken(pool: Pool, tokenId: string, reason: "OPERATOR" | "SECURITY" | "ROTATED", now: Date): Promise<number> {
  return withTransaction(pool, async (client) => {
    const token = await client.query(`UPDATE v2_merchant_access_tokens SET revoked_at = COALESCE(revoked_at, $2), revoke_reason = COALESCE(revoke_reason, $3)
      WHERE token_id = $1 RETURNING token_id`, [tokenId, now, reason]);
    if ((token.rowCount ?? 0) === 0) throw new Error("unknown access token");
    const sessions = await client.query(`UPDATE v2_merchant_sessions SET revoked_at = $2, revoke_reason = 'TOKEN_REVOKED'
      WHERE token_id = $1 AND revoked_at IS NULL`, [tokenId, now]);
    return sessions.rowCount ?? 0;
  });
}

/**
 * Exchanges an access token for a merchant session.
 *
 * Inputs:
 *   ctx - Service context.
 *   accessToken - Token from the request body.
 *
 * Returns:
 *   The session view and the session token (for the HttpOnly cookie only).
 *
 * Errors:
 *   V2Error UNAUTHENTICATED - Unknown, revoked or expired token, or a disabled merchant.
 */
export async function createMerchantSession(ctx: V2Context, accessToken: string): Promise<{ session: MerchantSessionView; sessionToken: string }> {
  const now = ctx.now();
  return withTransaction(ctx.pool, async (client) => {
    const row = await lockOne<{ token_id: string; merchant_id: string; expires_at: Date; revoked_at: Date | null; display_name: string; disabled_at: Date | null; cluster: Cluster }>(client,
      `SELECT t.token_id, t.merchant_id, t.expires_at, t.revoked_at, m.display_name, m.disabled_at, m.cluster
         FROM v2_merchant_access_tokens t JOIN v2_merchants m ON m.merchant_id = t.merchant_id
        WHERE t.token_hash = $1 FOR UPDATE OF t`, [sha256(accessToken)]);
    if (row === null || row.revoked_at !== null || row.expires_at.getTime() <= now.getTime() || row.disabled_at !== null || row.cluster !== ctx.cluster) {
      throw new V2Error("UNAUTHENTICATED", "This merchant access link is not valid. Ask Payblo for a new one.");
    }
    const sessionToken = newToken();
    const sessionId = newId();
    const expiresAt = new Date(Math.min(now.getTime() + MERCHANT_SESSION_TTL_SECONDS * 1000, row.expires_at.getTime()));
    await client.query(
      `INSERT INTO v2_merchant_sessions (session_id, merchant_id, token_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
      [sessionId, row.merchant_id, row.token_id, sha256(sessionToken), now, expiresAt]);
    await client.query(`UPDATE v2_merchant_access_tokens SET last_exchanged_at = $2 WHERE token_id = $1`, [row.token_id, now]);
    return {
      sessionToken,
      session: {
        sessionId: sessionId as never, merchantId: row.merchant_id as never, displayName: row.display_name, settlementMode: "USD_BANK_SANDBOX",
        cluster: "solana-devnet", createdAt: now.toISOString() as never, expiresAt: expiresAt.toISOString() as never,
        ...(await merchantAccountFacts(ctx, client, row.merchant_id)), access: "ACCESS_TOKEN", walletAddress: null,
      },
    };
  });
}

/**
 * Issues a merchant sign-in challenge (M6.7). Always issued, whether or not the wallet is linked, so the response never
 * tells a caller which wallets belong to a merchant; the link is checked only after a valid signature.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Cluster and wallet.
 *
 * Returns:
 *   The challenge: an exact message with the merchant statement, single use, expiring in CHALLENGE_TTL_SECONDS.
 *
 * Errors:
 *   V2Error CLUSTER_DISABLED - Another network.
 */
export async function createMerchantWalletChallenge(ctx: V2Context, request: ChallengeRequest): Promise<ChallengeResponse> {
  if (request.cluster !== ctx.cluster) throw new V2Error("CLUSTER_DISABLED", "This network is not enabled on this server.");
  const challengeId = newId();
  const issuedAt = ctx.now();
  const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_SECONDS * 1000);
  const nonce = randomBytes(NONCE_BYTES).toString("hex");
  const message = buildSignInMessage({
    domain: ctx.config.domain, uri: ctx.config.webOrigin, walletAddress: request.walletAddress, cluster: request.cluster, nonce,
    issuedAt: issuedAt.toISOString() as never, expiresAt: expiresAt.toISOString() as never, challengeId: challengeId as never, purpose: "MERCHANT_SESSION",
  });
  await ctx.pool.query(
    `INSERT INTO v2_merchant_wallet_challenges (challenge_id, cluster, wallet_address, nonce, domain, message, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [challengeId, request.cluster, request.walletAddress, nonce, ctx.config.domain, message, issuedAt, expiresAt]);
  return { challengeId: challengeId as never, message, expiresAt: expiresAt.toISOString() as never };
}

/**
 * Opens a merchant session from a signed merchant challenge (M6.7).
 *
 * Order, all in one transaction with the challenge row locked: the challenge must be unexpired, unconsumed and bound to
 * this wallet and cluster; the signature must verify over the stored message; the challenge is then consumed whatever
 * follows (one signature, one decision); only then is the wallet's ACTIVE link read. No link, a disabled merchant or
 * another cluster: FORBIDDEN, and no session.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Challenge id, cluster, wallet and base58 signature.
 *
 * Returns:
 *   The session view and the session token (for the HttpOnly cookie only).
 *
 * Errors:
 *   V2Error CHALLENGE_INVALID, WALLET_SIGNATURE_INVALID, FORBIDDEN.
 */
export async function createMerchantWalletSession(ctx: V2Context, request: SessionRequest): Promise<{ session: MerchantSessionView; sessionToken: string }> {
  const signatureBytes = new Uint8Array(getBase58Encoder().encode(request.signature));
  const outcome = await withTransaction(ctx.pool, async (client) => {
    const now = ctx.now();
    const challenge = await lockOne<{ wallet_address: string; cluster: Cluster; message: string; expires_at: Date; consumed_at: Date | null }>(client,
      `SELECT wallet_address, cluster, message, expires_at, consumed_at FROM v2_merchant_wallet_challenges WHERE challenge_id = $1 FOR UPDATE`,
      [request.challengeId]);
    if (challenge === null || challenge.cluster !== ctx.cluster || !challengeBindsTo(
      { walletAddress: challenge.wallet_address, cluster: challenge.cluster, expiresAt: challenge.expires_at, consumedAt: challenge.consumed_at }, request, now)) {
      throw new V2Error("CHALLENGE_INVALID", "This sign-in request is no longer valid. Start again.");
    }
    if (!(await verifyMessageSignature(request.walletAddress, signatureBytes, new TextEncoder().encode(challenge.message)))) {
      throw new V2Error("WALLET_SIGNATURE_INVALID", "The wallet signature could not be verified.");
    }
    const consumed = await client.query(`UPDATE v2_merchant_wallet_challenges SET consumed_at = $2 WHERE challenge_id = $1 AND consumed_at IS NULL`,
      [request.challengeId, now]);
    if (consumed.rowCount !== 1) throw new V2Error("CHALLENGE_INVALID", "This sign-in request is no longer valid. Start again.");
    const link = (await client.query<{ link_id: string; merchant_id: string; display_name: string; disabled_at: Date | null; cluster: Cluster }>(
      `SELECT l.link_id, l.merchant_id, m.display_name, m.disabled_at, m.cluster
         FROM v2_merchant_wallet_links l JOIN v2_merchants m ON m.merchant_id = l.merchant_id
        WHERE l.cluster = $1 AND l.wallet_address = $2 AND l.state = 'ACTIVE' FOR SHARE OF l`, [ctx.cluster, request.walletAddress])).rows[0];
    // The consumed challenge is committed either way, so a refused signature can never be replayed after a link appears.
    if (link === undefined || link.disabled_at !== null || link.cluster !== ctx.cluster) return { refused: true as const };
    const sessionToken = newToken();
    const sessionId = newId();
    const expiresAt = new Date(now.getTime() + MERCHANT_SESSION_TTL_SECONDS * 1000);
    await client.query(
      `INSERT INTO v2_merchant_sessions (session_id, merchant_id, token_id, token_hash, created_at, expires_at, wallet_link_id, wallet_address, wallet_challenge_id)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
      [sessionId, link.merchant_id, sha256(sessionToken), now, expiresAt, link.link_id, request.walletAddress, request.challengeId]);
    return {
      refused: false as const, sessionToken,
      session: {
        sessionId: sessionId as never, merchantId: link.merchant_id as never, displayName: link.display_name, settlementMode: "USD_BANK_SANDBOX" as const,
        cluster: "solana-devnet" as const, createdAt: now.toISOString() as never, expiresAt: expiresAt.toISOString() as never,
        ...(await merchantAccountFacts(ctx, client, link.merchant_id)), access: "WALLET" as const, walletAddress: request.walletAddress,
      },
    };
  });
  if (outcome.refused) throw new V2Error("FORBIDDEN", "This wallet is not linked to a Payblo business. Fiat payments need a business account set up by Payblo.");
  return { session: outcome.session, sessionToken: outcome.sessionToken };
}

/**
 * The merchant's verified settlement destination and whether a new USD collection is accepted now (M6.7). Last four
 * digits and the provider's display name only.
 *
 * Inputs:
 *   ctx - Service context.
 *   client - Connection or pool.
 *   merchantId - Merchant.
 *
 * Returns:
 *   settlementDestination and collections for the session view.
 *
 * Errors: DatabaseError from pg.
 */
export async function merchantAccountFacts(ctx: V2Context, client: PoolClient | Pool, merchantId: string):
    Promise<{ settlementDestination: MerchantSettlementDestination | null; collections: MerchantCollectionAvailability }> {
  const settlement = ctx.settlement ?? null;
  const beneficiary = (await client.query<{ provider_beneficiary_id: string; display_name: string; account_last4: string }>(
    `SELECT provider_beneficiary_id, display_name, account_last4 FROM v2_bank_beneficiaries WHERE merchant_id = $1 AND state = 'ACTIVE'`,
    [merchantId])).rows[0];
  const verified = beneficiary !== undefined && settlement !== null && beneficiary.provider_beneficiary_id === settlement.config.pinned.beneficiaryId;
  const settlementDestination = verified
    ? { kind: "US_BANK_ACH" as const, environment: "SANDBOX" as const, displayName: beneficiary.display_name, accountLast4: beneficiary.account_last4 }
    : null;
  return { settlementDestination, collections: collectionAvailability(ctx, verified) };
}

/**
 * Whether a new USD collection may start (M6.7 §C). While payouts are paused a collection would be held after the customer
 * pays, so it is refused unless the operator explicitly authorized held-payment test collections.
 *
 * Inputs:
 *   ctx - Service context.
 *   verifiedDestination - The merchant has an operator-verified destination matching the pinned beneficiary.
 *
 * Returns:
 *   accepting and the reason.
 *
 * Errors: None.
 */
export function collectionAvailability(ctx: Pick<V2Context, "settlement" | "cluster">, verifiedDestination: boolean): MerchantCollectionAvailability {
  const settlement = ctx.settlement ?? null;
  if (settlement === null || ctx.cluster !== "solana-devnet") return { accepting: false, reason: "SETTLEMENT_UNAVAILABLE" };
  if (!verifiedDestination) return { accepting: false, reason: "NO_VERIFIED_DESTINATION" };
  if (settlement.config.payoutExecution) return { accepting: true, reason: "AVAILABLE" };
  return settlement.config.heldCollection === "AUTHORIZED_HELD_TEST"
    ? { accepting: true, reason: "PAYOUTS_PAUSED_HELD_TEST" }
    : { accepting: false, reason: "PAYOUTS_PAUSED" };
}

/**
 * Links a wallet to a merchant (M6.7). Operator tool only: no API route creates a link. Refused if the wallet already
 * has an ACTIVE link (to this or another merchant) or the merchant is disabled or on another cluster.
 *
 * Inputs:
 *   pool - Database pool.
 *   merchantId - Merchant.
 *   walletAddress - Solana address.
 *   linkedBy - Operator identity, e.g. "operator".
 *   approvalReference - The approval this rests on.
 *   now - Time.
 *
 * Returns:
 *   The link id.
 *
 * Errors:
 *   Error - Invalid address, unknown or disabled merchant, or an existing ACTIVE link for the wallet.
 */
export async function linkMerchantWallet(pool: Pool, merchantId: string, walletAddress: string, linkedBy: string, approvalReference: string, now: Date): Promise<string> {
  const wallet = parseSolanaAddress(walletAddress, "wallet");
  return withTransaction(pool, async (client) => {
    const merchant = await lockOne<{ cluster: Cluster; disabled_at: Date | null }>(client,
      `SELECT cluster, disabled_at FROM v2_merchants WHERE merchant_id = $1 FOR SHARE`, [merchantId]);
    if (merchant === null) throw new Error("unknown merchant");
    if (merchant.disabled_at !== null) throw new Error("the merchant is disabled");
    const existing = await client.query(`SELECT link_id FROM v2_merchant_wallet_links WHERE cluster = $1 AND wallet_address = $2 AND state = 'ACTIVE'`,
      [merchant.cluster, wallet]);
    if ((existing.rowCount ?? 0) > 0) throw new Error("this wallet already has an active merchant link; revoke it first");
    const linkId = newId();
    await client.query(
      `INSERT INTO v2_merchant_wallet_links (link_id, merchant_id, cluster, wallet_address, state, linked_by, approval_reference, created_at)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7)`, [linkId, merchantId, merchant.cluster, wallet, linkedBy, approvalReference, now]);
    return linkId;
  });
}

/**
 * Revokes a wallet link and ends every session it opened, in one transaction (M6.7).
 *
 * Inputs:
 *   pool - Database pool.
 *   linkId - Link.
 *   reason - OPERATOR, SECURITY, WALLET_LOST or MERCHANT_REQUEST.
 *   now - Time.
 *
 * Returns:
 *   Number of sessions ended.
 *
 * Errors:
 *   Error - Unknown or already revoked link.
 */
export async function revokeMerchantWalletLink(pool: Pool, linkId: string, reason: "OPERATOR" | "SECURITY" | "WALLET_LOST" | "MERCHANT_REQUEST", now: Date): Promise<number> {
  return withTransaction(pool, async (client) => {
    const link = await client.query(`UPDATE v2_merchant_wallet_links SET state = 'REVOKED', revoked_at = $2, revoke_reason = $3
      WHERE link_id = $1 AND state = 'ACTIVE' RETURNING link_id`, [linkId, now, reason]);
    if ((link.rowCount ?? 0) === 0) throw new Error("unknown or already revoked link");
    const sessions = await client.query(`UPDATE v2_merchant_sessions SET revoked_at = $2, revoke_reason = 'LINK_REVOKED'
      WHERE wallet_link_id = $1 AND revoked_at IS NULL`, [linkId, now]);
    return sessions.rowCount ?? 0;
  });
}

/**
 * Header carrying the caller's personal wallet session token alongside a merchant request (M6.7-C). The web proxy fills
 * it from its own HttpOnly personal-session cookie; it is never taken from a client-supplied wallet address.
 */
export const WALLET_SESSION_HEADER = "x-payblo-wallet-session";

/**
 * Binds a wallet-opened merchant session to the caller's current personal wallet session (M6.7-C §A).
 *
 * A WALLET merchant session proves that its wallet signed the merchant statement when it was opened. Every later request
 * must also present a personal session that Core issued after that same wallet signed a personal challenge, is unrevoked
 * and unexpired, and is on this cluster. So a business session cannot outlive personal sign-out or expiry, cannot be used
 * after the browser switches to another wallet, and a business session token alone (without the wallet's own session)
 * authorizes nothing. Access-token sessions have no wallet and are unchanged. Sign-out does not call this.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - The authenticated merchant principal.
 *   walletSessionToken - Personal session token from WALLET_SESSION_HEADER, or undefined.
 *
 * Returns:
 *   The principal unchanged.
 *
 * Errors:
 *   V2Error UNAUTHENTICATED - Missing, unknown, revoked, expired or other-cluster personal session, or another wallet's.
 */
export async function requireBoundWallet(ctx: V2Context, principal: MerchantPrincipal, walletSessionToken: string | undefined): Promise<MerchantPrincipal> {
  if (principal.access !== "WALLET") return principal;
  const refused = () => new V2Error("UNAUTHENTICATED", "Sign in to your business again.");
  if (walletSessionToken === undefined || !/^[A-Za-z0-9_-]{43}$/.test(walletSessionToken)) throw refused();
  const row = (await ctx.pool.query<{ wallet_address: string; cluster: Cluster; expires_at: Date; revoked_at: Date | null }>(
    `SELECT wallet_address, cluster, expires_at, revoked_at FROM v2_sessions WHERE token_hash = $1`, [sha256(walletSessionToken)])).rows[0];
  if (row === undefined || row.revoked_at !== null || row.expires_at.getTime() <= ctx.now().getTime() || row.cluster !== ctx.cluster ||
      row.cluster !== principal.cluster || row.wallet_address !== principal.walletAddress) throw refused();
  return principal;
}

/**
 * Authenticates a merchant session token.
 *
 * Inputs:
 *   ctx - Service context.
 *   token - Bearer token from the proxy (taken from the HttpOnly cookie).
 *
 * Returns:
 *   The merchant principal. A WALLET principal must still pass requireBoundWallet before it acts (routes do both).
 *
 * Errors:
 *   V2Error UNAUTHENTICATED or SESSION_EXPIRED.
 */
export async function authenticateMerchant(ctx: V2Context, token: string): Promise<MerchantPrincipal> {
  // An access-token session needs its token unrevoked and unexpired (unchanged); a wallet session needs its link still
  // ACTIVE (M6.7). Either way the merchant must be enabled and on this cluster.
  const result = await ctx.pool.query<{ session_id: string; merchant_id: string; expires_at: Date; revoked_at: Date | null; token_id: string | null;
    token_revoked: Date | null; token_expires: Date | null; wallet_link_id: string | null; wallet_address: string | null; link_state: string | null;
    disabled_at: Date | null; display_name: string; cluster: Cluster }>(
    `SELECT s.session_id, s.merchant_id, s.expires_at, s.revoked_at, s.token_id, t.revoked_at AS token_revoked, t.expires_at AS token_expires,
            s.wallet_link_id, s.wallet_address, l.state AS link_state, m.disabled_at, m.display_name, m.cluster
       FROM v2_merchant_sessions s
       LEFT JOIN v2_merchant_access_tokens t ON t.token_id = s.token_id
       LEFT JOIN v2_merchant_wallet_links l ON l.link_id = s.wallet_link_id
       JOIN v2_merchants m ON m.merchant_id = s.merchant_id
      WHERE s.token_hash = $1`, [sha256(token)]);
  const row = result.rows[0];
  const now = ctx.now().getTime();
  const wallet = row?.wallet_link_id != null;
  if (row === undefined || row.revoked_at !== null || row.disabled_at !== null || row.cluster !== ctx.cluster ||
      (wallet ? row.link_state !== "ACTIVE" || row.wallet_address === null : row.token_id === null || row.token_revoked !== null)) {
    throw new V2Error("UNAUTHENTICATED", "Sign in to continue.");
  }
  if (row.expires_at.getTime() <= now || (!wallet && row.token_expires!.getTime() <= now)) {
    throw new V2Error("SESSION_EXPIRED", "Your session expired. Sign in again.");
  }
  return { sessionId: row.session_id, merchantId: row.merchant_id, displayName: row.display_name, cluster: row.cluster,
    access: wallet ? "WALLET" : "ACCESS_TOKEN", walletAddress: wallet ? row.wallet_address : null };
}

/**
 * Ends the current merchant session.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError from pg.
 */
export async function revokeMerchantSession(ctx: V2Context, principal: MerchantPrincipal): Promise<void> {
  await ctx.pool.query(`UPDATE v2_merchant_sessions SET revoked_at = $2, revoke_reason = 'SIGN_OUT' WHERE session_id = $1 AND revoked_at IS NULL`,
    [principal.sessionId, ctx.now()]);
}

/**
 * Registers a merchant's bank beneficiary after an authoritative provider
 * read. Operator tool only: no API route calls this. Retires the previous
 * active beneficiary in the same transaction.
 *
 * Inputs:
 *   pool - Database pool.
 *   provider - Rapyd port.
 *   merchantId - Merchant.
 *   providerBeneficiaryId - beneficiary_... created in Rapyd Sandbox.
 *   now - Time.
 *
 * Returns:
 *   The beneficiary id.
 *
 * Errors:
 *   Error - The provider record is not a US, USD, company ACH bank beneficiary with that id.
 */
export async function registerBeneficiary(pool: Pool, provider: RapydUsdPort, merchantId: string, providerBeneficiaryId: string, now: Date): Promise<string> {
  const record = await provider.readBeneficiary(providerBeneficiaryId);
  const account = String(record.account_number ?? "");
  const checked = {
    id: record.id, category: record.category, country: record.country, currency: record.currency,
    entity_type: record.entity_type, default_payout_method_type: record.default_payout_method_type,
  };
  if (record.id !== providerBeneficiaryId || record.category !== "bank" || String(record.country).toUpperCase() !== "US" ||
      String(record.currency).toUpperCase() !== "USD" || record.entity_type !== "company" ||
      record.default_payout_method_type !== USD_PAYOUT_METHOD || !/^[0-9]{4,20}$/.test(account)) {
    throw new Error("the provider beneficiary is not a US USD company ACH bank account");
  }
  const displayName = String(record.company_name ?? record.name ?? "").slice(0, 100);
  if (displayName.length === 0) throw new Error("the provider beneficiary has no company name");
  const beneficiaryId = newId();
  await withTransaction(pool, async (client) => {
    await client.query(`UPDATE v2_bank_beneficiaries SET state = 'RETIRED', retired_at = $2 WHERE merchant_id = $1 AND state = 'ACTIVE'`, [merchantId, now]);
    await client.query(
      `INSERT INTO v2_bank_beneficiaries (beneficiary_id, merchant_id, provider, environment, provider_beneficiary_id, payout_method, country, currency,
         entity_type, display_name, account_last4, verification, verified_at, state, created_at)
       VALUES ($1, $2, 'rapyd', 'SANDBOX', $3, $4, 'US', 'USD', 'company', $5, $6, $7, $8, 'ACTIVE', $8)`,
      [beneficiaryId, merchantId, providerBeneficiaryId, USD_PAYOUT_METHOD, displayName, account.slice(-4),
        JSON.stringify({ source: "GET /v1/payouts/beneficiary", checked, recordSha256: canonicalDigest({ ...checked, company_name: displayName, account_last4: account.slice(-4) }) }), now]);
  });
  return beneficiaryId;
}
