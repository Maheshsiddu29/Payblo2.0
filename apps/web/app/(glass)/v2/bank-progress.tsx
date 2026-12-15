import type { CheckoutStatus } from "./bank-service.ts";
import { customerSettlementText, sandboxPayoutProgressText } from "./settlement-text.ts";

type Settlement = NonNullable<CheckoutStatus["settlement"]>;

/**
 * The customer's view of an invoice's USD settlement. The customer's own payment (collection) is reported on its own;
 * the merchant's sandbox payout is described without implying a bank transfer before the provider completes it, and
 * a settlement problem never asks the customer to pay again.
 * Inputs: settlement - Validated sandbox status. Returns: Separate collection and sandbox payout status. Errors: None.
 */
export function BankProgress({ settlement, remittance = false }: { settlement: Settlement; remittance?: boolean }) {
  return <section className="glass-panel glass-stack" role="status" aria-label="Settlement progress">
    {settlement.collection === "VERIFIED_FINALIZED" && <p>USDC payment finalized</p>}
    {settlement.collection === "CONFIRMED" && <p>USDC payment confirmed. Finality is pending.</p>}
    <p>{remittance ? sandboxPayoutProgressText(settlement) : customerSettlementText(settlement)}</p>
  </section>;
}
