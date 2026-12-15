/**
 * M6.7-B §B: recognises an explicit "no" from the wallet's transaction approval (EIP-1193 / Wallet Standard code 4001,
 * or the wording wallets use for it). This only decides whether the checkout *asks* Core to cancel the payment intent:
 * Core's cancel route alone decides whether the reservation may be released (a never-co-signed Payblo-paid attempt, or
 * no attempt), and keeps it for anything that could still land. A misread here therefore never releases funds early.
 *
 * Inputs: cause - What the wallet's signTransaction threw. Returns: Whether it is an explicit decline. Errors: None.
 */
export function isExplicitWalletDecline(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const code = "code" in cause ? (cause as { code: unknown }).code : undefined;
  if (code === 4001 || code === "4001" || code === "ACTION_REJECTED") return true;
  const text = [("name" in cause ? (cause as { name: unknown }).name : ""), ("message" in cause ? (cause as { message: unknown }).message : "")]
    .filter((part): part is string => typeof part === "string").join(" ");
  return /user rejected|rejected the request|request rejected|user denied|denied by (the )?user|user declined|declined by (the )?user|user cancel+ed/i.test(text);
}
