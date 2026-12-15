"use client";

import { useEffect, useRef, useState } from "react";
import { parsePaymentLink } from "@payblo/shared/v2";
import { CAMERA_CONSTRAINT_LADDER, cameraErrorName, frameSummary } from "./scan-camera.ts";
import { readScanTimings } from "./checkout-timings.ts";

type Step = { step: string; result: string; ms?: number };
type Environment = Record<string, string | number | boolean | null>;

/**
 * Physical-device camera diagnostics for the QR scanner. Read-only: it signs nothing, resolves nothing and never navigates.
 * Camera access starts only from the button. The report lists capabilities, the exception name of each camera request,
 * preview playback, frame contents and whether a QR was decoded. It never includes images, device labels or QR contents.
 * Inputs: None. Returns: The diagnostic screen. Errors: Every failure is recorded in the report.
 */
export function CameraDiagnostics() {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [environment, setEnvironment] = useState<Environment | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    const read = async () => {
      const page = document as Document & { permissionsPolicy?: { allowsFeature(f: string): boolean }; featurePolicy?: { allowsFeature(f: string): boolean } };
      const provider = window as Window & { phantom?: { solana?: { isPhantom?: boolean } } };
      let permission: string | null = null;
      try {
        permission = (await navigator.permissions?.query({ name: "camera" as PermissionName }))?.state ?? null;
      } catch (cause) { permission = `unsupported (${cameraErrorName(cause)})`; }
      setEnvironment({
        secureContext: window.isSecureContext,
        mediaDevices: typeof navigator.mediaDevices === "object" && navigator.mediaDevices !== null,
        getUserMedia: typeof navigator.mediaDevices?.getUserMedia === "function",
        enumerateDevices: typeof navigator.mediaDevices?.enumerateDevices === "function",
        permissionsPolicyCamera: (page.permissionsPolicy ?? page.featurePolicy)?.allowsFeature("camera") ?? null,
        cameraPermission: permission,
        phantomProvider: provider.phantom?.solana?.isPhantom === true,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints,
      });
    };
    void read();
    return () => stream.current?.getTracks().forEach((track) => track.stop());
  }, []);

  /** Inputs: None. Returns: Nothing. Errors: Recorded as steps. */
  async function run() {
    if (running) return;
    setRunning(true);
    setCopied("");
    const log: Step[] = [];
    const push = (step: Step) => { log.push(step); setSteps([...log]); };
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    try {
      if (typeof navigator.mediaDevices?.getUserMedia !== "function") {
        push({ step: "getUserMedia", result: "not available in this browser" });
        return;
      }
      for (const { label, constraints } of CAMERA_CONSTRAINT_LADDER) {
        const start = performance.now();
        try {
          stream.current = await navigator.mediaDevices.getUserMedia(constraints);
          const track = stream.current.getVideoTracks()[0];
          const settings = track?.getSettings?.() ?? {};
          push({ step: `request: ${label}`, result: `granted (${settings.width ?? "?"}×${settings.height ?? "?"}, facing ${settings.facingMode ?? "unknown"})`,
            ms: Math.round(performance.now() - start) });
          break;
        } catch (cause) {
          push({ step: `request: ${label}`, result: `failed: ${cameraErrorName(cause)}`, ms: Math.round(performance.now() - start) });
        }
      }
      if (!stream.current) return;
      if (typeof navigator.mediaDevices.enumerateDevices === "function") {
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        push({ step: "video inputs", result: String(devices.filter((d) => d.kind === "videoinput").length) });
      }
      const player = video.current!;
      player.srcObject = stream.current;
      const playStart = performance.now();
      try {
        await player.play();
        push({ step: "preview play()", result: "resolved", ms: Math.round(performance.now() - playStart) });
      } catch (cause) {
        push({ step: "preview play()", result: `failed: ${cameraErrorName(cause)}` });
        return;
      }
      const ready = await new Promise<boolean>((resolve) => {
        const until = performance.now() + 4_000;
        const check = () => (player.readyState >= 2 && player.videoWidth > 0) ? resolve(true) : performance.now() > until ? resolve(false) : requestAnimationFrame(check);
        check();
      });
      push({ step: "preview frames", result: ready ? `ready (${player.videoWidth}×${player.videoHeight}, readyState ${player.readyState})` : `none after 4 s (readyState ${player.readyState})` });
      if (!ready) return;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) { push({ step: "frame read", result: "canvas unavailable" }); return; }
      const scale = Math.min(1, 800 / Math.max(player.videoWidth, player.videoHeight));
      canvas.width = Math.round(player.videoWidth * scale);
      canvas.height = Math.round(player.videoHeight * scale);
      let decoder: typeof import("jsqr").default;
      try { decoder = (await import("jsqr")).default; } catch (cause) { push({ step: "QR reader", result: `failed to load: ${cameraErrorName(cause)}` }); return; }
      const until = performance.now() + 15_000;
      let frames = 0, summary = null as ReturnType<typeof frameSummary> | null, decoded: string | null = null;
      while (performance.now() < until && decoded === null) {
        try {
          context.drawImage(player, 0, 0, canvas.width, canvas.height);
          const image = context.getImageData(0, 0, canvas.width, canvas.height);
          summary = frameSummary(image.data);
          frames += 1;
          const result = decoder(image.data, image.width, image.height, { inversionAttempts: "dontInvert" });
          if (result) {
            try { parsePaymentLink(result.data, location.origin); decoded = "Payblo invoice on this site"; } catch { decoded = "a QR that is not a Payblo invoice on this site"; }
          }
        } catch (cause) {
          push({ step: "frame read", result: `failed: ${cameraErrorName(cause)}` });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      push({ step: "frame contents", result: summary ? `${frames} frames; mean luma ${summary.meanLuma}, range ${summary.lumaRange}${summary.lumaRange < 8 ? " (uniform: likely blank)" : ""}` : "no frame" });
      push({ step: "QR decode (15 s, point at a merchant QR)", result: decoded ?? "nothing decoded" });
    } finally {
      stream.current?.getTracks().forEach((track) => track.stop());
      stream.current = null;
      if (video.current) video.current.srcObject = null;
      setRunning(false);
    }
  }

  /** Inputs: None. Returns: Nothing. Errors: Shown inline. */
  async function copy() {
    const report = JSON.stringify({ kind: "payblo-camera-diagnostics", at: new Date().toISOString(), environment, steps }, null, 2);
    try { await navigator.clipboard.writeText(report); setCopied("Report copied."); } catch (cause) { setCopied(`Copy failed (${cameraErrorName(cause)}). Select the report text instead.`); }
  }

  return <section className="glass-stack" aria-label="Camera diagnostics">
    <p className="glass-caption">Checks whether this browser can run Payblo’s QR scanner. It reads nothing from your wallet and makes no payment.</p>
    <section className="glass-panel glass-stack" aria-label="Browser capabilities">
      <h2>Browser</h2>
      {!environment ? <p>Checking…</p> : <dl className="glass-details">
        {Object.entries(environment).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}
      </dl>}
    </section>
    <video ref={video} aria-label="Camera test preview" muted playsInline autoPlay className="glass-diagnostic-preview" />
    <button type="button" className="glass-action glass-primary" disabled={running} onClick={() => void run()}>{running ? "Testing camera…" : "Test camera"}</button>
    {steps.length > 0 && <section className="glass-panel glass-stack" aria-label="Camera test results" role="status">
      <h2>Camera test</h2>
      <ol className="glass-diagnostic-steps">{steps.map((s, i) => <li key={i}><strong>{s.step}</strong>: {s.result}{s.ms !== undefined ? ` · ${s.ms} ms` : ""}</li>)}</ol>
    </section>}
    {environment && <button type="button" className="glass-action glass-secondary" disabled={running} onClick={() => void copy()}>Copy report</button>}
    {copied && <p className="glass-caption" role="status">{copied}</p>}
    <LastScanTimings />
  </section>;
}

/** Inputs: None. Returns: The latest scan phase timings of this tab, for physical acceptance. Errors: None. */
function LastScanTimings() {
  const [timings, setTimings] = useState<Record<string, number | string> | null>(null);
  useEffect(() => setTimings(readScanTimings()), []);
  if (!timings) return null;
  return <section className="glass-panel glass-stack" aria-label="Last scan timings">
    <h2>Last scan in this tab</h2>
    <dl className="glass-details">{Object.entries(timings).map(([key, value]) => <div key={key}><dt>{key}</dt>
      <dd>{typeof value === "number" ? `${value} ms` : value}</dd></div>)}</dl>
  </section>;
}
