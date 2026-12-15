/** Bank corridors for saved recipients (Sandbox): US ACH and, from 026, India bank accounts. Shared by the parsers. */
export const ACH = "us_standard_ach_bank";
export const INR_BANK = "in_ach_bank";
export const ACH_FIELDS = ["first_name", "last_name", "bank_account_type", "account_number", "aba"] as const;
export const INR_FIELDS = ["first_name", "last_name", "bank_account_type", "account_number", "ifsc"] as const;

/** The two bank corridors Payblo registers recipients for (Sandbox). Anything else is refused by every parser here. */
export const RECIPIENT_CORRIDORS = {
  "US-USD": { country: "US", currency: "USD", deliveryMethod: ACH, fields: ACH_FIELDS as readonly string[], label: "United States · Standard ACH" },
  "IN-INR": { country: "IN", currency: "INR", deliveryMethod: INR_BANK, fields: INR_FIELDS as readonly string[], label: "India · Bank account" },
} as const;
export type RecipientCorridor = keyof typeof RECIPIENT_CORRIDORS;

/** Inputs: country, currency, method - From Core. Returns: The matching corridor key, or null. Errors: None. */
export function recipientCorridorOf(country: unknown, currency: unknown, method?: unknown): RecipientCorridor | null {
  for (const [key, spec] of Object.entries(RECIPIENT_CORRIDORS)) {
    if (spec.country === country && spec.currency === currency && (method === undefined || spec.deliveryMethod === method)) return key as RecipientCorridor;
  }
  return null;
}

