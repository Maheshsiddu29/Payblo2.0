import { redirect } from "next/navigation";

/** Inputs: None. Returns: The unified merchant route. Errors: Next.js redirect signal. */
export default function BankCheckoutPage() {
  redirect("/v2/merchant");
}
