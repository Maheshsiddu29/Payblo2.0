import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createKeyPairFromBytes, getAddressFromPublicKey } from "@solana/kit";
import { createPool } from "../src/db.ts";
import type { V2Context } from "../src/v2/context.ts";
import { verifyCollectionKey } from "../src/v2/settlement/collection-wallet.ts";
import { authorizeRefund, executeRefund, reconcileRefund, refundView, type RefundRow } from "../src/v2/settlement/refunds.ts";
import { createKitRpc } from "../src/v2/solana/rpc.ts";

/**
 * Customer refund operator tool (Phase I, migration 027). Local operator use only; the service never runs it.
 *
 *   list                                                   owed and in-progress refunds (read-only)
 *   authorize --refund <uuid> --amount-atomic <n> --destination <wallet> --by <identity> --approval "<reference>" [--expires-in 1800]
 *   execute   --refund <uuid> --confirm-refund <same uuid> --collection-key <path>      one signed transfer, recorded before sending
 *   reconcile --refund <uuid>                              resolves a submitted refund from the chain (never resends)
 *
 * Environment: DATABASE_URL, V2_REFUND_TARGET (host:port/name, must equal DATABASE_URL's), V2_CLUSTER=solana-devnet, and for
 * execute/reconcile V2_REFUND_RPC_URL (devnet). The collection key is verified (600 file in a 700 directory, matching its
 * binding) and used only in memory. Prints ids, states, amounts and signatures; never a key or a URL with a key.
 * Exit: 0 done, 2 refused, 3 still pending (rerun reconcile).
 */
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  refund: { type: "string" }, "amount-atomic": { type: "string" }, destination: { type: "string" }, by: { type: "string" }, approval: { type: "string" },
  "expires-in": { type: "string" }, "confirm-refund": { type: "string" }, "collection-key": { type: "string" },
} });

async function main(): Promise<number> {
  const command = positionals[0];
  const url = (process.env.DATABASE_URL ?? "").trim();
  const parsed = new URL(url);
  if ((process.env.V2_REFUND_TARGET ?? "") !== `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`) throw new Error("V2_REFUND_TARGET must name the DATABASE_URL target");
  if ((process.env.V2_CLUSTER ?? "") !== "solana-devnet") throw new Error("V2_CLUSTER must be solana-devnet");
  const pool = createPool(url, 3);
  const ctx = { pool, cluster: "solana-devnet", now: () => new Date() } as unknown as V2Context;
  try {
    if (command === "list") {
      const rows = (await pool.query<RefundRow>(`SELECT * FROM v2_customer_refunds WHERE state <> 'FINALIZED' ORDER BY created_at`)).rows;
      console.log(JSON.stringify(rows.map(refundView), null, 1));
      return 0;
    }
    const refundId = values.refund ?? "";
    if (command === "authorize") {
      const row = await authorizeRefund(ctx, refundId, { by: values.by ?? "", approval: values.approval ?? "", amountAtomic: values["amount-atomic"] ?? "",
        destinationWallet: values.destination ?? "", expiresInSeconds: Number(values["expires-in"] ?? "1800") });
      console.log(JSON.stringify(refundView(row), null, 1));
      return 0;
    }
    const rpcUrl = (process.env.V2_REFUND_RPC_URL ?? "").trim();
    if (rpcUrl === "") throw new Error("V2_REFUND_RPC_URL is required");
    const rpc = createKitRpc(rpcUrl, "refund-rpc");
    if (command === "reconcile") {
      const result = await reconcileRefund(ctx, refundId, rpc);
      console.log(JSON.stringify(result));
      return result.outcome === "PENDING" ? 3 : result.outcome === "REFUSED" ? 2 : 0;
    }
    if (command === "execute") {
      if (values["confirm-refund"] !== refundId) throw new Error("execute needs --confirm-refund equal to --refund");
      const keyPath = values["collection-key"] ?? "";
      const binding = await verifyCollectionKey(keyPath, "solana-devnet");
      const bytes = Uint8Array.from(JSON.parse(await readFile(keyPath, "utf8")) as number[]);
      let keyPair;
      try { keyPair = await createKeyPairFromBytes(bytes); } finally { bytes.fill(0); }
      const address = String(await getAddressFromPublicKey(keyPair.publicKey));
      if (address !== binding.address) throw new Error("collection key does not match its binding");
      const result = await executeRefund(ctx, refundId, { address, keyPair }, rpc);
      console.log(JSON.stringify(result));
      return result.outcome === "REFUSED" ? 2 : result.outcome === "PENDING" ? 3 : 0;
    }
    throw new Error("command must be list, authorize, execute or reconcile");
  } finally {
    await pool.end();
  }
}
main().then((code) => process.exit(code)).catch((error: unknown) => { console.error(`refused: ${(error as Error).message}`); process.exit(1); });
