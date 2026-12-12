"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPublicClient, http, parseEventLogs } from "viem";
import { VAULT_LOCK_ABI } from "../../lib/vault";

/**
 * Polls for a lock transaction's receipt and redirects to its order.
 *
 * Inputs:
 *   hash - Transaction hash from the URL.
 *   rpcUrl - Public chain RPC URL (no secret).
 *   explorerTxUrl - Explorer prefix for transaction links.
 *   expectedVault, expectedIntent - Optional filters for the exact inline wallet review.
 *   onOrder - Receives an observed order in the current workspace.
 *   onReverted - Reports a verified revert before editing or retrying.
 *
 * Returns:
 *   Waiting, reverted or error state, with an explorer link.
 *
 * Errors: None. Failures are shown inline.
 */
export function LockStatus({
  hash,
  rpcUrl,
  explorerTxUrl,
  expectedVault,
  expectedIntent,
  onOrder,
  onReverted,
}: {
  hash: string;
  rpcUrl: string;
  explorerTxUrl: string;
  expectedVault?: string;
  expectedIntent?: string | undefined;
  onOrder?: (orderId: string) => void;
  onReverted?: (reverted: boolean) => void;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<string>("Waiting for the transaction to be mined…");

  useEffect(() => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      setStatus("That is not a transaction hash.");
      return;
    }
    if (rpcUrl.length === 0) {
      setStatus("NEXT_PUBLIC_CHAIN_RPC_URL is not configured, so the receipt cannot be read here.");
      return;
    }
    let cancelled = false;
    const client = createPublicClient({ transport: http(rpcUrl) });
    client.getChainId().then((chainId) => {
      if (chainId !== 296) throw new Error("The receipt RPC is not on Hedera testnet.");
      return client.waitForTransactionReceipt({ hash: hash as `0x${string}` });
    })
      .then((receipt) => {
        if (cancelled) return;
        if (receipt.status === "reverted") {
          setStatus("The vault rejected this lock. No funds were locked.");
          onReverted?.(true);
          return;
        }
        const consumed = parseEventLogs({
          abi: VAULT_LOCK_ABI,
          eventName: "IntentConsumed",
          logs: expectedVault ? receipt.logs.filter((log) => log.address.toLowerCase() === expectedVault.toLowerCase()) : receipt.logs,
        }).find((event) => !expectedIntent || event.args.intentId.toLowerCase() === expectedIntent.toLowerCase());
        if (consumed === undefined) {
          setStatus("The transaction was mined but created no order.");
          return;
        }
        if (onOrder) {
          setStatus("Funds lock confirmed on Hedera testnet.");
          onOrder(consumed.args.orderId);
        } else router.replace(`/orders/${consumed.args.orderId}`);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStatus(error instanceof Error ? error.message.split("\n")[0] ?? "Error" : "Error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [hash, rpcUrl, router, expectedVault, expectedIntent, onOrder, onReverted]);

  return (
    <div className="mt-4 space-y-3 text-sm">
      <p role="status">{status}</p>
      <p>
        <a className="button" href={`${explorerTxUrl}${hash}`}>
          View the transaction
        </a>
      </p>
    </div>
  );
}
