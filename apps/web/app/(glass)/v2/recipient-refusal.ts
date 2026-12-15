/** Core refusals about the recipient itself: no funding method can help, so none is offered. */
export const RECIPIENT_REFUSALS = ["RECIPIENT_TOKEN_ACCOUNT_MISSING", "SELF_PAYMENT", "RECIPIENT_INVALID", "UNSUPPORTED_ASSET", "CLUSTER_MISMATCH"] as const;
export type RecipientRefusal = (typeof RECIPIENT_REFUSALS)[number];

/**
 * What to tell the payer when Core refuses the recipient, and whether checking again can help.
 * Inputs: code - Core error code. walletTransfer - Whether the recipient is a wallet rather than an invoice. network - Network name.
 * Returns: Title, actionable text and whether a later check may succeed. Errors: None.
 */
export function recipientRefusal(code: RecipientRefusal, walletTransfer: boolean, network: string) {
  switch (code) {
    case "RECIPIENT_TOKEN_ACCOUNT_MISSING": return {
      title: walletTransfer ? "This wallet can’t receive USDC yet" : "This merchant can’t receive USDC yet",
      text: `${walletTransfer ? "The recipient’s" : "The merchant’s"} wallet has no USDC account on ${network}. Ask them to add USDC to that wallet once, then check again. Nothing was charged.`,
      recheck: true };
    case "SELF_PAYMENT": return { title: "This is your own request", text: "You can’t pay your own wallet. Nothing was charged.", recheck: false };
    case "UNSUPPORTED_ASSET": return { title: "Unsupported currency", text: "Only USDC can be paid on this network. Nothing was charged.", recheck: false };
    case "CLUSTER_MISMATCH": return { title: "Different network", text: `This payment is for another network than ${network}. Nothing was charged.`, recheck: false };
    case "RECIPIENT_INVALID": return { title: "Recipient unavailable", text: "This payment request no longer exists on this network. Ask for a new one. Nothing was charged.", recheck: false };
  }
}
