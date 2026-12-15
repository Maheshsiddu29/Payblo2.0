/**
 * On-device QR decoding of a still image: a photo taken with the phone's own camera app (native capture) or an image
 * the user chooses. Nothing leaves the device. Decoding runs in a Web Worker where the browser supports it, so a
 * 12-megapixel photo never blocks the page; every bitmap, canvas and object URL is released after decoding.
 */

export type ImageScanFailure = "UNSUPPORTED_FORMAT" | "TOO_LARGE" | "UNREADABLE_IMAGE" | "NO_QR_FOUND";

export class ImageScanError extends Error {
  readonly code: ImageScanFailure;

  /** Inputs: code - Failure class. Returns: Error. Errors: None. */
  constructor(code: ImageScanFailure) {
    super(code);
    this.code = code;
  }
}

/** The largest image file read, in bytes. Phone photos are 2-12 MB; anything larger is refused before decoding. */
export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
/** The largest decoded image side in pixels: protects memory on older phones (a 48-megapixel photo is about 8000 px). */
export const MAX_IMAGE_SIDE = 12_000;

const IMAGE_TYPES = /^image\/(?:jpeg|jpg|pjpeg|png|webp|gif|bmp|heic|heif|avif)$/u;
const IMAGE_NAMES = /\.(?:jpe?g|png|webp|gif|bmp|heic|heif|avif)$/iu;

/**
 * Checks a chosen file before any decoding: an image type (or, when the browser reports none, an image file name) and
 * a size the device can decode.
 * Inputs: file - Type, size and name of the chosen file. Returns: null when it may be decoded, otherwise the failure.
 * Errors: None.
 */
export function imageFileProblem(file: { type: string; size: number; name?: string }): ImageScanFailure | null {
  if (file.size <= 0) return "UNREADABLE_IMAGE";
  if (file.size > MAX_IMAGE_BYTES) return "TOO_LARGE";
  if (file.type ? !IMAGE_TYPES.test(file.type.toLowerCase()) : !IMAGE_NAMES.test(file.name ?? "")) return "UNSUPPORTED_FORMAT";
  return null;
}

export { attemptGeometry, decodePlan, readFirstQr, type DecodeAttempt } from "./qr-decode.ts";
import { attemptGeometry, readFirstQr } from "./qr-decode.ts";
type Drawable = ImageBitmap | HTMLImageElement;

/**
 * Decodes the image file into a bitmap honouring its orientation, falling back to an image element where
 * createImageBitmap cannot read the format. The caller closes what it receives.
 * Inputs: file - Chosen image. Returns: The drawable image, its size and a release function. Errors: ImageScanError.
 */
async function openImage(file: Blob): Promise<{ image: Drawable; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { image: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch { /* Some formats decode only through an image element (older Safari); try that next. */ }
  }
  const url = URL.createObjectURL(file);
  const element = new Image();
  element.decoding = "async";
  element.src = url;
  try {
    await element.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new ImageScanError("UNREADABLE_IMAGE");
  }
  return { image: element, width: element.naturalWidth, height: element.naturalHeight, release: () => {
    URL.revokeObjectURL(url);
    element.removeAttribute("src");
  } };
}

type WorkerReply = { id: number; text: string | null; error?: "NO_CANVAS" };
const WORKER_TIMEOUT_MS = 4_000;
let worker: Worker | null | undefined;
let nextJob = 0;

/** Inputs: None. Returns: The shared decoding worker, or null when this browser cannot decode in a worker. Errors: None. */
function decodingWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = typeof Worker === "function" && typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function"
      ? new Worker(new URL("./qr-worker.ts", import.meta.url), { type: "module", name: "payblo-qr" }) : null;
  } catch {
    worker = null;
  }
  return worker;
}

/**
 * Decodes a bitmap in the worker. The bitmap is transferred (the page no longer holds its pixels).
 * Inputs: bitmap - Oriented image. Returns: QR text or null; "fallback" when the worker cannot draw. Errors: Worker failure.
 */
function decodeInWorker(target: Worker, bitmap: ImageBitmap): Promise<string | null | "fallback"> {
  const id = ++nextJob;
  return new Promise((resolve, reject) => {
    /** Inputs: event - Worker reply. Returns: Nothing. Errors: None. */
    const onMessage = (event: MessageEvent<WorkerReply>) => {
      if (event.data?.id !== id) return;
      cleanup();
      resolve(event.data.error === "NO_CANVAS" ? "fallback" : event.data.text);
    };
    /** Inputs: None. Returns: Nothing. Errors: Rejects the pending decode so the page can retry locally. */
    const onError = () => { cleanup(); reject(new Error("QR worker failed")); };
    /** Inputs: None. Returns: Nothing. Errors: None. */
    const cleanup = () => {
      clearTimeout(timeout);
      target.removeEventListener("message", onMessage);
      target.removeEventListener("error", onError);
    };
    const timeout = setTimeout(onError, WORKER_TIMEOUT_MS);
    target.addEventListener("message", onMessage);
    target.addEventListener("error", onError);
    try {
      target.postMessage({ id, bitmap }, [bitmap]);
    } catch {
      bitmap.close();
      onError();
    }
  });
}

/**
 * Decodes on the page with jsQR when no worker is available, pausing between attempts.
 * Inputs: image - Decoded image. width and height - Its size. Returns: QR text or null. Errors: ImageScanError.
 */
async function decodeOnPage(image: Drawable, width: number, height: number): Promise<string | null> {
  const { default: jsQR } = await import("jsqr");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new ImageScanError("UNREADABLE_IMAGE");
  try {
    return await readFirstQr(image, width, height, (source, attempt) => {
      const g = attemptGeometry(attempt, width, height);
      canvas.width = g.dw;
      canvas.height = g.dh;
      context.drawImage(source, g.sx, g.sy, g.sw, g.sh, 0, 0, g.dw, g.dh);
      return context.getImageData(0, 0, g.dw, g.dh);
    }, (data, w, h) => jsQR(data, w, h, { inversionAttempts: "attemptBoth" })?.data ?? null,
    () => new Promise((resolve) => setTimeout(resolve, 0)));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Timings of one still-image scan, in milliseconds. */
export type ImageScanTimings = { openMs: number; decodeMs: number };

/**
 * Reads the QR in a photo or chosen image, entirely on this device.
 * Inputs: file - The captured or chosen image. Returns: The QR text and timings. Errors: ImageScanError for every expected failure.
 */
export async function decodeQrImage(file: File): Promise<{ text: string; timings: ImageScanTimings }> {
  const problem = imageFileProblem(file);
  if (problem) throw new ImageScanError(problem);
  const started = performance.now();
  let opened = await openImage(file);
  const decodeStarted = performance.now();
  let released = false;
  /** Inputs: None. Returns: Nothing. Errors: None. */
  const release = () => { if (!released) { released = true; opened.release(); } };
  try {
    if (!opened.width || !opened.height) throw new ImageScanError("UNREADABLE_IMAGE");
    if (Math.max(opened.width, opened.height) > MAX_IMAGE_SIDE) throw new ImageScanError("TOO_LARGE");
    let text: string | null | "fallback" = "fallback";
    const target = opened.image instanceof HTMLImageElement ? null : decodingWorker();
    if (target) {
      // The bitmap moves to the worker, which closes it; the page keeps nothing.
      released = true;
      try {
        text = await decodeInWorker(target, opened.image as ImageBitmap);
      } catch { /* The page retries the same file below. */ }
      if (text === "fallback") {
        // The worker could not draw (or failed): read the file again on the page.
        if (worker === target) {
          target.terminate();
          worker = null;
        }
        opened = await openImage(file);
        released = false;
      }
    }
    if (text === "fallback") text = await decodeOnPage(opened.image, opened.width, opened.height);
    if (!text) throw new ImageScanError("NO_QR_FOUND");
    return { text, timings: { openMs: Math.round(decodeStarted - started), decodeMs: Math.round(performance.now() - decodeStarted) } };
  } finally {
    release();
  }
}

/**
 * What to tell the user after a still image could not be read. Inputs: code - Failure class. Returns: Display text. Errors: None.
 */
export function imageScanMessage(code: ImageScanFailure): string {
  switch (code) {
    case "UNSUPPORTED_FORMAT": return "This file is not an image Payblo can read. Take a photo of the QR, or choose a JPEG or PNG image.";
    case "TOO_LARGE": return "This image is too large to read on this device. Take a new photo of the QR.";
    case "UNREADABLE_IMAGE": return "This photo could not be opened. Take a new photo or choose another image.";
    case "NO_QR_FOUND": return "No QR code was found in the photo. Fit the whole QR in the frame, hold steady and try again.";
  }
}
