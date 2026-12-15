import { COMPUTE_BUDGET_PROGRAM, SPL_TOKEN_PROGRAM } from "./network.ts";
import { FundingRoute } from "./quote.ts";

/**
 * Payblo fee-payer policy: the deterministic checks that decide whether
 * Payblo's dedicated fee payer may sign a transaction. The server decodes the
 * transaction and fills SponsorRequest from the decoded message; this module
 * holds the rules so they are testable without a network.
 *
 * Initial scope: only direct settlement-asset (USDC) transfers to a
 * recipient token account that already exists. No account creation, no
 * conversions, no other programs.
 */

/** Base fee per required signature, in lamports. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/** Programs a Payblo-paid transaction may invoke. No Associated Token program: no account creation. */
export const SPONSOR_ALLOWED_PROGRAMS: readonly string[] = [COMPUTE_BUDGET_PROGRAM, SPL_TOKEN_PROGRAM];

/** Per-cluster limits from server configuration. */
export type SponsorLimits = {
  maxFeeLamportsPerTransaction: bigint;
  maxComputeUnitLimit: number;
  maxComputeUnitPriceMicroLamports: bigint;
  maxSponsoredPerWalletPerHour: number;
  maxSponsoredPerWalletPerDay: number;
};

/** Facts about one decoded transaction and its context. */
export type SponsorRequest = {
  route: FundingRoute;
  /** Mint the customer is debited in. */
  debitMint: string;
  /** Settlement asset of the cluster, e.g. USDC. */
  settlementMint: string;
  /** Required signatures in the message header. */
  signatureCount: number;
  /** Whether the first account key is this cluster's Payblo fee payer. */
  feePayerIsPayblo: boolean;
  /** Distinct program ids invoked, including through lookup tables. */
  programIds: readonly string[];
  /** Number of instructions. A direct payment has at most three. */
  instructionCount: number;
  /** True when the fee payer is writable or a signer anywhere except as fee payer. */
  feePayerUsedElsewhere: boolean;
  /** Whether the message uses address lookup tables. */
  usesLookupTables: boolean;
  /** True when the recipient token account already exists at prepare time. */
  recipientTokenAccountExists: boolean;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  /**
   * Payblo-paid transactions by this wallet on this cluster in the last hour
   * and day, failures counted twice. Read after taking the per-wallet lock in
   * the same database transaction that writes the reservation, so two
   * concurrent submissions cannot both pass the cap.
   */
  walletSponsoredLastHour: number;
  walletSponsoredLastDay: number;
  budget: { limitLamports: bigint; reservedLamports: bigint; spentLamports: bigint; disabled: boolean };
};

export const SponsorRejection = {
  ROUTE_NOT_SPONSORED: "ROUTE_NOT_SPONSORED",
  ASSET_NOT_SPONSORED: "ASSET_NOT_SPONSORED",
  FEE_PAYER_NOT_PAYBLO: "FEE_PAYER_NOT_PAYBLO",
  UNEXPECTED_SIGNERS: "UNEXPECTED_SIGNERS",
  PROGRAM_NOT_ALLOWED: "PROGRAM_NOT_ALLOWED",
  TOO_MANY_INSTRUCTIONS: "TOO_MANY_INSTRUCTIONS",
  FEE_PAYER_MISUSED: "FEE_PAYER_MISUSED",
  LOOKUP_TABLES_NOT_ALLOWED: "LOOKUP_TABLES_NOT_ALLOWED",
  RECIPIENT_ACCOUNT_MISSING: "RECIPIENT_ACCOUNT_MISSING",
  COMPUTE_LIMIT_EXCEEDED: "COMPUTE_LIMIT_EXCEEDED",
  PRIORITY_PRICE_EXCEEDED: "PRIORITY_PRICE_EXCEEDED",
  FEE_CAP_EXCEEDED: "FEE_CAP_EXCEEDED",
  WALLET_HOURLY_CAP: "WALLET_HOURLY_CAP",
  WALLET_DAILY_CAP: "WALLET_DAILY_CAP",
  SPONSOR_DISABLED: "SPONSOR_DISABLED",
  DAILY_BUDGET_EXHAUSTED: "DAILY_BUDGET_EXHAUSTED",
} as const;
export type SponsorRejection = (typeof SponsorRejection)[keyof typeof SponsorRejection];

export type SponsorDecision =
  | { eligible: true; reserveLamports: bigint }
  | { eligible: false; reason: SponsorRejection };

/**
 * Order of operations for a Payblo-paid transaction. Each step must pass
 * before the next runs; any failure stops with nothing broadcast.
 */
export const SPONSORED_SIGNING_STEPS = [
  "BUILD_AND_VALIDATE",
  "SIMULATE_UNSIGNED",
  "CUSTOMER_SIGNS_IN_WALLET",
  "VERIFY_MESSAGE_AND_CUSTOMER_SIGNATURE",
  "RECHECK_POLICY_VALIDITY_AND_RESERVATION",
  "SIMULATE_WITH_FEE_PAYER_SIGNATURE_WITHHELD",
  "PAYBLO_SIGNS_LAST",
  "VERIFY_ALL_SIGNATURES_LOCALLY",
  "RECORD_SIGNED_BYTES",
  "CONFIRM_RECORD",
  "BROADCAST",
  "VERIFY_CONFIRMED_AND_FINALIZED",
] as const;

/**
 * Result of the pre-sponsorship simulation, step SIMULATE_WITH_FEE_PAYER_SIGNATURE_WITHHELD: the identical message,
 * the customer's authorization, the fee payer's signature withheld (so nothing executable is sent before it is
 * recorded), RPC signature verification off and the blockhash not replaced.
 */
export type SignedSimulation = {
  /** Every signature the result relies on was verified locally (ed25519, against the exact message). */
  signaturesVerified: boolean;
  succeeded: boolean;
  /** Fee payer's lamport balance change (negative is a debit). */
  feePayerLamportDelta: bigint;
  /** Recipient token account's balance change in the settlement mint. */
  recipientDeltaAtomic: bigint;
  /** Customer token account's balance change in the debit mint. */
  customerDeltaAtomic: bigint;
};

/**
 * Checks the pre-sponsorship simulation before Payblo signs and the signed bytes are recorded.
 *
 * Inputs:
 *   simulation - Result of simulating the exact message with the fee payer's signature withheld.
 *   expected.reserveLamports - Fee reservation.
 *   expected.paymentAtomic - Exact settlement.
 *   expected.debitAtomic - Exact customer debit.
 *
 * Returns:
 *   null when every check passes, or the name of the first failure.
 *
 * Errors: None.
 */
export function checkSignedSimulation(
  simulation: SignedSimulation,
  expected: { reserveLamports: bigint; paymentAtomic: bigint; debitAtomic: bigint },
): "SIGNATURES_NOT_VERIFIED" | "SIMULATION_FAILED" | "FEE_PAYER_OVERSPENT" | "RECIPIENT_AMOUNT" | "CUSTOMER_DEBIT" | null {
  if (!simulation.signaturesVerified) return "SIGNATURES_NOT_VERIFIED";
  if (!simulation.succeeded) return "SIMULATION_FAILED";
  if (simulation.feePayerLamportDelta > 0n || -simulation.feePayerLamportDelta > expected.reserveLamports) return "FEE_PAYER_OVERSPENT";
  if (simulation.recipientDeltaAtomic !== expected.paymentAtomic) return "RECIPIENT_AMOUNT";
  if (simulation.customerDeltaAtomic !== -expected.debitAtomic) return "CUSTOMER_DEBIT";
  return null;
}

/** Instructions a direct payment may hold: compute limit, compute price, transfer. */
const MAX_DIRECT_INSTRUCTIONS = 3;

/**
 * Computes the most a transaction can cost its fee payer.
 *
 * Inputs:
 *   signatureCount - Required signatures.
 *   computeUnitLimit - Compute-unit limit set by the transaction.
 *   computeUnitPriceMicroLamports - Priority price per compute unit.
 *
 * Returns:
 *   Lamports: base signature fees plus the priority fee, rounded up.
 *
 * Errors:
 *   RangeError - If an input is negative or not an integer.
 */
export function worstCaseFeeLamports(
  signatureCount: number,
  computeUnitLimit: number,
  computeUnitPriceMicroLamports: bigint,
): bigint {
  if (!Number.isSafeInteger(signatureCount) || signatureCount < 0 || !Number.isSafeInteger(computeUnitLimit) ||
      computeUnitLimit < 0 || computeUnitPriceMicroLamports < 0n) {
    throw new RangeError("fee inputs must be non-negative integers");
  }
  const priorityMicro = BigInt(computeUnitLimit) * computeUnitPriceMicroLamports;
  const priority = (priorityMicro + 999_999n) / 1_000_000n;
  return BigInt(signatureCount) * LAMPORTS_PER_SIGNATURE + priority;
}

/**
 * Decides whether Payblo's fee payer may sign, and how much to reserve.
 * Checks run cheapest and most specific first; the first failure is returned.
 *
 * Inputs:
 *   request - Facts from the decoded transaction and the database.
 *   limits - Per-cluster limits.
 *
 * Returns:
 *   eligible with the lamports to reserve against the daily budget, or the
 *   reason sponsorship is refused.
 *
 * Errors: None. A refusal is a result, not an exception.
 */
export function evaluateSponsorship(request: SponsorRequest, limits: SponsorLimits): SponsorDecision {
  const refuse = (reason: SponsorRejection): SponsorDecision => ({ eligible: false, reason });

  if (request.route !== FundingRoute.DIRECT) return refuse("ROUTE_NOT_SPONSORED");
  if (request.debitMint !== request.settlementMint) return refuse("ASSET_NOT_SPONSORED");
  if (!request.feePayerIsPayblo) return refuse("FEE_PAYER_NOT_PAYBLO");
  if (request.signatureCount !== 2) return refuse("UNEXPECTED_SIGNERS");
  if (request.programIds.some((program) => !SPONSOR_ALLOWED_PROGRAMS.includes(program))) {
    return refuse("PROGRAM_NOT_ALLOWED");
  }
  if (request.instructionCount > MAX_DIRECT_INSTRUCTIONS) return refuse("TOO_MANY_INSTRUCTIONS");
  if (request.feePayerUsedElsewhere) return refuse("FEE_PAYER_MISUSED");
  if (request.usesLookupTables) return refuse("LOOKUP_TABLES_NOT_ALLOWED");
  if (!request.recipientTokenAccountExists) return refuse("RECIPIENT_ACCOUNT_MISSING");
  if (request.computeUnitLimit > limits.maxComputeUnitLimit) return refuse("COMPUTE_LIMIT_EXCEEDED");
  if (request.computeUnitPriceMicroLamports > limits.maxComputeUnitPriceMicroLamports) {
    return refuse("PRIORITY_PRICE_EXCEEDED");
  }
  const reserveLamports = worstCaseFeeLamports(
    request.signatureCount,
    request.computeUnitLimit,
    request.computeUnitPriceMicroLamports,
  );
  if (reserveLamports > limits.maxFeeLamportsPerTransaction) return refuse("FEE_CAP_EXCEEDED");
  if (request.walletSponsoredLastHour >= limits.maxSponsoredPerWalletPerHour) return refuse("WALLET_HOURLY_CAP");
  if (request.walletSponsoredLastDay >= limits.maxSponsoredPerWalletPerDay) return refuse("WALLET_DAILY_CAP");
  if (request.budget.disabled) return refuse("SPONSOR_DISABLED");
  if (request.budget.reservedLamports + request.budget.spentLamports + reserveLamports > request.budget.limitLamports) {
    return refuse("DAILY_BUDGET_EXHAUSTED");
  }
  return { eligible: true, reserveLamports };
}
