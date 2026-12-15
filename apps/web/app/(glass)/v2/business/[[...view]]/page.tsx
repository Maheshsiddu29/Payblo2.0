import { notFound } from "next/navigation";
import { Toolbar } from "../../controls.tsx";
import { BusinessActivity, BusinessHome, BusinessProfile } from "../../business.tsx";
import { MERCHANT_HISTORY_VIEWS, type MerchantHistoryView } from "../../merchant-invoices.ts";

export const metadata = { title: "Business", robots: { index: false } };
const TITLES = { "": "Business", activity: "Payment history", profile: "Business profile" } as const;

/**
 * The Merchant experience: home (accept, sales, settlement), payment history and business profile.
 * Inputs: params - Optional view. searchParams - Optional history filter. Returns: The merchant screen. Errors: Unknown view returns 404.
 */
export default async function BusinessPage({ params, searchParams }: {
  params: Promise<{ view?: string[] }>; searchParams: Promise<{ view?: string; mode?: string }>;
}) {
  const { view = [] } = await params;
  const screen = view[0] ?? "";
  if (view.length > 1 || !Object.hasOwn(TITLES, screen)) notFound();
  const { view: filter, mode } = await searchParams;
  const initialView: MerchantHistoryView = filter && Object.hasOwn(MERCHANT_HISTORY_VIEWS, filter) ? filter as MerchantHistoryView : "ALL";
  const title = TITLES[screen as keyof typeof TITLES];
  return <main id="payblo-content" tabIndex={-1} className="glass-phone glass-tab-shell glass-backdrop" data-backdrop={screen ? "review" : "home"}>
    {screen ? <Toolbar title={title} back="/v2/business" close="/v2/business" /> : <header className="glass-tab-heading"><h1>{title}</h1></header>}
    {screen === "" && <BusinessHome />}
    {screen === "activity" && <BusinessActivity initialView={initialView} initialMode={mode === "fiat" ? "fiat" : "crypto"} />}
    {screen === "profile" && <BusinessProfile />}
  </main>;
}
