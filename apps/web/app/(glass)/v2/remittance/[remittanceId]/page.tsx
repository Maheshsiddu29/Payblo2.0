import { notFound } from "next/navigation";
import { parseUuid } from "@payblo/shared/v2";
import { Toolbar } from "../../controls.tsx";
import { RemittanceRecord } from "../../remittance-record.tsx";

/** Inputs: params - Remittance route identity. Returns: Glass sender-owned remittance page. Errors: Next not-found for malformed identifiers. */
export default async function RemittancePage({ params }: { params: Promise<{ remittanceId: string }> }) {
  let id;
  try { id = parseUuid((await params).remittanceId, "Remittance ID"); }
  catch { notFound(); }
  return <main id="payblo-content" tabIndex={-1} className="glass-phone glass-flow glass-backdrop" data-backdrop="review">
    <Toolbar title="Bank remittance" back="/v2/send" close="/v2/home" />
    <RemittanceRecord id={id} />
  </main>;
}
