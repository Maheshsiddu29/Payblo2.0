import { redirect } from "next/navigation";

/**
 * Directs visitors from the legacy root to Payblo's Solana-first Glass app.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Never returns; redirects to `/v2`.
 *
 * Errors:
 *   Next.js redirect signal used to complete navigation.
 */
export default function HomePage(): never {
  redirect("/v2");
}
