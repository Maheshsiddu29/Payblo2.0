"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CLUSTER_PROFILES, type AtomicAmount, type Cluster } from "@payblo/shared/v2";
import { fundingKey, fundingSnapshotAge, onFundingSnapshotCleared, readFundingSnapshot, writeFundingSnapshot } from "./checkout-handoff.ts";
import { api, readBalances, ServiceError } from "./service.ts";

/**
 * The session wallet's balance as Core read it from the chain (M6.7 §B).
 *
 * States:
 *   loading      no answer yet for this wallet
 *   available    Core reported a positive settlement-asset amount
 *   zero         Core reported zero (including a wallet without a token account: an authoritative zero)
 *   unavailable  the read failed (network, server, RPC) or the answer did not match the wallet: no number is shown,
 *                never a zero; retried automatically a bounded number of times, then on demand
 *
 * A successful answer is kept for 30 s and shared between screens; it is read again when the app returns from the
 * background, the network comes back, the page is restored, or a payment or wallet change clears it. Display only:
 * quotes, prepare and submit stay authoritative on the server.
 */

export type Balances = ReturnType<typeof readBalances>;
export type BalanceState =
  | { kind: "loading" }
  | { kind: "available" | "zero"; amountAtomic: AtomicAmount; decimals: number; symbol: string; solLamports: AtomicAmount; readAt: number; refreshing: boolean; raw: Balances }
  | { kind: "unavailable"; reason: "NETWORK" | "SERVER" | "BINDING" | "MISSING_ASSET"; retrying: boolean };

/** Automatic retries after a failed read, with their delays. */
export const RETRY_DELAYS_MS = [1_500, 4_000] as const;
/** A shown balance older than this is read again on return to the app. */
const REVALIDATE_AFTER_MS = 10_000;

type Session = { cluster: Cluster; walletAddress: string };

/**
 * Classifies Core's answer for one wallet into a display state.
 * Inputs: value - Parsed balances. session - The signed-in wallet. readAt - When it was read. Returns: The state. Errors: None.
 */
export function balanceStateOf(value: Balances, session: Session, readAt: number): BalanceState {
  if (value.cluster !== session.cluster || value.walletAddress !== session.walletAddress) return { kind: "unavailable", reason: "BINDING", retrying: false };
  const asset = CLUSTER_PROFILES[session.cluster].settlementAssets[0];
  const token = value.tokens.find((item) => item.mint === asset?.mint && item.decimals === asset.decimals);
  // Core always reports the settlement asset; an answer without it is not a zero.
  if (!asset || !token) return { kind: "unavailable", reason: "MISSING_ASSET", retrying: false };
  return { kind: /^0+$/.test(token.amountAtomic) ? "zero" : "available", amountAtomic: token.amountAtomic, decimals: token.decimals,
    symbol: asset.symbol, solLamports: value.solLamports, readAt, refreshing: false, raw: value };
}

/** Inputs: cause - Read failure. Returns: Display reason. Errors: None. */
function reasonOf(cause: unknown): "NETWORK" | "SERVER" {
  return cause instanceof ServiceError ? "SERVER" : "NETWORK";
}

/**
 * Reads and follows the signed-in wallet's balance.
 * Inputs: session - Signed-in wallet, or null. options.enabled - Read now (default true). options.onSessionEnded - Called when
 *   Core reports the session ended.
 * Returns: The state and a manual refresh.
 * Errors: None: failures become the unavailable state.
 */
export function useWalletBalance(session: Session | null, options: { enabled?: boolean; onSessionEnded?: () => void } = {}) {
  const enabled = options.enabled ?? true;
  const cluster = session?.cluster ?? null;
  const walletAddress = session?.walletAddress ?? null;
  const key = cluster && walletAddress ? fundingKey(cluster, walletAddress) : null;
  const [state, setState] = useState<BalanceState>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);
  const ended = useRef(options.onSessionEnded);
  ended.current = options.onSessionEnded;
  const shown = useRef<BalanceState>(state);
  shown.current = state;

  const refresh = useCallback(() => setGeneration((count) => count + 1), []);

  useEffect(() => {
    if (!cluster || !walletAddress || !key || !enabled) return;
    const owner = { cluster, walletAddress };
    const cached = readFundingSnapshot<Balances>(key);
    const age = fundingSnapshotAge(key);
    if (cached && generation === 0) {
      const view = balanceStateOf(cached, owner, performance.now() - (age ?? 0));
      const fresh = age !== null && age < REVALIDATE_AFTER_MS;
      setState(view.kind === "available" || view.kind === "zero" ? { ...view, refreshing: !fresh } : view);
      if (fresh) return;
    } else if (shown.current.kind === "available" || shown.current.kind === "zero") {
      // Keep the last confirmed figure on screen, marked as updating, while the new read runs.
      const last = shown.current;
      setState({ ...last, refreshing: true });
    } else {
      setState({ kind: "loading" });
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (index: number) => {
      void api("balances", readBalances, { signal: controller.signal }).then((value) => {
        if (controller.signal.aborted) return;
        const view = balanceStateOf(value, owner, performance.now());
        if (view.kind !== "unavailable") writeFundingSnapshot(key, value);
        setState(view);
      }).catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) {
          setState({ kind: "unavailable", reason: "SERVER", retrying: false });
          ended.current?.();
          return;
        }
        const delay = RETRY_DELAYS_MS[index];
        // A failed read never leaves a number on screen: the earlier figure is withdrawn, not shown as current.
        setState({ kind: "unavailable", reason: reasonOf(cause), retrying: delay !== undefined });
        if (delay !== undefined) timer = setTimeout(() => attempt(index + 1), delay);
      });
    };
    attempt(0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, enabled, generation, cluster, walletAddress]);

  useEffect(() => {
    if (!key || !enabled) return;
    // Back from the camera, another app, the wallet, or the back-forward cache; or the network returned; or a payment
    // or wallet change cleared this wallet's snapshot.
    let hiddenAt = 0;
    /** Inputs: None. Returns: Nothing. Errors: None. */
    const visibility = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt >= REVALIDATE_AFTER_MS) refresh();
      hiddenAt = 0;
    };
    /** Inputs: event - Page shown. Returns: Nothing. Errors: None. */
    const shownAgain = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    /** Inputs: None. Returns: Nothing. Errors: None. */
    const online = () => { if (shown.current.kind === "unavailable") refresh(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", shownAgain);
    window.addEventListener("online", online);
    const stop = onFundingSnapshotCleared((cleared) => { if (cleared === undefined || cleared === key) refresh(); });
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", shownAgain);
      window.removeEventListener("online", online);
      stop();
    };
  }, [key, enabled, refresh]);

  return { state, refresh };
}
