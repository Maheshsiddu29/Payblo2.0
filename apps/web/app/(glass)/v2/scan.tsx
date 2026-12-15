"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ActionLink } from "./controls.tsx";
import { WalletPanel } from "./account.tsx";
import { markScan, measuredMs, recordScanPhase } from "./checkout-timings.ts";
import { normalizePaymentCodeInput, parsePaymentCodeResolution, PAYMENT_CODE_LENGTH } from "./payment-codes.ts";
import { SCANNER_CAMERA_REQUESTS, cameraDeniedGuidance, cameraErrorName, cameraHost, cameraUnavailableReason, nativeCaptureSupported, nativeQrDetector,
  scanFailureMessage, scanMethods, shouldTryNextCamera, type ScanFailureStage, type ScanMethod } from "./scan-camera.ts";
import { scanDestination } from "./receive-link.ts";
import { CAMERA_DENIAL, StillImageScan } from "./scan-still.tsx";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";
import { handOffStatus } from "./checkout-handoff.ts";

const CODE_DRAFT = "payblo-v2:payment-code-draft";
let cameraDenied = false;

/**
 * Inputs: onScanPage - Whether the scanner route is already open. cameraNotice - Why code entry is preferred. cameraAlternative - What the
 *   user can do instead (defaults to the phone camera hand-off). onRetryCamera - Offered when retrying in this browser can help.
 * Returns: Code entry and wallet sign-in. Errors: Lookup failures are shown inline.
 */
function CodeEntry({ onScanPage = false, cameraNotice, cameraAlternative, onRetryCamera, scanOffered = false }:
  { onScanPage?: boolean; cameraNotice?: string | null; cameraAlternative?: string | null; onRetryCamera?: (() => void) | null; scanOffered?: boolean }) {
  const router = useRouter();
  const wallet = useWallet();
  const sessionId = wallet.session?.sessionId;
  const invalidateSession = wallet.invalidateSession;
  const [value, setValue] = useState("");
  const [draftReady, setDraftReady] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [retry, setRetry] = useState(0);
  const [retryUntil, setRetryUntil] = useState(0);
  const retryDeadline = useRef(0);

  useEffect(() => {
    try { setValue(normalizePaymentCodeInput(sessionStorage.getItem(CODE_DRAFT) ?? "")); }
    catch { /* In-memory entry remains available. */ }
    setDraftReady(true);
  }, []);

  useEffect(() => {
    if (!retryUntil) return;
    const timer = setTimeout(() => setRetryUntil(0), Math.max(0, retryUntil - performance.now()));
    return () => clearTimeout(timer);
  }, [retryUntil]);

  useEffect(() => {
    // Six digits typed: load the checkout's code while the code is looked up (read-only; nothing is prepared).
    if (value.length === PAYMENT_CODE_LENGTH) void import("./checkout.tsx").catch(() => undefined);
  }, [value]);

  useEffect(() => {
    if (!sessionId || value.length !== PAYMENT_CODE_LENGTH || retryDeadline.current > performance.now()) return;
    const controller = new AbortController();
    setChecking(true);
    setError("");
    void api("payment-codes/resolve", (data) => parsePaymentCodeResolution(data, location.origin), {
      method: "POST", body: { cluster: wallet.cluster, code: value }, signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status.cluster !== wallet.cluster) throw new Error("Wrong checkout network.");
      try { sessionStorage.removeItem(CODE_DRAFT); } catch { /* The resolved path remains usable. */ }
      if (result.checkout) handOffStatus(result.checkout);
      router.push(`/pay/${result.reference}`);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError) {
        if (cause.code === "UNAUTHENTICATED" || cause.code === "SESSION_EXPIRED") {
          setError("Sign in again to check this code.");
          invalidateSession();
        } else if (cause.code === "PAYMENT_CODE_NOT_FOUND") {
          setError("This code is invalid, expired, or no longer available. Ask the merchant for a current code.");
        } else if (cause.code === "PAYMENT_CODE_ATTEMPTS_EXCEEDED" || cause.code === "RATE_LIMITED") {
          const delay = Math.max(1, cause.retryAfterSeconds);
          retryDeadline.current = performance.now() + delay * 1000;
          setRetryUntil(retryDeadline.current);
          setError(`Too many attempts. Try again in ${delay} seconds.`);
        } else if (cause.code === "VALIDATION_FAILED") setError("Enter the six digits shown by the merchant.");
        else setError("Code lookup is unavailable. Try again.");
      } else setError("Code lookup is unavailable. Try again.");
    }).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [value, sessionId, retry, router, wallet.cluster, invalidateSession]);

  /** Inputs: text - Typed or pasted code. Returns: Nothing. Errors: Storage fallback retains in-memory digits. */
  function edit(text: string) {
    const next = normalizePaymentCodeInput(text);
    if (next === value) return;
    setValue(next);
    setChecking(false);
    setError(retryUntil > performance.now() ? "Wait to try another code, or scan the QR." : "");
    try { sessionStorage.setItem(CODE_DRAFT, next); } catch { /* Keep the digits during in-page authentication. */ }
  }

  return <section className="glass-stack">
    <div className="glass-field">
      <label htmlFor="payment-code">Six-digit payment code</label>
      <input id="payment-code" className="glass-code-input" type="text" inputMode="numeric"
        autoComplete="off" spellCheck={false} placeholder="000 000" disabled={!draftReady} value={value} onChange={(event) => edit(event.target.value)} />
    </div>
    {cameraNotice && <p className="glass-caption" role="status">{cameraNotice}</p>}
    {cameraNotice && <p className="glass-caption">{cameraAlternative ?? "Scan the merchant’s QR with your phone’s Camera app. Open the invoice link, then tap Open in Phantom on that invoice."}</p>}
    {/* One reserved line for the lookup's progress or its error, so neither moves the actions (UX-PERF-01 D3).
        While a saved session is still being restored the lookup is about to run: say so instead of asking to sign in. */}
    <p className="glass-code-status" role={error ? "alert" : "status"}>
      {error || (checking || value.length === PAYMENT_CODE_LENGTH && wallet.loading ? "Finding invoice…" : "")}
    </p>
    <div className="glass-actions">
      {error && wallet.session && value.length === PAYMENT_CODE_LENGTH && !checking &&
        <button type="button" className="glass-action glass-primary" disabled={retryUntil > 0}
          onClick={() => setRetry((count) => count + 1)}>Retry code</button>}
      {onScanPage
        ? (onRetryCamera
          ? <button type="button" className="glass-action glass-secondary" onClick={onRetryCamera}>Try camera again</button>
          : scanOffered ? null : <button type="button" className="glass-action glass-secondary" disabled>Scan QR</button>)
        : <ActionLink href="/v2/scan" secondary>Scan QR</ActionLink>}
    </div>
    {/* Signing in is needed only once per device; it appears below the actions so nothing above it moves. */}
    {value.length === PAYMENT_CODE_LENGTH && !wallet.session && !wallet.loading && <>
      <p className="glass-caption">Sign in to find this invoice.</p><WalletPanel />
    </>}
  </section>;
}

type CameraPolicy = { allowsFeature(feature: string): boolean };

/**
 * Offers the scanning methods in the order that works where the page runs: native capture inside iPhone Phantom, the
 * live scanner on supported browsers, QR image import, the Camera app hand-off inside Phantom, and the six-digit code.
 * Inputs: preferCode - Whether the current route explicitly requests code entry.
 * Returns: The scanner, still-image actions and the existing authenticated code form.
 * Errors: Capture and decoder failures return to the other methods with a stage-specific message.
 */
export function PaymentEntry({ preferCode = false }: { preferCode?: boolean }) {
  const { wallets } = useWallet();
  const [unavailable, setUnavailable] = useState<string | null | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const [denied, setDenied] = useState<ReturnType<typeof cameraDeniedGuidance> | null>(null);
  const [nativeCapture, setNativeCapture] = useState(false);

  /** Inputs: None. Returns: Where the page runs, from signals readable without permission. Errors: None. */
  const host = useCallback(() => {
    const provider = window as Window & { phantom?: { solana?: { isPhantom?: boolean } }; solana?: { isPhantom?: boolean } };
    return cameraHost({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
      phantomProvider: provider.phantom?.solana?.isPhantom === true || provider.solana?.isPhantom === true || wallets.some((w) => w.name === "Phantom") });
  }, [wallets]);

  useEffect(() => {
    if (preferCode) return;
    setNativeCapture(nativeCaptureSupported(document.createElement("input")));
    try { cameraDenied ||= sessionStorage.getItem(CAMERA_DENIAL) === "1"; }
    catch { /* Retain any in-memory denial when storage is unavailable. */ }
    const page = document as Document & { permissionsPolicy?: CameraPolicy; featurePolicy?: CameraPolicy };
    if (cameraDenied) {
      const guidance = cameraDeniedGuidance(host());
      setDenied(guidance);
      setUnavailable(guidance.message);
      return;
    }
    setUnavailable(cameraUnavailableReason({
      secure: window.isSecureContext, hasCameraApi: typeof navigator.mediaDevices?.getUserMedia === "function",
      policyAllowsCamera: (page.permissionsPolicy ?? page.featurePolicy)?.allowsFeature("camera"),
    }));
  }, [preferCode, host]);

  /** Inputs: stage - Failing scanner stage. cause - Browser failure. Returns: Nothing. Errors: Storage failures retain the in-memory denial. */
  const handleFailure = useCallback((stage: ScanFailureStage, cause: unknown) => {
    if (stage === "Camera access" && cameraErrorName(cause) === "NotAllowedError") {
      cameraDenied = true;
      try { sessionStorage.setItem(CAMERA_DENIAL, "1"); }
      catch { /* In-memory denial prevents repeated prompts during navigation. */ }
      const guidance = cameraDeniedGuidance(host());
      setDenied(guidance);
      setFailure(`${guidance.message} (${stage} · NotAllowedError)`);
      return;
    }
    setFailure(scanFailureMessage(stage, cause));
  }, [host]);

  /**
   * The user's own request to try the camera again after a denial: forget the denial and reload, because browsers that
   * remember a denial for the page (Safari) ask again only on a fresh load. Inputs: None. Returns: Nothing. Errors: None.
   */
  const retryCamera = useCallback(() => {
    cameraDenied = false;
    try { sessionStorage.removeItem(CAMERA_DENIAL); }
    catch { /* Nothing stored. */ }
    location.reload();
  }, []);

  if (preferCode) return <CodeEntry />;
  if (unavailable === undefined) return <ActionLink href="/v2/link">Enter payment code</ActionLink>;
  const methods: ScanMethod[] = scanMethods({ nativeCapture, liveUnavailable: failure ?? unavailable, denied: denied !== null, host: host() });
  const iphonePhantom = methods[0] === "NATIVE_CAPTURE" && host().ios && host().phantomInApp;
  const stills = methods.some((method) => method === "NATIVE_CAPTURE" || method === "IMAGE_IMPORT");
  if (methods[0] === "LIVE") {
    return <CameraScanner onFailure={handleFailure}>
      {stills && <StillImageScan methods={methods} primary={false} />}
    </CameraScanner>;
  }
  return <>
    {stills && <StillImageScan methods={methods} primary>
      {iphonePhantom && !failure && <p className="glass-caption">Phantom opens your camera for one photo. Payblo reads the QR on this phone and never uploads it.</p>}
    </StillImageScan>}
    <CodeEntry onScanPage scanOffered={stills} cameraNotice={iphonePhantom && !failure ? null : failure ?? unavailable}
      cameraAlternative={denied?.alternative ?? null} onRetryCamera={denied?.retryCanHelp === true ? retryCamera : null} />
  </>;
}

/** Inputs: onFailure - Returns the user to code entry with diagnostics. Returns: Opt-in video scanner. Errors: Reported according to capture stage. */
function CameraScanner({ onFailure, children }: { onFailure: (stage: ScanFailureStage, cause: unknown) => void; children?: ReactNode }) {
  const router = useRouter();
  const video = useRef<HTMLVideoElement>(null);
  const capture = useRef<{ stream: MediaStream | null } | null>(null);
  const [open, setOpen] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [notice, setNotice] = useState("");
  const tapped = useRef<number | undefined>(undefined);

  /** Inputs: None. Returns: Nothing. Errors: None. */
  const releaseCapture = useCallback(() => {
    capture.current?.stream?.getTracks().forEach((track) => track.stop());
    capture.current = null;
  }, []);

  /** Inputs: None. Returns: Nothing. Errors: None. */
  const closeCamera = useCallback(() => {
    releaseCapture();
    setOpen(false);
    setStream(null);
  }, [releaseCapture]);

  useEffect(() => {
    /** Inputs: None. Returns: Nothing. Errors: None. */
    function visibilityChanged() {
      if (document.hidden) closeCamera();
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    // iOS may keep the page in the back-forward cache without a visibility change: stop the camera when it is put away.
    window.addEventListener("pagehide", closeCamera);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("pagehide", closeCamera);
      releaseCapture();
    };
  }, [closeCamera, releaseCapture]);

  useEffect(() => {
    const preview = video.current;
    if (!stream || !preview) return;
    const player = preview;
    let stopped = false;
    let frame = 0;

    /** Inputs: stage - Failing stage. cause - Browser exception. Returns: Nothing. Errors: Reported in the fallback view. */
    function fail(stage: ScanFailureStage, cause: unknown) {
      if (stopped || capture.current?.stream !== stream) return;
      stopped = true;
      closeCamera();
      onFailure(stage, cause);
    }

    /** Inputs: None. Returns: Nothing. Errors: Playback and frame reading are reported separately. */
    async function scan() {
      try {
        player.srcObject = stream;
        await player.play();
      } catch (cause) {
        fail("Camera preview", cause);
        return;
      }
      if (stopped) return;
      recordScanPhase("CAMERA_LAUNCH", measuredMs(tapped.current), "LIVE");

      // The OS or another app can take the camera away (a call, the Camera app): stop cleanly and say so.
      const ended = () => {
        if (stopped) return;
        stopped = true;
        closeCamera();
        setNotice("The camera stopped. Tap Open camera to scan again.");
      };
      stream!.getVideoTracks().forEach((track) => track.addEventListener("ended", ended, { once: true }));

      try {
        const native = await nativeQrDetector(window as unknown as { BarcodeDetector?: unknown });
        const decoder = native === null ? await import("jsqr") : null;
        if (stopped) return;
        const canvas = document.createElement("canvas");
        const drawingContext = canvas.getContext("2d", { willReadFrequently: true });
        if (!drawingContext) throw new DOMException("Canvas is unavailable", "NotSupportedError");
        const context = drawingContext;
        let lastFrame = 0;

        let detecting = false;

        /** Inputs: text - Decoded QR contents. Returns: Nothing. Errors: None (unsupported contents become a notice). */
        function handleDecoded(text: string) {
          const destination = scanDestination(text, location.origin);
          stopped = true;
          closeCamera();
          if (destination.kind === "CHECKOUT") markScan(destination.reference, "LIVE");
          if (destination.kind === "CHECKOUT" || destination.kind === "RECEIVE") {
            router.push(destination.path);
            return;
          }
          setNotice(destination.kind === "SOLANA_PAY"
            ? "This Solana Pay QR opens in a compatible wallet. For Payblo checkout, ask for a Payblo QR or payment code."
            : "Use the merchant’s Payblo QR or enter their six-digit payment code.");
        }

        /** Inputs: now - Animation timestamp in milliseconds. Returns: Nothing. Errors: Frame and decoder errors end scanning. */
        function readFrame(now: number) {
          if (stopped || capture.current?.stream !== stream) return;
          frame = requestAnimationFrame(readFrame);
          if (player.readyState < 2 || !player.videoWidth || !player.videoHeight || now - lastFrame < 150) return;
          lastFrame = now;
          if (native !== null) {
            // The native detector reads the video element directly; one detection in flight at a time.
            if (detecting) return;
            detecting = true;
            native.detect(player).then((codes) => {
              detecting = false;
              const text = codes.find((code) => typeof code.rawValue === "string" && code.rawValue.length > 0)?.rawValue;
              if (text !== undefined && !stopped) handleDecoded(text);
            }, (cause: unknown) => { detecting = false; fail("QR reader", cause); });
            return;
          }
          let result;
          try {
            const scale = Math.min(1, 640 / Math.max(player.videoWidth, player.videoHeight));
            const width = Math.round(player.videoWidth * scale);
            const height = Math.round(player.videoHeight * scale);
            if (canvas.width !== width) canvas.width = width;
            if (canvas.height !== height) canvas.height = height;
            context.drawImage(player, 0, 0, canvas.width, canvas.height);
            const image = context.getImageData(0, 0, canvas.width, canvas.height);
            result = decoder!.default(image.data, image.width, image.height, { inversionAttempts: "dontInvert" });
          } catch (cause) {
            fail("QR reader", cause);
            return;
          }
          if (!result) return;
          handleDecoded(result.data);
        }
        frame = requestAnimationFrame(readFrame);
      } catch (cause) { fail("QR reader", cause); }
    }
    void scan();
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      player.srcObject = null;
    };
  }, [stream, closeCamera, onFailure, router]);

  /** Inputs: None. Returns: Nothing. Errors: Capture errors include the original exception name. */
  async function toggleCamera() {
    setNotice("");
    if (capture.current) {
      closeCamera();
      return;
    }

    const attempt: { stream: MediaStream | null } = { stream: null };
    capture.current = attempt;
    tapped.current = performance.now();
    setOpen(true);
    try {
      let media: MediaStream | null = null;
      for (const [index, constraints] of SCANNER_CAMERA_REQUESTS.entries()) {
        try {
          media = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (cause) {
          // Only a missing or busy rear camera is retried with any camera; a denial is final (no second prompt).
          if (index === SCANNER_CAMERA_REQUESTS.length - 1 || !shouldTryNextCamera(cameraErrorName(cause)) || capture.current !== attempt) throw cause;
        }
      }
      if (media === null) throw new DOMException("No camera stream", "NotFoundError");
      if (capture.current !== attempt) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      attempt.stream = media;
      setStream(media);
    } catch (cause) {
      if (capture.current !== attempt) return;
      closeCamera();
      onFailure("Camera access", cause);
    }
  }

  return <>
    <p className="glass-scan-copy">Scan a Payblo payment QR</p>
    <div className="glass-scan-preview">
      {open && <video ref={video} aria-label="QR camera preview" muted playsInline />}
      <div className="glass-camera-guide" aria-hidden="true" />
    </div>
    <p className="glass-scan-copy glass-code-status" role="status">{notice || (open && !stream ? "Opening camera…" : "")}</p>
    <footer className="glass-actions">
      <button className="glass-action glass-primary" type="button" onClick={() => void toggleCamera()}>
        {open ? "Stop camera" : "Open camera"}
      </button>
      <ActionLink href="/v2/link" secondary>Enter payment code</ActionLink>
    </footer>
    {children}
  </>;
}
