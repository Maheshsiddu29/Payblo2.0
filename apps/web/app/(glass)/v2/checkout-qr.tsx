import qrCode from "qrcode-generator";
import { formatPaymentCode } from "./payment-codes.ts";

/**
 * Renders the approved QR surface from an issued checkout link.
 * Inputs:
 *   url - Validated checkout or receiving link. paymentCode - Optional code for the same invoice. label - Accessible name.
 *
 * Returns:
 *   A scannable QR with a quiet zone and the numeric fallback.
 *
 * Errors:
 *   None for bounded checkout URLs.
 */
export function CheckoutQr({ url, paymentCode, label = "Scan to open this Payblo invoice" }: { url: string; paymentCode: string | null; label?: string }) {
  const qr = qrCode(0, "M");
  qr.addData(url);
  qr.make();
  const size = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (qr.isDark(row, column)) path += `M${column + 4} ${row + 4}h1v1h-1z`;
    }
  }
  // The six-digit code comes first: it is what a customer types at the counter, and on phones the QR below it would
  // otherwise push it under the bottom navigation (M6.6 D-03).
  return <div className="glass-invoice-qr">
    {paymentCode && <div><p className="glass-caption">Payment code</p>
      <strong className="glass-payment-code">{formatPaymentCode(paymentCode)}</strong></div>}
    <svg className="glass-qr" viewBox={`0 0 ${size + 8} ${size + 8}`} role="img"
      aria-label={label} shapeRendering="crispEdges">
      <rect width="100%" height="100%" fill="white" /><path d={path} fill="#111322" />
    </svg>
  </div>;
}
