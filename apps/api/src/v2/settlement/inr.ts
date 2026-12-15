import { canonicalDigest, centsToDecimal } from "./rapyd-usd.ts";
import type { ProviderPayout } from "./rapyd-usd.ts";

/**
 * INR personal remittance over the ONE existing USD settlement path (Phase I, migration 026). Sandbox and devnet only.
 *
 * Funding model (from evidence, not assumed): Rapyd pays INR from the same pinned USD ewallet (sender_currency USD) and
 * converts. So an INR remittance needs no INR pool: it reserves, authorizes and debits USD cents of the existing pool.
 *
 * Money terms, all integers:
 *   P  recipient amount, INR paise (exact; what the recipient is paid).
 *   R  provider indicative rate, INR per USD scaled by 1e12 (GET /v1/fx_rates, fixed_side buy).
 *   S  USD cents the provider indicated for P (its sell_amount), checked against R to one cent.
 *   B  rate protection: ceil(S * moveBps / 10_000). Covers rate movement between quote and confirmation.
 *   F  provider fee cap in USD cents (operator setting; the historical INR Sandbox payout reported no fee).
 *   D  = S + B + F: what the sender pays in USDC (D * 10_000 atomic) and the maximum USD the treasury may be debited.
 * At payout the provider's own record must show: INR amount exactly P, a rate within moveBps of R, sender amount
 * within S + B, fee within F, and a wallet debit equal to sender amount + fee (so never above D). Only then is the
 * one FX confirmation sent. Whatever part of D is not debited is Payblo's (disclosed in the quote as such).
 */

export const INR_PAYOUT_METHOD = "in_ach_bank" as const;
export const INR_QUOTE_KIND = "INR_FX_BOUNDED_USD_DEBIT" as const;
/** Smallest INR amount, in paise (INR 1.00). */
export const INR_MIN_PAISE = 100n;
/** Largest INR amount, in paise (INR 500.00); the USD debit cap (450 cents) usually binds first. */
export const INR_MAX_PAISE = 50_000n;
export const INR_DEFAULT_MOVE_BPS = 150;
export const INR_DEFAULT_FEE_CAP_CENTS = 25n;
/**
 * How long after the provider's create response the one FX confirmation may still be sent from that recorded response.
 * Rapyd documents only "a short time, varying by payout method" (Confirm Payout with FX); INR-Q2 (Sandbox, 2026-12-15)
 * confirmed 0.3 s after creation. Older than this, Payblo never confirms: the payout needs review (nothing is debited).
 */
export const INR_CONFIRMATION_WINDOW_MS = 60_000;
const RATE_SCALE = 10n ** 12n;
const BPS = 10_000n;

export type InrSettings = {
  enabled: boolean; maxMoveBps: number; providerFeeCapCents: bigint;
  /**
   * The Rapyd sender for INR payouts (V2_RAPYD_INR_SENDER_ID). in_ach_bank requires a sender purpose_code (R1,
   * 2026-12-15); the pinned USD sender is registered as "salary", which is not a personal remittance. Null: INR is
   * not offered and no INR payout is recorded or sent.
   */
  senderId?: string | null;
  /**
   * Whether the unconfirmed-FX flow (create with confirm_automatically=false, then one bounded confirmation) has been
   * qualified against Rapyd Sandbox for in_ach_bank (V2_INR_FX_CONFIRMATION=qualified). R1 found in_ach_bank
   * is_cancelable 0 and is_expirable 0, and the provider documentation could not be read, so whether an unconfirmed
   * payout holds funds, how long it can be confirmed and how it is released are unestablished. Until qualified nothing
   * is created (fail closed): an unconfirmed payout Payblo refuses to confirm might be neither cancelable nor expiring.
   */
  confirmationQualified?: boolean;
};

/** Whether INR remittance can be offered and executed end to end under these settings. */
export function inrExecutable(settings: InrSettings | undefined): boolean {
  return settings?.enabled === true && typeof settings.senderId === "string" && settings.confirmationQualified === true;
}

/**
 * Reads the INR remittance settings.
 *
 * Inputs:
 *   env - Process environment: V2_INR_REMITTANCE=sandbox enables it; V2_INR_FX_MAX_MOVE_BPS (1-500, default 150);
 *     V2_INR_PROVIDER_FEE_CAP_CENTS (0-100, default 25).
 *
 * Returns:
 *   The settings (disabled unless explicitly enabled).
 *
 * Errors:
 *   Error - A value outside its range.
 */
export function inrSettingsFrom(env: NodeJS.ProcessEnv): InrSettings {
  const mode = (env.V2_INR_REMITTANCE ?? "").trim();
  if (mode !== "" && mode !== "sandbox") throw new Error("V2_INR_REMITTANCE may only be sandbox");
  const bpsRaw = (env.V2_INR_FX_MAX_MOVE_BPS ?? "").trim();
  const bps = bpsRaw === "" ? INR_DEFAULT_MOVE_BPS : /^\d{1,3}$/.test(bpsRaw) ? Number(bpsRaw) : -1;
  if (bps < 1 || bps > 500) throw new Error("V2_INR_FX_MAX_MOVE_BPS must be 1 to 500");
  const feeRaw = (env.V2_INR_PROVIDER_FEE_CAP_CENTS ?? "").trim();
  const fee = feeRaw === "" ? INR_DEFAULT_FEE_CAP_CENTS : /^\d{1,3}$/.test(feeRaw) ? BigInt(feeRaw) : -1n;
  if (fee < 0n || fee > 100n) throw new Error("V2_INR_PROVIDER_FEE_CAP_CENTS must be 0 to 100");
  const sender = (env.V2_RAPYD_INR_SENDER_ID ?? "").trim();
  if (sender !== "" && !/^sender_[0-9a-f]{32}$/.test(sender)) throw new Error("V2_RAPYD_INR_SENDER_ID must be a Rapyd sender id");
  const confirmation = (env.V2_INR_FX_CONFIRMATION ?? "").trim();
  if (confirmation !== "" && confirmation !== "qualified") throw new Error("V2_INR_FX_CONFIRMATION may only be qualified");
  return { enabled: mode === "sandbox", maxMoveBps: bps, providerFeeCapCents: fee, senderId: sender === "" ? null : sender,
    confirmationQualified: confirmation === "qualified" };
}

/**
 * Parses a provider rate ("84.7241778352") as INR per USD scaled by 1e12.
 *
 * Inputs: value - Provider number or string. Returns: The scaled rate, or null if unusable. Errors: None.
 */
export function parseRate(value: unknown): bigint | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d{1,8})(?:\.(\d{1,12}))?$/.exec(String(value));
  if (match === null) return null;
  const rate = BigInt(match[1]!) * RATE_SCALE + BigInt((match[2] ?? "").padEnd(12, "0"));
  return rate > 0n ? rate : null;
}

/** True when `usdCents` at `rate` converts to `paise` within one cent of rounding. */
export function convertsWithinOneCent(usdCents: bigint, rate: bigint, paise: bigint): boolean {
  const difference = usdCents * rate - paise * RATE_SCALE;
  return difference >= -rate && difference <= rate;
}

export type InrQuoteTerms = {
  paise: bigint;
  rate: bigint;
  conversionCents: bigint;
  rateProtectionCents: bigint;
  providerFeeMaxCents: bigint;
  debitMaxCents: bigint;
  collectionAtomic: bigint;
  maxMoveBps: number;
};

/**
 * Computes the INR quote from a provider indication.
 *
 * Inputs:
 *   paise - Exact INR amount for the recipient.
 *   indication - Provider rate and the USD cents it indicated for exactly that amount.
 *   settings - Movement allowance and fee cap.
 *
 * Returns:
 *   The terms the sender authorizes, or the reason none can be offered.
 *
 * Errors: None.
 */
export function inrQuoteTerms(paise: bigint, indication: { rate: bigint; sellCents: bigint }, settings: Pick<InrSettings, "maxMoveBps" | "providerFeeCapCents">):
  { ok: true; terms: InrQuoteTerms } | { ok: false; reason: string } {
  if (paise < INR_MIN_PAISE || paise > INR_MAX_PAISE) return { ok: false, reason: "INR_AMOUNT_OUT_OF_RANGE" };
  if (indication.sellCents <= 0n || !convertsWithinOneCent(indication.sellCents, indication.rate, paise)) return { ok: false, reason: "INDICATIVE_FX_INCONSISTENT" };
  const conversion = indication.sellCents;
  const protection = (conversion * BigInt(settings.maxMoveBps) + BPS - 1n) / BPS;
  const debit = conversion + protection + settings.providerFeeCapCents;
  if (debit > 450n) return { ok: false, reason: "ABOVE_SANDBOX_PAYOUT_LIMIT" };
  return { ok: true, terms: { paise, rate: indication.rate, conversionCents: conversion, rateProtectionCents: protection,
    providerFeeMaxCents: settings.providerFeeCapCents, debitMaxCents: debit, collectionAtomic: debit * 10_000n, maxMoveBps: settings.maxMoveBps } };
}

/**
 * Builds the exact INR payout request: every party pinned, the INR amount fixed, FX NOT confirmed automatically.
 *
 * Inputs:
 *   pinned - Sender and funding wallet. beneficiaryId - The recipient's provider beneficiary (frozen in the obligation).
 *   paise - Exact INR amount. merchantReference - Deterministic reference.
 *
 * Returns: The request body in a fixed key order. Errors: None.
 */
export function buildInrPayoutBody(pinned: { senderId: string; walletId: string }, beneficiaryId: string, paise: bigint, merchantReference: string): Record<string, unknown> {
  return {
    beneficiary: beneficiaryId,
    beneficiary_country: "IN",
    beneficiary_entity_type: "individual",
    confirm_automatically: false,
    description: "Payblo sandbox remittance",
    ewallet: pinned.walletId,
    merchant_reference_id: merchantReference,
    payout_amount: centsToDecimal(paise),
    payout_currency: "INR",
    payout_method_type: INR_PAYOUT_METHOD,
    sender: pinned.senderId,
    sender_country: "US",
    sender_currency: "USD",
    sender_entity_type: "company",
  };
}

export type InrBounds = { paise: bigint; referenceRate: bigint; maxMoveBps: number; providerFeeMaxCents: bigint; debitMaxCents: bigint };

export type InrConfirmedTerms = { rate: string; senderCents: string; feeCents: string; debitCents: string; providerCreatedAt: number | null; digest: string };

/**
 * Checks the provider's unconfirmed payout economics against the bounds the sender authorized. The FX confirmation is
 * sent only when this returns terms; every refusal names the first bound that failed.
 *
 * Inputs:
 *   found - Provider payout as read (status Confirmation).
 *   bounds - From the payout row.
 *
 * Returns:
 *   The normalized terms, or the reason.
 *
 * Errors: None.
 */
export function inrConfirmationTerms(found: ProviderPayout, bounds: InrBounds): { ok: true; terms: InrConfirmedTerms } | { ok: false; reason: string } {
  if (found.currency !== "INR" || found.amountCents !== bounds.paise) return { ok: false, reason: "FX_INR_AMOUNT" };
  if (found.senderCurrency !== "USD" || found.senderAmountCents === null || found.senderAmountCents <= 0n) return { ok: false, reason: "FX_SENDER_AMOUNT_UNREADABLE" };
  const rate = found.fxRate === null ? null : parseRate(found.fxRate);
  if (rate === null) return { ok: false, reason: "FX_RATE_UNREADABLE" };
  const move = rate > bounds.referenceRate ? rate - bounds.referenceRate : bounds.referenceRate - rate;
  if (move * BPS > bounds.referenceRate * BigInt(bounds.maxMoveBps)) return { ok: false, reason: "FX_RATE_MOVED" };
  if (!convertsWithinOneCent(found.senderAmountCents, rate, bounds.paise)) return { ok: false, reason: "FX_SENDER_AMOUNT_INCONSISTENT" };
  // Fees: Rapyd reports payout_fees as null when there is none (historical Sandbox INR payout). Present fees must be in
  // USD, charged to the sender (net 0 to the recipient) and within the cap.
  if (found.fees !== null && (found.fees.currency !== "USD" || found.fees.grossCents === null || (found.fees.netCents ?? 0n) !== 0n)) {
    return { ok: false, reason: "FX_FEE_UNREADABLE" };
  }
  const fee = found.fees?.grossCents ?? 0n;
  if (fee > bounds.providerFeeMaxCents) return { ok: false, reason: "FX_FEE_ABOVE_CAP" };
  if (found.walletDebitCents === null || found.walletIds.length !== 1) return { ok: false, reason: "FX_WALLET_DEBIT_UNREADABLE" };
  if (found.walletDebitCents !== found.senderAmountCents + fee) return { ok: false, reason: "FX_WALLET_DEBIT_INCONSISTENT" };
  if (found.walletDebitCents > bounds.debitMaxCents) return { ok: false, reason: "FX_DEBIT_ABOVE_AUTHORIZED" };
  const terms = { rate: rate.toString(), senderCents: found.senderAmountCents.toString(), feeCents: fee.toString(), debitCents: found.walletDebitCents.toString(),
    providerCreatedAt: found.createdAt };
  return { ok: true, terms: { ...terms, digest: canonicalDigest(terms) } };
}

/** The one confirmation's idempotency key, derived from the provider payout id (as the completion key). */
export function inrConfirmationKey(providerPayoutId: string): string {
  return "pbx_" + canonicalDigest({ confirm: providerPayoutId }).slice(0, 36);
}
