import {
  type IsoTimestamp,
  type SolanaAddress,
  type TransactionSignature,
  type Uuid,
  V2ValidationError,
  parseSolanaAddress,
  parseTransactionSignature,
  parseUuid,
  readObject,
} from "./codec.ts";
import { CLUSTER_PROFILES, type Cluster, parseCluster } from "./network.ts";

/** How long a sign-in challenge stays usable. */
export const CHALLENGE_TTL_SECONDS = 300;
/** Absolute session lifetime. Sessions are not extended by activity. */
export const SESSION_TTL_SECONDS = 8 * 60 * 60;
/** Bytes of randomness in a challenge nonce. */
export const NONCE_BYTES = 16;

/** The fixed sentence that tells the user what signing in does and does not do. */
export const SIGN_IN_STATEMENT =
  "Sign in to Payblo. This signature proves you control this wallet. It does not approve any payment or transfer.";

/**
 * The fixed sentence of a merchant (Payblo Business) sign-in (M6.7). A different statement from the personal sign-in, and
 * issued only by the merchant challenge route, so a personal sign-in signature can never be presented as merchant access
 * and the wallet shows the user which one they are approving.
 */
export const MERCHANT_SIGN_IN_STATEMENT =
  "Sign in to Payblo Business as the merchant linked to this wallet. This signature proves you control this wallet. It does not approve any payment or transfer.";

/** The statements a Payblo sign-in message may carry. */
export type SignInPurpose = "WALLET_SESSION" | "MERCHANT_SESSION";

/** POST /v2/auth/challenges request body. */
export type ChallengeRequest = {
  cluster: Cluster;
  walletAddress: SolanaAddress;
};

/** POST /v2/auth/challenges response body. */
export type ChallengeResponse = {
  challengeId: Uuid;
  /** Exact text the wallet must sign with `signMessage`, as UTF-8 bytes. */
  message: string;
  expiresAt: IsoTimestamp;
};

/**
 * POST /v2/auth/sessions request body. The challenge, wallet and cluster
 * must all be the ones the challenge was issued for; the database enforces
 * the binding with a composite foreign key.
 */
export type SessionRequest = {
  challengeId: Uuid;
  cluster: Cluster;
  walletAddress: SolanaAddress;
  /** Base58 ed25519 signature over the UTF-8 bytes of the challenge message. */
  signature: TransactionSignature;
};

/**
 * Checks that a stored challenge may create a session for this request:
 * same wallet, same cluster, unconsumed and unexpired. One failure reason is
 * reported for all cases so the cause is not revealed.
 *
 * Inputs:
 *   challenge - Stored challenge row.
 *   request - Parsed session request.
 *   now - Database time.
 *
 * Returns:
 *   True when the challenge binds to this request.
 *
 * Errors: None.
 */
export function challengeBindsTo(
  challenge: { walletAddress: string; cluster: Cluster; expiresAt: Date; consumedAt: Date | null },
  request: SessionRequest,
  now: Date,
): boolean {
  return challenge.walletAddress === request.walletAddress && challenge.cluster === request.cluster &&
    challenge.consumedAt === null && challenge.expiresAt.getTime() > now.getTime();
}

/** Session view returned by POST /v2/auth/sessions and GET /v2/auth/session. */
export type SessionView = {
  sessionId: Uuid;
  walletAddress: SolanaAddress;
  cluster: Cluster;
  createdAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  /** What the session allows. Never includes spending. */
  scope: "READ_AND_PREPARE";
};

/** Inputs to the sign-in message. Every field comes from the server. */
export type SignInMessageFields = {
  /** Host the user is on, from server configuration, e.g. `pay.example.com`. */
  domain: string;
  /** Full origin, from server configuration, e.g. `https://pay.example.com`. */
  uri: string;
  walletAddress: SolanaAddress;
  cluster: Cluster;
  nonce: string;
  issuedAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  challengeId: Uuid;
  /** Which sign-in this is; absent: the personal wallet session. */
  purpose?: SignInPurpose;
};

/**
 * Parses the challenge request body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If a field is missing, unknown or malformed.
 */
export function parseChallengeRequest(value: unknown): ChallengeRequest {
  const body = readObject(value, "", ["cluster", "walletAddress"]);
  return {
    cluster: parseCluster(body["cluster"], "cluster"),
    walletAddress: parseSolanaAddress(body["walletAddress"], "walletAddress"),
  };
}

/**
 * Parses the session request body.
 *
 * Inputs:
 *   value - Parsed JSON body.
 *
 * Returns:
 *   The request.
 *
 * Errors:
 *   V2ValidationError - If a field is missing, unknown or malformed.
 */
export function parseSessionRequest(value: unknown): SessionRequest {
  const body = readObject(value, "", ["challengeId", "cluster", "walletAddress", "signature"]);
  return {
    challengeId: parseUuid(body["challengeId"], "challengeId"),
    cluster: parseCluster(body["cluster"], "cluster"),
    walletAddress: parseSolanaAddress(body["walletAddress"], "walletAddress"),
    signature: parseTransactionSignature(body["signature"], "signature"),
  };
}

/**
 * Builds the sign-in message in the Sign-In With Solana layout. The server
 * stores the exact text it issued and verifies the signature against those
 * stored bytes, never against text the client sends back.
 *
 * Inputs:
 *   fields - Server-chosen values. The domain and URI come from server
 *   configuration, never from request headers.
 *
 * Returns:
 *   The message text, lines joined with `\n`.
 *
 * Errors:
 *   V2ValidationError - If the domain or URI is malformed or they disagree,
 *   or the nonce is not lowercase hex.
 */
export function buildSignInMessage(fields: SignInMessageFields): string {
  if (!/^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(fields.domain)) {
    throw new V2ValidationError("domain", "must be a lowercase host");
  }
  let origin: URL;
  try {
    origin = new URL(fields.uri);
  } catch {
    throw new V2ValidationError("uri", "must be an absolute URL");
  }
  if (origin.host !== fields.domain || (origin.protocol !== "https:" && origin.hostname !== "localhost")) {
    throw new V2ValidationError("uri", "must be an https origin on the configured domain");
  }
  if (!/^[0-9a-f]{32,64}$/.test(fields.nonce)) {
    throw new V2ValidationError("nonce", "must be 32 to 64 lowercase hex characters");
  }
  return [
    `${fields.domain} wants you to sign in with your Solana account:`,
    fields.walletAddress,
    "",
    fields.purpose === "MERCHANT_SESSION" ? MERCHANT_SIGN_IN_STATEMENT : SIGN_IN_STATEMENT,
    "",
    `URI: ${fields.uri}`,
    "Version: 1",
    `Chain ID: ${CLUSTER_PROFILES[fields.cluster].siwsChainId}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt}`,
    `Expiration Time: ${fields.expiresAt}`,
    `Request ID: ${fields.challengeId}`,
  ].join("\n");
}
