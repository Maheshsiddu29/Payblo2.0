import type { Pool } from "pg";
import {
  type Address, type Bytes32, ProtocolCode, ProtocolError,
  amountToDecimalString, parseAddress,
} from "@payblo/shared";
import type { ApiCaller } from "./config.ts";
import { withTransaction } from "./db.ts";
import type { AuctionDecision } from "./agents/coordinator.ts";
import {
  PRIOR_FAILURES,
  PRIOR_SAMPLES,
  RELIABILITY_HALF_LIFE_SECONDS,
  type ReliabilityObservation,
  type RiskProfile,
  compareRanked,
  scoreQuote,
} from "./market/auction.ts";

const DAY = 86400n;
const RECENT_COUNT = 5;
const PRIOR_COUNT = 5;
const MIN_INCREASE_BPS = 500;
const MAX_OBSERVER_AGE_SECONDS = 120n;

export type MemoryPreference = "BEST_PRICE" | "BALANCED" | "CONSERVATIVE";

/** Closed payment-purpose set. UNKNOWN means the purpose was not established. */
export const PURPOSES = [
  "EDUCATION", "FAMILY_SUPPORT", "BUSINESS", "PAYROLL", "RENT_AND_BILLS", "PERSONAL_TRANSFER", "OTHER", "UNKNOWN",
] as const;
export type Purpose = (typeof PURPOSES)[number];
export type PurposeSource = "EXPLICIT" | "INFERRED" | "USER_CONFIRMED";
/** Purposes a preference may be saved for. ANY is the account-wide preference. */
export type PreferencePurpose = Exclude<Purpose, "UNKNOWN"> | "ANY";

/**
 * Checks a purpose code.
 *
 * Inputs:
 *   value - Candidate code.
 *
 * Returns:
 *   True for one of PURPOSES.
 *
 * Errors: None.
 */
export function isPurpose(value: unknown): value is Purpose {
  return typeof value === "string" && (PURPOSES as readonly string[]).includes(value);
}
export type MemoryScope = { chainId: bigint; vaultAddress: Address };

type HistoryRow = {
  settler_address: Address;
  status: "SUCCESS" | "FINAL_FAILURE";
  terminal_seconds: string;
  tx_hash: Bytes32;
  order_id: Bytes32;
  attempt_number: string;
  debit_usdc: string | null;
  purpose: Purpose | null;
  purpose_source: PurposeSource | null;
};

export type AgentHistory = {
  settlerAddress: Address;
  recent: { samples: number; failures: number; failureBps: number | null };
  earlier: { samples: number; failures: number; failureBps: number | null };
  recentFresh: boolean;
  trend: "WORSENING" | "NO_MATERIAL_INCREASE" | "INSUFFICIENT_EVIDENCE";
};

/**
 * Summarizes observed terminal attempts using the existing 1/20 Bayesian prior.
 * Inputs:
 *   rows - Terminal outcome records only, in latest-first order.
 * Returns:
 *   Sample count, final failures and smoothed rate in integer basis points.
 *   No samples produces null, not zero risk.
 * Errors: None.
 */
function failureEstimate(rows: readonly HistoryRow[]) {
  const failures = rows.filter((row) => row.status === "FINAL_FAILURE").length;
  return {
    samples: rows.length,
    failures,
    failureBps: rows.length === 0 ? null : Math.floor((failures + 1) * 10000 / (rows.length + 20)),
  };
}

/**
 * Compares the latest five terminal attempts to the preceding five. Equal
 * cohort sizes keep the smoothing prior comparable across windows.
 * Inputs:
 *   settlerAddress - Agent account being summarized.
 *   rows - One agent's verified attempts ordered by chain position, within 30 days.
 *   nowSeconds - Snapshot time; all five recent samples must be within seven days.
 * Returns:
 *   Evidence counts and explicit trend; no trend when either cohort is too small.
 * Errors: None.
 */
export function summarizeAgentHistory(
  settlerAddress: Address, rows: readonly HistoryRow[], nowSeconds: bigint,
): AgentHistory {
  const recentRows = rows.slice(0, RECENT_COUNT);
  const earlierRows = rows.slice(RECENT_COUNT, RECENT_COUNT + PRIOR_COUNT);
  const recent = failureEstimate(recentRows);
  const earlier = failureEstimate(earlierRows);
  const recentFresh = recent.samples === RECENT_COUNT &&
    recentRows.every((row) => BigInt(row.terminal_seconds) >= nowSeconds - 7n * DAY);
  const enough = recentFresh && earlier.samples === PRIOR_COUNT;
  return {
    settlerAddress,
    recent,
    earlier,
    recentFresh,
    trend: !enough ? "INSUFFICIENT_EVIDENCE" :
      recent.failureBps! - earlier.failureBps! >= MIN_INCREASE_BPS
        ? "WORSENING" : "NO_MATERIAL_INCREASE",
  };
}

/**
 * Formats a terminal observation without recipient details or invented INR.
 * Inputs:
 *   row - Outcome linked to its actual chain receipt and attempt.
 * Returns:
 *   JSON-safe, vault-attested payment outcome and actual emitted USDC debit.
 * Errors: None.
 */
function paymentSummary(row: HistoryRow) {
  return {
    orderId: row.order_id,
    attempt: row.attempt_number,
    settlerAddress: row.settler_address,
    status: row.status,
    terminalSeconds: row.terminal_seconds,
    transactionHash: row.tx_hash,
    settledDebitUsdc: row.debit_usdc,
    amountInrPaise: null, // Settled does not emit the recipient amount.
    evidence: "VAULT_ATTESTED" as const,
    purpose: row.purpose ?? null,
    purposeSource: row.purpose_source ?? null,
  };
}

/**
 * Derives an isolated context snapshot from durable, observed terminal outcomes.
 * No other customer's individual orders, raw recipients or lookup keys are returned.
 * Inputs:
 *   pool - Persistence database.
 *   caller - Authenticated owner and wallet.
 *   scope - Configured chain and vault, not client-supplied.
 *   nowSeconds - Snapshot time in unix seconds.
 *   recipientKey - Optional private keyed identifier for an exact recipient lookup.
 * Returns:
 *   Versioned user history and aggregate agent performance. Empty data stays empty.
 * Errors:
 *   ProtocolError - Invalid time or vault. Database errors propagate.
 */
export async function readPaymentContext(
  pool: Pool, caller: ApiCaller, scope: MemoryScope, nowSeconds: bigint,
  recipientKey: Bytes32 | null = null,
) {
  if (nowSeconds <= 0n) throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Invalid memory snapshot time");
  const chainId = amountToDecimalString(scope.chainId);
  const vault = parseAddress(scope.vaultAddress);
  const owner = parseAddress(caller.ownerAddress);
  const now = nowSeconds.toString();
  const since = (nowSeconds > 30n * DAY ? nowSeconds - 30n * DAY : 0n).toString();
  const args = [chainId, vault, caller.ownerId, owner, now, recipientKey];
  return withTransaction(pool, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // Join to the unique observed receipt, and restrict all personalized
    // reads to the authenticated owner id AND wallet.
    const own = `FROM attempt_outcomes a
      JOIN orders o ON o.order_id = a.order_id
      JOIN intents i ON i.intent_id = o.intent_id
      JOIN chain_receipts r ON r.chain_id = a.chain_id AND r.tx_hash = a.tx_hash AND r.log_index = a.log_index
      WHERE a.chain_id = $1 AND o.chain_id = $1 AND o.vault_address = $2
        AND i.owner_id = $3 AND i.owner_address = $4 AND o.owner_address = $4
        AND a.terminal_seconds <= $5 AND ($6::text IS NULL OR i.recipient_history_key = $6)
        AND r.order_id = a.order_id
        AND ((a.status = 'SUCCESS' AND r.kind = 'Settled')
          OR (a.status = 'FINAL_FAILURE' AND r.kind = 'FinalFailureRecorded'))`;
    const sort = "ORDER BY a.terminal_seconds DESC, r.block_number DESC, r.tx_index DESC, r.log_index DESC";
    const columns = "SELECT a.*, i.purpose, i.purpose_source";
    const history = await tx.query<HistoryRow>(`${columns} ${own} ${sort} LIMIT 20`, args);
    const last = await tx.query<HistoryRow>(`${columns} ${own} AND a.status = 'SUCCESS' ${sort} LIMIT 1`, args);
    const byPurpose = await tx.query<{ purpose: Purpose; status: "SUCCESS" | "FINAL_FAILURE"; total: string; last_seconds: string }>(
      `SELECT i.purpose, a.status, count(*)::text AS total, max(a.terminal_seconds)::text AS last_seconds
       ${own} AND i.purpose IS NOT NULL GROUP BY i.purpose, a.status`,
      args,
    );
    const count = await tx.query<{ successful: string }>(
      `SELECT count(*)::text AS successful ${own} AND a.status = 'SUCCESS' AND a.terminal_seconds >= $7`,
      [...args, since],
    );
    const pending = await tx.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM orders o JOIN intents i ON i.intent_id = o.intent_id
       WHERE o.chain_id = $1 AND o.vault_address = $2 AND i.owner_id = $3
         AND i.owner_address = $4 AND o.owner_address = $4
         AND ($5::text IS NULL OR i.recipient_history_key = $5)
         AND o.state IN ('PAYING', 'RECONCILING')`, [chainId, vault, caller.ownerId, owner, recipientKey],
    );
    const cursor = await tx.query<{ last_scanned_block: string; updated_at: Date }>(
      "SELECT last_scanned_block::text, updated_at FROM chain_cursors WHERE chain_id = $1 AND vault_address = $2",
      [chainId, vault],
    );
    const cursorRow = cursor.rows[0];
    const lastAdvanced = cursorRow === undefined ? null : BigInt(Math.floor(cursorRow.updated_at.getTime() / 1000));
    const observerFresh = lastAdvanced !== null && lastAdvanced <= nowSeconds + 5n &&
      nowSeconds - lastAdvanced <= MAX_OBSERVER_AGE_SECONDS;
    const preferences = await tx.query<{ risk_preference: MemoryPreference; purpose: PreferencePurpose }>(
      "SELECT risk_preference, purpose FROM payment_preferences WHERE owner_id = $1 AND owner_address = $2",
      [caller.ownerId, owner],
    );
    const purposePreferences: Partial<Record<PreferencePurpose, MemoryPreference>> = {};
    for (const row of preferences.rows) purposePreferences[row.purpose] = row.risk_preference;
    const purposes: Partial<Record<Purpose, { successful: number; failed: number; lastTerminalSeconds: string }>> = {};
    for (const row of byPurpose.rows) {
      const entry = purposes[row.purpose] ?? { successful: 0, failed: 0, lastTerminalSeconds: "0" };
      if (row.status === "SUCCESS") entry.successful += Number(row.total);
      else entry.failed += Number(row.total);
      if (BigInt(row.last_seconds) > BigInt(entry.lastTerminalSeconds)) entry.lastTerminalSeconds = row.last_seconds;
      purposes[row.purpose] = entry;
    }
    // Network-wide statistics are aggregates only, scoped to a single vault.
    // Never turn pending/unknown, synthetic auction state or legacy rows into samples.
    const observed = await tx.query<HistoryRow>(
      `WITH ranked AS (
        SELECT a.*, row_number() OVER (
          PARTITION BY a.settler_address ORDER BY a.terminal_seconds DESC,
          r.block_number DESC, r.tx_index DESC, r.log_index DESC) AS rank
        FROM attempt_outcomes a JOIN orders o ON o.order_id = a.order_id
        JOIN chain_receipts r ON r.chain_id = a.chain_id AND r.tx_hash = a.tx_hash AND r.log_index = a.log_index
        WHERE a.chain_id = $1 AND o.chain_id = $1 AND o.vault_address = $2
          AND a.terminal_seconds >= $3 AND a.terminal_seconds <= $4
          AND r.order_id = a.order_id
          AND ((a.status = 'SUCCESS' AND r.kind = 'Settled')
            OR (a.status = 'FINAL_FAILURE' AND r.kind = 'FinalFailureRecorded'))
      ) SELECT * FROM ranked WHERE rank <= $5 ORDER BY settler_address, rank`,
      [chainId, vault, since, now, RECENT_COUNT + PRIOR_COUNT],
    );
    const grouped = new Map<Address, HistoryRow[]>();
    for (const row of observed.rows) {
      const group = grouped.get(row.settler_address) ?? [];
      group.push(row);
      grouped.set(row.settler_address, group);
    }
    return {
      version: 1,
      source: "OBSERVED_VAULT_EVENTS" as const,
      independentFiatVerification: false,
      chainId,
      vaultAddress: vault,
      asOfSeconds: now,
      observer: {
        lastScannedBlock: cursorRow?.last_scanned_block ?? null,
        lastAdvancedAt: cursorRow?.updated_at.toISOString() ?? null,
        recentlyAdvanced: observerFresh,
      },
      explicitRiskPreference: purposePreferences.ANY ?? null,
      purposePreferences,
      purposes,
      scope: recipientKey === null ? "ACCOUNT" : "EXACT_RECIPIENT",
      lastSuccessfulPayment: last.rows[0] === undefined ? null : paymentSummary(last.rows[0]),
      recentOutcomes: history.rows.map(paymentSummary),
      successfulPayments30Days: count.rows[0]?.successful ?? "0",
      unresolvedPayments: pending.rows[0]?.total ?? "0",
      agents: [...grouped.entries()].map(([address, rows]) => summarizeAgentHistory(address, rows, nowSeconds)),
      coverage: "ONLY_TIMESTAMPED_OBSERVED_ATTEMPTS" as const,
    };
  });
}

export type PaymentContext = Awaited<ReturnType<typeof readPaymentContext>>;

/**
 * Advises on deterioration of a personally used settler, without authorizing
 * or selecting a quote. Only an already policy-eligible, current-auction
 * candidate may be proposed as an alternative.
 * Inputs:
 *   context - Fresh, server-derived memory snapshot.
 *   eligibleAddresses - Settlers admitted by the current deterministic policy.
 * Returns:
 *   Evidence-backed warning and alternative, or an explicit no-advice result.
 * Errors:
 *   ProtocolError - Malformed candidate address.
 */
export function analyzeRememberedSettler(context: PaymentContext, eligibleAddresses: readonly Address[]) {
  const used = context.lastSuccessfulPayment?.settlerAddress;
  if (used === undefined) return { disposition: "NO_PAYMENT_HISTORY" as const };
  if (!context.observer.recentlyAdvanced) {
    return { disposition: "STALE_OBSERVATION" as const, previouslyUsed: used };
  }
  const previous = context.agents.find((agent) => agent.settlerAddress === used);
  if (previous === undefined || previous.trend === "INSUFFICIENT_EVIDENCE") {
    return { disposition: "INSUFFICIENT_EVIDENCE" as const, previouslyUsed: used };
  }
  if (previous.trend !== "WORSENING") return { disposition: "NO_MATERIAL_INCREASE" as const, previous };
  const eligible = new Set(eligibleAddresses.map((address) => parseAddress(address)));
  const alternatives = context.agents.filter((agent) => agent.settlerAddress !== used &&
    eligible.has(agent.settlerAddress) && agent.recentFresh && agent.recent.failureBps! < previous.recent.failureBps!);
  alternatives.sort((a, b) => a.recent.failureBps! - b.recent.failureBps! ||
    (a.settlerAddress < b.settlerAddress ? -1 : a.settlerAddress > b.settlerAddress ? 1 : 0));
  const alternative = alternatives[0];
  return alternative === undefined
    ? { disposition: "WORSENING_NO_VERIFIED_ALTERNATIVE" as const, previous }
    : { disposition: "SUGGEST_ELIGIBLE_ALTERNATIVE" as const, previous, alternative };
}

/**
 * Records or forgets an explicitly requested risk preference.
 * Inputs:
 *   pool - Persistence database.
 *   caller - Authenticated owner and wallet.
 *   preference - Exact preference enum, or null to forget it.
 *   purpose - ANY for the account-wide preference, or one purpose other than UNKNOWN.
 * Returns:
 *   The saved preference; no payment or spending permission is created.
 * Errors:
 *   ProtocolError - Unsupported preference or purpose. Database errors propagate.
 */
export async function saveMemoryPreference(pool: Pool, caller: ApiCaller, preference: unknown, purpose: unknown = "ANY") {
  const owner = parseAddress(caller.ownerAddress);
  if (purpose !== "ANY" && (!isPurpose(purpose) || purpose === "UNKNOWN")) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Unsupported preference purpose");
  }
  if (preference === null) {
    await pool.query(
      "DELETE FROM payment_preferences WHERE owner_id = $1 AND owner_address = $2 AND purpose = $3",
      [caller.ownerId, owner, purpose],
    );
    return null;
  }
  if (preference !== "BEST_PRICE" && preference !== "BALANCED" && preference !== "CONSERVATIVE") {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Unsupported memory preference");
  }
  await pool.query(`INSERT INTO payment_preferences (owner_id, owner_address, risk_preference, purpose)
    VALUES ($1,$2,$3,$4) ON CONFLICT (owner_id, owner_address, purpose) DO UPDATE
    SET risk_preference = EXCLUDED.risk_preference, updated_at = now()`, [caller.ownerId, owner, preference, purpose]);
  return preference;
}

/**
 * Flags an unusually large proposed debit compared to verified successful
 * payments to the exact same recipient. It never changes a payment amount.
 * Inputs:
 *   context - Server-derived exact-recipient snapshot for the same vault/token.
 *   proposedDebitUsdc - Proposed native-unit debit, not an INR amount.
 * Returns:
 *   Advisory flag and median, or insufficient evidence. No authorization.
 * Errors:
 *   ProtocolError - Invalid amount.
 */
export function assessPaymentAmount(context: PaymentContext, proposedDebitUsdc: bigint) {
  amountToDecimalString(proposedDebitUsdc);
  if (context.scope !== "EXACT_RECIPIENT") return { disposition: "INSUFFICIENT_EVIDENCE" as const };
  const successful = context.recentOutcomes
    .filter((row) => row.status === "SUCCESS" && row.settledDebitUsdc !== null &&
      BigInt(row.terminalSeconds) >= BigInt(context.asOfSeconds) - 30n * DAY)
    .map((row) => BigInt(row.settledDebitUsdc!))
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (successful.length < 3) return { disposition: "INSUFFICIENT_EVIDENCE" as const };
  const median = successful[Math.floor(successful.length / 2)]!;
  if (median === 0n) return { disposition: "INSUFFICIENT_EVIDENCE" as const };
  return {
    disposition: proposedDebitUsdc >= 10n * median ? "UNUSUALLY_LARGE" as const : "NO_LARGE_AMOUNT_FLAG" as const,
    samples: successful.length,
    typicalDebitUsdc: median.toString(),
    proposedDebitUsdc: proposedDebitUsdc.toString(),
  };
}

/**
 * Produces a factual, speakable recommendation directly from the evidence.
 * Inputs:
 *   advice - Result of analyzeRememberedSettler on the current eligible set.
 *   verifiedNames - Optional ENS display names already verified by AI-06.
 * Returns:
 *   Plain-text summary, with no generated performance claims or payment promise.
 * Errors: None.
 */
export function memoryAdviceText(
  advice: ReturnType<typeof analyzeRememberedSettler>,
  verifiedNames: ReadonlyMap<Address, string> = new Map(),
): string {
  if (advice.disposition === "NO_PAYMENT_HISTORY") return "I do not have a verified previous settlement for you yet.";
  if (advice.disposition === "STALE_OBSERVATION") return "I cannot make a current recommendation because settlement observations are stale.";
  if (advice.disposition === "INSUFFICIENT_EVIDENCE") return "I remember a previous vault-attested settlement, but there are too few recent verified attempts to judge a change in reliability.";
  if (advice.disposition === "NO_MATERIAL_INCREASE") return "I remember your previous vault-attested settlement. The observed failure estimate has not materially increased under our comparison policy.";
  const previous = advice.previous;
  const priorName = verifiedNames.get(previous.settlerAddress) ?? previous.settlerAddress;
  const evidence = `The vault recorded a successful settlement with ${priorName} for you before. ` +
    `Its latest ${previous.recent.samples} terminal attempts include ${previous.recent.failures} final failures, compared with ${previous.earlier.failures} in the preceding ${previous.earlier.samples}. `;
  if (advice.disposition === "WORSENING_NO_VERIFIED_ALTERNATIVE") {
    return evidence + "I found no eligible alternative with enough recent evidence and a lower estimated failure rate.";
  }
  const alternative = advice.alternative;
  const name = verifiedNames.get(alternative.settlerAddress) ?? alternative.settlerAddress;
  return evidence + `${name} has ${alternative.recent.failures} final failures in its latest ${alternative.recent.samples} terminal attempts. ` +
    "I suggest comparing its current quote as a reliability alternative. Eligibility, price and your authorization still decide the payment.";
}

/** Fewer terminal observations than this per compared settler is too little for a reliable comparison. */
export const MIN_COMPARISON_SAMPLES = 10;
/** Older observations weigh nothing after fourteen half-lives, so they are not read. */
const EVIDENCE_WINDOW_SECONDS = 14n * RELIABILITY_HALF_LIFE_SECONDS;
const PRIOR_FAILURE_BPS = PRIOR_FAILURES * 10_000n / PRIOR_SAMPLES;

/** Verified evidence about one settler. Pending and unknown attempts are counted, never sampled. */
export type SettlerEvidence = {
  observations: ReliabilityObservation[];
  terminalSamples: number;
  pending: number;
  unknown: number;
};

/** Facts about one candidate that JEV may read. No address, owner or recipient. */
export type CandidateHistory = {
  recentSamples: number;
  recentFailures: number;
  earlierSamples: number;
  earlierFailures: number;
  trend: AgentHistory["trend"];
  terminalSamples: number;
  unresolved: number;
};

/** Payment facts JEV may read. No recipient, amount history or lookup key. */
export type PaymentModelContext = {
  savedPreference: MemoryPreference | null;
  purpose: Purpose;
  purposePreference: MemoryPreference | null;
  recipient: RecipientPattern["disposition"];
  amount: ReturnType<typeof assessPaymentAmount>["disposition"];
};

export type RecipientPattern = {
  disposition: "RECURRING" | "PREVIOUSLY_PAID" | "NO_RECIPIENT_HISTORY" | "NOT_RECIPIENT_SCOPED";
  successfulPayments: number;
  medianIntervalDays: number | null;
};

export type QuoteComparison = {
  candidateId: string;
  settlerAddress: Address;
  eligible: true;
  recipientDeltaPaise: bigint;
  feeDeltaUsdc: bigint;
  debitDeltaUsdc: bigint;
  failureDeltaBps: bigint;
  reasons: string[];
};

export type RejectedComparison = {
  candidateId: string;
  eligible: false;
  reasons: string[];
};

export type RecommendationExplanation = {
  selectedCandidateId: string | null;
  selectedSettler: Address | null;
  selectionMode: AuctionDecision["selectionMode"];
  reasons: string[];
  alternatives: (QuoteComparison | RejectedComparison)[];
  reliabilityChanges: { settlerAddress: Address; trend: AgentHistory["trend"]; recent: AgentHistory["recent"]; earlier: AgentHistory["earlier"] }[];
  history: "CHANGED_RECOMMENDATION" | "CONSIDERED_NO_CHANGE" | "NOT_USED_BY_PROFILE" | "NO_VERIFIED_HISTORY";
  evidence: "SUFFICIENT" | "INSUFFICIENT" | "SINGLE_CANDIDATE" | "NO_CANDIDATE";
  settlementLatency: "NOT_MEASURED";
  authorizes: false;
};

/**
 * Reads verified terminal outcomes and unresolved attempts for settlers in one vault.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   scope - Chain and vault the auction settles through.
 *   settlers - Settler accounts that quoted. Case is ignored.
 *   nowSeconds - Snapshot time in Unix seconds. Outcomes after it are ignored.
 *
 * Returns:
 *   Per lowercase settler: OBSERVED observations with the terminal block time, for runAuction's
 *   recency-weighted estimate; the terminal sample count; and PAYING (pending) and RECONCILING
 *   (unknown) orders. Only outcomes whose receipt kind matches their status are read.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an account or the vault is not 20 bytes.
 *   DatabaseError - If the database is unavailable.
 */
export async function readSettlerEvidence(
  pool: Pool,
  scope: MemoryScope,
  settlers: readonly Address[],
  nowSeconds: bigint,
): Promise<Map<Address, SettlerEvidence>> {
  const chainId = amountToDecimalString(scope.chainId);
  const vault = parseAddress(scope.vaultAddress);
  const accounts = [...new Set(settlers.map((item) => parseAddress(item)))];
  const since = nowSeconds > EVIDENCE_WINDOW_SECONDS ? nowSeconds - EVIDENCE_WINDOW_SECONDS : 0n;
  const evidence = new Map<Address, SettlerEvidence>(
    accounts.map((account) => [account, { observations: [], terminalSamples: 0, pending: 0, unknown: 0 }]),
  );
  return withTransaction(pool, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const outcomes = await tx.query<{ settler_address: Address; status: "SUCCESS" | "FINAL_FAILURE"; terminal_seconds: string }>(
      `SELECT a.settler_address, a.status, a.terminal_seconds::text AS terminal_seconds
         FROM attempt_outcomes a
         JOIN orders o ON o.order_id = a.order_id
         JOIN chain_receipts r ON r.chain_id = a.chain_id AND r.tx_hash = a.tx_hash AND r.log_index = a.log_index
        WHERE a.chain_id = $1 AND o.chain_id = $1 AND o.vault_address = $2
          AND a.settler_address = ANY($3) AND r.order_id = a.order_id
          AND a.terminal_seconds >= $4 AND a.terminal_seconds <= $5
          AND ((a.status = 'SUCCESS' AND r.kind = 'Settled')
            OR (a.status = 'FINAL_FAILURE' AND r.kind = 'FinalFailureRecorded'))
        ORDER BY a.settler_address, a.terminal_seconds DESC, r.block_number DESC, r.tx_index DESC, r.log_index DESC`,
      [chainId, vault, accounts, since.toString(), nowSeconds.toString()],
    );
    for (const row of outcomes.rows) {
      const entry = evidence.get(row.settler_address);
      if (entry === undefined) continue;
      entry.observations.push({ status: row.status, origin: "OBSERVED", observedAt: BigInt(row.terminal_seconds) });
      entry.terminalSamples += 1;
    }
    const open = await tx.query<{ settler_address: Address; state: string; total: string }>(
      `SELECT settler_address, state, count(*)::text AS total FROM orders
        WHERE chain_id = $1 AND vault_address = $2 AND settler_address = ANY($3)
          AND state IN ('PAYING', 'RECONCILING')
        GROUP BY settler_address, state`,
      [chainId, vault, accounts],
    );
    for (const row of open.rows) {
      const entry = evidence.get(row.settler_address);
      if (entry === undefined) continue;
      if (row.state === "PAYING") entry.pending = Number(row.total);
      else entry.unknown = Number(row.total);
    }
    return evidence;
  });
}

/**
 * Describes the payment pattern with one exact recipient from a recipient-scoped context.
 *
 * Inputs:
 *   context - Result of readPaymentContext with a recipient key.
 *
 * Returns:
 *   RECURRING for at least three verified successes whose median interval is at least a day and
 *   whose intervals stay within half of that median; PREVIOUSLY_PAID for any verified success; NO_RECIPIENT_HISTORY otherwise; and
 *   NOT_RECIPIENT_SCOPED for an account-wide context. A pattern never authorizes a payment.
 *
 * Errors: None.
 */
export function assessRecipient(context: PaymentContext): RecipientPattern {
  if (context.scope !== "EXACT_RECIPIENT") {
    return { disposition: "NOT_RECIPIENT_SCOPED", successfulPayments: 0, medianIntervalDays: null };
  }
  const times = context.recentOutcomes
    .filter((row) => row.status === "SUCCESS")
    .map((row) => BigInt(row.terminalSeconds))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (times.length === 0) return { disposition: "NO_RECIPIENT_HISTORY", successfulPayments: 0, medianIntervalDays: null };
  const gaps = times.slice(1).map((time, index) => time - (times[index] ?? time)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const median = gaps.length === 0 ? null : gaps[Math.floor((gaps.length - 1) / 2)] ?? null;
  const regular = median !== null && median >= DAY && gaps.every((gap) => (gap > median ? gap - median : median - gap) * 2n <= median);
  return {
    disposition: times.length >= 3 && regular ? "RECURRING" : "PREVIOUSLY_PAID",
    successfulPayments: times.length,
    medianIntervalDays: median === null ? null : Number(median / DAY),
  };
}

/**
 * Builds the minimized payment facts sent to JEV.
 *
 * Inputs:
 *   context - Recipient-scoped payment context, or null when none was read.
 *   proposedDebitUsdc - Proposed debit, for the large-amount flag.
 *   purpose - Purpose of this payment, UNKNOWN when not established.
 *
 * Returns:
 *   Saved account preference, purpose, the preference saved for that purpose, recipient pattern
 *   and amount flag codes only.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If the debit is negative.
 */
export function paymentModelContext(
  context: PaymentContext | null,
  proposedDebitUsdc: bigint,
  purpose: Purpose = "UNKNOWN",
): PaymentModelContext {
  if (context === null) {
    amountToDecimalString(proposedDebitUsdc);
    return { savedPreference: null, purpose, purposePreference: null, recipient: "NOT_RECIPIENT_SCOPED", amount: "INSUFFICIENT_EVIDENCE" };
  }
  return {
    savedPreference: context.explicitRiskPreference,
    purpose,
    purposePreference: purpose === "UNKNOWN" ? null : context.purposePreferences[purpose] ?? null,
    recipient: assessRecipient(context).disposition,
    amount: assessPaymentAmount(context, proposedDebitUsdc).disposition,
  };
}

/**
 * Reduces one settler's memory to the facts JEV may read.
 *
 * Inputs:
 *   agent - Trend summary from readPaymentContext, if any.
 *   evidence - Terminal and unresolved counts from readSettlerEvidence, if any.
 *
 * Returns:
 *   Recent and earlier counts, trend, terminal samples and unresolved attempts.
 *
 * Errors: None.
 */
export function candidateHistory(agent: AgentHistory | undefined, evidence: SettlerEvidence | undefined): CandidateHistory {
  return {
    recentSamples: agent?.recent.samples ?? 0,
    recentFailures: agent?.recent.failures ?? 0,
    earlierSamples: agent?.earlier.samples ?? 0,
    earlierFailures: agent?.earlier.failures ?? 0,
    trend: agent?.trend ?? "INSUFFICIENT_EVIDENCE",
    terminalSamples: evidence?.terminalSamples ?? 0,
    unresolved: (evidence?.pending ?? 0) + (evidence?.unknown ?? 0),
  };
}

/**
 * Explains an auction decision from its own scores and verified memory. It changes nothing.
 *
 * Inputs:
 *   decision - Verified auction result.
 *   profile - Profile the auction ranked with.
 *   memory.agents - Trend summaries keyed by lowercase settler, from readPaymentContext.
 *   memory.evidence - Evidence keyed by lowercase settler, from readSettlerEvidence.
 *   memory.savedPreference - The owner's explicit saved preference, reported and never applied.
 *
 * Returns:
 *   Why the selection won; for every other quote, how much more or less the recipient gets, the fee
 *   and debit difference, and the failure-estimate difference; ineligible quotes with policy codes;
 *   reliability trends; whether verified history changed the deterministic winner (re-ranked with the
 *   prior alone); and whether the evidence supports the comparison. Settlement latency is not measured.
 *
 * Errors: None.
 */
export function explainRecommendation(
  decision: AuctionDecision,
  profile: RiskProfile,
  memory: {
    agents?: ReadonlyMap<Address, AgentHistory>;
    evidence?: ReadonlyMap<Address, SettlerEvidence>;
    savedPreference?: MemoryPreference | null;
  } = {},
): RecommendationExplanation {
  const eligible = decision.rank.eligible;
  const settlerOf = (item: (typeof eligible)[number]) => parseAddress(item.offer.signed.quote.settler);
  const samplesOf = (address: Address) => memory.evidence?.get(address)?.terminalSamples ?? 0;
  const selected = eligible.find((item) => item.offer.candidateId === decision.selectedCandidateId) ?? null;
  const bestAmount = eligible.reduce((max, item) => (item.score.amountInrPaise > max ? item.score.amountInrPaise : max), 0n);
  const reasons: string[] = [];
  if (selected === null) {
    reasons.push(decision.summary);
  } else {
    const address = settlerOf(selected);
    const evidence = memory.evidence?.get(address);
    if (decision.selectionMode === "JEV_ASSISTED") reasons.push("JEV chose it from the eligible quotes, and fresh verification passed.");
    else if (decision.selectionMode === "FALLBACK") reasons.push(`Deterministic choice because the model was not used (${decision.fallbackReason ?? "fallback"}).`);
    else reasons.push(`Highest score under the ${profile} profile.`);
    reasons.push(selected.score.amountInrPaise >= bestAmount
      ? `It gives the recipient the most: ${selected.score.amountInrPaise.toString(10)} paise for a fee of ${selected.score.feeUsdc.toString(10)} units.`
      : `It gives the recipient ${(bestAmount - selected.score.amountInrPaise).toString(10)} paise less than the best quote, in exchange for a lower estimated failure rate.`);
    reasons.push(samplesOf(address) === 0
      ? `No verified settlements in this vault, so its failure estimate is the ${PRIOR_FAILURE_BPS.toString(10)} bps prior.`
      : `Estimated failure ${selected.score.trustedFailureBps.toString(10)} bps from ${samplesOf(address)} vault-attested terminal attempts, recent ones weighted more.`);
    if (evidence !== undefined && evidence.pending + evidence.unknown > 0) {
      reasons.push(`${evidence.pending} pending and ${evidence.unknown} unknown attempts are not counted as successes or failures.`);
    }
    if (selected.score.latencyPenaltyPaise > 0n) {
      reasons.push(`Quote response latency cost ${selected.score.latencyPenaltyPaise.toString(10)} paise of score.`);
    }
  }
  if (memory.savedPreference) {
    reasons.push(`Your saved preference ${memory.savedPreference} is shown for context; ranking used this intent's own risk preference.`);
  }

  const alternatives: (QuoteComparison | RejectedComparison)[] = eligible.filter((item) => item !== selected).map((item) => {
    const address = settlerOf(item);
    const recipientDeltaPaise = selected ? item.score.amountInrPaise - selected.score.amountInrPaise : 0n;
    const feeDeltaUsdc = selected ? item.score.feeUsdc - selected.score.feeUsdc : 0n;
    const debitDeltaUsdc = selected
      ? item.offer.signed.quote.principalUsdc + item.offer.signed.quote.feeUsdc
        - selected.offer.signed.quote.principalUsdc - selected.offer.signed.quote.feeUsdc
      : 0n;
    const failureDeltaBps = selected ? item.score.trustedFailureBps - selected.score.trustedFailureBps : 0n;
    const why: string[] = [];
    if (!selected) why.push("No quote was selected.");
    if (recipientDeltaPaise < 0n) why.push(`Recipient would get ${(-recipientDeltaPaise).toString(10)} paise less.`);
    if (recipientDeltaPaise > 0n) {
      why.push(decision.selectionMode === "JEV_ASSISTED"
        ? `Recipient would get ${recipientDeltaPaise.toString(10)} paise more, but JEV preferred the selected quote.`
        : `Recipient would get ${recipientDeltaPaise.toString(10)} paise more, but its score was lower after the reliability and latency penalties.`);
    }
    if (feeDeltaUsdc > 0n) why.push(`Fee is ${feeDeltaUsdc.toString(10)} units higher.`);
    if (failureDeltaBps > 0n) why.push(`Estimated failure is ${failureDeltaBps.toString(10)} bps higher.`);
    if (memory.agents?.get(address)?.trend === "WORSENING") why.push("Its recent final failures increased materially.");
    if (samplesOf(address) < MIN_COMPARISON_SAMPLES) why.push(`Only ${samplesOf(address)} verified terminal attempts.`);
    if (why.length === 0) why.push("Equal score; lost the deterministic tie-break on fee, settler, then candidate id.");
    return { candidateId: item.offer.candidateId, settlerAddress: address, eligible: true as const, recipientDeltaPaise, feeDeltaUsdc, debitDeltaUsdc, failureDeltaBps, reasons: why };
  });
  for (const item of decision.rank.rejected) {
    alternatives.push({ candidateId: item.candidateId, eligible: false, reasons: [`Not eligible: ${item.reasons.join(", ")}.`] });
  }

  const reliabilityChanges = eligible.flatMap((item) => {
    const agent = memory.agents?.get(settlerOf(item));
    return agent === undefined ? [] : [{ settlerAddress: agent.settlerAddress, trend: agent.trend, recent: agent.recent, earlier: agent.earlier }];
  });
  let history: RecommendationExplanation["history"] = "NO_VERIFIED_HISTORY";
  if (profile === "BEST_PRICE") {
    history = "NOT_USED_BY_PROFILE";
  } else if (eligible.some((item) => samplesOf(settlerOf(item)) > 0)) {
    const priorOnly = eligible.map((item) => {
      const base = scoreQuote(item.offer, profile, null, 0n, PRIOR_FAILURE_BPS);
      return { offer: item.offer, score: { ...base, score: base.score - item.score.latencyPenaltyPaise } };
    }).sort(compareRanked);
    history = priorOnly[0]?.offer.candidateId === decision.rank.selected?.offer.candidateId
      ? "CONSIDERED_NO_CHANGE"
      : "CHANGED_RECOMMENDATION";
  }
  const top = selected ?? eligible[0];
  const runnerUp = eligible.find((item) => item !== top);
  const evidence: RecommendationExplanation["evidence"] = eligible.length === 0
    ? "NO_CANDIDATE"
    : eligible.length === 1
      ? "SINGLE_CANDIDATE"
      : [top, runnerUp].every((item) => item !== undefined && samplesOf(settlerOf(item)) >= MIN_COMPARISON_SAMPLES)
        ? "SUFFICIENT"
        : "INSUFFICIENT";
  return {
    selectedCandidateId: decision.selectedCandidateId,
    selectedSettler: selected ? settlerOf(selected) : null,
    selectionMode: decision.selectionMode,
    reasons,
    alternatives,
    reliabilityChanges,
    history,
    evidence,
    settlementLatency: "NOT_MEASURED",
    authorizes: false,
  };
}

/**
 * Turns an explanation into deterministic sentences for the conversational interface.
 *
 * Inputs:
 *   explanation - Result of explainRecommendation.
 *   verifiedNames - ENS names by lowercase settler, supplied only after the identity gate verified them.
 *
 * Returns:
 *   Plain text. It names no recipient and does not claim fiat delivery or a guarantee.
 *
 * Errors: None.
 */
export function explanationText(
  explanation: RecommendationExplanation,
  verifiedNames: ReadonlyMap<Address, string> = new Map(),
): string {
  const name = (address: Address) => verifiedNames.get(address) ?? address;
  const lines: string[] = [];
  lines.push(explanation.selectedSettler === null
    ? "I am not recommending any quote."
    : `I recommend ${name(explanation.selectedSettler)}.`);
  lines.push(...explanation.reasons);
  for (const item of explanation.alternatives) {
    const label = item.eligible ? name(item.settlerAddress) : item.candidateId;
    lines.push(`${label}: ${item.reasons.join(" ")}`);
  }
  for (const change of explanation.reliabilityChanges) {
    if (change.trend === "WORSENING") {
      lines.push(`${name(change.settlerAddress)} had ${change.recent.failures} final failures in its latest ${change.recent.samples} attempts, compared with ${change.earlier.failures} in the ${change.earlier.samples} before.`);
    }
  }
  if (explanation.history === "CHANGED_RECOMMENDATION") lines.push("Verified settlement history changed which quote ranked first.");
  if (explanation.history === "CONSIDERED_NO_CHANGE") lines.push("Verified settlement history was considered and did not change the ranking.");
  if (explanation.history === "NO_VERIFIED_HISTORY") lines.push("No verified settlement history was available, so reliability uses the prior only.");
  if (explanation.evidence === "INSUFFICIENT") lines.push(`There is not enough verified history to compare reliability reliably; each compared agent needs ${MIN_COMPARISON_SAMPLES} terminal attempts.`);
  lines.push("Settlement time is not measured yet. Eligibility, price and your authorization still decide the payment.");
  return lines.join(" ");
}
