import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { privateKeyToAddress } from "viem/accounts";
import {
  AttestationStatus,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type PayoutAttestation,
  ProtocolError,
} from "@payblo/shared";
import { signAttestation } from "../src/attestor.ts";
import { buildRecordTerminalFailureCall, buildReleaseAfterSuccessCall } from "../src/chain/vault.ts";

const VAULT = `0x${"44".repeat(20)}` as Address;
const SETTLER = `0x${"66".repeat(20)}` as Address;
const COMMITMENT = `0x${"22".repeat(32)}` as Bytes32;
const ASSET = `0x${"88".repeat(20)}` as Address;
const ORDER_ID = `0x${"11".repeat(32)}` as Bytes32;
const PROVIDER_REF = `0x${"33".repeat(32)}` as Bytes32;

const ATTESTOR_KEY = `0x${"bb".repeat(32)}` as `0x${string}`;
const OTHER_KEY = `0x${"cc".repeat(32)}` as `0x${string}`;

const DOMAIN: Eip712Domain = { chainId: 296n, verifyingContract: VAULT };

const ATTESTATION: PayoutAttestation = {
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
};

describe("signAttestation", () => {
  it("produces a signature releaseAfterSuccess accepts from the configured attestor", async () => {
    const signature = await signAttestation(ATTESTOR_KEY, DOMAIN, ATTESTATION);
    const attestorAddress = privateKeyToAddress(ATTESTOR_KEY) as Address;

    const call = await buildReleaseAfterSuccessCall(DOMAIN, ATTESTATION, signature, attestorAddress);
    assert.equal(call.functionName, "releaseAfterSuccess");
  });

  it("produces a signature recordTerminalFailure accepts for a FINAL_FAILURE attestation", async () => {
    const attestation: PayoutAttestation = { ...ATTESTATION, status: AttestationStatus.FINAL_FAILURE };
    const signature = await signAttestation(ATTESTOR_KEY, DOMAIN, attestation);
    const attestorAddress = privateKeyToAddress(ATTESTOR_KEY) as Address;

    const call = await buildRecordTerminalFailureCall(DOMAIN, attestation, signature, attestorAddress);
    assert.equal(call.functionName, "recordTerminalFailure");
  });

  it("is rejected when the configured attestor does not match the signing key", async () => {
    const signature = await signAttestation(ATTESTOR_KEY, DOMAIN, ATTESTATION);
    const wrongAttestor = privateKeyToAddress(OTHER_KEY) as Address;

    await assert.rejects(
      () => buildReleaseAfterSuccessCall(DOMAIN, ATTESTATION, signature, wrongAttestor),
      ProtocolError,
    );
  });

  it("is rejected when the signature was made over a different attestation", async () => {
    const signature = await signAttestation(ATTESTOR_KEY, DOMAIN, ATTESTATION);
    const attestorAddress = privateKeyToAddress(ATTESTOR_KEY) as Address;
    const tampered: PayoutAttestation = { ...ATTESTATION, amountInrPaise: ATTESTATION.amountInrPaise + 1n };

    await assert.rejects(
      () => buildReleaseAfterSuccessCall(DOMAIN, tampered, signature, attestorAddress),
      ProtocolError,
    );
  });
});
