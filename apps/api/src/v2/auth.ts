import { randomBytes } from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import {
  type ChallengeRequest,
  type ChallengeResponse,
  type Cluster,
  type SessionRequest,
  type SessionView,
  CHALLENGE_TTL_SECONDS,
  NONCE_BYTES,
  SESSION_TTL_SECONDS,
  buildSignInMessage,
  challengeBindsTo,
} from "@payblo/shared/v2";
import { withTransaction } from "../db.ts";
import { type V2Context, V2Error, lockOne, newId, sha256 } from "./context.ts";
import { verifyMessageSignature } from "./solana/payment-tx.ts";

/**
 * Wallet sign-in: a server-built Sign-In With Solana message, signed once,
 * exchanged for an 8-hour session bound to the same wallet and cluster.
 */

/** The authenticated caller of a v2 request. */
export type SessionPrincipal = { sessionId: string; walletAddress: string; cluster: Cluster };

/**
 * Issues a sign-in challenge.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Parsed challenge request.
 *
 * Returns:
 *   The challenge id, exact message and expiry.
 *
 * Errors:
 *   V2Error CLUSTER_DISABLED - If the request is for another cluster.
 */
export async function createChallenge(ctx: V2Context, request: ChallengeRequest): Promise<ChallengeResponse> {
  if (request.cluster !== ctx.cluster) {
    throw new V2Error("CLUSTER_DISABLED", "This network is not enabled on this server.");
  }
  const challengeId = newId();
  const issuedAt = ctx.now();
  const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_SECONDS * 1000);
  const nonce = randomBytes(NONCE_BYTES).toString("hex");
  const message = buildSignInMessage({
    domain: ctx.config.domain,
    uri: ctx.config.webOrigin,
    walletAddress: request.walletAddress,
    cluster: request.cluster,
    nonce,
    issuedAt: issuedAt.toISOString() as never,
    expiresAt: expiresAt.toISOString() as never,
    challengeId: challengeId as never,
  });
  await ctx.pool.query(
    `INSERT INTO v2_wallet_challenges (challenge_id, cluster, wallet_address, nonce, domain, message, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [challengeId, request.cluster, request.walletAddress, nonce, ctx.config.domain, message, issuedAt, expiresAt],
  );
  return { challengeId: challengeId as never, message, expiresAt: expiresAt.toISOString() as never };
}

/**
 * Exchanges a signed challenge for a session. The signature is verified
 * against the stored message bytes; the challenge is consumed atomically.
 *
 * Inputs:
 *   ctx - Service context.
 *   request - Parsed session request.
 *
 * Returns:
 *   The bearer token (shown once) and the session view.
 *
 * Errors:
 *   V2Error CHALLENGE_INVALID - Unknown, expired, used, or for another wallet or cluster.
 *   V2Error WALLET_SIGNATURE_INVALID - If the signature does not verify.
 */
export async function createSession(ctx: V2Context, request: SessionRequest): Promise<{ sessionToken: string; session: SessionView }> {
  const signatureBytes = new Uint8Array(getBase58Encoder().encode(request.signature));
  return withTransaction(ctx.pool, async (client) => {
    const now = ctx.now();
    const challenge = await lockOne<{ wallet_address: string; cluster: Cluster; message: string; expires_at: Date; consumed_at: Date | null }>(
      client,
      `SELECT wallet_address, cluster, message, expires_at, consumed_at FROM v2_wallet_challenges WHERE challenge_id = $1 FOR UPDATE`,
      [request.challengeId],
    );
    if (challenge === null || !challengeBindsTo(
      { walletAddress: challenge.wallet_address, cluster: challenge.cluster, expiresAt: challenge.expires_at, consumedAt: challenge.consumed_at },
      request, now)) {
      throw new V2Error("CHALLENGE_INVALID", "This sign-in request is no longer valid. Start again.");
    }
    const valid = await verifyMessageSignature(request.walletAddress, signatureBytes, new TextEncoder().encode(challenge.message));
    if (!valid) {
      throw new V2Error("WALLET_SIGNATURE_INVALID", "The wallet signature could not be verified.");
    }
    await client.query(`UPDATE v2_wallet_challenges SET consumed_at = $2 WHERE challenge_id = $1 AND consumed_at IS NULL`,
      [request.challengeId, now]);
    const token = randomBytes(32).toString("base64url");
    const sessionId = newId();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
    await client.query(
      `INSERT INTO v2_sessions (session_id, token_hash, challenge_id, cluster, wallet_address, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sessionId, sha256(token), request.challengeId, request.cluster, request.walletAddress, now, expiresAt],
    );
    return {
      sessionToken: token,
      session: {
        sessionId: sessionId as never,
        walletAddress: request.walletAddress,
        cluster: request.cluster,
        createdAt: now.toISOString() as never,
        expiresAt: expiresAt.toISOString() as never,
        scope: "READ_AND_PREPARE",
      },
    };
  });
}

/**
 * Resolves a bearer token to its session.
 *
 * Inputs:
 *   ctx - Service context.
 *   token - Bearer token from the Authorization header.
 *
 * Returns:
 *   The principal.
 *
 * Errors:
 *   V2Error UNAUTHENTICATED - Unknown or revoked token.
 *   V2Error SESSION_EXPIRED - Past its absolute expiry.
 */
export async function authenticateSession(ctx: V2Context, token: string): Promise<SessionPrincipal> {
  const result = await ctx.pool.query<{ session_id: string; wallet_address: string; cluster: Cluster; expires_at: Date; revoked_at: Date | null }>(
    `SELECT session_id, wallet_address, cluster, expires_at, revoked_at FROM v2_sessions WHERE token_hash = $1`,
    [sha256(token)],
  );
  const row = result.rows[0];
  if (row === undefined || row.revoked_at !== null) {
    throw new V2Error("UNAUTHENTICATED", "Sign in to continue.");
  }
  if (row.expires_at.getTime() <= ctx.now().getTime()) {
    throw new V2Error("SESSION_EXPIRED", "Your session expired. Sign in again.");
  }
  if (row.cluster !== ctx.cluster) {
    throw new V2Error("CLUSTER_MISMATCH", "This session is for another network.");
  }
  return { sessionId: row.session_id, walletAddress: row.wallet_address, cluster: row.cluster };
}

/**
 * Revokes the current session.
 *
 * Inputs:
 *   ctx - Service context.
 *   principal - Caller.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError from pg.
 */
export async function revokeSession(ctx: V2Context, principal: SessionPrincipal): Promise<void> {
  await ctx.pool.query(
    `UPDATE v2_sessions SET revoked_at = $2, revoke_reason = 'SIGN_OUT' WHERE session_id = $1 AND revoked_at IS NULL`,
    [principal.sessionId, ctx.now()],
  );
}
