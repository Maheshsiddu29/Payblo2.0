import { randomUUID } from "node:crypto";
import { connection } from "next/server";
import { Workspace } from "../../components/workspace";
import { PayForm } from "./pay-form";

/**
 * The payout page: collects an intent, shows the exact authorization, and
 * lets the customer lock it from their own wallet.
 *
 * Rendered per request, so each visit gets a fresh idempotency key; a
 * resubmission of the same rendered form replays one intent instead of
 * creating a second.
 *
 * Inputs: none.
 *
 * Returns:
 *   The payout workflow.
 *
 * Errors: None.
 */
export default async function PayPage() {
  await connection();
  return (
    <Workspace active="payments"><main className="stage max-w-3xl">
      <header className="page-heading"><h1>Send a payout</h1><p>Set the sending budget, fee limit and minimum INR. Review the exact limits before you sign in your wallet.</p></header>
      <PayForm
        idempotencyKey={randomUUID()}
        vaultAddress={process.env.NEXT_PUBLIC_VAULT_ADDRESS ?? ""}
        chainId={Number.parseInt(process.env.NEXT_PUBLIC_CHAIN_ID ?? "296", 10)}
      />
    </main></Workspace>
  );
}
