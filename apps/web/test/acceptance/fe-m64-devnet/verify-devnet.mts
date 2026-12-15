// Read-only devnet checks for FE-M6.4 physical acceptance. Prints results only, never an RPC URL or key.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const core = "/private/tmp/payblo-m6/core-fc0e313";
const require = createRequire(core + "/apps/api/package.json");
const kit = require("@solana/kit");
const env = (p: string) => Object.fromEntries(readFileSync(p, "utf8").split("\n").filter((l) => /^[A-Za-z0-9_]+\s*=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim().replace(/^"|"$/g, "")]));
const urls = (process.env.FE64_RPC_URLS ?? env(process.env.HOME + "/.config/payblo/secrets/solana-devnet/v2-devnet.env").V2_RPC_URLS).split(",");
const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const wallets = process.argv.slice(2);
const out: Record<string, unknown> = {};
for (const [i, url] of urls.entries()) {
  const rpc = kit.createSolanaRpc(url);
  const label = `rpc-${i + 1} (${new URL(url).hostname})`;
  const genesis = await rpc.getGenesisHash().send();
  const mint = (await rpc.getAccountInfo(kit.address(USDC), { encoding: "jsonParsed" }).send()).value;
  const r: Record<string, unknown> = { genesisIsDevnet: genesis === DEVNET, usdcMint: { owner: mint?.owner, decimals: mint?.data?.parsed?.info?.decimals, isInitialized: mint?.data?.parsed?.info?.isInitialized } };
  for (const w of wallets) {
    const lamports = (await rpc.getBalance(kit.address(w)).send()).value;
    const accounts = (await rpc.getTokenAccountsByOwner(kit.address(w), { mint: kit.address(USDC) }, { encoding: "jsonParsed" }).send()).value;
    r[w] = { sol: Number(lamports) / 1e9, usdcAccounts: accounts.map((a: any) => ({ account: a.pubkey, usdc: a.account.data.parsed.info.tokenAmount.uiAmountString, owner: a.account.data.parsed.info.owner })) };
  }
  out[label] = r;
}
console.log(JSON.stringify(out, null, 1));
