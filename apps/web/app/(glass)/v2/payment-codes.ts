import { parsePaymentLink, parsePublicRequestStatus, parseText, readResponseObject } from "@payblo/shared/v2";
import { readCheckoutStatus, type CheckoutStatus } from "./bank-service.ts";

export const PAYMENT_CODE_LENGTH = 6;

/** Inputs: text - Keypad or pasted input. Returns: At most six ASCII digits, including leading zeros. Errors: None. */
export function normalizePaymentCodeInput(text: string) {
  return text.replace(/[^0-9]/g, "").slice(0, PAYMENT_CODE_LENGTH);
}

/** Inputs: value - Optional owner-only code. Returns: Strict six-digit code or null for older invoices. Errors: Invalid codes. */
export function readOptionalPaymentCode(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^[0-9]{6}$/.test(value)) throw new Error("Invalid invoice code.");
  return value;
}

/** Inputs: code - Checked six-digit string. Returns: Grouped display digits. Errors: None. */
export function formatPaymentCode(code: string) {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** Inputs: value - Code lookup result. origin - Canonical web origin. Returns: Bound checkout reference and public status. Errors: Invalid responses or links. */
export function parsePaymentCodeResolution(value: unknown, origin: string) {
  const o = readResponseObject(value, "");
  const status = parsePublicRequestStatus(o.status);
  const link = parsePaymentLink(parseText(o.checkoutUrl, "checkoutUrl", 300), origin);
  if (link.kind !== "PAYBLO_CHECKOUT" || status.reference !== link.reference) throw new Error("Code and checkout reference differ.");
  // The same status in the checkout's own shape (with the settlement summary), so the checkout can reuse it.
  let checkout: CheckoutStatus | null = null;
  try { checkout = readCheckoutStatus(o.status); } catch { /* The checkout reads its own status instead. */ }
  return { reference: link.reference, status, checkout };
}
