import {
  decodeAbiParameters,
  decodeErrorResult,
  encodeFunctionData,
  keccak256,
  recoverTypedDataAddress,
  toBytes,
  toHex,
  type Hex,
} from "viem";
import { normalize } from "viem/ens";
import { parseAddress, type Address, type Bytes32 } from "@payblo/shared";
import { settlerNamehash } from "./settler.ts";

export const ENS_CHAIN_ID = 11_155_111n;
export const HEDERA_CHAIN_ID = 296n;
export const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4" as Address;
export const UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" as Address;
// Sepolia’s managed proxy currently routes to an older registry tree. Use the
// published ENSv2 deployment for this directory and check its routed resolver.
export const ENSV2_RESOLVER = "0x24e1d8e068620b647ca097f961a61055f4f42d72" as Address;
export const BINDING_VERSION = 1n;
export const BINDING_PURPOSE = "payblo.settler.v1";
export const NO_EXPIRY = (1n << 64n) - 1n;

export const IDENTITY_KEYS = [
  "description",
  "url",
  "payblo.strategy",
  "payblo.capabilities",
  "payblo.status",
  "payblo.assets",
  "payblo.account",
  "payblo.registry",
  "payblo.binding",
] as const;

export type IdentityKey = (typeof IDENTITY_KEYS)[number];

export type EthCall = (to: Address, data: Hex) => Promise<Hex>;

export type IdentityRecords = Record<IdentityKey, string>;

export type ResolvedIdentity = {
  ensName: string;
  ensNamehash: Bytes32;
  records: IdentityRecords;
  parentExpiry: bigint | null;
  nameExpiry: bigint | null;
  effectiveExpiry: bigint | null;
  owner: Address | null;
  resolver: Address | null;
  reasons: readonly string[];
};

export type RegistryAgent = {
  active: boolean;
  ensNamehash: Bytes32;
  availableBond: bigint;
};

export type RegistrySnapshot = {
  source: "INJECTED" | "SIMULATED";
  agents: ReadonlyMap<string, RegistryAgent>;
};

export type RecordCall = {
  ensName: string;
  key: string;
  to: Address;
  data: Hex;
};

export type RecordPlan = {
  ready: boolean;
  reasons: readonly string[];
  permission: "ALLOWED" | "DENIED" | "UNKNOWN";
  bundles: readonly { ensName: string; resolver: Address; calls: readonly RecordCall[] }[];
};

const registryAbi = [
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

const resolverErrors = [{ type: "error", name: "ResolverNotFound", inputs: [{ type: "bytes" }] }] as const;

const setTextAbi = [
  { type: "function", name: "setText", stateMutability: "nonpayable", inputs: [{ name: "name", type: "bytes" }, { name: "key", type: "string" }, { name: "value", type: "string" }], outputs: [] },
] as const;

const rolesAbi = [
  { type: "function", name: "hasRoles", stateMutability: "view", inputs: [{ name: "resource", type: "uint256" }, { name: "roles", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const BINDING_TYPES = {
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
} as const;

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Reads one settler name from ENSv2 and checks its signed account binding.
 *
 * Inputs:
 *   ensName - Registered name from the strategy config, such as alpha.payblo.eth.
 *   call - Injected Ethereum call. Live use sends this to Sepolia.
 *   now - Unix time in seconds. Compared with the parent name expiry.
 *
 * Returns:
 *   The text records, expiries, and every admission problem found. Missing data is a reason, not a thrown error.
 *
 * Errors: None. RPC failures become RPC_FAILURE.
 */
export async function resolveIdentity(ensName: string, call: EthCall, now: bigint): Promise<ResolvedIdentity> {
  const empty = blankRecords();
  let node: Bytes32;
  try {
    ensName = normalize(ensName);
    if (!/^[^.]+\.payblo\.eth$/.test(ensName)) throw new Error("Name is outside the Payblo directory");
    dnsEncode(ensName);
    node = settlerNamehash(ensName);
  } catch {
    return { ensName, ensNamehash: `0x${"00".repeat(32)}`, records: empty, parentExpiry: null, nameExpiry: null, effectiveExpiry: null, owner: null, resolver: null, reasons: ["INVALID_NAME"] };
  }
  const label = ensName.split(".")[0] ?? "";
  const reasons: string[] = [];
  const parentExpiry = await viewUint(call, ETH_REGISTRY, encodeFunctionData({ abi: registryAbi, functionName: "getExpiry", args: [labelId("payblo")] }), reasons);
  const sub = await viewAddress(call, ETH_REGISTRY, encodeFunctionData({ abi: registryAbi, functionName: "getSubregistry", args: ["payblo"] }), reasons);
  const resolver = sub && sub !== ZERO ? await viewAddress(call, sub, encodeFunctionData({ abi: registryAbi, functionName: "getResolver", args: [label] }), reasons) : null;
  const owner = sub && sub !== ZERO ? await viewAddress(call, sub, encodeFunctionData({ abi: registryAbi, functionName: "findOwner", args: [label] }), reasons) : null;
  const nameExpiry = sub && sub !== ZERO ? await viewUint(call, sub, encodeFunctionData({ abi: registryAbi, functionName: "getExpiry", args: [labelId(label)] }), reasons) : null;
  if (sub === ZERO || owner === ZERO) reasons.push("NOT_REGISTERED");
  if (resolver === ZERO) reasons.push("NO_RESOLVER");
  const effective = effectiveExpiry(parentExpiry, nameExpiry);
  if (effective !== null && now >= effective) reasons.push("EXPIRED");
  const records = { ...empty };
  if (resolver && resolver !== ZERO && reasons.length === 0) {
    await Promise.all(IDENTITY_KEYS.map(async (key) => {
      records[key] = await resolveText(call, ensName, node, resolver, key, reasons);
    }));
  }
  if (reasons.length === 0) reasons.push(...await bindingProblems(node, records, effective, now));
  return { ensName, ensNamehash: node, records, parentExpiry, nameExpiry, effectiveExpiry: effective, owner, resolver, reasons: [...new Set(reasons)] };
}

/**
 * Builds unsigned setText calls for one distinct record bundle per agent.
 *
 * Inputs:
 *   call - Sepolia view calls used to rediscover each name's resolver.
 *   writer - Account that would later send the transactions.
 *   bundles - ENS name and the text values to publish. Empty and placeholder addresses are left out.
 *
 * Returns:
 *   Calldata for the DNS-encoded setText setter, plus whether a permission probe allowed the writer.
 *   ready is false until real account and registry values are present. This function does not broadcast.
 *
 * Errors: None. A failed discovery or permission probe is recorded on the plan.
 */
export async function prepareRecordPlan(input: {
  call: EthCall;
  writer: Address;
  bundles: readonly { ensName: string; records: Readonly<Record<string, string>> }[];
}): Promise<RecordPlan> {
  const reasons: string[] = [];
  const seen = new Set<string>();
  const accounts = new Set<string>();
  const bundles: { ensName: string; resolver: Address; calls: RecordCall[] }[] = [];
  const permissions: RecordPlan["permission"][] = [];
  const sub = await viewAddress(input.call, ETH_REGISTRY, encodeFunctionData({ abi: registryAbi, functionName: "getSubregistry", args: ["payblo"] }), reasons);
  for (const bundle of input.bundles) {
    let ensName: string;
    try {
      ensName = normalize(bundle.ensName);
      if (!/^[^.]+\.payblo\.eth$/.test(ensName)) throw new Error("Name is outside the Payblo directory");
      dnsEncode(ensName);
    } catch {
      reasons.push("INVALID_NAME");
      continue;
    }
    if (seen.has(ensName)) reasons.push("DUPLICATE_NAME");
    seen.add(ensName);
    const account = bundle.records["payblo.account"] ?? "";
    if (account && accounts.has(account.toLowerCase())) reasons.push("SHARED_ACCOUNT");
    if (account) accounts.add(account.toLowerCase());
    const label = ensName.split(".")[0] ?? "";
    const resolver = sub && sub !== ZERO ? await viewAddress(input.call, sub, encodeFunctionData({ abi: registryAbi, functionName: "getResolver", args: [label] }), reasons) : null;
    const calls: RecordCall[] = [];
    if (!resolver || resolver === ZERO) {
      reasons.push("NO_RESOLVER");
    } else {
      const rootPermission = await probePermission(input.call, resolver, input.writer, 0n);
      for (const [key, value] of Object.entries(bundle.records)) {
        if (isPlaceholder(value)) {
          reasons.push(key === "payblo.account" ? "MISSING_HEDERA_ACCOUNT" : key === "payblo.registry" ? "MISSING_REGISTRY" : "MISSING_RECORD");
          continue;
        }
        const permission = rootPermission === "ALLOWED" ? "ALLOWED" :
          await probePermission(input.call, resolver, input.writer, BigInt(keccak256(toBytes(key))));
        permissions.push(rootPermission === "UNKNOWN" && permission === "DENIED" ? "UNKNOWN" : permission);
        calls.push({
          ensName,
          key,
          to: resolver,
          data: encodeFunctionData({ abi: setTextAbi, functionName: "setText", args: [dnsEncode(ensName), key, value] }),
        });
      }
    }
    bundles.push({ ensName, resolver: resolver && resolver !== ZERO ? resolver : ZERO, calls });
  }
  const permission = permissions.includes("DENIED") ? "DENIED" :
    permissions.length > 0 && permissions.every((value) => value === "ALLOWED") ? "ALLOWED" : "UNKNOWN";
  if (permission !== "ALLOWED") reasons.push("PERMISSION_UNCONFIRMED");
  return { ready: reasons.length === 0 && bundles.every((bundle) => bundle.calls.length > 0), reasons: [...new Set(reasons)], permission, bundles };
}

/**
 * Encodes a DNS name the ENSv2 setter accepts.
 *
 * Inputs:
 *   name - Dot-separated name.
 *
 * Returns:
 *   The length-prefixed DNS wire name.
 *
 * Errors:
 *   Error - If a label is empty or longer than 63 bytes.
 */
export function dnsEncode(name: string): Hex {
  const parts: number[] = [];
  for (const label of normalize(name).split(".")) {
    const bytes = Buffer.from(label);
    if (bytes.length === 0 || bytes.length > 63) throw new Error("DNS label is empty or too long");
    parts.push(bytes.length, ...bytes);
  }
  parts.push(0);
  return toHex(Uint8Array.from(parts));
}

/**
 * Asks the universal resolver for one text value.
 *
 * Inputs:
 *   call - Ethereum call.
 *   ensName - DNS name to resolve.
 *   node - ENS namehash passed inside the text calldata. The resolver derives the node from the name.
 *   resolver - Exact resolver registered for the name.
 *   key - Text key.
 *   reasons - Collects transport, revert, routing and ABI failures.
 *
 * Returns:
 *   The text value, or an empty string when the record or the call is missing.
 *
 * Errors: None.
 */
async function resolveText(call: EthCall, ensName: string, node: Bytes32, resolver: Address, key: string, reasons: string[]): Promise<string> {
  const inner = encodeFunctionData({ abi: textAbi, functionName: "text", args: [node, key] });
  const data = encodeFunctionData({ abi: resolveAbi, functionName: "resolve", args: [dnsEncode(ensName), inner] });
  let raw: Hex;
  try {
    raw = await call(ENSV2_RESOLVER, data);
  } catch (error) {
    reasons.push(ensCallFailure(error));
    return "";
  }
  try {
    const [payload, routedResolver] = decodeAbiParameters([{ type: "bytes" }, { type: "address" }], raw);
    if (routedResolver.toLowerCase() !== resolver.toLowerCase()) {
      reasons.push("RESOLVER_MISMATCH");
      return "";
    }
    const [text] = decodeAbiParameters([{ type: "string" }], payload);
    return text;
  } catch {
    reasons.push("INVALID_RESOLVER_RESPONSE");
    return "";
  }
}

/**
 * Classifies provider errors without relying on RPC message strings or leaking URLs.
 * Inputs: error - The viem error or JSON-RPC cause.
 * Returns: An admission reason. Errors: None.
 */
function ensCallFailure(error: unknown): string {
  for (let cause = error; cause && typeof cause === "object"; ) {
    const value = cause as { code?: unknown; data?: unknown; cause?: unknown; name?: unknown };
    const raw = value.data && typeof value.data === "object" && "data" in value.data ? value.data.data : value.data;
    if (typeof raw === "string" && /^0x[0-9a-f]+$/i.test(raw)) {
      try {
        if (decodeErrorResult({ abi: resolverErrors, data: raw as Hex }).errorName === "ResolverNotFound") return "NO_RESOLVER";
      } catch {
        return "RESOLVER_REVERT";
      }
    }
    if (value.code === 3 || value.name === "ExecutionRevertedError") {
      // Viem can wrap the raw JSON-RPC data one level deeper.
      if (!value.cause || value.cause === cause) return "RESOLVER_REVERT";
    }
    if (value.cause === cause) break;
    cause = value.cause;
  }
  return "RPC_FAILURE";
}

/**
 * Checks the signed binding against the resolved account and registry.
 *
 * Inputs:
 *   node - ENS namehash.
 *   records - Text records from the universal resolver.
 *   effectiveExpiry - Earlier of the parent and agent expiries.
 *   now - Unix time in seconds.
 *
 * Returns:
 *   Reason codes. An empty list means the binding matches the settlement account.
 *
 * Errors: None.
 */
async function bindingProblems(node: Bytes32, records: IdentityRecords, effectiveExpiry: bigint | null, now: bigint): Promise<string[]> {
  const reasons: string[] = [];
  if (!records["payblo.account"]) reasons.push("MISSING_RECORD");
  if (!records["payblo.registry"]) reasons.push("MISSING_RECORD");
  if (!records["payblo.binding"]) reasons.push("MISSING_RECORD");
  if (records["payblo.status"] && records["payblo.status"] !== "active") reasons.push("IDENTITY_INACTIVE");
  const account = evmAddress(records["payblo.account"]);
  if (records["payblo.account"] && !account) reasons.push(isHederaNative(records["payblo.account"]) ? "HEDERA_NATIVE_ACCOUNT" : "INVALID_ACCOUNT");
  const registry = evmAddress(records["payblo.registry"]);
  if (records["payblo.registry"] && !registry) reasons.push("INVALID_REGISTRY");
  const binding = await parseBinding(records["payblo.binding"]);
  if (records["payblo.binding"] && !binding) reasons.push("INVALID_BINDING");
  if (!account || !registry || !binding) return reasons;
  if (binding.settlementAccount !== account || binding.registry !== registry) reasons.push("RECORD_MISMATCH");
  if (binding.ensNamehash !== node) reasons.push("NAMEHASH_MISMATCH");
  if (binding.ensChainId !== ENS_CHAIN_ID || binding.hederaChainId !== HEDERA_CHAIN_ID) reasons.push("WRONG_CHAIN");
  if (binding.bindingVersion !== BINDING_VERSION || binding.purpose !== BINDING_PURPOSE) reasons.push("INVALID_BINDING");
  if (binding.expiry <= now || (effectiveExpiry !== null && binding.expiry > effectiveExpiry)) reasons.push("EXPIRED");
  return reasons.concat(binding.signer.toLowerCase() === account ? [] : ["INVALID_BINDING"]);
}

/**
 * Parses and recovers an identity binding. The signer is not trusted until it matches the account.
 *
 * Inputs:
 *   value - payblo.binding text. It is JSON with decimal strings and a 65-byte signature.
 *
 * Returns:
 *   The typed fields and recovered signer, or null when the JSON or signature is unusable.
 *
 * Errors: None.
 */
async function parseBinding(value: string): Promise<{
  ensNamehash: Bytes32;
  ensChainId: bigint;
  hederaChainId: bigint;
  settlementAccount: Address;
  registry: Address;
  bindingVersion: bigint;
  purpose: string;
  expiry: bigint;
  signer: Address;
} | null> {
  if (!value || isPlaceholder(value)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value) as unknown; } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (["calldata", "execute", "signatureData"].some((key) => key in record)) return null;
  const settlementAccount = typeof record.settlementAccount === "string" ? evmAddress(record.settlementAccount) : null;
  const registry = typeof record.registry === "string" ? evmAddress(record.registry) : null;
  const signature = typeof record.signature === "string" ? record.signature : "";
  const purpose = typeof record.purpose === "string" ? record.purpose : "";
  const ensNamehash = (typeof record.ensNamehash === "string" ? record.ensNamehash : `0x${"00".repeat(32)}`) as Bytes32;
  const ensChainId = decimal(record.ensChainId);
  const hederaChainId = decimal(record.hederaChainId);
  const bindingVersion = decimal(record.bindingVersion);
  const expiry = decimal(record.expiry);
  if (!settlementAccount || !registry || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  if (ensChainId === null || hederaChainId === null || bindingVersion === null || expiry === null) return null;
  try {
      const signer = await recoverTypedDataAddress({
      domain: { name: "Payblo", version: "1", chainId: hederaChainId, verifyingContract: registry },
      types: BINDING_TYPES,
      primaryType: "IdentityBinding",
      message: { ensNamehash, ensChainId, hederaChainId, settlementAccount, registry, bindingVersion, purpose, expiry },
      signature: signature as Hex,
    });
    return { ensNamehash, ensChainId, hederaChainId, settlementAccount, registry, bindingVersion, purpose, expiry, signer };
  } catch {
    return null;
  }
}

/**
 * Uses the parent expiry when the agent expiry is the registry's maximum uint64.
 *
 * Inputs:
 *   parent - payblo.eth expiry, or null when the read failed.
 *   name - Agent expiry, or null when the read failed.
 *
 * Returns:
 *   The earlier real expiry, or null when the parent expiry is missing.
 *
 * Errors: None.
 */
function effectiveExpiry(parent: bigint | null, name: bigint | null): bigint | null {
  if (parent === null) return null;
  if (name === null || name >= NO_EXPIRY) return parent;
  return name < parent ? name : parent;
}

/**
 * Reads an address word from a registry view.
 *
 * Inputs:
 *   call - Ethereum call.
 *   to - Registry address discovered for this name.
 *   data - Encoded view call.
 *   reasons - Collects RPC_FAILURE.
 *
 * Returns:
 *   The address, or null when the call fails.
 *
 * Errors: None.
 */
async function viewAddress(call: EthCall, to: Address, data: Hex, reasons: string[]): Promise<Address | null> {
  try {
    const raw = await call(to, data);
    const [value] = decodeAbiParameters([{ type: "address" }], raw);
    return value;
  } catch {
    reasons.push("RPC_FAILURE");
    return null;
  }
}

/**
 * Reads a uint64 expiry word.
 *
 * Inputs:
 *   call - Ethereum call.
 *   to - Registry address.
 *   data - Encoded getExpiry call.
 *   reasons - Collects RPC_FAILURE.
 *
 * Returns:
 *   The expiry, or null when the call fails.
 *
 * Errors: None.
 */
async function viewUint(call: EthCall, to: Address, data: Hex, reasons: string[]): Promise<bigint | null> {
  try {
    const raw = await call(to, data);
    const [value] = decodeAbiParameters([{ type: "uint64" }], raw);
    return value;
  } catch {
    reasons.push("RPC_FAILURE");
    return null;
  }
}

/**
 * Probes whether the writer may set text on the discovered resolver.
 *
 * Inputs:
 *   call - Ethereum call.
 *   resolver - Resolver found for the proposed name.
 *   writer - Account that would send the later transaction.
 *   resource - Root or exact text key resource.
 *
 * Returns:
 *   ALLOWED, DENIED, or UNKNOWN when the probe reverts.
 *
 * Errors: None.
 */
async function probePermission(call: EthCall, resolver: Address, writer: Address, resource: bigint): Promise<"ALLOWED" | "DENIED" | "UNKNOWN"> {
  if (resolver === ZERO) return "UNKNOWN";
  try {
    const data = encodeFunctionData({ abi: rolesAbi, functionName: "hasRoles", args: [resource, 1n << 4n, writer] });
    const raw = await call(resolver, data);
    const [allowed] = decodeAbiParameters([{ type: "bool" }], raw);
    return allowed ? "ALLOWED" : "DENIED";
  } catch {
    return "UNKNOWN";
  }
}

/**
 * Accepts a 20-byte hex account and rejects a Hedera-native id.
 *
 * Inputs:
 *   value - Record text.
 *
 * Returns:
 *   The lowercase address, or null when the text is not an EVM address.
 *
 * Errors: None.
 */
function evmAddress(value: string): Address | null {
  try { return parseAddress(value); } catch { return null; }
}

/**
 * Detects a Hedera shard.realm.num account id.
 *
 * Inputs:
 *   value - Record text.
 *
 * Returns:
 *   True when the text is a native Hedera id rather than an EVM address.
 *
 * Errors: None.
 */
function isHederaNative(value: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(value.trim());
}

/**
 * Rejects empty values and zero or sample addresses.
 *
 * Inputs:
 *   value - Proposed text value.
 *
 * Returns:
 *   True when the value must not be written.
 *
 * Errors: None.
 */
function isPlaceholder(value: string): boolean {
  const text = value.trim().toLowerCase();
  return text.length === 0 || text === ZERO || text.includes("placeholder") || text.startsWith("0x") && /^0x0+$/.test(text);
}

/**
 * Parses a non-negative integer from binding JSON.
 *
 * Inputs:
 *   value - A decimal string or integer.
 *
 * Returns:
 *   The bigint, or null when the text is not a canonical integer.
 *
 * Errors: None.
 */
function decimal(value: unknown): bigint | null {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return null;
  return BigInt(value);
}

/**
 * Label id used by the ENSv2 registry.
 *
 * Inputs:
 *   label - One DNS label, without dots.
 *
 * Returns:
 *   keccak256 of the label as an integer.
 *
 * Errors: None.
 */
function labelId(label: string): bigint {
  return BigInt(keccak256(toBytes(label)));
}

/**
 * Builds an empty record set.
 *
 * Inputs: none.
 *
 * Returns:
 *   Every identity key mapped to an empty string.
 *
 * Errors: None.
 */
function blankRecords(): IdentityRecords {
  return {
    description: "",
    url: "",
    "payblo.strategy": "",
    "payblo.capabilities": "",
    "payblo.status": "",
    "payblo.assets": "",
    "payblo.account": "",
    "payblo.registry": "",
    "payblo.binding": "",
  };
}
