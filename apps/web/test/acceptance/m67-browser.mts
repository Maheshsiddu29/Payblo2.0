// M6.7 browser acceptance (loopback lab only): balance states and recovery against the chain, the redesigned Accept payment
// flow on desktop and phones, wallet-based business sign-in (linked, unlinked, returning, ended), crypto checkout end to end
// and fiat isolation. Phase "paused": Core refuses new fiat collections (hosted's state). Phase "held": the operator
// authorized held-payment test collections, so a fiat invoice can be created and paid while its payout stays held.
// Usage: . env.sh; M67_PHASE=paused|held M6_ENGINE=chromium|webkit node m67-browser.mts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const lab = process.env.M6_LAB!;
const core = process.env.M6_CORE!;
const web = process.env.M6_WEB!;
const phase = process.env.M67_PHASE ?? "paused";
const engineName = process.env.M6_ENGINE ?? "chromium";
const out = process.env.M67_OUT ?? "fixture-evidence/m67";
if (!lab || !core || !web || !process.env.M6_PLAYWRIGHT) throw new Error("Source the M6.7 lab env.sh first.");
const { chromium, webkit } = await import(pathToFileURL(process.env.M6_PLAYWRIGHT).href);
const require = createRequire(path.join(core, "apps/api/package.json"));
const { createKeyPairFromBytes, getAddressFromPublicKey, partiallySignTransaction, getTransactionDecoder, getTransactionEncoder } = require("@solana/kit");
const { Client } = require("pg");
const wallets = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const shots = path.join(out, "screens", engineName);
await mkdir(shots, { recursive: true });
const results: Record<string, unknown> = { phase, engine: engineName, web, startedAt: new Date().toISOString(), checks: [] as unknown[] };
const check = (name: string, detail: unknown = true) => { (results.checks as unknown[]).push({ name, detail }); console.log("PASS", name); };

/** Inputs: owner - Wallet. Returns: Finalized USDC atomic balance on the lab ledger (sum of token accounts). Errors: RPC failure. */
async function chainUsdc(owner: string): Promise<string> {
  const r = await fetch("http://127.0.0.1:18896", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { mint: USDC }, { encoding: "jsonParsed", commitment: "confirmed" }] }) });
  const j = await r.json();
  return String(j.result.value.reduce((sum: bigint, a: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }) =>
    sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n));
}

/** Inputs: atomic - 6-decimal amount. Returns: Display text the app uses. Errors: None. */
const usdc = (atomic: string) => { const v = BigInt(atomic); const whole = v / 1_000_000n; const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, ""); return `${whole}${frac ? "." + frac : ""} USDC`; };

const browser = await (engineName === "webkit" ? webkit : chromium).launch({ executablePath: engineName === "webkit" ? process.env.M6_WEBKIT : process.env.M6_CHROMIUM });

type Runner = { page: any; context: any; data: { pageErrors: string[]; unexpectedHttp: { path: string; status: number }[] } };
/** Inputs: identity - Lab key. viewport - Size. Returns: A page with a local Wallet Standard test wallet. Errors: Missing key. */
async function walletPage(identity: string, viewport: { width: number; height: number }, storageState?: unknown): Promise<Runner> {
  const context = await browser.newContext({ viewport, colorScheme: "light", ...(storageState ? { storageState } : {}) });
  const keys = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(await readFile(path.join(lab, identity + ".json"), "utf8"))));
  const address = await getAddressFromPublicKey(keys.publicKey);
  const publicKey = Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  await context.exposeBinding("m6TestWalletSign", async ({ page }: { page: any }, input: number[], isMessage: boolean) => {
    if (new URL(page.url()).origin !== web) throw new Error("Test wallet refuses a non-lab origin.");
    const bytes = Uint8Array.from(input);
    if (isMessage) return Array.from(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes)));
    return Array.from(getTransactionEncoder().encode(await partiallySignTransaction([keys], getTransactionDecoder().decode(bytes))));
  });
  await context.addInitScript(({ address, publicKey }: { address: string; publicKey: number[] }) => {
    const account = { address, publicKey: Uint8Array.from(publicKey), chains: ["solana:devnet"], features: ["solana:signMessage", "solana:signTransaction"] };
    const w = window as unknown as { m6TestWalletSign: (b: number[], m: boolean) => Promise<number[]>; addEventListener: Window["addEventListener"] };
    const wallet = { version: "1.0.0", name: "M6 test wallet", icon: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", chains: account.chains, accounts: [account], features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => undefined },
      "solana:signMessage": { version: "1.0.0", signMessage: async ({ message }: { message: Uint8Array }) => [{ signedMessage: message,
        signature: Uint8Array.from(await w.m6TestWalletSign(Array.from(message), true)) }] },
      "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signTransaction: async ({ transaction }: { transaction: Uint8Array }) => [{
        signedTransaction: Uint8Array.from(await w.m6TestWalletSign(Array.from(transaction), false)) }] },
    } };
    w.addEventListener("wallet-standard:app-ready", (event: Event) => (event as CustomEvent).detail.register(wallet));
  }, { address, publicKey });
  await context.route((url: URL) => url.origin !== web, (route: any) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  const data = { pageErrors: [] as string[], unexpectedHttp: [] as { path: string; status: number }[] };
  page.on("pageerror", (error: Error) => data.pageErrors.push(error.message));
  page.on("response", (response: any) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/payblo-v2/") && response.status() >= 400) data.unexpectedHttp.push({ path: url.pathname.replace(/[0-9a-f-]{36}|[1-9A-HJ-NP-Za-km-z]{32,44}/g, ":id"), status: response.status() });
  });
  return { page, context, data };
}

/** Inputs: runner - Page. name - Screenshot name. Returns: Nothing. Errors: Screenshot failure. */
async function shot(runner: Runner, name: string, fullPage = false) {
  await runner.page.waitForTimeout(250);
  await runner.page.screenshot({ path: path.join(shots, `${phase}-${name}.png`), fullPage });
}

/** Inputs: page - Page. Returns: Personal sign-in completed. Errors: Timeout. */
async function connect(page: any, at = "/v2/wallet") {
  await page.goto(web + at);
  await page.getByRole("button", { name: "Connect M6 test wallet" }).click();
  await page.getByRole("button", { name: "Sign out" }).first().waitFor();
}

/** Inputs: page - Page. Returns: Whether an element's box is inside the viewport and not under the bottom navigation. Errors: None. */
async function fullyVisible(page: any, selector: string) {
  return page.evaluate((sel: string) => {
    const el = document.querySelector(sel); if (!el) return { ok: false, why: "missing" };
    const r = el.getBoundingClientRect(); const nav = document.querySelector(".glass-bottom");
    const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
    return { ok: r.top >= 0 && r.bottom <= Math.min(innerHeight, navTop) + 0.5, top: r.top, bottom: r.bottom, innerHeight, navTop, navShown: navTop < innerHeight };
  }, selector);
}

const DESKTOP = { width: 1280, height: 860 }, PHONE = { width: 375, height: 812 }, SMALL = { width: 320, height: 640 };
const runners: Runner[] = [];

try {
  // ---------------------------------------------------------------- B. Balance: displayed equals chain; failure and recovery
  {
    const customer = await walletPage("customer", PHONE); runners.push(customer);
    await connect(customer.page);
    await customer.page.goto(web + "/v2/home");
    const figure = customer.page.getByTestId("usdc-balance");
    await figure.waitFor();
    const chain = await chainUsdc(wallets.customer);
    assert.equal((await figure.innerText()).trim(), usdc(chain));
    check("B1 home balance equals the chain", { displayed: await figure.innerText(), chainAtomic: chain });
    await shot(customer, "balance-available-375");

    // Network failure on every read: no number on screen, automatic retries, then an explicit retry control.
    let failing = true; let reads = 0;
    await customer.page.route("**/api/payblo-v2/balances", (route: any) => { reads++; return failing ? route.abort("failed") : route.continue(); });
    await customer.page.goto(web + "/v2/assets");
    await customer.page.getByText("Balance unavailable").first().waitFor();
    assert.equal(await customer.page.getByTestId("usdc-balance").count(), 0, "no figure while the read fails");
    await customer.page.getByRole("button", { name: "Check balance again" }).waitFor({ timeout: 15_000 });
    assert.ok(reads >= 3, `automatic retries before asking (reads ${reads})`);
    assert.equal(await customer.page.getByText(/^0 USDC$/).count(), 0, "a failure is never shown as zero");
    check("B2 network failure: unavailable, retried automatically, never zero", { reads });
    await shot(customer, "balance-unavailable-375");
    failing = false;
    await customer.page.getByRole("button", { name: "Check balance again" }).click();
    await figure.waitFor();
    assert.equal((await figure.innerText()).trim(), usdc(await chainUsdc(wallets.customer)));
    check("B3 recovers on retry to the chain value");

    // Server/RPC failure (Core answers 503) recovers automatically once Core answers again.
    let serverFails = 2;
    await customer.page.unroute("**/api/payblo-v2/balances");
    await customer.page.route("**/api/payblo-v2/balances", (route: any) => serverFails-- > 0
      ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "RPC_UNAVAILABLE", message: "RPC unavailable", traceId: "00000000-0000-4000-8000-000000000000", retryable: true, field: null, details: null } }) })
      : route.continue());
    await customer.page.goto(web + "/v2/home");
    await figure.waitFor({ timeout: 15_000 });
    check("B4 RPC failure (503) recovers automatically after bounded retries");
    await customer.page.unroute("**/api/payblo-v2/balances");

    // Backgrounding: a read after returning from the background reflects a chain change made meanwhile.
    const other = await walletPage("other", PHONE); runners.push(other);
    await connect(other.page);
    const zero = other.page.getByTestId("usdc-balance");
    await other.page.goto(web + "/v2/home");
    await zero.waitFor();
    const otherChain = await chainUsdc(wallets.other);
    assert.equal((await zero.innerText()).trim(), usdc(otherChain));
    check("B5 second wallet balance equals the chain", { chainAtomic: otherChain });
    if (otherChain === "0") await shot(other, "balance-zero-375");
  }

  // ---------------------------------------------------------------- C/D. Accept payment, business sign-in
  const merchant = await walletPage("merchant", DESKTOP); runners.push(merchant);
  await connect(merchant.page);
  await merchant.page.goto(web + "/v2/merchant");
  await merchant.page.getByRole("heading", { name: "How will the customer pay?" }).waitFor();
  const options = merchant.page.locator(".glass-accept-option");
  assert.equal(await options.count(), 2, "exactly two options");
  assert.match(await options.nth(0).innerText(), /Crypto payment/);
  assert.match(await options.nth(1).innerText(), /Fiat payment/);
  assert.equal(await merchant.page.getByLabel(/access token/i).count(), 0, "no access token field anywhere");
  check("C1 Accept payment offers exactly crypto and fiat; no token entry");
  await shot(merchant, "accept-choice-desktop");
  await merchant.page.setViewportSize(PHONE);
  await shot(merchant, "accept-choice-375");
  await merchant.page.setViewportSize(DESKTOP);

  // Business sign-in with the linked wallet: one message, merchant statement, no token. While payouts are paused the
  // Accept choice does not offer fiat at all (no signature asked for in vain); the business is still reachable from Profile.
  if (phase === "paused") {
    assert.ok(await options.nth(1).isDisabled(), "fiat not offered while payouts are paused");
    assert.match(await options.nth(1).innerText(), /paused/i);
    check("C2a paused payouts: fiat labelled and not offered before any signature");
    await merchant.page.goto(web + "/v2/business/profile");
    await shot(merchant, "business-profile-desktop");
    await merchant.page.getByRole("button", { name: "Sign in to your business" }).click();
    await merchant.page.getByRole("button", { name: "Sign out of business" }).waitFor();
    await merchant.page.goto(web + "/v2/merchant?mode=fiat");
  } else {
    await options.nth(1).click();
    await merchant.page.getByRole("heading", { name: "Sign in to your business" }).waitFor();
    await shot(merchant, "fiat-sign-in-desktop");
    await merchant.page.getByRole("button", { name: "Sign in with wallet" }).click();
  }
  await (phase === "paused" ? merchant.page.getByRole("heading", { name: "Fiat payments paused" }) : merchant.page.getByRole("button", { name: "Create payment" })).waitFor();
  const merchantSession = await merchant.page.evaluate(async () => (await fetch("/api/payblo-v2/merchant/session")).json());
  if (phase === "paused") {
    assert.equal(await merchant.page.getByRole("button", { name: "Create payment" }).count(), 0, "no fiat amount entry while paused");
    check("C2 paused payouts: fiat creation refused with a clear label", { collections: merchantSession.collections });
    await shot(merchant, "fiat-paused-desktop");
  } else {
    await merchant.page.getByRole("button", { name: "Create payment" }).waitFor();
    check("C2 held test authorized: fiat amount entry available with the held label", { collections: merchantSession.collections });
  }
  assert.equal(merchantSession.access, "WALLET");
  assert.equal(merchantSession.walletAddress, wallets.merchant);
  const cookies = await merchant.context.cookies();
  const business = cookies.find((c: { name: string }) => c.name === "payblo_v2_merchant_session");
  assert.ok(business && business.httpOnly && business.sameSite === "Strict", "business session in an HttpOnly SameSite=Strict cookie");
  const stored = await merchant.page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + document.cookie);
  assert.ok(!stored.includes(business.value), "session token not readable by the page, nor in storage or the URL");
  check("D1 linked wallet opens the business with one signature; token only in an HttpOnly cookie", { access: merchantSession.access });

  // Returning merchant: same browser state, no new signature.
  const state = await merchant.context.storageState();
  const returning = await walletPage("merchant", PHONE, state); runners.push(returning);
  await returning.page.goto(web + "/v2/merchant?mode=fiat");
  await (phase === "paused" ? returning.page.getByRole("heading", { name: "Fiat payments paused" }) : returning.page.getByRole("button", { name: "Create payment" })).waitFor();
  assert.equal(await returning.page.getByRole("button", { name: "Sign in with wallet" }).count(), 0);
  await returning.page.getByRole("button", { name: "Sign out", exact: true }).waitFor();
  assert.match(await returning.page.locator(".glass-accept-mode").innerText(), /•••• 6789/, "the business header shows the verified destination");
  check("D2 returning merchant reopens the business without signing again");
  await shot(returning, `fiat-${phase === "paused" ? "paused" : "entry"}-375`);

  // Unauthorized wallet: signs, is refused, sees "not set up", gets no business cookie.
  const stranger = await walletPage("other", PHONE); runners.push(stranger);
  await connect(stranger.page);
  if (phase === "paused") {
    await stranger.page.goto(web + "/v2/business/profile");
    await stranger.page.getByRole("button", { name: "Sign in to your business" }).click();
    await stranger.page.getByText(/Not set up for this wallet/).first().waitFor();
  } else {
    await stranger.page.goto(web + "/v2/merchant?mode=fiat");
    await stranger.page.getByRole("button", { name: "Sign in with wallet" }).click();
    await stranger.page.getByRole("heading", { name: "Not set up for this wallet" }).waitFor();
  }
  assert.ok(!(await stranger.context.cookies()).some((c: { name: string; value: string }) => c.name === "payblo_v2_merchant_session" && c.value));
  assert.equal((await stranger.page.evaluate(async () => (await fetch("/api/payblo-v2/merchant/invoices")).status)), 401);
  await stranger.page.goto(web + "/v2/merchant");
  await stranger.page.getByText(/Not set up for this wallet/).waitFor();
  assert.ok(await stranger.page.locator(".glass-accept-option").nth(1).isDisabled(), "fiat is labelled and not offered");
  check("D3 unlinked wallet is refused after signing; fiat shown as not set up; business reads 401");
  await shot(stranger, "fiat-not-linked-375");

  // Ended session (operator revocation, same effect as expiry): the next business read asks to sign in again.
  const db = new Client({ connectionString: "postgres://m6_local@127.0.0.1:55546/payblo_m67" }); await db.connect();
  // The lab Core runs in its own per-start schema: the newest one holding this wallet's link.
  const schemas = (await db.query(`SELECT table_schema AS s FROM information_schema.tables WHERE table_name = 'v2_merchant_wallet_links'`)).rows.map((r: { s: string }) => r.s);
  let current = ""; let newest = 0;
  for (const s of schemas) {
    const row = (await db.query(`SELECT max(created_at) AS t FROM ${s}.v2_merchant_wallet_links WHERE wallet_address = $1`, [wallets.merchant])).rows[0];
    if (row.t && row.t.getTime() > newest) { newest = row.t.getTime(); current = s; }
  }
  await db.query(`SET search_path TO ${current}`);
  const ended = await walletPage("merchant", PHONE, state); runners.push(ended);
  await db.query(`UPDATE v2_merchant_sessions SET expires_at = now() + interval '1 second' WHERE wallet_address = $1 AND revoked_at IS NULL`, [wallets.merchant]);
  await ended.page.waitForTimeout(1500);
  await ended.page.goto(web + "/v2/business/profile");
  await ended.page.getByRole("button", { name: "Sign in to your business" }).waitFor();
  assert.equal(await ended.page.getByRole("button", { name: "Sign out of business" }).count(), 0);
  check("D4 expired business session: signed out, asked to sign in again");
  await db.end();
  // Re-open the business on the desktop merchant (its session just expired too).
  await merchant.page.goto(web + "/v2/business/profile");
  await merchant.page.getByRole("button", { name: "Sign in to your business" }).click();
  await merchant.page.getByRole("button", { name: "Sign out of business" }).waitFor();

  // ---------------------------------------------------------------- Crypto checkout end to end
  const buyerBefore = await chainUsdc(wallets.customer);
  const merchantBefore = await chainUsdc(wallets.merchant);
  const seller = await walletPage("merchant", SMALL); runners.push(seller);
  await connect(seller.page);
  await seller.page.goto(web + "/v2/merchant?mode=crypto");
  await seller.page.getByRole("button", { name: "1", exact: true }).click();
  const nameField = seller.page.getByRole("textbox", { name: "Business name shown to the customer" });
  if (!(await nameField.inputValue())) await nameField.fill("Corner Coffee");
  const terms = seller.page.getByRole("checkbox");
  if (await terms.count()) await terms.check();
  await shot(seller, "crypto-amount-320");
  await seller.page.getByRole("button", { name: "Create payment" }).click();
  const codeEl = seller.page.locator(".glass-payment-code");
  await codeEl.waitFor();
  const code = (await codeEl.innerText()).replace(/\D/g, "");
  const codeBox = await fullyVisible(seller.page, ".glass-payment-code");
  const qrBox = await fullyVisible(seller.page, ".glass-qr");
  assert.ok(codeBox.ok && qrBox.ok && !codeBox.navShown, `code and whole QR visible at first view on 320x640: ${JSON.stringify({ codeBox, qrBox })}`);
  check("C3 focused crypto invoice: code and whole QR visible at 320x640, no navigation over them", { codeBox, qrBox });
  await shot(seller, "crypto-invoice-320");
  for (const [size, label] of [[PHONE, "375"], [DESKTOP, "desktop"]] as const) {
    await seller.page.setViewportSize(size);
    const v = await fullyVisible(seller.page, ".glass-qr");
    assert.ok(v.ok, `QR visible at ${label}`);
    await shot(seller, `crypto-invoice-${label}`);
  }
  const buyer = await walletPage("customer", PHONE); runners.push(buyer);
  await connect(buyer.page);
  await buyer.page.goto(web + "/v2/link");
  await buyer.page.getByLabel("Six-digit payment code").fill(code);
  const pay = buyer.page.getByRole("button", { name: "Pay", exact: true });
  await pay.waitFor();
  await buyer.page.locator("dd").filter({ hasText: /USDC/ }).first().waitFor();
  await buyer.page.waitForFunction(() => !document.querySelector("dl .glass-pending, dl [aria-busy='true']"), undefined, { timeout: 8_000 }).catch(() => undefined);
  await shot(buyer, "checkout-review-375");
  const balanceRow = await buyer.page.locator("dt", { hasText: "Wallet balance" }).locator("xpath=following-sibling::dd").innerText();
  assert.equal(balanceRow.trim(), usdc(buyerBefore), "checkout shows the wallet balance (equal to chain) before paying");
  check("B6 checkout shows the chain balance before the customer taps Pay", { shown: balanceRow });
  await pay.click();
  await buyer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 40_000 });
  await seller.page.getByRole("heading", { name: "Paid", exact: true }).waitFor({ timeout: 40_000 });
  await seller.page.setViewportSize(PHONE);
  await shot(seller, "crypto-paid-375");
  await shot(buyer, "checkout-success-375");
  for (let i = 0; i < 40 && (await chainUsdc(wallets.customer)) === buyerBefore; i++) await new Promise((r) => setTimeout(r, 500));
  const buyerAfter = await chainUsdc(wallets.customer), merchantAfter = await chainUsdc(wallets.merchant);
  assert.equal(BigInt(buyerBefore) - BigInt(buyerAfter), 1_000_000n, "customer debited exactly 1 USDC");
  assert.equal(BigInt(merchantAfter) - BigInt(merchantBefore), 1_000_000n, "merchant credited exactly 1 USDC");
  await buyer.page.goto(web + "/v2/home");
  await buyer.page.getByTestId("usdc-balance").waitFor();
  await buyer.page.waitForFunction((expected: string) => document.querySelector("[data-testid=usdc-balance]")?.textContent?.trim() === expected, usdc(buyerAfter), { timeout: 10_000 });
  check("C4 crypto checkout: exactly 1 USDC moved; home balance after payment equals the chain", { buyerBefore, buyerAfter, merchantBefore, merchantAfter });

  // ---------------------------------------------------------------- Fiat checkout (held phase) and isolation
  if (phase === "held") {
    await merchant.page.goto(web + "/v2/merchant?mode=fiat");
    await merchant.page.getByRole("button", { name: "2", exact: true }).click();
    await merchant.page.getByText(/Controlled held-payment test/).waitFor();
    await shot(merchant, "fiat-amount-desktop");
    await merchant.page.getByRole("button", { name: "Create payment" }).click();
    const fiatCode = merchant.page.locator(".glass-payment-code");
    await fiatCode.waitFor();
    const fcode = (await fiatCode.innerText()).replace(/\D/g, "");
    await shot(merchant, "fiat-invoice-desktop");
    await merchant.page.setViewportSize(SMALL);
    const fv = await fullyVisible(merchant.page, ".glass-qr");
    assert.ok(fv.ok, `fiat QR visible at 320x640 ${JSON.stringify(fv)}`);
    await shot(merchant, "fiat-invoice-320");
    await buyer.page.goto(web + "/v2/link");
    await buyer.page.getByLabel("Six-digit payment code").fill(fcode);
    await buyer.page.getByRole("button", { name: "Pay", exact: true }).click();
    // A fiat invoice's customer screen reports the verified crypto leg and the held USD settlement.
    await buyer.page.getByRole("heading", { name: "Crypto payment verified" }).waitFor({ timeout: 40_000 });
    await buyer.page.getByText(/USD settlement held/).waitFor();
    await shot(buyer, "fiat-customer-paid-held-375");
    await merchant.page.getByText(/USD payout held|payout held|settlement held/i).first().waitFor({ timeout: 40_000 });
    await merchant.page.setViewportSize(PHONE);
    await shot(merchant, "fiat-paid-held-375");
    check("C5 fiat checkout (authorized held test): customer paid; payout held and labelled");
    // Isolation: the crypto (wallet) and fiat (business) invoice lists, read exactly as the app reads them, share no invoice.
    const lists = await merchant.page.evaluate(async () => {
      const crypto = await fetch("/api/payblo-v2/payment-requests?limit=50"); const fiat = await fetch("/api/payblo-v2/merchant/invoices");
      return { cryptoStatus: crypto.status, fiatStatus: fiat.status, crypto: await crypto.json(), fiat: await fiat.json() };
    });
    assert.equal(lists.cryptoStatus, 200); assert.equal(lists.fiatStatus, 200);
    const cryptoIds = new Set((lists.crypto.items ?? []).map((i: { requestId: string }) => i.requestId));
    const fiatIds = (lists.fiat.items ?? []).map((i: { request: { requestId: string } }) => i.request.requestId);
    assert.ok(cryptoIds.size > 0 && fiatIds.length > 0, JSON.stringify({ crypto: cryptoIds.size, fiat: fiatIds.length }));
    assert.equal(fiatIds.filter((id: string) => cryptoIds.has(id)).length, 0, "no invoice appears in both lists");
    check("C6 crypto and fiat invoices are listed separately", { crypto: cryptoIds.size, fiat: fiatIds.length });
  }

  for (const r of runners) assert.deepEqual(r.data.pageErrors, [], "no page errors");
  results.unexpectedHttp = runners.flatMap((r) => r.data.unexpectedHttp);
  results.passed = true;
} catch (error) {
  results.passed = false;
  results.error = String((error as Error).stack ?? error);
  console.error(error);
  for (const [i, r] of runners.entries()) await r.page.screenshot({ path: path.join(shots, `${phase}-FAILURE-${i}.png`), fullPage: true }).catch(() => undefined);
} finally {
  results.finishedAt = new Date().toISOString();
  await writeFile(path.join(out, `browser-${phase}-${engineName}.json`), JSON.stringify(results, null, 1));
  await browser.close();
}
process.exit(results.passed ? 0 : 1);
