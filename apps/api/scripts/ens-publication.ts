import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createPublicClient, decodeFunctionResult, encodeFunctionData, formatEther, http, keccak256,
  parseAbi, recoverTypedDataAddress, toHex, type Address, type Hex,
} from "viem";
import { namehash } from "viem/ens";
import {
  BINDING_PURPOSE, BINDING_VERSION, ETH_REGISTRY, ENSV2_RESOLVER, ENS_CHAIN_ID, HEDERA_CHAIN_ID,
  dnsEncode, prepareRecordPlan, resolveIdentity, type EthCall,
} from "../src/agents/identity.ts";
import { readSettlerBond } from "../src/chain/vault.ts";
import { discoverAgents } from "../src/market/live.ts";

const ORIGIN = "http://127.0.0.1:4174";
const APPROVAL_PATH = "/private/tmp/payblo-demo04a-ens-approval.json";
const APPROVAL_SHA = "ec6152faff32e1c3d060e824b2fc1e32282ad5f2a931747131442e6661abb6e8";
const GAMMA_ONLY = process.argv.includes("--gamma-only");
const ORIGINAL_JOURNAL = "/private/tmp/payblo-demo04a-metamask-progress.json";
const JOURNAL_PATH = GAMMA_ONLY ? "/private/tmp/payblo-demo04a-gamma-progress.json" : ORIGINAL_JOURNAL;
const BETA_HASH = "0x719aaa1138cd8a51347eadd7fc5c18a9bcb6ac96ebd820f69c02b19ee3f2b217";
const BETA_BLOCK = "0x822014c0686b6034c76787a231e38265ef142d532495b7e1ce774f390075c603";
const BETA_INPUT_HASH = "0xed9396ede92c903f63478c029b7ba913fc35eba17a520503765101b50dd51300";
const BETA_ROUTER = "0xdb9b1e94b5b69df7e401ddbede43491141047db3";
const OWNER_CODE = GAMMA_ONLY ? "0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b" : "0x";
const OWNER = "0x3a0428c3eb806dbc2bb1816526c4374055013648";
const RESOLVER = "0x37b2b0b33669388798a89e3db3e5a490fb2622dd";
const IMPLEMENTATION = "0x115eb53f0c60696633855f90b138178fb40b2b2c";
const SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const READ_CODE_HASH = "0xba000662dd1e21589f13962b7d6c23638d040698cb74006e1f9d78fd10a74753";
const SUBREGISTRY = "0x64b05b26f97c0d5159a70f7a55d0e00e28a4f3d9";
const REGISTRY = "0xc96bc5d9f9ce5a480de06a09e06d916f49173c0d";
const SEPOLIA = ["https://ethereum-sepolia-rpc.publicnode.com", "https://rpc.sepolia.ethpandaops.io"] as const;
const PROVIDERS = ["PublicNode", "ethPandaOps"] as const;
const HEDERA = "https://testnet.hashio.io/api";
const INDIVIDUAL_CAP = 5_000_000_000_000_000n;
const TOTAL_CAP = 15_000_000_000_000_000n;
const NAMES = ["alpha.payblo.eth", "beta.payblo.eth", "gamma.payblo.eth"];
const KEYS = ["payblo.account", "payblo.registry", "payblo.binding"] as const;
const DOMAIN = { name: "Payblo", version: "1", chainId: HEDERA_CHAIN_ID, verifyingContract: REGISTRY } as const;
const BINDING_TYPES = { IdentityBinding: [
  { name: "ensNamehash", type: "bytes32" }, { name: "ensChainId", type: "uint256" },
  { name: "hederaChainId", type: "uint256" }, { name: "settlementAccount", type: "address" },
  { name: "registry", type: "address" }, { name: "bindingVersion", type: "uint256" },
  { name: "purpose", type: "string" }, { name: "expiry", type: "uint256" },
] } as const;
const ABI = parseAbi([
  "function findOwner(string) view returns (address)",
  "function getSubregistry(string) view returns (address)",
  "function getRecordId(bytes32) view returns (uint256)",
  "function hasRoles(uint256,uint256,address) view returns (bool)",
  "function ROOT_REGISTRY() view returns (address)",
  "function multicall(bytes[]) returns (bytes[])",
  "function agentAccount(bytes32) view returns (address)",
  "function paused() view returns (bool)",
]);
const WRITE_ABI = parseAbi(["function setText(bytes,string,string)"]);
const NEXT_READ_AT = new Map<string, number>();
const READ_METHODS = new Set(["eth_chainId", "eth_call", "eth_getCode", "eth_getStorageAt", "eth_getBlockByNumber",
  "eth_blockNumber", "eth_getBalance", "eth_gasPrice", "eth_getTransactionCount", "eth_estimateGas",
  "eth_getTransactionByHash", "eth_getTransactionReceipt"]);

type Records = Record<(typeof KEYS)[number], string>;
type Unsigned = { chainId: string; from: Address; to: Address; value: Hex; data: Hex };
type Approval = {
  chainId: string; writer: Address; resolver: Address; resolverImplementation: Address; unsigned: boolean; broadcastCount: number;
  identities: { ensName: string; ensNamehash: Hex; agentId: Hex; dnsName: Hex; settlementAccount: Address;
    currentRecordId: string; parentExpiry: string; ensExpiry: string; bindingExpiry: string }[];
  transactions: { ordinal: number; ensName: string; unsigned: Unsigned; suggestedGasLimit: string; records: Records }[];
};
type WalletTx = Omit<Unsigned, "chainId"> & { chainId: Hex; gas: Hex; nonce: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex; type: "0x2" };
type Review = { id: string; index: number; until: number; tx: WalletTx; gasEstimates: string[];
  worstFeeEth: string; totalWorstFeeEth: string; blocks: string[] };
type Pending = { review: Review; hash?: Hex; stopped?: { block: string; actualFeeEth: string } };
type Published = { ensName: string; hash: Hex; etherscan: string; block: string; gasUsed: string; effectiveGasPriceWei: string;
  actualFeeWei: string; actualFeeEth: string; records: Records; transactionNote?: string };
type IdentityResult = { provider: string; ensName: string; ensNamehash: Hex; settlementAccount: string; registry: string;
  signatureDomain: { name: string; version: string; chainId: string; verifyingContract: string };
  signatureValid: boolean; bindingExpiry: string; registered: boolean; active: boolean;
  availableBondAtomicUsdc: string; admitted: boolean };
type Journal = { approvalSha256: string; receipts: Published[]; pending: Pending | null; identities: IdentityResult[] };
type RpcBlock = { number: Hex; baseFeePerGas: Hex; timestamp: Hex };
type RpcTx = { hash: Hex; type: Hex; chainId: Hex; from: Address; to: Address | null; input: Hex; value: Hex; gas: Hex;
  nonce: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex; blockHash: Hex | null; authorizationList?: unknown[] | null };
type RpcReceipt = { transactionHash: Hex; blockHash: Hex; blockNumber: Hex; status: Hex; from: Address;
  to: Address; gasUsed: Hex; effectiveGasPrice: Hex };

const approvalBytes = readFileSync(APPROVAL_PATH);
assert.equal(createHash("sha256").update(approvalBytes).digest("hex"), APPROVAL_SHA, "Approval package hash changed");
const approval = JSON.parse(approvalBytes.toString("utf8")) as Approval;
assert.equal(approval.chainId, String(ENS_CHAIN_ID));
assert.equal(approval.writer.toLowerCase(), OWNER);
assert.equal(approval.resolver.toLowerCase(), RESOLVER);
assert.equal(approval.resolverImplementation.toLowerCase(), IMPLEMENTATION);
assert(approval.unsigned && approval.broadcastCount === 0);
assert.equal(approval.transactions.length, NAMES.length);
assert.equal(approval.identities.length, NAMES.length);
const hederaClient = createPublicClient({ transport: http(HEDERA, { timeout: 10_000, retryCount: 0 }) });
const journalExists = existsSync(JOURNAL_PATH);
let journal: Journal = journalExists
  ? JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as Journal
  : GAMMA_ONLY ? await gammaJournal() : { approvalSha256: APPROVAL_SHA, receipts: [], pending: null, identities: [] };
assert.equal(journal.approvalSha256, APPROVAL_SHA);
assert(journal.receipts.length <= NAMES.length);
if (GAMMA_ONLY) {
  assert.equal(journal.receipts[1]?.ensName, NAMES[1]);
  assert.equal(journal.receipts[1]?.hash, BETA_HASH);
  assert(!journal.pending || journal.pending.review.index === 2, "Only gamma is authorized in this run");
}
let review: Review | null = null;
let busy = false;
const html = process.argv.includes("--preflight") ? "" : readFileSync(new URL("./ens-publication.html", import.meta.url), "utf8");

/**
 * Calls an allowlisted read-only chain method over HTTPS.
 * Inputs: url - Pinned RPC. method - Read method. params - JSON-RPC arguments.
 * Returns: The provider result.
 * Errors: Error - Read failure or unsupported method.
 */
async function rpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
  assert(READ_METHODS.has(method));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = Date.now();
    const start = Math.max(now, NEXT_READ_AT.get(url) ?? now);
    NEXT_READ_AT.set(url, start + 125);
    if (start > now) await new Promise<void>((resolve) => setTimeout(resolve, start - now));
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
        headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    } catch {
      throw new Error(method + " transport failure");
    }
    if (response.status === 429 && attempt < 2) {
      await response.body?.cancel();
      const retrySeconds = Number(response.headers.get("retry-after"));
      const delay = Math.min(8_000, Math.max(1_000 * (attempt + 1), Number.isFinite(retrySeconds) ? retrySeconds * 1_000 : 0));
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (!response.ok) throw new Error(method + " HTTP " + response.status);
    const reply = await response.json() as { result?: T; error?: { code: number } };
    if (reply.error || !Object.hasOwn(reply, "result")) throw new Error(method + " RPC " + (reply.error?.code ?? "invalid result"));
    return reply.result as T;
  }
  throw new Error(method + " exhausted read retries");
}

/**
 * Reconciles the historical beta receipt for gamma-only budgeting and reporting.
 * Inputs: None. Reads the stopped original journal and two Sepolia RPCs.
 * Returns: A separate journal that starts at gamma and retains beta's format exception.
 * Errors: Error - The original stop or historical transaction differs from verified evidence.
 */
async function gammaJournal(): Promise<Journal> {
  const original = JSON.parse(readFileSync(ORIGINAL_JOURNAL, "utf8")) as Journal;
  assert.equal(original.approvalSha256, APPROVAL_SHA);
  assert.equal(original.receipts.length, 1);
  assert.equal(original.receipts[0]?.ensName, NAMES[0]);
  assert.equal(original.pending?.hash, BETA_HASH);
  assert.equal(original.pending?.review.index, 1);
  assert(original.pending?.stopped, "The original beta stop must remain in its journal");
  const verified = await Promise.all(SEPOLIA.map(async (url) => {
    assert.equal(BigInt(await rpc<Hex>(url, "eth_chainId")), ENS_CHAIN_ID);
    const [mined, receipt] = await Promise.all([
      rpc<RpcTx | null>(url, "eth_getTransactionByHash", [BETA_HASH]),
      rpc<RpcReceipt | null>(url, "eth_getTransactionReceipt", [BETA_HASH]),
    ]);
    assert(mined && receipt, "Beta must have a mined receipt");
    assert.equal(mined.hash, BETA_HASH);
    assert.equal(mined.blockHash, BETA_BLOCK);
    assert.equal(receipt.blockHash, BETA_BLOCK);
    assert.equal(receipt.transactionHash, BETA_HASH);
    assert.equal(mined.type, "0x4");
    assert.equal(BigInt(mined.chainId), ENS_CHAIN_ID);
    assert.equal(mined.from.toLowerCase(), OWNER);
    assert.equal(mined.to?.toLowerCase(), BETA_ROUTER);
    assert.equal(receipt.from.toLowerCase(), OWNER);
    assert.equal(receipt.to.toLowerCase(), BETA_ROUTER);
    assert.equal(mined.value, "0x0");
    assert.equal(keccak256(mined.input), BETA_INPUT_HASH);
    assert.equal(receipt.status, "0x1");
    const actual = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    assert(actual <= INDIVIDUAL_CAP);
    assert.equal(formatEther(actual), original.pending?.stopped?.actualFeeEth);
    assert.equal(String(BigInt(receipt.blockNumber)), original.pending?.stopped?.block);
    const entry: Published = {
      ensName: NAMES[1]!, hash: BETA_HASH, etherscan: "https://sepolia.etherscan.io/tx/" + BETA_HASH,
      block: String(BigInt(receipt.blockNumber)), gasUsed: String(BigInt(receipt.gasUsed)),
      effectiveGasPriceWei: String(BigInt(receipt.effectiveGasPrice)), actualFeeWei: String(actual),
      actualFeeEth: formatEther(actual), records: approval.transactions[1]!.records,
      transactionNote: "Historical EIP-7702 transaction. Published records verified independently; transaction differed from the original approval.",
    };
    return entry;
  }));
  assert.deepEqual(verified[0], verified[1], "Sepolia RPCs disagree on beta's receipt");
  return { ...original, receipts: [...original.receipts, verified[0]!], pending: null };
}

/**
 * Encodes and reads a pinned contract view.
 * Inputs: url - RPC. to - Contract. name - ABI function. args - Its arguments. block - Block tag.
 * Returns: The decoded result.
 * Errors: Error - Failed call or invalid return encoding.
 */
async function view<T>(url: string, to: Address, name: (typeof ABI)[number]["name"], args: readonly unknown[] = [], block: Hex | "latest" = "latest"): Promise<T> {
  const data = encodeFunctionData({ abi: ABI, functionName: name, args: args as never });
  const raw = await rpc<Hex>(url, "eth_call", [{ to, data }, block]);
  return decodeFunctionResult({ abi: ABI, functionName: name, data: raw }) as T;
}

/**
 * Reconstructs the authorized calldata and recovers the public EIP-712 signer.
 * Inputs: index - Agent position. now - Unix seconds.
 * Returns: The recovered Hedera settlement address.
 * Errors: AssertionError - An approval field, transaction, or binding is invalid.
 */
async function approvedBinding(index: number, now: bigint): Promise<string> {
  const tx = approval.transactions[index]!;
  const identity = approval.identities[index]!;
  const ensName = NAMES[index]!;
  const account = tx.records["payblo.account"] as Address;
  assert.equal(tx.ensName, ensName);
  assert.equal(identity.ensName, ensName);
  assert.equal(tx.ordinal, index + 1);
  assert.deepEqual(Object.keys(tx.records), KEYS);
  assert.equal(tx.unsigned.chainId, String(ENS_CHAIN_ID));
  assert.equal(tx.unsigned.from.toLowerCase(), OWNER);
  assert.equal(tx.unsigned.to.toLowerCase(), RESOLVER);
  assert.equal(tx.unsigned.value, "0x0");
  assert.equal(identity.ensNamehash, namehash(ensName));
  assert.equal(identity.dnsName, dnsEncode(ensName));
  assert.equal(identity.agentId, keccak256(toHex("payblo:" + ensName.split(".")[0])));
  assert.equal(identity.settlementAccount, account);
  assert.equal(tx.records["payblo.registry"], REGISTRY);
  const calls = KEYS.map((key) => encodeFunctionData({ abi: WRITE_ABI, functionName: "setText",
    args: [identity.dnsName, key, tx.records[key]] }));
  assert.equal(encodeFunctionData({ abi: ABI, functionName: "multicall", args: [calls] }), tx.unsigned.data);
  const { signature, ...record } = JSON.parse(tx.records["payblo.binding"]) as { signature: Hex };
  assert.match(signature, /^0x[0-9a-f]{130}$/i);
  const message = { ensNamehash: identity.ensNamehash, ensChainId: ENS_CHAIN_ID, hederaChainId: HEDERA_CHAIN_ID,
    settlementAccount: account, registry: REGISTRY, bindingVersion: BINDING_VERSION, purpose: BINDING_PURPOSE,
    expiry: BigInt(identity.bindingExpiry) } as const;
  assert.deepEqual(record, { ...message, ensChainId: String(ENS_CHAIN_ID), hederaChainId: String(HEDERA_CHAIN_ID),
    bindingVersion: String(BINDING_VERSION), expiry: identity.bindingExpiry });
  assert(message.expiry > now && message.expiry <= BigInt(identity.ensExpiry), "Binding expired or exceeds ENS expiry");
  const recovered = await recoverTypedDataAddress({ domain: DOMAIN, types: BINDING_TYPES,
    primaryType: "IdentityBinding", message, signature });
  assert.equal(recovered.toLowerCase(), account);
  return recovered;
}

/**
 * Establishes the Sepolia registry and resolver route at the provider's current block.
 * Inputs: url - Sepolia RPC.
 * Returns: The block and a read function pinned to it.
 * Errors: Error - RPC, chain, write role, resolver implementation, or routing mismatch.
 */
async function sepSnapshot(url: string): Promise<{ block: RpcBlock; call: EthCall }> {
  assert.equal(BigInt(await rpc<Hex>(url, "eth_chainId")), ENS_CHAIN_ID);
  const block = await rpc<RpcBlock>(url, "eth_getBlockByNumber", ["latest", false]);
  const at = block.number;
  const [code, implementation, owner, sub, root, role, ownerCode] = await Promise.all([
    rpc<Hex>(url, "eth_getCode", [ENSV2_RESOLVER, at]),
    rpc<Hex>(url, "eth_getStorageAt", [RESOLVER, SLOT, at]),
    view<Address>(url, ETH_REGISTRY, "findOwner", ["payblo"], at),
    view<Address>(url, ETH_REGISTRY, "getSubregistry", ["payblo"], at),
    view<Address>(url, ENSV2_RESOLVER, "ROOT_REGISTRY", [], at),
    view<boolean>(url, RESOLVER, "hasRoles", [0n, 16n, OWNER], at),
    rpc<Hex>(url, "eth_getCode", [OWNER, at]),
  ]);
  assert.equal(keccak256(code), READ_CODE_HASH, "ENSv2 read resolver bytecode changed");
  assert.equal("0x" + implementation.slice(-40), IMPLEMENTATION, "Write resolver implementation changed");
  assert.equal(owner.toLowerCase(), OWNER, "ENS owner changed");
  assert.equal(sub.toLowerCase(), SUBREGISTRY, "ENS subregistry changed");
  assert.equal((await view<Address>(url, root, "getSubregistry", ["eth"], at)).toLowerCase(), ETH_REGISTRY);
  assert.equal(role, true, "ENS owner lost the root text role");
  assert.equal(ownerCode, OWNER_CODE, "ENS owner account code changed from the reviewed state");
  const cache = new Map<string, Promise<Hex>>();
  return { block, call: (to, data) => {
    const key = to.toLowerCase() + data;
    const cached = cache.get(key);
    if (cached) return cached;
    const result = rpc<Hex>(url, "eth_call", [{ to, data }, at]);
    cache.set(key, result);
    return result;
  } };

}

/**
 * Checks the configured Hedera registry and live collateral for the three approved accounts.
 * Inputs: None.
 * Returns: Registered active settlers with positive available collateral.
 * Errors: Error - Hedera or registry validation failed.
 */
async function registryBonds() {
  assert.equal(BigInt(await rpc<Hex>(HEDERA, "eth_chainId")), HEDERA_CHAIN_ID);
  assert.equal(await view<boolean>(HEDERA, REGISTRY, "paused"), false, "Hedera registry is paused");
  return Promise.all(approval.identities.map(async (identity) => {
    const [account, bond] = await Promise.all([
      view<Address>(HEDERA, REGISTRY, "agentAccount", [identity.agentId]),
      readSettlerBond(hederaClient, REGISTRY, identity.settlementAccount),
    ]);
    assert.equal(account.toLowerCase(), identity.settlementAccount);
    assert(bond.active && bond.registered && bond.availableBondUsdc > 0n, "Hedera account is ineligible or has no available collateral");
    return bond;
  }));
}

/**
 * Checks all three identity bindings and current values against one provider snapshot.
 * Inputs: url - Sepolia RPC. snapshot - Pinned block. published - Number of expected published names. now - Unix seconds.
 * Returns: The observed Payblo resolver results.
 * Errors: Error - Routing, expiry, identity, or record mismatch.
 */
async function resolveDirectory(url: string, { call, block }: Awaited<ReturnType<typeof sepSnapshot>>, published: number, now: bigint) {
  return Promise.all(approval.identities.map(async (identity, index) => {
    await approvedBinding(index, now);
    const current = await resolveIdentity(identity.ensName, call, now);
    assert.equal(current.ensNamehash, identity.ensNamehash);
    assert.equal(current.owner?.toLowerCase(), OWNER);
    assert.equal(current.resolver?.toLowerCase(), RESOLVER);
    assert.equal(current.effectiveExpiry, BigInt(identity.ensExpiry));
    assert.equal(current.parentExpiry, BigInt(identity.parentExpiry));
    assert.deepEqual(current.reasons, index < published ? [] : ["MISSING_RECORD"], identity.ensName + " identity state changed");
    for (const key of KEYS) {
      assert.equal(current.records[key], index < published ? approval.transactions[index]!.records[key] : "",
        identity.ensName + " " + key + " changed");
    }
    if (index >= published) {
      assert.equal(await view<bigint>(url, RESOLVER, "getRecordId", [identity.ensNamehash], block.number), BigInt(identity.currentRecordId));
    }
    return current;
  }));
}

/**
 * Simulates every remaining approved batch and creates the next MetaMask request under both caps.
 * Inputs: None.
 * Returns: A short-lived review with the exact transaction, gas estimates and fee ceilings.
 * Errors: Error - Chain, record, bond, calldata, balance, nonce, or fee preflight failed.
 */
async function prepare(): Promise<Review> {
  const index = journal.receipts.length;
  assert(index < NAMES.length && !journal.pending, "Resolve the current transaction first");
  assert(!GAMMA_ONLY || index === 2, "Only gamma is authorized in this run");
  const now = BigInt(Math.floor(Date.now() / 1000));
  const [reads] = await Promise.all([
    Promise.all(SEPOLIA.map(async (url) => {
      const snapshot = await sepSnapshot(url);
      const { block, call } = snapshot;
      const remaining = approval.transactions.slice(index);
      const [, plan, nonce, pendingNonce, balance, gasPrice] = await Promise.all([
        resolveDirectory(url, snapshot, index, now),
        prepareRecordPlan({ call, writer: OWNER, bundles: remaining }),
        rpc<Hex>(url, "eth_getTransactionCount", [OWNER, "latest"]),
        rpc<Hex>(url, "eth_getTransactionCount", [OWNER, "pending"]),
        rpc<Hex>(url, "eth_getBalance", [OWNER, block.number]),
        rpc<Hex>(url, "eth_gasPrice"),
      ]);
      assert.equal(plan.ready, true, "Resolver write permission or record plan failed");
      assert.equal(nonce, pendingNonce, "The owner has a pending transaction");
      const gasEstimates = [];
      for (const [position, tx] of remaining.entries()) {
        const encoded = encodeFunctionData({ abi: ABI, functionName: "multicall",
          args: [plan.bundles[position]!.calls.map((item) => item.data)] });
        assert.equal(encoded, tx.unsigned.data, "Prepared calldata differs from the approval");
        const { from, to, value, data } = tx.unsigned;
        const request = { from, to, value, data };
        const [simulation, gas] = await Promise.all([
          rpc<Hex>(url, "eth_call", [request, block.number]),
          rpc<Hex>(url, "eth_estimateGas", [request, block.number]),
        ]);
        assert.deepEqual(decodeFunctionResult({ abi: ABI, functionName: "multicall", data: simulation }), ["0x", "0x", "0x"]);
        assert(BigInt(gas) <= BigInt(tx.suggestedGasLimit), tx.ensName + " exceeds the approved gas limit");
        gasEstimates.push(BigInt(gas));
      }
      return { block, nonce, balance: BigInt(balance), gasPrice: BigInt(gasPrice), gasEstimates };
    })),
    registryBonds(),
  ]);
  assert.equal(reads[0]!.nonce, reads[1]!.nonce, "Sepolia RPCs disagree on owner nonce");
  const tip = reads.reduce((max, r) => {
    const tipWei = r.gasPrice - BigInt(r.block.baseFeePerGas);
    return tipWei > max ? tipWei : max;
  }, 500_000n);
  const base = reads.reduce((max, r) => BigInt(r.block.baseFeePerGas) > max ? BigInt(r.block.baseFeePerGas) : max, 0n);
  const fee = 2n * base + tip;
  const worst = approval.transactions.slice(index).map((tx) => BigInt(tx.suggestedGasLimit) * fee);
  assert(worst.every((value) => value <= INDIVIDUAL_CAP), "A batch exceeds the individual fee cap");
  const committed = journal.receipts.reduce((sum, receipt) => sum + BigInt(receipt.actualFeeWei), 0n);
  const remainder = worst.reduce((sum, value) => sum + value, 0n);
  assert(committed + remainder <= TOTAL_CAP, "The batch exceeds the aggregate fee cap");
  assert(reads.every((r) => r.balance >= remainder), "The owner balance cannot cover the reviewed worst-case fees");
  const approved = approval.transactions[index]!;
  const { from, to, value, data } = approved.unsigned;
  return { id: randomBytes(16).toString("hex"), index, until: Date.now() + 45_000,
    tx: { chainId: toHex(ENS_CHAIN_ID), from, to, value, data, type: "0x2", nonce: reads[0]!.nonce,
      gas: toHex(BigInt(approved.suggestedGasLimit)), maxFeePerGas: toHex(fee), maxPriorityFeePerGas: toHex(tip) },
    gasEstimates: reads.map((r) => String(r.gasEstimates[0])), worstFeeEth: formatEther(worst[0]!),
    totalWorstFeeEth: formatEther(committed + remainder), blocks: reads.map((r) => String(BigInt(r.block.number))) };
}

/**
 * Saves the pending wallet request before opening MetaMask and persists each receipt.
 * Inputs: next - Complete next journal state.
 * Returns: None.
 * Errors: Error - The journal could not be written.
 */
function save(next: Journal): void {
  const temporary = JOURNAL_PATH + "." + randomBytes(8).toString("hex");
  writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, JOURNAL_PATH);
  journal = next;
}

/**
 * Verifies the exact transaction, a successful receipt and live Payblo admission after confirmation.
 * Inputs: pending - The reviewed wallet request and its recorded transaction hash.
 * Returns: Whether both providers have verified the transaction and expected identities.
 * Errors: Error - A mined transaction or admission differs from the reviewed publication.
 */
async function verify(pending: Pending): Promise<boolean> {
  if (pending.stopped) return false;
  const hash = pending.hash;
  assert(hash, "Enter the original transaction hash from MetaMask");
  const { index, tx } = pending.review;
  const published = index + 1;
  const details = await Promise.all(SEPOLIA.map(async (url) => {
    assert.equal(BigInt(await rpc<Hex>(url, "eth_chainId")), ENS_CHAIN_ID);
    const [sent, receipt, tip] = await Promise.all([
      rpc<RpcTx | null>(url, "eth_getTransactionByHash", [hash]),
      rpc<RpcReceipt | null>(url, "eth_getTransactionReceipt", [hash]),
      rpc<Hex>(url, "eth_blockNumber"),
    ]);
    if (!sent || !receipt || BigInt(tip) <= BigInt(receipt.blockNumber)) return null;
    return { sent, receipt };
  }));
  if (details.some((detail) => detail === null)) return false;
  const { sent, receipt } = details[0]!;
  for (const detail of details) {
    assert(detail, "Both Sepolia RPCs must return the receipt");
    for (const key of ["transactionHash", "blockHash", "blockNumber", "status", "from", "to", "gasUsed", "effectiveGasPrice"] as const) {
      assert.equal(detail.receipt[key].toLowerCase(), receipt[key].toLowerCase(), "Sepolia receipts disagree on " + key);
    }
    const mined = detail.sent;
    assert.equal(mined.hash, hash);
    assert.equal(receipt.transactionHash, hash);
    assert.equal(receipt.blockHash, mined.blockHash);
    assert.equal(receipt.status, "0x1", "The transaction reverted");
    assert.equal(BigInt(mined.chainId), ENS_CHAIN_ID);
    assert.equal(mined.type, sent.type, "Sepolia RPCs disagree on the mined transaction type");
    assert.equal(mined.from.toLowerCase(), OWNER);
    assert.equal(receipt.from.toLowerCase(), OWNER);
    assert.equal(BigInt(mined.nonce), BigInt(tx.nonce), "The hash uses a different owner nonce");
    assert.equal(mined.to?.toLowerCase(), receipt.to.toLowerCase());
  }
  const actual = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  if (sent.type === "0x4") {
    save({ ...journal, pending: { ...pending, stopped: { block: String(BigInt(receipt.blockNumber)), actualFeeEth: formatEther(actual) } } });
    return false;
  }
  for (const detail of details) {
    const mined = detail!.sent;
    assert.equal(mined.type, tx.type, "Publication stopped. The mined transaction type differs from the reviewed request.");
    assert(!mined.authorizationList?.length, "Publication stopped. The transaction carries an account authorization.");
    assert.equal(mined.to?.toLowerCase(), RESOLVER);
    assert.equal(receipt.to.toLowerCase(), RESOLVER);
    assert.equal(mined.input, tx.data);
    assert.equal(BigInt(mined.value), 0n);
    for (const field of ["gas", "maxFeePerGas", "maxPriorityFeePerGas"] as const) {
      assert.equal(BigInt(mined[field]), BigInt(tx[field]), "MetaMask transaction changed the reviewed " + field);
    }
  }
  assert(actual <= BigInt(sent.gas) * BigInt(sent.maxFeePerGas) && actual <= INDIVIDUAL_CAP);
  assert(actual + journal.receipts.reduce((sum, entry) => sum + BigInt(entry.actualFeeWei), 0n) <= TOTAL_CAP);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const [identities] = await Promise.all([
    Promise.all(SEPOLIA.map(async (url, provider) => {
      const snapshot = await sepSnapshot(url);
      assert(BigInt(snapshot.block.number) >= BigInt(receipt.blockNumber));
      const [resolved, admitted] = await Promise.all([
        resolveDirectory(url, snapshot, published, now),
        discoverAgents({ call: snapshot.call, client: hederaClient, registry: REGISTRY, now }),
      ]);
      return resolved.slice(0, published).map((identity, position): IdentityResult => {
        const agent = admitted.find((entry) => entry.strategy.ensName === identity.ensName);
        const bond = agent?.bond;
        assert(agent && agent.ensName === identity.ensName && agent.reasons.length === 0 && bond?.registered &&
          bond.active && bond.availableBondUsdc > 0n, identity.ensName + " live admission failed");
        assert.equal(agent.account, approval.identities[position]!.settlementAccount);
        assert.equal(agent.ensNamehash, approval.identities[position]!.ensNamehash);
        return { provider: PROVIDERS[provider]!, ensName: identity.ensName, ensNamehash: identity.ensNamehash,
          settlementAccount: agent.account, registry: REGISTRY, signatureDomain: { ...DOMAIN, chainId: String(HEDERA_CHAIN_ID) },
          signatureValid: true, bindingExpiry: approval.identities[position]!.bindingExpiry,
          registered: bond.registered, active: bond.active, availableBondAtomicUsdc: String(bond.availableBondUsdc), admitted: true };
      });
    })),
    registryBonds(),
  ]);
  const entry = approval.transactions[index]!;
  save({ ...journal, pending: null, receipts: [...journal.receipts, {
    ensName: entry.ensName, hash, etherscan: "https://sepolia.etherscan.io/tx/" + hash,
    block: String(BigInt(receipt.blockNumber)), gasUsed: String(BigInt(receipt.gasUsed)),
    effectiveGasPriceWei: String(BigInt(receipt.effectiveGasPrice)), actualFeeWei: String(actual),
    actualFeeEth: formatEther(actual), records: entry.records,
  }], identities: identities.flat() });
  return true;
}

/**
 * Reads the small JSON request used for a review or wallet confirmation result.
 * Inputs: request - Same-origin local POST.
 * Returns: A short payload of reviewed ID, hash, or cancellation status.
 * Errors: Error - Oversized or malformed input.
 */
async function body(request: IncomingMessage): Promise<{ id?: string; hash?: Hex; rejected?: boolean }> {
  let data = "";
  for await (const chunk of request) {
    data += String(chunk);
    if (data.length > 512) throw new Error("Request exceeds 512 bytes");
  }
  return JSON.parse(data || "{}");
}

/**
 * Serves the loopback-only publication page and its read-only chain verification.
 * Inputs: request - HTTP request. response - HTTP response.
 * Returns: The page, the current journal, or a preflight result.
 * Errors: None. Errors become explicit HTTP failures.
 */
async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  if (request.headers.host !== "127.0.0.1:4174") {
    response.writeHead(403).end();
    return;
  }
  if (request.method === "GET" && request.url === "/") {
    const nonce = randomBytes(16).toString("base64");
    response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'nonce-" + nonce +
      "'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html.replace("__NONCE__", nonce));
    return;
  }
  response.setHeader("content-type", "application/json");
  if (request.method === "GET" && request.url === "/state") {
    response.end(JSON.stringify({ ...journal, names: NAMES, owner: OWNER, chainId: toHex(ENS_CHAIN_ID), gammaOnly: GAMMA_ONLY }));
    return;
  }
  if (request.method !== "POST" || request.headers.origin !== ORIGIN) {
    response.writeHead(403).end();
    return;
  }
  if (busy) {
    response.writeHead(409).end(JSON.stringify({ error: "A local request is already running" }));
    return;
  }
  busy = true;
  try {
    const input = await body(request);
    if (request.url === "/prepare") {
      review = await prepare();
      response.end(JSON.stringify({ review, name: NAMES[review.index], records: approval.transactions[review.index]!.records }));
    } else if (request.url === "/arm") {
      assert(!journal.pending && review && review.id === input.id && Date.now() < review.until, "Review expired. Run preflight again.");
      assert(BigInt(approval.identities[review.index]!.bindingExpiry) > BigInt(Math.floor(Date.now() / 1000)), "Binding expired");
      const [ownerNonce, ownerCode] = await Promise.all([
        Promise.all(SEPOLIA.map((url) => rpc<Hex>(url, "eth_getTransactionCount", [OWNER, "pending"]))),
        Promise.all(SEPOLIA.map((url) => rpc<Hex>(url, "eth_getCode", [OWNER, "pending"]))),
      ]);
      assert(ownerNonce.every((nonce) => nonce === review?.tx.nonce), "Owner nonce changed. Run preflight again.");
      assert(ownerCode.every((code) => code === OWNER_CODE), "Owner account code changed. Publication stopped.");
      assert(Date.now() < review.until, "Review expired. Run preflight again.");
      save({ ...journal, pending: { review } });
      response.end(JSON.stringify({ tx: review.tx }));
      review = null;
    } else if (request.url === "/result") {
      const pending = journal.pending;
      assert(pending && pending.review.id === input.id, "No matching wallet request");
      if (input.rejected === true) {
        assert(!pending.hash, "A transaction hash is already recorded");
        save({ ...journal, pending: null });
      } else {
        assert(typeof input.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(input.hash), "Enter the exact MetaMask transaction hash");
        const hash = input.hash.toLowerCase() as Hex;
        assert(!pending.hash || pending.hash === hash, "A different transaction hash is already recorded");
        save({ ...journal, pending: { ...pending, hash } });
      }
      response.end(JSON.stringify({ pending: journal.pending }));
    } else if (request.url === "/verify") {
      assert(journal.pending, "There is no wallet request to verify");
      response.end(JSON.stringify({ verified: await verify(journal.pending) }));
    } else {
      response.writeHead(404).end();
    }
  } catch (error) {
    response.writeHead(409).end(JSON.stringify({ error: error instanceof Error ? error.message : "Request failed" }));
  } finally {
    busy = false;
  }
}

if (process.argv.includes("--preflight")) {
  console.log(JSON.stringify(await prepare(), null, 2));
} else {
  if (GAMMA_ONLY && !journalExists) {
    await prepare();
    save(journal);
  }
  createServer(handle).listen(4174, "127.0.0.1");
  console.log("DEMO-04A " + ORIGIN + " (MetaMask confirmation required for every transaction)");
}
