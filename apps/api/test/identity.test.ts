import assert from "node:assert/strict";
import { test } from "node:test";
import { createLockedOrder, type Address, type Bytes32, type ExecutionPolicy } from "@payblo/shared";
import { privateKeyToAccount } from "viem/accounts";
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  toBytes,
  type Hex,
} from "viem";
import { ALPHA, agentState, createSettler, settlerNamehash, type QuoteRequest } from "../src/agents/settler.ts";
import { assertLiveAdmission, runAuction } from "../src/agents/coordinator.ts";
import {
  BINDING_PURPOSE,
  BINDING_VERSION,
  ENS_CHAIN_ID,
  ETH_REGISTRY,
  HEDERA_CHAIN_ID,
  NO_EXPIRY,
  ENSV2_RESOLVER,
  prepareRecordPlan,
  resolveIdentity,
  type EthCall,
} from "../src/agents/identity.ts";

const NOW = 1_700_000_000n;
const PARENT_EXPIRY = NOW + 10_000n;
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const ACCOUNT = privateKeyToAccount(KEY).address;
const REGISTRY = "0x0000000000000000000000000000000000000b11" as Address;
const SUB = "0x0000000000000000000000000000000000000d11" as Address;
const RESOLVER = "0x0000000000000000000000000000000000000e11" as Address;
const OWNER = "0x0000000000000000000000000000000000000f11" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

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
const rolesAbi = [
  { type: "function", name: "hasRoles", stateMutability: "view", inputs: [{ name: "resource", type: "uint256" }, { name: "roles", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const SELECTOR = {
  resolver: encodeFunctionData({ abi: registryAbi, functionName: "getResolver", args: ["alpha"] }).slice(0, 10),
  sub: encodeFunctionData({ abi: registryAbi, functionName: "getSubregistry", args: ["payblo"] }).slice(0, 10),
  owner: encodeFunctionData({ abi: registryAbi, functionName: "findOwner", args: ["alpha"] }).slice(0, 10),
  expiry: encodeFunctionData({ abi: registryAbi, functionName: "getExpiry", args: [0n] }).slice(0, 10),
  resolve: encodeFunctionData({ abi: resolveAbi, functionName: "resolve", args: ["0x00", "0x"] }).slice(0, 10),
  roles: encodeFunctionData({ abi: rolesAbi, functionName: "hasRoles", args: [0n, 1n, ZERO] }).slice(0, 10),
};

/**
 * Builds a view-call stub for the registry and universal resolver.
 *
 * Inputs:
 *   texts - Text records returned by resolve.
 *   parentExpiry - payblo.eth expiry.
 *   fail - When true, every call throws.
 *
 * Returns:
 *   An EthCall that does not touch the network.
 *
 * Errors: None. An unknown call returns empty calldata and the reader records RPC_FAILURE.
 */
function scripted(texts: Record<string, string>, parentExpiry = PARENT_EXPIRY, fail = false): EthCall {
  return async (to, data) => {
    if (fail) throw new Error("rpc down");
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
      const [, key] = decodeAbiParameters([{ type: "bytes32" }, { type: "string" }], `0x${inner.slice(10)}` as Hex);
      const text = texts[key] ?? "";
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
 *   signerKey - Private key. A different key produces an invalid binding.
 *
 * Returns:
 *   The payblo.binding JSON text.
 *
 * Errors: None.
 */
async function bindingText(account: Address, expiry: bigint, signerKey: `0x${string}` = KEY): Promise<string> {
  const signature = await privateKeyToAccount(signerKey).signTypedData({
    domain: { name: "Payblo", version: "1", chainId: HEDERA_CHAIN_ID, verifyingContract: REGISTRY },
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
      registry: REGISTRY,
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
    registry: REGISTRY,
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
async function validTexts(account: Address = ACCOUNT, expiry = NOW + 1_000n): Promise<Record<string, string>> {
  return {
    description: "Alpha settler",
    url: "https://payblo.example/alpha",
    "payblo.strategy": "ALPHA",
    "payblo.capabilities": "usdc-inr",
    "payblo.status": "active",
    "payblo.assets": "usdc",
    "payblo.account": account,
    "payblo.registry": REGISTRY,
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

test("a signed binding admits the registered settler", async () => {
  const identity = await resolveIdentity(ALPHA.ensName, scripted(await validTexts()), NOW);
  assert.deepEqual(identity.reasons, []);
  assert.equal(identity.ensNamehash, settlerNamehash(ALPHA.ensName));
  assert.equal(identity.records.description, "Alpha settler");
});

test("an invalid binding signature is rejected", async () => {
  const texts = await validTexts();
  texts["payblo.binding"] = await bindingText(ACCOUNT, NOW + 1_000n, "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const identity = await resolveIdentity(ALPHA.ensName, scripted(texts), NOW);
  assert.ok(identity.reasons.includes("INVALID_BINDING"));
});

test("missing account and binding records are rejected", async () => {
  const identity = await resolveIdentity(ALPHA.ensName, scripted({ description: "only a description" }), NOW);
  assert.ok(identity.reasons.includes("MISSING_RECORD"));
});

test("a binding for a different settlement account is rejected", async () => {
  const other = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d").address;
  const texts = await validTexts(ACCOUNT);
  texts["payblo.account"] = other;
  const identity = await resolveIdentity(ALPHA.ensName, scripted(texts), NOW);
  assert.ok(identity.reasons.includes("RECORD_MISMATCH") || identity.reasons.includes("INVALID_BINDING"));
});

test("a Hedera-native account id is not treated as an EVM address", async () => {
  const texts = await validTexts();
  texts["payblo.account"] = "0.0.1234";
  const identity = await resolveIdentity(ALPHA.ensName, scripted(texts), NOW);
  assert.ok(identity.reasons.includes("HEDERA_NATIVE_ACCOUNT"));
});

test("an expired parent name is rejected", async () => {
  const identity = await resolveIdentity(ALPHA.ensName, scripted(await validTexts(), NOW - 1n), NOW);
  assert.ok(identity.reasons.includes("EXPIRED"));
});

test("an RPC failure does not become a successful identity", async () => {
  const identity = await resolveIdentity(ALPHA.ensName, scripted({}, PARENT_EXPIRY, true), NOW);
  assert.ok(identity.reasons.includes("RPC_FAILURE"));
});

test("the ENSv2 resolver distinguishes an absent route from transport failure", async () => {
  const good = scripted(await validTexts());
  const missing = await resolveIdentity("ALPHA.payblo.eth", (to, data) => {
    if (to.toLowerCase() === ENSV2_RESOLVER.toLowerCase()) {
      const revert = "0x77209fe8" + encodeAbiParameters([{ type: "bytes" }], ["0x00"]).slice(2);
      throw Object.assign(new Error("RPC call reverted"), { code: 3, data: revert });
    }
    return good(to, data);
  }, NOW);
  assert.deepEqual(missing.reasons, ["NO_RESOLVER"]);
});

test("valid signed texts from a different on-chain resolver cannot admit an identity", async () => {
  const good = scripted(await validTexts());
  const result = await resolveIdentity(ALPHA.ensName, async (to, data) => {
    const raw = await good(to, data);
    if (to.toLowerCase() !== ENSV2_RESOLVER.toLowerCase()) return raw;
    return encodeAbiParameters([{ type: "bytes" }, { type: "address" }], [
      decodeAbiParameters([{ type: "bytes" }, { type: "address" }], raw)[0], ACCOUNT,
    ]);
  }, NOW);
  assert.deepEqual(result.reasons, ["RESOLVER_MISMATCH"]);
});

test("live auction admission accepts a verified identity and rejects an inactive registry row", async () => {
  const admitted = await auction("INJECTED", true);
  assert.equal(admitted.liveAdmission, "VERIFIED");
  assert.equal(admitted.selectionMode, "DETERMINISTIC");
  assertLiveAdmission(admitted.liveAdmission);

  const inactive = await auction("INJECTED", false);
  assert.equal(inactive.liveAdmission, "REJECTED");
  assert.ok(inactive.rank.rejected.some((item) => item.reasons.includes("REGISTRY_INACTIVE")));
  assert.throws(() => assertLiveAdmission(inactive.liveAdmission));
});

test("a simulated registry cannot authorize live execution", async () => {
  const decision = await auction("SIMULATED", true);
  assert.equal(decision.liveAdmission, "SIMULATED");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.throws(() => assertLiveAdmission(decision.liveAdmission));
});

test("the record plan keeps agent bundles distinct and refuses placeholder addresses", async () => {
  const plan = await prepareRecordPlan({
    call: scripted({}),
    writer: ACCOUNT,
    bundles: [
      { ensName: ALPHA.ensName, records: { "payblo.account": ZERO, description: "Alpha settler" } },
      { ensName: "beta.payblo.eth", records: { "payblo.account": ACCOUNT, description: "Beta settler" } },
    ],
  });
  assert.equal(plan.ready, false);
  assert.ok(plan.reasons.includes("MISSING_HEDERA_ACCOUNT"));
  assert.equal(plan.bundles.length, 2);
  assert.equal(plan.bundles[0]?.calls.some((call) => call.key === "payblo.account"), false);
  assert.equal(plan.bundles[1]?.calls.some((call) => call.key === "payblo.account"), true);
  assert.notEqual(plan.bundles[0]?.ensName, plan.bundles[1]?.ensName);
  assert.equal(plan.bundles.every((bundle) => bundle.calls.every((call) => call.data.includes("00"))), true);
});

/**
 * Runs one Alpha auction with an injected identity gate.
 *
 * Inputs:
 *   source - Whether the registry reader is live or simulated.
 *   active - Registry membership flag.
 *
 * Returns:
 *   The auction decision.
 *
 * Errors: None.
 */
async function auction(source: "INJECTED" | "SIMULATED", active: boolean) {
  const asset = "0x0000000000000000000000000000000000000a11" as Address;
  const order = createLockedOrder(`0x${"11".repeat(32)}`, {
    intentId: `0x${"22".repeat(32)}`,
    owner: "0x0000000000000000000000000000000000000c01" as Address,
    recipientCommitment: `0x${"33".repeat(32)}`,
    settlementAsset: asset,
    maxDebitUsdc: 110_000_000n,
    maxFeeUsdc: 5_000_000n,
    minInrPaise: 100_000n,
    riskPreference: "AGGRESSIVE",
    deadline: NOW + 86_400n,
  });
  const request: QuoteRequest = {
    order,
    requestedDebitUsdc: 100_000_000n,
    fx: { paiseNumerator: 8_350n, usdcDenominator: 1_000_000n, observedAt: NOW, maxAgeSeconds: 3_600n },
    providerCostUsdc: 0n,
    operatingCostUsdc: 0n,
    riskBps: 200n,
    now: NOW,
  };
  const policy: ExecutionPolicy = {
    maxOrderAmount: 200_000_000n,
    maxDailySpend: 1_000_000_000n,
    maxFee: 5_000_000n,
    maxSlippageBps: 10_000n,
    allowedAssets: [asset],
    allowedChains: [HEDERA_CHAIN_ID],
    expiry: NOW + 86_400n,
  };
  const agent = createSettler(ALPHA, agentState({
    agentId: keccak256(toBytes("ALPHA")) as Bytes32,
    ensNamehash: settlerNamehash(ALPHA.ensName),
    account: ACCOUNT,
    totalBond: 200_000_000n,
    reservedBond: 0n,
    reportedFiatLiquidity: 50_000_000n,
    outstandingExposure: 0n,
    availability: "ACTIVE",
    strategyId: "ALPHA",
    minMarginBps: ALPHA.minMarginBps,
  }));
  return runAuction({
    order,
    agents: [agent],
    signers: new Map([[ACCOUNT.toLowerCase(), (quote, domain) => privateKeyToAccount(KEY).signTypedData({
      domain: { name: "Payblo", version: "1", chainId: domain.chainId, verifyingContract: domain.verifyingContract },
      types: { Quote: [
        { name: "orderId", type: "bytes32" }, { name: "attempt", type: "uint256" }, { name: "settler", type: "address" },
        { name: "recipientCommitment", type: "bytes32" }, { name: "settlementAsset", type: "address" },
        { name: "principalUsdc", type: "uint256" }, { name: "feeUsdc", type: "uint256" }, { name: "amountInrPaise", type: "uint256" },
        { name: "expiry", type: "uint256" }, { name: "nonce", type: "uint256" },
      ] },
      primaryType: "Quote",
      message: quote,
    })]]),
    request,
    policy,
    domain: { chainId: HEDERA_CHAIN_ID, verifyingContract: "0x0000000000000000000000000000000000000b01" },
    deadlineMs: 1_000,
    latencyPaisePerMs: 0n,
    identity: {
      call: scripted(await validTexts()),
      readRegistry: async () => ({
        source,
        agents: new Map([[ACCOUNT.toLowerCase(), { active, ensNamehash: settlerNamehash(ALPHA.ensName), availableBond: 200_000_000n }]]),
      }),
    },
  });
}
