/**
 * FE-M6.4 browser acceptance (Chromium and WebKit, automated; not physical): Personal and Merchant onboarding, persistent
 * wallet sessions, experience switching, the personal receiving QR and amount requests, personal and merchant histories,
 * native camera capture (iPhone Phantom emulated), QR image import, and recipient eligibility with recovery.
 *
 * Runs against the isolated lab only: a loopback validator, a scratch database schema, fixture prices, and lab keys.
 *
 * Usage (see docs/v2/FE_M6_4_ACCEPTANCE.md):
 *   M6_LAB=… M6_CORE=… M6_WEB=http://localhost:3216 M6_PLAYWRIGHT=… M6_CHROMIUM=… M6_WEBKIT=… [M6_ENGINE=chromium|webkit]
 *   node apps/web/test/acceptance/fe-m64-browser.mts
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const lab = process.env.M6_LAB;
const core = process.env.M6_CORE;
const web = process.env.M6_WEB;
if (!lab || !core || !web || !process.env.M6_PLAYWRIGHT) throw new Error("Set M6_LAB, M6_CORE, M6_WEB and M6_PLAYWRIGHT.");
if (!/^http:\/\/localhost:\d+$/u.test(web)) throw new Error("FE-M6.4 acceptance runs only against a local lab origin.");
const { chromium, webkit } = await import(pathToFileURL(process.env.M6_PLAYWRIGHT).href);
const require = createRequire(path.join(core, "apps/api/package.json"));
const { createKeyPairFromBytes, getAddressFromPublicKey, partiallySignTransaction, getTransactionDecoder, getTransactionEncoder } = require("@solana/kit");
const evidence = path.join(lab, "fe64");
await mkdir(evidence, { recursive: true });
const here = path.dirname(fileURLToPath(import.meta.url));
const results: Record<string, unknown>[] = [];
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Phantom/ios";

type Runner = Awaited<ReturnType<typeof walletPage>>;

/**
 * An instrumented page with a local test wallet that, unlike the M6 one, honours silent connect and can emit account
 * changes, so session persistence, account switches and disconnects are exercised.
 * Inputs: browser - Engine. identity - Lab key file. width - CSS pixels. label - Evidence name. options - iPhone Phantom emulation.
 * Returns: Page, context, address and counters. Errors: Missing key.
 */
async function walletPage(browser: any, identity: string, width: number, label: string, options: { iphonePhantom?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme: width % 2 ? "dark" : "light",
    ...(options.iphonePhantom ? { userAgent: IPHONE_UA, hasTouch: true, isMobile: browser.browserType().name() === "chromium" } : {}) });
  const keys = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(await readFile(path.join(lab, identity + ".json"), "utf8"))));
  const address = await getAddressFromPublicKey(keys.publicKey);
  const publicKey = Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  const data = { label, identity, width, signs: 0, pageErrors: [] as string[], unexpectedHttp: [] as unknown[], auth: { challenges: 0, sessions: 0 },
    quotes: 0, intentsCreated: 0, sessionReads: 0, cancelledPrefetches: 0 };
  await context.exposeBinding("feTestWalletSign", async ({ page }: any, input: number[], isMessage: boolean) => {
    if (new URL(page.url()).origin !== web) throw new Error("Test wallet refuses a non-lab origin.");
    const bytes = Uint8Array.from(input);
    if (isMessage) return Array.from(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes)));
    data.signs += 1;
    const signed = await partiallySignTransaction([keys], getTransactionDecoder().decode(bytes));
    return Array.from(getTransactionEncoder().encode(signed));
  });
  await context.addInitScript(({ address, publicKey, iphonePhantom }: any) => {
    if (iphonePhantom) {
      // Phantom's in-app browser on iPhone: injected provider, and file inputs that support the capture attribute.
      (window as any).phantom = { solana: { isPhantom: true } };
      if (!("capture" in HTMLInputElement.prototype)) Object.defineProperty(HTMLInputElement.prototype, "capture", { value: "", writable: true, configurable: true });
    }
    const account = { address, publicKey: Uint8Array.from(publicKey), chains: ["solana:devnet"], features: ["solana:signMessage", "solana:signTransaction"] };
    const listeners = new Set<(event: { accounts: unknown[] }) => void>();
    const wallet: any = {
      version: "1.0.0", name: "M6 test wallet", icon: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", chains: account.chains, accounts: [] as unknown[],
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => { wallet.accounts = [account]; (window as any).feConnects = ((window as any).feConnects ?? 0) + 1; return { accounts: [account] }; } },
        "standard:events": { version: "1.0.0", on: (_name: string, listener: any) => { listeners.add(listener); return () => listeners.delete(listener); } },
        "solana:signMessage": { version: "1.0.0", signMessage: async ({ message }: any) => [{ signedMessage: message,
          signature: Uint8Array.from(await (window as any).feTestWalletSign(Array.from(message), true)) }] },
        "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signTransaction: async ({ transaction }: any) => [{
          signedTransaction: Uint8Array.from(await (window as any).feTestWalletSign(Array.from(transaction), false)) }] },
      },
    };
    (window as any).feEmitAccounts = (present: boolean) => { wallet.accounts = present ? [account] : []; listeners.forEach((listener) => listener({ accounts: wallet.accounts })); };
    const register = (api: any) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", (event: any) => register(event.detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    (window as any).feShifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as any) if (!entry.hadRecentInput) (window as any).feShifts.push({ value: entry.value,
        nodes: entry.sources.map(({ node }: any) => node?.textContent?.trim().slice(0, 60) || node?.nodeName) });
    }).observe({ type: "layout-shift", buffered: true });
  }, { address, publicKey, iphonePhantom: Boolean(options.iphonePhantom) });
  await context.route((url: URL) => url.origin !== web, (route: any) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  page.on("pageerror", (error: Error) => {
    // WebKit reports a Next.js route prefetch (?_rsc=) cancelled by the test's next navigation as an access-control
    // error. It is not an application error; it is counted separately in the evidence.
    if (/\?_rsc=[\w-]+ due to access control checks\.$/u.test(error.message)) data.cancelledPrefetches += 1;
    else data.pageErrors.push(error.message);
  });
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/payblo-v2/auth/challenges") data.auth.challenges++;
    if (url.pathname === "/api/payblo-v2/auth/sessions") data.auth.sessions++;
    if (url.pathname === "/api/payblo-v2/auth/session" && request.method() === "GET") data.sessionReads++;
    if (/\/payment-intents\/[0-9a-f-]{36}\/quotes$/u.test(url.pathname)) data.quotes++;
    if (url.pathname === "/api/payblo-v2/payment-intents" && request.method() === "POST") data.intentsCreated++;
  });
  page.on("response", (response: any) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/payblo-v2/") && response.status() >= 400 && !(response.status() === 401 && url.pathname.endsWith("/session")) &&
        !(response.status() === 404 && url.pathname.includes("/payment-intents/by-reference/")) &&
        !(response.status() === 422 && url.pathname === "/api/payblo-v2/payment-intents" && label.includes("ineligible"))) data.unexpectedHttp.push({ path: url.pathname, status: response.status() });
  });
  return { page, context, data, address };
}

/** Inputs: runner - Page. scene - Name. extra - Measurements. Returns: Nothing. Errors: Page errors, clipping or a missing landmark. */
async function capture(runner: Runner, scene: string, extra: Record<string, unknown> = {}) {
  const { page, data } = runner;
  await page.waitForTimeout(250);
  const dom = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, main: document.querySelectorAll("main").length,
    shifts: (window as any).feShifts as { value: number; nodes: string[] }[] }));
  const cls = dom.shifts.reduce((sum, shift) => sum + shift.value, 0);
  await page.screenshot({ path: path.join(evidence, `${data.label}-${scene}.png`), fullPage: true });
  results.push({ label: data.label, scene, width: data.width, path: new URL(page.url()).pathname, cls: Number(cls.toFixed(4)),
    cancelledPrefetches: data.cancelledPrefetches, unexpectedHttp: data.unexpectedHttp,
    shifts: dom.shifts.filter((shift) => shift.value > 0.005), ...extra });
  assert.equal(dom.scrollWidth, dom.width, "horizontal clipping at " + data.label + " " + scene);
  assert.equal(dom.main, 1, "one main landmark");
  assert.deepEqual(data.pageErrors, [], "no page errors");
}

/** Inputs: page - Page. Returns: Signed in through the wallet screen. Errors: Timeout. */
async function connect(page: any) {
  await page.goto(web + "/v2/wallet");
  await page.getByRole("button", { name: "Connect M6 test wallet" }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
}

/** Inputs: page - Page. Returns: Bottom navigation labels. Errors: None. */
async function navigation(page: any): Promise<string[]> {
  return page.locator("nav[aria-label='Primary navigation'] a").allInnerTexts();
}

/**
 * A photo-like JPEG of a QR: a large, off-white frame with the QR in the middle and EXIF orientation 6, as a phone
 * camera produces. Inputs: page - Any page (for canvas). png - QR image. Returns: JPEG bytes. Errors: Canvas failure.
 */
async function photoOf(page: any, png: Buffer, size: [number, number] = [4032, 3024]): Promise<Buffer> {
  const jpeg: string = await page.evaluate(async ({ data, size }: any) => {
    const image = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob());
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = size;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#d9d6cf";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const side = Math.round(Math.min(canvas.width, canvas.height) * 0.45);
    context.drawImage(image, (canvas.width - side) / 2, (canvas.height - side) / 2, side, side);
    const blob: Blob = await new Promise((resolve) => canvas.toBlob((value) => resolve(value!), "image/jpeg", 0.88));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = "";
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  }, { data: png.toString("base64"), size });
  const bytes = Buffer.from(jpeg, "base64");
  // EXIF APP1 with Orientation = 6 (rotate 90°), inserted after SOI.
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0, 0, 0, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0, 0, 0, 0x06, 0x00, 0, 0, 0, 0, 0, 0]);
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
  return Buffer.concat([bytes.subarray(0, 2), app1, bytes.subarray(2)]);
}

/** Inputs: page - Page with the still-image buttons. button - Button name. file - Chosen file or none (cancel). Returns: Nothing. Errors: No file chooser. */
async function choose(page: any, button: string, file: { name: string; mimeType: string; buffer: Buffer } | null) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: button }).click()]);
  await chooser.setFiles(file ? [file] : []);
}

/** Inputs: page - Page after a scan. Returns: Scanner phase measures. Errors: None. */
async function scanMeasures(page: any) {
  return page.evaluate(() => Object.fromEntries(performance.getEntriesByType("measure").filter((entry) => entry.name.startsWith("payblo.scan."))
    .map((entry) => [entry.name.slice("payblo.scan.".length), Math.round(entry.duration)])));
}

/** Inputs: merchant - Signed-in merchant page. label - Invoice label. Returns: Checkout URL, payment code and QR image. Errors: Creation failure. */
async function createInvoice(merchant: Runner, label: string, amountKey = "1") {
  const { page } = merchant;
  await page.goto(web + "/v2/merchant");
  const code = page.locator(".glass-payment-code");
  await Promise.race([code.waitFor(), page.getByRole("textbox", { name: "Merchant name" }).waitFor()]);
  if (!await code.isVisible()) {
    await page.getByRole("button", { name: amountKey, exact: true }).click();
    await page.getByRole("textbox", { name: "Merchant name" }).fill(label);
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Create payment" }).click();
  }
  await code.waitFor();
  return { code: (await code.innerText()).replace(/\D/gu, ""), qr: await page.locator(".glass-qr").screenshot() as Buffer };
}

/** Inputs: address - Lab wallet. Returns: Its loopback USDC account created. Errors: Script failure. */
async function provision(address: string) {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(here, "lab-provision-wallet.mts"), address, "0", "0"],
    { env: { ...process.env, M6_CORE: core, M6_LAB: lab } });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

/** Inputs: browser - Engine. name - Engine name. Returns: Personal and merchant onboarding, persistence and switching. Errors: Assertion failures. */
async function onboarding(browser: any, name: string) {
  const person = await walletPage(browser, "customer", 390, name + "-personal");
  try {
    const { page, data } = person;
    await page.goto(web + "/v2");
    await page.getByText("How will you use Payblo?").waitFor();
    await capture(person, "chooser");
    await page.getByRole("link", { name: /Personal account/ }).click();
    await page.waitForURL(web + "/v2/wallet");
    await page.getByRole("button", { name: "Connect M6 test wallet" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    await page.getByRole("link", { name: "Continue" }).click();
    await page.waitForURL(web + "/v2/home");
    assert.deepEqual(await navigation(page), ["Home", "Pay", "Send", "Activity"]);
    // M6.6 D-01: the lab runs no lending, so no borrowing destination appears anywhere on Home.
    await page.waitForLoadState("networkidle").catch(() => undefined);
    assert.equal(await page.locator("a[href='/v2/lending']").count(), 0, "no borrowing entry where Core runs no lending");
    await page.getByRole("link", { name: "Request" }).waitFor();
    await capture(person, "personal-home");
    assert.deepEqual(data.auth, { challenges: 1, sessions: 1 });
    // Returning user, cold start: the welcome screen goes straight to their home; no new sign-in, wallet reattached silently.
    await page.goto(web + "/v2");
    await page.waitForURL(web + "/v2/home");
    await page.goto(web + "/v2/wallet");
    await page.getByText("Signed in", { exact: true }).waitFor();
    await page.getByRole("button", { name: /Reconnect/ }).waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);
    assert.equal(await page.getByRole("button", { name: /Reconnect/ }).count(), 0, "silently reattached");
    assert.deepEqual(data.auth, { challenges: 1, sessions: 1 }, "no repeated sign-in on refresh and navigation");
    // Wallet disconnect, then the same account returning.
    await page.evaluate(() => (window as any).feEmitAccounts(false));
    await page.getByText("The wallet disconnected. Reconnect before authorizing a payment.").waitFor();
    await capture(person, "wallet-disconnected");
    await page.evaluate(() => (window as any).feEmitAccounts(true));
    await page.getByRole("button", { name: /Reconnect/ }).waitFor({ state: "detached" });
    // Switch to Merchant without reconnecting.
    await page.goto(web + "/v2/profile");
    await page.getByRole("button", { name: "Switch to Merchant account" }).click();
    await page.waitForURL(web + "/v2/business");
    await page.waitForLoadState("networkidle");
    assert.deepEqual(await navigation(page), ["Home", "Accept", "Activity", "Profile"]);
    await page.getByRole("heading", { name: "Sales" }).waitFor();
    await capture(person, "merchant-home-after-switch");
    await page.reload();
    assert.deepEqual(await navigation(page), ["Home", "Accept", "Activity", "Profile"], "remembered across reloads");
    await page.goto(web + "/v2/business/profile");
    await page.getByRole("button", { name: "Switch to Personal account" }).click();
    await page.waitForURL(web + "/v2/home");
    await page.getByRole("link", { name: "Request" }).waitFor();
    await page.waitForLoadState("networkidle");
    assert.deepEqual(data.auth, { challenges: 1, sessions: 1 }, "switching never signs in again");
    // An ended backend session is noticed on return and asks for sign-in; nothing is bypassed.
    await person.context.clearCookies();
    await page.goto(web + "/v2/activity");
    await page.getByRole("button", { name: "Connect M6 test wallet" }).waitFor();
    await capture(person, "session-ended");
    results.push({ label: person.data.label, scene: "auth-counts", auth: data.auth, sessionReads: data.sessionReads });
  } finally { await person.context.close(); }
}

/** Inputs: browser - Engine. name - Engine name. Returns: Merchant onboarding, native capture payment, histories. Errors: Assertion failures. */
async function scanAndPay(browser: any, name: string) {
  const merchant = await walletPage(browser, "merchant", 430, name + "-merchant");
  const buyer = await walletPage(browser, "customer", 390, name + "-iphone-phantom", { iphonePhantom: true });
  try {
    await merchant.page.goto(web + "/v2");
    await merchant.page.getByRole("link", { name: /Merchant account/ }).click();
    await merchant.page.getByRole("button", { name: "Connect M6 test wallet" }).click();
    await merchant.page.getByRole("link", { name: "Continue" }).click();
    await merchant.page.waitForURL(web + "/v2/business");
    await merchant.page.getByRole("heading", { name: "Sales" }).waitFor();
    await capture(merchant, "business-home");
    const invoice = await createInvoice(merchant, "FE64 Pizza " + name);
    await capture(merchant, "accept-invoice");

    await connect(buyer.page);
    await buyer.page.goto(web + "/v2/home");
    const photo = await photoOf(buyer.page, invoice.qr);
    // Scan & Pay opens the phone camera directly (native capture): the photo is read on the device.
    const quotesBefore = buyer.data.quotes;
    await choose(buyer.page, "Scan & Pay", { name: "IMG_0001.JPG", mimeType: "image/jpeg", buffer: photo });
    await buyer.page.waitForURL(/\/pay\//u);
    const invoiceName = (await buyer.page.locator(".glass-flow-intro h2").first().innerText()).trim();
    const pay = buyer.page.getByRole("button", { name: "Pay", exact: true });
    await pay.waitFor();
    const timings = await scanMeasures(buyer.page);
    assert.ok(timings["qr-decode"] !== undefined && timings["decode-to-invoice"] !== undefined, JSON.stringify(timings));
    await capture(buyer, "native-capture-review", { scanTimingsMs: timings, photoBytes: photo.length, quotesForThisCheckout: buyer.data.quotes - quotesBefore });
    assert.equal(buyer.data.quotes - quotesBefore, 1, "one quote request per checkout");
    await pay.click();
    await buyer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 40_000 });
    assert.equal(buyer.data.signs, 1);
    await capture(buyer, "paid");
    // Merchant history: the verified collection is listed with its receipt.
    await merchant.page.goto(web + "/v2/business/activity");
    await merchant.page.getByLabel("Show", { exact: true }).selectOption("VERIFIED_COLLECTION");
    await merchant.page.getByRole("heading", { name: invoiceName }).first().waitFor();
    await capture(merchant, "verified-collections");
    await merchant.page.goto(web + "/v2/business");
    await merchant.page.getByText(/1 paid|[2-9] paid/u).first().waitFor();
    await capture(merchant, "sales-after-payment");
    // Repeated captures: cancel, an unsupported file and a photo without a QR each explain themselves; none navigates.
    await buyer.page.goto(web + "/v2/scan");
    await buyer.page.getByRole("button", { name: "Take photo of QR" }).waitFor();
    assert.equal(await buyer.page.getByRole("button", { name: "Open camera" }).count(), 0, "no live stream inside iPhone Phantom");
    await choose(buyer.page, "Take photo of QR", null);
    await buyer.page.getByText("No photo was taken. Tap again when the QR is ready.").waitFor();
    await choose(buyer.page, "Choose QR image", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await buyer.page.getByText(/This file is not an image Payblo can read/u).waitFor();
    const blank = await photoOf(buyer.page, (await merchant.page.locator("main").screenshot({ clip: { x: 0, y: 0, width: 40, height: 40 } })) as Buffer, [1200, 900]);
    await choose(buyer.page, "Take photo of QR", { name: "IMG_0002.JPG", mimeType: "image/jpeg", buffer: blank });
    await buyer.page.getByText(/No QR code was found in the photo/u).waitFor();
    assert.match(buyer.page.url(), /\/v2\/scan$/u);
    await capture(buyer, "capture-recovery");
    // Personal history lists the merchant payment from Core.
    await buyer.page.goto(web + "/v2/activity");
    await buyer.page.getByLabel("Show", { exact: true }).selectOption("MERCHANT");
    await buyer.page.getByText(invoiceName).first().waitFor();
    await capture(buyer, "personal-merchant-history");
  } finally { await Promise.all([merchant.context.close(), buyer.context.close()]); }
}

/** Inputs: browser - Engine. name - Engine name. Returns: Personal QR, amount request, Send via scanned link, received history. Errors: Assertion failures. */
async function requestAndSend(browser: any, name: string) {
  const requester = await walletPage(browser, "other", 375, name + "-requester");
  const sender = await walletPage(browser, "customer", 320, name + "-sender");
  try {
    await connect(requester.page);
    await requester.page.goto(web + "/v2/request");
    await requester.page.getByRole("img", { name: "Scan to send USDC to this wallet with Payblo" }).waitFor();
    await requester.page.getByText(requester.address, { exact: true }).waitFor();
    assert.equal(await requester.page.getByText(/merchant/i).count(), 0, "no merchant information on a personal request");
    await capture(requester, "receiving-qr");
    const receiveQr = await requester.page.getByRole("img", { name: "Scan to send USDC to this wallet with Payblo" }).screenshot() as Buffer;
    // Sender (desktop browser): import the receiving QR as an image; it opens Send with the recipient filled in.
    await connect(sender.page);
    await sender.page.goto(web + "/v2/scan");
    await choose(sender.page, "Choose QR image", { name: "receive.png", mimeType: "image/png", buffer: receiveQr });
    await sender.page.waitForURL(new RegExp(`/v2/send\\?to=${requester.address}`, "u"));
    await sender.page.getByText(`${requester.address.slice(0, 4)}…${requester.address.slice(-4)}`).waitFor();
    for (const key of ["0", ".", "7", "5"]) await sender.page.getByRole("button", { name: key === "." ? "Decimal point" : key, exact: true }).click();
    await capture(sender, "send-amount");
    await sender.page.getByRole("button", { name: "Review", exact: true }).click();
    const send = sender.page.getByRole("button", { name: "Send USDC", exact: true });
    try { await send.waitFor(); }
    catch (error) { console.log(await sender.page.locator("main").innerText()); await sender.page.screenshot({ path: path.join(evidence, "debug-send.png"), fullPage: true }); throw error; }
    await capture(sender, "send-review");
    await send.click();
    await sender.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 40_000 });
    await capture(sender, "send-complete");
    // Amount-specific personal request, paid through the normal checkout.
    await requester.page.getByLabel("Amount (USDC)").fill("1.5");
    await requester.page.getByLabel("Note (optional)").fill("Dinner " + name);
    await requester.page.getByRole("button", { name: "Create request QR" }).click();
    await requester.page.getByRole("img", { name: "Scan to pay this request with Payblo" }).waitFor();
    await requester.page.getByText("Waiting for payment").waitFor();
    await capture(requester, "amount-request");
    // The request link is read from Core, through the requester's own list, not from the screen.
    const requestLink = await requester.page.evaluate(async () => {
      const response = await fetch("/api/payblo-v2/payment-requests?limit=50", { headers: { Accept: "application/json" } });
      const body = await response.json();
      return body.items.find((item: any) => item.purpose === "PERSONAL").checkoutUrl as string;
    });
    await sender.page.goto(requestLink.replace(/^https?:\/\/[^/]+/u, web));
    await sender.page.getByRole("heading", { name: "Dinner " + name }).waitFor();
    await sender.page.getByRole("button", { name: "Pay", exact: true }).click();
    await sender.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 40_000 });
    // Received history on the requester's side (both the direct transfer and the request), with verified receipts.
    await requester.page.goto(web + "/v2/activity?view=RECEIVED");
    await requester.page.getByText("+1.5 USDC").first().waitFor();
    await requester.page.getByText("+0.75 USDC").first().waitFor();
    await requester.page.getByRole("button", { name: "View received receipt" }).first().click();
    await requester.page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
    await capture(requester, "received-history");
    await sender.page.goto(web + "/v2/activity?view=SENT");
    await sender.page.getByText(/−0\.75 USDC/u).first().waitFor();
    await capture(sender, "sent-history");
  } finally { await Promise.all([requester.context.close(), sender.context.close()]); }
}

/** Inputs: browser - Engine. name - Engine name. Returns: A recipient without a USDC account is refused clearly, then recovers. Errors: Assertion failures. */
async function eligibility(browser: any, name: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  await writeFile(path.join(lab, `fresh-${name}.json`), JSON.stringify([...seed, ...raw]), { mode: 0o600 });
  const merchant = await walletPage(browser, `fresh-${name}`, 430, name + "-fresh-merchant");
  const buyer = await walletPage(browser, "customer", 390, name + "-ineligible-buyer");
  try {
    await connect(merchant.page);
    const invoice = await createInvoice(merchant, "No USDC account " + name);
    await connect(buyer.page);
    await buyer.page.goto(web + "/v2/link");
    await buyer.page.getByLabel("Six-digit payment code").fill(invoice.code);
    await buyer.page.getByRole("heading", { name: "This merchant can’t receive USDC yet" }).waitFor();
    await buyer.page.waitForTimeout(800);
    assert.equal(await buyer.page.locator(".glass-stage .glass-skeleton").count(), 0, "no loading skeleton after a terminal refusal");
    for (const action of ["Pay", "Check funding methods", "Refresh quote"]) {
      assert.equal(await buyer.page.getByRole("button", { name: action, exact: true }).count(), 0, "no funding action: " + action);
    }
    await capture(buyer, "recipient-refused");
    const provisioned = await provision(merchant.address);
    await buyer.page.getByRole("button", { name: "Check again" }).click();
    try { await buyer.page.getByRole("button", { name: "Pay", exact: true }).waitFor(); }
    catch (error) { console.log(JSON.stringify(provisioned), await buyer.page.locator("main").innerText()); throw error; }
    await capture(buyer, "recipient-recovered", { provisioned });
  } finally { await Promise.all([merchant.context.close(), buyer.context.close()]); }
}

for (const [name, type, executablePath] of [["chromium", chromium, process.env.M6_CHROMIUM], ["webkit", webkit, process.env.M6_WEBKIT]] as const) {
  if (process.env.M6_ENGINE && name !== process.env.M6_ENGINE) continue;
  const browser = await type.launch({ executablePath, headless: true });
  try {
    for (const [scenario, run] of [["onboarding", onboarding], ["scan-and-pay", scanAndPay], ["request-and-send", requestAndSend], ["eligibility", eligibility]] as const) {
      if (process.env.FE64_ONLY && process.env.FE64_ONLY !== scenario) continue;
      const started = Date.now();
      await run(browser, name);
      results.push({ engine: name, scenario, passed: true, ms: Date.now() - started });
      console.log(`${name} ${scenario} passed`);
    }
  } finally {
    await browser.close();
    await writeFile(path.join(evidence, `results-${name}.json`), JSON.stringify(results.filter((row) => !row.engine || row.engine === name), null, 2));
  }
}
console.log(JSON.stringify({ passed: results.filter((row) => row.passed).length }));
