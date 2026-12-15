import { type InrSettings, inrSettingsFrom } from "./inr.ts";
import type { Cluster } from "@payblo/shared/v2";
import { USD_SANDBOX_MAX_PAYOUT_CENTS } from "@payblo/shared/v2";
import { type RapydUsdPort, createRapydUsdPort } from "./rapyd-usd.ts";
import { loadCollectionBinding } from "./collection-wallet.ts";
import { ProviderRateLimiter, rateLimitOptionsFrom, rateLimitedTransport } from "./rate-limit.ts";

/**
 * USD bank sandbox settlement configuration. Absent unless explicitly
 * enabled; every execution switch defaults to off.
 *
 * Environment:
 *   V2_USD_SETTLEMENT=sandbox                 enables USD bank invoices (anything else: disabled)
 *   V2_RAPYD_ENVIRONMENT=sandbox              required; there is no production value
 *   V2_USD_COLLECTION_BINDING_PATH            collection-wallet.binding.json (devnet, SANDBOX)
 *   RAPYD_ACCESS_KEY, RAPYD_SECRET_KEY        Rapyd Sandbox keys (the same account as the held INR adapter)
 *   V2_RAPYD_USD_SENDER_ID                    pinned sender_...
 *   V2_RAPYD_USD_BENEFICIARY_ID               pinned beneficiary_... (the only one a payout may name)
 *   V2_RAPYD_USD_WALLET_ID                    pinned ewallet_... funding wallet
 *   V2_RAPYD_WEBHOOK_URL                      the exact HTTPS URL registered in the Rapyd dashboard (optional)
 *   V2_USD_MAX_OUTSTANDING_CENTS              default 900; reservations plus unresolved payouts
 *   V2_USD_MAX_CUMULATIVE_CENTS               default 2250; every payout ever created, except verified failures
 *   V2_USD_PAYOUT_EXECUTION=enabled           allows payout creation (default off)
 *   V2_USD_SANDBOX_COMPLETION=enabled         allows the sandbox completion call (default off)
 *   V2_FIAT_HELD_COLLECTION=authorized-test   while payout execution is off, still accept new USD collections as a
 *                                             controlled held-payment test (default: refuse them, M6.7 §C)
 *   V2_RAPYD_RATE_BUDGET / _WINDOW_MS / _RESERVE provider request budget (default 90 per 300,000 ms, 30 reserved
 *                                             for payouts; Rapyd Sandbox publishes 100 per 5 minutes)
 */

export type SettlementConfig = {
  collectionWallet: string;
  pinned: { senderId: string; beneficiaryId: string; walletId: string };
  poolId: string;
  webhookUrl: string | null;
  limits: { maxPayoutCents: bigint; maxOutstandingCents: bigint; maxCumulativeCents: bigint };
  payoutExecution: boolean;
  sandboxCompletion: boolean;
  /**
   * M6.7 §C. While payoutExecution is off a new collection would be held after the customer pays, so Core refuses it
   * (REFUSE, the default) unless the operator explicitly authorized held-payment test collections.
   */
  heldCollection: "REFUSE" | "AUTHORIZED_HELD_TEST";
  /**
   * Payouts to sender-owned, provider-verified remittance recipients (M6.1-B). Off by default
   * (V2_REMITTANCE_PAYOUTS=sandbox enables it, Sandbox only). While off, a remittance payout is recorded and HELD;
   * merchant payouts are unaffected either way.
   */
  remittancePayouts?: boolean;
  /** INR remittance (migration 026): off unless V2_INR_REMITTANCE=sandbox; FX movement allowance and fee cap. */
  inr?: InrSettings;
  /** A provider balance reading older than this cannot back a reservation. */
  observationMaxAgeMs: number;
  /**
   * How long an unanswered create may stay invisible to reference lookups before the payout needs reconciliation.
   * It is never sent again automatically.
   */
  unresolvedAfterMs: number;
};

/** What the v2 context carries when USD bank settlement is enabled. */
export type SettlementPort = {
  config: SettlementConfig;
  provider: RapydUsdPort;
  /** The provider request budget every provider call goes through. Absent in tests that inject a fake port. */
  limiter?: ProviderRateLimiter;
  /** The Rapyd keys, for webhook verification only. */
  webhookCredentials: { accessKey: string; secretKey: string } | null;
};

const SENDER = /^sender_[0-9a-f]{32}$/;

/**
 * Inputs: env - Environment. Returns: The held-collection policy. Errors: Error - An unrecognized value (never silently allowed).
 */
export function heldCollectionFrom(env: NodeJS.ProcessEnv): SettlementConfig["heldCollection"] {
  const raw = (env.V2_FIAT_HELD_COLLECTION ?? "").trim();
  if (raw === "" || raw === "refuse") return "REFUSE";
  if (raw === "authorized-test") return "AUTHORIZED_HELD_TEST";
  throw new Error("V2_FIAT_HELD_COLLECTION may only be refuse or authorized-test");
}
const BENEFICIARY = /^beneficiary_[0-9a-f]{32}$/;
const WALLET = /^ewallet_[0-9a-f]{32}$/;

/**
 * Loads settlement from the environment.
 *
 * Inputs:
 *   env - Environment.
 *   cluster - Server cluster.
 *   transport - HTTPS fetch.
 *
 * Returns:
 *   The settlement port, or null when not enabled.
 *
 * Errors:
 *   Error - Enabled but misconfigured: not devnet, not sandbox, bad identity, bad binding or limits above the hard caps.
 */
export async function loadSettlement(env: NodeJS.ProcessEnv, cluster: Cluster, transport: typeof fetch = fetch): Promise<SettlementPort | null> {
  const mode = (env.V2_USD_SETTLEMENT ?? "").trim();
  if (mode === "") return null;
  if (mode !== "sandbox") throw new Error("V2_USD_SETTLEMENT may only be sandbox");
  if ((env.V2_RAPYD_ENVIRONMENT ?? "").trim() !== "sandbox") throw new Error("V2_RAPYD_ENVIRONMENT must be sandbox");
  if (cluster !== "solana-devnet") throw new Error("USD bank sandbox settlement runs only with solana-devnet collection");
  const accessKey = (env.RAPYD_ACCESS_KEY ?? "").trim();
  const secretKey = (env.RAPYD_SECRET_KEY ?? "").trim();
  if (!/^[!-~]{1,200}$/.test(accessKey) || !/^[!-~]{1,200}$/.test(secretKey)) throw new Error("Rapyd sandbox keys are required for USD settlement");
  const senderId = (env.V2_RAPYD_USD_SENDER_ID ?? "").trim();
  const beneficiaryId = (env.V2_RAPYD_USD_BENEFICIARY_ID ?? "").trim();
  const walletId = (env.V2_RAPYD_USD_WALLET_ID ?? "").trim();
  if (!SENDER.test(senderId) || !BENEFICIARY.test(beneficiaryId) || !WALLET.test(walletId)) {
    throw new Error("V2_RAPYD_USD_SENDER_ID, V2_RAPYD_USD_BENEFICIARY_ID and V2_RAPYD_USD_WALLET_ID must be Rapyd ids");
  }
  const bindingPath = (env.V2_USD_COLLECTION_BINDING_PATH ?? "").trim();
  if (bindingPath === "") throw new Error("V2_USD_COLLECTION_BINDING_PATH is required");
  const binding = await loadCollectionBinding(bindingPath, cluster);
  const webhookRaw = (env.V2_RAPYD_WEBHOOK_URL ?? "").trim();
  let webhookUrl: string | null = null;
  if (webhookRaw !== "") {
    const url = URL.parse(webhookRaw);
    if (url === null || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("V2_RAPYD_WEBHOOK_URL must be a plain HTTPS URL");
    }
    webhookUrl = url.toString();
  }
  const cents = (name: string, fallback: bigint, cap: bigint): bigint => {
    const raw = (env[name] ?? "").trim();
    const value = raw === "" ? fallback : /^\d{1,9}$/.test(raw) ? BigInt(raw) : -1n;
    if (value <= 0n || value > cap) throw new Error(`${name} must be a positive number of cents up to ${cap}`);
    return value;
  };
  const config: SettlementConfig = {
    collectionWallet: binding.address,
    pinned: { senderId, beneficiaryId, walletId },
    poolId: `rapyd-sandbox:${walletId}`,
    webhookUrl,
    limits: {
      maxPayoutCents: BigInt(USD_SANDBOX_MAX_PAYOUT_CENTS),
      maxOutstandingCents: cents("V2_USD_MAX_OUTSTANDING_CENTS", 900n, 4_500n),
      maxCumulativeCents: cents("V2_USD_MAX_CUMULATIVE_CENTS", 2_250n, 10_000n),
    },
    payoutExecution: (env.V2_USD_PAYOUT_EXECUTION ?? "").trim() === "enabled",
    sandboxCompletion: (env.V2_USD_SANDBOX_COMPLETION ?? "").trim() === "enabled",
    heldCollection: heldCollectionFrom(env),
    remittancePayouts: (env.V2_REMITTANCE_PAYOUTS ?? "").trim() === "sandbox",
    inr: inrSettingsFrom(env),
    observationMaxAgeMs: 60_000,
    unresolvedAfterMs: 15 * 60_000,
  };
  const credentials = { accessKey, secretKey };
  const limiter = new ProviderRateLimiter(rateLimitOptionsFrom(env));
  return { config, provider: createRapydUsdPort(credentials, rateLimitedTransport(limiter, transport)), limiter, webhookCredentials: credentials };
}
