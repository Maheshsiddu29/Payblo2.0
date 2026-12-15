// Devnet runtime smoke (no funds, no owner wallet): throwaway keys sign only the sign-in message.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const web = process.argv[2] ?? "http://localhost:3216";
const dir = "/private/tmp/payblo-m6-fe64/devnet/smoke";
const require = createRequire("/private/tmp/payblo-m6/core-fc0e313/apps/api/package.json");
const { createKeyPairFromBytes, getAddressFromPublicKey } = require("@solana/kit");
const { chromium } = await import(pathToFileURL(process.env.M6_PLAYWRIGHT!).href);
const browser = await chromium.launch({ executablePath: process.env.M6_CHROMIUM });
async function page(identity: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 860 } });
  const keys = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(await readFile(`${dir}/${identity}.json`, "utf8"))));
  const address = await getAddressFromPublicKey(keys.publicKey);
  const publicKey = Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  await context.exposeBinding("smokeSign", async (_: unknown, input: number[]) => Array.from(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, Uint8Array.from(input)))));
  await context.addInitScript(({ address, publicKey }: any) => {
    const account = { address, publicKey: Uint8Array.from(publicKey), chains: ["solana:devnet"], features: ["solana:signMessage", "solana:signTransaction"] };
    const wallet: any = { version: "1.0.0", name: "Smoke wallet", icon: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", chains: account.chains, accounts: [account], features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => undefined },
      "solana:signMessage": { version: "1.0.0", signMessage: async ({ message }: any) => [{ signedMessage: message, signature: Uint8Array.from(await (window as any).smokeSign(Array.from(message))) }] },
      "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signTransaction: async () => { throw new Error("smoke never signs transactions"); } } } };
    const register = (api: any) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", (e: any) => register(e.detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  }, { address, publicKey });
  const p = await context.newPage();
  p.setDefaultTimeout(30_000);
  await p.goto(web + "/v2/wallet");
  await p.getByRole("button", { name: "Connect Smoke wallet" }).click();
  await p.getByRole("button", { name: "Sign out" }).waitFor();
  return { p, address };
}
const merchant = await page("merchant");
await merchant.p.goto(web + "/v2/merchant");
await merchant.p.getByRole("button", { name: "1", exact: true }).click();
await merchant.p.getByRole("textbox", { name: "Merchant name" }).fill("Devnet smoke");
await merchant.p.getByRole("checkbox").check();
await merchant.p.getByRole("button", { name: "Create payment" }).click();
const code = (await merchant.p.locator(".glass-payment-code").innerText()).replace(/\D/gu, "");
const customer = await page("customer");
await customer.p.goto(web + "/v2/request");
await customer.p.getByText(customer.address, { exact: true }).waitFor();
const link = await customer.p.evaluate(() => (document.querySelector("[aria-label='Scan to send USDC to this wallet with Payblo']") ? location.origin : null));
await customer.p.goto(web + "/v2/link");
await customer.p.getByLabel("Six-digit payment code").fill(code);
await customer.p.getByRole("heading", { name: "Devnet smoke" }).waitFor();
await customer.p.getByRole("heading", { name: "This merchant can’t receive USDC yet" }).waitFor();
const features = await customer.p.evaluate(async () => (await fetch("/api/payblo-v2/features")).json());
console.log(JSON.stringify({ origin: link, signedIn: [merchant.address, customer.address], invoiceCode: "found", checkout: "refusal shown (throwaway merchant has no USDC account)", features }));
assert.equal(features.cluster, "solana-devnet");
await browser.close();
