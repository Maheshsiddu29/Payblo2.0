// M6.7-B browser acceptance (loopback lab only): independent merchant invoices, customer decline reopening the invoice
// (Core cancels; nothing is sent), a lost wallet response that keeps the reservation, a delayed wallet response, duplicate
// taps, cancellation and Activity, on 320x640, 375 and desktop. Crypto (USDC) invoices; the lab ledger is a local validator.
// Usage: . env.sh; M6_ENGINE=chromium|webkit node m67b-browser.mts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const lab = process.env.M6_LAB!;
const core = process.env.M6_CORE!;
const web = process.env.M6_WEB!;
const engineName = process.env.M6_ENGINE ?? "chromium";
const out = process.env.M67B_OUT ?? "fixture-evidence/m67b";
if (!lab || !core || !web || !process.env.M6_PLAYWRIGHT) throw new Error("Source the M6.7 lab env.sh first.");
const { chromium, webkit } = await import(pathToFileURL(process.env.M6_PLAYWRIGHT).href);
const require = createRequire(path.join(core, "apps/api/package.json"));
const { createKeyPairFromBytes, getAddressFromPublicKey, partiallySignTransaction, getTransactionDecoder, getTransactionEncoder } = require("@solana/kit");
const { Client } = require("pg");
const wallets = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const shots = path.join(out, "screens", engineName);
await mkdir(shots, { recursive: true });
const results: Record<string, unknown> = { suite: "m67b", engine: engineName, web, startedAt: new Date().toISOString(), checks: [] as unknown[] };
const check = (name: string, detail: unknown = true) => { (results.checks as unknown[]).push({ name, detail }); console.log("PASS", name); };

/** Inputs: owner - Wallet. Returns: Confirmed USDC atomic balance on the lab ledger. Errors: RPC failure. */
async function chainUsdc(owner: string): Promise<bigint> {
  const r = await fetch("http://127.0.0.1:18896", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { mint: USDC }, { encoding: "jsonParsed", commitment: "confirmed" }] }) });
  const j = await r.json();
  return j.result.value.reduce((sum: bigint, a: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }) =>
    sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}

const db = new Client({ connectionString: `postgres://m6_local@127.0.0.1:55546/${process.env.M6_DATABASE ?? "payblo_m67"}` });
await db.connect();
const schema = (await db.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'glass_%' ORDER BY oid DESC LIMIT 1`)).rows[0].nspname as string;
await db.query(`SET search_path TO ${schema}`);
/** Inputs: code - Six-digit payment code shown to the merchant. Returns: The invoice's request id and reference. Errors: Unknown code. */
async function invoiceByCode(code: string) {
  const row = (await db.query(`SELECT r.request_id, r.reference FROM v2_payment_requests r JOIN v2_payment_codes c ON c.request_id = r.request_id
    WHERE c.code = $1 ORDER BY r.created_at DESC LIMIT 1`, [code]).catch(() => ({ rows: [] }))).rows[0];
  return row as { request_id: string; reference: string } | undefined;
}
/** Inputs: requestId. Returns: Reservation and latest attempt facts. Errors: Database failure. */
async function facts(requestId: string) {
  const reservations = (await db.query(`SELECT state, release_reason FROM v2_request_reservations WHERE request_id = $1 ORDER BY created_at`, [requestId])).rows;
  const attempts = (await db.query(`SELECT t.state, t.non_inclusion_proof, t.signature, i.state AS intent_state FROM v2_transactions t
    JOIN v2_payment_intents i ON i.intent_id = t.intent_id WHERE i.payment_request_id = $1 ORDER BY t.created_at`, [requestId])).rows;
  return { reservations, attempts };
}

const browser = await (engineName === "webkit" ? webkit : chromium).launch({ executablePath: engineName === "webkit" ? process.env.M6_WEBKIT : process.env.M6_CHROMIUM });

type Runner = { page: any; context: any; data: { pageErrors: string[]; unexpectedHttp: { path: string; status: number }[]; posts: string[] } };
/** Inputs: identity - Lab key. viewport - Size. Returns: A page with a local Wallet Standard test wallet whose behaviour
 *  the test sets with window.__m6WalletMode: "decline" (code 4001), "lost" (signs, then the answer never arrives:
 *  -32603), or a number of milliseconds to wait before answering. Errors: Missing key. */
async function walletPage(identity: string, viewport: { width: number; height: number }): Promise<Runner> {
  const context = await browser.newContext({ viewport, colorScheme: "light" });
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
    const w = window as unknown as { m6TestWalletSign: (b: number[], m: boolean) => Promise<number[]>; __m6WalletMode?: string | number; __m6Signed?: number;
      addEventListener: Window["addEventListener"] };
    const wallet = { version: "1.0.0", name: "M6 test wallet", icon: "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", chains: account.chains, accounts: [account], features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => undefined },
      "solana:signMessage": { version: "1.0.0", signMessage: async ({ message }: { message: Uint8Array }) => [{ signedMessage: message,
        signature: Uint8Array.from(await w.m6TestWalletSign(Array.from(message), true)) }] },
      "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
        const mode = w.__m6WalletMode;
        if (mode === "decline") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        if (typeof mode === "number") await new Promise((resolve) => setTimeout(resolve, mode));
        const signed = Uint8Array.from(await w.m6TestWalletSign(Array.from(transaction), false));
        w.__m6Signed = (w.__m6Signed ?? 0) + 1;
        if (mode === "lost") throw Object.assign(new Error("The wallet could not complete the request."), { code: -32603 });
        return [{ signedTransaction: signed }];
      } },
    } };
    w.addEventListener("wallet-standard:app-ready", (event: Event) => (event as CustomEvent).detail.register(wallet));
  }, { address, publicKey });
  await context.route((url: URL) => url.origin !== web, (route: any) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  page.on("dialog", (dialog: any) => dialog.accept());
  const data = { pageErrors: [] as string[], unexpectedHttp: [] as { path: string; status: number }[], posts: [] as string[] };
  page.on("pageerror", (error: Error) => data.pageErrors.push(error.message));
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname.startsWith("/api/payblo-v2/")) data.posts.push(url.pathname.replace(/[0-9a-f-]{36}|[1-9A-HJ-NP-Za-km-z]{32,44}/g, ":id"));
  });
  page.on("response", (response: any) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/payblo-v2/") && response.status() >= 400) data.unexpectedHttp.push({ path: url.pathname.replace(/[0-9a-f-]{36}|[1-9A-HJ-NP-Za-km-z]{32,44}/g, ":id"), status: response.status() });
  });
  return { page, context, data };
}

async function shot(runner: Runner, name: string, fullPage = false) {
  await runner.page.waitForTimeout(250);
  await runner.page.screenshot({ path: path.join(shots, `${name}.png`), fullPage });
}
async function connect(page: any, at = "/v2/wallet") {
  await page.goto(web + at);
  await page.getByRole("button", { name: "Connect M6 test wallet" }).click();
  await page.getByRole("button", { name: "Sign out" }).first().waitFor();
}
async function fullyVisible(page: any, selector: string) {
  return page.evaluate((sel: string) => {
    const el = document.querySelector(sel); if (!el) return { ok: false, why: "missing" };
    const r = el.getBoundingClientRect(); const nav = document.querySelector(".glass-bottom");
    const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
    return { ok: r.top >= 0 && r.bottom <= Math.min(innerHeight, navTop) + 0.5, top: r.top, bottom: r.bottom, innerHeight, navTop };
  }, selector);
}
/** Inputs: page - Merchant page on the amount entry. dollars - Whole amount. Returns: The new invoice's code. Errors: Timeout. */
async function createInvoice(page: any, dollars: string, doubleTap = false) {
  for (const digit of dollars) await page.getByRole("button", { name: digit, exact: true }).click();
  const nameField = page.getByRole("textbox", { name: "Business name shown to the customer" });
  if (!(await nameField.inputValue())) await nameField.fill("Corner Coffee");
  const terms = page.getByRole("checkbox");
  if (await terms.count() && !(await terms.isChecked())) await terms.check();
  const create = page.getByRole("button", { name: "Create payment" });
  if (doubleTap) await create.dblclick(); else await create.click();
  const codeEl = page.locator(".glass-payment-code");
  await codeEl.waitFor();
  return (await codeEl.innerText()).replace(/\D/g, "");
}
/** Inputs: buyer - Customer page. code - Payment code. Returns: Nothing (waits for the Pay button). Errors: Timeout. */
async function openByCode(buyer: Runner, code: string) {
  await buyer.page.goto(web + "/v2/link");
  await buyer.page.getByLabel("Six-digit payment code").fill(code);
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).waitFor();
}
const until = async (what: string, test: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await new Promise((r) => setTimeout(r, 400)); }
  throw new Error(`timed out: ${what}`);
};

/** Inputs: dollars - Whole amount. phase - Optional phase label. Returns: The Active payments row's accessible name. Errors: None. */
const row = (dollars: string, phase?: string) => new RegExp(`Open Corner Coffee \\$${dollars}\\.00(?: USD)?${phase ? `, ${phase}` : ""}`);
const DESKTOP = { width: 1280, height: 860 }, PHONE = { width: 375, height: 812 }, SMALL = { width: 320, height: 640 };
const runners: Runner[] = [];

try {
  const buyerStart = await chainUsdc(wallets.customer), otherStart = await chainUsdc(wallets.other), merchantStart = await chainUsdc(wallets.merchant);
  const seller = await walletPage("merchant", SMALL); runners.push(seller);
  await connect(seller.page);
  await seller.page.goto(web + "/v2/merchant?mode=crypto");

  // ------------------------------------------------ S1 independent invoices: A open, B created without touching A
  const codeA = await createInvoice(seller.page, "1");
  const a = (await invoiceByCode(codeA))!;
  const visibleA = await fullyVisible(seller.page, ".glass-payment-code"), qrA = await fullyVisible(seller.page, ".glass-qr");
  assert.ok(visibleA.ok && qrA.ok, `code and QR visible at 320x640 ${JSON.stringify({ visibleA, qrA })}`);
  await seller.page.getByText("This invoice stays open. You can return to it from Active payments.").waitFor();
  await shot(seller, "s1-invoice-a-320");
  await seller.page.getByRole("button", { name: "New payment" }).click();
  await seller.page.getByRole("heading", { name: "Active payments" }).waitFor();
  await seller.page.getByRole("button", { name: row("1", "Awaiting payment") }).waitFor();
  await shot(seller, "s1-new-payment-with-active-320");
  const codeB = await createInvoice(seller.page, "2");
  const b = (await invoiceByCode(codeB))!;
  assert.notEqual(a.request_id, b.request_id);
  assert.equal((await db.query(`SELECT state FROM v2_payment_requests WHERE request_id = $1`, [a.request_id])).rows[0].state, "OPEN", "A untouched by B");
  await seller.page.getByRole("button", { name: "All payments" }).click();
  await seller.page.getByRole("button", { name: row("2") }).waitFor();
  await seller.page.getByRole("button", { name: row("1") }).waitFor();
  check("S1 a second invoice is created while the first stays open; both listed as Active payments", { a: a.request_id, b: b.request_id });
  await shot(seller, "s1-active-two-320");

  // ------------------------------------------------ S2 customer declines A: Core cancels the intent, A reopens at once
  const buyer = await walletPage("customer", PHONE); runners.push(buyer);
  await connect(buyer.page);
  // Delay the quote response to prove that a cold balance read can finish independently of quote delivery.
  let balanceFinishedAt = 0;
  let quoteReleasedAt = 0;
  let balanceReads = 0;
  const quotePath = "**/api/payblo-v2/payment-intents/*/quotes";
  const balancePath = "**/api/payblo-v2/balances";
  await buyer.page.route(balancePath, async (route: any) => {
    balanceReads += 1;
    await route.fulfill({ response: await route.fetch() });
    balanceFinishedAt = performance.now();
  });
  await buyer.page.route(quotePath, async (route: any) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 750));
    quoteReleasedAt = performance.now();
    await route.fulfill({ response });
  });
  await openByCode(buyer, codeA);
  await buyer.page.unroute(quotePath);
  await buyer.page.unroute(balancePath);
  assert.equal(balanceReads, 1, "checkout reads the cold balance once");
  assert.ok(balanceFinishedAt > 0 && balanceFinishedAt < quoteReleasedAt, "balance loaded while the funding quote was pending");
  check("checkout balance overlaps funding quote", { balanceReadyBeforeQuoteMs: Math.round(quoteReleasedAt - balanceFinishedAt) });
  await buyer.page.evaluate(() => { (window as unknown as { __m6WalletMode?: string }).__m6WalletMode = "decline"; });
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).click();
  await buyer.page.getByTestId("declined-reopened").waitFor();
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).waitFor({ timeout: 20_000 });
  await shot(buyer, "s2-customer-declined-375");
  assert.ok(buyer.data.posts.some((p) => /payment-intents\/:id\/cancel$/.test(p)), "the checkout asked Core to cancel");
  const declined = await facts(a.request_id);
  assert.deepEqual(declined.reservations.map((r: { state: string; release_reason: string }) => [r.state, r.release_reason]), [["RELEASED", "NOT_AUTHORISED"]]);
  assert.deepEqual([declined.attempts[0].state, declined.attempts[0].intent_state, declined.attempts[0].signature, declined.attempts[0].non_inclusion_proof],
    ["ABANDONED", "CANCELLED", null, { kind: "NEVER_COSIGNED", cancelled: true }]);
  // Merchant: the row says awaiting payment again; the invoice says the customer declined, with its QR.
  await seller.page.getByRole("button", { name: row("1", "Awaiting payment") }).waitFor({ timeout: 15_000 });
  await seller.page.getByRole("button", { name: row("1") }).click();
  await seller.page.getByTestId("released-attempt").filter({ hasText: "declined" }).waitFor();
  assert.ok((await fullyVisible(seller.page, ".glass-qr")).ok, "QR shown again after the decline");
  await shot(seller, "s2-merchant-declined-reopened-320");
  assert.equal(await chainUsdc(wallets.customer), buyerStart, "nothing moved");
  check("S2 decline: Core cancelled the never-co-signed attempt, released NOT_AUTHORISED; merchant sees 'declined' and the QR again; no funds moved");

  // ------------------------------------------------ S3 lost wallet response: signed, answer lost; reservation kept; retry pays once
  await buyer.page.evaluate(() => { (window as unknown as { __m6WalletMode?: string }).__m6WalletMode = "lost"; });
  const postsBefore = buyer.data.posts.length;
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).click();
  await buyer.page.getByText(/The wallet did not approve this payment\. Nothing was sent\./).waitFor();
  assert.ok(!buyer.data.posts.slice(postsBefore).some((p) => /\/cancel$/.test(p)), "an uncertain wallet answer never asks Core to cancel");
  const lost = await facts(a.request_id);
  assert.equal(lost.reservations.at(-1).state, "ACTIVE", "the reservation stays while the signed bytes exist only in the wallet");
  await seller.page.getByRole("heading", { name: "Customer approving" }).waitFor({ timeout: 15_000 });
  await shot(seller, "s3-merchant-customer-approving-320");
  await shot(buyer, "s3-customer-lost-response-375");
  await buyer.page.evaluate(() => { (window as unknown as { __m6WalletMode?: string | null }).__m6WalletMode = null; });
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).click();
  await buyer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 45_000 });
  await seller.page.getByRole("heading", { name: "Paid", exact: true }).waitFor({ timeout: 45_000 });
  await shot(seller, "s3-merchant-paid-320");
  check("S3 lost wallet response: no cancel, reservation kept, merchant sees 'Customer approving'; the retry pays");

  // ------------------------------------------------ S4 delayed wallet response on B: live status in the Active list
  const other = await walletPage("other", PHONE); runners.push(other);
  await connect(other.page);
  await openByCode(other, codeB);
  await seller.page.getByRole("button", { name: "All payments" }).click();
  await other.page.evaluate(() => { (window as unknown as { __m6WalletMode?: number }).__m6WalletMode = 9000; });
  await other.page.getByRole("button", { name: "Pay", exact: true }).click();
  await seller.page.getByRole("button", { name: row("2", "Customer approving") }).waitFor({ timeout: 15_000 });
  await shot(seller, "s4-active-row-approving-320");
  await other.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 60_000 });
  await until("B leaves Active payments", async () => (await seller.page.getByRole("button", { name: row("2") }).count()) === 0, 30_000);
  check("S4 delayed wallet response: the Active list showed 'Customer approving' live, then B was paid and left the list");

  // ------------------------------------------------ S5 duplicate taps: one invoice per double tap; one payment per double tap
  await until("A and B leave Active payments", async () => (await seller.page.getByRole("heading", { name: "Active payments" }).count()) === 0, 30_000);
  const before = Number((await db.query(`SELECT count(*) FROM v2_payment_requests WHERE recipient_wallet = $1`, [wallets.merchant])).rows[0].count);
  const codeC = await createInvoice(seller.page, "3", true);
  await seller.page.waitForTimeout(1500);
  const after = Number((await db.query(`SELECT count(*) FROM v2_payment_requests WHERE recipient_wallet = $1`, [wallets.merchant])).rows[0].count);
  assert.equal(after - before, 1, "a double tap creates one invoice");
  const c = (await invoiceByCode(codeC))!;
  await openByCode(buyer, codeC);
  await buyer.page.getByRole("button", { name: "Pay", exact: true }).dblclick();
  await buyer.page.getByRole("heading", { name: "Payment successful" }).waitFor({ timeout: 45_000 });
  const paidC = await facts(c.request_id);
  assert.equal(paidC.attempts.filter((t: { signature: string | null }) => t.signature !== null).length, 1, "one signed attempt");
  check("S5 duplicate taps: one invoice from a double tap on Create, one signed payment from a double tap on Pay");

  // ------------------------------------------------ S6 cancel and Activity
  await seller.page.getByRole("button", { name: "New payment" }).click();
  await createInvoice(seller.page, "4");
  await seller.page.getByRole("button", { name: "Cancel invoice" }).click();
  await seller.page.getByRole("heading", { name: "Invoice cancelled" }).waitFor();
  await seller.page.getByRole("button", { name: "All payments" }).click();
  await seller.page.getByRole("button", { name: "Payment history" }).click();
  const history = seller.page.locator(".glass-merchant-history");
  await history.waitFor();
  const text = await history.innerText();
  for (const [amount, chip] of [["$4.00", "Cancelled"], ["$3.00", "Paid"], ["$2.00", "Paid"], ["$1.00", "Paid"]]) {
    assert.ok(new RegExp(`\\${amount}[\\s\\S]*?${chip}`).test(text), `history lists ${amount} as ${chip}`);
  }
  await shot(seller, "s6-history-320", true);
  await seller.page.setViewportSize(PHONE);
  await shot(seller, "s6-history-375");
  await seller.page.setViewportSize(DESKTOP);
  await shot(seller, "s6-history-desktop");
  check("S6 cancel: the invoice reads Cancelled; Activity keeps every invoice with its phase");

  // ------------------------------------------------ Ledger: exactly the three paid invoices moved, once each
  await until("balances settle", async () => (await chainUsdc(wallets.merchant)) - merchantStart === 6_000_000n, 30_000);
  assert.equal(buyerStart - await chainUsdc(wallets.customer), 4_000_000n, "customer paid A (1) and C (3) once each");
  assert.equal(otherStart - await chainUsdc(wallets.other), 2_000_000n, "other paid B (2) once");
  check("L1 ledger: merchant +6 USDC (A 1, B 2, C 3), customer -4, other -2; the declined attempt and the cancelled invoice moved nothing");

  for (const r of runners) assert.deepEqual(r.data.pageErrors, [], "no page errors");
  results.unexpectedHttp = runners.flatMap((r) => r.data.unexpectedHttp);
  results.passed = true;
} catch (error) {
  results.passed = false;
  results.error = String((error as Error).stack ?? error);
  console.error(error);
  for (const [i, r] of runners.entries()) await r.page.screenshot({ path: path.join(shots, `FAILURE-${i}.png`), fullPage: true }).catch(() => undefined);
} finally {
  results.finishedAt = new Date().toISOString();
  await writeFile(path.join(out, `browser-m67b-${engineName}.json`), JSON.stringify(results, null, 1));
  await browser.close();
  await db.end();
}
process.exit(results.passed ? 0 : 1);
