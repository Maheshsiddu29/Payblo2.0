import { createHash } from "node:crypto";
import { type Address, amountFromDecimalString, parseAddress } from "@payblo/shared";

export type ApiConfig = {
  host: string;
  port: number;
};

/** One authenticated caller. The token itself is never stored, only its digest. */
export type ApiCaller = {
  ownerId: string;
  ownerAddress: Address;
};

export type PersistenceConfig = {
  databaseUrl: string;
  /** AES-256-GCM key for recipient identifiers. Exactly 32 bytes. */
  recipientKey: Buffer;
  /** SHA-256 hex of a bearer token to the caller it authenticates. */
  callersByTokenDigest: ReadonlyMap<string, ApiCaller>;
  /** How long a worker may hold a claimed job before the lease expires. */
  jobLeaseSeconds: number;
  /** Requests per owner per minute. Enforced in this process. */
  rateLimitPerMinute: number;
  /** Ceiling on authorized debit per owner per UTC day, in token units. */
  maxDailyDebitUsdc: bigint;
};

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3001;
const MIN_PORT = 1;
const MAX_PORT = 65535;

const DEFAULT_LEASE_SECONDS = 30;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
const RECIPIENT_KEY_BYTES = 32;
const MIN_TOKEN_LENGTH = 16;

/**
 * Reads the address the API should bind to.
 *
 * Inputs:
 *   env - Process environment. HOST and PORT are optional.
 *
 * Returns:
 *   host - Bind address. Defaults to 127.0.0.1.
 *   port - TCP port from 1 to 65535. Defaults to 3001.
 *
 * Errors:
 *   Error - If HOST is empty, or PORT is not an integer in range.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const host = (env.HOST ?? DEFAULT_HOST).trim();
  if (host.length === 0) {
    throw new Error("HOST must not be empty");
  }

  const portText = (env.PORT ?? String(DEFAULT_PORT)).trim();
  if (!/^[0-9]+$/.test(portText)) {
    throw new Error(`PORT must be an integer from ${MIN_PORT} to ${MAX_PORT}`);
  }

  const port = Number(portText);
  if (port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`PORT must be an integer from ${MIN_PORT} to ${MAX_PORT}`);
  }

  return { host, port };
}

/**
 * Hashes a bearer token so the configuration holds no usable secret.
 *
 * Inputs:
 *   token - The bearer token as presented by a caller.
 *
 * Returns:
 *   Lowercase hex SHA-256 digest of the token.
 *
 * Errors: None.
 */
export function tokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Reads one positive integer setting.
 *
 * Inputs:
 *   raw - Value from the environment, or undefined.
 *   fallback - Used when the value is absent.
 *   label - Name quoted in the error message.
 *
 * Returns:
 *   The parsed integer, or the fallback.
 *
 * Errors:
 *   Error - If the value is present but not a positive integer.
 */
function readPositiveInteger(
  raw: string | undefined,
  fallback: number,
  label: string,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const text = raw.trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error(`${label} must be a positive integer`);
  }
  return Number(text);
}

/**
 * Parses API_TOKENS into the callers the API accepts.
 *
 * The format is a comma-separated list of token:ownerId:ownerAddress. The
 * owner address is the chain account the authorization belongs to, and
 * ownerId scopes idempotency keys and the daily cap.
 *
 * Inputs:
 *   raw - Value of API_TOKENS.
 *
 * Returns:
 *   A map from token digest to caller. Never contains a raw token.
 *
 * Errors:
 *   Error - If the list is empty, an entry is malformed, a token is shorter
 *   than 16 characters, an owner id repeats, or an address is not 20 bytes of
 *   hex. The offending token is never included in the message.
 */
function parseApiTokens(raw: string | undefined): ReadonlyMap<string, ApiCaller> {
  const text = (raw ?? "").trim();
  if (text.length === 0) {
    throw new Error("API_TOKENS must list at least one token:ownerId:ownerAddress entry");
  }

  const callers = new Map<string, ApiCaller>();
  const seenOwnerIds = new Set<string>();

  for (const entry of text.split(",")) {
    const parts = entry.trim().split(":");
    if (parts.length !== 3) {
      throw new Error("Each API_TOKENS entry must be token:ownerId:ownerAddress");
    }
    const token = (parts[0] ?? "").trim();
    const ownerId = (parts[1] ?? "").trim();
    const addressText = (parts[2] ?? "").trim();

    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`An API token must be at least ${MIN_TOKEN_LENGTH} characters`);
    }
    if (ownerId.length === 0) {
      throw new Error("An API_TOKENS entry has an empty ownerId");
    }
    if (seenOwnerIds.has(ownerId)) {
      throw new Error(`API_TOKENS repeats ownerId ${ownerId}`);
    }

    let ownerAddress: Address;
    try {
      ownerAddress = parseAddress(addressText);
    } catch {
      throw new Error(`API_TOKENS has an invalid owner address for ownerId ${ownerId}`);
    }

    const digest = tokenDigest(token);
    if (callers.has(digest)) {
      throw new Error("API_TOKENS repeats a token");
    }
    seenOwnerIds.add(ownerId);
    callers.set(digest, { ownerId, ownerAddress });
  }

  return callers;
}

/**
 * Reads the settings the persistent API and worker need.
 *
 * Every secret comes from the environment. Nothing here is logged, and the
 * connection string is never echoed back in an error.
 *
 * Inputs:
 *   env - Process environment. DATABASE_URL, RECIPIENT_ENCRYPTION_KEY and
 *   API_TOKENS are required. JOB_LEASE_SECONDS, RATE_LIMIT_PER_MINUTE and
 *   MAX_DAILY_DEBIT_USDC are optional.
 *
 * Returns:
 *   The persistence and request-protection settings.
 *
 * Errors:
 *   Error - If a required value is missing, the encryption key is not 32 bytes
 *   of hex, API_TOKENS is malformed, or a numeric setting is not a positive
 *   integer. MAX_DAILY_DEBIT_USDC must be a canonical decimal string.
 */
export function loadPersistenceConfig(
  env: NodeJS.ProcessEnv = process.env,
): PersistenceConfig {
  const databaseUrl = (env.DATABASE_URL ?? "").trim();
  if (databaseUrl.length === 0) {
    throw new Error("DATABASE_URL must be set");
  }

  const keyText = (env.RECIPIENT_ENCRYPTION_KEY ?? "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(keyText)) {
    throw new Error("RECIPIENT_ENCRYPTION_KEY must be 32 bytes of hex");
  }
  const recipientKey = Buffer.from(keyText, "hex");
  if (recipientKey.length !== RECIPIENT_KEY_BYTES) {
    throw new Error("RECIPIENT_ENCRYPTION_KEY must be 32 bytes of hex");
  }

  const dailyCapText = (env.MAX_DAILY_DEBIT_USDC ?? "").trim();
  let maxDailyDebitUsdc: bigint;
  if (dailyCapText.length === 0) {
    // 10_000 USDC at 6 decimals. A cap must always exist, so an unset
    // environment is bounded rather than unlimited.
    maxDailyDebitUsdc = 10_000_000_000n;
  } else {
    try {
      maxDailyDebitUsdc = amountFromDecimalString(dailyCapText);
    } catch {
      throw new Error("MAX_DAILY_DEBIT_USDC must be a canonical decimal string");
    }
    if (maxDailyDebitUsdc <= 0n) {
      throw new Error("MAX_DAILY_DEBIT_USDC must be positive");
    }
  }

  return {
    databaseUrl,
    recipientKey,
    callersByTokenDigest: parseApiTokens(env.API_TOKENS),
    jobLeaseSeconds: readPositiveInteger(
      env.JOB_LEASE_SECONDS,
      DEFAULT_LEASE_SECONDS,
      "JOB_LEASE_SECONDS",
    ),
    rateLimitPerMinute: readPositiveInteger(
      env.RATE_LIMIT_PER_MINUTE,
      DEFAULT_RATE_LIMIT_PER_MINUTE,
      "RATE_LIMIT_PER_MINUTE",
    ),
    maxDailyDebitUsdc,
  };
}

/** Where the vault lives, for the chain observer. */
export type ChainConfig = {
  rpcUrl: string;
  chainId: bigint;
  vaultAddress: Address;
  /** Immutable token the deployed vault must use. */
  settlementToken: Address;
  /** Block the vault was deployed in. The observer starts here. */
  startBlock: bigint;
  /**
   * Blocks to stay behind the head. Hedera reaches consensus before a block is
   * exposed, so zero is correct there, but a chain that can reorganize needs a
   * margin or the observer records state that is later undone.
   */
  confirmations: bigint;
};

/**
 * Reads the chain observer's settings, or reports that it is not configured.
 *
 * Returns null rather than throwing when nothing is set, because a vault that
 * has not been deployed yet is the normal state before EX01 is broadcast. Once
 * any of the settings is present they must all be valid: a half-configured
 * observer would read the wrong vault or the wrong chain.
 *
 * Inputs:
 *   env - Environment to read. Defaults to the process environment.
 *
 * Returns:
 *   The chain settings, or null when none are set.
 *
 * Errors:
 *   Error - If some settings are present but any is missing or malformed.
 */
export function loadChainConfig(env: NodeJS.ProcessEnv = process.env): ChainConfig | null {
  const rpcUrl = (env.CHAIN_RPC_URL ?? "").trim();
  const chainIdText = (env.CHAIN_ID ?? "").trim();
  const vaultText = (env.VAULT_ADDRESS ?? "").trim();
  const startBlockText = (env.VAULT_START_BLOCK ?? "").trim();

  const provided = [rpcUrl, chainIdText, vaultText, startBlockText].filter(
    (value) => value.length > 0,
  );
  if (provided.length === 0) return null;

  if (rpcUrl.length === 0) throw new Error("CHAIN_RPC_URL must be set to observe a vault");
  if (!/^[0-9]+$/.test(chainIdText)) throw new Error("CHAIN_ID must be a positive integer");
  const chainId = BigInt(chainIdText);
  if (chainId <= 0n) throw new Error("CHAIN_ID must be a positive integer");

  let vaultAddress: Address;
  try {
    vaultAddress = parseAddress(vaultText as Address);
  } catch {
    throw new Error("VAULT_ADDRESS must be 20 bytes of hex");
  }

  if (!/^[0-9]+$/.test(startBlockText)) {
    throw new Error("VAULT_START_BLOCK must be a non-negative integer");
  }
  const startBlock = BigInt(startBlockText);

  const confirmationsText = (env.CHAIN_CONFIRMATIONS ?? "").trim();
  let confirmations = 0n;
  if (confirmationsText.length > 0) {
    if (!/^[0-9]+$/.test(confirmationsText)) {
      throw new Error("CHAIN_CONFIRMATIONS must be a non-negative integer");
    }
    confirmations = BigInt(confirmationsText);
  }

  let settlementToken: Address;
  try {
    settlementToken = parseAddress((env.SETTLEMENT_TOKEN ?? "").trim());
  } catch {
    throw new Error("SETTLEMENT_TOKEN must be set to a 20-byte token address to observe a vault");
  }
  if (settlementToken === `0x${"00".repeat(20)}`) {
    throw new Error("SETTLEMENT_TOKEN must not be the zero address");
  }
  return { rpcUrl, chainId, vaultAddress, settlementToken, startBlock, confirmations };
}
