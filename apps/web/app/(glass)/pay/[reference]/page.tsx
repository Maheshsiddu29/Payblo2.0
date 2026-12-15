import { notFound } from "next/navigation";
import { parseSolanaAddress } from "@payblo/shared/v2";
import { Checkout } from "../../v2/checkout.tsx";
export const metadata = { title: { absolute: "Payblo payment request" }, robots: { index: false }, manifest: "/payblo/manifest.webmanifest" };

/** Inputs: params - Checkout reference from the URL. Returns: The checkout inside the shared Glass shell. Errors: Invalid references return 404. */
export default async function PayLinkPage({ params }: { params: Promise<{ reference: string }> }) {
  const { reference } = await params;
  let parsed;
  try { parsed = parseSolanaAddress(reference, "reference"); } catch { notFound(); }
  // The shared (glass) layout already holds the Glass shell and the wallet provider, so moving here from /v2 keeps
  // them mounted: no session re-read, no wallet rediscovery, no blank frame.
  return <Checkout reference={parsed} />;
}
