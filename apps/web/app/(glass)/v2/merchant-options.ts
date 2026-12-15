import type { MerchantSessionView } from "@payblo/shared/v2";
import type { readCoreFeatures } from "./features.ts";

/**
 * Merchant payment options (M6.7 §C, §D), derived only from Core's answers. Pure: shared by Accept, Business and tests.
 */

export type CryptoOption = { state: "CHECKING" } | { state: "CONNECT_WALLET" } | { state: "READY"; walletAddress: string };
export type FiatOption =
  | { state: "CHECKING" }
  | { state: "CONNECT_WALLET" }
  | { state: "SIGN_IN" }
  | { state: "NOT_LINKED" }
  | { state: "UNAVAILABLE" }
  | { state: "ERROR"; message: string }
  | { state: "READY" | "HELD_TEST" | "NO_DESTINATION"; merchant: MerchantSessionView }
  /** Payouts paused: known from Core's features before any business sign-in, so no signature is asked for in vain. */
  | { state: "PAUSED"; merchant: MerchantSessionView | null };

/**
 * Derives the fiat option from Core's answers.
 * Inputs: facts - Wallet session presence, features, business session, not-linked marker, errors. Returns: The option. Errors: None.
 */
export function fiatOptionOf(facts: {
  walletLoading: boolean; walletAddress: string | null; features: ReturnType<typeof readCoreFeatures> | null | "unavailable";
  merchant: MerchantSessionView | null | "checking"; notLinked: boolean; error: string;
}): FiatOption {
  if (facts.merchant === "checking" || facts.walletLoading) return { state: "CHECKING" };
  if (facts.error) return { state: "ERROR", message: facts.error };
  const merchant = facts.merchant;
  if (merchant) {
    const collections = merchant.collections;
    // An earlier Core does not report availability: then the features answer decides (paused payouts refuse).
    const accepting = collections ? collections.accepting
      : facts.features !== null && facts.features !== "unavailable" && facts.features.fiat.acceptingCollections;
    const reason = collections?.reason ?? (accepting ? "AVAILABLE" : "PAYOUTS_PAUSED");
    if (reason === "NO_VERIFIED_DESTINATION") return { state: "NO_DESTINATION", merchant };
    if (reason === "SETTLEMENT_UNAVAILABLE") return { state: "UNAVAILABLE" };
    if (!accepting) return { state: "PAUSED", merchant };
    return { state: reason === "PAYOUTS_PAUSED_HELD_TEST" ? "HELD_TEST" : "READY", merchant };
  }
  if (facts.features === "unavailable" || (facts.features !== null && !facts.features.fiat.available)) return { state: "UNAVAILABLE" };
  // Core already refused this wallet: that is the fact that matters to this merchant, paused or not.
  if (facts.notLinked && facts.walletAddress) return { state: "NOT_LINKED" };
  if (facts.features !== null && !facts.features.fiat.acceptingCollections) return { state: "PAUSED", merchant: null };
  if (!facts.walletAddress) return { state: "CONNECT_WALLET" };
  if (facts.features === null) return { state: "CHECKING" };
  return facts.notLinked ? { state: "NOT_LINKED" } : { state: "SIGN_IN" };
}

/** Inputs: fiat - Fiat option. Returns: Short status line and whether the option can be opened. Errors: None. */
export function fiatChoiceText(fiat: FiatOption): { detail: string; badge: string | null; enabled: boolean } {
  switch (fiat.state) {
    case "CHECKING": return { detail: "Checking fiat settlement…", badge: null, enabled: false };
    case "CONNECT_WALLET": return { detail: "Connect your business wallet to use bank settlement.", badge: null, enabled: true };
    case "SIGN_IN": return { detail: "USD to your business bank account. Sign in with your business wallet.", badge: "Sandbox", enabled: true };
    case "NOT_LINKED": return { detail: "Not set up for this wallet. Bank settlement needs a business account set up by Payblo.", badge: "Not set up", enabled: false };
    case "READY": return { detail: `USD to ${fiat.merchant.settlementDestination ? `bank account •••• ${fiat.merchant.settlementDestination.accountLast4}` : "your business bank account"} · Rapyd Sandbox, simulated delivery`, badge: "Sandbox", enabled: true };
    case "HELD_TEST": return { detail: "Controlled test: the customer pays, and the USD payout stays held until Payblo releases it.", badge: "Held test", enabled: true };
    case "PAUSED": return { detail: "Unavailable: USD payouts are paused, so new fiat payments are not accepted.", badge: "Paused", enabled: false };
    case "NO_DESTINATION": return { detail: "Unavailable: no verified bank account for this business yet.", badge: "Unavailable", enabled: false };
    case "UNAVAILABLE": return { detail: "Fiat settlement is not available on this network.", badge: "Unavailable", enabled: false };
    case "ERROR": return { detail: fiat.message, badge: null, enabled: true };
  }
}

