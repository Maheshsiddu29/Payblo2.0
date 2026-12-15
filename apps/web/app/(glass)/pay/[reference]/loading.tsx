import { Toolbar } from "../../v2/controls.tsx";
import { CheckoutSkeleton } from "../../v2/checkout-skeleton.tsx";

/**
 * Shown at once while a checkout opens, inside the shared Glass shell (which stays mounted), with the checkout's own
 * geometry so the arriving content does not shift the page.
 * Inputs: None. Returns: The checkout placeholder. Errors: None.
 */
export default function Loading() {
  return <main id="payblo-content" tabIndex={-1} className="glass-phone glass-flow glass-checkout glass-backdrop" data-backdrop="review">
    <Toolbar title="Payment request" back="/v2/home" close="/v2/home" />
    <CheckoutSkeleton label="Opening the payment request." />
  </main>;
}
