import type { ReactNode } from "react";
import { PaymentAssistant } from "../components/payment-assistant";

/**
 * Customer payment page.
 *
 * Inputs: none.
 *
 * Returns:
 *   The conversational payment assistant.
 *
 * Errors: None.
 */
export default function HomePage(): ReactNode {
  return <PaymentAssistant />;
}
