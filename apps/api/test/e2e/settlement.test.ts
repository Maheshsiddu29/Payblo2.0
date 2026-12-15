import { createCashfreeSimulator } from "../fixtures/cashfree.ts";
/**
 * INT01 end-to-end suite on a local chain.
 *
 * Starts its own Anvil, deploys the real SettlerRegistry and SettlementVault
 * from the Foundry artifacts, and drives the real API routes, job handlers
 * and worker against a real PostgreSQL. Only the payout provider is the
 * labeled simulator, wrapped so a test can force an unknown status or a
 * process crash. Nothing here touches a public network, and nothing it
 * produces is evidence of a testnet run: chain id 31337 is a local chain.
 *
 * Keys are Anvil's published development keys. They hold value only on a
 * local Anvil chain.
 *
 * Run: pnpm --filter @payblo/api test:e2e (needs TEST_DATABASE_URL, anvil,
 * and contracts built with forge).
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import {
  type Abi,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseEventLogs,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  toBytes,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, type Bytes32, OrderState, ProviderStatus, parseAddress } from "@payblo/shared";
import { buildApp } from "../../src/app.ts";
import type { ChainConfig, PersistenceConfig } from "../../src/config.ts";
import { loadPersistenceConfig } from "../../src/config.ts";
import { readOrder } from "../../src/chain/vault.ts";
import { createPool, runMigrations } from "../../src/db.ts";
import {
  type ChainDeps,
  type PayoutDeps,
  RECONCILE_INTERVAL_MS,
  buildHandlers,
  enqueueObservation,
  enqueueReconciliationTick,
} from "../../src/handlers.ts";
import { type CashfreeClient, transferIdFor } from "../../src/providers/cashfree.ts";
import { type WorkerTick, runOnce } from "../../src/worker.ts";

import { ALPHA, settlerNamehash } from "../../src/agents/settler.ts";
import { BINDING_PURPOSE, BINDING_VERSION, ENS_CHAIN_ID, HEDERA_CHAIN_ID, NO_EXPIRY, ENSV2_RESOLVER, type EthCall } from "../../src/agents/identity.ts";
import { discoverAgents, quoteAuthorizer, readSelectedQuote, runLiveAuction, type LiveAuctionDeps } from "../../src/market/live.ts";
import { INR_USD, USDC_USD, readReferenceRate, type FeedRound, type FxConfig } from "../../src/market/fx.ts";
import { enqueueJob, JobKind } from "../../src/jobs.ts";

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const CONTRACTS = join(import.meta.dirname, "..", "..", "..", "..", "contracts");

/**
 * Finds anvil on PATH or in Foundry's default install directory.
 *
 * Inputs: none.
 *
 * Returns:
 *   The anvil path, or null when it is not installed.
 *
 * Errors: None.
 */
function findAnvil(): string | null {
  const home = join(process.env.HOME ?? "", ".foundry", "bin", "anvil");
  for (const candidate of ["anvil", home]) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // Not here; try the next location.
    }
  }
  return null;
}

const ANVIL = findAnvil();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set"
    : ANVIL === null
      ? "anvil is not installed"
      : false;

let rpcUrl: string;
const CHAIN_ID = 31337n;

// Anvil's published development keys, indexes 0 to 4.
const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  coordinator: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  attestor: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  settler: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  customer: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const satisfies Record<string, Hex>;

const TOKEN = "e2e-".padEnd(32, "x");
const DEPOSIT_USDC = 100_000_000n;
const MAX_DEBIT_USDC = 10_000_000n;
const MAX_FEE_USDC = 500_000n;
const MIN_INR_PAISE = 80_000n;


/** Behavior forced on one transfer by a test. */
type Forced = "fail" | "unknown" | "crash-after-submit";

let anvil: ChildProcess;
let pool: Pool;
let schema: string;
let config: PersistenceConfig;
let app: ReturnType<typeof buildApp>;
let publicClient: PublicClient;
let chainConfig: ChainConfig;
let handlers: ReturnType<typeof buildHandlers>;
let tokenAbi: Abi;
let vaultAbi: Abi;
let registryAbi: Abi;
let tokenAddress: Address;
let vaultAddress: Address;
let registryAddress: Address;
let clock = Date.now();
let auction: LiveAuctionDeps;
const forced = new Map<string, Forced>();
const initiated = new Map<string, number>();
const failures: WorkerTick[] = [];

/**
 * Reads a Foundry artifact's ABI and creation bytecode.
 *
 * Inputs:
 *   file - Source file name, e.g. "SettlementVault.sol".
 *   name - Contract name.
 *
 * Returns:
 *   The ABI and bytecode.
 *
 * Errors:
 *   Error - If the artifact is missing; run forge build first.
 */
function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const path = join(CONTRACTS, "out", file, `${name}.json`);
  if (!existsSync(path)) throw new Error(`Missing ${path}; run forge build --root contracts`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: parsed.abi, bytecode: parsed.bytecode.object };
}

/**
 * A wallet for one Anvil key.
 *
 * Inputs:
 *   key - Private key.
 *
 * Returns:
 *   A wallet client on the local chain.
 *
 * Errors: None.
 */
function wallet(key: Hex): WalletClient<Transport, Chain | undefined, Account> {
  return createWalletClient({ account: privateKeyToAccount(key), transport: http(rpcUrl) });
}

/**
 * Sends one contract call from a key and waits for it to succeed.
 *
 * Inputs:
 *   key - Sender's private key.
 *   address - Contract.
 *   abi - Contract ABI.
 *   functionName - Function to call.
 *   args - Arguments.
 *
 * Returns:
 *   The receipt.
 *
 * Errors:
 *   AssertionError - If the transaction reverted.
 */
async function send(key: Hex, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await wallet(key).writeContract({ address, abi, functionName, args, chain: null });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} reverted`);
  return receipt;
}

/**
 * Reads a token balance.
 *
 * Inputs:
 *   account - Holder.
 *
 * Returns:
 *   Balance in base units.
 *
 * Errors: None expected on a local chain.
 */
async function tokenBalance(account: Address): Promise<bigint> {
  return (await publicClient.readContract({
    address: tokenAddress,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [account],
  })) as bigint;
}

/**
 * Reads the vault's available and locked balance for a customer.
 *
 * Inputs:
 *   account - Customer.
 *
 * Returns:
 *   available and locked, in base units.
 *
 * Errors: None expected on a local chain.
 */
async function vaultBalances(account: Address): Promise<{ available: bigint; locked: bigint }> {
  const read = (functionName: string) =>
    publicClient.readContract({ address: vaultAddress, abi: vaultAbi, functionName, args: [account] }) as Promise<bigint>;
  const [available, locked] = await Promise.all([read("availableBalance"), read("lockedBalance")]);
  return { available, locked };
}

/**
 * One scheduler pass: advance the clock one interval, queue the observer and
 * reconciliation ticks exactly as server.ts does, then run the worker until
 * it is idle.
 *
 * Inputs: none.
 *
 * Returns: nothing. Failed ticks are appended to failures.
 *
 * Errors:
 *   DatabaseError - If the queue cannot be read.
 */
async function pump(): Promise<void> {
  clock += RECONCILE_INTERVAL_MS;
  await enqueueObservation(pool, chainConfig, clock);
  await enqueueReconciliationTick(pool, clock);
  for (let pass = 0; pass < 100; pass += 1) {
    const tick = await runOnce({ pool, config, handlers });
    if (tick.outcome === "idle") return;
    if (tick.outcome === "failed") failures.push(tick);
  }
  throw new Error("Worker did not go idle in 100 passes");
}

/**
 * Pumps until the API reports an order in one state.
 *
 * Inputs:
 *   orderId - Order to watch.
 *   state - State to wait for.
 *   maxPumps - Passes to allow.
 *
 * Returns:
 *   The API's order view.
 *
 * Errors:
 *   AssertionError - If the state is not reached in time.
 */
async function pumpUntil(orderId: Bytes32, state: string, maxPumps = 12): Promise<Record<string, any>> {
  let last: Record<string, any> | null = null;
  for (let index = 0; index < maxPumps; index += 1) {
    await pump();
    last = await orderView(orderId);
    if (last?.order?.state === state) return last;
  }
  const jobs = await pool.query(
    "SELECT kind, state, attempt_number, last_error FROM jobs WHERE order_id = $1 ORDER BY job_id",
    [orderId],
  );
  const events = await pool.query(
    "SELECT provider_event_id, provider_status FROM provider_events ORDER BY received_at",
  );
  const unresolved = await pool.query("SELECT kind, order_id, reason FROM unresolved_observations");
  const cursors = await pool.query("SELECT * FROM chain_cursors");
  const head = await publicClient.getBlockNumber();
  assert.fail(
    `Order ${orderId} did not reach ${state}; last seen ${JSON.stringify(last?.order ?? null)}; ` +
      `jobs ${JSON.stringify(jobs.rows)}; provider events ${JSON.stringify(events.rows)}; ` +
      `unresolved ${JSON.stringify(unresolved.rows)}; cursors ${JSON.stringify(cursors.rows)}; head ${head}; ` +
      `worker failures ${JSON.stringify(failures)}`,
  );
}

/**
 * Reads GET /orders/:id through the real route.
 *
 * Inputs:
 *   orderId - Order id.
 *
 * Returns:
 *   The parsed body, or null on 404.
 *
 * Errors:
 *   AssertionError - On any other status.
 */
async function orderView(orderId: Bytes32): Promise<Record<string, any> | null> {
  const response = await app.inject({
    method: "GET",
    url: `/orders/${orderId}`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  if (response.statusCode === 404) return null;
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as Record<string, any>;
}

/**
 * Creates an intent through POST /intents, then locks it from the
 * customer's wallet the way /pay does.
 *
 * Inputs:
 *   recipient - UPI identifier for the payout.
 *
 * Returns:
 *   The order id from IntentConsumed and the intent's recipient commitment.
 *
 * Errors:
 *   AssertionError - If the API or the lock fails.
 */
async function lockOrder(recipient: string): Promise<{ orderId: Bytes32; recipientCommitment: Bytes32 }> {
  const response = await app.inject({
    method: "POST",
    url: "/intents",
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: {
      idempotencyKey: `e2e-${randomBytes(6).toString("hex")}`,
      recipient,
      settlementAsset: tokenAddress,
      maxDebitUsdc: MAX_DEBIT_USDC.toString(),
      maxFeeUsdc: MAX_FEE_USDC.toString(),
      minInrPaise: MIN_INR_PAISE.toString(),
      riskPreference: "BALANCED",
      deadlineSeconds: String(Math.floor(Date.now() / 1000) + 3600),
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  const intent = response.json() as Record<string, string>;
  const receipt = await send(KEYS.customer, vaultAddress, vaultAbi, "createAndLockOrder", [
    {
      intentId: intent.intentId,
      owner: intent.ownerAddress,
      recipientCommitment: intent.recipientCommitment,
      settlementAsset: intent.settlementAsset,
      maxDebitUsdc: BigInt(intent.maxDebitUsdc as string),
      maxFeeUsdc: BigInt(intent.maxFeeUsdc as string),
      minInrPaise: BigInt(intent.minInrPaise as string),
      riskPreference: 1,
      deadline: BigInt(intent.deadlineSeconds as string),
    },
  ]);
  const [consumed] = parseEventLogs({ abi: vaultAbi, logs: receipt.logs, eventName: "IntentConsumed" });
  assert.ok(consumed !== undefined, "IntentConsumed was not emitted");
  const orderId = (consumed.args as { orderId: Bytes32 }).orderId;
  return { orderId, recipientCommitment: intent.recipientCommitment as Bytes32 };
}

/**
 * Runs the real auction against the locked vault and returns its selected signed quote.
 * Inputs: orderId - locked order; attempt - expected attempt; recipientCommitment - order commitment.
 * Returns: exact selected economics for assertions.
 * Errors: AssertionError - No verified selection is persisted.
 */
async function assignQuote(orderId: Bytes32, attempt: bigint, recipientCommitment: Bytes32) {
  const result = await runLiveAuction(auction, orderId, BigInt(Math.floor(Date.now() / 1000)));
  assert.equal(result.status, "DECIDED", result.reason ?? undefined);
  assert.equal(result.decision?.liveAdmission, "VERIFIED");
  const selected = await readSelectedQuote(pool, { chainId: CHAIN_ID, verifyingContract: vaultAddress }, orderId, attempt);
  assert.ok(selected);
  assert.equal(selected.quote.recipientCommitment, recipientCommitment);
  return selected.quote;
}

/**
 * Counts jobs for an order in one state.
 *
 * Inputs:
 *   orderId - Order id.
 *   kind - Job kind.
 *   state - Job state.
 *
 * Returns:
 *   The count.
 *
 * Errors: DatabaseError - If the query fails.
 */
async function jobCount(orderId: Bytes32, kind: string, state: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM jobs WHERE order_id = $1 AND kind = $2 AND state = $3",
    [orderId, kind, state],
  );
  return Number(result.rows[0]?.n ?? 0);
}

const SUB = "0x0000000000000000000000000000000000000d11" as Address;
const RESOLVER = "0x0000000000000000000000000000000000000e11" as Address;
const OWNER = "0x0000000000000000000000000000000000000f11" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const ensRegistryAbi = [
  { type: "function", name: "getResolver", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getSubregistry", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "findOwner", stateMutability: "view", inputs: [{ name: "label", type: "string" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getExpiry", stateMutability: "view", inputs: [{ name: "anyId", type: "uint256" }], outputs: [{ type: "uint64" }] },
] as const;
const textAbi = [
  { type: "function", name: "text", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "string" }] },
] as const;
const resolveAbi = [
  { type: "function", name: "resolve", stateMutability: "view", inputs: [{ name: "name", type: "bytes" }, { name: "data", type: "bytes" }], outputs: [{ type: "bytes" }, { type: "address" }] },
] as const;
const rolesAbi = [
  { type: "function", name: "hasRoles", stateMutability: "view", inputs: [{ name: "resource", type: "uint256" }, { name: "roles", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const SELECTOR = {
  resolver: encodeFunctionData({ abi: ensRegistryAbi, functionName: "getResolver", args: ["alpha"] }).slice(0, 10),
  sub: encodeFunctionData({ abi: ensRegistryAbi, functionName: "getSubregistry", args: ["payblo"] }).slice(0, 10),
  owner: encodeFunctionData({ abi: ensRegistryAbi, functionName: "findOwner", args: ["alpha"] }).slice(0, 10),
  expiry: encodeFunctionData({ abi: ensRegistryAbi, functionName: "getExpiry", args: [0n] }).slice(0, 10),
  resolve: encodeFunctionData({ abi: resolveAbi, functionName: "resolve", args: ["0x00", "0x"] }).slice(0, 10),
  roles: encodeFunctionData({ abi: rolesAbi, functionName: "hasRoles", args: [0n, 1n, ZERO] }).slice(0, 10),
};

/**
 * Builds a view-call stub for the registry and universal resolver.
 *
 * Inputs:
 *   texts - Text records returned by resolve.
 *   parentExpiry - payblo.eth expiry.
 *
 * Returns:
 *   An EthCall that does not touch the network.
 *
 * Errors: None. An unknown call returns empty calldata and the reader records RPC_FAILURE.
 */
function scripted(texts: Record<string, string>, parentExpiry: bigint): EthCall {
  return async (to, data) => {
    const selector = data.slice(0, 10);
    if (selector === SELECTOR.sub) return word(SUB);
    if (selector === SELECTOR.resolver) return word(RESOLVER);
    if (selector === SELECTOR.owner) return word(OWNER);
    if (selector === SELECTOR.expiry) {
      const [id] = decodeAbiParameters([{ type: "uint256" }], `0x${data.slice(10)}` as Hex);
      const payblo = BigInt(keccak256(toBytes("payblo")));
      return word(id === payblo ? parentExpiry : NO_EXPIRY);
    }
    if (selector === SELECTOR.roles) return word(true);
    if (selector === SELECTOR.resolve && to.toLowerCase() === ENSV2_RESOLVER.toLowerCase()) {
      const [, inner] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], `0x${data.slice(10)}` as Hex);
      const [node, key] = decodeAbiParameters([{ type: "bytes32" }, { type: "string" }], `0x${inner.slice(10)}` as Hex);
      const text = node === settlerNamehash(ALPHA.ensName) ? texts[key] ?? "" : "";
      return encodeAbiParameters([{ type: "bytes" }, { type: "address" }], [encodeAbiParameters([{ type: "string" }], [text]), RESOLVER]);
    }
    return "0x";
  };
}

/**
 * Signs the settler identity binding with the settlement account.
 *
 * Inputs:
 *   account - EVM account that must recover from the signature.
 *   expiry - Binding expiry in unix seconds.
 *
 * Returns:
 *   The payblo.binding JSON text.
 *
 * Errors: None.
 */
async function bindingText(account: Address, expiry: bigint): Promise<string> {
  const signature = await privateKeyToAccount(KEYS.settler).signTypedData({
    domain: { name: "Payblo", version: "1", chainId: HEDERA_CHAIN_ID, verifyingContract: registryAddress },
    types: {
      IdentityBinding: [
        { name: "ensNamehash", type: "bytes32" },
        { name: "ensChainId", type: "uint256" },
        { name: "hederaChainId", type: "uint256" },
        { name: "settlementAccount", type: "address" },
        { name: "registry", type: "address" },
        { name: "bindingVersion", type: "uint256" },
        { name: "purpose", type: "string" },
        { name: "expiry", type: "uint256" },
      ],
    },
    primaryType: "IdentityBinding",
    message: {
      ensNamehash: settlerNamehash(ALPHA.ensName),
      ensChainId: ENS_CHAIN_ID,
      hederaChainId: HEDERA_CHAIN_ID,
      settlementAccount: account,
      registry: registryAddress,
      bindingVersion: BINDING_VERSION,
      purpose: BINDING_PURPOSE,
      expiry,
    },
  });
  return JSON.stringify({
    ensNamehash: settlerNamehash(ALPHA.ensName),
    ensChainId: ENS_CHAIN_ID.toString(10),
    hederaChainId: HEDERA_CHAIN_ID.toString(10),
    settlementAccount: account,
    registry: registryAddress,
    bindingVersion: BINDING_VERSION.toString(10),
    purpose: BINDING_PURPOSE,
    expiry: expiry.toString(10),
    signature,
  });
}

/**
 * Builds the text records for a valid Alpha identity.
 *
 * Inputs:
 *   account - Settlement account published in ENS.
 *   expiry - Binding expiry.
 *
 * Returns:
 *   The nine identity keys.
 *
 * Errors: None.
 */
async function validTexts(account: Address, expiry: bigint): Promise<Record<string, string>> {
  return {
    description: "Alpha settler",
    url: "https://payblo.example/alpha",
    "payblo.strategy": "ALPHA",
    "payblo.capabilities": "usdc-inr",
    "payblo.status": "active",
    "payblo.assets": "usdc",
    "payblo.account": account,
    "payblo.registry": registryAddress,
    "payblo.binding": await bindingText(account, expiry),
  };
}

/**
 * Encodes an address or integer as a 32-byte ABI word.
 *
 * Inputs:
 *   value - Address or integer.
 *
 * Returns:
 *   The ABI word.
 *
 * Errors: None.
 */
function word(value: Address | bigint | boolean): Hex {
  if (typeof value === "boolean") return encodeAbiParameters([{ type: "bool" }], [value]);
  if (typeof value === "bigint") return encodeAbiParameters([{ type: "uint64" }], [value]);
  return encodeAbiParameters([{ type: "address" }], [value]);
}

describe("INT01 settlement on a local chain", { skip, timeout: 240_000 }, () => {
  before(async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    rpcUrl = `http://127.0.0.1:${address.port}`;
    anvil = spawn(ANVIL as string, ["--host", "127.0.0.1", "--port", String(address.port), "--chain-id", CHAIN_ID.toString(), "--silent"], {
      stdio: "ignore",
    });
    // No block-number cache: the scheduler passes below run milliseconds
    // apart, and a cached head would hide blocks the observer must read.
    publicClient = createPublicClient({ transport: http(rpcUrl), pollingInterval: 50, cacheTime: 0 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        assert.equal(await publicClient.getChainId(), Number(CHAIN_ID));
        assert.equal(await publicClient.getBlockNumber(), 0n);
        assert.equal(anvil.exitCode, null);
        break;
      } catch (error) {
        if (attempt > 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    const token = artifact("MockToken.sol", "MockToken");
    const registry = artifact("SettlerRegistry.sol", "SettlerRegistry");
    const vault = artifact("SettlementVault.sol", "SettlementVault");
    tokenAbi = token.abi;
    registryAbi = registry.abi;
    vaultAbi = vault.abi;
    const owner = privateKeyToAccount(KEYS.owner).address as Address;
    const deploy = async (built: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<{ address: Address; block: bigint }> => {
      const hash = await wallet(KEYS.owner).deployContract({ abi: built.abi, bytecode: built.bytecode, args, chain: null });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.ok(receipt.contractAddress, "deployment produced no address");
      return { address: receipt.contractAddress as Address, block: receipt.blockNumber };
    };
    tokenAddress = (await deploy(token, [])).address;
    registryAddress = (await deploy(registry, [tokenAddress, owner])).address;
    const deployedVault = await deploy(vault, [
      tokenAddress,
      registryAddress,
      owner,
      privateKeyToAccount(KEYS.coordinator).address,
      privateKeyToAccount(KEYS.attestor).address,
    ]);
    vaultAddress = deployedVault.address;
    await send(KEYS.owner, registryAddress, registryAbi, "setVault", [vaultAddress]);

    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    await send(KEYS.owner, tokenAddress, tokenAbi, "mint", [customer, DEPOSIT_USDC]);
    await send(KEYS.owner, tokenAddress, tokenAbi, "mint", [settler, DEPOSIT_USDC]);
    await send(KEYS.customer, tokenAddress, tokenAbi, "approve", [vaultAddress, DEPOSIT_USDC]);
    await send(KEYS.customer, vaultAddress, vaultAbi, "deposit", [DEPOSIT_USDC]);
    await send(KEYS.settler, registryAddress, registryAbi, "registerAgent", [
      keccak256(toHex("e2e-settler")),
      settlerNamehash(ALPHA.ensName),
      settler,
    ]);
    await send(KEYS.settler, tokenAddress, tokenAbi, "approve", [registryAddress, DEPOSIT_USDC]);
    await send(KEYS.settler, registryAddress, registryAbi, "depositBond", [DEPOSIT_USDC / 2n]);
    await send(KEYS.settler, registryAddress, registryAbi, "setActive", [true]);

    schema = `payblo_e2e_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
    config = loadPersistenceConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      RECIPIENT_ENCRYPTION_KEY: "22".repeat(32),
      API_TOKENS: `${TOKEN}:customer:${customer}`,
      // The suite polls GET /orders/:id between passes; the default limit
      // of 60 a minute is for real callers, not this loop.
      RATE_LIMIT_PER_MINUTE: "100000",
    });

    chainConfig = {
      rpcUrl,
      chainId: CHAIN_ID,
      vaultAddress,
      settlementToken: tokenAddress,
      startBlock: deployedVault.block,
      confirmations: 0n,
    };
    const chain: ChainDeps = { client: publicClient, config: chainConfig };

    const simulator = createCashfreeSimulator();
    const cashfree: CashfreeClient = {
      provider: simulator.provider,
      async initiateTransfer(request) {
        initiated.set(request.transferId, (initiated.get(request.transferId) ?? 0) + 1);
        const mode = forced.get(request.transferId);
        const result = await simulator.initiateTransfer(
          mode === "fail" ? { ...request, recipient: `fail-${request.recipient}` } : request,
        );
        if (mode === "crash-after-submit") {
          throw new Error("simulated crash after the provider accepted the transfer");
        }
        return result;
      },
      async getTransferStatus(request) {
        const { transferId } = request;
        if (forced.get(transferId) === "unknown") {
          return { status: ProviderStatus.UNKNOWN, providerEventId: `forced-unknown:${transferId}` };
        }
        return simulator.getTransferStatus(request);
      },
    };
    const walletClient = wallet(KEYS.coordinator);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const ensCall = scripted(await validTexts(parseAddress(settler), now + 3600n), now + 7200n);
    const fx: FxConfig = {
      usdcUsd: { rpcUrl: "http://127.0.0.1", chainId: 1n, address: ZERO, description: USDC_USD },
      inrUsd: { rpcUrl: "http://127.0.0.1", chainId: 56n, address: ZERO, description: INR_USD },
      maxAgeSeconds: 900n, tokenDecimals: 6, marketOpen: () => true,
    };
    /** Provides deterministic oracle rounds. Inputs: feed - queried definition. Returns: a current round. Errors: None. */
    const readFeed = async (feed: { description: string }): Promise<FeedRound> => ({
      chainId: feed.description === USDC_USD ? 1n : 56n,
      description: feed.description, decimals: 8, roundId: 5n, answeredInRound: 5n,
      updatedAt: now - 5n, answer: feed.description === USDC_USD ? 100_000_000n : 1_200_000n,
    });
    /** Runs production ENS admission against scripted reads and the actual registry. Inputs: time - Unix seconds. Returns: agent identities. Errors: None. */
    const discover = (time: bigint) => discoverAgents({ call: ensCall, client: publicClient, registry: registryAddress, now: time });
    auction = {
      pool, client: publicClient, chainId: CHAIN_ID, vaultAddress, settlementToken: tokenAddress,
      registry: registryAddress, maxDailyDebitUsdc: config.maxDailyDebitUsdc, fx, readFeed, discover, ensCall,
      signers: new Map([["ALPHA", KEYS.settler]]), readFunding: async () => 100_000_000n,
    };
    const payout: PayoutDeps = {
      walletClient,
      publicClient,
      attestorPrivateKey: KEYS.attestor,
      attestorAddress: privateKeyToAccount(KEYS.attestor).address as Address,
      payoutClient: cashfree,
      authorizeQuote: quoteAuthorizer({
        pool, discover, chainId: CHAIN_ID, vaultAddress, settlementToken: tokenAddress,
        maxDailyDebitUsdc: config.maxDailyDebitUsdc, readRate: (time) => readReferenceRate(fx, time, readFeed),
      }),
      chainId: CHAIN_ID,
      vaultAddress,
    };
    handlers = buildHandlers(chain, payout, null, {
      config: { network: "testnet", topicId: "0.0.1" },
      transport: async () => ({ outcome: "CONSENSUS", transactionId: "0.0.1@123.000000001", sequenceNumber: "1", consensusTimestamp: "123.000000001" }),
    });
    app = buildApp({
      // Set E2E_LOG=1 to see the API's own request and error logs.
      logger: process.env.E2E_LOG === "1",
      deps: {
        pool,
        config,
        chain: { chainId: CHAIN_ID, vaultAddress },
        payout: {
          walletClient,
          publicClient,
          chainId: CHAIN_ID,
          vaultAddress,
          provider: cashfree.provider,
          webhookSecret: null,
        },
      },
    });
  });

  after(async () => {
    await app?.close();
    await pool?.end();
    if (schema !== undefined) {
      const teardown = createPool(TEST_DATABASE_URL, 2);
      await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await teardown.end();
    }
    anvil?.kill();
  });

  it("settles a payout end to end: intent, lock, assign, pay, attest, release", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    const before = await vaultBalances(customer);
    const settlerBefore = await tokenBalance(settler);

    const { orderId, recipientCommitment } = await lockOrder("payee@upi");
    await pumpUntil(orderId, OrderState.LOCKED);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - MAX_DEBIT_USDC,
      locked: before.locked + MAX_DEBIT_USDC,
    });

    const quote = await assignQuote(orderId, 1n, recipientCommitment);
    assert.equal((await runOnce({ pool, config, handlers })).outcome, "completed");
    assert.equal((await orderView(orderId))?.order.state, OrderState.LOCKED);
    assert.equal((await readOrder(publicClient, vaultAddress, orderId)).state, OrderState.ASSIGNED);
    await enqueueJob(pool, { kind: JobKind.START_PAYOUT, dedupeKey: `start-payout:${orderId}:1`, orderId, attemptNumber: 1n });
    assert.equal((await runOnce({ pool, config, handlers })).outcome, "completed");
    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1, "start reads live state while the projection is locked");
    assert.equal((await orderView(orderId))?.order.state, OrderState.LOCKED);
    const reconciled = await runOnce({ pool, config, handlers });
    assert.equal(reconciled.outcome, "completed");
    assert.equal(reconciled.kind, JobKind.RECONCILE_ATTEMPT);
    assert.equal((await pool.query(
      "SELECT 1 FROM provider_events WHERE provider_event_id = $1 AND provider_status = 'PENDING'",
      [`sim_${transferIdFor(orderId, 1n)}:1`],
    )).rowCount, 1, "reconciliation reads the provider while PostgreSQL still shows LOCKED");
    const view = await pumpUntil(orderId, OrderState.SETTLED);

    const onChain = await readOrder(publicClient, vaultAddress, orderId);
    assert.equal(onChain.state, OrderState.SETTLED);
    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1, "exactly one payout submitted");
    assert.equal(await tokenBalance(settler), settlerBefore + quote.principalUsdc + quote.feeUsdc);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - quote.principalUsdc - quote.feeUsdc,
      locked: before.locked,
    });
    const outcomes = await pool.query("SELECT status FROM attempt_outcomes WHERE order_id = $1", [orderId]);
    assert.equal(outcomes.rowCount, 1, "one confirmed observation updates memory");
    assert.equal((await pool.query("SELECT 1 FROM outbox WHERE payload->>'orderId' = $1 AND payload->>'eventType' = 'SETTLEMENT_CONFIRMED'", [orderId])).rowCount, 1);
    const kinds = (view.receipts as Array<{ kind: string }>).map((receipt) => receipt.kind);
    for (const kind of ["OrderCreated", "QuoteAssigned", "PaymentInitiated", "ReconciliationStarted", "Settled"]) {
      assert.ok(kinds.includes(kind), `receipt ${kind} missing from ${kinds.join(",")}`);
    }
  });

  it("records a verified failure, then reopens and settles a second attempt once", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const before = await vaultBalances(customer);
    const { orderId, recipientCommitment } = await lockOrder("second@upi");
    forced.set(transferIdFor(orderId, 1n), "fail");
    await pumpUntil(orderId, OrderState.LOCKED);

    await assignQuote(orderId, 1n, recipientCommitment);
    const failed = await pumpUntil(orderId, OrderState.FINAL_FAILED);
    assert.equal(failed.order.terminalFailureVerified, true);
    assert.equal((await vaultBalances(customer)).locked, before.locked + MAX_DEBIT_USDC, "funds stay locked");

    await send(KEYS.customer, vaultAddress, vaultAbi, "reopenOrder", [orderId]);
    await pumpUntil(orderId, OrderState.LOCKED);
    const quote = await assignQuote(orderId, 2n, recipientCommitment);
    await pumpUntil(orderId, OrderState.SETTLED);

    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1);
    assert.equal(initiated.get(transferIdFor(orderId, 2n)), 1);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - quote.principalUsdc - quote.feeUsdc,
      locked: before.locked,
    });
  });

  it("does not resubmit a payout after a crash mid-effect; reconciliation settles it once", async () => {
    const { orderId, recipientCommitment } = await lockOrder("crash@upi");
    forced.set(transferIdFor(orderId, 1n), "crash-after-submit");
    await pumpUntil(orderId, OrderState.LOCKED);

    await assignQuote(orderId, 1n, recipientCommitment);
    await pumpUntil(orderId, OrderState.SETTLED);

    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1, "the payout was never resubmitted");
    assert.equal(await jobCount(orderId, "START_PAYOUT", "NEEDS_RECONCILIATION"), 1);
  });

  it("keeps funds locked while the provider status is unknown, with no release and no resubmission", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    const { orderId, recipientCommitment } = await lockOrder("unknown@upi");
    forced.set(transferIdFor(orderId, 1n), "unknown");
    await pumpUntil(orderId, OrderState.LOCKED);
    const lockedBefore = (await vaultBalances(customer)).locked;
    const settlerBefore = await tokenBalance(settler);

    await assignQuote(orderId, 1n, recipientCommitment);
    await pumpUntil(orderId, OrderState.PAYING);
    for (let index = 0; index < 6; index += 1) await pump();

    const onChain = await readOrder(publicClient, vaultAddress, orderId);
    assert.equal(onChain.state, OrderState.PAYING);
    const view = await orderView(orderId);
    assert.equal(view?.order.state, OrderState.PAYING);
    assert.equal((await vaultBalances(customer)).locked, lockedBefore);
    assert.equal(await tokenBalance(settler), settlerBefore);
    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1);
  });

  it("left no worker failures other than the one deliberate crash", () => {
    const unexpected = failures.filter(
      (tick) => !(tick.outcome === "failed" && tick.reason.includes("simulated crash")),
    );
    assert.deepEqual(unexpected, []);
  });
});
