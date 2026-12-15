import { PAYOUT_HELD_TEXT, PAYOUT_SUBMITTING_TEXT, type CheckoutStatus } from "./bank-service.ts";

type Settlement = NonNullable<CheckoutStatus["settlement"]>;

/**
 * Customer wording for the merchant's settlement.
 * Inputs: settlement - Validated sandbox status. Returns: Text. Errors: None.
 */
export function customerSettlementText(settlement: Settlement) {
  if (settlement.collection !== "VERIFIED_FINALIZED") return settlement.statusText;
  switch (settlement.payout) {
    case "PAYOUT_PENDING":
      if (settlement.statusText === PAYOUT_SUBMITTING_TEXT) {
        return "Collected — the sandbox provider has been contacted. Waiting for its response.";
      }
      if (settlement.statusText !== PAYOUT_HELD_TEXT) return "Collected — the sandbox USD payout is pending.";
      return "Collected — USD settlement held for the merchant.";
    case "NOT_CREATED":
      return "Collected — USD settlement held for the merchant.";
    case "SUBMITTED":
    case "PAYOUT_ACCEPTED":
      return "Collected — the merchant’s sandbox USD payout is in progress. No bank credit is confirmed.";
    case "PAYOUT_FAILED":
      return "Collected — the sandbox USD payout failed. Do not pay this invoice again.";
    case "RECONCILIATION_REQUIRED":
      return "Collected — the merchant’s USD settlement is under review. Do not pay this invoice again.";
    case "SANDBOX_COMPLETED":
      return settlement.statusText;
  }
}

/** Inputs: settlement - Validated sandbox status. Returns: Provider-facing progress grounded in dispatch evidence. Errors: None. */
export function sandboxPayoutProgressText(settlement: Settlement) {
  if (settlement.payout === "PAYOUT_PENDING" && settlement.statusText !== PAYOUT_HELD_TEXT) {
    return "Sandbox USD payout is awaiting dispatch.";
  }
  return settlement.statusText;
}
