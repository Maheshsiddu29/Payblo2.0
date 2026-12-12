import { PaymentAssistant } from "../components/payment-assistant";

/**
 * Opens the requested workspace section.
 * Inputs: searchParams - Optional section in the URL.
 * Returns: The integrated payment workspace. Errors: None.
 */
export default async function HomePage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const { view } = await searchParams;
  return <PaymentAssistant initialView={typeof view === "string" ? view : "payments"} />;
}
