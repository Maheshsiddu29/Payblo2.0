import type { SessionContact } from "@payblo/shared";
import type { IntentView } from "../app/lib/api";

export type ContactRecord = { id: string; name: string; destination: string | null; payerAddress: string | null; version: number };
export type Contact = SessionContact & { payerAddress?: string | null; record?: ContactRecord };

export type RequestView = {
  id: string;
  requesterAddress: string;
  payerAddress: string;
  direction: "INCOMING" | "OUTGOING";
  currency: "USDC" | "INR";
  amount: string;
  purpose: string;
  createdAt: string;
  expiresAt: string;
  declinedAt: string | null;
  status: "PENDING" | "AWAITING_WALLET" | "PROCESSING" | "RECONCILING" | "PAID" | "DECLINED" | "EXPIRED" | "CANCELLED" | "FAILED";
  orderId: string | null;
  authorization: IntentView | null;
};

export const REQUEST_STATUS = {
  PENDING: "Awaiting payer", AWAITING_WALLET: "Awaiting wallet", PROCESSING: "Settlement in progress",
  RECONCILING: "Reconciliation required", PAID: "Paid", DECLINED: "Declined", EXPIRED: "Expired",
  CANCELLED: "Payment cancelled", FAILED: "Settlement attempt failed",
} as const;

/** Calls a scoped customer endpoint with the existing session.
 * Inputs: api - API base. sessionId - Bearer sessionId. path - Known route. options - Fetch settings. body - Optional JSON.
 * Returns: Response data. Errors: Safe API or network failure.
 */
export async function customerFetch<T>(
  api: string, sessionId: string, path: string, options: RequestInit = {}, body?: unknown,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (sessionId) headers.set("x-payblo-session", sessionId);
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(api + path, {
    ...options, headers, cache: "no-store", ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { message?: unknown } | null;
    throw new Error(typeof data?.message === "string" ? data.message : "The customer service could not complete the request.");
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** Makes a compiler contact from a record without introducing a raw UPI.
 * Inputs: record - Masked API contact. Returns: Contact for lookup by name. Errors: None.
 */
export function asContact(record: ContactRecord): Contact {
  return { id: record.id, name: record.name, upi: "", payerAddress: record.payerAddress, record };
}

/** Shortens a wallet address for party labels. Inputs: address - Public wallet. Returns: Display text. Errors: None. */
export function shortWallet(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
