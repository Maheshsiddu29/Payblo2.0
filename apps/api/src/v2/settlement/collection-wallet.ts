import { generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createKeyPairFromBytes, getAddressFromPublicKey } from "@solana/kit";
import { type Cluster, parseCluster, parseSolanaAddress } from "@payblo/shared/v2";

/**
 * The settlement collection wallet: the Solana address that receives a
 * customer's USDC for a USD bank invoice. It is not the customer's wallet, not
 * the merchant's (a USD bank merchant has none) and not Payblo's fee payer.
 *
 * The server never needs this wallet's private key: it only checks the
 * binding file, which names the address, the cluster and the purpose. The key
 * file exists for a later, separately approved sweep, and stays outside the
 * repository with mode 600 in a mode 700 directory.
 */

export const COLLECTION_PURPOSE = "payblo-v2-usd-settlement-collection";

export type CollectionBinding = {
  cluster: Cluster;
  address: string;
  purpose: typeof COLLECTION_PURPOSE;
  /** Only Rapyd Sandbox settlement may name this wallet. */
  settlementEnvironment: "SANDBOX";
  createdAt: string;
};

/**
 * Path of the binding file next to a key file.
 *
 * Inputs:
 *   keyPath - Path of collection-wallet.json.
 *
 * Returns:
 *   Path of collection-wallet.binding.json.
 *
 * Errors: None.
 */
export function collectionBindingPathFor(keyPath: string): string {
  return `${keyPath.replace(/\.json$/u, "")}.binding.json`;
}

/**
 * Reads and checks a collection wallet binding.
 *
 * Inputs:
 *   bindingPath - Binding file.
 *   cluster - Cluster the server runs on.
 *
 * Returns:
 *   The binding.
 *
 * Errors:
 *   Error - Unreadable, malformed, group- or world-accessible, another purpose or another cluster.
 */
export async function loadCollectionBinding(bindingPath: string, cluster: Cluster): Promise<CollectionBinding> {
  const info = await lstat(bindingPath);
  if (!info.isFile()) throw new Error("collection binding must be a regular file, not a link");
  if ((info.mode & 0o077) !== 0) throw new Error("collection binding must be readable by its owner only (chmod 600)");
  let binding: CollectionBinding;
  try {
    const raw = JSON.parse(await readFile(bindingPath, "utf8")) as Record<string, unknown>;
    if (raw.purpose !== COLLECTION_PURPOSE || raw.settlementEnvironment !== "SANDBOX") throw new Error("purpose");
    binding = {
      cluster: parseCluster(raw.cluster, "binding.cluster"),
      address: parseSolanaAddress(raw.address, "binding.address"),
      purpose: COLLECTION_PURPOSE,
      settlementEnvironment: "SANDBOX",
      createdAt: String(raw.createdAt),
    };
  } catch {
    throw new Error("collection wallet has no valid binding file");
  }
  if (binding.cluster !== cluster) {
    throw new Error(`collection wallet is bound to ${binding.cluster} and cannot be used on ${cluster}`);
  }
  if (binding.cluster !== "solana-devnet") throw new Error("only a devnet collection wallet may be used for sandbox settlement");
  return binding;
}

/**
 * Checks that a key file matches its binding, without returning the key.
 *
 * Inputs:
 *   keyPath - collection-wallet.json.
 *   cluster - Expected cluster.
 *
 * Returns:
 *   The binding.
 *
 * Errors:
 *   Error - Permissions, binding or key mismatch.
 */
export async function verifyCollectionKey(keyPath: string, cluster: Cluster): Promise<CollectionBinding> {
  const info = await lstat(keyPath);
  if (!info.isFile()) throw new Error("collection key must be a regular file, not a link");
  if ((info.mode & 0o077) !== 0) throw new Error("collection key must be readable by its owner only (chmod 600)");
  if (((await stat(dirname(keyPath))).mode & 0o077) !== 0) throw new Error("collection key directory must be accessible by its owner only (chmod 700)");
  const binding = await loadCollectionBinding(collectionBindingPathFor(keyPath), cluster);
  const bytes = Uint8Array.from(JSON.parse(await readFile(keyPath, "utf8")) as number[]);
  try {
    if (bytes.length !== 64) throw new Error("collection key file must hold 64 bytes");
    const address = String(await getAddressFromPublicKey((await createKeyPairFromBytes(bytes)).publicKey));
    if (address !== binding.address) throw new Error("collection key does not match its binding address");
  } finally {
    bytes.fill(0);
  }
  return binding;
}

/**
 * Creates a devnet collection wallet: key (600), binding (600) in a 700
 * directory. Never overwrites, funds, signs or sends.
 *
 * Inputs:
 *   dir - Target directory.
 *   now - Creation time.
 *
 * Returns:
 *   Public address and paths.
 *
 * Errors:
 *   Error - A file already exists, or the written key does not load back.
 */
export async function createDevnetCollectionWallet(dir: string, now: Date = new Date()): Promise<{ address: string; keyPath: string; bindingPath: string }> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const keyPath = join(dir, "collection-wallet.json");
  const bindingPath = collectionBindingPathFor(keyPath);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(String(privateKey.export({ format: "jwk" }).d), "base64url");
  const pub = Buffer.from(String(publicKey.export({ format: "jwk" }).x), "base64url");
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(pub, 32);
  seed.fill(0);
  let address: string;
  try {
    if (pub.length !== 32) throw new Error("unexpected ed25519 key length");
    address = String(await getAddressFromPublicKey((await createKeyPairFromBytes(bytes)).publicKey));
    await writeNew(keyPath, JSON.stringify(Array.from(bytes)));
  } finally {
    bytes.fill(0);
  }
  const binding: CollectionBinding = {
    cluster: "solana-devnet", address, purpose: COLLECTION_PURPOSE, settlementEnvironment: "SANDBOX", createdAt: now.toISOString(),
  };
  await writeNew(bindingPath, `${JSON.stringify(binding, null, 2)}\n`);
  const loaded = await verifyCollectionKey(keyPath, "solana-devnet");
  if (loaded.address !== address) throw new Error("written collection key does not load back");
  return { address, keyPath, bindingPath };
}

async function writeNew(path: string, text: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}
