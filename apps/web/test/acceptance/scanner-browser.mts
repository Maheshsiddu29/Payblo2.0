// FE-M6.3 scanner acceptance on the real /v2/scan page in Chromium and WebKit with stubbed cameras. Every camera request
// is recorded. No wallet, no payment: a decoded Payblo QR only navigates to its checkout path.
// Usage: M6_PLAYWRIGHT=… M6_CHROMIUM=… M6_WEBKIT=… M6_WEB=http://localhost:3206 node scanner-browser.mts <out-dir>
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const pw = await import(pathToFileURL(process.env.M6_PLAYWRIGHT!).href);
const require = createRequire(new URL("../../package.json", import.meta.url));
const qrcode = require("qrcode-generator");
const web = process.env.M6_WEB ?? "http://localhost:3206";
const out = process.argv[2] ?? "scanner-browser";
mkdirSync(out, { recursive: true });
const REFERENCE = "8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC";
const dataUrl = (text: string) => { const qr = qrcode(0, "M"); qr.addData(text); qr.make(); return qr.createDataURL(8, 16); };
const PAYBLO_QR = dataUrl(`${web}/pay/${REFERENCE}`);
const SOLANA_PAY_QR = dataUrl(`solana:${REFERENCE}?amount=1&label=Other`);
const IPHONE_PHANTOM_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Phantom/ios";

type Camera = { deny?: boolean; noRear?: boolean; qr: string[]; phantom?: boolean; capture?: boolean; stalledWorker?: boolean };

/** Installs the stub camera: records requests, serves a canvas stream showing the next QR in `qr`. */
function stub({ deny, noRear, qr, phantom, capture, stalledWorker }: Camera) {
  const w = window as unknown as { __gum: unknown[]; __streams: MediaStream[]; __qrJobs?: number; phantom?: unknown };
  w.__gum = []; w.__streams = [];
  if (phantom) w.phantom = { solana: { isPhantom: true } };
  if (capture === false) Reflect.deleteProperty(HTMLInputElement.prototype, "capture");
  if (capture === true) Object.defineProperty(HTMLInputElement.prototype, "capture", { configurable: true, value: "" });
  if (stalledWorker) Object.defineProperty(window, "Worker", { configurable: true, value: class extends EventTarget {
    /** Records a QR job without replying. Inputs: None. Returns: Nothing. Errors: None. */
    postMessage() { w.__qrJobs = (w.__qrJobs ?? 0) + 1; }
    /** Disposes the fixture worker. Inputs: None. Returns: Nothing. Errors: None. */
    terminate() {}
  } });
  let next = 0;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    enumerateDevices: async () => [{ kind: "videoinput", label: "", deviceId: "x", groupId: "y" }],
    getUserMedia: async (constraints: MediaStreamConstraints) => {
      w.__gum.push(JSON.parse(JSON.stringify(constraints)));
      if (deny) throw new DOMException("fixture", "NotAllowedError");
      const video = constraints.video as { facingMode?: unknown } | boolean;
      if (noRear && typeof video === "object" && video.facingMode) throw new DOMException("fixture", "OverconstrainedError");
      const canvas = document.createElement("canvas"); canvas.width = 480; canvas.height = 480;
      const c = canvas.getContext("2d")!; c.fillStyle = "#fff"; c.fillRect(0, 0, 480, 480);
      const img = new Image(); img.src = qr[Math.min(next, qr.length - 1)]!; next += 1; await img.decode(); c.drawImage(img, 40, 40, 400, 400);
      setInterval(() => { c.fillStyle = "#fff"; c.fillRect(0, 0, 2, 2); }, 100);
      const stream = (canvas as HTMLCanvasElement & { captureStream(fps: number): MediaStream }).captureStream(10);
      w.__streams.push(stream);
      return stream;
    } } });
}

const results: { engine: string; scenario: string; detail: string }[] = [];
for (const engine of ["chromium", "webkit"] as const) {
  const browser = await pw[engine].launch({ headless: true, executablePath: engine === "chromium" ? process.env.M6_CHROMIUM : process.env.M6_WEBKIT });
  const scenario = async (name: string, camera: Camera, run: (page: any) => Promise<string>, userAgent?: string) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ...(userAgent ? { userAgent } : {}) });
    const page = await ctx.newPage();
    const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message));
    const mutating: string[] = []; page.on("request", (r: { method(): string; url(): string }) => { if (r.method() !== "GET" && r.method() !== "HEAD") mutating.push(r.url()); });
    await page.addInitScript(stub, camera);
    await page.goto(web + "/v2/scan");
    try {
      const detail = await run(page);
      assert.deepEqual(errors, [], "no page errors");
      assert.deepEqual(mutating, [], "no mutating request");
      await page.screenshot({ path: `${out}/${engine}-${name}.png`, fullPage: true });
      results.push({ engine, scenario: name, detail });
      console.log("PASS", engine, name, "|", detail);
    } finally { await ctx.close(); }
  };
  const gum = (page: any) => page.evaluate(() => (window as unknown as { __gum: unknown[] }).__gum);
  const open = (page: any) => page.getByRole("button", { name: "Open camera" }).click();

  await scenario("denied-browser", { deny: true, qr: [PAYBLO_QR] }, async (page) => {
    await open(page);
    await page.getByText("Camera access was blocked for this site.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Try camera again" }).waitFor();
    assert.equal((await gum(page)).length, 1, "a denial is never re-asked");
    // Navigating back to the scanner in the same session offers code entry without asking again.
    await page.goto(web + "/v2/scan");
    await page.getByLabel("Six-digit payment code").waitFor();
    assert.equal(await page.getByRole("button", { name: "Open camera" }).count(), 0);
    assert.equal((await gum(page)).length, 0, "no request after the denial (fresh page)");
    // The user's own retry clears the denial and reloads; the scanner is offered again.
    await page.getByRole("button", { name: "Try camera again" }).click();
    await page.getByRole("button", { name: "Open camera" }).waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem("payblo-v2:camera-denied")), null);
    return "denied once, guidance + retry, no re-ask, retry restores the scanner";
  });

  await scenario("denied-phantom-iphone", { deny: true, qr: [PAYBLO_QR], phantom: true, capture: false }, async (page) => {
    await open(page);
    await page.getByText("Phantom’s in-app browser did not allow this page to use the camera.", { exact: false }).waitFor();
    await page.getByText(/iPhone Camera app.*Open in Phantom/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Try camera again" }).count(), 0, "no retry where it cannot help");
    assert.equal(await page.getByText(/scanning works|supported in Phantom/i).count(), 0);
    assert.equal((await gum(page)).length, 1);
    return "wallet-imposed denial named, Camera-app + Open in Phantom + code offered, no retry";
  }, IPHONE_PHANTOM_UA);

  await scenario("phantom-photo-with-stalled-worker", { qr: [], phantom: true, capture: true, stalledWorker: true }, async (page) => {
    await page.getByRole("button", { name: "Take photo of QR" }).waitFor();
    await page.getByRole("button", { name: "Choose QR image" }).waitFor();
    await page.getByLabel("Six-digit payment code").waitFor();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Take photo of QR" }).click();
    await (await chooser).setFiles({ name: "invoice.gif", mimeType: "image/gif", buffer: Buffer.from(PAYBLO_QR.split(",")[1]!, "base64") });
    await page.waitForURL(`**/pay/${REFERENCE}`, { timeout: 15_000 });
    assert.equal((await gum(page)).length, 0);
    assert.equal(await page.evaluate(() => (window as unknown as { __qrJobs: number }).__qrJobs), 1);
    return "native photo input → silent worker → on-page QR decoding → same-origin invoice checkout";
  }, IPHONE_PHANTOM_UA);

  await scenario("no-rear-camera-fallback-decode", { noRear: true, qr: [PAYBLO_QR] }, async (page) => {
    await open(page);
    await page.waitForURL(`**/pay/${REFERENCE}`, { timeout: 20_000 });
    const requests = await gum(page).catch(() => null);
    const tracks = await page.evaluate(() => (window as unknown as { __streams?: MediaStream[] }).__streams?.flatMap((s) => s.getTracks().map((t) => t.readyState)) ?? []);
    return `rear refused → any camera → decoded → /pay/${REFERENCE.slice(0, 6)}… (requests after navigation: ${requests === null ? "page replaced" : (requests as unknown[]).length}; tracks ${JSON.stringify(tracks)})`;
  });

  await scenario("solana-pay-then-rescan", { qr: [SOLANA_PAY_QR, PAYBLO_QR] }, async (page) => {
    await open(page);
    await page.getByText("This Solana Pay QR opens in a compatible wallet.", { exact: false }).waitFor({ timeout: 20_000 });
    const ended = await page.evaluate(() => (window as unknown as { __streams: MediaStream[] }).__streams.every((s) => s.getTracks().every((t) => t.readyState === "ended")));
    assert.equal(ended, true, "camera stopped after an unsupported QR");
    assert.ok(page.url().endsWith("/v2/scan"), "no navigation");
    await open(page);
    await page.waitForURL(`**/pay/${REFERENCE}`, { timeout: 20_000 });
    return "Solana Pay QR explained and camera stopped; second scan decoded the Payblo QR";
  });

  await scenario("leave-while-scanning", { qr: [dataUrl("not a payblo link at all, just text")] }, async (page) => {
    await page.evaluate(() => { (window as unknown as { __hold: boolean }).__hold = true; });
    await open(page);
    await page.locator("video").waitFor();
    await page.waitForFunction(() => (window as unknown as { __streams: MediaStream[] }).__streams.length > 0);
    // Keep a handle to the stream across the client-side navigation, then leave the scanner.
    await page.evaluate(() => { (window as unknown as { __kept: MediaStream[] }).__kept = [...(window as unknown as { __streams: MediaStream[] }).__streams]; });
    await page.getByRole("link", { name: "Enter payment code" }).click();
    await page.waitForURL("**/v2/link");
    const left = Date.now();
    const read = () => page.evaluate(() => (window as unknown as { __kept: MediaStream[] }).__kept.flatMap((s) => s.getTracks().map((t) => t.readyState)));
    let states: string[] = await read();
    while (!(states.length > 0 && states.every((s) => s === "ended")) && Date.now() - left < 3_000) {
      await new Promise((r) => setTimeout(r, 100));
      states = await read();
    }
    assert.ok(states.length > 0 && states.every((s: string) => s === "ended"), `tracks ${JSON.stringify(states)} 3 s after leaving`);
    return `left the scanner mid-scan: every camera track ended ${JSON.stringify(states)} within ${Date.now() - left} ms`;
  });
  await browser.close();
}
writeFileSync(`${out}/scanner-browser.json`, JSON.stringify(results, null, 2));
