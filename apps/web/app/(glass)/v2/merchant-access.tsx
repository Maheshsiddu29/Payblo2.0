"use client";

import { useCallback, useEffect, useState } from "react";
import { readCoreFeatures } from "./features.ts";
import { parseMerchantSessionView, type MerchantSessionView } from "./bank-service.ts";
import { fiatOptionOf, type CryptoOption, type FiatOption } from "./merchant-options.ts";
import { api, errorMessage, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

/**
 * Who may accept which kind of payment on this browser (M6.7 §C, §D). Core answers every question:
 * - Crypto (USDC to the merchant's own wallet) needs the signed-in wallet session.
 * - Fiat (USD to the business's verified bank destination) needs a business session, opened by signing a Payblo Business
 *   message with a wallet Payblo has linked to that business. Connecting a wallet alone never grants it, and no access
 *   token is ever typed. Whether a new fiat collection is accepted at all comes from Core (refused while payouts are
 *   paused unless a held-payment test is authorized).
 */

const NOT_LINKED_KEY = "payblo-v2:business-not-linked";

/** Inputs: cause - API failure. Returns: Whether the owning session has ended. Errors: None. */
function sessionEnded(cause: unknown) {
  return cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code);
}

/**
 * Inputs: None. Returns: Crypto and fiat options, the business session, sign-in and sign-out. Errors: Shown through the options.
 */
export function useMerchantAccess() {
  const wallet = useWallet();
  const walletAddress = wallet.session?.walletAddress ?? null;
  const walletLoading = wallet.loading;
  const mainnet = wallet.cluster === "solana-mainnet";
  const [features, setFeatures] = useState<ReturnType<typeof readCoreFeatures> | null | "unavailable">(null);
  const [merchant, setMerchant] = useState<MerchantSessionView | null | "checking">("checking");
  const [notLinked, setNotLinked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(0);

  useEffect(() => {
    if (!walletAddress || mainnet) { setFeatures(mainnet ? "unavailable" : null); return; }
    const controller = new AbortController();
    void api("features", readCoreFeatures, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setFeatures(value);
    }).catch(() => { if (!controller.signal.aborted) setFeatures("unavailable"); });
    return () => controller.abort();
  }, [walletAddress, mainnet]);

  useEffect(() => {
    try { setNotLinked(walletAddress !== null && sessionStorage.getItem(NOT_LINKED_KEY) === walletAddress); } catch { setNotLinked(false); }
  }, [walletAddress]);

  useEffect(() => {
    if (mainnet) { setMerchant(null); return; }
    const controller = new AbortController();
    setMerchant("checking");
    setError("");
    void api("merchant/session", parseMerchantSessionView, { signal: controller.signal }).then(async (view) => {
      if (controller.signal.aborted) return;
      // M6.7-B §F: a wallet-opened business session is shown only under the wallet that opened it. Since M6.7-C Core
      // enforces the same rule: it answers 401 (and the proxy drops the business cookie) unless the request also carries
      // that wallet's live personal session, so the checks below are defence in depth for an older Core.
      if (view.access === "WALLET" && !walletAddress && !walletLoading) { setMerchant(null); return; }
      // A business session opened by another wallet than the one now signed in is ended, never shown under this wallet.
      if (view.access === "WALLET" && walletAddress && view.walletAddress !== walletAddress) {
        await api("merchant/session", () => null, { method: "DELETE" }).catch(() => undefined);
        if (!controller.signal.aborted) setMerchant(null);
        return;
      }
      setMerchant(view);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setMerchant(null);
      if (!sessionEnded(cause)) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [walletAddress, walletLoading, mainnet, check]);

  /** Inputs: None. Returns: Nothing. Errors: Not linked and failures are shown through the fiat option. */
  const signIn = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const view = await wallet.signInMerchant();
      setMerchant(view);
      try { sessionStorage.removeItem(NOT_LINKED_KEY); } catch { /* best effort */ }
      setNotLinked(false);
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "FORBIDDEN") {
        setNotLinked(true);
        try { if (walletAddress) sessionStorage.setItem(NOT_LINKED_KEY, walletAddress); } catch { /* best effort */ }
      } else {
        setError(cause instanceof Error ? cause.message : "Business sign-in failed.");
      }
    } finally {
      setBusy(false);
    }
  }, [busy, wallet, walletAddress]);

  /** Inputs: None. Returns: Nothing. Errors: Shown through the fiat option. */
  const signOut = useCallback(async () => {
    setBusy(true);
    try {
      await api("merchant/session", () => null, { method: "DELETE" });
      setMerchant(null);
    } catch (cause) {
      if (sessionEnded(cause)) setMerchant(null);
      else setError(errorMessage(cause));
    } finally { setBusy(false); }
  }, []);

  const crypto: CryptoOption = wallet.loading ? { state: "CHECKING" } : walletAddress ? { state: "READY", walletAddress } : { state: "CONNECT_WALLET" };
  const fiat = mainnet ? { state: "UNAVAILABLE" } as const
    : fiatOptionOf({ walletLoading: wallet.loading, walletAddress, features, merchant, notLinked, error });
  return {
    crypto, fiat, busy, signIn, signOut,
    merchant: merchant === "checking" ? null : merchant,
    /** Re-read the business session (after it ended). */
    recheck: () => setCheck((count) => count + 1),
    /** Forget the business session locally after Core reported it ended. */
    expire: () => setMerchant(null),
  };
}
