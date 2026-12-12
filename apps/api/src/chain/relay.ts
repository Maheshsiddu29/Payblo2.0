import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { type Address, type Bytes32, ProtocolCode, ProtocolError, parseBytes32 } from "@payblo/shared";
import type { VaultCall } from "./vault.ts";

/** A call that was sent and confirmed. */
export type SentCall = {
  txHash: Bytes32;
  blockNumber: bigint;
};

/**
 * Signs and sends a vault call, and waits for it to be mined.
 *
 * This is the only place in the API that sends a transaction. Every
 * build*Call in vault.ts deliberately stops at unsigned call data; this
 * module is what actually spends the coordinator's gas (the attestor's key
 * only ever signs a payload inside call.data, built by attestor.ts; it is
 * still the coordinator's walletClient that sends the transaction carrying
 * it, per docs/PROTOCOL.md: "Anyone may submit that signature"). A reverted
 * receipt is a failure, not a thing to paper over: the caller finds out
 * through the thrown error, not a silently-false return.
 *
 * walletClient and publicClient are built once by the caller (an account
 * bound at construction, so sendTransaction never needs one passed per
 * call) and reused across every call, rather than opened fresh here: that
 * is also what makes this testable with a fake pair instead of a real RPC
 * endpoint.
 *
 * Inputs:
 *   walletClient - Client bound to the account sending this call. The
 *   account type parameter is required (not Account | undefined) so this
 *   can call sendTransaction without re-passing an account per call.
 *   publicClient - Client for the same chain, to wait for the receipt.
 *   call - Unsigned call built by vault.ts.
 *
 * Returns:
 *   The transaction hash and the block it was mined in.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the transaction was mined but
 *   reverted.
 *   Error - If the endpoint could not be reached or the transaction could
 *   not be sent.
 */
export async function sendVaultCall(
  walletClient: WalletClient<Transport, Chain | undefined, Account>,
  publicClient: PublicClient,
  call: VaultCall,
): Promise<SentCall> {
  const txHash = await walletClient.sendTransaction({
    to: call.to as Address,
    data: call.data,
    chain: null,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status === "reverted") {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${call.functionName} reverted in transaction ${txHash}`,
    );
  }
  return { txHash: parseBytes32(txHash as Bytes32), blockNumber: receipt.blockNumber };
}
