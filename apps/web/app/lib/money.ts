/** USDC has 6 decimals; INR is kept in paise, 2 decimals. */
export const USDC_DECIMALS = 6;
export const INR_DECIMALS = 2;

/**
 * Parses a user-typed decimal amount into integer base units, exactly.
 *
 * No floating point is involved: "10.5" with 6 decimals becomes "10500000"
 * by string arithmetic, so a typed amount can never be rounded.
 *
 * Inputs:
 *   text - What the user typed, e.g. "10.50".
 *   decimals - Base-unit decimals, e.g. 6 for USDC.
 *
 * Returns:
 *   The amount in base units as a decimal integer string, without leading
 *   zeros.
 *
 * Errors:
 *   Error - If text is not a positive decimal number, or has more fraction
 *   digits than decimals allows.
 */
export function toBaseUnits(text: string, decimals: number): string {
  const trimmed = text.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (match === null) throw new Error(`"${trimmed}" is not a decimal amount`);
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    throw new Error(`"${trimmed}" has more than ${decimals} decimal places`);
  }
  const units = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (units <= BigInt(0)) throw new Error("Amounts must be greater than zero");
  return units.toString();
}

/**
 * Formats integer base units as a decimal string for display, exactly.
 *
 * Inputs:
 *   units - Decimal integer string, e.g. "10500000".
 *   decimals - Base-unit decimals.
 *
 * Returns:
 *   e.g. "10.50" for 6 decimals, trimmed to at least 2 fraction digits.
 *
 * Errors:
 *   SyntaxError - If units is not an integer string.
 */
export function fromBaseUnits(units: string, decimals: number): string {
  const value = BigInt(units);
  const scale = BigInt(10) ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole.toString()}.${fraction.padEnd(2, "0")}`;
}
