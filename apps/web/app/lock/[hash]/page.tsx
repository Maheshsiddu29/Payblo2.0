import { Workspace } from "../../../components/workspace";
import { LockStatus } from "./lock-status";

/**
 * Waits for a lock transaction's receipt, then sends the customer to the
 * order it created. The hash is in the URL, so a refresh resumes here.
 *
 * Inputs:
 *   params - The transaction hash.
 *
 * Returns:
 *   The waiting page.
 *
 * Errors: None.
 */
export default async function LockPage({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  return (
    <Workspace active="activity"><main className="stage max-w-3xl">
      <header className="page-heading"><h1>Locking your payout</h1></header>
      <section className="panel">
      <LockStatus
        hash={hash}
        rpcUrl={process.env.NEXT_PUBLIC_CHAIN_RPC_URL ?? ""}
        explorerTxUrl={process.env.NEXT_PUBLIC_EXPLORER_TX_URL ?? "https://hashscan.io/testnet/transaction/"}
      />
      </section>
    </main></Workspace>
  );
}
