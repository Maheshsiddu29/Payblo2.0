import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { encodeBase58, NOMINAL_USD_CONVENTION } from "@payblo/shared/v2";
import { attemptGeometry, decodePlan, imageFileProblem, imageScanMessage, MAX_IMAGE_BYTES, readFirstQr } from "../app/(glass)/v2/scan-image.ts";
import { nativeCaptureSupported, scanMethods } from "../app/(glass)/v2/scan-camera.ts";
import { buildReceiveLink, parseReceiveLink, scanDestination } from "../app/(glass)/v2/receive-link.ts";
import { merchantHistoryViews, salesSummary, settlementSummary, type MerchantInvoice } from "../app/(glass)/v2/merchant-invoices.ts";
import { readBankInvoice, PAYOUT_HELD_TEXT, SANDBOX_PAYOUT_COMPLETED_TEXT } from "../app/(glass)/v2/bank-service.ts";
import { parseExperience } from "../app/(glass)/v2/experience-settings.ts";

const ORIGIN = "https://pay.example";
const WALLET = encodeBase58(randomBytes(32));

test("still images are refused before decoding when they are not images, empty or too large", () => {
  assert.equal(imageFileProblem({ type: "image/jpeg", size: 3_000_000 }), null);
  assert.equal(imageFileProblem({ type: "image/heic", size: 2_000_000 }), null);
  assert.equal(imageFileProblem({ type: "", size: 2_000_000, name: "IMG_0001.HEIC" }), null, "iOS may omit the type");
  assert.equal(imageFileProblem({ type: "application/pdf", size: 10_000 }), "UNSUPPORTED_FORMAT");
  assert.equal(imageFileProblem({ type: "image/svg+xml", size: 10_000 }), "UNSUPPORTED_FORMAT", "SVG is never decoded");
  assert.equal(imageFileProblem({ type: "", size: 10_000, name: "notes.txt" }), "UNSUPPORTED_FORMAT");
  assert.equal(imageFileProblem({ type: "image/png", size: 0 }), "UNREADABLE_IMAGE");
  assert.equal(imageFileProblem({ type: "image/png", size: MAX_IMAGE_BYTES + 1 }), "TOO_LARGE");
  for (const code of ["UNSUPPORTED_FORMAT", "TOO_LARGE", "UNREADABLE_IMAGE", "NO_QR_FOUND"] as const) assert.ok(imageScanMessage(code).length > 20);
});

test("the decode plan reads the centre first, then the whole photo, never enlarges, and skips duplicates", () => {
  const photo = decodePlan(4032, 3024);
  assert.deepEqual(photo.map((a) => [a.x, a.width, a.side]), [[0.15, 0.7, 1024], [0, 1, 1024], [0, 1, 1600], [0.25, 0.5, 1400]]);
  const small = decodePlan(400, 300);
  assert.ok(small.every((attempt) => attempt.side <= 400), "never larger than the image");
  assert.equal(new Set(small.map((a) => `${a.x}:${a.width}:${a.side}`)).size, small.length);
  const geometry = attemptGeometry(photo[0]!, 4032, 3024);
  assert.deepEqual([geometry.sx, geometry.sy, geometry.sw, geometry.sh], [605, 454, 2822, 2117]);
  assert.equal(Math.max(geometry.dw, geometry.dh), 1024);
});

test("decoding stops at the first attempt that reads a QR, yielding between attempts", async () => {
  const seen: number[] = [];
  let yields = 0;
  const text = await readFirstQr({} as ImageBitmap, 4000, 3000, (_source, attempt) => {
    seen.push(attempt.side);
    return { data: new Uint8ClampedArray(4), width: 1, height: 1 } as ImageData;
  }, () => (seen.length === 2 ? "https://pay.example/pay/x" : null), async () => { yields += 1; });
  assert.equal(text, "https://pay.example/pay/x");
  assert.deepEqual(seen, [1024, 1024]);
  assert.equal(yields, 1);
  assert.equal(await readFirstQr({} as ImageBitmap, 10, 10, () => null, () => "never"), null, "no pixels, no result");
});

const HOSTS = {
  iphonePhantom: { ios: true, phantomInApp: true }, iphoneSafari: { ios: true, phantomInApp: false },
  androidPhantom: { ios: false, phantomInApp: true }, desktop: { ios: false, phantomInApp: false },
};

test("iPhone Phantom opens native capture first and never offers the refused live stream", () => {
  assert.deepEqual(scanMethods({ nativeCapture: true, liveUnavailable: null, denied: false, host: HOSTS.iphonePhantom }),
    ["NATIVE_CAPTURE", "IMAGE_IMPORT", "CAMERA_APP", "CODE"]);
});

test("desktop keeps live scanning first and offers image import, without native capture", () => {
  assert.deepEqual(scanMethods({ nativeCapture: false, liveUnavailable: null, denied: false, host: HOSTS.desktop }), ["LIVE", "IMAGE_IMPORT", "CODE"]);
  assert.deepEqual(scanMethods({ nativeCapture: false, liveUnavailable: "Live scanning requires HTTPS.", denied: false, host: HOSTS.desktop }),
    ["IMAGE_IMPORT", "CODE"]);
});

test("phones with live scanning keep it first, with native capture as the next option, and fall back to capture after a denial", () => {
  assert.deepEqual(scanMethods({ nativeCapture: true, liveUnavailable: null, denied: false, host: HOSTS.iphoneSafari }),
    ["LIVE", "NATIVE_CAPTURE", "IMAGE_IMPORT", "CODE"]);
  assert.deepEqual(scanMethods({ nativeCapture: true, liveUnavailable: null, denied: true, host: HOSTS.iphoneSafari }),
    ["NATIVE_CAPTURE", "IMAGE_IMPORT", "CODE"]);
  assert.deepEqual(scanMethods({ nativeCapture: true, liveUnavailable: null, denied: false, host: HOSTS.androidPhantom }),
    ["LIVE", "NATIVE_CAPTURE", "IMAGE_IMPORT", "CAMERA_APP", "CODE"]);
  assert.equal(nativeCaptureSupported({ capture: "" }), true);
  assert.equal(nativeCaptureSupported({}), false);
});

test("a personal receiving link carries only the public address and an optional amount", () => {
  const link = buildReceiveLink(ORIGIN, WALLET);
  assert.equal(link, `${ORIGIN}/v2/send?to=${WALLET}`);
  assert.deepEqual(parseReceiveLink(link, ORIGIN), { to: WALLET, amount: null });
  const priced = buildReceiveLink(ORIGIN, WALLET, "12.5");
  assert.deepEqual(parseReceiveLink(priced, ORIGIN), { to: WALLET, amount: "12.5" });
  assert.throws(() => buildReceiveLink(ORIGIN, "not-an-address"));
  assert.throws(() => buildReceiveLink(ORIGIN, WALLET, "1.1234567"));
  assert.equal(parseReceiveLink(link, "https://other.example"), null, "another origin");
  assert.equal(parseReceiveLink(`${link}&token=abc`, ORIGIN), null, "no other parameters, so nothing secret rides along");
  assert.equal(parseReceiveLink(`${link}&amount=0`, ORIGIN), null);
  assert.equal(parseReceiveLink(`${link}&amount=-1`, ORIGIN), null);
  assert.equal(parseReceiveLink(`${link}&to=${WALLET}`, ORIGIN), null);
  assert.equal(parseReceiveLink(`${ORIGIN}/v2/send?to=xyz`, ORIGIN), null);
});

test("a scanned QR leads to checkout, to Send for a receiving link, or nowhere", () => {
  const reference = encodeBase58(randomBytes(32));
  assert.deepEqual(scanDestination(`${ORIGIN}/pay/${reference}`, ORIGIN), { kind: "CHECKOUT", path: `/pay/${reference}`, reference });
  assert.deepEqual(scanDestination(buildReceiveLink(ORIGIN, WALLET, "3"), ORIGIN), { kind: "RECEIVE", path: `/v2/send?to=${WALLET}&amount=3` });
  assert.equal(scanDestination(`solana:${WALLET}?amount=1`, ORIGIN).kind, "SOLANA_PAY");
  assert.equal(scanDestination(`https://evil.example/pay/${reference}`, ORIGIN).kind, "UNSUPPORTED");
  assert.equal(scanDestination("hello", ORIGIN).kind, "UNSUPPORTED");
});

const NOW = Date.parse("2026-12-14T15:00:00Z");

/** Inputs: payment - Customer payment state. state - Invoice state. ageHours - Hours since update. Returns: A direct USDC invoice fixture. Errors: None. */
function direct(payment: string, state = "OPEN", ageHours = 1, amountAtomic = "2000000"): MerchantInvoice {
  return { mode: "USDC", request: { state, payment, safeToCollectAnother: true, expiresAt: new Date(NOW + 60_000).toISOString(),
    updatedAt: new Date(NOW - ageHours * 3_600_000).toISOString(), pricing: null, amountAtomic } } as unknown as MerchantInvoice;
}

/** Inputs: payout - Payout state. statusText - Optional held text. Returns: A parsed bank invoice fixture. Errors: Fixture must match the wire contract. */
function bank(payout: "NOT_CREATED" | "PAYOUT_PENDING" | "PAYOUT_ACCEPTED" | "SANDBOX_COMPLETED" | "PAYOUT_FAILED", held = false): MerchantInvoice {
  const reference = encodeBase58(randomBytes(32));
  const collectionWallet = encodeBase58(randomBytes(32));
  const status = payout === "SANDBOX_COMPLETED" ? { status: "SANDBOX_PAYOUT_COMPLETED", statusText: SANDBOX_PAYOUT_COMPLETED_TEXT }
    : payout === "PAYOUT_FAILED" ? { status: "PAYOUT_FAILED", statusText: "Sandbox USD payout failed. Payblo is reviewing it." }
    : held ? { status: "PAYOUT_PENDING", statusText: PAYOUT_HELD_TEXT }
    : payout === "PAYOUT_ACCEPTED" ? { status: "PAYOUT_ACCEPTED", statusText: "Sandbox USD payout accepted by the provider." }
    : { status: "PAYOUT_PENDING", statusText: "Sandbox USD payout is being created." };
  return { mode: "USD_BANK_SANDBOX", ...readBankInvoice({
    request: { state: "PAID", payment: "FINALIZED", safeToCollectAnother: false, expiresAt: new Date(NOW).toISOString(), requestId: randomUUID(),
      statusVersion: 3, cluster: "solana-devnet", purpose: "MERCHANT", usage: "SINGLE_USE", asset: { symbol: "USDC", decimals: 6 }, reference,
      collection: { safeToCollectAnother: false }, label: "Fixture merchant", amountAtomic: "1500000", updatedAt: new Date(NOW - 3_600_000).toISOString(),
      checkoutUrl: "https://fixture.example/pay/" + reference, recipientWallet: collectionWallet,
      pricing: { currency: "USD", amountMinor: "150", convention: NOMINAL_USD_CONVENTION } },
    settlement: { ...status, mode: "USD_BANK_SANDBOX", environment: "SANDBOX", simulated: true, payout, obligationId: randomUUID(), usdAmountCents: 150,
      settlementAtomic: "1500000", collectionWallet, collection: "VERIFIED_FINALIZED", collectionEvidence: null,
      actions: { cancelInvoice: false, resolveObservedTransfers: false, customerMayPayAgain: false, payoutRecovery: payout === "PAYOUT_FAILED" ? "OPERATOR_REVIEW" : "NONE" } },
  }) } as MerchantInvoice;
}

test("merchant history views follow Core's invoice and settlement states", () => {
  const views = (invoice: MerchantInvoice) => [...merchantHistoryViews(invoice, NOW)].sort();
  assert.deepEqual(views(direct("NONE")), ["ALL", "PENDING_COLLECTION"]);
  assert.deepEqual(views(direct("PROCESSING")), ["ALL", "PENDING_COLLECTION"]);
  assert.deepEqual(views(direct("CONFIRMED")), ["ALL", "PENDING_COLLECTION", "RECEIVED"]);
  assert.deepEqual(views(direct("FINALIZED", "PAID")), ["ALL", "RECEIVED", "VERIFIED_COLLECTION"]);
  assert.deepEqual(views(direct("FAILED")), ["ALL", "FAILED_OR_HELD"]);
  assert.deepEqual(views(direct("NONE", "EXPIRED")), ["ALL"], "an expired unpaid invoice is only created");
  assert.ok(merchantHistoryViews(bank("PAYOUT_PENDING"), NOW).has("PENDING_SETTLEMENT"));
  assert.ok(!merchantHistoryViews(bank("PAYOUT_PENDING", true), NOW).has("PENDING_SETTLEMENT"), "held is not pending");
  assert.ok(merchantHistoryViews(bank("PAYOUT_PENDING", true), NOW).has("FAILED_OR_HELD"));
  assert.ok(merchantHistoryViews(bank("PAYOUT_ACCEPTED"), NOW).has("PROVIDER_SETTLEMENT"));
  assert.ok(merchantHistoryViews(bank("SANDBOX_COMPLETED"), NOW).has("PROVIDER_SETTLEMENT"));
  assert.ok(merchantHistoryViews(bank("PAYOUT_FAILED"), NOW).has("FAILED_OR_HELD"));
});

test("sales count only finalized payments, in the invoices' unit, by period", () => {
  const sales = salesSummary([direct("FINALIZED", "PAID", 1), direct("FINALIZED", "PAID", 50, "500000"), direct("NONE"), direct("FAILED")], NOW);
  assert.equal(sales.unit, "USDC_ATOMIC");
  assert.deepEqual([sales.all.count, sales.all.amount], [2, BigInt(2500000)]);
  assert.deepEqual([sales.week.count, sales.today.count], [2, 1]);
  assert.equal(sales.invoices, 4);
  const usd = salesSummary([bank("SANDBOX_COMPLETED"), bank("PAYOUT_PENDING")], NOW);
  assert.deepEqual([usd.unit, usd.all.amount], ["USD_CENTS", BigInt(300)]);
  assert.deepEqual(salesSummary([], NOW).all, { count: 0, amount: BigInt(0) });
});

test("the sandbox settlement position separates pending, held, reported and failed, and never claims a bank balance", () => {
  const position = settlementSummary([bank("PAYOUT_PENDING"), bank("PAYOUT_PENDING", true), bank("SANDBOX_COMPLETED"), bank("PAYOUT_ACCEPTED"),
    bank("PAYOUT_FAILED"), direct("FINALIZED", "PAID")]);
  assert.deepEqual(position, { pendingCents: BigInt(150), pendingCount: 1, heldCount: 1, reportedCents: BigInt(300), reportedCount: 2, failedCount: 1 });
});

test("the experience preference accepts only its two values", () => {
  assert.equal(parseExperience("personal"), "PERSONAL");
  assert.equal(parseExperience("merchant"), "MERCHANT");
  for (const value of ["MERCHANT", "admin", "", undefined, null]) assert.equal(parseExperience(value), null);
});

test("a recipient Core cannot pay is a terminal, actionable state that never invites another funding attempt", async () => {
  const { recipientRefusal } = await import("../app/(glass)/v2/recipient-refusal.ts");
  const merchant = recipientRefusal("RECIPIENT_TOKEN_ACCOUNT_MISSING", false, "Solana Devnet");
  assert.equal(merchant.title, "This merchant can’t receive USDC yet");
  assert.match(merchant.text, /no USDC account on Solana Devnet.*check again.*Nothing was charged/);
  assert.equal(merchant.recheck, true);
  assert.match(recipientRefusal("RECIPIENT_TOKEN_ACCOUNT_MISSING", true, "Solana").title, /This wallet/);
  for (const code of ["SELF_PAYMENT", "UNSUPPORTED_ASSET", "CLUSTER_MISMATCH", "RECIPIENT_INVALID"] as const) {
    const shown = recipientRefusal(code, false, "Solana Devnet");
    assert.equal(shown.recheck, false, code);
    assert.match(shown.text, /Nothing was charged/);
  }
});
