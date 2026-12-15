/**
 * Lab only: lets a physical test wallet (for example the owner's Phantom) pay and receive in the local acceptance lab.
 *
 * The lab runs a loopback Solana validator that clones nothing from devnet, so a real wallet has no SOL and no USDC
 * account there, and Core correctly refuses it as a recipient ("cannot receive USDC yet", FE-M6.4 §7). This script
 * airdrops local SOL to the address and creates its associated USDC account on the loopback ledger, minting local test
 * USDC with the lab's own mint authority. It never touches devnet or mainnet: it refuses any RPC that is not the
 * loopback validator, and any ledger whose genesis is devnet's or mainnet's.
 *
 * Usage:
 *   M6_CORE=<Core snapshot> M6_LAB=<lab dir> node apps/web/test/acceptance/lab-provision-wallet.mts <address> [usdc=20] [sol=1]
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const core = process.env.M6_CORE;
const lab = process.env.M6_LAB;
const [walletAddress, usdcText = "20", solText = "1"] = process.argv.slice(2);
if (!core || !lab || !walletAddress) throw new Error("Usage: M6_CORE=… M6_LAB=… node lab-provision-wallet.mts <address> [usdc] [sol]");
if (!/^\d{1,4}(\.\d{1,6})?$/u.test(usdcText) || !/^\d{1,2}(\.\d{1,9})?$/u.test(solText)) throw new Error("USDC up to 9999 and SOL up to 99.");
const RPC = process.env.M6_RPC ?? "http://127.0.0.1:18896";
if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(RPC)) throw new Error("Refusing: only the loopback lab validator may be used.");
const PUBLIC_GENESIS = ["EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"];
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

const require = createRequire(path.join(core, "apps/api/package.json"));
const kit = require("@solana/kit");
const token = require("@solana-program/token");
const rpc = kit.createSolanaRpc(RPC);
const genesis = await rpc.getGenesisHash().send();
if (PUBLIC_GENESIS.includes(genesis)) throw new Error("Refusing: this RPC serves a public Solana cluster.");

const owner = kit.address(walletAddress);
const authority = await kit.createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(await readFile(path.join(lab, "authority.json"), "utf8"))));
const [ata] = await token.findAssociatedTokenPda({ owner, mint: kit.address(USDC), tokenProgram: token.TOKEN_PROGRAM_ADDRESS });
const toAtomic = (text: string, decimals: number) => {
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
};

const lamports = toAtomic(solText, 9);
if (lamports > 0n) {
  const signature = await rpc.requestAirdrop(owner, kit.lamports(lamports)).send();
  for (let i = 0; i < 60; i += 1) {
    const [status] = (await rpc.getSignatureStatuses([signature]).send()).value;
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
const message = kit.pipe(
  kit.createTransactionMessage({ version: 0 }),
  (m: unknown) => kit.setTransactionMessageFeePayerSigner(authority, m),
  (m: unknown) => kit.setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
  (m: unknown) => kit.appendTransactionMessageInstructions([
    token.getCreateAssociatedTokenIdempotentInstruction({ payer: authority, ata, owner, mint: kit.address(USDC), tokenProgram: token.TOKEN_PROGRAM_ADDRESS }),
    ...(toAtomic(usdcText, 6) > 0n ? [token.getMintToCheckedInstruction({ mint: kit.address(USDC), token: ata, mintAuthority: authority,
      amount: toAtomic(usdcText, 6), decimals: 6 })] : []),
  ], m),
);
const signed = await kit.signTransactionMessageWithSigners(message);
await kit.sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: kit.createSolanaRpcSubscriptions(RPC.replace("http", "ws").replace(/:(\d+)$/u, (_: string, port: string) => `:${Number(port) + 1}`)) })(
  signed, { commitment: "confirmed" });
const account = await rpc.getTokenAccountBalance(ata, { commitment: "confirmed" }).send();
console.log(JSON.stringify({ ledger: "loopback lab", wallet: walletAddress, usdcAccount: ata, usdc: account.value.uiAmountString,
  solLamports: String((await rpc.getBalance(owner, { commitment: "confirmed" }).send()).value) }));
