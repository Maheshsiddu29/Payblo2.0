/** The two ways to use Payblo on a device. Presentation only: Core authorizes every operation itself. */
export type Experience = "PERSONAL" | "MERCHANT";

/** A first-party preference cookie (not a credential), so the server renders the chosen navigation on the first paint. */
export const EXPERIENCE_COOKIE = "payblo_experience";

/** Inputs: value - Stored cookie value. Returns: The experience, or null for anything else. Errors: None. */
export function parseExperience(value: string | undefined | null): Experience | null {
  return value === "personal" ? "PERSONAL" : value === "merchant" ? "MERCHANT" : null;
}

/** Each experience's home. */
export const EXPERIENCE_HOME: Record<Experience, string> = { PERSONAL: "/v2/home", MERCHANT: "/v2/business" };
