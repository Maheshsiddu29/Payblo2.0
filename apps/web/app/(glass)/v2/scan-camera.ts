type CameraContext = {
  secure: boolean;
  hasCameraApi: boolean;
  policyAllowsCamera?: boolean;
};

export type ScanFailureStage = "Camera access" | "Camera preview" | "QR reader";

/**
 * Checks whether the browser exposes camera capture before any user interaction.
 * Inputs: context - Browser features and host signals.
 * Returns: A reason to use another entry method, or null when live scanning is offered.
 * Errors: None.
 */
export function cameraUnavailableReason(context: CameraContext): string | null {
  if (!context.secure) return "Live scanning requires HTTPS.";
  if (context.policyAllowsCamera === false) return "This page’s policy blocks camera access.";
  if (!context.hasCameraApi) return "This browser does not expose camera access.";
  return null;
}

/**
 * Reports the failing stage and browser error name without exposing exception details.
 * Inputs: stage - Capture, playback, or decoding step. cause - Browser exception.
 * Returns: A display-safe diagnostic.
 * Errors: None.
 */
export function scanFailureMessage(stage: ScanFailureStage, cause: unknown): string {
  const name = typeof cause === "object" && cause !== null && "name" in cause &&
    typeof cause.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(cause.name) ? cause.name : "UnknownError";
  const detail = stage === "Camera access" && name === "NotAllowedError" ? "The browser blocked camera access."
    : stage === "Camera access" && name === "NotFoundError" ? "No camera is available."
    : stage === "Camera access" ? "The camera could not start."
    : stage === "Camera preview" ? "The camera opened, but the preview could not play."
    : "The camera opened, but Payblo could not read its frames.";
  return `${detail} (${stage} · ${name})`;
}

/** Camera requests tried in order by the diagnostic, from the most specific to the most permissive. */
export const CAMERA_CONSTRAINT_LADDER: readonly { label: string; constraints: MediaStreamConstraints }[] = [
  { label: "rear camera (exact)", constraints: { audio: false, video: { facingMode: { exact: "environment" } } } },
  { label: "rear camera (preferred)", constraints: { audio: false, video: { facingMode: { ideal: "environment" } } } },
  { label: "any camera", constraints: { audio: false, video: true } },
];

/**
 * The browser exception's name only, for diagnostics.
 * Inputs: cause - Thrown value. Returns: A safe identifier such as NotAllowedError, or UnknownError. Errors: None.
 */
export function cameraErrorName(cause: unknown): string {
  return typeof cause === "object" && cause !== null && "name" in cause &&
    typeof cause.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(cause.name) ? cause.name : "UnknownError";
}

/**
 * Whether a captured frame carries an image rather than a blank or uniform surface.
 * Inputs: rgba - Pixel data. Returns: Mean brightness and the spread between darkest and brightest sampled pixels. Errors: None.
 */
export function frameSummary(rgba: Uint8ClampedArray): { pixels: number; meanLuma: number; lumaRange: number } {
  let sum = 0, min = 255, max = 0, n = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4 * 16) {
    const luma = Math.round(0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!);
    sum += luma; n += 1;
    if (luma < min) min = luma;
    if (luma > max) max = luma;
  }
  return { pixels: rgba.length / 4, meanLuma: n === 0 ? 0 : Math.round(sum / n), lumaRange: n === 0 ? 0 : max - min };
}

/**
 * What the live scanner requests, in order: the rear camera if the device has one, then any camera. An exact rear-camera
 * constraint is not used for scanning (laptops and some phones refuse it); the diagnostic ladder still measures it.
 */
export const SCANNER_CAMERA_REQUESTS: readonly MediaStreamConstraints[] = [
  { audio: false, video: { facingMode: { ideal: "environment" } } },
  { audio: false, video: true },
];

/**
 * Whether a failed camera request may be retried with the next, more permissive request. A denial is never retried:
 * asking again cannot change the answer and may show the user a second prompt.
 * Inputs: name - The browser exception name. Returns: True only for constraint, device or hardware-busy failures. Errors: None.
 */
export function shouldTryNextCamera(name: string): boolean {
  return name === "OverconstrainedError" || name === "NotFoundError" || name === "NotReadableError" || name === "AbortError";
}

/** Where the page is running, as far as it affects camera access. */
export type CameraHost = { phantomInApp: boolean; ios: boolean };

/**
 * Detects the browser host from signals the page can read without any permission.
 * Inputs: signals - User agent, platform, touch points and whether the Phantom provider is injected.
 * Returns: The host. Errors: None.
 */
export function cameraHost(signals: { userAgent: string; platform: string; maxTouchPoints: number; phantomProvider: boolean }): CameraHost {
  const ios = /iPhone|iPad|iPod/i.test(signals.userAgent) || (signals.platform === "MacIntel" && signals.maxTouchPoints > 1);
  // Phantom injects its provider into pages of its own in-app browser; on mobile there is no extension, so the provider
  // (or Phantom in the user agent) means the page is inside Phantom's browser.
  const mobile = ios || /Android/i.test(signals.userAgent);
  return { ios, phantomInApp: mobile && (signals.phantomProvider || /\bPhantom(?:Mobile)?\b/i.test(signals.userAgent)) };
}

/**
 * What to tell the user after the browser denied camera access, and what they can do instead. It states what happened
 * and never claims a capability the host does not have.
 * Inputs: host - Where the page runs.
 * Returns: The message and whether retrying in this browser can help.
 * Errors: None.
 */
export function cameraDeniedGuidance(host: CameraHost): { message: string; alternative: string; retryCanHelp: boolean } {
  if (host.phantomInApp) {
    return {
      message: "Phantom’s in-app browser did not allow this page to use the camera.",
      alternative: host.ios
        ? "Scan the merchant’s QR with the iPhone Camera app and open the link, then tap Open in Phantom. Or enter the six-digit payment code."
        : "Scan the merchant’s QR with your phone’s camera and open the link, then tap Open in Phantom. Or enter the six-digit payment code.",
      // A wallet browser that refuses capture does not change its answer on retry; check Phantom's camera setting first.
      retryCanHelp: false,
    };
  }
  return {
    message: "Camera access was blocked for this site.",
    alternative: host.ios
      ? "Allow the camera in Settings, or tap aA in Safari’s address bar, then Website Settings, then Camera. Then tap Try camera again. Or enter the six-digit payment code."
      : "Allow the camera in the site settings (the icon next to the address), then tap Try camera again. Or enter the six-digit payment code.",
    retryCanHelp: true,
  };
}

/** The native QR detector, where the browser has one (Chromium on Android; not Safari). */
export type NativeQrDetector = { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> };

/**
 * Creates the browser's native QR detector when it exists and supports QR, otherwise null (the scanner then uses jsQR).
 * Inputs: scope - The global object. Returns: The detector or null. Errors: None (an unusable detector is treated as absent).
 */
export async function nativeQrDetector(scope: { BarcodeDetector?: unknown }): Promise<NativeQrDetector | null> {
  const Detector = scope.BarcodeDetector as (undefined | (new (options: { formats: string[] }) => NativeQrDetector) & { getSupportedFormats?: () => Promise<string[]> });
  if (typeof Detector !== "function") return null;
  try {
    const formats = typeof Detector.getSupportedFormats === "function" ? await Detector.getSupportedFormats() : [];
    return formats.includes("qr_code") ? new Detector({ formats: ["qr_code"] }) : null;
  } catch {
    return null;
  }
}

/** The ways to read a merchant's QR, in the order they are offered. */
export type ScanMethod = "NATIVE_CAPTURE" | "LIVE" | "IMAGE_IMPORT" | "CAMERA_APP" | "CODE";

/**
 * Orders the scanning methods by what works where the page runs, from capabilities rather than the user agent alone:
 *   1. native capture (the phone's own camera returns one photo) inside iPhone Phantom, whose web view refuses live
 *      camera streams; 2. the live scanner where the browser exposes a usable camera; 3. importing a QR image;
 *   4. the phone Camera app, then Open in Phantom (inside Phantom); 5. the six-digit payment code.
 * Native capture is also offered after the live scanner on any device that supports it, and first whenever live
 * scanning is unavailable or was denied.
 * Inputs: context - Native capture support, why live scanning is unavailable (null when available), whether the
 *   camera was denied in this session, and the host. Returns: Ordered methods. Errors: None.
 */
export function scanMethods(context: { nativeCapture: boolean; liveUnavailable: string | null; denied: boolean; host: CameraHost }): ScanMethod[] {
  const iphonePhantom = context.host.ios && context.host.phantomInApp;
  const live = context.liveUnavailable === null && !context.denied && !(iphonePhantom && context.nativeCapture);
  const methods: ScanMethod[] = [];
  if (context.nativeCapture && (iphonePhantom || !live)) methods.push("NATIVE_CAPTURE");
  if (live) methods.push("LIVE");
  if (context.nativeCapture && !methods.includes("NATIVE_CAPTURE")) methods.push("NATIVE_CAPTURE");
  methods.push("IMAGE_IMPORT");
  if (context.host.phantomInApp) methods.push("CAMERA_APP");
  methods.push("CODE");
  return methods;
}

/**
 * Whether file inputs here can open the device camera directly (the HTML capture attribute). Desktop browsers do not
 * implement it; phones do. Inputs: probe - A file input element. Returns: True when capture is supported. Errors: None.
 */
export function nativeCaptureSupported(probe: object): boolean {
  return "capture" in probe;
}
