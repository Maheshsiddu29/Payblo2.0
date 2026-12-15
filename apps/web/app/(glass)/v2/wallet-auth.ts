import type { getWallets } from "@wallet-standard/app";
import {
  encodeBase58, ERROR_CODES, MERCHANT_SIGN_IN_STATEMENT, parseMerchantSessionView, parseSolanaAddress, type Cluster, type MerchantSessionView,
  type SessionView,
} from "@payblo/shared/v2";
import { api, readChallenge, readSessionView, ServiceError } from "./service.ts";

export type RegisteredWallet = ReturnType<ReturnType<typeof getWallets>["get"]>[number];
type Account = RegisteredWallet["accounts"][number];
type Chain = "solana:devnet" | "solana:mainnet";
type ConnectFeature = { connect: (input: { silent: false }) => Promise<{ accounts: readonly Account[] }> };
type MessageFeature = { signMessage: (input: { account: Account; message: Uint8Array }) => Promise<readonly {
  signature: Uint8Array; signedMessage: Uint8Array;
}[]> };
export type TransactionFeature = { supportedTransactionVersions: readonly (number | string)[]; signTransaction: (input: {
  account: Account; transaction: Uint8Array; chain: Chain;
}) => Promise<readonly { signedTransaction: Uint8Array }[]> };

const STAGE_TEXT = {
  connect: "Connect wallet",
  account: "Check wallet account and network",
  challenge: "Get sign-in challenge",
  message: "Request wallet message signature",
  session: "Verify sign-in signature",
  cookie: "Check browser session",
} as const;

type AuthStage = keyof typeof STAGE_TEXT;

const WALLET_ERRORS: Readonly<Record<string, string>> = {
  "4001": "Approval was declined or dismissed.",
  "4100": "Reconnect your wallet and approve its access to Payblo.",
  "4200": "This wallet does not support the requested operation.",
  "4900": "Unlock or reconnect your wallet and try again.",
  "4901": "Select the network shown in Payblo and try again.",
  "-32000": "The wallet rejected the request as invalid.",
  "-32002": "Finish the request already open in your wallet.",
  "-32003": "The wallet could not create the signature.",
  "-32601": "This wallet does not support the requested operation.",
  "-32603": "The wallet could not complete the request.",
};

const AUTH_ERRORS: Readonly<Record<string, string>> = {
  WALLET_UNSUPPORTED: "This wallet needs a Solana account that can sign messages and versioned transactions on this network.",
  WALLET_ADDRESS: "The wallet returned an invalid Solana address.",
  WALLET_MESSAGE: "The wallet returned an invalid signature or changed the sign-in message.",
  SESSION_BINDING: "The session does not match the selected wallet or network.",
  RATE_LIMITED: "Wait a minute and try again.",
  ORIGIN_NOT_ALLOWED: "Open the canonical Payblo checkout and try again.",
  CHALLENGE_INVALID: "Start again to get a fresh sign-in challenge.",
  WALLET_SIGNATURE_INVALID: "Payblo could not verify the wallet signature. Reconnect the same account and try again.",
  CLUSTER_DISABLED: "The payment service does not support the displayed network.",
  UNAUTHENTICATED: "The browser did not retain the sign-in session. Allow site cookies and try again.",
  FORBIDDEN: "This wallet is not linked to a Payblo business. Fiat payments need a business account set up by Payblo.",
  MERCHANT_MESSAGE: "The business sign-in message was not the one Payblo issues for this site. Nothing was signed.",
  PROVIDER_UNAVAILABLE: "The payment service did not answer. Try again shortly.",
};

/** Inputs: stage - Failed operation. cause - Wallet or service error. trace - Recent proxy request ID.
 * Returns: Safe diagnostic text. Errors: None. */
function authProblem(stage: AuthStage, cause: unknown, trace?: string) {
  let code = "REQUEST_FAILED";
  let detail = "Try again and share this code with Payblo if it persists.";
  if (cause instanceof ServiceError) {
    if (Object.hasOwn(AUTH_ERRORS, cause.code) || (ERROR_CODES as readonly string[]).includes(cause.code)) code = cause.code;
    detail = AUTH_ERRORS[code] ?? detail;
  } else if (stage === "connect" || stage === "message") {
    code = "WALLET_REQUEST_FAILED";
    const raw = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
    if ((typeof raw === "number" || typeof raw === "string") && Object.hasOwn(WALLET_ERRORS, String(raw))) {
      code = String(raw);
      detail = WALLET_ERRORS[code]!;
    }
  }
  const reference = trace && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(trace) ? ` Reference ${trace}.` : "";
  return new Error(`${STAGE_TEXT[stage]} failed (${code}). ${detail}${reference}`);
}

/** Inputs: wallet - Registered Wallet Standard wallet. cluster and chain - Configured network.
 * current - Previous cookie-backed session.
 * Returns: Connected account and verified session. Errors: Safe stage, code and optional request reference. */
export async function authenticateWallet(wallet: RegisteredWallet, cluster: Cluster, chain: Chain, current: SessionView | null) {
  let stage: AuthStage = "connect";
  let trace: string | undefined;
  /** Inputs: id - Proxy request ID. Returns: Nothing. Errors: None. */
  const onTrace = (id: string) => { trace = id; };
  try {
    const feature = wallet.features["standard:connect"] as ConnectFeature;
    const { accounts } = await feature.connect({ silent: false });

    stage = "account";
    const account = accounts.find((entry) => entry.chains.includes(chain) &&
      entry.features.includes("solana:signMessage") && entry.features.includes("solana:signTransaction"));
    const signing = wallet.features["solana:signTransaction"] as TransactionFeature;
    if (!account || !Array.isArray(signing?.supportedTransactionVersions) || !signing.supportedTransactionVersions.includes(0)) {
      throw new ServiceError("WALLET_UNSUPPORTED", "");
    }
    let walletAddress: ReturnType<typeof parseSolanaAddress>;
    try {
      walletAddress = parseSolanaAddress(account.address, "wallet");
    } catch {
      throw new ServiceError("WALLET_ADDRESS", "");
    }
    if (current?.walletAddress === walletAddress && current.cluster === cluster) return { account, session: current };

    stage = "challenge";
    const challenge = await api("auth/challenges", readChallenge, { method: "POST", body: { cluster, walletAddress }, onTrace });

    stage = "message";
    const message = new TextEncoder().encode(challenge.message);
    const signer = wallet.features["solana:signMessage"] as MessageFeature;
    const [result] = await signer.signMessage({ account, message: message.slice() });
    if (!(result?.signature instanceof Uint8Array) || result.signature.length !== 64 ||
        !(result.signedMessage instanceof Uint8Array) || result.signedMessage.length !== message.length ||
        !result.signedMessage.every((byte, index) => byte === message[index])) {
      throw new ServiceError("WALLET_MESSAGE", "");
    }

    stage = "session";
    const view = await api("auth/sessions", readSessionView, { method: "POST", body: {
      challengeId: challenge.challengeId, cluster, walletAddress, signature: encodeBase58(result.signature),
    }, onTrace });
    if (view.walletAddress !== walletAddress || view.cluster !== cluster) throw new ServiceError("SESSION_BINDING", "");

    stage = "cookie";
    const session = await api("auth/session", readSessionView, { onTrace });
    if (session.sessionId !== view.sessionId || session.walletAddress !== walletAddress || session.cluster !== cluster) {
      throw new ServiceError("SESSION_BINDING", "");
    }
    return { account, session };
  } catch (cause) {
    throw authProblem(stage, cause, trace);
  }
}

/**
 * Signs in to Payblo Business with the already-connected wallet account (M6.7 §D): one wallet message approval, no access
 * token. The message is checked before the wallet is asked to sign it: it must be the merchant statement, for this
 * site's host, for this account. Core opens the session only for a wallet Payblo has linked to a business.
 * Inputs: wallet - Connected wallet. account - Its signed-in account. cluster - Deployment cluster.
 * Returns: The merchant session view (its token stays in an HttpOnly cookie).
 * Errors: Error with a staged, user-facing message (FORBIDDEN when the wallet has no business link).
 */
export async function authenticateMerchantWallet(wallet: RegisteredWallet, account: Account, cluster: Cluster): Promise<MerchantSessionView> {
  let stage: AuthStage = "challenge";
  let trace: string | undefined;
  /** Inputs: id - Proxy request ID. Returns: Nothing. Errors: None. */
  const onTrace = (id: string) => { trace = id; };
  try {
    const walletAddress = parseSolanaAddress(account.address, "wallet");
    const challenge = await api("merchant/wallet-challenges", readChallenge, { method: "POST", body: { cluster, walletAddress }, onTrace });
    const lines = challenge.message.split("\n");
    if (lines[0] !== `${location.host} wants you to sign in with your Solana account:` || lines[1] !== walletAddress ||
        lines[3] !== MERCHANT_SIGN_IN_STATEMENT) throw new ServiceError("MERCHANT_MESSAGE", "");

    stage = "message";
    const message = new TextEncoder().encode(challenge.message);
    const signer = wallet.features["solana:signMessage"] as MessageFeature;
    const [result] = await signer.signMessage({ account, message: message.slice() });
    if (!(result?.signature instanceof Uint8Array) || result.signature.length !== 64 ||
        !(result.signedMessage instanceof Uint8Array) || result.signedMessage.length !== message.length ||
        !result.signedMessage.every((byte, index) => byte === message[index])) {
      throw new ServiceError("WALLET_MESSAGE", "");
    }

    stage = "session";
    const view = await api("merchant/wallet-sessions", parseMerchantSessionView, { method: "POST", body: {
      challengeId: challenge.challengeId, cluster, walletAddress, signature: encodeBase58(result.signature),
    }, onTrace });
    if (view.walletAddress !== walletAddress || view.access !== "WALLET") throw new ServiceError("SESSION_BINDING", "");

    stage = "cookie";
    const session = await api("merchant/session", parseMerchantSessionView, { onTrace });
    if (session.sessionId !== view.sessionId || session.walletAddress !== walletAddress) throw new ServiceError("SESSION_BINDING", "");
    return session;
  } catch (cause) {
    if (cause instanceof ServiceError && cause.code === "FORBIDDEN") throw new ServiceError("FORBIDDEN", AUTH_ERRORS.FORBIDDEN!);
    throw authProblem(stage, cause, trace);
  }
}
