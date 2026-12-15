"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { markScan, measuredMs, recordScanPhase } from "./checkout-timings.ts";
import { scanDestination } from "./receive-link.ts";
import { cameraHost, cameraUnavailableReason, nativeCaptureSupported, scanMethods, type ScanMethod } from "./scan-camera.ts";
import { ImageScanError, imageScanMessage } from "./scan-image.ts";
import { Icon } from "./controls.tsx";
import { useWallet } from "./wallet.tsx";

export const SCAN_NOTICE = "payblo-v2:scan-notice";
export const CAMERA_DENIAL = "payblo-v2:camera-denied";
type StillMethod = "NATIVE_CAPTURE" | "IMAGE_IMPORT";

/** Inputs: text - QR contents. Returns: Why it does not lead into Payblo checkout. Errors: None. */
function unsupportedMessage(kind: "SOLANA_PAY" | "UNSUPPORTED") {
  return kind === "SOLANA_PAY"
    ? "This Solana Pay QR opens in a compatible wallet. For Payblo checkout, ask for a Payblo QR or payment code."
    : "This QR is not a Payblo payment. Use the merchant’s Payblo QR or enter their six-digit payment code.";
}

/**
 * Where the page runs and which scanning methods it supports, read after hydration from capabilities.
 * Inputs: None. Returns: Ordered methods, or null before the first client render. Errors: None.
 */
export function useScanMethods(): ScanMethod[] | null {
  const { wallets } = useWallet();
  const [methods, setMethods] = useState<ScanMethod[] | null>(null);
  useEffect(() => {
    const provider = window as Window & { phantom?: { solana?: { isPhantom?: boolean } }; solana?: { isPhantom?: boolean } };
    const host = cameraHost({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
      phantomProvider: provider.phantom?.solana?.isPhantom === true || provider.solana?.isPhantom === true || wallets.some((w) => w.name === "Phantom") });
    type CameraPolicy = { allowsFeature(feature: string): boolean };
    const page = document as Document & { permissionsPolicy?: CameraPolicy; featurePolicy?: CameraPolicy };
    let denied = false;
    try { denied = sessionStorage.getItem(CAMERA_DENIAL) === "1"; } catch { /* No stored denial. */ }
    setMethods(scanMethods({
      nativeCapture: nativeCaptureSupported(document.createElement("input")), denied, host,
      liveUnavailable: cameraUnavailableReason({ secure: window.isSecureContext, hasCameraApi: typeof navigator.mediaDevices?.getUserMedia === "function",
        policyAllowsCamera: (page.permissionsPolicy ?? page.featurePolicy)?.allowsFeature("camera") }),
    }));
  }, [wallets]);
  return methods;
}

/**
 * Reads a QR from one captured photo or chosen image, entirely on this device, and opens what it leads to.
 * Inputs: onFailure - Optional handler for a failure message (defaults to the returned notice).
 * Returns: The file input handlers, the reading state and the latest notice. Errors: Shown as notices; nothing is uploaded.
 */
export function useStillScan(onFailure?: (message: string) => void) {
  const router = useRouter();
  const [reading, setReading] = useState(false);
  const [notice, setNotice] = useState("");
  const opened = useRef<{ method: StillMethod; at: number } | null>(null);
  const busy = useRef(false);

  /** Inputs: message - Failure text. Returns: Nothing. Errors: None. */
  const fail = useCallback((message: string) => {
    setNotice(message);
    onFailure?.(message);
  }, [onFailure]);

  /** Inputs: method - Capture or import. input - Hidden file input. Returns: Nothing. Errors: None. */
  const open = useCallback((method: StillMethod, input: HTMLInputElement | null) => {
    if (!input || busy.current) return;
    setNotice("");
    opened.current = { method, at: performance.now() };
    input.value = "";
    input.click();
  }, []);

  /** Inputs: method - Capture or import. input - File input after the picker closed. Returns: Nothing. Errors: Shown as notices. */
  const chosen = useCallback(async (method: StillMethod, input: HTMLInputElement) => {
    const file = input.files?.[0];
    // Clearing the input lets the same photo be retaken or the same image chosen again, and drops the page's file reference.
    input.value = "";
    const returned = performance.now();
    const start = opened.current?.method === method ? opened.current.at : undefined;
    opened.current = null;
    if (!file) { setNotice("No photo was taken. Tap again when the QR is ready."); return; }
    if (busy.current) return;
    busy.current = true;
    setReading(true);
    setNotice("");
    if (method === "NATIVE_CAPTURE") recordScanPhase("CAPTURE_RETURN", measuredMs(start, returned), method);
    try {
      const { decodeQrImage } = await import("./scan-image.ts");
      const { text, timings } = await decodeQrImage(file);
      recordScanPhase("IMAGE_OPEN", timings.openMs, method);
      recordScanPhase("QR_DECODE", timings.decodeMs, method);
      const destination = scanDestination(text, location.origin);
      if (destination.kind === "CHECKOUT") {
        markScan(destination.reference, method);
        router.push(destination.path);
        return;
      }
      if (destination.kind === "RECEIVE") { router.push(destination.path); return; }
      fail(unsupportedMessage(destination.kind));
    } catch (cause) {
      fail(cause instanceof ImageScanError ? imageScanMessage(cause.code) : "This photo could not be read. Take a new photo or enter the payment code.");
    } finally {
      busy.current = false;
      setReading(false);
    }
  }, [router, fail]);

  /** Inputs: None. Returns: Nothing. Errors: None. The picker was closed without a photo (where the browser reports it). */
  const cancelled = useCallback(() => {
    opened.current = null;
    setNotice("No photo was taken. Tap again when the QR is ready.");
  }, []);

  return { reading, notice, setNotice, open, chosen, cancelled };
}

/**
 * The hidden file input for one still-image method. Inputs: method - Capture (opens the rear camera) or import.
 * inputRef - Receives the element. onChosen and onCancelled - Picker outcome. Returns: The input. Errors: None.
 */
export function StillInput({ method, inputRef, onChosen, onCancelled }: {
  method: StillMethod; inputRef: (element: HTMLInputElement | null) => void;
  onChosen: (method: StillMethod, input: HTMLInputElement) => void; onCancelled: () => void;
}) {
  const local = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const element = local.current;
    if (!element) return;
    element.addEventListener("cancel", onCancelled);
    return () => element.removeEventListener("cancel", onCancelled);
  }, [onCancelled]);
  return <input ref={(element) => { local.current = element; inputRef(element); }} type="file" accept="image/*" className="glass-file-input" tabIndex={-1}
    aria-hidden="true" {...(method === "NATIVE_CAPTURE" ? { capture: "environment" } : {})}
    data-scan-method={method} onChange={(event) => void onChosen(method, event.currentTarget)} />;
}

/**
 * Still-image scanning: take a photo with the phone's camera, or choose a QR image.
 * Inputs: methods - Ordered methods for this device. primary - Whether the first still method is the page's main action.
 *   children - Content shown under the actions.
 * Returns: The buttons, their inputs and the reading status. Errors: Shown inline.
 */
export function StillImageScan({ methods, primary, children }: { methods: ScanMethod[]; primary: boolean; children?: ReactNode }) {
  const scan = useStillScan();
  const capture = useRef<HTMLInputElement | null>(null);
  const library = useRef<HTMLInputElement | null>(null);
  const [handed, setHanded] = useState("");
  useEffect(() => {
    try {
      const pending = sessionStorage.getItem(SCAN_NOTICE);
      if (pending) { sessionStorage.removeItem(SCAN_NOTICE); setHanded(pending.slice(0, 300)); }
    } catch { /* No handed-over notice. */ }
  }, []);
  const stills = methods.filter((method): method is StillMethod => method === "NATIVE_CAPTURE" || method === "IMAGE_IMPORT");
  const notice = scan.notice || handed;
  return <section className="glass-stack glass-still-scan" aria-label="Scan a QR photo">
    <div className="glass-actions">
      {stills.map((method, index) => <button key={method} type="button" disabled={scan.reading}
        className={`glass-action ${primary && index === 0 ? "glass-primary" : "glass-secondary glass-material"}`}
        onClick={() => { setHanded(""); scan.open(method, method === "NATIVE_CAPTURE" ? capture.current : library.current); }}>
        <Icon name="scan" />{method === "NATIVE_CAPTURE" ? "Take photo of QR" : "Choose QR image"}
      </button>)}
    </div>
    {stills.map((method) => <StillInput key={method} method={method} onChosen={scan.chosen} onCancelled={scan.cancelled}
      inputRef={(element) => { if (method === "NATIVE_CAPTURE") capture.current = element; else library.current = element; }} />)}
    <p className="glass-code-status" role={notice && !scan.reading ? "alert" : "status"}>{scan.reading ? "Reading QR on this device…" : notice}</p>
    {children}
  </section>;
}

/**
 * The home Scan & Pay action. Where native capture is the first scanning method (iPhone Phantom), a tap opens the phone
 * camera at once and the photo is read on this device; elsewhere it opens the scanner screen. A failure continues on the
 * scanner screen with the reason, where every other method is offered.
 * Inputs: children - Icon and label. Returns: The action. Errors: Shown on the scanner screen.
 */
export function ScanPayAction({ children, link }: { children: ReactNode; link: ReactNode }) {
  const router = useRouter();
  const methods = useScanMethods();
  const capture = useRef<HTMLInputElement | null>(null);
  const scan = useStillScan(useCallback((message: string) => {
    try { sessionStorage.setItem(SCAN_NOTICE, message); } catch { /* The scanner screen still offers every method. */ }
    router.push("/v2/scan");
  }, [router]));
  if (methods?.[0] !== "NATIVE_CAPTURE") return <>{link}</>;
  return <>
    <button type="button" disabled={scan.reading} aria-describedby="scan-pay-status"
      onClick={() => scan.open("NATIVE_CAPTURE", capture.current)}>{children}</button>
    <StillInput method="NATIVE_CAPTURE" inputRef={(element) => { capture.current = element; }} onChosen={scan.chosen} onCancelled={() => undefined} />
    <span id="scan-pay-status" className="glass-visually-hidden" role="status">{scan.reading ? "Reading QR on this device…" : scan.notice}</span>
  </>;
}
