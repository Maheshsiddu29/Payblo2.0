import { encodeFunctionData, recoverAddress } from "viem";
import type { PublicClient } from "viem";
import {
  ATTESTATION_STATUS_CODE,
  AttestationStatus,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type OrderState,
  type PayoutAttestation,
  type Quote,
  type Signature,
  OrderState as OrderStateValues,
  ProtocolCode,
  ProtocolError,
  hashAttestation,
  hashQuote,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";

/**
 * Read and write calls against a deployed SettlementVault and SettlerRegistry.
 *
 * This file never holds a private key and never sends a transaction. Every
 * write function returns an unsigned call plan (to, data), the same shape
 * EX05's dex adapters use: whoever holds the coordinator or attestor key
 * decides whether and when to send it. The one check this layer owns and
 * nothing else can is verifying that a quote or attestation's signature
 * actually covers the exact struct about to be encoded, so a caller cannot
 * have this adapter build a call around a (data, signature) pair that do
 * not agree. The contract re-checks the same signature on chain; this check
 * only avoids spending gas on a call already certain to revert.
 *
 * Field order and types below are copied from contracts/out, not
 * hand-derived, and apps/api/test/vault.test.ts asserts they still match the
 * compiled contract.
 */

/** ABI for SettlementVault order and immutable settlement-token reads. */
export const VAULT_READ_ABI = [
  {
    type: "function",
    name: "getOrder",
    stateMutability: "view",
    inputs: [{ name: "orderId", type: "bytes32" }],
    outputs: [
      {
        name: "order",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "recipientCommitment", type: "bytes32" },
          { name: "maxDebitUsdc", type: "uint256" },
          { name: "maxFeeUsdc", type: "uint256" },
          { name: "minInrPaise", type: "uint256" },
          { name: "deadline", type: "uint256" },
          { name: "state", type: "uint8" },
          { name: "attempt", type: "uint256" },
          { name: "settler", type: "address" },
          { name: "providerRefHash", type: "bytes32" },
          { name: "quoteExpiry", type: "uint256" },
          { name: "failureVerified", type: "bool" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "settlementToken",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

/** ABI for the five SettlementVault writes EX02 relays. */
export const VAULT_WRITE_ABI = [
  {
    type: "function",
    name: "assignQuote",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "quote",
        type: "tuple",
        components: [
          { name: "orderId", type: "bytes32" },
          { name: "attempt", type: "uint256" },
          { name: "settler", type: "address" },
          { name: "recipientCommitment", type: "bytes32" },
          { name: "settlementAsset", type: "address" },
          { name: "principalUsdc", type: "uint256" },
          { name: "feeUsdc", type: "uint256" },
          { name: "amountInrPaise", type: "uint256" },
          { name: "expiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "markPaymentInitiated",
    stateMutability: "nonpayable",
    inputs: [
      { name: "orderId", type: "bytes32" },
      { name: "attempt", type: "uint256" },
      { name: "providerRefHash", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "markReconciling",
    stateMutability: "nonpayable",
    inputs: [{ name: "orderId", type: "bytes32" }],
    outputs: [],
  },
  {
    type: "function",
    name: "releaseAfterSuccess",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "attestation",
        type: "tuple",
        components: [
          { name: "orderId", type: "bytes32" },
          { name: "attempt", type: "uint256" },
          { name: "settler", type: "address" },
          { name: "recipientCommitment", type: "bytes32" },
          { name: "settlementAsset", type: "address" },
          { name: "principalUsdc", type: "uint256" },
          { name: "feeUsdc", type: "uint256" },
          { name: "amountInrPaise", type: "uint256" },
          { name: "providerRefHash", type: "bytes32" },
          { name: "status", type: "uint8" },
          { name: "timestamp", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "recordTerminalFailure",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "attestation",
        type: "tuple",
        components: [
          { name: "orderId", type: "bytes32" },
          { name: "attempt", type: "uint256" },
          { name: "settler", type: "address" },
          { name: "recipientCommitment", type: "bytes32" },
          { name: "settlementAsset", type: "address" },
          { name: "principalUsdc", type: "uint256" },
          { name: "feeUsdc", type: "uint256" },
          { name: "amountInrPaise", type: "uint256" },
          { name: "providerRefHash", type: "bytes32" },
          { name: "status", type: "uint8" },
          { name: "timestamp", type: "uint256" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

/** ABI for the SettlerRegistry reads a bond check needs. */
export const REGISTRY_READ_ABI = [
  {
    type: "function",
    name: "availableBond",
    stateMutability: "view",
    inputs: [{ name: "settler", type: "address" }],
    outputs: [{ name: "available", type: "uint256" }],
  },
  {
    type: "function",
    name: "totalBondOf",
    stateMutability: "view",
    inputs: [{ name: "settler", type: "address" }],
    outputs: [{ name: "total", type: "uint256" }],
  },
  {
    type: "function",
    name: "reservedBondOf",
    stateMutability: "view",
    inputs: [{ name: "settler", type: "address" }],
    outputs: [{ name: "reserved", type: "uint256" }],
  },
  {
    type: "function",
    name: "isActive",
    stateMutability: "view",
    inputs: [{ name: "settler", type: "address" }],
    outputs: [{ name: "active", type: "bool" }],
  },
  {
    type: "function",
    name: "isRegistered",
    stateMutability: "view",
    inputs: [{ name: "settler", type: "address" }],
    outputs: [{ name: "registered", type: "bool" }],
  },
] as const;

/**
 * Order states in the exact order PaybloTypes.OrderState declares them.
 *
 * The contract returns this as a uint8, so the index is the only link back
 * to a name. apps/api/test/vault.test.ts checks this order against the
 * compiled contract's enum.
 */
const ORDER_STATE_BY_CODE: readonly OrderState[] = [
  OrderStateValues.LOCKED,
  OrderStateValues.ASSIGNED,
  OrderStateValues.PAYING,
  OrderStateValues.RECONCILING,
  OrderStateValues.FINAL_FAILED,
  OrderStateValues.SETTLED,
  OrderStateValues.CANCELLED,
];

/**
 * Maps the vault's uint8 order state to the shared OrderState name.
 *
 * Inputs:
 *   code - Value the vault returned.
 *
 * Returns:
 *   The matching OrderState.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the code names no known state, which
 *   means this adapter and the deployed contract disagree.
 */
function mapOrderState(code: number): OrderState {
  const state = ORDER_STATE_BY_CODE[code];
  if (state === undefined) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, `Unknown order state code ${code}`);
  }
  return state;
}

/** An order exactly as SettlementVault.getOrder reports it. */
export type VaultOrder = {
  owner: Address;
  recipientCommitment: Bytes32;
  maxDebitUsdc: bigint;
  maxFeeUsdc: bigint;
  minInrPaise: bigint;
  deadline: bigint;
  state: OrderState;
  attempt: bigint;
  settler: Address;
  providerRefHash: Bytes32;
  quoteExpiry: bigint;
  failureVerified: boolean;
};

/**
 * Reads one order from the vault.
 *
 * Inputs:
 *   client - Chain client, already verified to serve the expected chain.
 *   vaultAddress - Deployed SettlementVault.
 *   orderId - Order to read.
 *
 * Returns:
 *   The order, with its state mapped to the shared OrderState name.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If vaultAddress is malformed.
 *   ProtocolError INVALID_POLICY - If the returned state code is unknown.
 *   Error - If the call reverts, which getOrder does for an unknown orderId.
 */
export async function readOrder(
  client: PublicClient,
  vaultAddress: Address,
  orderId: Bytes32,
): Promise<VaultOrder> {
  const order = await client.readContract({
    address: parseAddress(vaultAddress),
    abi: VAULT_READ_ABI,
    functionName: "getOrder",
    args: [orderId],
  });
  return {
    owner: parseAddress(order.owner as Address),
    recipientCommitment: parseBytes32(order.recipientCommitment as Bytes32),
    maxDebitUsdc: order.maxDebitUsdc,
    maxFeeUsdc: order.maxFeeUsdc,
    minInrPaise: order.minInrPaise,
    deadline: order.deadline,
    state: mapOrderState(Number(order.state)),
    attempt: order.attempt,
    settler: parseAddress(order.settler as Address),
    providerRefHash: parseBytes32(order.providerRefHash as Bytes32),
    quoteExpiry: order.quoteExpiry,
    failureVerified: order.failureVerified,
  };
}

/**
 * Reads the actual immutable settlement token from the configured vault.
 * Inputs:
 *   client - Verified chain client.
 *   vaultAddress - Deployed vault address.
 * Returns:
 *   Normalized settlement token address.
 * Errors:
 *   ProtocolError INVALID_ADDRESS - Malformed address.
 *   Error - Failed RPC or contract read.
 */
export async function readSettlementToken(
  client: PublicClient,
  vaultAddress: Address,
): Promise<Address> {
  return parseAddress(await client.readContract({
    address: parseAddress(vaultAddress),
    abi: VAULT_READ_ABI,
    functionName: "settlementToken",
  }));
}

/**
 * Refuses to use a vault whose immutable token differs from configuration.
 * Inputs:
 *   client - Verified chain client.
 *   vaultAddress - Deployed vault address.
 *   expectedToken - Configured settlement asset.
 * Returns: nothing.
 * Errors:
 *   ProtocolError INVALID_POLICY - Token mismatch.
 *   Error - Failed RPC or contract read.
 */
export async function assertSettlementToken(
  client: PublicClient,
  vaultAddress: Address,
  expectedToken: Address,
): Promise<void> {
  if (await readSettlementToken(client, vaultAddress) !== parseAddress(expectedToken)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Vault settlement token does not match configuration");
  }
}

/** One settler's bond, read from the registry. Not a vault balance. */
export type SettlerBond = {
  totalBondUsdc: bigint;
  reservedBondUsdc: bigint;
  availableBondUsdc: bigint;
  active: boolean;
  registered: boolean;
};

/**
 * Reads one settler's bond standing from the registry.
 *
 * Inputs:
 *   client - Chain client, already verified to serve the expected chain.
 *   registryAddress - Deployed SettlerRegistry.
 *   settler - Account to read.
 *
 * Returns:
 *   Total, reserved and available bond in native token units, plus whether
 *   the settler is active and registered. An unregistered settler reads as
 *   all zero and inactive rather than reverting, matching the registry's own
 *   getters.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If either address is malformed.
 *   Error - If the endpoint could not be reached.
 */
export async function readSettlerBond(
  client: PublicClient,
  registryAddress: Address,
  settler: Address,
): Promise<SettlerBond> {
  const registry = parseAddress(registryAddress);
  const account = parseAddress(settler);
  const [totalBondUsdc, reservedBondUsdc, availableBondUsdc, active, registered] =
    await Promise.all([
      client.readContract({
        address: registry,
        abi: REGISTRY_READ_ABI,
        functionName: "totalBondOf",
        args: [account],
      }),
      client.readContract({
        address: registry,
        abi: REGISTRY_READ_ABI,
        functionName: "reservedBondOf",
        args: [account],
      }),
      client.readContract({
        address: registry,
        abi: REGISTRY_READ_ABI,
        functionName: "availableBond",
        args: [account],
      }),
      client.readContract({
        address: registry,
        abi: REGISTRY_READ_ABI,
        functionName: "isActive",
        args: [account],
      }),
      client.readContract({
        address: registry,
        abi: REGISTRY_READ_ABI,
        functionName: "isRegistered",
        args: [account],
      }),
    ]);
  return { totalBondUsdc, reservedBondUsdc, availableBondUsdc, active, registered };
}

/**
 * An unsigned vault call, ready to send.
 *
 * No key is needed to produce one and none is held here. Whoever holds the
 * coordinator or attestor key decides whether and when `data` is sent to
 * `to`.
 */
export type VaultCall = {
  to: Address;
  data: `0x${string}`;
  functionName: string;
};

/**
 * Recovers who actually signed a digest, for comparison against who the
 * caller claims signed it.
 *
 * Inputs:
 *   digest - EIP-712 digest the signature should cover.
 *   signature - 65-byte signature over that digest.
 *
 * Returns:
 *   The recovered address.
 *
 * Errors:
 *   Error - If the signature is not well-formed.
 */
async function recoverSigner(digest: Bytes32, signature: Signature): Promise<Address> {
  const recovered = await recoverAddress({ hash: digest, signature });
  return parseAddress(recovered as Address);
}

/**
 * Builds the call that assigns a signed quote.
 *
 * Verifies the signature recovers to quote.settler before encoding anything,
 * so this adapter never hands back a call built around a quote nobody
 * actually signed. The contract re-checks the same signature; this check
 * only saves a doomed transaction.
 *
 * Inputs:
 *   domain - chainId and verifyingContract (the deployed vault) the quote was
 *   signed against.
 *   quote - Quote to assign.
 *   signature - 65-byte settler signature over the Quote digest.
 *
 * Returns:
 *   The unsigned call, addressed to domain.verifyingContract.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the signature does not
 *   recover to quote.settler.
 */
export async function buildAssignQuoteCall(
  domain: Eip712Domain,
  quote: Quote,
  signature: Signature,
): Promise<VaultCall> {
  const digest = hashQuote(domain, quote);
  const signer = await recoverSigner(digest, signature);
  // recoverAddress and an externally supplied address do not share one
  // casing convention (checksummed versus lowercase), so the comparison
  // normalizes both through parseAddress rather than trusting either side's
  // casing to already agree.
  if (signer !== parseAddress(quote.settler)) {
    throw new ProtocolError(
      ProtocolCode.UNAUTHORIZED_ATTESTATION,
      `Quote signature recovers to ${signer}, not the claimed settler ${quote.settler}`,
    );
  }
  const data = encodeFunctionData({
    abi: VAULT_WRITE_ABI,
    functionName: "assignQuote",
    args: [quote, signature],
  });
  return { to: domain.verifyingContract, data, functionName: "assignQuote" };
}

/**
 * Builds the call that binds a provider reference and starts a payout.
 *
 * Carries no signature: the contract restricts this to the coordinator by
 * msg.sender, not by a signed field, so there is nothing for this adapter to
 * verify beyond the shapes of its arguments.
 *
 * Inputs:
 *   vaultAddress - Deployed SettlementVault.
 *   orderId - Order whose payment is starting.
 *   attempt - Attempt that was assigned.
 *   providerRefHash - keccak256 of the provider id and its reference.
 *
 * Returns:
 *   The unsigned call.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If vaultAddress is malformed.
 */
export function buildMarkPaymentInitiatedCall(
  vaultAddress: Address,
  orderId: Bytes32,
  attempt: bigint,
  providerRefHash: Bytes32,
): VaultCall {
  const to = parseAddress(vaultAddress);
  const data = encodeFunctionData({
    abi: VAULT_WRITE_ABI,
    functionName: "markPaymentInitiated",
    args: [orderId, attempt, providerRefHash],
  });
  return { to, data, functionName: "markPaymentInitiated" };
}

/**
 * Builds the call that moves PAYING to RECONCILING.
 *
 * Inputs:
 *   vaultAddress - Deployed SettlementVault.
 *   orderId - Order entering reconciliation.
 *
 * Returns:
 *   The unsigned call.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If vaultAddress is malformed.
 */
export function buildMarkReconcilingCall(vaultAddress: Address, orderId: Bytes32): VaultCall {
  const to = parseAddress(vaultAddress);
  const data = encodeFunctionData({
    abi: VAULT_WRITE_ABI,
    functionName: "markReconciling",
    args: [orderId],
  });
  return { to, data, functionName: "markReconciling" };
}

/**
 * Verifies an attestation's signature and status before it is relayed.
 *
 * The contract accepts this transaction from any sender and instead checks
 * that the attestation is signed by its configured attestor, so that is the
 * signer this adapter checks against too — not msg.sender, which the caller
 * does not need to hold the attestor key to set. A signer equal to the named
 * settler is rejected the same way the contract rejects self-attestation.
 *
 * Inputs:
 *   domain - chainId and verifyingContract the attestation was signed
 *   against.
 *   attestation - Attestation being relayed.
 *   signature - 65-byte signature over the attestation digest.
 *   expectedAttestor - The vault's configured attestor address, as the
 *   caller read it, not assumed by this module.
 *   expectedStatus - SUCCESS for releaseAfterSuccess, FINAL_FAILURE for
 *   recordTerminalFailure.
 *
 * Returns: nothing. Throws on any mismatch.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the signer is not
 *   expectedAttestor, or is the settler named in the attestation.
 *   ProtocolError STATUS_UNKNOWN - If attestation.status is not
 *   expectedStatus.
 */
async function verifyAttestation(
  domain: Eip712Domain,
  attestation: PayoutAttestation,
  signature: Signature,
  expectedAttestor: Address,
  expectedStatus: AttestationStatus,
): Promise<void> {
  const digest = hashAttestation(domain, attestation);
  const signer = await recoverSigner(digest, signature);
  // As in buildAssignQuoteCall: normalize through parseAddress before
  // comparing, since recoverAddress and an externally supplied address are
  // not guaranteed to share one casing convention.
  if (signer === parseAddress(attestation.settler)) {
    throw new ProtocolError(
      ProtocolCode.UNAUTHORIZED_ATTESTATION,
      `Attestation signer ${signer} is the settler it attests, which the vault also rejects`,
    );
  }
  if (signer !== parseAddress(expectedAttestor)) {
    throw new ProtocolError(
      ProtocolCode.UNAUTHORIZED_ATTESTATION,
      `Attestation signature recovers to ${signer}, not the configured attestor ${expectedAttestor}`,
    );
  }
  if (attestation.status !== expectedStatus) {
    throw new ProtocolError(
      ProtocolCode.STATUS_UNKNOWN,
      `Attestation status is ${attestation.status}, not the expected ${expectedStatus}`,
    );
  }
}

/**
 * Turns a PayoutAttestation into the plain tuple the ABI expects.
 *
 * The contract's status field is a uint8; the shared type carries it as the
 * name ("SUCCESS" or "FINAL_FAILURE") so callers never pass a bare number
 * that means nothing without the enum beside it. This is the one place that
 * numeric encoding happens, right before the bytes are built.
 *
 * Inputs:
 *   attestation - Attestation to encode.
 *
 * Returns:
 *   The same fields, with status as the contract's numeric code.
 *
 * Errors: None.
 */
function attestationArgTuple(attestation: PayoutAttestation): {
  orderId: Bytes32;
  attempt: bigint;
  settler: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
  providerRefHash: Bytes32;
  status: number;
  timestamp: bigint;
} {
  return {
    orderId: attestation.orderId,
    attempt: attestation.attempt,
    settler: attestation.settler,
    recipientCommitment: attestation.recipientCommitment,
    settlementAsset: attestation.settlementAsset,
    principalUsdc: attestation.principalUsdc,
    feeUsdc: attestation.feeUsdc,
    amountInrPaise: attestation.amountInrPaise,
    providerRefHash: attestation.providerRefHash,
    status: ATTESTATION_STATUS_CODE[attestation.status],
    timestamp: attestation.timestamp,
  };
}

/**
 * Builds the call that releases a verified successful payout.
 *
 * Inputs:
 *   domain - chainId and verifyingContract the attestation was signed
 *   against.
 *   attestation - Verifier evidence for this attempt. status must be
 *   SUCCESS.
 *   signature - 65-byte signature over the attestation digest.
 *   expectedAttestor - The vault's configured attestor address.
 *
 * Returns:
 *   The unsigned call.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the signature does not
 *   recover to expectedAttestor, or recovers to the named settler.
 *   ProtocolError STATUS_UNKNOWN - If attestation.status is not SUCCESS.
 */
export async function buildReleaseAfterSuccessCall(
  domain: Eip712Domain,
  attestation: PayoutAttestation,
  signature: Signature,
  expectedAttestor: Address,
): Promise<VaultCall> {
  await verifyAttestation(domain, attestation, signature, expectedAttestor, AttestationStatus.SUCCESS);
  const data = encodeFunctionData({
    abi: VAULT_WRITE_ABI,
    functionName: "releaseAfterSuccess",
    args: [attestationArgTuple(attestation), signature],
  });
  return { to: domain.verifyingContract, data, functionName: "releaseAfterSuccess" };
}

/**
 * Builds the call that records a verified terminal non-payment.
 *
 * Inputs:
 *   domain - chainId and verifyingContract the attestation was signed
 *   against.
 *   attestation - Verifier evidence for this attempt. status must be
 *   FINAL_FAILURE.
 *   signature - 65-byte signature over the attestation digest.
 *   expectedAttestor - The vault's configured attestor address.
 *
 * Returns:
 *   The unsigned call.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the signature does not
 *   recover to expectedAttestor, or recovers to the named settler.
 *   ProtocolError STATUS_UNKNOWN - If attestation.status is not
 *   FINAL_FAILURE.
 */
export async function buildRecordTerminalFailureCall(
  domain: Eip712Domain,
  attestation: PayoutAttestation,
  signature: Signature,
  expectedAttestor: Address,
): Promise<VaultCall> {
  await verifyAttestation(
    domain,
    attestation,
    signature,
    expectedAttestor,
    AttestationStatus.FINAL_FAILURE,
  );
  const data = encodeFunctionData({
    abi: VAULT_WRITE_ABI,
    functionName: "recordTerminalFailure",
    args: [attestationArgTuple(attestation), signature],
  });
  return { to: domain.verifyingContract, data, functionName: "recordTerminalFailure" };
}
