import { homedir } from "node:os";
import { join } from "node:path";
import { createFeePayer, designateSigner, loadFeePayer, parseSigningEnvironment } from "./fee-payer-key.ts";
import { parseCluster } from "@payblo/shared/v2";

/**
 * Creates Payblo's devnet fee-payer key outside the repository. It writes
 * fee-payer.json (mode 600), its cluster binding and a devnet configuration
 * file into a directory of mode 700, then confirms that the key loads on
 * devnet and is refused on mainnet. It prints only the public address and
 * the paths. It never funds, signs or sends anything, and never overwrites.
 *
 * Environment:
 *   PAYBLO_DEVNET_SECRETS_DIR  target directory (default ~/.config/payblo/secrets/solana-devnet)
 *   V2_RPC_URLS                devnet RPC URLs for the configuration file (default the public endpoint)
 *
 * Run: node src/v2/devnet-keygen.ts
 *
 * Mainnet sponsor (dedicated key, separate directory): `node src/v2/devnet-keygen.ts --cluster solana-mainnet`
 * with V2_RPC_URLS listing two independent mainnet endpoints. Default directory
 * ~/.config/payblo/secrets/solana-mainnet-sponsor (PAYBLO_MAINNET_SECRETS_DIR). The key is checked to be
 * refused on devnet, and the configuration keeps V2_MAINNET_ENABLED=false. Generating it needs owner approval;
 * funding it is a separate approval.
 *
 * Designation: `node src/v2/devnet-keygen.ts --designate local|hosted` changes
 * only the binding, so that only that kind of runtime may sign with the key
 * from now on. Stop the runtime that has been signing first.
 */
async function main(): Promise<void> {
  const clusterAt = process.argv.indexOf("--cluster");
  const cluster = clusterAt === -1 ? "solana-devnet" : parseCluster(process.argv[clusterAt + 1], "--cluster");
  const other = cluster === "solana-mainnet" ? "solana-devnet" : "solana-mainnet";
  const dir = cluster === "solana-mainnet"
    ? process.env.PAYBLO_MAINNET_SECRETS_DIR?.trim() || join(homedir(), ".config", "payblo", "secrets", "solana-mainnet-sponsor")
    : process.env.PAYBLO_DEVNET_SECRETS_DIR?.trim() || join(homedir(), ".config", "payblo", "secrets", "solana-devnet");
  const designateAt = process.argv.indexOf("--designate");
  if (designateAt !== -1) {
    const environment = parseSigningEnvironment(process.argv[designateAt + 1]);
    const binding = await designateSigner(join(dir, "fee-payer.json"), environment);
    const loaded = await loadFeePayer(join(dir, "fee-payer.json"), cluster, environment);
    process.stdout.write(`address:     ${loaded.address}\nsigning:     ${binding.signingEnvironment} since ${binding.signingSince}\n`);
    return;
  }
  const defaultUrls = cluster === "solana-mainnet" ? "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com" : "https://api.devnet.solana.com";
  const rpcUrls = (process.env.V2_RPC_URLS ?? defaultUrls).split(",").map((u) => u.trim()).filter((u) => u.length > 0);
  const created = await createFeePayer(dir, cluster, rpcUrls);
  let otherRefused = false;
  try {
    await loadFeePayer(created.keyPath, other);
  } catch {
    otherRefused = true;
  }
  if (!otherRefused) throw new Error(`the new key was not refused on ${other}`);
  process.stdout.write([
    `address:       ${created.address}`,
    `configuration: ${created.envPath}`,
    `key file:      ${created.keyPath} (mode 600; never share or print it)`,
    `${other} check: refused`,
    "",
  ].join("\n"));
}

main().catch((error: unknown) => {
  process.stderr.write(`devnet key creation failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
