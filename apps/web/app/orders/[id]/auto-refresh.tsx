"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Re-renders the server page every few seconds while an order can still
 * change, so the timeline follows the chain without a manual reload.
 *
 * Inputs:
 *   active - False once the order is final; nothing is scheduled then.
 *   intervalMs - How often to refresh.
 *
 * Returns:
 *   Nothing visible.
 *
 * Errors: None.
 */
export function AutoRefresh({ active, intervalMs = 5000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs, router]);
  return null;
}
