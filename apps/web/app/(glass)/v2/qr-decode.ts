/**
 * Pure QR decoding plan, shared by the page (main-thread fallback) and the decoding Web Worker.
 * It must not reference the worker entry: the worker imports this module, and a worker whose own bundle names the
 * worker entry is a cycle that hangs Turbopack's production chunking (M6.6 Q-01).
 */

/** One decoding attempt: the source region (fractions of the image) and the longest side it is drawn at. */
export type DecodeAttempt = { x: number; y: number; width: number; height: number; side: number };

/**
 * The attempts made on one photo, cheapest first. A QR usually fills the middle of a deliberate photo, so the centre
 * is read at a moderate size first; the whole image follows at two sizes, and a large centre crop last for a small or
 * distant code. Images smaller than an attempt are drawn at their own size (never enlarged).
 * Inputs: width and height - Decoded image size in pixels. Returns: Ordered attempts. Errors: None.
 */
export function decodePlan(width: number, height: number): DecodeAttempt[] {
  const longest = Math.max(width, height);
  const attempts: DecodeAttempt[] = [
    { x: 0.15, y: 0.15, width: 0.7, height: 0.7, side: 1024 },
    { x: 0, y: 0, width: 1, height: 1, side: 1024 },
    { x: 0, y: 0, width: 1, height: 1, side: 1600 },
    { x: 0.25, y: 0.25, width: 0.5, height: 0.5, side: 1400 },
  ];
  const seen = new Set<string>();
  return attempts.filter((attempt) => {
    const side = Math.min(attempt.side, Math.round(longest * Math.max(attempt.width, attempt.height)));
    const key = `${attempt.x}:${attempt.y}:${attempt.width}:${side}`;
    if (side < 64 || seen.has(key)) return false;
    seen.add(key);
    attempt.side = side;
    return true;
  });
}

/**
 * The canvas size and source rectangle for one attempt.
 * Inputs: attempt - Region and size. width and height - Image size. Returns: Source rectangle and output size, in pixels.
 * Errors: None.
 */
export function attemptGeometry(attempt: DecodeAttempt, width: number, height: number) {
  const sx = Math.round(attempt.x * width);
  const sy = Math.round(attempt.y * height);
  const sw = Math.max(1, Math.round(attempt.width * width));
  const sh = Math.max(1, Math.round(attempt.height * height));
  const scale = Math.min(1, attempt.side / Math.max(sw, sh));
  return { sx, sy, sw, sh, dw: Math.max(1, Math.round(sw * scale)), dh: Math.max(1, Math.round(sh * scale)) };
}

/** What a still image decoder needs from the browser. */
type Drawable = ImageBitmap | HTMLImageElement;
type ReadPixels = (source: Drawable, attempt: DecodeAttempt, width: number, height: number) => ImageData | null;
type QrReader = (data: Uint8ClampedArray, width: number, height: number) => string | null;

/**
 * Runs the attempts of the decode plan on one image until a QR is read.
 * Inputs: source - Decoded image. width and height - Its size. read - Draws one attempt and returns its pixels. decode - Reads a QR.
 *   yieldBetween - Optional pause between attempts so a main-thread fallback stays responsive.
 * Returns: The QR text, or null when no attempt found one. Errors: Propagates drawing errors.
 */
export async function readFirstQr(source: Drawable, width: number, height: number, read: ReadPixels, decode: QrReader,
  yieldBetween?: () => Promise<void>): Promise<string | null> {
  for (const attempt of decodePlan(width, height)) {
    const pixels = read(source, attempt, width, height);
    if (pixels) {
      const text = decode(pixels.data, pixels.width, pixels.height);
      if (text) return text;
    }
    if (yieldBetween) await yieldBetween();
  }
  return null;
}
