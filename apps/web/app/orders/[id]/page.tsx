import { ApiError, getOrder } from "../../lib/api";
import { OrderReceipt } from "../../../components/payment-records";
import { Workspace } from "../../../components/workspace";
import { AutoRefresh } from "./auto-refresh";

/**
 * Opens an order’s observed details, refreshing while the chain projection is incomplete.
 * Inputs: params - Order ID from the route. Returns: Evidence-backed receipt or a loading/error view.
 * Errors: None. API errors appear inline.
 */
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let view = null;
  let message = "";
  try {
    view = await getOrder(id);
    if (view === null) message = "The chain observer has not recorded this order yet. This page refreshes automatically.";
  } catch (error) {
    message = error instanceof ApiError ? error.message : "The order could not be read.";
  }

  return <Workspace active="activity"><main className="stage">
    <header className="page-heading"><h1>Payment receipt</h1><p className="identifier">{id}</p></header>
    <AutoRefresh active={view?.order?.state !== "SETTLED" && view?.order?.state !== "CANCELLED"} />
    {view ? <OrderReceipt view={view} /> : <p className="panel" role="status">{message}</p>}
  </main></Workspace>;
}
