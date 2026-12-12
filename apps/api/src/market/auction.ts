import { type Hex } from "viem";
import {
  type Order,
  type RiskPreference,
  SelectionMode,
  assertAdvisoryDecision,
  type DecisionReceipt,
} from "@payblo/shared";
import { type QuoteOffer } from "../agents/settler.ts";
import { type Eligibility } from "./policy.ts";

export const RiskProfile = {
  BEST_PRICE: "BEST_PRICE",
  BALANCED: "BALANCED",
  CONSERVATIVE: "CONSERVATIVE",
} as const;

export type RiskProfile = (typeof RiskProfile)[keyof typeof RiskProfile];

const PROFILE_MULTIPLIER_BPS: Record<RiskProfile, bigint> = {
  BEST_PRICE: 0n,
  BALANCED: 10_000n,
  CONSERVATIVE: 40_000n,
};

/** One observed failure and nineteen successes before any trusted sample arrives. 500 bps. */
export const PRIOR_FAILURES = 1n;
export const PRIOR_SAMPLES = 20n;

export type ObservationStatus = "SUCCESS" | "FINAL_FAILURE" | "PENDING" | "UNKNOWN";
export type ObservationOrigin = "OBSERVED" | "SYNTHETIC";

export type ReliabilityObservation = {
  status: ObservationStatus;
  origin: ObservationOrigin;
  /** Unix seconds the outcome was verified. Omitted rows carry full weight. */
  observedAt?: bigint;
};

/** A verified outcome loses half its weight for every full period of this length. */
export const RELIABILITY_HALF_LIFE_SECONDS = 14n * 86_400n;
const FULL_WEIGHT = 10_000n;

export type FailureEstimate = {
  failureBps: bigint;
  observedSamples: bigint;
};

export type ScoreBreakdown = {
  candidateId: string;
  amountInrPaise: bigint;
  riskPenaltyPaise: bigint;
  latencyPenaltyPaise: bigint;
  score: bigint;
  feeUsdc: bigint;
  trustedFailureBps: bigint;
};

export type RankedOffer = {
  offer: QuoteOffer;
  score: ScoreBreakdown;
};

export type RejectedOffer = {
  candidateId: string;
  reasons: readonly string[];
};

export type RankResult = {
  eligible: readonly RankedOffer[];
  rejected: readonly RejectedOffer[];
  selected: RankedOffer | null;
  summary: string;
};

/**
 * Maps a customer risk preference onto an auction profile.
 *
 * Inputs:
 *   preference - CONSERVATIVE, BALANCED, or AGGRESSIVE from the intent.
 *
 * Returns:
 *   The scoring profile. AGGRESSIVE uses BEST_PRICE.
 *
 * Errors: None.
 */
export function profileForPreference(preference: RiskPreference): RiskProfile {
  if (preference === "CONSERVATIVE") return RiskProfile.CONSERVATIVE;
  if (preference === "BALANCED") return RiskProfile.BALANCED;
  return RiskProfile.BEST_PRICE;
}

/**
 * Estimates a failure rate from trusted terminal observations, weighting recent ones more.
 *
 * Inputs:
 *   observations - Rows for one settler. SYNTHETIC rows are test inputs.
 *   PENDING and UNKNOWN are not confirmed failures and are not samples.
 *   now - Unix seconds. When given, a row with observedAt loses half its weight per full
 *   RELIABILITY_HALF_LIFE_SECONDS of age. Without it every row has full weight.
 *
 * Returns:
 *   failureBps - (weighted failures + 1) * 10_000 / (weighted samples + 20). With full weights this is
 *   (observed failures + 1) * 10_000 / (terminal samples + 20).
 *   observedSamples - Count of OBSERVED terminal rows. The prior is not included.
 *
 * Errors: None.
 */
export function estimateFailureBps(observations: readonly ReliabilityObservation[], now?: bigint): FailureEstimate {
  let failures = 0n;
  let samples = 0n;
  let count = 0n;
  for (const item of observations) {
    if (item.origin !== "OBSERVED") continue;
    if (item.status !== "SUCCESS" && item.status !== "FINAL_FAILURE") continue;
    const weight = recencyWeight(item.observedAt, now);
    count += 1n;
    samples += weight;
    if (item.status === "FINAL_FAILURE") failures += weight;
  }
  return {
    failureBps: (failures + PRIOR_FAILURES * FULL_WEIGHT) * 10_000n / (samples + PRIOR_SAMPLES * FULL_WEIGHT),
    observedSamples: count,
  };
}

/**
 * Weights one observation by age with integer halving, so the result is deterministic.
 *
 * Inputs:
 *   observedAt - Unix seconds the outcome was verified, if known.
 *   now - Unix seconds, if recency weighting is wanted.
 *
 * Returns:
 *   10_000 for full weight, halved per full half-life of age, down to zero after fourteen halvings.
 *   A future observedAt keeps full weight.
 *
 * Errors: None.
 */
function recencyWeight(observedAt: bigint | undefined, now: bigint | undefined): bigint {
  if (observedAt === undefined || now === undefined || now <= observedAt) return FULL_WEIGHT;
  const halvings = (now - observedAt) / RELIABILITY_HALF_LIFE_SECONDS;
  return halvings >= 14n ? 0n : FULL_WEIGHT >> halvings;
}

/**
 * Scores one eligible quote. The fee is not subtracted again; it already reduced principal and INR.
 *
 * Inputs:
 *   offer - Signed quote. The settler's quoted risk is not read.
 *   profile - BEST_PRICE, BALANCED, or CONSERVATIVE.
 *   latencyMs - Measured quote latency, or null when it was not measured.
 *   latencyPaisePerMs - Paise charged per millisecond. Zero ignores latency.
 *   trustedFailureBps - Coordinator estimate in basis points, from 0 to 10_000.
 *
 * Returns:
 *   Recipient paise, penalties, and score. BEST_PRICE uses the recipient amount alone.
 *   Score may be negative for the other profiles.
 *
 * Errors: None.
 */
export function scoreQuote(
  offer: QuoteOffer,
  profile: RiskProfile,
  latencyMs: bigint | null,
  latencyPaisePerMs: bigint,
  trustedFailureBps: bigint,
): ScoreBreakdown {
  const amount = offer.signed.quote.amountInrPaise;
  const failureBps = trustedFailureBps < 0n ? 0n : trustedFailureBps > 10_000n ? 10_000n : trustedFailureBps;
  const soft = profile !== RiskProfile.BEST_PRICE;
  const riskPenaltyPaise = soft ? amount * failureBps / 10_000n * PROFILE_MULTIPLIER_BPS[profile] / 10_000n : 0n;
  const latencyPenaltyPaise = !soft || latencyMs === null || latencyMs < 0n ? 0n : latencyMs * latencyPaisePerMs;
  return {
    candidateId: offer.candidateId,
    amountInrPaise: amount,
    riskPenaltyPaise,
    latencyPenaltyPaise,
    score: amount - riskPenaltyPaise - latencyPenaltyPaise,
    feeUsdc: offer.breakdown.feeUsdc,
    trustedFailureBps: failureBps,
  };
}

/**
 * Ranks eligible quotes and abstains when none remain.
 *
 * Inputs:
 *   checks - Offers paired with eligibility and a trusted failure rate.
 *   profile - Scoring profile.
 *   latencyPaisePerMs - Paise per millisecond. Tests pass zero. BEST_PRICE ignores it.
 *
 * Returns:
 *   Ranked eligible quotes, rejections, the winner or null, and a short summary.
 *
 * Errors: None.
 */
export function rankQuotes(
  checks: readonly {
    offer: QuoteOffer;
    eligibility: Eligibility;
    latencyMs: bigint | null;
    trustedFailureBps: bigint;
  }[],
  profile: RiskProfile,
  latencyPaisePerMs: bigint,
): RankResult {
  const rejected: RejectedOffer[] = [];
  const eligible: RankedOffer[] = [];
  for (const check of checks) {
    if (!check.eligibility.eligible) {
      rejected.push({ candidateId: check.offer.candidateId, reasons: check.eligibility.reasons });
      continue;
    }
    eligible.push({
      offer: check.offer,
      score: scoreQuote(check.offer, profile, check.latencyMs, latencyPaisePerMs, check.trustedFailureBps),
    });
  }
  eligible.sort(compareRanked);
  const selected = eligible[0] ?? null;
  const summary = selected
    ? `Selected ${selected.offer.candidateId} with score ${selected.score.score.toString(10)} paise.`
    : "No eligible quote.";
  return { eligible, rejected, selected, summary };
}

/**
 * Builds a shared decision receipt from a rank result. It does not execute anything.
 *
 * Inputs:
 *   order - Order being auctioned.
 *   rank - Eligible and rejected quotes.
 *   inputStateHash - Hash of the auction inputs. The fresh hash matches it at decision time.
 *   decidedAt - Unix time in seconds supplied by the caller.
 *   selection - Optional mode, selected id, confidence, latency, summary, and state hash.
 *   The hash is written to both receipt fields after fresh verification. A receipt is not an authorization.
 *
 * Returns:
 *   A DecisionReceipt. Abstention selects nothing. Any other mode names an eligible id.
 *
 * Errors:
 *   ProtocolError DECISION_REJECTED - If the receipt leaves the eligible set.
 */
export function decisionFromRank(
  order: Order,
  rank: RankResult,
  inputStateHash: Hex,
  decidedAt: bigint,
  selection?: {
    mode?: SelectionMode;
    selectedCandidateId?: string | null;
    confidenceBps?: bigint | null;
    modelLatencyMs?: bigint | null;
    summary?: string;
    stateHash?: Hex;
  },
): DecisionReceipt {
  const mode = selection?.mode ?? (rank.selected ? SelectionMode.DETERMINISTIC : SelectionMode.ABSTAINED);
  const stateHash = selection?.stateHash ?? inputStateHash;
  const receipt: DecisionReceipt = {
    decision: {
      candidates: rank.eligible.map((item) => ({ candidateId: item.offer.candidateId })),
      selectedCandidateId: mode === SelectionMode.ABSTAINED
        ? null
        : selection?.selectedCandidateId ?? rank.selected?.offer.candidateId ?? null,
      selectionMode: mode,
      confidenceBps: selection?.confidenceBps ?? null,
      summary: `${order.orderId} at ${decidedAt.toString(10)}: ${selection?.summary ?? rank.summary}`,
      inputStateHash: stateHash,
      modelLatencyMs: selection?.modelLatencyMs ?? null,
    },
    freshStateHash: stateHash,
  };
  assertAdvisoryDecision(receipt);
  return receipt;
}

/**
 * Orders two eligible quotes by score, then fee, settler, and candidate id.
 *
 * Inputs:
 *   left - First ranked quote.
 *   right - Second ranked quote.
 *
 * Returns:
 *   A negative number when left should rank first.
 *
 * Errors: None.
 */
export function compareRanked(left: RankedOffer, right: RankedOffer): number {
  if (left.score.score !== right.score.score) return left.score.score > right.score.score ? -1 : 1;
  if (left.score.feeUsdc !== right.score.feeUsdc) return left.score.feeUsdc < right.score.feeUsdc ? -1 : 1;
  const settler = left.offer.signed.quote.settler.localeCompare(right.offer.signed.quote.settler);
  if (settler !== 0) return settler;
  return left.offer.candidateId.localeCompare(right.offer.candidateId);
}
