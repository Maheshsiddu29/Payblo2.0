import assert from "node:assert/strict";
import test from "node:test";
import { cameraUnavailableReason, scanFailureMessage } from "../app/(glass)/v2/scan-camera.ts";

const CAPTURE_CONTEXT = { secure: true, hasCameraApi: true };

test("scan availability allows an explicit request when camera capture is exposed", () => {
  assert.equal(cameraUnavailableReason(CAPTURE_CONTEXT), null);
});

test("scan availability offers code entry when capture cannot be requested", () => {
  assert.match(cameraUnavailableReason({ ...CAPTURE_CONTEXT, policyAllowsCamera: false }) ?? "", /policy blocks camera/);
  assert.match(cameraUnavailableReason({ ...CAPTURE_CONTEXT, secure: false }) ?? "", /requires HTTPS/);
  assert.match(cameraUnavailableReason({ ...CAPTURE_CONTEXT, hasCameraApi: false }) ?? "", /does not expose camera/);
});

test("camera permission and frame errors keep their exception names and distinct stages", () => {
  const failure = new DOMException("Fixture message", "NotAllowedError");
  assert.equal(scanFailureMessage("Camera access", failure), "The browser blocked camera access. (Camera access · NotAllowedError)");
  assert.match(scanFailureMessage("Camera preview", failure), /preview could not play.*Camera preview · NotAllowedError/);
  assert.match(scanFailureMessage("QR reader", new DOMException("Fixture", "SecurityError")), /could not read its frames.*QR reader · SecurityError/);
  assert.match(scanFailureMessage("Camera access", { name: "unexpected error detail" }), /UnknownError/);
});

test("the diagnostic camera ladder goes from exact rear camera to any camera, without audio", async () => {
  const { CAMERA_CONSTRAINT_LADDER } = await import("../app/(glass)/v2/scan-camera.ts");
  assert.deepEqual(CAMERA_CONSTRAINT_LADDER.map((s) => s.constraints.video), [{ facingMode: { exact: "environment" } }, { facingMode: { ideal: "environment" } }, true]);
  assert.ok(CAMERA_CONSTRAINT_LADDER.every((s) => s.constraints.audio === false));
});

test("diagnostics report only safe exception names and frame statistics", async () => {
  const { cameraErrorName, frameSummary } = await import("../app/(glass)/v2/scan-camera.ts");
  assert.equal(cameraErrorName(new DOMException("detail", "OverconstrainedError")), "OverconstrainedError");
  assert.equal(cameraErrorName({ name: "has spaces and detail" }), "UnknownError");
  assert.equal(cameraErrorName(null), "UnknownError");
  const blank = new Uint8ClampedArray(64 * 64 * 4).fill(0);
  assert.deepEqual(frameSummary(blank), { pixels: 4096, meanLuma: 0, lumaRange: 0 });
  const mixed = new Uint8ClampedArray(64 * 64 * 4);
  for (let i = 0; i < mixed.length; i += 4) { const v = Math.floor(i / 4 / 64) % 2 === 0 ? 255 : 0; mixed[i] = v; mixed[i + 1] = v; mixed[i + 2] = v; mixed[i + 3] = 255; }
  assert.ok(frameSummary(mixed).lumaRange > 200);
});

test("the scanner asks for the rear camera, then any camera, and never re-asks after a denial", async () => {
  const { SCANNER_CAMERA_REQUESTS, shouldTryNextCamera } = await import("../app/(glass)/v2/scan-camera.ts");
  assert.deepEqual(SCANNER_CAMERA_REQUESTS.map((c) => c.video), [{ facingMode: { ideal: "environment" } }, true]);
  assert.ok(SCANNER_CAMERA_REQUESTS.every((c) => c.audio === false));
  for (const name of ["OverconstrainedError", "NotFoundError", "NotReadableError", "AbortError"]) assert.equal(shouldTryNextCamera(name), true, name);
  for (const name of ["NotAllowedError", "SecurityError", "TypeError", "UnknownError"]) assert.equal(shouldTryNextCamera(name), false, name);
});

test("the host is Phantom's in-app browser only on a mobile device with Phantom's provider or user agent", async () => {
  const { cameraHost } = await import("../app/(glass)/v2/scan-camera.ts");
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const android = "Mozilla/5.0 (Linux; Android 15; SM-S931B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
  const desktop = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
  assert.deepEqual(cameraHost({ userAgent: iphone, platform: "iPhone", maxTouchPoints: 5, phantomProvider: true }), { ios: true, phantomInApp: true });
  assert.deepEqual(cameraHost({ userAgent: iphone, platform: "iPhone", maxTouchPoints: 5, phantomProvider: false }), { ios: true, phantomInApp: false });
  assert.deepEqual(cameraHost({ userAgent: desktop, platform: "MacIntel", maxTouchPoints: 5, phantomProvider: true }), { ios: true, phantomInApp: true }, "iPadOS reports MacIntel");
  assert.deepEqual(cameraHost({ userAgent: android, platform: "Linux armv8l", maxTouchPoints: 5, phantomProvider: true }), { ios: false, phantomInApp: true });
  assert.deepEqual(cameraHost({ userAgent: desktop, platform: "MacIntel", maxTouchPoints: 0, phantomProvider: true }), { ios: false, phantomInApp: false },
    "the desktop extension is not an in-app browser");
});

test("denial guidance names the real cause and offers a retry only where retrying can help", async () => {
  const { cameraDeniedGuidance } = await import("../app/(glass)/v2/scan-camera.ts");
  const phantom = cameraDeniedGuidance({ phantomInApp: true, ios: true });
  assert.match(phantom.message, /Phantom’s in-app browser did not allow/);
  assert.match(phantom.alternative, /iPhone Camera app.*Open in Phantom.*six-digit payment code/);
  assert.equal(phantom.retryCanHelp, false);
  const safari = cameraDeniedGuidance({ phantomInApp: false, ios: true });
  assert.match(safari.alternative, /Website Settings.*Camera.*Try camera again/);
  assert.equal(safari.retryCanHelp, true);
  for (const g of [phantom, safari, cameraDeniedGuidance({ phantomInApp: false, ios: false })]) {
    assert.doesNotMatch(`${g.message} ${g.alternative}`, /scanning works|supported in Phantom/i, "never claims a capability");
  }
});

test("the native QR detector is used only when it exists and supports QR", async () => {
  const { nativeQrDetector } = await import("../app/(glass)/v2/scan-camera.ts");
  assert.equal(await nativeQrDetector({}), null);
  class NoQr { static async getSupportedFormats() { return ["ean_13"]; } async detect() { return []; } }
  assert.equal(await nativeQrDetector({ BarcodeDetector: NoQr }), null);
  class Broken { static async getSupportedFormats(): Promise<string[]> { throw new Error("unavailable"); } }
  assert.equal(await nativeQrDetector({ BarcodeDetector: Broken }), null);
  class Qr { formats: string[]; constructor(o: { formats: string[] }) { this.formats = o.formats; } static async getSupportedFormats() { return ["qr_code"]; }
    async detect() { return [{ rawValue: "https://example.test/pay/x" }]; } }
  const detector = await nativeQrDetector({ BarcodeDetector: Qr });
  assert.ok(detector !== null);
  assert.deepEqual((detector as unknown as Qr).formats, ["qr_code"]);
});
