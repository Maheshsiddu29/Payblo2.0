import { parseClientTimings, type ClientTimings } from "@payblo/shared/v2";

let scanned: { reference: string; at: number; method: "LIVE" | "NATIVE_CAPTURE" | "IMAGE_IMPORT" } | undefined;

/** Inputs: reference - QR invoice reference. method - How the QR was read. Returns: Nothing. Errors: None. */
export function markScan(reference: string, method: "LIVE" | "NATIVE_CAPTURE" | "IMAGE_IMPORT" = "LIVE") {
  scanned = { reference, at: performance.now(), method };
}

/** Inputs: reference - Rendered invoice reference. Returns: Matching scan timestamp, if observed. Errors: None. */
export function takeScan(reference: string) {
  const at = scanned?.reference === reference ? scanned.at : undefined;
  scanned = undefined;
  return at;
}

/** Inputs: start - Optional monotonic start. end - Monotonic end. Returns: A valid whole duration or undefined. Errors: None. */
export function measuredMs(start: number | undefined, end: number = performance.now()) {
  if (start === undefined) return undefined;
  const delta = end - start;
  return Number.isFinite(delta) && delta >= 0 && delta <= 600_000 ? Math.round(delta) : undefined;
}

/** Inputs: intentId - Observed payment. durations - Browser measurements. Returns: Nothing. Errors: Best-effort telemetry is discarded. */
export function reportTimings(intentId: string, durations: ClientTimings["durations"]) {
  try {
    const observed = Object.fromEntries(Object.entries(durations).filter(([, value]) => value !== undefined));
    if (!Object.keys(observed).length) return;
    const body = parseClientTimings({ durations: observed });
    void fetch(`/api/payblo-v2/payment-intents/${intentId}/client-timings`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), keepalive: true,
    }).catch(() => { /* Checkout is independent of telemetry transport. */ });
  } catch {
    // Ignore invalid measurements or unavailable browser transport.
  }
}

/** Scanner phases measured on this device, in milliseconds. Each is measured separately from any financial execution. */
export type ScanPhase = "CAMERA_LAUNCH" | "CAPTURE_RETURN" | "IMAGE_OPEN" | "QR_DECODE" | "DECODE_TO_INVOICE";
const SCAN_TIMINGS = "payblo-v2:scan-timings";
let rendered: string | undefined;

/**
 * Records one scanner phase as a performance measure ("payblo.scan.<phase>") and keeps the latest values for this tab, so
 * the camera diagnostics page can show them on a phone.
 * Inputs: phase - Measured phase. durationMs - Whole milliseconds. method - Live camera, native capture or image import.
 * Returns: Nothing. Errors: None (measurement never affects scanning).
 */
export function recordScanPhase(phase: ScanPhase, durationMs: number | undefined, method: "LIVE" | "NATIVE_CAPTURE" | "IMAGE_IMPORT") {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 600_000) return;
  try {
    const end = performance.now();
    performance.measure(`payblo.scan.${phase.toLowerCase().replaceAll("_", "-")}`,
      { start: Math.max(0, end - durationMs), end, detail: { method } });
  } catch { /* Older browsers without measure options still scan. */ }
  try {
    const prior = JSON.parse(sessionStorage.getItem(SCAN_TIMINGS) ?? "{}") as Record<string, unknown>;
    sessionStorage.setItem(SCAN_TIMINGS, JSON.stringify({ ...prior, method, [phase]: Math.round(durationMs), at: new Date().toISOString() }));
  } catch { /* Storage is optional. */ }
}

/** Inputs: None. Returns: The latest scanner timings of this tab, or null. Errors: None. */
export function readScanTimings(): Record<string, number | string> | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(SCAN_TIMINGS) ?? "null") as unknown;
    return value && typeof value === "object" ? value as Record<string, number | string> : null;
  } catch { return null; }
}

/**
 * Measures the time from decoding a QR to the invoice's name and amount being on screen, once per scan.
 * Inputs: reference - Rendered invoice reference. method - How the QR was read. Returns: Nothing. Errors: None.
 */
export function noteInvoiceRendered(reference: string) {
  if (!scanned || scanned.reference !== reference || rendered === `${reference}:${scanned.at}`) return;
  rendered = `${reference}:${scanned.at}`;
  recordScanPhase("DECODE_TO_INVOICE", measuredMs(scanned.at), scanned.method);
}
