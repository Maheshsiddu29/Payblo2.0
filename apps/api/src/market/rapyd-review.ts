import type { Pool, PoolClient } from "pg";
import { keccak256, toBytes, type Hex } from "viem";
import { hashQuote, parseAddress, parseBytes32, type Address, type Bytes32, type Quote } from "@payblo/shared";
import { RAPYD_CALL_SECONDS } from "./rapyd-policy.ts";
import {
  RAPYD_SANDBOX_LIMITS, reviewRapydEconomics, type RapydEconomics, type RapydFeeSplit, type RapydOperatingCosts,
} from "./rapyd-pricing.ts";

const REVIEW_VERSION = "payblo.rapyd.stage-d.v1";

type Db = Pool | PoolClient;

/** An approved operating cost configuration. A null cost is unknown, never zero. */
export type RapydCostConfig = RapydOperatingCosts & {
  /** Reference of the separate approval that admitted these values. */
  approvalReference: string;
  /** Unix seconds after which the configuration no longer supports a review. */
  validUntil: bigint;
};

/** The persisted signed quote for one order attempt. */
export type SignedQuoteRow = {
  quoteDigest: Bytes32;
  orderId: Bytes32;
  attempt: bigint;
  settler: Address;
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
  expiry: bigint;
  nonce: bigint;
};

/** Normalized frozen provider terms, as decimal strings. */
export type RapydReviewTerms = {
  createdAt: number; rate: string; senderUsdCents: string; feeUsdCents: string; debitUsdCents: string;
};

export type RapydReviewReference = { source: "KRAKEN_USDC_USD" | "CHAINLINK_USDC_USD"; usdcUsdE8: bigint; observedAt: bigint };

/** Everything one review binds. Assembled from persisted and independently retrieved evidence only. */
export type RapydReviewEvidence = {
  vault: Address;
  merchantReference: string;
  payoutId: string;
  orderId: Bytes32;
  /** Signed quote loaded from the persisted order. */
  quote: SignedQuoteRow;
  /** Quote returned by the live authorization read. It must hash to the persisted digest. */
  liveQuote: Quote;
  /** Verified conditional commitment digest and the quote digest and settler it signed. */
  authorizationDigest: Hex;
  commitmentQuoteDigest: Hex;
  commitmentSettler: Address;
  signedUsdcUsdFloorE8: bigint;
  signedMinMarginUsdc: bigint;
  /** Recipient INR paise from the verified provider payout object. */
  recipientPaise: bigint;
  terms: RapydReviewTerms;
  termsDigest: Hex;
  /** Frozen provider confirmation deadline and the live authorization's own limit, Unix seconds. */
  providerDeadline: bigint;
  authorizationValidUntil: bigint;
  reference: RapydReviewReference | null;
  costConfigHash: Hex;
  costConfig: RapydCostConfig | null;
  feeSplit: RapydFeeSplit | null;
  reviewedAt: bigint;
};

export type RapydReviewStatus = { status: "COVERED"; reason: null } | { status: "REFUSED"; reason: string };

/** One immutable review. The digest covers the whole record and is what the manual approver signs. */
export type RapydReview = RapydReviewStatus & {
  digest: Hex;
  record: Record<string, unknown>;
  economics: RapydEconomics | null;
  expiresAt: bigint;
};

/** The parts of a stored review a confirmation needs to rebuild it from fresh evidence. */
export type StoredRapydReview = RapydReviewStatus & {
  digest: Hex;
  merchantReference: string;
  payoutId: string;
  orderId: Bytes32;
  quoteDigest: Bytes32;
  costConfigHash: Hex;
  reference: RapydReviewReference | null;
  /** The live authorization limit recorded at review time. A later read may move it; the review does not. */
  authorizationValidUntil: bigint;
  reviewedAt: bigint;
  expiresAt: bigint;
};

/**
 * Serializes a value with sorted keys and decimal strings for integers.
 * Inputs: value - JSON-like value with bigint amounts. Returns: Canonical JSON. Errors: None.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (typeof item === "bigint") return item.toString();
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1));
    }
    return item;
  });
}

/**
 * Hashes an approved cost configuration, including which inputs are unknown.
 * Inputs: config - Approved values. Returns: Content hash. Errors: None.
 */
export function hashRapydCostConfig(config: RapydCostConfig): Hex {
  return keccak256(toBytes(canonical({ version: "payblo.rapyd.costs.v1", ...config })));
}

/**
 * Stores an approved cost configuration once. The row cannot be changed later.
 * Inputs: db - Database. config - Approved values. Returns: Its hash. Errors: Database failure.
 */
export async function recordRapydCostConfig(db: Db, config: RapydCostConfig): Promise<Hex> {
  const hash = hashRapydCostConfig(config);
  await db.query(
    "INSERT INTO rapyd_cost_configs (config_hash, approval_reference, network_usdc, treasury_usdc, expected_loss_bps, " +
    "usdc_usd_haircut_bps, margin_floor_usdc, valid_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (config_hash) DO NOTHING",
    [hash, config.approvalReference, config.networkUsdc?.toString() ?? null, config.treasuryUsdc?.toString() ?? null,
      config.expectedLossBps?.toString() ?? null, config.usdcUsdHaircutBps?.toString() ?? null,
      config.marginFloorUsdc?.toString() ?? null, config.validUntil.toString()],
  );
  return hash;
}

/**
 * Reads an approved cost configuration and rejects one whose content no longer matches its hash.
 * Inputs: db - Database. hash - Configuration hash. Returns: The configuration or null. Errors: Database failure.
 */
export async function readRapydCostConfig(db: Db, hash: Hex): Promise<RapydCostConfig | null> {
  const result = await db.query<Record<string, string | null>>(
    "SELECT approval_reference, network_usdc::text, treasury_usdc::text, expected_loss_bps::text, usdc_usd_haircut_bps::text, " +
    "margin_floor_usdc::text, valid_until::text FROM rapyd_cost_configs WHERE config_hash = $1",
    [hash],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const amount = (value: string | null | undefined) => value == null ? null : BigInt(value);
  const config: RapydCostConfig = {
    approvalReference: String(row.approval_reference), networkUsdc: amount(row.network_usdc),
    treasuryUsdc: amount(row.treasury_usdc), expectedLossBps: amount(row.expected_loss_bps),
    usdcUsdHaircutBps: amount(row.usdc_usd_haircut_bps), marginFloorUsdc: amount(row.margin_floor_usdc),
    validUntil: BigInt(String(row.valid_until)),
  };
  return hashRapydCostConfig(config) === hash ? config : null;
}

/**
 * Records the signed fee split once. The insert succeeds only when its parts sum to the stored signed fee.
 * Inputs: db - Database. quoteDigest - Persisted quote. split - Fee parts in atomic USDC.
 * Returns: Nothing. Errors: Error when the quote is missing or the parts do not sum to its fee.
 */
export async function recordFeeSplit(db: Db, quoteDigest: Bytes32, split: RapydFeeSplit): Promise<void> {
  const parts = [split.networkAllowanceUsdc, split.treasuryAllowanceUsdc, split.baseCompensationUsdc,
    split.liquidityPremiumUsdc, split.riskPremiumUsdc];
  const inserted = await db.query(
    "INSERT INTO quote_fee_splits (quote_digest, network_allowance_usdc, treasury_allowance_usdc, base_compensation_usdc, " +
    "liquidity_premium_usdc, risk_premium_usdc) SELECT quote_digest, $2::numeric, $3::numeric, $4::numeric, $5::numeric, $6::numeric FROM quotes " +
    "WHERE quote_digest = $1 AND fee_usdc = $2::numeric + $3::numeric + $4::numeric + $5::numeric + $6::numeric",
    [parseBytes32(quoteDigest), ...parts.map(String)],
  );
  if (inserted.rowCount !== 1) throw new Error("Fee split does not match a persisted signed quote fee");
}

/**
 * Reads the recorded split of a signed fee.
 * Inputs: db - Database. quoteDigest - Persisted quote. Returns: Split or null. Errors: Database failure.
 */
export async function readFeeSplit(db: Db, quoteDigest: Bytes32): Promise<RapydFeeSplit | null> {
  const result = await db.query<Record<string, string>>(
    "SELECT network_allowance_usdc::text AS n, treasury_allowance_usdc::text AS t, base_compensation_usdc::text AS b, " +
    "liquidity_premium_usdc::text AS l, risk_premium_usdc::text AS r FROM quote_fee_splits WHERE quote_digest = $1",
    [parseBytes32(quoteDigest)],
  );
  const row = result.rows[0];
  return row === undefined ? null : {
    networkAllowanceUsdc: BigInt(row.n!), treasuryAllowanceUsdc: BigInt(row.t!), baseCompensationUsdc: BigInt(row.b!),
    liquidityPremiumUsdc: BigInt(row.l!), riskPremiumUsdc: BigInt(row.r!),
  };
}

/**
 * Loads the one persisted signed quote for an order attempt.
 * Inputs: db - Database. orderId, attempt - Attempt identity.
 * Returns: The quote row or null. Errors: Error when more than one quote is stored for the attempt.
 */
export async function readSignedQuote(db: Db, orderId: Bytes32, attempt: bigint): Promise<SignedQuoteRow | null> {
  const result = await db.query<Record<string, string>>(
    "SELECT quote_digest, order_id, attempt_number::text AS attempt, settler_address, principal_usdc::text AS principal, " +
    "fee_usdc::text AS fee, amount_inr_paise::text AS amount, expiry_seconds::text AS expiry, nonce::text AS nonce " +
    "FROM quotes WHERE order_id = $1 AND attempt_number = $2 LIMIT 2",
    [parseBytes32(orderId), attempt.toString()],
  );
  if (result.rows.length > 1) throw new Error("Ambiguous signed quote for order attempt");
  const row = result.rows[0];
  return row === undefined ? null : {
    quoteDigest: row.quote_digest as Bytes32, orderId: row.order_id as Bytes32, attempt: BigInt(row.attempt!),
    settler: row.settler_address as Address, principalUsdc: BigInt(row.principal!), feeUsdc: BigInt(row.fee!),
    amountInrPaise: BigInt(row.amount!), expiry: BigInt(row.expiry!), nonce: BigInt(row.nonce!),
  };
}

/**
 * Checks that the live authorization's quote, the commitment and the persisted quote are the same signed quote.
 * Inputs: e - Review evidence. Returns: Whether every identity binds. Errors: None.
 */
function bindsQuote(e: RapydReviewEvidence): boolean {
  const q = e.quote;
  const live = e.liveQuote;
  try {
    return q.orderId === e.orderId && q.attempt === 1n && live.orderId === e.orderId && live.attempt === q.attempt &&
      hashQuote({ chainId: 296n, verifyingContract: e.vault }, live) === q.quoteDigest &&
      q.quoteDigest === e.commitmentQuoteDigest &&
      parseAddress(live.settler) === q.settler && parseAddress(e.commitmentSettler) === q.settler &&
      live.principalUsdc === q.principalUsdc && live.feeUsdc === q.feeUsdc &&
      live.amountInrPaise === q.amountInrPaise && live.expiry === q.expiry && live.nonce === q.nonce;
  } catch {
    return false;
  }
}

/**
 * Builds the immutable stage D review from bound evidence. It decides COVERED or REFUSED and the review
 * expiry: the earliest of the observation age limit, signed quote expiry, frozen provider deadline,
 * live authorization and cost configuration. A review that cannot leave the confirmation call budget
 * before that expiry is REFUSED as EXPIRED.
 * Inputs: e - Evidence from persisted rows and independent reads. Returns: Review with digest. Errors: None.
 */
export function buildRapydReview(e: RapydReviewEvidence): RapydReview {
  const config = e.costConfig;
  const configLive = config !== null && config.validUntil > e.reviewedAt;
  const floor = config?.marginFloorUsdc ?? null;
  const costs: RapydOperatingCosts | null = config === null || !configLive ? null : {
    networkUsdc: config.networkUsdc, treasuryUsdc: config.treasuryUsdc, expectedLossBps: config.expectedLossBps,
    usdcUsdHaircutBps: config.usdcUsdHaircutBps,
    // The stricter of the approved floor and the floor both parties signed.
    marginFloorUsdc: floor === null ? null : floor > e.signedMinMarginUsdc ? floor : e.signedMinMarginUsdc,
  };
  const expiries = [e.quote.expiry, e.providerDeadline, e.authorizationValidUntil,
    e.reference === null ? 0n : e.reference.observedAt + RAPYD_SANDBOX_LIMITS.rateAgeSeconds, config?.validUntil ?? 0n];
  const expiresAt = expiries.reduce((a, b) => a < b ? a : b);
  let outcome: RapydReviewStatus;
  let economics: RapydEconomics | null = null;
  if (!bindsQuote(e)) {
    outcome = { status: "REFUSED", reason: "BINDING" };
  } else if (e.reference === null) {
    outcome = { status: "REFUSED", reason: "STALE_REFERENCE" };
  } else {
    const result = reviewRapydEconomics({
      signed: { principalUsdc: e.quote.principalUsdc, feeUsdc: e.quote.feeUsdc, amountInrPaise: e.quote.amountInrPaise },
      feeSplit: e.feeSplit,
      terms: { senderUsdCents: BigInt(e.terms.senderUsdCents), feeUsdCents: BigInt(e.terms.feeUsdCents),
        debitUsdCents: BigInt(e.terms.debitUsdCents), recipientPaise: e.recipientPaise, recipientDeductionPaise: 0n },
      reference: e.reference, signedUsdcUsdFloorE8: e.signedUsdcUsdFloorE8, costs, now: e.reviewedAt,
    });
    economics = result.economics;
    outcome = result.status === "REFUSED" ? { status: "REFUSED", reason: result.reason }
      : expiresAt <= e.reviewedAt + RAPYD_CALL_SECONDS ? { status: "REFUSED", reason: "EXPIRED" }
        : { status: "COVERED", reason: null };
  }
  const record = {
    version: REVIEW_VERSION, vault: parseAddress(e.vault), merchantReference: e.merchantReference, payoutId: e.payoutId,
    orderId: e.orderId, quoteDigest: e.quote.quoteDigest, settler: e.quote.settler, authorizationDigest: e.authorizationDigest,
    signed: { principalUsdc: e.quote.principalUsdc, feeUsdc: e.quote.feeUsdc, amountInrPaise: e.quote.amountInrPaise,
      expiry: e.quote.expiry, usdcUsdFloorE8: e.signedUsdcUsdFloorE8, minMarginUsdc: e.signedMinMarginUsdc },
    feeSplit: e.feeSplit, recipientPaise: e.recipientPaise, terms: e.terms, termsDigest: e.termsDigest,
    providerDeadline: e.providerDeadline, authorizationValidUntil: e.authorizationValidUntil, reference: e.reference,
    costConfigHash: e.costConfigHash, costConfig: e.costConfig, reviewedAt: e.reviewedAt, expiresAt,
    status: outcome.status, reason: outcome.reason, economics,
  };
  const normalized = JSON.parse(canonical(record)) as Record<string, unknown>;
  return { ...outcome, digest: keccak256(toBytes(canonical(normalized))), record: normalized, economics, expiresAt };
}

/**
 * Persists a review once. COVERED and REFUSED reviews are both kept as evidence.
 * Inputs: db - Database. review - Built review. e - Its evidence. Returns: Nothing. Errors: Database failure.
 */
export async function persistRapydReview(db: Db, review: RapydReview, e: RapydReviewEvidence): Promise<void> {
  await db.query(
    "INSERT INTO rapyd_economics_reviews (review_digest, merchant_reference, payout_id, order_id, quote_digest, settler_address, " +
    "authorization_digest, terms_digest, cost_config_hash, status, reason, record, reviewed_at, expires_at) " +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (review_digest) DO NOTHING",
    [review.digest, e.merchantReference, e.payoutId, e.orderId, e.quote.quoteDigest, e.quote.settler,
      e.authorizationDigest, e.termsDigest, e.costConfigHash, review.status, review.reason, review.record,
      e.reviewedAt.toString(), review.expiresAt.toString()],
  );
}

/**
 * Reads a persisted review and rejects one whose stored record no longer hashes to its key.
 * Inputs: db - Database. digest - Review digest. Returns: Review fields or null. Errors: Database failure.
 */
export async function readRapydReview(db: Db, digest: Hex): Promise<StoredRapydReview | null> {
  if (!/^0x[0-9a-f]{64}$/.test(digest)) return null;
  const result = await db.query<{ record: Record<string, unknown>; merchant_reference: string; payout_id: string;
    order_id: string; quote_digest: string; cost_config_hash: string; status: string; reason: string | null;
    reviewed_at: string; expires_at: string }>(
    "SELECT record, merchant_reference, payout_id, order_id, quote_digest, cost_config_hash, status, reason, " +
    "reviewed_at::text, expires_at::text FROM rapyd_economics_reviews WHERE review_digest = $1",
    [digest],
  );
  const row = result.rows[0];
  if (row === undefined || keccak256(toBytes(canonical(row.record))) !== digest) return null;
  const r = row.record;
  const reference = r.reference as { source: RapydReviewReference["source"]; usdcUsdE8: string; observedAt: string } | null;
  if (r.merchantReference !== row.merchant_reference || r.payoutId !== row.payout_id || r.orderId !== row.order_id ||
      r.quoteDigest !== row.quote_digest || r.costConfigHash !== row.cost_config_hash || r.status !== row.status ||
      r.reason !== row.reason || r.reviewedAt !== row.reviewed_at || r.expiresAt !== row.expires_at ||
      typeof r.authorizationValidUntil !== "string" || !/^\d{1,20}$/.test(r.authorizationValidUntil)) return null;
  const status: RapydReviewStatus = row.status === "COVERED" && row.reason === null
    ? { status: "COVERED", reason: null } : { status: "REFUSED", reason: String(row.reason) };
  return {
    ...status, digest, merchantReference: row.merchant_reference, payoutId: row.payout_id,
    orderId: row.order_id as Bytes32, quoteDigest: row.quote_digest as Bytes32, costConfigHash: row.cost_config_hash as Hex,
    reference: reference === null ? null
      : { source: reference.source, usdcUsdE8: BigInt(reference.usdcUsdE8), observedAt: BigInt(reference.observedAt) },
    authorizationValidUntil: BigInt(r.authorizationValidUntil), reviewedAt: BigInt(row.reviewed_at), expiresAt: BigInt(row.expires_at),
  };
}
