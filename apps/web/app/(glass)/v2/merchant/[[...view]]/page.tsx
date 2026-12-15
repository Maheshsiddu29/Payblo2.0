import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { parseUuid } from "@payblo/shared/v2";
import { Toolbar } from "../../controls.tsx";
import { MerchantCheckout } from "../../merchant-checkout.tsx";
import { EXPERIENCE_COOKIE, EXPERIENCE_HOME, parseExperience } from "../../experience-settings.ts";
import "../bank/bank-checkout.css";

export const metadata = { title: "Accept payment", robots: { index: false } };

/**
 * Accept payment (M6.7 §C): the same phone shell, toolbar and navigation as every other Payblo screen, on every width.
 * Inputs: params - Legacy merchant view. searchParams - Optional explicit invoice id ("bank" for a USD bank sandbox invoice), or
 *   mode=crypto|fiat to open one flow directly.
 * Returns: The merchant workspace. Errors: Unknown view or invalid id returns 404.
 */
export default async function MerchantPage({ params, searchParams }: {
  params: Promise<{ view?: string[] }>; searchParams: Promise<{ request?: string; settlement?: string; mode?: string }>;
}) {
  const { view = [] } = await params;
  if (view.length > 1 || (view.length && view[0] !== "amount" && view[0] !== "invoice")) notFound();
  if (view[0] === "amount") redirect("/v2/merchant");
  const { request, settlement, mode } = await searchParams;
  let initialRequest: string | undefined;
  if (view[0] === "invoice") {
    if (!request) redirect("/v2/merchant");
    try { initialRequest = parseUuid(request, "request"); } catch { notFound(); }
  }
  const initialMode = initialRequest ? (settlement === "bank" ? "USD_BANK_SANDBOX" : "USDC")
    : mode === "fiat" ? "USD_BANK_SANDBOX" : mode === "crypto" ? "USDC" : undefined;
  const home = EXPERIENCE_HOME[parseExperience((await cookies()).get(EXPERIENCE_COOKIE)?.value) ?? "PERSONAL"];
  return <main id="payblo-content" tabIndex={-1} className="glass-phone glass-tab-shell glass-backdrop glass-accept-page" data-backdrop="review">
    <Toolbar title="Accept payment" back={home} close={home} />
    <MerchantCheckout initialRequest={initialRequest} initialMode={initialMode} />
  </main>;
}
