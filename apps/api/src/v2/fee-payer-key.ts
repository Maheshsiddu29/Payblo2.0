import { generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createKeyPairFromBytes, getAddressFromPublicKey } from "@solana/kit";
import { type Cluster, parseCluster } from "@payblo/shared/v2";

/**
 * Payblo's fee-payer key file and the cluster it is bound to.
 *
 * A key file is a Solana CLI style JSON array of 64 bytes (seed then public
 * key). Next to it sits a binding file, `<name>.binding.json`, holding only
 * the cluster and public address. The server loads a key only when:
 *   - the key file is a regular file (not a link) readable by its owner only;
 *   - its directory is accessible by its owner only;
 *   - the binding names the cluster the server runs on; and
 *   - the binding's address is the key's own address.
 * A devnet key therefore cannot be loaded by a mainnet configuration, even
 * if a mainnet configuration points at it. Key bytes are never logged.
 */

/** Where a key may sign: only one kind of runtime at a time. */
export type SigningEnvironment = "local" | "hosted";

export type FeePayer = {
  address: string;
  keyPair: Awaited<ReturnType<typeof createKeyPairFromBytes>>;
  /** When the key was designated to this environment; sponsor-paid fees after it that this deployment did not record stop sponsorship. */
  signingSince: Date | null;
};

export type KeyBinding = {
  cluster: Cluster;
  address: string;
  purpose: "payblo-v2-fee-payer";
  createdAt: string;
  /** Absent in bindings written before designation existed: treated as local. */
  signingEnvironment?: SigningEnvironment;
  signingSince?: string;
};

/**
 * Parses a signing environment.
 *
 * Inputs:
 *   value - Raw value.
 *
 * Returns:
 *   local or hosted.
 *
 * Errors:
 *   Error - If it is neither.
 */
export function parseSigningEnvironment(value: unknown): SigningEnvironment {
  if (value === "local" || value === "hosted") return value;
  throw new Error("signing environment must be local or hosted");
}

/**
 * Path of the binding file that belongs to a key file.
 *
 * Inputs:
 *   keyPath - Key file path.
 *
 * Returns:
 *   `<keyPath without .json>.binding.json`.
 *
 * Errors: None.
 */
export function bindingPathFor(keyPath: string): string {
  return `${keyPath.replace(/\.json$/u, "")}.binding.json`;
}

/**
 * Loads a fee-payer key bound to the given cluster.
 *
 * Inputs:
 *   path - Key file path.
 *   cluster - Cluster the server runs on.
 *   environment - Kind of runtime loading it. The binding must designate it.
 *
 * Returns:
 *   The address, key pair and designation time.
 *
 * Errors:
 *   Error - If the file is a link, readable by others, malformed, unbound,
 *           bound to another cluster or to another address. Messages never
 *           contain key bytes.
 */
export async function loadFeePayer(path: string, cluster: Cluster, environment: SigningEnvironment = "local"): Promise<FeePayer> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("fee-payer key must be a regular file, not a link");
  if ((info.mode & 0o077) !== 0) throw new Error("fee-payer key file must be readable by its owner only (chmod 600)");
  if (((await stat(dirname(path))).mode & 0o077) !== 0) throw new Error("fee-payer key directory must be accessible by its owner only (chmod 700)");

  let binding: KeyBinding;
  try {
    const raw = JSON.parse(await readFile(bindingPathFor(path), "utf8")) as Record<string, unknown>;
    binding = { cluster: parseCluster(raw.cluster, "binding.cluster"), address: String(raw.address), purpose: "payblo-v2-fee-payer", createdAt: String(raw.createdAt) };
    if (raw.purpose !== "payblo-v2-fee-payer") throw new Error("purpose");
    if (raw.signingEnvironment !== undefined) binding.signingEnvironment = parseSigningEnvironment(raw.signingEnvironment);
    if (raw.signingSince !== undefined) {
      if (Number.isNaN(Date.parse(String(raw.signingSince)))) throw new Error("signingSince");
      binding.signingSince = String(raw.signingSince);
    }
  } catch {
    throw new Error("fee-payer key has no valid cluster binding file");
  }
  if (binding.cluster !== cluster) {
    throw new Error(`fee-payer key is bound to ${binding.cluster} and cannot be used on ${cluster}`);
  }
  const designated = binding.signingEnvironment ?? "local";
  if (designated !== environment) {
    throw new Error(`fee-payer key is designated for ${designated} signing; a ${environment} runtime must not sign with it`);
  }

  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(JSON.parse(await readFile(path, "utf8")) as number[]);
  } catch {
    throw new Error("fee-payer key file is not a JSON byte array");
  }
  try {
    if (bytes.length !== 64) throw new Error("fee-payer key file must hold 64 bytes");
    const keyPair = await createKeyPairFromBytes(bytes);
    const address = String(await getAddressFromPublicKey(keyPair.publicKey));
    if (address !== binding.address) throw new Error("fee-payer key does not match its binding address");
    return { address, keyPair, signingSince: binding.signingSince === undefined ? null : new Date(binding.signingSince) };
  } finally {
    bytes.fill(0);
  }
}

/**
 * Creates a new devnet fee-payer key, its binding and a devnet configuration
 * file in a directory accessible by its owner only. Refuses to overwrite.
 *
 * Inputs:
 *   dir - Target directory (created with mode 700 if missing).
 *   rpcUrls - Devnet RPC URLs written to the configuration file.
 *   now - Clock.
 *
 * Returns:
 *   The public address and the paths written.
 *
 * Errors:
 *   Error - If any target file exists, the directory is shared, or the
 *           written key does not load back as a devnet key.
 */
export async function createDevnetFeePayer(dir: string, rpcUrls: readonly string[], now: Date = new Date()): Promise<{ address: string; keyPath: string; bindingPath: string; envPath: string }> {
  return createFeePayer(dir, "solana-devnet", rpcUrls, now);
}

/**
 * Creates a fee-payer key bound to one cluster, as createDevnetFeePayer does. A mainnet key gets its own
 * configuration file, needs two distinct RPC endpoints, and is written with V2_MAINNET_ENABLED=false: enabling
 * mainnet stays a separate, explicit owner decision. A key bound to one cluster is refused on the other.
 *
 * Inputs:
 *   dir - Target directory (mode 700).
 *   cluster - The cluster the key is bound to.
 *   rpcUrls - RPC URLs for the configuration file (mainnet: at least two, distinct).
 *   now - Clock.
 *
 * Returns:
 *   The public address and the paths written.
 *
 * Errors:
 *   Error - If any target file exists, the directory is shared, mainnet lacks two endpoints, or the key does not load back.
 */
export async function createFeePayer(dir: string, cluster: Cluster, rpcUrls: readonly string[], now: Date = new Date()): Promise<{ address: string; keyPath: string; bindingPath: string; envPath: string }> {
  if (cluster === "solana-mainnet" && new Set(rpcUrls.map((u) => u.replace(/\/+$/u, "").toLowerCase())).size < 2) {
    throw new Error("a mainnet key needs two distinct RPC endpoints in its configuration");
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const keyPath = join(dir, "fee-payer.json");
  const bindingPath = bindingPathFor(keyPath);
  const envPath = join(dir, cluster === "solana-mainnet" ? "v2-mainnet.env" : "v2-devnet.env");

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(String(privateKey.export({ format: "jwk" }).d), "base64url");
  const pub = Buffer.from(String(publicKey.export({ format: "jwk" }).x), "base64url");
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(pub, 32);
  seed.fill(0);
  let address: string;
  try {
    if (bytes.length !== 64 || pub.length !== 32) throw new Error("unexpected ed25519 key length");
    address = String(await getAddressFromPublicKey((await createKeyPairFromBytes(bytes)).publicKey));
    await writeNew(keyPath, JSON.stringify(Array.from(bytes)));
  } finally {
    bytes.fill(0);
  }

  const binding: KeyBinding = {
    cluster, address, purpose: "payblo-v2-fee-payer", createdAt: now.toISOString(),
    signingEnvironment: "local", signingSince: now.toISOString(),
  };
  await writeNew(bindingPath, `${JSON.stringify(binding, null, 2)}\n`);
  await writeNew(envPath, [
    `# Payblo v2 ${cluster} configuration. No secrets: the key stays in fee-payer.json.`,
    `# The key is bound to ${cluster}; a ${cluster === "solana-mainnet" ? "devnet" : "mainnet"} configuration refuses it.`,
    `V2_CLUSTER=${cluster}`,
    ...(cluster === "solana-mainnet" ? ["# Real funds. Set to true only with the owner's explicit approval."] : []),
    "V2_MAINNET_ENABLED=false",
    `V2_RPC_URLS=${rpcUrls.join(",")}`,
    `V2_FEE_PAYER_KEYPAIR_PATH=${keyPath}`,
    `V2_FEE_PAYER_ADDRESS=${address}`,
    "",
  ].join("\n"));

  const loaded = await loadFeePayer(keyPath, cluster);
  if (loaded.address !== address) throw new Error("written key does not load back");
  return { address, keyPath, bindingPath, envPath };
}

/**
 * Designates which kind of runtime may sign with a key, from now on. Only the
 * binding changes; the key file is not read or written. Run it before moving
 * signing between local and hosted, after stopping the runtime that signed.
 *
 * Inputs:
 *   keyPath - Key file path.
 *   environment - local or hosted.
 *   now - Clock.
 *
 * Returns:
 *   The updated binding.
 *
 * Errors:
 *   Error - If the binding is missing or malformed.
 */
export async function designateSigner(keyPath: string, environment: SigningEnvironment, now: Date = new Date()): Promise<KeyBinding> {
  const path = bindingPathFor(keyPath);
  const raw = JSON.parse(await readFile(path, "utf8")) as KeyBinding;
  if (raw.purpose !== "payblo-v2-fee-payer") throw new Error("not a fee-payer binding");
  const updated: KeyBinding = { ...raw, signingEnvironment: environment, signingSince: now.toISOString() };
  const temporary = `${path}.${process.pid}.tmp`;
  await writeNew(temporary, `${JSON.stringify(updated, null, 2)}\n`);
  await rename(temporary, path);
  return updated;
}

/**
 * Writes a new file readable by its owner only. Fails if it exists.
 *
 * Inputs:
 *   path - File path.
 *   text - Contents.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If the file exists or cannot be written.
 */
async function writeNew(path: string, text: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}
