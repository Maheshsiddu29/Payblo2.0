import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { decodeFunctionData } from "viem";
import type { PublicClient } from "viem";
import { sign } from "viem/accounts";
import {
  AttestationStatus,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type PayoutAttestation,
  type Quote,
  ProtocolError,
  hashAttestation,
  hashQuote,
} from "@payblo/shared";
import {
  REGISTRY_READ_ABI,
  VAULT_READ_ABI,
  VAULT_WRITE_ABI,
  buildAssignQuoteCall,
  buildMarkPaymentInitiatedCall,
  buildMarkReconcilingCall,
  buildRecordTerminalFailureCall,
  buildReleaseAfterSuccessCall,
  readOrder,
  assertSettlementToken,
  readSettlerBond,
} from "../src/chain/vault.ts";

const VAULT = `0x${"44".repeat(20)}` as Address;
const REGISTRY = `0x${"55".repeat(20)}` as Address;
const SETTLER = `0x${"66".repeat(20)}` as Address;
const OWNER = `0x${"77".repeat(20)}` as Address;
const ASSET = `0x${"88".repeat(20)}` as Address;
const ORDER_ID = `0x${"11".repeat(32)}` as Bytes32;
const COMMITMENT = `0x${"22".repeat(32)}` as Bytes32;
const PROVIDER_REF = `0x${"33".repeat(32)}` as Bytes32;

const SETTLER_KEY = `0x${"aa".repeat(32)}` as `0x${string}`;
const ATTESTOR_KEY = `0x${"bb".repeat(32)}` as `0x${string}`;

const DOMAIN: Eip712Domain = { chainId: 296n, verifyingContract: VAULT };

/**
 * Builds a valid Quote, signed by SETTLER_KEY's address.
 *
 * Inputs:
 *   overrides - Fields to replace before signing.
 *
 * Returns:
 *   quote - The quote, with settler matching SETTLER_KEY.
 *   signature - A real secp256k1 signature over its EIP-712 digest.
 *
 * Errors: None.
 */
async function signedQuote(
  overrides: Partial<Quote> = {},
): Promise<{ quote: Quote; signature: `0x${string}` }> {
  const { privateKeyToAddress } = await import("viem/accounts");
  const quote: Quote = {
    orderId: ORDER_ID,
    attempt: 1n,
    settler: privateKeyToAddress(SETTLER_KEY) as Address,
    recipientCommitment: COMMITMENT,
    settlementAsset: ASSET,
    principalUsdc: 1_000_000n,
    feeUsdc: 10_000n,
    amountInrPaise: 8_000_000n,
    expiry: 9_999_999_999n,
    nonce: 1n,
    ...overrides,
  };
  const digest = hashQuote(DOMAIN, quote);
  const signature = await sign({ hash: digest, privateKey: SETTLER_KEY, to: "hex" });
  return { quote, signature };
}

/**
 * Builds a valid PayoutAttestation, signed by ATTESTOR_KEY's address.
 *
 * Inputs:
 *   overrides - Fields to replace before signing.
 *
 * Returns:
 *   attestation - The attestation.
 *   signature - A real secp256k1 signature over its EIP-712 digest.
 *   attestor - Address the signature recovers to.
 *
 * Errors: None.
 */
async function signedAttestation(overrides: Partial<PayoutAttestation> = {}): Promise<{
  attestation: PayoutAttestation;
  signature: `0x${string}`;
  attestor: Address;
}> {
  const { privateKeyToAddress } = await import("viem/accounts");
  const attestation: PayoutAttestation = {
    orderId: ORDER_ID,
    attempt: 1n,
    settler: SETTLER,
    recipientCommitment: COMMITMENT,
    settlementAsset: ASSET,
    principalUsdc: 1_000_000n,
    feeUsdc: 10_000n,
    amountInrPaise: 8_000_000n,
    providerRefHash: PROVIDER_REF,
    status: AttestationStatus.SUCCESS,
    timestamp: 1_700_000_000n,
    ...overrides,
  };
  const digest = hashAttestation(DOMAIN, attestation);
  const signature = await sign({ hash: digest, privateKey: ATTESTOR_KEY, to: "hex" });
  return { attestation, signature, attestor: privateKeyToAddress(ATTESTOR_KEY) as Address };
}

describe("assignQuote call building", () => {
  it("builds a call when the signature recovers to the quote's settler", async () => {
    const { quote, signature } = await signedQuote();
    const call = await buildAssignQuoteCall(DOMAIN, quote, signature);
    assert.equal(call.to, VAULT);
    assert.equal(call.functionName, "assignQuote");

    const decoded = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: call.data });
    assert.equal(decoded.functionName, "assignQuote");
    const [decodedQuote, decodedSignature] = decoded.args as [Quote, `0x${string}`];
    assert.equal(decodedQuote.orderId, quote.orderId);
    assert.equal(decodedQuote.settler, quote.settler);
    assert.equal(decodedQuote.principalUsdc, quote.principalUsdc);
    assert.equal(decodedSignature, signature);
  });

  it("rejects a signature that does not recover to the claimed settler", async () => {
    const { quote } = await signedQuote();
    const wrongSignerQuote = await signedQuote({ settler: OWNER });
    await assert.rejects(
      () => buildAssignQuoteCall(DOMAIN, quote, wrongSignerQuote.signature),
      ProtocolError,
    );
  });

  it("rejects a quote field changed after signing", async () => {
    const { quote, signature } = await signedQuote();
    const tampered: Quote = { ...quote, principalUsdc: quote.principalUsdc + 1n };
    await assert.rejects(() => buildAssignQuoteCall(DOMAIN, tampered, signature), ProtocolError);
  });
});

describe("plain vault calls", () => {
  it("builds markPaymentInitiated with the exact arguments given", () => {
    const call = buildMarkPaymentInitiatedCall(VAULT, ORDER_ID, 1n, PROVIDER_REF);
    assert.equal(call.to, VAULT);
    const decoded = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: call.data });
    assert.deepEqual(decoded.args, [ORDER_ID, 1n, PROVIDER_REF]);
  });

  it("builds markReconciling with the given order id", () => {
    const call = buildMarkReconcilingCall(VAULT, ORDER_ID);
    const decoded = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: call.data });
    assert.deepEqual(decoded.args, [ORDER_ID]);
  });

  it("rejects a malformed vault address", () => {
    assert.throws(
      () => buildMarkReconcilingCall("not-an-address" as Address, ORDER_ID),
      ProtocolError,
    );
  });
});

describe("attestation call building", () => {
  it("builds releaseAfterSuccess when the attestor's signature is valid", async () => {
    const { attestation, signature, attestor } = await signedAttestation();
    const call = await buildReleaseAfterSuccessCall(DOMAIN, attestation, signature, attestor);
    assert.equal(call.functionName, "releaseAfterSuccess");
    const decoded = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: call.data });
    assert.equal(decoded.functionName, "releaseAfterSuccess");
    const [decodedAttestation] = decoded.args as unknown as [PayoutAttestation, `0x${string}`];
    assert.equal(decodedAttestation.orderId, attestation.orderId);
  });

  it("builds recordTerminalFailure for a FINAL_FAILURE attestation", async () => {
    const { attestation, signature, attestor } = await signedAttestation({
      status: AttestationStatus.FINAL_FAILURE,
    });
    const call = await buildRecordTerminalFailureCall(DOMAIN, attestation, signature, attestor);
    assert.equal(call.functionName, "recordTerminalFailure");
  });

  it("rejects releaseAfterSuccess when the status is FINAL_FAILURE", async () => {
    const { attestation, signature, attestor } = await signedAttestation({
      status: AttestationStatus.FINAL_FAILURE,
    });
    await assert.rejects(
      () => buildReleaseAfterSuccessCall(DOMAIN, attestation, signature, attestor),
      ProtocolError,
    );
  });

  it("rejects an attestation whose signer is not the configured attestor", async () => {
    const { attestation, signature } = await signedAttestation();
    await assert.rejects(
      () => buildReleaseAfterSuccessCall(DOMAIN, attestation, signature, OWNER),
      ProtocolError,
    );
  });

  it("rejects an attestation the named settler signed itself", async () => {
    const { privateKeyToAddress } = await import("viem/accounts");
    const selfSettler = privateKeyToAddress(ATTESTOR_KEY) as Address;
    const { attestation, signature, attestor } = await signedAttestation({
      settler: selfSettler,
    });
    await assert.rejects(
      () => buildReleaseAfterSuccessCall(DOMAIN, attestation, signature, attestor),
      ProtocolError,
    );
  });
});

describe("readOrder", () => {
  /** A minimal stub satisfying only the one method readOrder calls. */
  function stubClient(result: Record<string, unknown>): PublicClient {
    return {
      readContract: async () => result,
    } as unknown as PublicClient;
  }

  it("maps a returned order, including its numeric state", async () => {
    const client = stubClient({
      owner: OWNER,
      recipientCommitment: COMMITMENT,
      maxDebitUsdc: 1_010_000n,
      maxFeeUsdc: 10_000n,
      minInrPaise: 8_000_000n,
      deadline: 9_999_999_999n,
      state: 2,
      attempt: 1n,
      settler: SETTLER,
      providerRefHash: PROVIDER_REF,
      quoteExpiry: 9_999_999_998n,
      failureVerified: false,
    });
    const order = await readOrder(client, VAULT, ORDER_ID);
    assert.equal(order.owner, OWNER);
    assert.equal(order.state, "PAYING");
    assert.equal(order.maxDebitUsdc, 1_010_000n);
    assert.equal(order.failureVerified, false);
  });

  it("rejects a state code the shared OrderState does not define", async () => {
    const client = stubClient({
      owner: OWNER,
      recipientCommitment: COMMITMENT,
      maxDebitUsdc: 0n,
      maxFeeUsdc: 0n,
      minInrPaise: 0n,
      deadline: 0n,
      state: 99,
      attempt: 0n,
      settler: OWNER,
      providerRefHash: PROVIDER_REF,
      quoteExpiry: 0n,
      failureVerified: false,
    });
    await assert.rejects(() => readOrder(client, VAULT, ORDER_ID), ProtocolError);
  });
});

describe("readSettlerBond", () => {
  it("reads total, reserved, available, active, and registered together", async () => {
    const byFunction: Record<string, unknown> = {
      totalBondOf: 5_000_000n,
      reservedBondOf: 1_000_000n,
      availableBond: 4_000_000n,
      isActive: true,
      isRegistered: true,
    };
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => byFunction[functionName],
    } as unknown as PublicClient;

    const bond = await readSettlerBond(client, REGISTRY, SETTLER);
    assert.deepEqual(bond, {
      totalBondUsdc: 5_000_000n,
      reservedBondUsdc: 1_000_000n,
      availableBondUsdc: 4_000_000n,
      active: true,
      registered: true,
    });
  });
});

const vaultArtifactPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "contracts",
  "out",
  "SettlementVault.sol",
  "SettlementVault.json",
);
const registryArtifactPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "contracts",
  "out",
  "SettlerRegistry.sol",
  "SettlerRegistry.json",
);

type AbiParam = { name: string; type: string; components?: readonly AbiParam[] };
type AbiFunctionEntry = {
  type: string;
  name?: string;
  inputs?: readonly AbiParam[];
  outputs?: readonly AbiParam[];
};

/**
 * Asserts one hand-written ABI function entry matches the compiled contract's
 * entry of the same name, field by field including nested tuple components.
 *
 * Inputs:
 *   mine - This module's ABI entry.
 *   contractFunctions - Compiled contract functions, by name.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a name, type, or component disagrees.
 */
function assertFunctionMatches(
  mine: AbiFunctionEntry,
  contractFunctions: Map<string, AbiFunctionEntry>,
): void {
  const theirs = contractFunctions.get(mine.name ?? "");
  assert.ok(theirs !== undefined, `${mine.name} is not a function on the compiled contract`);
  assertParamsMatch(mine.inputs ?? [], theirs.inputs ?? [], `${mine.name} inputs`);
  assertParamsMatch(mine.outputs ?? [], theirs.outputs ?? [], `${mine.name} outputs`);
}

/**
 * Asserts two parameter lists agree on name, type, and tuple components.
 *
 * Inputs:
 *   mine - This module's parameters.
 *   theirs - The compiled contract's parameters.
 *   label - Prefix for assertion messages.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a name, type, or nested component disagrees.
 */
function assertParamsMatch(
  mine: readonly AbiParam[],
  theirs: readonly AbiParam[],
  label: string,
): void {
  assert.equal(mine.length, theirs.length, `${label} count`);
  for (const [index, param] of mine.entries()) {
    const other = theirs[index]!;
    assert.equal(other.name, param.name, `${label}[${index}] name`);
    assert.equal(other.type, param.type, `${label}[${index}] type`);
    if (param.components !== undefined) {
      assertParamsMatch(param.components, other.components ?? [], `${label}[${index}].components`);
    }
  }
}

describe(
  "vault.ts ABIs match the compiled contracts",
  {
    skip:
      existsSync(vaultArtifactPath) && existsSync(registryArtifactPath)
        ? false
        : "contracts/out is absent; run `forge build` to check these ABIs",
  },
  () => {
    const vaultArtifact = JSON.parse(readFileSync(vaultArtifactPath, "utf8")) as {
      abi: AbiFunctionEntry[];
    };
    const registryArtifact = JSON.parse(readFileSync(registryArtifactPath, "utf8")) as {
      abi: AbiFunctionEntry[];
    };
    const vaultFunctions = new Map<string, AbiFunctionEntry>();
    for (const entry of vaultArtifact.abi) {
      if (entry.type === "function" && entry.name !== undefined) {
        vaultFunctions.set(entry.name, entry);
      }
    }
    const registryFunctions = new Map<string, AbiFunctionEntry>();
    for (const entry of registryArtifact.abi) {
      if (entry.type === "function" && entry.name !== undefined) {
        registryFunctions.set(entry.name, entry);
      }
    }

    it("declares getOrder with the contract's exact field order", () => {
      assertFunctionMatches(VAULT_READ_ABI[0], vaultFunctions);
    });

    it("declares the immutable settlementToken getter exactly", () => {
      assertFunctionMatches(VAULT_READ_ABI[1], vaultFunctions);
    });

    it("declares every write function with the contract's exact arguments", () => {
      for (const entry of VAULT_WRITE_ABI) {
        assertFunctionMatches(entry, vaultFunctions);
      }
    });

    it("declares every registry read with the contract's exact arguments", () => {
      for (const entry of REGISTRY_READ_ABI) {
        assertFunctionMatches(entry, registryFunctions);
      }
    });
  },
);

const paybloTypesPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "contracts",
  "src",
  "PaybloTypes.sol",
);

describe(
  "OrderState code mapping matches the Solidity enum order",
  {
    skip: existsSync(paybloTypesPath)
      ? false
      : "contracts/src/PaybloTypes.sol is absent; cannot check the enum order",
  },
  () => {
    it("lists LOCKED..CANCELLED in the order PaybloTypes.sol declares them", async () => {
      const source = readFileSync(paybloTypesPath, "utf8");
      const match = /enum OrderState\s*{([^}]*)}/.exec(source);
      assert.ok(match !== null, "enum OrderState was not found in PaybloTypes.sol");
      const declared = match[1]!
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);

      for (const [code, name] of declared.entries()) {
        const order = await readOrder(
          {
            readContract: async () => ({
              owner: OWNER,
              recipientCommitment: COMMITMENT,
              maxDebitUsdc: 0n,
              maxFeeUsdc: 0n,
              minInrPaise: 0n,
              deadline: 0n,
              state: code,
              attempt: 0n,
              settler: OWNER,
              providerRefHash: PROVIDER_REF,
              quoteExpiry: 0n,
              failureVerified: false,
            }),
          } as unknown as PublicClient,
          VAULT,
          ORDER_ID,
        );
        assert.equal(order.state, name, `code ${code} should map to ${name}`);
      }
    });
  },
);

describe("vault settlement token validation", () => {
  it("accepts the configured token and rejects a mismatch", async () => {
    const client = { readContract: async () => ASSET } as unknown as PublicClient;
    await assertSettlementToken(client, VAULT, ASSET);
    await assert.rejects(() => assertSettlementToken(client, VAULT, SETTLER), /does not match configuration/);
  });
});
