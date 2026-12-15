import { address, createSolanaRpc } from "@solana/kit";
import { CLUSTER_PROFILES, worstCaseFeeLamports } from "@payblo/shared/v2";
import { associatedTokenAccount } from "./intents.ts";

/**
 * Read-only devnet readiness check. It never creates a key, signs, requests
 * an airdrop or sends a transaction. It reads, for each configured RPC
 * endpoint, the network identity, commitment support and history access;
 * the USDC mint; and, when addresses are given, the sponsor's SOL balance
 * and the merchant's and customer's USDC accounts.
 *
 * Environment:
 *   V2_RPC_URLS             comma-separated devnet RPC URLs (URLs are never printed)
 *   V2_FEE_PAYER_ADDRESS    optional sponsor public address (not the key file)
 *   V2_MERCHANT_WALLET      optional merchant wallet address
 *   V2_CUSTOMER_WALLET      optional customer wallet address
 *   V2_TEST_AMOUNT_ATOMIC   optional invoice amount in USDC atomic units (default 4500000)
 *
 * Run: node src/v2/devnet-preflight.ts
 */

type Check = { name: string; ok: boolean; detail: string };

const DEVNET = CLUSTER_PROFILES["solana-devnet"];
const USDC = DEVNET.settlementAssets[0]!;
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

/**
 * Runs the checks and prints a report. Exit code 1 when a required check fails.
 *
 * Inputs: environment.
 *
 * Returns: nothing.
 *
 * Errors: None: failures are reported as checks.
 */
async function main(): Promise<void> {
  const urls = (process.env.V2_RPC_URLS ?? "").split(",").map((u) => u.trim()).filter((u) => u.length > 0);
  if (urls.length === 0) {
    process.stderr.write("Set V2_RPC_URLS to at least one devnet RPC URL.\n");
    process.exit(2);
  }
  record("independent endpoints", urls.length >= 2, `${urls.length} configured; two are needed for full-strength non-inclusion proofs`);
  const rpcs = urls.map((url) => createSolanaRpc(url));

  for (const [index, rpc] of rpcs.entries()) {
    const label = `rpc-${index + 1}`;
    try {
      const genesis = await rpc.getGenesisHash().send();
      record(`${label} network identity`, genesis === DEVNET.genesisHash, `genesis ${genesis}`);
      const heights = await Promise.all((["processed", "confirmed", "finalized"] as const).map((commitment) => rpc.getBlockHeight({ commitment }).send()));
      record(`${label} commitments`, heights.every((h) => h > 0n), `block heights processed/confirmed/finalized ${heights.join("/")}`);
      const history = await rpc.getSignaturesForAddress(address(USDC.mint), { limit: 1000, commitment: "finalized" }).send();
      const oldest = history.at(-1);
      let transactionRead = false;
      if (oldest !== undefined) {
        const tx = await rpc.getTransaction(oldest.signature, { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }).send();
        const status = await rpc.getSignatureStatuses([oldest.signature], { searchTransactionHistory: true }).send();
        transactionRead = tx !== null && status.value[0] !== null;
      }
      record(`${label} transaction history`, history.length > 0 && transactionRead,
        `${history.length} signatures by address; oldest read back with getTransaction and getSignatureStatuses(searchTransactionHistory)`);
    } catch (error) {
      record(`${label} reachable`, false, error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[url]") : "failed");
    }
  }

  const rpc = rpcs[0]!;
  try {
    const mint = await rpc.getAccountInfo(address(USDC.mint), { encoding: "jsonParsed" }).send();
    const parsed = (mint.value?.data as { parsed?: { type?: string; info?: { decimals?: number; isInitialized?: boolean } } } | undefined)?.parsed;
    record("USDC mint", String(mint.value?.owner) === USDC.tokenProgram && parsed?.type === "mint" && parsed.info?.decimals === USDC.decimals && parsed.info?.isInitialized === true,
      `${USDC.mint}: owner ${mint.value?.owner}, decimals ${parsed?.info?.decimals}, initialized ${parsed?.info?.isInitialized}`);
  } catch {
    record("USDC mint", false, "could not read the mint");
  }

  const rentFloor = await rpc.getMinimumBalanceForRentExemption(0n).send();
  const perPayment = worstCaseFeeLamports(2, 20_000, BigInt(process.env.V2_COMPUTE_UNIT_PRICE ?? "100000"));
  record("sponsor cost per payment", true, `worst case ${perPayment} lamports; the sponsor account must keep at least ${rentFloor} lamports (rent-exempt minimum)`);

  const sponsor = (process.env.V2_FEE_PAYER_ADDRESS ?? "").trim();
  if (sponsor.length > 0) {
    const balance = (await rpc.getBalance(address(sponsor), { commitment: "confirmed" }).send()).value;
    const needed = rentFloor + perPayment;
    record("sponsor balance", balance >= needed, `${balance} lamports; at least ${needed} for one payment`);
  }
  const amount = BigInt(process.env.V2_TEST_AMOUNT_ATOMIC ?? "4500000");
  for (const [role, wallet] of [["merchant", process.env.V2_MERCHANT_WALLET], ["customer", process.env.V2_CUSTOMER_WALLET]] as const) {
    const owner = (wallet ?? "").trim();
    if (owner.length === 0) continue;
    const ata = await associatedTokenAccount(owner, USDC.mint);
    const info = await rpc.getAccountInfo(address(ata), { encoding: "jsonParsed", commitment: "confirmed" }).send();
    const token = (info.value?.data as { parsed?: { info?: { owner?: string; mint?: string; tokenAmount?: { amount?: string } } } } | undefined)?.parsed?.info;
    const exists = info.value !== null && String(info.value.owner) === USDC.tokenProgram && token?.mint === USDC.mint && token?.owner === owner;
    const held = BigInt(token?.tokenAmount?.amount ?? "0");
    record(`${role} USDC account`, exists && (role === "merchant" || held >= amount),
      exists ? `${ata} exists, holds ${held} atomic USDC${role === "customer" ? `; needs ${amount}` : ""}` : `${ata} does not exist yet`);
    if (role === "customer") {
      const sol = (await rpc.getBalance(address(owner), { commitment: "confirmed" }).send()).value;
      record("customer SOL", true, `${sol} lamports (the acceptance case expects 0)`);
    }
  }

  for (const check of checks) process.stdout.write(`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}\n`);
  process.exit(checks.every((c) => c.ok || c.name === "independent endpoints") ? 0 : 1);
}

await main();
