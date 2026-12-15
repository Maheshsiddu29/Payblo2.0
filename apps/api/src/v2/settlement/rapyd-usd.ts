import { createHash } from "node:crypto";
import { RapydError, minorUnits, requestWith } from "../../providers/rapyd.ts";

/**
 * Sandbox-only domestic USD payouts through Rapyd (us_standard_ach_bank).
 *
 * This is a separate adapter. The INR adapter in providers/rapyd.ts, its
 * policy, pricing and execution hold are untouched; this file reuses only its
 * request signing (fixed to https://sandboxapi.rapyd.net, no redirects, no
 * retries), its minor-unit parser and its error type. Webhook verification
 * reuses verifyRapydWebhook and rapydWebhookEvent from the same module.
 */

export const USD_PAYOUT_METHOD = "us_standard_ach_bank" as const;
const PAYOUT_ID = /^payout_[0-9a-f]{32}$/;

/** A payout as read from the provider, with only the fields Payblo checks. */
export type ProviderPayout = {
  id: string;
  status: string;
  amountCents: bigint | null;
  paidCents: bigint | null;
  currency: string;
  /** What the funding wallet is debited, in the sender currency's minor units. */
  senderAmountCents: bigint | null;
  senderCurrency: string;
  /** Provider FX rate (INR payouts), as given; null when absent. */
  fxRate: string | null;
  /** Provider fees, or null when the provider reports none (payout_fees null). */
  fees: { currency: string; grossCents: bigint | null; netCents: bigint | null } | null;
  /** What the single funding wallet is debited, in its currency's minor units; null when not exactly one wallet. */
  walletDebitCents: bigint | null;
  merchantReference: string;
  beneficiaryId: string | null;
  senderId: string | null;
  walletIds: string[];
  payoutMethod: string;
  createdAt: number | null;
  paidAt: Date | null;
  /** SHA-256 of the canonical record, for evidence. */
  digest: string;
  /** The provider record, minus beneficiary and sender detail (kept as ids only). */
  record: Record<string, unknown>;
};

/** Everything settlement needs from the provider. Tests replace it with an in-memory fake. */
export interface RapydUsdPort {
  /** Available USD of the pinned wallet, in cents. */
  readWalletUsd(walletId: string): Promise<{ availableCents: bigint; digest: string }>;
  /** Recent payouts across the account, newest first (at most 100). */
  listRecentPayouts(): Promise<ProviderPayout[]>;
  /** Payouts carrying a merchant reference. */
  findByReference(merchantReference: string): Promise<ProviderPayout[]>;
  /** One payout by id, or null when the provider does not know it. */
  getPayout(payoutId: string): Promise<ProviderPayout | null>;
  /** Creates a payout. Throws RapydError: rejected (definite refusal) or uncertain (outcome unknown). */
  createPayout(body: Record<string, unknown>, idempotencyKey: string): Promise<ProviderPayout>;
  /**
   * INR (migration 026): the provider's indicative USD cost of exactly `paise` (GET /v1/fx_rates, payout, fixed buy side).
   * An indication only: never a locked offer. Returns the rate as given and the USD cents it states.
   */
  indicateInr(paise: bigint): Promise<{ rate: string; sellCents: bigint; observedAt: Date; digest: string }>;
  /** INR (migration 026): confirms the FX of a payout in status Confirmation. Sent at most once per payout. */
  confirmPayout(payoutId: string, idempotencyKey: string): Promise<ProviderPayout>;
  /** Sandbox only: simulates the third-party step that completes a Created payout. */
  completeSandboxPayout(payoutId: string, amount: string, idempotencyKey: string): Promise<void>;
  readBeneficiary(beneficiaryId: string): Promise<Record<string, unknown>>;
  readSender(senderId: string): Promise<Record<string, unknown>>;
}

/**
 * The merchant reference for an obligation: deterministic, so a lost response
 * or a restart can always find the payout again, and in the shape the
 * existing webhook parser accepts.
 *
 * Inputs:
 *   obligationId - Obligation UUID.
 *
 * Returns:
 *   `pb_` followed by 37 hex characters.
 *
 * Errors: None.
 */
export function usdMerchantReference(obligationId: string): string {
  return "pb_" + createHash("sha256").update(`payblo:v2:usd-bank-sandbox:obligation:${obligationId}`).digest("hex").slice(0, 37);
}

/**
 * Formats cents as the provider's two-decimal string.
 *
 * Inputs:
 *   cents - Positive integer.
 *
 * Returns:
 *   For example "4.50".
 *
 * Errors: None.
 */
export function centsToDecimal(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/**
 * Builds the exact payout request. Every party is pinned; nothing comes from the customer or the merchant's request.
 *
 * Inputs:
 *   pinned - Sender, beneficiary and funding wallet ids.
 *   amountCents - Payout amount.
 *   merchantReference - From usdMerchantReference.
 *
 * Returns:
 *   The request body, in a fixed key order.
 *
 * Errors: None.
 *
 * beneficiaryEntityType: "company" for the verified merchant beneficiary, "individual" for a remittance recipient.
 */
export function buildUsdPayoutBody(
  pinned: { senderId: string; beneficiaryId: string; walletId: string }, amountCents: bigint, merchantReference: string,
  beneficiaryEntityType: "company" | "individual" = "company",
): Record<string, unknown> {
  return {
    beneficiary: pinned.beneficiaryId,
    beneficiary_country: "US",
    beneficiary_entity_type: beneficiaryEntityType,
    description: "Payblo sandbox settlement",
    ewallet: pinned.walletId,
    merchant_reference_id: merchantReference,
    payout_amount: centsToDecimal(amountCents),
    payout_currency: "USD",
    payout_method_type: USD_PAYOUT_METHOD,
    sender: pinned.senderId,
    sender_country: "US",
    sender_currency: "USD",
    sender_entity_type: "company",
  };
}

/**
 * SHA-256 of a JSON value with sorted keys.
 *
 * Inputs:
 *   value - JSON value.
 *
 * Returns:
 *   Hex digest.
 *
 * Errors: None.
 */
export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Reads the fields Payblo checks from a provider payout record.
 *
 * Inputs:
 *   value - Provider `data` object.
 *
 * Returns:
 *   The payout, or null when it has no valid payout id.
 *
 * Errors: None.
 */
export function parseProviderPayout(value: unknown): ProviderPayout | null {
  const data = object(value);
  if (typeof data.id !== "string" || !PAYOUT_ID.test(data.id)) return null;
  const walletRows = Array.isArray(data.ewallets) ? data.ewallets.map(object) : [];
  const wallets = walletRows.map((w) => String(w.ewallet_id ?? ""));
  const feeRow = data.payout_fees === null || data.payout_fees === undefined ? null : object(data.payout_fees);
  const paidAtRaw = data.paid_at;
  const paidAt = typeof paidAtRaw === "string" || typeof paidAtRaw === "number"
    ? (/^[1-9]\d{9}$/.test(String(paidAtRaw)) ? new Date(Number(paidAtRaw) * 1000) : null) : null;
  const record: Record<string, unknown> = {
    id: data.id, status: data.status, amount: data.amount, paid_amount: data.paid_amount, payout_currency: data.payout_currency,
    sender_amount: data.sender_amount ?? null, sender_currency: data.sender_currency ?? null,
    ...(data.fx_rate !== undefined && data.fx_rate !== null ? { fx_rate: data.fx_rate } : {}),
    ...(feeRow !== null ? { payout_fees: { fee_currency: feeRow.fee_currency ?? null, gross_fees: feeRow.gross_fees ?? null, net_fees: feeRow.net_fees ?? null } } : {}),
    ...(walletRows.length === 1 && walletRows[0]!.amount !== undefined ? { ewallet_amount: walletRows[0]!.amount, ewallet_percent: walletRows[0]!.percent ?? null } : {}),
    merchant_reference_id: data.merchant_reference_id, payout_method_type: data.payout_method_type, payout_type: data.payout_type,
    beneficiary: object(data.beneficiary).id ?? null, sender: object(data.sender).id ?? null, ewallets: wallets,
    created_at: data.created_at ?? null, paid_at: data.paid_at ?? null, error: data.error ?? null,
  };
  return {
    id: data.id,
    status: String(data.status ?? ""),
    amountCents: minorUnits(data.amount),
    paidCents: minorUnits(data.paid_amount),
    currency: String(data.payout_currency ?? "").toUpperCase(),
    senderAmountCents: minorUnits(data.sender_amount),
    senderCurrency: String(data.sender_currency ?? "").toUpperCase(),
    fxRate: typeof data.fx_rate === "number" || typeof data.fx_rate === "string" ? String(data.fx_rate) : null,
    fees: feeRow === null ? null : { currency: String(feeRow.fee_currency ?? "").toUpperCase(), grossCents: minorUnits(feeRow.gross_fees), netCents: minorUnits(feeRow.net_fees) },
    walletDebitCents: walletRows.length === 1 && (walletRows[0]!.percent === undefined || walletRows[0]!.percent === 100) ? minorUnits(walletRows[0]!.amount) : null,
    merchantReference: String(data.merchant_reference_id ?? ""),
    beneficiaryId: typeof object(data.beneficiary).id === "string" ? String(object(data.beneficiary).id) : null,
    senderId: typeof object(data.sender).id === "string" ? String(object(data.sender).id) : null,
    walletIds: wallets,
    payoutMethod: String(data.payout_method_type ?? ""),
    createdAt: typeof data.created_at === "number" ? data.created_at : null,
    paidAt,
    digest: canonicalDigest(record),
    record,
  };
}

/** Provider statuses that are not final. */
export const PENDING_PROVIDER_STATUSES = new Set(["Created", "Confirmation", "Pending", "Hold", "Updated"]);
/** Provider statuses that end a payout without delivery. */
export const FAILED_PROVIDER_STATUSES = new Set(["Canceled", "Declined", "Expired", "Error", "Failed", "Returned"]);

/**
 * Creates the real port over Rapyd Sandbox.
 *
 * Inputs:
 *   credentials - Sandbox access and secret keys.
 *   transport - HTTPS fetch, injectable in tests.
 *
 * Returns:
 *   The port.
 *
 * Errors: None (each call throws RapydError on failure).
 */
export function createRapydUsdPort(credentials: { accessKey: string; secretKey: string }, transport: typeof fetch = fetch): RapydUsdPort {
  const call = requestWith(credentials, transport);
  const payouts = (data: unknown): ProviderPayout[] => {
    if (!Array.isArray(data)) throw new RapydError("evidence", "Rapyd did not return a payout list");
    return data.map(parseProviderPayout).filter((p): p is ProviderPayout => p !== null);
  };
  return {
    async readWalletUsd(walletId) {
      const accounts = await call("GET", `/v1/ewallets/${walletId}/accounts`);
      const usd = Array.isArray(accounts) ? accounts.map(object).filter((a) => a.currency === "USD") : [];
      const available = usd.length === 1 ? minorUnits(usd[0]!.balance) : null;
      if (available === null) throw new RapydError("evidence", "The pinned wallet has no single readable USD balance");
      return { availableCents: available, digest: canonicalDigest({ walletId, usd }) };
    },
    async listRecentPayouts() {
      return payouts(await call("GET", "/v1/payouts?limit=100"));
    },
    async findByReference(reference) {
      return payouts(await call("GET", `/v1/payouts?merchant_reference_id=${encodeURIComponent(reference)}&limit=2`));
    },
    async getPayout(payoutId) {
      try {
        return parseProviderPayout(await call("GET", `/v1/payouts/${payoutId}`));
      } catch (error) {
        if (error instanceof RapydError && error.code === "ERROR_GET_PAYOUT") return null;
        throw error;
      }
    },
    async createPayout(body, idempotencyKey) {
      const created = parseProviderPayout(await call("POST", "/v1/payouts", body, idempotencyKey));
      if (created === null) throw new RapydError("uncertain", "Rapyd acknowledged the payout without a usable id");
      return created;
    },
    async indicateInr(paise) {
      const data = object(await call("GET", "/v1/fx_rates?" + new URLSearchParams({ action_type: "payout", buy_currency: "INR", sell_currency: "USD",
        fixed_side: "buy", amount: centsToDecimal(paise) })));
      const sell = minorUnits(data.sell_amount);
      if (data.buy_currency !== "INR" || data.sell_currency !== "USD" || data.action_type !== "payout" || minorUnits(data.buy_amount) !== paise || sell === null ||
          (typeof data.rate !== "number" && typeof data.rate !== "string")) {
        throw new RapydError("evidence", "Rapyd did not return a usable USD/INR indication for this amount");
      }
      const rate = String(data.rate);
      return { rate, sellCents: sell, observedAt: new Date(), digest: canonicalDigest({ rate, sell: sell.toString(), paise: paise.toString(), date: data.date ?? null }) };
    },
    async confirmPayout(payoutId, idempotencyKey) {
      const confirmed = parseProviderPayout(await call("POST", `/v1/payouts/confirm/${payoutId}`, undefined, idempotencyKey));
      if (confirmed === null) throw new RapydError("uncertain", "Rapyd acknowledged the confirmation without a usable payout");
      return confirmed;
    },
    async completeSandboxPayout(payoutId, amount, idempotencyKey) {
      await call("POST", `/v1/payouts/complete/${payoutId}/${amount}`, undefined, idempotencyKey);
    },
    async readBeneficiary(id) {
      return object(await call("GET", `/v1/payouts/beneficiary/${id}`));
    },
    async readSender(id) {
      return object(await call("GET", `/v1/payouts/sender/${id}`));
    },
  };
}
