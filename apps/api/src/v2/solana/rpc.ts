import {
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
  address,
  createSolanaRpc,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isSolanaError,
  SOLANA_ERROR__MALFORMED_JSON_RPC_ERROR,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import { getTokenDecoder } from "@solana-program/token";

/**
 * The Solana reads and writes the payment engine needs, behind one small
 * interface. The production implementation uses Solana Kit's RPC client;
 * tests use an in-memory ledger with the same behaviour. Every amount is a
 * bigint and every call states its commitment.
 */

export type Commitment = "confirmed" | "finalized";

/** An SPL token account as read from RPC, or a missing one. */
export type TokenAccountRead = {
  exists: boolean;
  /** Owning program of the account (SPL Token for a valid account). */
  programId: string | null;
  owner: string | null;
  mint: string | null;
  amount: bigint;
  slot: bigint;
};

/** Post-state of selected accounts after a simulation. */
export type SimulationResult = {
  err: unknown | null;
  unitsConsumed: number;
  slot: bigint;
  /** Token amount per requested token account after simulation (null when the account does not exist). */
  tokenAmounts: Map<string, bigint | null>;
  /** Lamports per requested account after simulation. */
  lamports: Map<string, bigint>;
  logs: string[];
  /** Label of the endpoint that answered (provenance; never a URL). */
  endpoint?: string;
};

/** A landed transaction, normalised. */
export type LandedTransaction = {
  slot: bigint;
  blockTime: number | null;
  err: unknown | null;
  fee: bigint;
  /** Full wire bytes as stored by the ledger (signatures and message). */
  wireBytes: Uint8Array;
  /** Token balances before and after, by account address. */
  tokenBalances: { account: string; mint: string; owner: string | null; pre: bigint; post: bigint }[];
};

export type SignatureStatus = {
  slot: bigint;
  err: unknown | null;
  confirmationStatus: "processed" | "confirmed" | "finalized" | null;
};

export interface SolanaRpcPort {
  /** Human label for logs and proofs, never a URL with a key. */
  readonly label: string;
  /**
   * The same endpoints for background reads (M6.7-C S4): a rate-limited answer is thrown to the caller, which backs off,
   * instead of being repeated on the other endpoint. Absent on single-endpoint ports (tests, verifiers): use the port itself.
   */
  readonly background?: SolanaRpcPort;
  getGenesisHash(): Promise<string>;
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: bigint; slot: bigint }>;
  getBlockHeight(commitment: Commitment): Promise<bigint>;
  getLamports(account: string): Promise<{ lamports: bigint; slot: bigint }>;
  getTokenAccount(account: string): Promise<TokenAccountRead>;
  /** Lamports an account of `space` bytes needs to be rent exempt, as the cluster reports it now. */
  getRentExemption(space: number): Promise<bigint>;
  simulate(
    wireBytes: Uint8Array,
    options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] },
  ): Promise<SimulationResult>;
  /**
   * One endpoint's view of a simulation and the accounts it changes: every account read with one getMultipleAccounts
   * (one slot for all of them) in parallel with the simulation. The caller accepts the pair only when both report the
   * same slot. Token accounts decode as getTokenAccount does; a missing lamport account reads as 0.
   */
  snapshotSimulation(
    wireBytes: Uint8Array,
    options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] },
  ): Promise<{ accountsSlot: bigint; tokens: TokenAccountRead[]; lamports: bigint[]; simulation: SimulationResult }>;
  /**
   * Sends exact recorded bytes with the node's standard preflight on (signature verification and simulation at
   * confirmed commitment) and the node's own retries off. Returns the transaction signature. A preflight refusal is
   * an error like any other: the caller keeps the attempt open and reconciliation decides its outcome from the chain.
   */
  sendRaw(wireBytes: Uint8Array): Promise<string>;
  getSignatureStatus(signature: string): Promise<SignatureStatus | null>;
  /** Statuses of recent signatures in one request (no history search), in the order given. */
  getSignatureStatuses(signatures: string[]): Promise<(SignatureStatus | null)[]>;
  getTransaction(signature: string, commitment: Commitment): Promise<LandedTransaction | null>;
  /**
   * Signatures that touched an account, newest first, with each one's block time when the node knows it.
   * `limit` defaults to 50; `before` continues from an older page; `until` stops at (excludes) a known signature.
   * `contextSlot` is the slot the answer reflects, read with a second request; `withContextSlot: false` skips that
   * request and returns null (callers that do not use the slot).
   */
  getSignaturesForAddress(
    account: string, commitment: Commitment, options?: { limit?: number; before?: string; until?: string; withContextSlot?: boolean },
  ): Promise<{ signatures: string[]; blockTimes: (number | null)[]; contextSlot: bigint | null }>;
}

/**
 * Why an RPC call failed, as far as the client can tell:
 * - TIMEOUT: no answer before the call's deadline (the request may still have reached the node);
 * - RATE_LIMITED: HTTP 429 or a JSON-RPC rate-limit answer;
 * - TRANSPORT: connection failure, HTTP 5xx/408, or a node-health JSON-RPC error (unhealthy, behind, slot or block not available);
 * - MALFORMED: the answer could not be parsed or did not have the expected shape;
 * - REJECTED: the node understood the request and refused it deterministically (invalid params, other 4xx). Another endpoint
 *   would answer the same, so it is never failed over.
 */
export type RpcFailureCategory = "TIMEOUT" | "RATE_LIMITED" | "TRANSPORT" | "MALFORMED" | "REJECTED";

/** RPC failed or answered something unusable. Carries a sanitized classification: never a URL, key, body or address. */
export class RpcUnavailableError extends Error {
  readonly category: RpcFailureCategory;
  /** RPC method, e.g. getAccountInfo. */
  readonly method: string | null;
  /** Endpoint label (rpc-1), never the URL. */
  readonly endpoint: string | null;
  readonly httpStatus: number | null;
  readonly rpcCode: number | null;

  constructor(message: string, options?: {
    cause?: unknown; category?: RpcFailureCategory; method?: string | null; endpoint?: string | null; httpStatus?: number | null; rpcCode?: number | null;
  }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RpcUnavailableError";
    this.category = options?.category ?? "TRANSPORT";
    this.method = options?.method ?? null;
    this.endpoint = options?.endpoint ?? null;
    this.httpStatus = options?.httpStatus ?? null;
    this.rpcCode = options?.rpcCode ?? null;
  }

  /** Whether a read-only call that failed this way may be tried again, on this or another endpoint. */
  get retryable(): boolean {
    return this.category !== "REJECTED";
  }

  /** Log-safe fields. */
  toLog(): { category: RpcFailureCategory; method: string | null; endpoint: string | null; httpStatus: number | null; rpcCode: number | null } {
    return { category: this.category, method: this.method, endpoint: this.endpoint, httpStatus: this.httpStatus, rpcCode: this.rpcCode };
  }
}

/** JSON-RPC server errors that describe the node's health or data availability: another node may answer. */
const NODE_HEALTH_CODES = new Set([-32001, -32004, -32005, -32007, -32009, -32011, -32014, -32016, -32019, -32603]);
/** JSON-RPC codes some providers use for rate limiting. */
const RATE_LIMIT_CODES = new Set([-32429, 429]);

/**
 * Classifies a failed send (transport plus JSON-RPC envelope) without reading any payload text into the result.
 *
 * Inputs:
 *   error - What the client threw.
 *
 * Returns:
 *   Category, HTTP status and JSON-RPC code when known.
 *
 * Errors: None.
 */
export function classifyRpcFailure(error: unknown): { category: RpcFailureCategory; httpStatus: number | null; rpcCode: number | null } {
  const name = typeof error === "object" && error !== null && "name" in error ? String((error as { name: unknown }).name) : "";
  if (name === "TimeoutError" || name === "AbortError") return { category: "TIMEOUT", httpStatus: null, rpcCode: null };
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    const status = Number(error.context.statusCode);
    if (status === 429) return { category: "RATE_LIMITED", httpStatus: status, rpcCode: null };
    if (status === 408 || status >= 500) return { category: "TRANSPORT", httpStatus: status, rpcCode: null };
    return { category: "REJECTED", httpStatus: status, rpcCode: null };
  }
  if (isSolanaError(error)) {
    const code = Number(error.context.__code);
    if (code < 0 && code >= -32768) {
      const message = error.message.toLowerCase();
      if (RATE_LIMIT_CODES.has(code) || message.includes("rate limit") || message.includes("too many requests")) {
        return { category: "RATE_LIMITED", httpStatus: null, rpcCode: code };
      }
      if (code === -32700) return { category: "MALFORMED", httpStatus: null, rpcCode: code };
      if (NODE_HEALTH_CODES.has(code)) return { category: "TRANSPORT", httpStatus: null, rpcCode: code };
      // Any other server-defined code in the -32000..-32099 range is treated as transient; the standard request errors are not.
      if (code <= -32000 && code >= -32099 && code !== -32002 && code !== -32003 && code !== -32013 && code !== -32015) {
        return { category: "TRANSPORT", httpStatus: null, rpcCode: code };
      }
      return { category: "REJECTED", httpStatus: null, rpcCode: code };
    }
    if (isSolanaError(error, SOLANA_ERROR__MALFORMED_JSON_RPC_ERROR)) return { category: "MALFORMED", httpStatus: null, rpcCode: null };
    return { category: "MALFORMED", httpStatus: null, rpcCode: null };
  }
  if (error instanceof SyntaxError) return { category: "MALFORMED", httpStatus: null, rpcCode: null };
  return { category: "TRANSPORT", httpStatus: null, rpcCode: null };
}

/** Per-method deadlines (ms) for one request to one endpoint. Hosted PAY-05 reads took 40–1,710 ms. */
export const DEFAULT_RPC_DEADLINES_MS: Readonly<Record<string, number>> = {
  getGenesisHash: 4_000,
  getLatestBlockhash: 3_000,
  getBlockHeight: 2_500,
  getBalance: 3_000,
  getMinimumBalanceForRentExemption: 3_000,
  getAccountInfo: 3_000,
  getMultipleAccounts: 3_500,
  simulateTransaction: 4_000,
  getSignatureStatuses: 3_000,
  getTransaction: 5_000,
  getSignaturesForAddress: 5_000,
  // A broadcast is never retried or failed over; its deadline only bounds how long the request holds the response.
  // A timeout leaves the outcome unknown, and the recorded attempt is reconciled before anything replaces it.
  sendTransaction: 8_000,
};

const base64 = getBase64Encoder();

/**
 * Runs one RPC request with a deadline and converts any failure into a classified RpcUnavailableError.
 * The request and the parsing of its answer are separate, so an answer that arrived but could not be read is MALFORMED.
 *
 * Inputs:
 *   endpoint - Endpoint label.
 *   method - RPC method name.
 *   deadlineMs - Deadline for the request.
 *   send - Sends the request with the abort signal.
 *   parse - Turns the answer into the port's result.
 *
 * Returns:
 *   The parsed result.
 *
 * Errors:
 *   RpcUnavailableError - Classified.
 */
async function guarded<R, T>(endpoint: string, method: string, deadlineMs: number, send: (signal: AbortSignal) => Promise<R>, parse: (raw: R) => T): Promise<T> {
  let raw: R;
  try {
    raw = await send(AbortSignal.timeout(deadlineMs));
  } catch (error) {
    const { category, httpStatus, rpcCode } = classifyRpcFailure(error);
    throw new RpcUnavailableError(`RPC ${method} failed (${category})`, { cause: error, category, method, endpoint, httpStatus, rpcCode });
  }
  try {
    return parse(raw);
  } catch (error) {
    throw new RpcUnavailableError(`RPC ${method} answer was not usable (MALFORMED)`, { cause: error, category: "MALFORMED", method, endpoint });
  }
}

/**
 * Decodes an account read as an SPL token account.
 *
 * Inputs:
 *   value - The account, or null when it does not exist.
 *   slot - The slot of the answer.
 *   tokenDecoder - SPL token account decoder.
 *
 * Returns:
 *   The token account read. A non-token account is reported as existing with no owner or mint.
 *
 * Errors:
 *   Error - If the account data cannot be decoded.
 */
function decodeTokenAccount(
  value: { owner: string; data: readonly [string, string] | [string, string] } | null,
  slot: bigint,
  tokenDecoder: ReturnType<typeof getTokenDecoder>,
): TokenAccountRead {
  if (value === null) return { exists: false, programId: null, owner: null, mint: null, amount: 0n, slot };
  const data = base64.encode(value.data[0]);
  if (value.owner !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" || data.length !== 165) {
    return { exists: true, programId: value.owner, owner: null, mint: null, amount: 0n, slot };
  }
  const token = tokenDecoder.decode(data);
  return { exists: true, programId: value.owner, owner: token.owner, mint: token.mint, amount: token.amount, slot };
}

/**
 * Encodes bytes as standard base64 for RPC.
 *
 * Inputs:
 *   bytes - Raw bytes.
 *
 * Returns:
 *   Base64 text.
 *
 * Errors: None.
 */
function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * Creates the production RPC port for one endpoint.
 *
 * Inputs:
 *   url - RPC URL. Kept private: only `label` is ever logged.
 *   label - Name used in logs and proofs.
 *
 * Returns:
 *   The port.
 *
 * Errors: None. Calls raise RpcUnavailableError.
 */
export function createKitRpc(url: string, label: string, options: { deadlinesMs?: Partial<Record<string, number>> } = {}): SolanaRpcPort {
  const rpc = createSolanaRpc(url);
  const tokenDecoder = getTokenDecoder();
  const deadlines = { ...DEFAULT_RPC_DEADLINES_MS, ...options.deadlinesMs };
  const call = <R, T>(method: string, send: (signal: AbortSignal) => Promise<R>, parse: (raw: R) => T) =>
    guarded(label, method, deadlines[method] ?? 4_000, send, parse);
  const simulate = (wireBytes: Uint8Array, options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] }): Promise<SimulationResult> =>
    call("simulateTransaction", (abortSignal) => {
      const addresses = [...options.tokenAccounts, ...options.lamportAccounts].map((value) => address(value));
      return rpc.simulateTransaction(toBase64(wireBytes) as Base64EncodedWireTransaction, {
        encoding: "base64",
        sigVerify: options.sigVerify,
        replaceRecentBlockhash: false,
        commitment: "confirmed",
        accounts: { encoding: "base64", addresses },
      }).send({ abortSignal });
    }, (result) => {
      const tokenAmounts = new Map<string, bigint | null>();
      const lamports = new Map<string, bigint>();
      const accounts = result.value.accounts ?? [];
      options.tokenAccounts.forEach((account, index) => {
        const entry = accounts[index];
        if (entry === null || entry === undefined) {
          tokenAmounts.set(account, null);
          return;
        }
        const data = base64.encode(entry.data[0]);
        tokenAmounts.set(account, data.length === 165 ? tokenDecoder.decode(data).amount : null);
      });
      options.lamportAccounts.forEach((account, index) => {
        const entry = accounts[options.tokenAccounts.length + index];
        lamports.set(account, entry === null || entry === undefined ? 0n : entry.lamports);
      });
      return {
        err: result.value.err ?? null,
        unitsConsumed: Number(result.value.unitsConsumed ?? 0n),
        slot: result.context.slot,
        tokenAmounts,
        lamports,
        logs: [...(result.value.logs ?? [])],
        endpoint: label,
      };
    });
  return {
    label,
    getGenesisHash: () => call("getGenesisHash", (abortSignal) => rpc.getGenesisHash().send({ abortSignal }), (value) => {
      if (typeof value !== "string") throw new TypeError("genesis hash");
      return value;
    }),
    getLatestBlockhash: () => call("getLatestBlockhash", (abortSignal) => rpc.getLatestBlockhash({ commitment: "confirmed" }).send({ abortSignal }),
      (result) => ({ blockhash: result.value.blockhash, lastValidBlockHeight: result.value.lastValidBlockHeight, slot: result.context.slot })),
    getBlockHeight: (commitment) => call("getBlockHeight", (abortSignal) => rpc.getBlockHeight({ commitment }).send({ abortSignal }), (height) => {
      if (typeof height !== "bigint") throw new TypeError("block height");
      return height;
    }),
    getLamports: (account) => call("getBalance", (abortSignal) => rpc.getBalance(address(account), { commitment: "confirmed" }).send({ abortSignal }),
      (result) => ({ lamports: result.value, slot: result.context.slot })),
    getTokenAccount: (account) => call("getAccountInfo",
      (abortSignal) => rpc.getAccountInfo(address(account), { commitment: "confirmed", encoding: "base64" }).send({ abortSignal }),
      (result) => decodeTokenAccount(result.value, result.context.slot, tokenDecoder)),
    getRentExemption: (space) => call("getMinimumBalanceForRentExemption",
      (abortSignal) => rpc.getMinimumBalanceForRentExemption(BigInt(space), { commitment: "confirmed" }).send({ abortSignal }), (value) => {
        if (typeof value !== "bigint") throw new TypeError("rent");
        return value;
      }),
    simulate: (wireBytes, options) => simulate(wireBytes, options),
    snapshotSimulation: async (wireBytes, options) => {
      const addresses = [...options.tokenAccounts, ...options.lamportAccounts];
      const [accounts, simulation] = await Promise.all([
        call("getMultipleAccounts",
          (abortSignal) => rpc.getMultipleAccounts(addresses.map((value) => address(value)), { commitment: "confirmed", encoding: "base64" }).send({ abortSignal }),
          (result) => {
            if (!Array.isArray(result.value) || result.value.length !== addresses.length) throw new RangeError("account count");
            const slot = result.context.slot;
            return {
              slot,
              tokens: result.value.slice(0, options.tokenAccounts.length).map((entry) => decodeTokenAccount(entry, slot, tokenDecoder)),
              lamports: result.value.slice(options.tokenAccounts.length).map((entry) => (entry === null ? 0n : entry.lamports)),
            };
          }),
        simulate(wireBytes, options),
      ]);
      return { accountsSlot: accounts.slot, tokens: accounts.tokens, lamports: accounts.lamports, simulation };
    },
    sendRaw: (wireBytes) => call("sendTransaction", (abortSignal) =>
      rpc.sendTransaction(toBase64(wireBytes) as Base64EncodedWireTransaction, {
        encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 0n,
      }).send({ abortSignal }), (signature) => {
      if (typeof signature !== "string") throw new TypeError("signature");
      return signature;
    }),
    getSignatureStatus: (signature) => call("getSignatureStatuses",
      (abortSignal) => rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send({ abortSignal }),
      (result) => {
        const status = result.value[0];
        if (status === null || status === undefined) return null;
        return { slot: status.slot, err: status.err ?? null, confirmationStatus: status.confirmationStatus ?? null };
      }),
    getSignatureStatuses: (signatures) => call("getSignatureStatuses",
      (abortSignal) => rpc.getSignatureStatuses(signatures as Signature[], { searchTransactionHistory: false }).send({ abortSignal }),
      (result) => {
        if (!Array.isArray(result.value) || result.value.length !== signatures.length) throw new RangeError("status count");
        return result.value.map((status) => status === null || status === undefined ? null
          : { slot: status.slot, err: status.err ?? null, confirmationStatus: status.confirmationStatus ?? null });
      }),
    getTransaction: (signature, commitment) => call("getTransaction",
      (abortSignal) => rpc.getTransaction(signature as Signature, { commitment, encoding: "base64", maxSupportedTransactionVersion: 0 }).send({ abortSignal }),
      (result) => {
        if (result === null) return null;
        const wireBytes = base64.encode(result.transaction[0]);
        const meta = result.meta;
        // Account indexes run over the static keys, then the lookup-table addresses loaded as writable, then as read-only.
        const loaded = (meta as { loadedAddresses?: { writable?: readonly string[]; readonly?: readonly string[] } } | null)?.loadedAddresses;
        const keys = [...staticKeysOf(new Uint8Array(wireBytes)), ...(loaded?.writable ?? []).map(String), ...(loaded?.readonly ?? []).map(String)];
        const keyOf = (index: number) => {
          const key = keys[index];
          if (key === undefined) throw new RangeError("token balance index outside the transaction's accounts");
          return key;
        };
        const balances = new Map<string, { account: string; mint: string; owner: string | null; pre: bigint; post: bigint }>();
        for (const entry of meta?.preTokenBalances ?? []) {
          const account = keyOf(entry.accountIndex);
          balances.set(account, { account, mint: entry.mint, owner: entry.owner ?? null, pre: BigInt(entry.uiTokenAmount.amount), post: 0n });
        }
        for (const entry of meta?.postTokenBalances ?? []) {
          const account = keyOf(entry.accountIndex);
          const existing = balances.get(account);
          balances.set(account, {
            account, mint: entry.mint, owner: entry.owner ?? null, pre: existing?.pre ?? 0n, post: BigInt(entry.uiTokenAmount.amount),
          });
        }
        return {
          slot: result.slot,
          blockTime: result.blockTime === null ? null : Number(result.blockTime),
          err: meta?.err ?? null,
          fee: BigInt(meta?.fee ?? 0n),
          wireBytes: new Uint8Array(wireBytes),
          tokenBalances: [...balances.values()],
        };
      }),
    getSignaturesForAddress: (account, commitment, options) => call("getSignaturesForAddress", async (abortSignal) => {
      const result = await rpc.getSignaturesForAddress(address(account) as Address, {
        commitment, limit: options?.limit ?? 50,
        ...(options?.before === undefined ? {} : { before: options.before as Signature }),
        ...(options?.until === undefined ? {} : { until: options.until as Signature }),
      }).send({ abortSignal });
      // One deadline covers the list and, when asked for, the slot read.
      const slot = options?.withContextSlot === false ? null : await rpc.getSlot({ commitment }).send({ abortSignal });
      return { result, slot };
    }, ({ result, slot }) => {
      if (!Array.isArray(result) || (slot !== null && typeof slot !== "bigint")) throw new TypeError("signature list");
      return {
        signatures: result.map((entry) => entry.signature),
        blockTimes: result.map((entry) => entry.blockTime === null || entry.blockTime === undefined ? null : Number(entry.blockTime)),
        contextSlot: slot,
      };
    }),
  };
}


/**
 * Lists the static account keys of a wire transaction.
 *
 * Inputs:
 *   wireBytes - Wire transaction.
 *
 * Returns:
 *   Addresses in message order.
 *
 * Errors:
 *   Error - If the bytes are not a transaction.
 */
export function staticKeysOf(wireBytes: Uint8Array): string[] {
  const transaction = getTransactionDecoder().decode(wireBytes);
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  return message.staticAccounts.map((key) => String(key));
}
