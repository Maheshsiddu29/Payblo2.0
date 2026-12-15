import { homedir } from "node:os";
import { join } from "node:path";
import { collectionBindingPathFor, createDevnetCollectionWallet, loadCollectionBinding } from "./collection-wallet.ts";

/**
 * Creates the devnet settlement collection wallet outside the repository.
 * Prints only the public address and paths. Never funds, signs or sends, and
 * never overwrites an existing wallet.
 *
 * Environment:
 *   PAYBLO_COLLECTION_SECRETS_DIR  target directory (default ~/.config/payblo/secrets/solana-devnet-collection)
 *
 * Run: node src/v2/settlement/collection-keygen.ts
 */
async function main(): Promise<void> {
  const dir = process.env.PAYBLO_COLLECTION_SECRETS_DIR?.trim() || join(homedir(), ".config", "payblo", "secrets", "solana-devnet-collection");
  const created = await createDevnetCollectionWallet(dir);
  let mainnetRefused = false;
  try {
    await loadCollectionBinding(collectionBindingPathFor(created.keyPath), "solana-mainnet");
  } catch {
    mainnetRefused = true;
  }
  if (!mainnetRefused) throw new Error("the new collection wallet was not refused on mainnet");
  process.stdout.write([
    `address:       ${created.address}`,
    `binding:       ${created.bindingPath}`,
    `key file:      ${created.keyPath} (mode 600; never share or print it)`,
    "mainnet check: refused",
    "",
  ].join("\n"));
}

main().catch((error: unknown) => {
  process.stderr.write(`collection wallet creation failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
