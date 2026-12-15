import { decimalToAtomic, parsePaymentLink, parseSolanaAddress, type SolanaAddress } from "@payblo/shared/v2";

/**
 * A person's reusable Payblo receiving link: the Send screen with their public wallet address (and optionally an
 * amount) filled in. It names a public address only; it never carries a credential, session or key, and it creates no
 * record anywhere. The sender still reviews and authorizes every payment.
 */
export const RECEIVE_PATH = "/v2/send";

/**
 * Builds the receiving link for a wallet on a Payblo origin.
 * Inputs: origin - Payblo web origin. walletAddress - Public receiving address. amount - Optional USDC decimal text.
 * Returns: Absolute HTTPS (or local) link. Errors: Invalid address or amount.
 */
export function buildReceiveLink(origin: string, walletAddress: string, amount?: string | null): string {
  const url = new URL(RECEIVE_PATH, origin);
  url.searchParams.set("to", parseSolanaAddress(walletAddress, "walletAddress"));
  if (amount) {
    decimalToAtomic(amount, 6, "amount");
    url.searchParams.set("amount", amount);
  }
  return url.href;
}

/**
 * Reads a receiving link of this origin.
 * Inputs: text - Scanned or pasted text. origin - This Payblo origin.
 * Returns: Recipient and optional amount, or null when the text is not a receiving link of this origin. Errors: None.
 */
export function parseReceiveLink(text: string, origin: string): { to: SolanaAddress; amount: string | null } | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; }
  if (url.origin !== origin || url.pathname !== RECEIVE_PATH || url.hash || url.username || url.password) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "to" && key !== "amount") || keys.filter((key) => key === "to").length !== 1 ||
      keys.filter((key) => key === "amount").length > 1) return null;
  try {
    const to = parseSolanaAddress(url.searchParams.get("to"), "to");
    const amount = url.searchParams.get("amount");
    if (amount !== null) {
      if (!/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/u.test(amount) || !/[1-9]/u.test(amount)) return null;
      decimalToAtomic(amount, 6, "amount");
    }
    return { to, amount };
  } catch {
    return null;
  }
}

export type ScanDestination =
  | { kind: "CHECKOUT"; path: string; reference: string }
  | { kind: "RECEIVE"; path: string }
  | { kind: "SOLANA_PAY" }
  | { kind: "UNSUPPORTED" };

/**
 * Where a scanned QR leads inside Payblo: a merchant or personal checkout link, a person's receiving link, or nothing.
 * Inputs: text - QR contents. origin - This Payblo origin. Returns: Same-origin destination or why there is none. Errors: None.
 */
export function scanDestination(text: string, origin: string): ScanDestination {
  const value = text.trim();
  try {
    const link = parsePaymentLink(value, origin);
    if (link.kind === "PAYBLO_CHECKOUT") return { kind: "CHECKOUT", path: `/pay/${link.reference}`, reference: link.reference };
    return { kind: "SOLANA_PAY" };
  } catch { /* Not a checkout link; try a receiving link. */ }
  const receive = parseReceiveLink(value, origin);
  if (receive) {
    const query = new URLSearchParams({ to: receive.to, ...(receive.amount ? { amount: receive.amount } : {}) });
    return { kind: "RECEIVE", path: `${RECEIVE_PATH}?${query}` };
  }
  return value.startsWith("solana:") ? { kind: "SOLANA_PAY" } : { kind: "UNSUPPORTED" };
}
