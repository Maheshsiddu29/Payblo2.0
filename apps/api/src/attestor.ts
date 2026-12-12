import { privateKeyToAccount } from "viem/accounts";
import {
  ATTESTATION_STATUS_CODE,
  ATTESTATION_TYPES,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  type Eip712Domain,
  type PayoutAttestation,
  type Signature,
} from "@payblo/shared";

/**
 * Signs a payout attestation with the configured attestor key.
 *
 * This is the one place in the API that holds the attestor's private key.
 * The domain and type definitions are the exact ones hashAttestation uses
 * (packages/shared/src/eip712.ts), reconstructed from its exported
 * constants rather than by changing that package, so the digest this signs
 * is always the one the vault's verifyAttestation (vault.ts) and the
 * contract itself recompute.
 *
 * Inputs:
 *   privateKey - 32-byte hex attestor key, from the environment only.
 *   domain - chainId and verifyingContract the attestation is signed
 *   against.
 *   attestation - Evidence this attempt resolved to, built from the order,
 *   its assigned quote and the provider's resolved status.
 *
 * Returns:
 *   A 65-byte signature over the attestation digest.
 *
 * Errors:
 *   Error - If privateKey is not valid 32-byte hex.
 */
export async function signAttestation(
  privateKey: `0x${string}`,
  domain: Eip712Domain,
  attestation: PayoutAttestation,
): Promise<Signature> {
  const account = privateKeyToAccount(privateKey);
  return account.signTypedData({
    domain: {
      name: PROTOCOL_NAME,
      version: PROTOCOL_VERSION,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },
    types: ATTESTATION_TYPES,
    primaryType: "PayoutAttestation",
    message: {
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
    },
  });
}
