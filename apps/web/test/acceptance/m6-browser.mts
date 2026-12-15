import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const lab = process.env.M6_LAB;
const core = process.env.M6_CORE;
if (!lab || !core || !process.env.M6_PLAYWRIGHT) throw new Error("Set M6_LAB, M6_CORE and M6_PLAYWRIGHT.");
const { chromium, webkit } = await import(pathToFileURL(process.env.M6_PLAYWRIGHT).href);
const require = createRequire(path.join(core, "apps/api/package.json"));
const { createKeyPairFromBytes, getAddressFromPublicKey, partiallySignTransaction, getTransactionDecoder, getTransactionEncoder } = require("@solana/kit");
const profile = process.env.M6_PROFILE ?? "full";
const usesLendingFixture = profile === "repayment" || profile === "interactive" && process.env.M6_INTERACTIVE_LENDING === "1";
const usesRegistrationFixture = profile === "registration" || profile === "interactive" && process.env.M6_INTERACTIVE_REGISTRATION === "1";
const web = process.env.M6_WEB ?? (usesLendingFixture ? "http://localhost:3198" : usesRegistrationFixture ? "http://localhost:3200" : "http://localhost:3196");
const evidence = path.join(lab, "browser");
await mkdir(evidence, { recursive: true });
const measurements = [];
const widths = [320, 375, 390, 430];
const oppositeTheme = process.env.M6_OPPOSITE_THEME === "1";
const productionSample = process.env.M6_PRODUCTION_SAMPLE === "1";
const runName = [profile, process.env.M6_ENGINE, oppositeTheme && "opposite-theme", productionSample && "production"].filter(Boolean).join("-");
let reject = false;
let rejectInteractiveOnce = profile === "interactive" && process.env.M6_INTERACTIVE_REJECT_ONCE === "1";
let signs = 0;

/** Inputs: browser - Test engine. identity - Local key file name. width - CSS pixels. label - Evidence name. Returns: Instrumented page. Errors: Missing lab key. */
async function walletPage(browser, identity, width, label, record = false) {
  const dark = width === 375 || width === 430;
  if (oppositeTheme) label += "-opposite-theme";
  if (productionSample) label += "-production";
  const context = await browser.newContext({
    viewport: { width, height: 860 }, colorScheme: dark !== oppositeTheme ? "dark" : "light",
    reducedMotion: width === 320 ? "reduce" : "no-preference",
    ...(record && process.env.M6_VIDEO === "1" ? { recordVideo: { dir: evidence, size: { width, height: 860 } } } : {}),
  });
  const keys = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(await readFile(path.join(lab, identity + ".json"), "utf8"))));
  const address = await getAddressFromPublicKey(keys.publicKey);
  const publicKey = Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  await context.exposeBinding("m6TestWalletSign", async ({ page }, input, isMessage) => {
    if (new URL(page.url()).origin !== web) throw new Error("Test wallet refuses a non-lab origin.");
    const bytes = Uint8Array.from(input);
    if (isMessage) return Array.from(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes)));
    signs += 1;
    if (reject || rejectInteractiveOnce) {
      rejectInteractiveOnce = false;
      throw new Error("Rejected by local test wallet");
    }
    const signed = await partiallySignTransaction([keys], getTransactionDecoder().decode(bytes));
    return Array.from(getTransactionEncoder().encode(signed));
  });
  await context.addInitScript(({ address, publicKey }) => {
    const account = { address, publicKey: Uint8Array.from(publicKey), chains: ["solana:devnet"],
      features: ["solana:signMessage", "solana:signTransaction"] };
    const wallet = {
      version: "1.0.0", name: "M6 test wallet", icon: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E",
      chains: account.chains, accounts: [account], features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
        "standard:events": { version: "1.0.0", on: () => () => undefined },
        "solana:signMessage": { version: "1.0.0", signMessage: async ({ message }) => [{
          signedMessage: message, signature: Uint8Array.from(await window.m6TestWalletSign(Array.from(message), true)),
        }] },
        "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signTransaction: async ({ transaction }) => [{
          signedTransaction: Uint8Array.from(await window.m6TestWalletSign(Array.from(transaction), false)),
        }] },
      },
    };
    window.addEventListener("wallet-standard:app-ready", (event) => event.detail.register(wallet));
    const metrics = { longTasks: null, longestMs: null, longTaskEntries: [], corridorInteractionStartedAt: null, cls: null, shifts: [] };
    window.m6Metrics = metrics;
    if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      metrics.longTasks = 0;
      metrics.longestMs = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          metrics.longTasks++;
          metrics.longTaskEntries.push({ startMs: entry.startTime, durationMs: entry.duration });
          metrics.longestMs = Math.max(metrics.longestMs, entry.duration);
        }
      }).observe({ type: "longtask", buffered: true });
    }
    if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
      metrics.cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) {
          metrics.cls += entry.value;
          metrics.shifts.push({ value: entry.value, nodes: entry.sources.map(({ node }) => node?.textContent?.trim().slice(0, 80) || node?.className || node?.nodeName) });
        }
      }).observe({ type: "layout-shift", buffered: true });
    }
  }, { address, publicKey });
  await context.route((url) => url.origin !== web, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(22_000);
  const data = { label, width, pageErrors: [], consoleErrors: [], failed: [], unexpectedHttp: [], apiReads: {}, submissions: 0, registrationSubmits: 0, linkResolutions: 0 };
  page.on("pageerror", (error) => data.pageErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") data.consoleErrors.push(message.text()); });
  page.on("requestfailed", (request) => data.failed.push({ path: new URL(request.url()).pathname, error: request.failure()?.errorText }));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/payblo-v2/")) return;
    const resource = url.pathname.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}|[0-9a-f-]{36}/gu, ":id");
    if (request.method() === "GET") {
      const type = url.searchParams.has("afterVersion") ? ":held" : "";
      data.apiReads[resource + type] = (data.apiReads[resource + type] ?? 0) + 1;
    } else if (resource.endsWith("/beneficiary-registrations/:id/submit")) data.registrationSubmits++;
    // Payment and repayment submissions only: a beneficiary registration is not a financial submission.
    else if (resource.endsWith("/submit")) data.submissions++;
    else if (resource.endsWith("/payment-links/resolve")) data.linkResolutions++;
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/payblo-v2/") && response.status() >= 400 &&
        !(response.status() === 401 && url.pathname.endsWith("/session")) &&
        !(response.status() === 404 && url.pathname.includes("/payment-intents/by-reference/"))) {
      data.unexpectedHttp.push({ path: url.pathname, status: response.status() });
    }
  });
  return { page, context, data };
}

/** Inputs: runner - Browser context and evidence label. Returns: Flushed recording when enabled. Errors: Video encoding failure. */
async function close(runner) {
  const video = runner.page.video();
  await runner.context.close();
  if (video) {
    try { await video.saveAs(path.join(evidence, runner.data.label + ".webm")); }
    catch (error) { console.log("Recording unavailable for " + runner.data.label + ": " + error.message); }
  }
}

/** Inputs: page - Local app page. Returns: Authenticated browser session. Errors: Wallet registration or sign-in timeout. */
async function connect(page, location = "/v2/wallet") {
  await page.goto(web + location);
  await page.getByRole("button", { name: "Connect M6 test wallet" }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
}

/** Inputs: page - Signed-in page. Returns: Send's bank path. Errors: Missing control. */
async function openBank(page) {
  await page.goto(web + "/v2/send");
  await page.getByRole("button", { name: "Bank account", exact: true }).click();
}

/**
 * Opens Send's bank path with its delivery options expanded (FE-M6.4 moved corridor, preference and provider details there).
 * Inputs: page - Signed-in page. Returns: Nothing. Errors: Missing controls.
 */
async function openBankDelivery(page) {
  await openBank(page);
  const details = page.locator("details", { has: page.getByText("Delivery options and provider details", { exact: true }) });
  if (!(await details.evaluate((element) => element.open))) await details.locator("summary").click();
}

/** Inputs: runner - Instrumented browser context. Returns: Evidence and clipping checks. Errors: UI defects. */
async function capture(runner, scene) {
  const { page, data } = runner;
  const dom = await page.evaluate(() => ({
    width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, metrics: window.m6Metrics,
    jsHeapUsed: performance.memory?.usedJSHeapSize ?? null,
    nodes: document.getElementsByTagName("*").length,
    accessibleMain: document.querySelectorAll("main").length,
  }));
  const screenshot = path.join(evidence, data.label + "-" + scene + ".png");
  await page.screenshot({ path: screenshot, animations: "disabled", style: "nextjs-portal{display:none}" });
  measurements.push({ ...data, scene, ...dom });
  await writeFile(path.join(evidence, "measurements-" + runName + ".json"), JSON.stringify(measurements, null, 2));
  assert.equal(dom.scrollWidth, dom.width, "Horizontal clipping at " + data.label);
  assert.equal(dom.accessibleMain, 1);
  assert.deepEqual(data.pageErrors, []);
}

/** Inputs: browser - Current engine. name - Engine label. Returns: Same financial operation survives rejection, lost response and fresh sign-in. Errors: Journey assertion failures. */
async function paymentJourney(browser, name) {
  const merchant = await walletPage(browser, "merchant", 430, name + "-merchant", true);
  const buyer = await walletPage(browser, "customer", 390, name + "-buyer", true);
  try {
    await connect(merchant.page);
    await merchant.page.goto(web + "/v2/merchant");
    const paymentCode = merchant.page.locator(".glass-payment-code");
    await Promise.race([paymentCode.waitFor(), merchant.page.getByRole("textbox", { name: "Merchant name" }).waitFor()]);
    if (!await paymentCode.isVisible()) {
      await merchant.page.getByRole("button", { name: "1", exact: true }).click();
      await merchant.page.getByRole("textbox", { name: "Merchant name" }).fill("M6 local merchant");
      await merchant.page.getByRole("checkbox").check();
      await merchant.page.getByRole("button", { name: "Create payment" }).click();
    }
    await paymentCode.waitFor();
    const code = (await paymentCode.innerText()).replace(/\D/gu, "");
    await capture(merchant, "invoice");
    await connect(buyer.page);
    await buyer.page.goto(web + "/v2/link");
    const start = Date.now();
    await buyer.page.getByLabel("Six-digit payment code").fill(code);
    const pay = buyer.page.getByRole("button", { name: "Pay", exact: true });
    try { await pay.waitFor(); }
    catch (error) {
      await capture(buyer, "funding-failure");
      console.log(await buyer.page.locator("main").innerText());
      throw error;
    }
    buyer.data.fundingReadyMs = Date.now() - start;
    const fee = buyer.page.getByText(/^(Covered by Payblo|Paid by you)/);
    await fee.waitFor();
    buyer.data.feeDisplay = await fee.first().innerText();
    await buyer.page.getByText("Funding details", { exact: true }).click();
    await buyer.page.getByText("Only way to pay right now", { exact: true }).waitFor();
    await capture(buyer, "review");
    reject = true;
    await pay.click();
    await buyer.page.getByText(/The wallet did not approve this payment. Nothing was sent./).waitFor();
    assert.equal(buyer.data.submissions, 0);
    await capture(buyer, "wallet-rejected");
    reject = false;

    // Fault injection: Core processes the actual request. Only the browser's response is lost.
    await buyer.page.route("**/payment-intents/*/submit", async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 202);
      await route.abort("failed");
    }, { times: 1 });
    const paidAt = Date.now();
    await pay.click();
    await buyer.page.getByRole("heading", { name: /Verifying payment|Payment submitted|Payment confirmed/ }).first().waitFor();
    await capture(buyer, "pending-before-reload");
    const record = buyer.page.getByRole("link", { name: "Open payment record" });
    const recordUrl = new URL(await record.getAttribute("href"), web).href;
    const resolutionsBeforeReload = buyer.data.linkResolutions;
    await buyer.page.reload();
    await buyer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 35_000 });
    buyer.data.tapToRecoveredReceiptMs = Date.now() - paidAt;
    await merchant.page.getByRole("heading", { name: "Paid", exact: true }).waitFor();
    merchant.data.tapToMerchantPaidMs = Date.now() - paidAt;
    await buyer.page.getByRole("button", { name: "View Receipt" }).click();
    await buyer.page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
    await capture(buyer, "finalized");
    await capture(merchant, "notified");
    assert.equal(buyer.data.submissions, 1);
    assert.equal(buyer.data.linkResolutions, resolutionsBeforeReload);
    await merchant.page.goto(web + "/v2/activity");
    await merchant.page.getByLabel("Show", { exact: true }).selectOption("RECEIVED");
    await merchant.page.getByRole("button", { name: "View received receipt" }).first().click();
    await merchant.page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
    await capture(merchant, "received-activity");
    const recovered = await walletPage(browser, "customer", 375, name + "-fresh-session");
    try {
      await recovered.page.goto(web + "/v2/activity");
      await recovered.page.getByRole("button", { name: "Connect M6 test wallet" }).click();
      const path = new URL(recordUrl);
      await recovered.page.locator(`a[href="${path.pathname}${path.search}"]`).click();
      await recovered.page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
      await recovered.page.getByText("Status timeline", { exact: true }).click();
      await recovered.page.getByText(/Crypto payment finalized/).last().waitFor();
      await recovered.page.getByText("Solana Devnet", { exact: true }).last().waitFor();
      await recovered.page.getByRole("button", { name: "Show earlier receipts" }).click();
      await recovered.page.getByRole("heading", { name: "Superseded receipt" }).waitFor();
      await capture(recovered, "receipt-recovery");
      assert.equal(recovered.data.submissions, 0);
      await recovered.page.getByRole("link", { name: "Open original invoice" }).waitFor();
    } finally { await recovered.context.close(); }

    const unrelated = await walletPage(browser, "other", 320, name + "-unrelated");
    try {
      await unrelated.page.goto(recordUrl);
      await unrelated.page.getByRole("button", { name: "Connect M6 test wallet" }).click();
      await unrelated.page.getByText(/record could not be opened for this wallet/).waitFor();
      assert.equal(await unrelated.page.getByRole("heading", { name: "Finalized receipt" }).count(), 0);
    } finally { await unrelated.context.close(); }
  } finally {
    reject = false;
    await Promise.all([close(buyer), close(merchant)]);
  }
}

/** Inputs: browser - Current engine. name - Engine label. width - Viewport CSS pixels. Returns: Responsive authenticated corridor journey. Errors: UI or protocol assertion failures. */
async function corridors(browser, name, width) {
  const runner = await walletPage(browser, "other", width, name + "-" + width);
  const { page, context, data } = runner;
  try {
    if (name === "chromium" && width === 320) {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 300, downloadThroughput: 90_000, uploadThroughput: 35_000 });
      data.throttle = "4× CPU, 300 ms latency, 90/35 kB/s";
    }
    if (name === "webkit" && width === 320) {
      await page.route("**/api/payblo-v2/**", async (route) => { await new Promise((resolve) => setTimeout(resolve, 300)); await route.continue(); });
      data.throttle = "300 ms API delay (no WebKit CPU emulation)";
    }
    await connect(page);
    await openBankDelivery(page);
    await page.getByText("Standard ACH · Rapyd Sandbox", { exact: true }).waitFor();
    await page.evaluate(() => { window.m6Metrics.corridorInteractionStartedAt = performance.now(); });
    await page.getByLabel("Recipient country and currency").selectOption("IN-INR");
    const inReady = Date.now();
    await page.getByText("Indicative FX only", { exact: true }).waitFor();
    data.corridorSwitchMs = Date.now() - inReady;
    await page.getByLabel("Delivery preference").selectOption("FASTEST");
    await page.getByText("Indicative FX only", { exact: true }).waitFor();
    await page.getByLabel("Quote amount (INR)").fill("150.25");
    const quote = page.getByRole("button", { name: "Check rate and fees" });
    const quoteAt = Date.now();
    await quote.click();
    await page.getByRole("heading", { name: "Indicative FX · Sandbox" }).waitFor();
    data.quoteMs = Date.now() - quoteAt;
    if (process.env.M6_FIAT_FIXTURE === "1") await page.getByText("This reference rate cannot be used to send a payment.", { exact: true }).waitFor();
    else await page.getByText("No indicative rate is available.", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: /send.*bank/i }).count(), 0);
    await capture(runner, "indicative");
    await page.getByLabel("Quote amount (INR)").fill("150.26");
    assert.equal(await page.getByRole("heading", { name: "Indicative FX · Sandbox" }).count(), 0);
    await page.getByRole("button", { name: "Wallet or Payblo account", exact: true }).click();
    await page.getByLabel("Recipient", { exact: true }).waitFor();
    await capture(runner, "wallet-send");
    await page.goto(web + "/v2/lending");
    await page.getByRole("heading", { name: "Borrowing is unavailable" }).waitFor();
    await capture(runner, "lending-disabled");
  } finally { await context.close(); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: A real local wallet-to-wallet payment. Errors: Journey failure. */
async function sendJourney(browser, name) {
  const runner = await walletPage(browser, "customer", 375, name + "-wallet-transfer", true);
  const publicWallets = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
  const { page, data } = runner;
  try {
    await connect(page);
    await page.goto(web + "/v2/send-amount");
    await page.getByLabel("Recipient wallet").fill(publicWallets.other);
    await page.getByRole("button", { name: "1", exact: true }).click();
    await page.getByRole("button", { name: "Review transfer" }).click();
    await page.getByRole("button", { name: "Send USDC", exact: true }).click();
    await page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 35_000 });
    await page.getByRole("button", { name: "View Receipt" }).click();
    await page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
    await capture(runner, "finalized");
    assert.equal(data.submissions, 1);
    await page.getByRole("button", { name: "Back to transfers" }).click();
    await page.getByText("Transfer drafts and links on this device", { exact: true }).click();
    await page.getByRole("button", { name: /Check Core status/ }).first().click();
    await page.getByRole("heading", { name: "Payment successful" }).waitFor();
    assert.equal(data.submissions, 1);
  } finally { await close(runner); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: An expired quote stays disabled without signing. Errors: Expiry or recovery mismatch. */
async function expiryJourney(browser, name) {
  const runner = await walletPage(browser, "customer", 375, name + "-quote-expiry");
  const publicWallets = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
  const { page, data } = runner;
  try {
    await page.clock.install();
    await connect(page);
    await page.goto(web + "/v2/send-amount");
    await page.getByLabel("Recipient wallet").fill(publicWallets.other);
    await page.getByRole("button", { name: "1", exact: true }).click();
    await page.getByRole("button", { name: "Review transfer" }).click();
    await page.getByRole("button", { name: "Send USDC", exact: true }).waitFor();
    await page.clock.fastForward(150_000);
    await page.getByText("A funding quote expired. Refresh the quotes before paying.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Send USDC", exact: true }).count(), 0);
    await capture(runner, "expired");
    await page.clock.setSystemTime(new Date());
    await page.getByRole("button", { name: "Refresh quote" }).click();
    await page.getByRole("button", { name: "Send USDC", exact: true }).waitFor();
    await capture(runner, "requoted");
    assert.equal(data.submissions, 0);
  } finally { await close(runner); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: A second session resumes Core's existing unsigned P2P intent. Errors: Missing history or duplicate authorization. */
async function resumeSendJourney(browser, name) {
  const original = await walletPage(browser, "customer", 375, name + "-transfer-original");
  const recovered = await walletPage(browser, "customer", 390, name + "-transfer-resumed", true);
  const addresses = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
  try {
    await connect(original.page);
    await original.page.goto(web + "/v2/send-amount");
    await original.page.getByLabel("Recipient wallet").fill(addresses.other);
    await original.page.getByRole("button", { name: "2", exact: true }).click();
    await original.page.getByRole("button", { name: "Review transfer" }).click();
    await original.page.getByRole("button", { name: "Send USDC", exact: true }).waitFor();
    const record = await original.page.getByRole("link", { name: "Open payment record" }).getAttribute("href");
    await connect(recovered.page);
    await recovered.page.goto(web + "/v2/activity?kind=P2P");
    await recovered.page.locator(`a[href="${record}"]`).click();
    await recovered.page.getByRole("button", { name: "Resume this transfer" }).click();
    await recovered.page.getByRole("button", { name: "Send USDC", exact: true }).click();
    await recovered.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 35_000 });
    await recovered.page.getByRole("button", { name: "View Receipt" }).click();
    await recovered.page.getByRole("heading", { name: "Finalized receipt" }).waitFor();
    assert.equal(await recovered.page.getByRole("link", { name: "Open payment record" }).getAttribute("href"), record);
    await capture(recovered, "same-intent");
    assert.equal(original.data.submissions, 0);
    assert.equal(recovered.data.submissions, 1);
  } finally { await Promise.all([close(original), close(recovered)]); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: Persistent, masked recipient and blocked delivery. Errors: Any missing Core response or mismatched recipient. */
async function recipientJourney(browser, name) {
  const original = await walletPage(browser, "customer", 375, name + "-recipient", true);
  const recovered = await walletPage(browser, "customer", 390, name + "-recipient-fresh", true);
  try {
    await connect(original.page);
    await openBank(original.page);
    await original.page.getByRole("button", { name: "Saved bank recipients" }).click();
    await original.page.getByRole("button", { name: "Add sandbox recipient" }).click();
    // Core 08ee9a7+ advertises provider registration: the recipient is then saved through the durable registration form.
    const start = original.page.getByRole("button", { name: "Start sandbox registration" });
    const viaRegistration = await start.waitFor({ timeout: 8_000 }).then(() => true, () => false);
    if (viaRegistration) await start.click();
    const label = "M6 recipient " + name;
    await original.page.getByLabel("Recipient label").fill(label);
    await original.page.getByLabel("Account holder first name").fill("Test");
    await original.page.getByLabel("Account holder last name").fill("Recipient");
    if (viaRegistration) await original.page.getByLabel("Account type").selectOption("CHECKING");
    await original.page.getByLabel("Test routing number").fill("011000015");
    await original.page.getByLabel("Test account number").fill("000987654321");
    await original.page.getByRole("button", { name: "Save sandbox recipient" }).click();
    const executable = process.env.M6_REMITTANCE_FIXTURE === "1";
    const eligibility = executable ? "Eligible for sandbox delivery" : "Bank delivery unavailable for this recipient";
    await original.page.getByText(eligibility, { exact: true }).waitFor();
    if (viaRegistration) assert.equal(original.data.registrationSubmits, 1, "one durable registration submit");
    await capture(original, "masked-eligibility");
    assert.equal(await original.page.getByText("000987654321", { exact: true }).count(), 0);
    await connect(recovered.page);
    await openBank(recovered.page);
    await recovered.page.getByRole("button", { name: "Saved bank recipients" }).click();
    await recovered.page.getByRole("button", { name: new RegExp(label) }).first().click();
    await recovered.page.getByText(eligibility, { exact: true }).waitFor();
    await recovered.page.getByLabel("Quote amount (USD)").fill("1.25");
    await recovered.page.getByRole("button", { name: "Check rate and fees" }).click();
    await recovered.page.getByRole("region", { name: "Bank quote" }).waitFor();
    await capture(recovered, "recovered-recipient");
    if (executable) {
      await recovered.page.getByRole("button", { name: "Review sandbox remittance" }).click();
      await recovered.page.getByRole("button", { name: "Review sandbox funding" }).click();
      await recovered.page.getByRole("button", { name: "Authorize sandbox funding" }).click();
      await recovered.page.getByText(/sandbox payout completed.*no actual bank credit/i).first().waitFor({ timeout: 45_000 });
      assert.equal(await recovered.page.getByRole("heading", { name: "Invoice paid" }).count(), 0);
      assert.equal(recovered.data.submissions, 1);
      const remittanceUrl = recovered.page.url();
      await capture(recovered, "sandbox-remittance-complete");
      await openBank(original.page);
      await original.page.getByText("Bank remittance history", { exact: true }).click();
      const link = new URL(remittanceUrl);
      await original.page.locator(`a[href="${link.pathname}"]`).click();
      await original.page.getByText(/sandbox payout completed.*no actual bank credit/i).first().waitFor();
      await capture(original, "sandbox-remittance-recovered");
      await original.page.getByRole("button", { name: "Open payment and receipt" }).click();
      await original.page.getByRole("button", { name: "View Receipt" }).click();
      await original.page.getByRole("heading", { name: "Finalized receipt" }).scrollIntoViewIfNeeded();
      assert.equal(original.data.submissions, 0);
      await capture(original, "sandbox-remittance-receipt");
    } else {
      assert.equal(await recovered.page.getByText("Nominal sandbox collection", { exact: true }).count(), 0);
    }
  } finally { await Promise.all([close(original), close(recovered)]); }
}

/**
 * §G judge self-service: two genuinely fresh wallets (generated for this run by the caller, never used before), no business
 * onboarding. The merchant wallet starts with no USDC account; the payer is funded by the lab faucet stand-in (an account
 * creation + 20 test USDC, the shape Circle's faucet transfer has on devnet). Local validator only.
 * Inputs: browser - Engine. name - Label. Returns: Nothing. Errors: Any assertion.
 */
async function judgeJourney(browser, name) {
  const { execFileSync } = await import("node:child_process");
  const merchant = await walletPage(browser, "judge-merchant-" + name, 390, name + "-judge-merchant", true);
  const payer = await walletPage(browser, "judge-payer-" + name, 375, name + "-judge-payer", true);
  const wallets = JSON.parse(await readFile(path.join(lab, "judge-wallets-" + name + ".json"), "utf8"));
  try {
    // Fresh receiving wallet: zero balance, with the funding guidance.
    await connect(merchant.page);
    await merchant.page.goto(web + "/v2/home");
    await merchant.page.getByText("Get test USDC (Solana Devnet)", { exact: true }).waitFor();
    await capture(merchant, "judge-empty-wallet-guidance");
    // Its own crypto request, configurable amount (3.75), no business association.
    await merchant.page.goto(web + "/v2/merchant?mode=crypto");
    for (const key of ["3", "Decimal point", "7", "5"]) await merchant.page.getByRole("button", key === "Decimal point" ? { name: key } : { name: key, exact: true }).click();
    await merchant.page.getByRole("textbox", { name: "Business name shown to the customer" }).fill("Judge test shop");
    const box = merchant.page.getByRole("checkbox"); if (await box.count()) await box.first().check();
    await merchant.page.getByText("Before customers can pay this wallet", { exact: true }).waitFor();
    await merchant.page.getByRole("button", { name: "Create payment" }).click();
    const paymentCode = merchant.page.locator(".glass-payment-code");
    await paymentCode.waitFor();
    const code = (await paymentCode.innerText()).replace(/\D/gu, "");
    assert.match(code, /^\d{6}$/u);
    const amountText = (await merchant.page.locator("main").innerText()).replace(/\s+/gu, " ");
    assert.match(amountText, /3\.75/u, "the entered amount, not a preset");
    await capture(merchant, "judge-invoice");
    // Fresh payer pays by code: refused while the merchant wallet has no USDC account; nothing charged.
    await connect(payer.page);
    await payer.page.goto(web + "/v2/link");
    await payer.page.getByLabel("Six-digit payment code").fill(code);
    await payer.page.getByText("This merchant can’t receive USDC yet").waitFor();
    assert.equal(payer.data.submissions, 0, "nothing charged");
    await capture(payer, "judge-merchant-not-ready");
    // The merchant receives test USDC once (faucet stand-in creates its account), then the same payment goes through.
    execFileSync("node", [path.join(core, "apps/web/test/acceptance/lab-provision-wallet.mts"), wallets.merchant, "20", "0"], { env: process.env, stdio: "ignore" });
    await payer.page.getByRole("button", { name: "Check again" }).click();
    await payer.page.getByRole("button", { name: "Pay", exact: true }).click();
    await payer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 45_000 });
    await merchant.page.getByRole("heading", { name: "Paid", exact: true }).waitFor({ timeout: 45_000 });
    assert.equal(payer.data.submissions, 1);
    await capture(payer, "judge-paid");
    await capture(merchant, "judge-paid");
    assert.deepEqual(payer.data.unexpectedHttp.filter((h) => !/payment-intents$/u.test(h.path)), []);
  } finally { await Promise.all([close(merchant), close(payer)]); }
}

/**
 * Phase I INR: Send > Bank account > Indian recipient > INR amount > quote > maximum USDC review > wallet approval >
 * remittance record (reconciled cost, refund) > history. Local validator and in-process Rapyd fixture only.
 * Inputs: browser - Test engine. name - Evidence label. Returns: Nothing. Errors: Any assertion.
 */
async function inrJourney(browser, name) {
  const runner = await walletPage(browser, "customer", name === "webkit" ? 390 : 375, name + "-inr", true);
  const { page } = runner;
  try {
    await connect(page);
    await openBank(page);
    await page.getByRole("button", { name: "Saved bank recipients" }).click();
    await page.getByRole("button", { name: "Add sandbox recipient" }).click();
    await page.getByLabel("Recipient's bank country").selectOption("IN-INR");
    const start = page.getByRole("button", { name: "Start sandbox registration" });
    const viaRegistration = await start.waitFor({ timeout: 8_000 }).then(() => true, () => false);
    if (viaRegistration) await start.click();
    const label = "Amma " + name;
    await page.getByLabel("Recipient label").fill(label);
    await page.getByLabel("Account holder first name").fill("Lakshmi");
    await page.getByLabel("Account holder last name").fill("Rao");
    await page.getByLabel("Account type").selectOption({ label: "Savings" });
    await page.getByLabel(/Test account number/).fill("50100012345678");
    await page.getByLabel("IFSC code").fill("HDFC0001234");
    await page.getByRole("button", { name: "Save sandbox recipient" }).click();
    await page.getByText("Eligible for sandbox delivery", { exact: true }).waitFor();
    assert.equal(await page.getByText("50100012345678", { exact: true }).count(), 0, "the account number is never shown");
    assert.ok(await page.getByText(/India · Bank account · •••• 5678/).count() >= 1);
    await capture(runner, "inr-recipient");
    // Configurable amounts: two different INR amounts quote; the review shows exact INR and the cost breakdown.
    for (const amount of ["250.50", "100.00"]) {
      await page.getByLabel("Recipient gets (INR)").fill(amount);
      await page.getByRole("button", { name: /Check rate and fees|Refresh quote/ }).click();
      const quote = page.getByRole("region", { name: "INR bank quote" });
      await quote.waitFor();
      const text = (await quote.innerText()).replace(/\s+/gu, " ");
      assert.match(text, new RegExp("Recipient gets ₹" + Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2 }) + " exactly"));
      for (const label of ["Estimated cost at that rate", "Maximum you pay now", "Payblo fee", "returned to your wallet as a refund"]) assert.ok(text.includes(label), label + " in " + text);
    }
    await capture(runner, "inr-quote");
    await page.getByRole("button", { name: "Review sandbox remittance" }).click();
    await page.waitForURL(/\/v2\/remittance\/[0-9a-f-]{36}$/u);
    await page.getByText("Maximum collected", { exact: true }).waitFor();
    await capture(runner, "inr-remittance-record-before-funding");
    await page.getByRole("button", { name: "Review sandbox funding" }).click();
    await page.getByRole("button", { name: "Authorize sandbox funding" }).waitFor();
    await capture(runner, "inr-funding-review");
    await page.getByRole("button", { name: "Authorize sandbox funding" }).click();
    await page.getByText(/sandbox payout completed.*no actual bank credit/i).first().waitFor({ timeout: 60_000 });
    assert.equal(runner.data.submissions, 1, "one wallet approval");
    const remittanceUrl = page.url();
    // The record (fresh load) shows the reconciled cost and the refund of the unused allowance.
    await page.goto(remittanceUrl);
    await page.getByText("Actual provider cost", { exact: true }).waitFor();
    // The lab operator authorizes and sends the owed refund; the record shows it refunded once it is finalized on chain.
    const deadline = Date.now() + 90_000;
    while (await page.getByText(/test USDC refunded/).count() === 0) {
      assert.ok(Date.now() < deadline, "refund not finalized within 90 s");
      await page.waitForTimeout(3_000);
      await page.reload();
      await page.getByText("Actual provider cost", { exact: true }).waitFor();
    }
    const record = (await page.locator("dl.glass-details").first().innerText()).replace(/\s+/gu, " ");
    assert.match(record, /Recipient gets ₹100\.00 exactly/);
    assert.match(record, /Payblo|Estimated cost/);
    assert.doesNotMatch(record, /Not settled yet/);
    assert.match(record, /test USDC refunded/);
    await capture(runner, "inr-record");
    await openBank(page);
    await page.getByText("Bank remittance history", { exact: true }).click();
    await page.locator(`a[href="${new URL(remittanceUrl).pathname}"]`).getByText("₹100.00").waitFor();
    await capture(runner, "inr-history");
    assert.deepEqual(runner.data.unexpectedHttp, []);
    console.log(JSON.stringify({ engine: name, inrRecord: record }));
  } catch (error) {
    const text = await page.locator("main").innerText().catch(() => "(no main)");
    console.log(JSON.stringify({ engine: name, failedAt: page.url(), mainText: text.replace(/\s+/gu, " ").slice(0, 1500), http: runner.data.unexpectedHttp, errors: runner.data.consoleErrors.slice(0, 5) }));
    await page.screenshot({ path: path.join(evidence, runner.data.label + "-failure.png") }).catch(() => undefined);
    throw error;
  } finally { await close(runner); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: A durable registration read after a lost response, with no payment. Errors: Mismatched recovery, unexpected personal data or a funding action. */
async function registrationJourney(browser, name) {
  // With sender-owned sandbox remittance enabled in Core, a registered recipient is eligible; otherwise unavailable.
  const eligibility = process.env.M6_REMITTANCE_FIXTURE === "1" ? "Eligible for sandbox delivery" : "Bank delivery unavailable for this recipient";
  const original = await walletPage(browser, "customer", 320, name + "-registration", true);
  const recovered = await walletPage(browser, "customer", 430, name + "-registration-fresh", true);
  try {
    await connect(original.page);
    await openBank(original.page);
    await original.page.getByRole("button", { name: "Saved bank recipients" }).click();
    await original.page.getByRole("button", { name: "Add sandbox recipient" }).click();
    await original.page.getByText("Wire · Unavailable in Payblo").waitFor();
    await original.page.getByRole("button", { name: "Start sandbox registration" }).click();
    const id = (await original.page.getByText(/^Registration ID /).innerText()).replace(/^Registration ID /, "");
    await original.page.getByLabel("Recipient label").fill("M6 registration " + name);
    await original.page.getByLabel("Account holder first name").fill("Test");
    await original.page.getByLabel("Account holder last name").fill("Recipient");
    await original.page.getByLabel("Account type").selectOption("CHECKING");
    await original.page.getByLabel("Test routing number").fill("011000015");
    await original.page.getByLabel("Test account number").fill("000987654321");
    await capture(original, "sandbox-fields");
    let submits = 0;
    await original.page.route("**/beneficiary-registrations/*/submit", async (route) => {
      submits++;
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      await route.abort("failed");
    });
    await original.page.getByRole("button", { name: "Save sandbox recipient" }).click();
    await original.page.getByText(eligibility, { exact: true }).waitFor();
    await connect(recovered.page);
    await openBank(recovered.page);
    await recovered.page.getByRole("button", { name: "Saved bank recipients" }).click();
    await recovered.page.getByRole("button", { name: "Add sandbox recipient" }).click();
    await recovered.page.getByLabel("Registration ID").fill(id);
    await recovered.page.getByRole("button", { name: "Open existing registration" }).click();
    await recovered.page.getByText(eligibility, { exact: true }).waitFor();
    await recovered.page.getByText("Sandbox registered").first().waitFor();
    assert.equal(await recovered.page.getByText("000987654321", { exact: true }).count(), 0);
    assert.equal(await recovered.page.getByRole("button", { name: "Review sandbox remittance" }).count(), 0);
    assert.equal(submits, 1);
    assert.equal(recovered.data.submissions, 0);
    await capture(recovered, "registration-recovered");
  } finally { await Promise.all([close(original), close(recovered)]); }
}

/** Inputs: browser - Test engine. name - Evidence label. Returns: An interrupted repayment recovered by position in a new session. Errors: Recovery mismatch or duplicate submission. */
async function repaymentJourney(browser, name) {
  const identity = name === "chromium" ? "customer" : "other";
  const original = await walletPage(browser, identity, 375, name + "-repayment", true);
  const recovered = await walletPage(browser, identity, 390, name + "-repayment-fresh", true);
  try {
    await connect(original.page);
    await original.page.goto(web + "/v2/lending");
    await original.page.getByRole("button", { name: "Review repayment and withdrawal" }).click();
    await original.page.getByRole("button", { name: "Authorize repayment" }).waitFor();
    const id = (await original.page.getByText(/^Repayment ID /).innerText()).replace(/^Repayment ID /, "");
    await original.page.route("**/lending/repayments/*/submit", async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 202);
      await route.abort("failed");
    }, { times: 1 });
    await original.page.getByRole("button", { name: "Authorize repayment" }).click();
    await original.page.getByText(/Repayment submitted|Repayment confirmed/).first().waitFor();
    await capture(original, "submission-lost");
    await connect(recovered.page);
    await recovered.page.goto(web + "/v2/lending");
    await recovered.page.getByRole("button", { name: "Open existing repayment" }).click();
    await recovered.page.getByText("Repayment ID " + id, { exact: true }).waitFor();
    await recovered.page.getByText("Repayment finalized. The protocol verifies the position is repaid.", { exact: true }).waitFor();
    await capture(recovered, "repayment-recovered");
    assert.equal(original.data.submissions, 1);
    assert.equal(recovered.data.submissions, 0);
  } finally { await Promise.all([close(original), close(recovered)]); }
}

/** Inputs: browser - Chromium. Returns: Retained heap and DOM counts after repeated quote interactions. Errors: Instrumentation or UI timeout. */
async function memoryJourney(browser) {
  const runner = await walletPage(browser, "other", 390, "chromium-memory");
  const { page, context } = runner;
  const cdp = await context.newCDPSession(page);
  try {
    await connect(page);
    await openBankDelivery(page);
    const samples = [];
    for (let index = 0; index < 12; index += 1) {
      const corridor = index % 2 === 0 ? "US-USD" : "IN-INR";
      await page.getByLabel("Recipient country and currency").selectOption(corridor);
      await page.getByLabel(`Quote amount (${corridor.slice(3)})`).fill("1.00");
      await page.getByRole("button", { name: "Check rate and fees" }).click();
      await page.getByRole("region", { name: "Bank quote" }).waitFor();
      if ([1, 5, 11].includes(index)) {
        await cdp.send("HeapProfiler.collectGarbage");
        const heap = await cdp.send("Runtime.getHeapUsage");
        const dom = await cdp.send("Memory.getDOMCounters");
        samples.push({ afterQuotes: index + 1, heapUsedBytes: heap.usedSize, ...dom });
      }
    }
    await writeFile(path.join(evidence, "memory-chromium.json"), JSON.stringify({ samples, counts: runner.data.apiReads }, null, 2));
  } finally { await context.close(); }
}

/** Inputs: browser - Headed test engine. Returns: Local wallet test windows until the owner closes them. Errors: Browser startup failure. */
async function interactive(browser) {
  const identities = usesLendingFixture || usesRegistrationFixture ? ["customer", "other"] : ["merchant", "customer", "other"];
  const accounts = await Promise.all(identities.map((identity) => walletPage(browser, identity, 390, identity)));
  await Promise.all(accounts.map(({ page }, index) => page.goto(web + (usesLendingFixture ? "/v2/lending" :
    usesRegistrationFixture ? "/v2/send" : identities[index] === "merchant" ? "/v2/merchant" : "/v2/wallet"))));
  console.log("Local test wallet windows open. Close all windows to end the session.");
  await Promise.all(accounts.map(({ page }) => page.waitForEvent("close", { timeout: 0 })));
}

/** Inputs: browser - Current engine. name - Test label. Returns: A local crypto collection and simulated payout. Errors: A state mismatch or duplicate submission. */
async function fiatJourney(browser, name) {
  const merchant = await walletPage(browser, "merchant", 430, name + "-fiat-merchant", true);
  const buyer = await walletPage(browser, "customer", 390, name + "-fiat-buyer", true);
  try {
    await merchant.page.goto(web + "/v2/merchant");
    await merchant.page.getByRole("button", { name: "Merchant settings" }).click();
    await merchant.page.getByRole("button", { name: "Use USD bank sandbox" }).click();
    await merchant.page.getByLabel("Merchant access token").fill((await readFile(path.join(lab, "merchant-access.txt"), "utf8")).trim());
    await merchant.page.getByRole("button", { name: "Sign in", exact: true }).click();
    await merchant.page.getByRole("button", { name: "1", exact: true }).click();
    await merchant.page.getByRole("button", { name: "Create payment" }).click();
    const paymentCode = merchant.page.locator(".glass-payment-code");
    await paymentCode.waitFor();
    const code = (await paymentCode.innerText()).replace(/\D/gu, "");
    await connect(buyer.page);
    await buyer.page.goto(web + "/v2/link");
    await buyer.page.getByLabel("Six-digit payment code").fill(code);
    await buyer.page.getByRole("button", { name: "Pay", exact: true }).click();
    await buyer.page.getByRole("heading", { name: "Crypto payment verified" }).waitFor({ timeout: 35_000 });
    assert.equal(await buyer.page.getByRole("heading", { name: "Invoice paid" }).count(), 0);
    await capture(buyer, "crypto-verified");
    await buyer.page.getByText(/sandbox payout completed.*no actual bank credit/i).first().waitFor({ timeout: 30_000 });
    await merchant.page.getByText(/sandbox payout completed.*no actual bank credit/i).first().waitFor({ timeout: 30_000 });
    await capture(buyer, "sandbox-complete");
    await capture(merchant, "sandbox-complete");
    assert.equal(buyer.data.submissions, 1);
  } finally { await Promise.all([close(merchant), close(buyer)]); }
}

for (const [name, type, executablePath] of [["chromium", chromium, process.env.M6_CHROMIUM], ["webkit", webkit, process.env.M6_WEBKIT]]) {
  if (process.env.M6_ENGINE && name !== process.env.M6_ENGINE) continue;
  const browser = await type.launch({ executablePath, headless: profile !== "interactive", ...(name === "chromium" ? { args: ["--disable-dev-shm-usage"] } : {}) });
  try {
    if (profile === "interactive") await interactive(browser);
    if (profile === "memory" && name === "chromium") await memoryJourney(browser);
    if (profile === "registration") await registrationJourney(browser, name);
    if (profile === "recipient") await recipientJourney(browser, name);
    if (profile === "inr") await inrJourney(browser, name);
    if (profile === "judge") await judgeJourney(browser, name);
    if (profile === "resume-send") await resumeSendJourney(browser, name);
    if (profile === "repayment") await repaymentJourney(browser, name);
    if (profile === "matrix" || profile === "full") for (const width of widths) await corridors(browser, name, width);
    if (profile === "payment" || profile === "full") await paymentJourney(browser, name);
    if (profile === "send" || profile === "full") await sendJourney(browser, name);
    if (profile === "expiry" || profile === "full") await expiryJourney(browser, name);
    if (profile === "fiat" || profile === "full" && process.env.M6_FIAT_FIXTURE === "1") await fiatJourney(browser, name);
    console.log(name + " completed");
  } finally { await browser.close(); }
}
console.log(JSON.stringify({ profiles: measurements.length, walletTransactionRequests: signs }));
