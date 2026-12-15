/**
 * Accepts only editable decimal text with up to the requested precision.
 *
 * Inputs:
 *   value - Text entered or pasted by the user.
 *   precision - Maximum decimal places for the displayed denomination.
 *
 * Returns:
 *   Accepted text with an optional comma normalized to a decimal point, or null.
 *
 * Errors:
 *   None.
 */
export function readAmountDraft(value: string, precision: 2 | 6): string | null {
  const normalized = value.replace(",", ".");
  const [whole, fraction, ...extra] = normalized.split(".");
  if (whole === undefined || !/^\d{0,12}$/.test(whole) || extra.length > 0) return null;
  if (fraction !== undefined && (!/^\d*$/.test(fraction) || fraction.length > precision)) return null;
  return normalized.startsWith(".") ? `0${normalized}` : normalized;
}
