/**
 * Decodes a QR from a transferred image bitmap off the main thread, with the browser's native QR detector where it
 * exists and jsQR otherwise. The bitmap is closed and the canvas emptied after every job; nothing is kept between jobs.
 */
import jsQR from "jsqr";
import { attemptGeometry, readFirstQr } from "./qr-decode.ts";

type Job = { id: number; bitmap: ImageBitmap };
type Detector = { detect(source: ImageBitmap | OffscreenCanvas): Promise<{ rawValue: string }[]> };
type WorkerScope = {
  addEventListener(type: "message", listener: (event: MessageEvent<Job>) => void): void;
  postMessage(message: unknown): void;
  BarcodeDetector?: (new (options: { formats: string[] }) => Detector) & { getSupportedFormats?: () => Promise<string[]> };
};

const scope = globalThis as unknown as WorkerScope;
let detector: Promise<Detector | null> | undefined;

/** Inputs: None. Returns: The native QR detector, when this worker has one that reads QR. Errors: None. */
function nativeDetector(): Promise<Detector | null> {
  detector ??= (async () => {
    const Native = scope.BarcodeDetector;
    if (typeof Native !== "function") return null;
    try {
      const formats = typeof Native.getSupportedFormats === "function" ? await Native.getSupportedFormats() : [];
      return formats.includes("qr_code") ? new Native({ formats: ["qr_code"] }) : null;
    } catch {
      return null;
    }
  })();
  return detector;
}

/**
 * Reads one job's bitmap.
 * Inputs: bitmap - Oriented image. Returns: QR text, null when none was found, or "NO_CANVAS". Errors: None (drawing failures end as null).
 */
async function decode(bitmap: ImageBitmap): Promise<string | null | "NO_CANVAS"> {
  const native = await nativeDetector();
  if (native) {
    try {
      const found = (await native.detect(bitmap)).find((code) => typeof code.rawValue === "string" && code.rawValue.length > 0);
      if (found) return found.rawValue;
    } catch { /* Fall through to jsQR, which reads the same pixels. */ }
  }
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return "NO_CANVAS";
  try {
    return await readFirstQr(bitmap, bitmap.width, bitmap.height, (source, attempt, width, height) => {
      const g = attemptGeometry(attempt, width, height);
      canvas.width = g.dw;
      canvas.height = g.dh;
      context.drawImage(source as ImageBitmap, g.sx, g.sy, g.sw, g.sh, 0, 0, g.dw, g.dh);
      return context.getImageData(0, 0, g.dw, g.dh);
    }, (data, w, h) => jsQR(data, w, h, { inversionAttempts: "attemptBoth" })?.data ?? null);
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

scope.addEventListener("message", (event) => {
  const { id, bitmap } = event.data;
  void decode(bitmap).then((result) => {
    bitmap.close();
    scope.postMessage(result === "NO_CANVAS" ? { id, text: null, error: "NO_CANVAS" } : { id, text: result });
  });
});
