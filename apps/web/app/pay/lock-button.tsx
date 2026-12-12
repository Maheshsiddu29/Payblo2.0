"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { BaseError, UserRejectedRequestError, type EIP1193Provider, createWalletClient, custom } from "viem";
import { hederaTestnet } from "viem/chains";
import Link from "next/link";
import type { IntentView } from "../lib/api";
import { RISK_PREFERENCE_CODE, VAULT_LOCK_ABI } from "../lib/vault";

/**
 * Locks an intent in the vault from the customer's own wallet.
 *
 * Refuses before asking for a signature when no vault is deployed, when the
 * wallet is on another chain, or when the connected account is not the
 * intent's owner (the vault would revert, and the API would refuse to match
 * the order). Once the transaction is sent it moves to /lock/[hash], so a
 * refresh resumes waiting for the receipt instead of offering a second lock.
 *
 * Inputs:
 *   intent - The intent to lock.
 *   vaultAddress - Deployed SettlementVault, or "" when none is deployed.
 *   chainId - Chain the vault is on.
 *
 * Returns:
 *   The lock button and any refusal or error.
 *
 * Errors: None. Failures are shown inline.
 */
export function LockButton({
  intent,
  vaultAddress,
  chainId,
  quoteDeadline,
  onSubmitted,
  onCancel,
}: {
  intent: IntentView;
  vaultAddress: string;
  chainId: number;
  quoteDeadline?: string | undefined;
  onSubmitted?: (hash: string) => void;
  onCancel?: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const submitting = useRef(false);

  if (chainId !== 296 || !/^0x[0-9a-fA-F]{40}$/.test(vaultAddress)) {
    return (
      <p className="mt-6 rounded bg-amber-50 p-3 text-sm text-amber-900">
        The vault is not deployed on this environment yet, so this intent cannot be locked. Nothing
        has been debited.
      </p>
    );
  }

  /**
   * Asks the wallet to sign createAndLockOrder and moves to the receipt page.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None thrown. Refusals and wallet errors are shown inline.
   */
  async function lock(): Promise<void> {
    if (submitting.current || submitted !== null || uncertain) return;
    setError(null);
    const provider = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (provider === undefined) {
      setError("No browser wallet found. Install one and import the demo customer account.");
      return;
    }
    submitting.current = true;
    setBusy(true);
    let signing = false;
    try {
      const wallet = createWalletClient({ transport: custom(provider) });
      const [account] = await wallet.requestAddresses();
      if (account === undefined || account.toLowerCase() !== intent.ownerAddress.toLowerCase()) {
        setError(`Connect ${intent.ownerAddress}; this intent belongs to that account.`);
        return;
      }
      const walletChain = await wallet.getChainId();
      if (walletChain !== chainId) {
        setError(`Switch your wallet to chain ${chainId} (Hedera testnet).`);
        return;
      }
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (now >= BigInt(intent.deadlineSeconds) || quoteDeadline !== undefined && now >= BigInt(quoteDeadline)) {
        setError("The review expired. Close wallet review and preview fresh terms.");
        return;
      }
      signing = true;
      const hash = await wallet.writeContract({
        account,
        chain: hederaTestnet,
        address: vaultAddress as `0x${string}`,
        abi: VAULT_LOCK_ABI,
        functionName: "createAndLockOrder",
        args: [
          {
            intentId: intent.intentId,
            owner: intent.ownerAddress,
            recipientCommitment: intent.recipientCommitment,
            settlementAsset: intent.settlementAsset,
            maxDebitUsdc: BigInt(intent.maxDebitUsdc),
            maxFeeUsdc: BigInt(intent.maxFeeUsdc),
            minInrPaise: BigInt(intent.minInrPaise),
            riskPreference: RISK_PREFERENCE_CODE[intent.riskPreference],
            deadline: BigInt(intent.deadlineSeconds),
          },
        ],
      });
      setSubmitted(hash);
      if (onSubmitted) onSubmitted(hash);
      else router.push(`/lock/${hash}`);
    } catch (caught) {
      const rejected = caught instanceof UserRejectedRequestError ||
        (caught instanceof BaseError && caught.walk((cause) => cause instanceof UserRejectedRequestError) instanceof UserRejectedRequestError);
      if (rejected) setError("Wallet authorization cancelled. Your preview is still available.");
      else if (signing) {
        setUncertain(true);
        setError("The wallet outcome is unknown. Check your wallet activity and reconcile this intent before proceeding.");
      } else setError("Unable to connect the required wallet.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="button-row">
        <button type="button" onClick={() => void lock()} disabled={busy || submitted !== null || uncertain} className="button primary">
          {busy ? "Waiting for your wallet…" : submitted ? "Lock submitted" : "Review and sign in wallet"}
        </button>
        {onCancel ? <button className="button" type="button" onClick={onCancel} disabled={busy || uncertain}>Close wallet review</button> : null}
      </div>
      {submitted && !onSubmitted ? <Link className="button justify-self-start" href={`/lock/${submitted}`}>View transaction status</Link> : null}
      {error === null ? null : <p role="alert" className="error-text">{error}</p>}
    </div>
  );
}
