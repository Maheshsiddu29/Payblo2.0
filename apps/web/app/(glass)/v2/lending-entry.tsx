"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { readCoreFeatures } from "./features.ts";
import { Icon } from "./controls.tsx";
import { api } from "./service.ts";
import { useWallet } from "./wallet.tsx";

/**
 * A list entry to the borrowing screen, shown only when Core reports that lending runs for this session (GET /v2/features).
 * Signed out, on a network without lending, or when the read fails, nothing is rendered: a disabled capability never
 * appears as a destination (M6.6 D-01).
 * Inputs: label - Entry text. Returns: The entry or nothing. Errors: None (a failed read hides the entry).
 */
export function LendingEntry({ label }: { label: string }) {
  const { session } = useWallet();
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!session) { setEnabled(false); return; }
    const controller = new AbortController();
    void api("features", readCoreFeatures, { signal: controller.signal })
      .then((features) => { if (!controller.signal.aborted) setEnabled(features.cluster === session.cluster && features.lending); })
      .catch(() => { if (!controller.signal.aborted) setEnabled(false); });
    return () => controller.abort();
  }, [session]);
  if (!enabled) return null;
  return <Link href="/v2/lending"><Icon name="wallet" /><span>{label}</span><Icon name="right" /></Link>;
}
