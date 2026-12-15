"use client";

import { getWallets } from "@wallet-standard/app";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Cluster, SessionView } from "@payblo/shared/v2";
import { api, errorMessage, readSessionView, ServiceError } from "./service.ts";
import { authenticateMerchantWallet, authenticateWallet, type RegisteredWallet, type TransactionFeature } from "./wallet-auth.ts";
import type { MerchantSessionView } from "@payblo/shared/v2";
import { clearFundingSnapshot } from "./checkout-handoff.ts";

type Account = RegisteredWallet["accounts"][number];
type WalletEvents = { on: (name: "change", listener: (properties: { accounts?: readonly Account[] }) => void) => () => void };
type SilentConnect = { connect: (input: { silent: true }) => Promise<{ accounts: readonly Account[] }> };
/** How long the app must have been in the background before its session is checked again on return. */
const REVALIDATE_AFTER_MS = 30_000;
type Connection = { wallet: RegisteredWallet; account: Account };
type WalletState = {
  cluster: Cluster; session: SessionView | null; wallets: readonly RegisteredWallet[]; busy: boolean; loading: boolean;
  error: string | null; discoveryError: string | null; attached: boolean; signIn: (wallet: RegisteredWallet) => Promise<void>;
  invalidateSession: () => void; signOut: () => Promise<void>; sign: (wire: Uint8Array) => Promise<Uint8Array>;
  /** M6.7 §D: business sign-in with the connected, signed-in account (one message approval). */
  signInMerchant: () => Promise<MerchantSessionView>;
};

const Context = createContext<WalletState | null>(null);

/** Inputs: None. Returns: The wallet and session controls. Errors: Missing provider. */
export function useWallet() {
  const value = useContext(Context);
  if (!value) throw new Error("Wallet provider is missing.");
  return value;
}

/**
 * Discovers wallets and restores the server session without opening a wallet prompt.
 * Inputs: cluster - Deployment cluster. children - Payblo screens.
 * Returns: Scoped wallet session provider.
 * Errors: Connection failures are displayed as actionable states.
 */
export function WalletProvider({ cluster, children }: { cluster: Cluster; children: ReactNode }) {
  const [wallets, setWallets] = useState<readonly RegisteredWallet[]>([]);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionView | null>(null);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const lock = useRef(false);
  const chain = cluster === "solana-devnet" ? "solana:devnet" : "solana:mainnet";
  const sessionRef = useRef<SessionView | null>(null);
  const connectionRef = useRef<Connection | null>(null);
  const silentTried = useRef(new Set<string>());
  sessionRef.current = session;
  connectionRef.current = connection;

  useEffect(() => {
    const registry = getWallets();
    /** Inputs: None. Returns: Current Wallet Standard choices and Phantom discovery status. Errors: None. */
    const sync = () => {
      const registered = registry.get();
      const compatible = registered.filter((wallet) => wallet.chains.includes(chain) &&
        wallet.features["standard:connect"] && wallet.features["solana:signMessage"] && wallet.features["solana:signTransaction"]);
      setWallets(compatible);
      const injected = window as Window & { phantom?: { solana?: { isPhantom?: boolean } }; solana?: { isPhantom?: boolean } };
      const hasPhantom = injected.phantom?.solana?.isPhantom === true || injected.solana?.isPhantom === true;
      const phantom = registered.find((wallet) => wallet.name === "Phantom");
      if (phantom && !compatible.includes(phantom)) {
        setDiscoveryError(phantom.chains.includes(chain)
          ? "Find compatible wallet failed (WALLET_FEATURES). Phantom is missing a required signing feature."
          : "Find compatible wallet failed (WALLET_CHAIN). Phantom does not advertise the network shown above.");
      } else if (hasPhantom && !phantom) {
        setDiscoveryError("Find compatible wallet failed (WALLET_REGISTRATION). Phantom is detected but has not registered. Reopen this page in Phantom.");
      } else {
        setDiscoveryError(compatible.length ? null : "Find compatible wallet failed (WALLET_NOT_FOUND).");
      }
    };
    sync();
    const unregister = registry.on("unregister", sync);
    const register = registry.on("register", sync);
    window.addEventListener("focus", sync);
    const controller = new AbortController();
    void api("auth/session", readSessionView, { signal: controller.signal }).then((view) => {
      if (view.cluster === cluster) setSession(view);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted && !(cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code))) {
        setError(errorMessage(cause));
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); window.removeEventListener("focus", sync); unregister(); register(); };
  }, [chain, cluster]);

  useEffect(() => {
    if (!session) return;
    // Follow every compatible wallet while signed in: the signed-in account coming back re-attaches it, another
    // account or a disconnect detaches it. The server session stays bound to its own wallet and is never reused for another.
    const stops = wallets.map((wallet) => (wallet.features["standard:events"] as WalletEvents | undefined)?.on("change", ({ accounts }) => {
      if (!accounts) return;
      const match = accounts.find((account) => account.address === session.walletAddress && account.chains.includes(chain));
      const current = connectionRef.current;
      if (match) {
        if (!current || current.wallet === wallet) { setConnection({ wallet, account: match }); setError(null); }
      } else if (current?.wallet === wallet) {
        setConnection(null);
        setError(accounts.length ? "The wallet account changed. Reconnect the signed-in account, or sign in with the new one, before authorizing a payment."
          : "The wallet disconnected. Reconnect before authorizing a payment.");
      }
    }));
    return () => stops.forEach((stop) => stop?.());
  }, [chain, session, wallets]);

  useEffect(() => {
    // A returning visitor with a valid session: reattach the same account without a prompt where the wallet already
    // trusts this site (silent connect never opens the wallet). Otherwise one tap on Reconnect is enough; no new
    // sign-in message is needed while the session is valid.
    if (!session || connection) return;
    for (const wallet of wallets) {
      if (silentTried.current.has(wallet.name) || wallet.accounts.some((account) => account.address === session.walletAddress)) continue;
      silentTried.current.add(wallet.name);
      const feature = wallet.features["standard:connect"] as SilentConnect | undefined;
      void feature?.connect({ silent: true }).then(({ accounts }) => {
        const live = sessionRef.current;
        const account = accounts.find((item) => item.address === live?.walletAddress && item.chains.includes(chain));
        if (live && account && !connectionRef.current) setConnection({ wallet, account });
      }).catch(() => { /* Not yet trusted, or the wallet does not support silent connect: Reconnect stays available. */ });
    }
  }, [chain, session, connection, wallets]);

  /** Inputs: None. Returns: Nothing. Errors: An ended session is cleared; a transport failure keeps the current state. */
  const revalidate = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    void api("auth/session", readSessionView).then((view) => {
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (view.sessionId !== current.sessionId || view.walletAddress !== current.walletAddress || view.cluster !== current.cluster) {
        clearFundingSnapshot();
        setConnection(null);
        setSession(view.cluster === cluster ? view : null);
      }
    }).catch((cause: unknown) => {
      if (sessionRef.current?.sessionId !== current.sessionId) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) {
        clearFundingSnapshot();
        setConnection(null);
        setSession(null);
        setError("Your sign-in ended. Connect your wallet to continue.");
      }
    });
  }, [cluster]);

  useEffect(() => {
    // Coming back to the app (after the camera, another app or the back-forward cache) re-checks the session only when
    // it may have changed, and never re-prompts the wallet.
    let hiddenAt = 0;
    /** Inputs: None. Returns: Nothing. Errors: None. */
    function visibility() {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt >= REVALIDATE_AFTER_MS) revalidate();
      hiddenAt = 0;
    }
    /** Inputs: event - Page shown. Returns: Nothing. Errors: None. */
    function shown(event: PageTransitionEvent) { if (event.persisted) revalidate(); }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", shown);
    return () => { document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pageshow", shown); };
  }, [revalidate]);

  useEffect(() => {
    // Expire on the server's own schedule instead of failing at the next payment action.
    if (!session) return;
    const remaining = Date.parse(session.expiresAt) - Date.now();
    const timer = setTimeout(revalidate, Math.max(0, Math.min(remaining + 1_000, 2_147_000_000)));
    return () => clearTimeout(timer);
  }, [session, revalidate]);

  const restored = session ? wallets.flatMap((wallet) => wallet.accounts.filter((account) =>
    account.address === session.walletAddress && account.chains.includes(chain)).map((account) => ({ wallet, account })))[0] : undefined;
  const attached = connection ?? restored ?? null;

  /** Inputs: wallet - Selected Wallet Standard wallet. Returns: Nothing. Errors: Shown inline. */
  async function signIn(wallet: RegisteredWallet) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const { account, session: verified } = await authenticateWallet(wallet, cluster, chain, session);
      // A different wallet or network must never see another wallet's balance snapshot.
      if (verified.walletAddress !== session?.walletAddress || verified.cluster !== session?.cluster) clearFundingSnapshot();
      setSession(verified);
      setConnection({ wallet, account });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Wallet sign-in failed (UNKNOWN_ERROR).");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  /** Inputs: None. Returns: Nothing. Errors: Shown inline, session retained if revocation fails. */
  async function signOut() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await api("auth/session", () => null, { method: "DELETE" });
      // A business session opened by this wallet ends with it (M6.7 §D); one that is already gone is fine.
      await api("merchant/session", () => null, { method: "DELETE" }).catch(() => undefined);
      clearFundingSnapshot();
      setConnection(null);
      setSession(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  /** Inputs: None. Returns: Nothing. Errors: None. Call after the server rejects a session. */
  const invalidateSession = useCallback(() => {
    clearFundingSnapshot();
    setConnection(null);
    setSession(null);
  }, []);

  /** Inputs: wire - Exact prepared wire bytes. Returns: Wallet output unchanged. Errors: Missing or changed signer. */
  async function sign(wire: Uint8Array) {
    if (!session || !attached || attached.account.address !== session.walletAddress ||
        !attached.wallet.accounts.some((item) => item.address === session.walletAddress && item.chains.includes(chain))) {
      throw new ServiceError("WALLET_DISCONNECTED", "Reconnect the payment wallet before authorizing.");
    }
    const feature = attached.wallet.features["solana:signTransaction"] as TransactionFeature;
    const [result] = await feature.signTransaction({ account: attached.account, transaction: wire, chain });
    if (!result || !(result.signedTransaction instanceof Uint8Array) || result.signedTransaction.length > 1232 ||
        !attached.wallet.accounts.some((item) => item.address === session.walletAddress && item.chains.includes(chain))) {
      throw new ServiceError("WALLET_RESULT", "The wallet did not return a usable authorization. Check payment status.");
    }
    return result.signedTransaction;
  }

  /** Inputs: None. Returns: The merchant session view. Errors: Missing or changed account; staged sign-in failures. */
  async function signInMerchant() {
    if (!session || !attached || attached.account.address !== session.walletAddress) {
      throw new ServiceError("WALLET_DISCONNECTED", "Connect your wallet before signing in to your business.");
    }
    return authenticateMerchantWallet(attached.wallet, attached.account, cluster);
  }

  return <Context.Provider value={{ cluster, session, wallets, busy, loading, error, discoveryError, attached: attached !== null, invalidateSession, signIn,
    signOut, sign, signInMerchant }}>{children}</Context.Provider>;
}
