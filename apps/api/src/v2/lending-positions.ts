import type { PoolClient } from "pg";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, appendStatusEvent, lockOne, newId } from "./context.ts";
import { conversionAccounts } from "./conversion.ts";
import type { AttemptRow, IntentRow } from "./intents.ts";
import { MIN_I128, analyseRepayMessage, buildRepayTransaction } from "./lending.ts";
import { consistentSimulation } from "./snapshot.ts";
import { decodeWireTransaction, transactionSignatureOf, verifyAllSignatures, verifyMessageSignature, withFeePayerSignatureWithheld } from "./solana/payment-tx.ts";

/**
 * Lending positions Payblo opened or reused, verified against the protocol,
 * and the customer's repay-and-withdraw transactions. Payblo never signs,
 * repays or withdraws for the customer, and runs no automatic loan
 * protection: the customer repays when they choose.
 */

type PositionRow = {
  position_id: number;
  vault_id: number;
  cluster: string;
  owner_wallet: string;
  state: "OPEN" | "REPAID";
  verified_collateral_atomic: string | null;
  verified_debt_atomic: string | null;
  verified_at: Date | null;
};

type OperationRow = {
  operation_id: string;
  vault_id: number;
  position_id: number;
  cluster: string;
  owner_wallet: string;
  message_bytes: Buffer;
  signed_bytes: Buffer | null;
  message_sha256: Buffer;
  lookup_tables: Record<string, string[]>;
  last_valid_block_height: string;
  repay_atomic: string;
  withdraw_atomic: string;
  state: OperationState;
  signature: string | null;
  status_version: string | number;
  signature_source: "RECORDED" | "FOUND_ON_CHAIN" | null;
  expired_reason: "BLOCKHASH_EXPIRED_UNSIGNED" | "BLOCKHASH_EXPIRED_NOT_LANDED" | null;
  terms: Omit<RepayPreparation, "resumed"> | null;
  prepared_slot: string | null;
  created_at: Date;
  updated_at: Date;
};

type OperationState = "PREPARED" | "SUBMITTED" | "CONFIRMED" | "FINALIZED" | "FAILED" | "EXPIRED";

/** States in which a repayment may still land; at most one per position (migration 019 partial unique index). */
const OPEN_STATES: readonly OperationState[] = ["PREPARED", "SUBMITTED", "CONFIRMED"];

/** Forward-only transitions. A stale reader can never move an operation backwards (for example FINALIZED to CONFIRMED). */
const NEXT: Record<OperationState, readonly OperationState[]> = {
  PREPARED: ["SUBMITTED", "CONFIRMED", "FINALIZED", "FAILED", "EXPIRED"],
  SUBMITTED: ["CONFIRMED", "FINALIZED", "FAILED", "EXPIRED"],
  CONFIRMED: ["FINALIZED", "FAILED"],
  FINALIZED: [],
  FAILED: [],
  EXPIRED: [],
};

/** Most signatures read from the wallet's finalized history, per verifier, when proving an unsigned repayment never landed. */
export const LANDING_SCAN_LIMIT = 1_000;

export type LendPositionReport = {
  vaultId: number;
  positionId: number;
  state: "OPEN" | "REPAID";
  collateralLamports: string | null;
  debtAtomic: string | null;
  verifiedAt: string | null;
  disclosure: string;
};

const DISCLOSURE = "Payblo does not repay, top up or protect this loan. If SOL falls far enough the protocol liquidates part of the collateral with a penalty. "
  + "Repay from USDC in this wallet to withdraw the collateral.";

/** How far the debt may grow between preparing and landing a repayment: one day of interest at the vault rate, plus rounding. */
function repayBound(debt: bigint, borrowRateBps: number): bigint {
  return debt + (debt * BigInt(borrowRateBps) + 365n * 10_000n - 1n) / (365n * 10_000n) + 2n;
}

/**
 * Records the position a finalized borrow opened or reused. Runs inside the
 * finalization transaction; verification against the protocol runs after it.
 *
 * Inputs:
 *   client - Transaction client.
 *   attempt - The finalized borrow attempt (its simulation names the vault and position).
 *   intent - Its intent.
 *   now - Clock.
 *
 * Returns: nothing.
 *
 * Errors: DatabaseError from pg.
 */
export async function recordBorrowPosition(client: PoolClient, attempt: AttemptRow, intent: IntentRow, now: Date): Promise<void> {
  const sim = (attempt as unknown as { simulation: { vaultId?: number; positionId?: number | null } }).simulation;
  if (typeof sim?.vaultId !== "number" || typeof sim.positionId !== "number") return;
  await client.query(
    `INSERT INTO v2_lend_positions (position_id, vault_id, cluster, owner_wallet, first_attempt_id, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'OPEN', $6, $6)
     ON CONFLICT (vault_id, position_id, cluster) DO UPDATE SET state = 'OPEN', updated_at = EXCLUDED.updated_at
       WHERE v2_lend_positions.owner_wallet = EXCLUDED.owner_wallet`,
    [sim.positionId, sim.vaultId, intent.cluster, intent.payer_wallet, attempt.prepared_transaction_id, now]);
  // A position id recorded for another wallet is never re-assigned: the payment stands, and the position stays unrecorded until reviewed.
}

/**
 * Reads a position from the protocol and records its collateral and debt.
 *
 * Inputs:
 *   ctx - Context with ctx.lend.
 *   row - The recorded position.
 *
 * Returns:
 *   The report.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE; LENDING_POSITION_MISMATCH when the protocol does not hold the position for this owner.
 */
async function verifyPosition(ctx: V2Context, row: PositionRow): Promise<LendPositionReport> {
  const live = (await ctx.lend!.getPositions(row.owner_wallet)).find((p) => p.vaultId === row.vault_id && p.id === row.position_id);
  if (live === undefined || live.owner !== row.owner_wallet) throw new V2Error("LENDING_POSITION_MISMATCH", "The lending protocol does not hold this position for this wallet.");
  const now = ctx.now();
  const state = live.supply === 0n && live.borrow === 0n ? "REPAID" : "OPEN";
  await ctx.pool.query(
    `UPDATE v2_lend_positions SET verified_collateral_atomic = $4, verified_debt_atomic = $5, verified_at = $6, state = $7, updated_at = $6
      WHERE vault_id = $1 AND position_id = $2 AND cluster = $3`,
    [row.vault_id, row.position_id, row.cluster, live.supply.toString(), live.borrow.toString(), now, state]);
  return { vaultId: row.vault_id, positionId: row.position_id, state, collateralLamports: live.supply.toString(), debtAtomic: live.borrow.toString(),
    verifiedAt: now.toISOString(), disclosure: DISCLOSURE };
}

/**
 * After a borrow finalizes: verifies the position holds at least the quoted
 * collateral and the borrowed amount. A failure leaves the position
 * unverified (it is retried on every read) and never changes the payment.
 *
 * Inputs:
 *   ctx - Context.
 *   attempt - The finalized attempt.
 *   intent - Its intent.
 *
 * Returns:
 *   True when verified and consistent with the transaction.
 *
 * Errors: None (failures return false).
 */
export async function verifyBorrowPosition(ctx: V2Context, attempt: AttemptRow, intent: IntentRow): Promise<boolean> {
  if (ctx.lend == null) return false;
  const sim = (attempt as unknown as { simulation: { vaultId?: number; positionId?: number | null } }).simulation;
  const row = (await ctx.pool.query<PositionRow>(`SELECT * FROM v2_lend_positions WHERE vault_id = $1 AND position_id = $2 AND cluster = $3`,
    [sim?.vaultId, sim?.positionId, intent.cluster])).rows[0];
  if (row === undefined) return false;
  try {
    const report = await verifyPosition(ctx, row);
    return BigInt(report.collateralLamports ?? "0") >= BigInt(attempt.debit_atomic) - 1n && BigInt(report.debtAtomic ?? "0") >= BigInt(attempt.settlement_atomic);
  } catch {
    return false;
  }
}

/**
 * The signed-in wallet's positions, refreshed from the protocol.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Session.
 *
 * Returns:
 *   Reports; an unverifiable one keeps its last verified values.
 *
 * Errors: DatabaseError from pg.
 */
export async function listPositions(ctx: V2Context, principal: SessionPrincipal): Promise<LendPositionReport[]> {
  if (ctx.lending?.enabled !== true || ctx.lend == null) throw new V2Error("NOT_FOUND", "Borrowing is not enabled.");
  const rows = (await ctx.pool.query<PositionRow>(`SELECT * FROM v2_lend_positions WHERE owner_wallet = $1 AND cluster = $2 ORDER BY created_at`,
    [principal.walletAddress, principal.cluster])).rows;
  const out: LendPositionReport[] = [];
  for (const row of rows) {
    try {
      out.push(await verifyPosition(ctx, row));
    } catch {
      out.push({ vaultId: row.vault_id, positionId: row.position_id, state: row.state, collateralLamports: row.verified_collateral_atomic,
        debtAtomic: row.verified_debt_atomic, verifiedAt: row.verified_at?.toISOString() ?? null, disclosure: DISCLOSURE });
    }
  }
  return out;
}

export type RepayPreparation = {
  operationId: string;
  transaction: string;
  messageSha256: string;
  lastValidBlockHeight: string;
  /** Debt at preparation and the most USDC the transaction can take (the debt keeps accruing until it lands). */
  debtAtomic: string;
  maxRepayAtomic: string;
  collateralLamports: string;
  networkFeeLamports: string;
  /** Where the collateral lands: as SOL when Payblo created the wrapped-SOL account, otherwise in the existing wrapped-SOL account. */
  collateralReturnsAs: "SOL" | "WRAPPED_SOL";
  /** True when this answer resumes the position's open repayment (another device or key prepared it): same message, same terms. */
  resumed?: boolean;
};

/** The authoritative view of one repayment, for status reads, the active-operation lookup and recovery on another device. */
export type RepaymentView = {
  operationId: string;
  vaultId: number;
  positionId: number;
  state: OperationState;
  statusVersion: number;
  signature: string | null;
  /** RECORDED: Payblo recorded the signed bytes before broadcasting. FOUND_ON_CHAIN: the wallet broadcast it; Payblo found it landed. */
  signatureSource: "RECORDED" | "FOUND_ON_CHAIN" | null;
  expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED" | "BLOCKHASH_EXPIRED_NOT_LANDED" | null;
  lastValidBlockHeight: string;
  /** The exact unsigned transaction, only while it is PREPARED (so another device can sign the same one). */
  transaction: string | null;
  /** What was disclosed at preparation (null for repayments prepared before migration 019). */
  terms: Omit<RepayPreparation, "resumed"> | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * Prepares a full repayment and collateral withdrawal for one of the signed-in
 * wallet's positions. The customer signs; Payblo verifies, simulates and broadcasts.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Session; must own the position.
 *   vaultId, positionId - The position.
 *
 * Returns:
 *   The unsigned transaction and its exact effect.
 *
 * Errors:
 *   V2Error NOT_FOUND, INSUFFICIENT_FUNDS (USDC below the bound or SOL below fees), SIMULATION_FAILED, QUOTE_UNAVAILABLE, PROVIDER_UNAVAILABLE.
 */
export async function prepareRepay(ctx: V2Context, principal: SessionPrincipal, vaultId: number, positionId: number): Promise<RepayPreparation> {
  if (ctx.lending?.enabled !== true || ctx.lend == null) throw new V2Error("NOT_FOUND", "Borrowing is not enabled.");
  const row = (await ctx.pool.query<PositionRow>(`SELECT * FROM v2_lend_positions WHERE vault_id = $1 AND position_id = $2 AND cluster = $3 AND owner_wallet = $4`,
    [vaultId, positionId, principal.cluster, principal.walletAddress])).rows[0];
  if (row === undefined) throw new V2Error("NOT_FOUND", "Position not found.");
  // One open repayment per position, whichever device or idempotency key asks (M6.4): settle the open one from chain
  // evidence first, then resume it (same message, same disclosed terms) or say it is being processed.
  const open = await openOperation(ctx.pool, vaultId, positionId, principal.cluster);
  if (open !== null) {
    const resumed = await resumeOrRefuse(ctx, await reconcileOperation(ctx, open));
    if (resumed !== null) return resumed;
  }
  const live = (await ctx.lend.getPositions(principal.walletAddress)).find((p) => p.vaultId === vaultId && p.id === positionId);
  if (live === undefined || live.isLiquidated) throw new V2Error("LENDING_POSITION_MISMATCH", "The lending protocol does not hold this position for this wallet.");
  if (live.supply === 0n && live.borrow === 0n) throw new V2Error("INVALID_STATE", "This position is already repaid and withdrawn.");
  const vault = await ctx.lend.getVault(vaultId);
  const accounts = await conversionAccounts(principal.cluster, principal.walletAddress);
  const maxRepay = repayBound(live.borrow, vault.borrowRate);
  const [usdc, wsol, lamports, blockhash] = await Promise.all([
    ctx.rpc.getTokenAccount(accounts.customerUsdcAccount), ctx.rpc.getTokenAccount(accounts.wsolAccount), ctx.rpc.getLamports(principal.walletAddress), ctx.rpc.getLatestBlockhash(),
  ]);
  const usdcAvailable = usdc.exists ? usdc.amount : 0n;
  if (usdcAvailable < maxRepay) {
    throw new V2Error("INSUFFICIENT_FUNDS", "Repaying needs more USDC in this wallet.", { kind: "INSUFFICIENT_FUNDS", observedSlot: usdc.slot.toString() as never,
      shortfalls: [{ balance: "TOKEN", mint: accounts.usdcMint as never, symbol: "USDC", decimals: 6, requiredAtomic: maxRepay.toString() as never,
        availableAtomic: usdcAvailable.toString() as never, shortfallAtomic: (maxRepay - usdcAvailable).toString() as never }] });
  }
  const policy = ctx.lending;
  const price = ctx.config.computeUnitPriceMicroLamports < policy.maxComputeUnitPriceMicroLamports ? ctx.config.computeUnitPriceMicroLamports : policy.maxComputeUnitPriceMicroLamports;
  const operate = await ctx.lend.operateInstructions({ vaultId, positionId, colAmount: MIN_I128, debtAmount: MIN_I128, signer: principal.walletAddress });
  const lookupTables: Record<string, string[]> = {};
  for (const table of operate.lookupTableAddresses) lookupTables[table] = await ctx.lend.readLookupTable(table);
  const build = (limit: number) => buildRepayTransaction({ accounts, wsolExists: wsol.exists, lendInstructions: operate.instructions, lookupTables,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: limit, computeUnitPriceMicroLamports: price });
  const check = (built: ReturnType<typeof buildRepayTransaction>) => {
    try {
      const facts = analyseRepayMessage(built.messageBytes, lookupTables, { ...accounts, vaultId });
      if (facts.newCollateral !== MIN_I128 || facts.newDebt !== MIN_I128 || built.unsignedWire.length > 1232) throw new Error("terms");
      return facts;
    } catch {
      throw new V2Error("QUOTE_UNAVAILABLE", "The repayment falls outside what Payblo verifies.");
    }
  };
  const measuring = build(policy.measureComputeUnitLimit);
  check(measuring);
  const feeBound = 5_000n + (BigInt(policy.measureComputeUnitLimit) * price + 999_999n) / 1_000_000n + (wsol.exists ? 0n : 2_039_280n);
  if (lamports.lamports < feeBound) throw new V2Error("INSUFFICIENT_FUNDS", "Repaying needs a little SOL for network fees.");
  const snapshot = await consistentSimulation(ctx, measuring.unsignedWire, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const verdict = repayEffect(snapshot, { accounts, wsolExists: wsol.exists, maxRepay, collateral: live.supply, maxFee: feeBound });
  if (verdict !== null) throw new V2Error("SIMULATION_FAILED", `The repayment would fail on Solana (${verdict}), so nothing was prepared.`);
  const limit = Math.min(policy.measureComputeUnitLimit, Math.ceil(snapshot.simulation.unitsConsumed * 1.2));
  const final = build(limit);
  check(final);
  const operationId = newId();
  const now = ctx.now();
  const terms: Omit<RepayPreparation, "resumed"> = {
    operationId, transaction: Buffer.from(final.unsignedWire).toString("base64"), messageSha256: final.messageSha256.toString("hex"),
    lastValidBlockHeight: blockhash.lastValidBlockHeight.toString(), debtAtomic: live.borrow.toString(), maxRepayAtomic: maxRepay.toString(),
    collateralLamports: live.supply.toString(), networkFeeLamports: (5_000n + (BigInt(limit) * price + 999_999n) / 1_000_000n).toString(),
    collateralReturnsAs: wsol.exists ? "WRAPPED_SOL" : "SOL",
  };
  try {
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `INSERT INTO v2_lend_operations (operation_id, vault_id, position_id, cluster, owner_wallet, kind, message_bytes, message_sha256, lookup_tables,
           last_valid_block_height, repay_atomic, withdraw_atomic, state, terms, prepared_slot, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'REPAY_AND_WITHDRAW', $6, $7, $8, $9, $10, $11, 'PREPARED', $12, $14, $13, $13)`,
        [operationId, vaultId, positionId, principal.cluster, principal.walletAddress, Buffer.from(final.messageBytes), final.messageSha256, JSON.stringify(lookupTables),
          blockhash.lastValidBlockHeight.toString(), "ALL", "ALL", JSON.stringify(terms), now, blockhash.slot.toString()]);
      await appendStatusEvent(client, "lend_operation", operationId, 1, principal.cluster as never,
        { operationId, state: "PREPARED", statusVersion: 1, signature: null, expiredReason: null }, now);
    });
  } catch (error) {
    // Another device prepared this position's repayment at the same moment: answer with that one.
    if ((error as { code?: string; constraint?: string }).code === "23505" && (error as { constraint?: string }).constraint === "v2_one_open_repayment_per_position") {
      const winner = await openOperation(ctx.pool, vaultId, positionId, principal.cluster);
      const resumed = winner === null ? null : await resumeOrRefuse(ctx, winner);
      if (resumed !== null) return resumed;
      throw new V2Error("OUTCOME_PENDING", "Another repayment of this position was just prepared. Check its status before preparing again.");
    }
    throw error;
  }
  return terms;
}

/** Blocks a resumed repayment must still have before its blockhash expires, so the customer has time to sign (~12 s). */
const RESUME_MIN_BLOCKS = 30n;

/**
 * The position's open repayment, if any.
 *
 * Inputs:
 *   db - Pool or client.
 *   vaultId, positionId, cluster - The position.
 *
 * Returns:
 *   The row, or null.
 *
 * Errors: DatabaseError from pg.
 */
async function openOperation(db: V2Context["pool"] | PoolClient, vaultId: number, positionId: number, cluster: string): Promise<OperationRow | null> {
  return (await db.query<OperationRow>(
    `SELECT * FROM v2_lend_operations WHERE vault_id = $1 AND position_id = $2 AND cluster = $3 AND state = ANY($4::text[])`,
    [vaultId, positionId, cluster, OPEN_STATES])).rows[0] ?? null;
}

/**
 * Decides what a new preparation does when the position already has a repayment: resume a PREPARED one that can still
 * be signed in time, refuse while one is submitted or about to expire, and go ahead only once it is final.
 *
 * Inputs:
 *   ctx - Context.
 *   op - The position's latest open repayment, already reconciled.
 *
 * Returns:
 *   The resumed preparation, or null when a new repayment may be prepared.
 *
 * Errors:
 *   V2Error OUTCOME_PENDING - A repayment is submitted, confirmed, or expiring; nothing new is prepared.
 */
async function resumeOrRefuse(ctx: V2Context, op: OperationRow): Promise<RepayPreparation | null> {
  if (!OPEN_STATES.includes(op.state)) return null;
  if (op.state !== "PREPARED") {
    throw new V2Error("OUTCOME_PENDING", "A repayment of this position is already being processed. Follow its status instead of repaying again.");
  }
  const height = await ctx.rpc.getBlockHeight("confirmed");
  if (op.terms !== null && height + RESUME_MIN_BLOCKS <= BigInt(op.last_valid_block_height)) return { ...op.terms, resumed: true };
  throw new V2Error("OUTCOME_PENDING", "An earlier repayment of this position is about to expire. Try again in a few seconds.");
}

/**
 * Moves a repayment forward one state, atomically and only from the state the caller saw, with its versioned status
 * event in the same transaction. A stale or concurrent reader loses the race and gets the stored row back.
 *
 * Inputs:
 *   ctx - Context.
 *   op - The row as read.
 *   to - Next state (must be a forward transition).
 *   extras - Signature and bytes (with their source) or the expiry reason.
 *   client - Optional client inside the caller's transaction.
 *
 * Returns:
 *   The stored row after the attempt.
 *
 * Errors: DatabaseError from pg.
 */
async function transition(
  ctx: V2Context, op: OperationRow, to: OperationState,
  extras: { signature?: string; signedBytes?: Uint8Array; source?: "RECORDED" | "FOUND_ON_CHAIN"; expiredReason?: OperationRow["expired_reason"] } = {},
  client?: PoolClient,
): Promise<OperationRow> {
  if (!NEXT[op.state].includes(to)) return op;
  const run = async (c: PoolClient): Promise<OperationRow | null> => {
    const now = ctx.now();
    const moved = await c.query<OperationRow>(
      `UPDATE v2_lend_operations
          SET state = $3, status_version = status_version + 1, updated_at = $4,
              signature = COALESCE($5, signature), signed_bytes = COALESCE($6, signed_bytes), signature_source = COALESCE($7, signature_source),
              expired_reason = $8
        WHERE operation_id = $1 AND state = $2
        RETURNING *`,
      [op.operation_id, op.state, to, now, extras.signature ?? null, extras.signedBytes === undefined ? null : Buffer.from(extras.signedBytes),
        extras.source ?? null, to === "EXPIRED" ? (extras.expiredReason ?? "BLOCKHASH_EXPIRED_NOT_LANDED") : null]);
    const row = moved.rows[0];
    if (row === undefined) return null;
    await appendStatusEvent(c, "lend_operation", row.operation_id, Number(row.status_version), row.cluster as never,
      { operationId: row.operation_id, state: row.state, statusVersion: Number(row.status_version), signature: row.signature, expiredReason: row.expired_reason }, now);
    return row;
  };
  const row = client === undefined ? await withTransaction(ctx.pool, run) : await run(client);
  if (row !== null) return row;
  return (await (client ?? ctx.pool).query<OperationRow>(`SELECT * FROM v2_lend_operations WHERE operation_id = $1`, [op.operation_id])).rows[0]!;
}

/**
 * Looks for the repayment's exact message among the wallet's finalized transactions since it was prepared, on every
 * verifier. A wallet can broadcast what it signed without Payblo ever receiving the bytes; a missing database
 * signature never proves that nothing executed.
 *
 * Inputs:
 *   ctx - Context.
 *   op - An operation with no recorded signature.
 *
 * Returns:
 *   The landed signature and wire bytes; null when every verifier's history since preparation was read in full and
 *   holds no such message; undefined when that could not be established (scan bound reached), so nothing is concluded.
 *
 * Errors: RpcUnavailableError (nothing is concluded).
 */
async function findLandedMessage(ctx: V2Context, op: OperationRow): Promise<{ signature: string; wire: Uint8Array } | null | undefined> {
  // The message names a blockhash from prepared_slot, so it cannot have landed in an earlier slot: the scan is complete
  // once it reaches an older transaction. Without that slot (rows prepared before 019) only an exhausted history is.
  const floor = op.prepared_slot === null ? null : BigInt(op.prepared_slot);
  for (const rpc of ctx.verifierRpcs) {
    let before: string | undefined;
    let scanned = 0;
    let covered = false;
    while (!covered && scanned < LANDING_SCAN_LIMIT) {
      const page = await rpc.getSignaturesForAddress(op.owner_wallet, "finalized", { limit: 100, before, withContextSlot: false });
      for (const signature of page.signatures) {
        const landed = await rpc.getTransaction(signature, "finalized");
        if (landed === null) continue;
        if (Buffer.from(decodeWireTransaction(landed.wireBytes).messageBytes).equals(op.message_bytes)) return { signature, wire: landed.wireBytes };
        if (floor !== null && landed.slot < floor) {
          covered = true;
          break;
        }
      }
      scanned += page.signatures.length;
      if (page.signatures.length < 100) covered = true;
      before = page.signatures.at(-1);
    }
    if (!covered) return undefined;
  }
  return null;
}

/**
 * Brings one repayment up to date from chain evidence: every verifier must agree before a final state, an unsigned
 * repayment expires only once its blockhash is past on every verifier at finalized AND its message is proven absent
 * from the wallet's history, and a recorded but unseen one is rebroadcast with its exact recorded bytes while valid.
 *
 * Inputs:
 *   ctx - Context.
 *   op - The row.
 *
 * Returns:
 *   The stored row afterwards.
 *
 * Errors: RpcUnavailableError (nothing changes).
 */
export async function reconcileOperation(ctx: V2Context, op: OperationRow): Promise<OperationRow> {
  if (!OPEN_STATES.includes(op.state)) return op;
  const finalizedHeights = await Promise.all(ctx.verifierRpcs.map((rpc) => rpc.getBlockHeight("finalized")));
  const expiredEverywhere = finalizedHeights.every((h) => h > BigInt(op.last_valid_block_height));
  if (op.signature === null) {
    if (!expiredEverywhere) return op;
    const found = await findLandedMessage(ctx, op);
    if (found === undefined) return op;
    if (found === null) return transition(ctx, op, "EXPIRED", { expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED" });
    const moved = await transition(ctx, op, "SUBMITTED", { signature: transactionSignatureOf(found.wire), signedBytes: found.wire, source: "FOUND_ON_CHAIN" });
    return moved.signature === null ? moved : reconcileOperation(ctx, moved);
  }
  const statuses = await Promise.all(ctx.verifierRpcs.map((rpc) => rpc.getSignatureStatus(op.signature!)));
  let next: OperationState | null = null;
  if (statuses.every((s) => s !== null && s.err !== null && s.confirmationStatus === "finalized")) next = "FAILED";
  else if (statuses.every((s) => s !== null && s.err === null && s.confirmationStatus === "finalized")) next = "FINALIZED";
  else if (statuses.some((s) => s !== null && s.err === null && s.confirmationStatus !== null)) next = "CONFIRMED";
  else if (statuses.every((s) => s === null) && expiredEverywhere) next = "EXPIRED";
  else if (statuses.every((s) => s === null) && op.signed_bytes !== null &&
           (await ctx.rpc.getBlockHeight("confirmed")) <= BigInt(op.last_valid_block_height)) {
    // Not seen anywhere yet and still valid: rebroadcast the identical recorded bytes (never different ones).
    await ctx.rpc.sendRaw(new Uint8Array(op.signed_bytes)).catch(() => undefined);
  }
  if (next === null || next === op.state) return op;
  return transition(ctx, op, next, next === "EXPIRED" ? { expiredReason: "BLOCKHASH_EXPIRED_NOT_LANDED" } : {});
}

/**
 * The public view of a repayment.
 *
 * Inputs:
 *   op - The row.
 *
 * Returns:
 *   The view (the unsigned transaction only while PREPARED).
 *
 * Errors: None.
 */
function repaymentView(op: OperationRow): RepaymentView {
  return {
    operationId: op.operation_id, vaultId: op.vault_id, positionId: op.position_id, state: op.state, statusVersion: Number(op.status_version),
    signature: op.signature, signatureSource: op.signature_source, expiredReason: op.expired_reason, lastValidBlockHeight: String(op.last_valid_block_height),
    transaction: op.state === "PREPARED" ? (op.terms?.transaction ?? null) : null, terms: op.terms,
    createdAt: op.created_at.toISOString(), updatedAt: op.updated_at.toISOString(),
  };
}

/**
 * The signed-in wallet's repayments, newest first, for recovery on any device. Open ones are reconciled first, so the
 * answer reflects the chain, not a browser's memory.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Session (owner scope).
 *   filter - Optional position and open-only filter.
 *
 * Returns:
 *   Up to 20 repayments.
 *
 * Errors: DatabaseError; RpcUnavailableError while reconciling an open one.
 */
export async function listRepayments(
  ctx: V2Context, principal: SessionPrincipal, filter: { vaultId?: number; positionId?: number; active?: boolean } = {},
): Promise<{ items: RepaymentView[] }> {
  const rows = (await ctx.pool.query<OperationRow>(
    `SELECT * FROM v2_lend_operations
      WHERE owner_wallet = $1 AND cluster = $2 AND ($3::int IS NULL OR vault_id = $3) AND ($4::int IS NULL OR position_id = $4)
        AND (NOT $5::boolean OR state = ANY($6::text[]))
      ORDER BY created_at DESC LIMIT 20`,
    [principal.walletAddress, principal.cluster, filter.vaultId ?? null, filter.positionId ?? null, filter.active === true, OPEN_STATES])).rows;
  const items: RepaymentView[] = [];
  for (const row of rows) items.push(repaymentView(OPEN_STATES.includes(row.state) ? await reconcileOperation(ctx, row) : row));
  return { items: filter.active === true ? items.filter((v) => OPEN_STATES.includes(v.state)) : items };
}

/**
 * Background reconciliation of open repayments, so a submitted repayment is followed (and its recorded bytes
 * rebroadcast while valid) even when every client has gone away.
 *
 * Inputs:
 *   ctx - Context.
 *
 * Returns:
 *   Operation id to state after the pass.
 *
 * Errors: None (each operation's failure is skipped; the next pass retries).
 */
export async function reconcileRepayments(ctx: V2Context): Promise<Map<string, OperationState>> {
  const out = new Map<string, OperationState>();
  const rows = (await ctx.pool.query<OperationRow>(
    `SELECT * FROM v2_lend_operations WHERE cluster = $1 AND state = ANY($2::text[]) ORDER BY updated_at LIMIT 25`, [ctx.cluster, OPEN_STATES])).rows;
  for (const row of rows) {
    try {
      out.set(row.operation_id, (await reconcileOperation(ctx, row)).state);
    } catch {
      // RPC unavailable: nothing concluded; the next pass retries.
    }
  }
  return out;
}

/**
 * What a repayment simulation must show: USDC down by no more than the bound,
 * and at least the collateral (less one lamport of rounding) back, as SOL or
 * wrapped SOL; the wallet pays nothing else but the fee.
 *
 * Inputs:
 *   snapshot - Consistent simulation.
 *   expected - Accounts, bounds and collateral.
 *
 * Returns:
 *   Null when acceptable, otherwise the reason.
 *
 * Errors: None.
 */
function repayEffect(
  snapshot: { tokens: Map<string, { exists: boolean; amount: bigint }>; lamports: Map<string, bigint>;
    simulation: { err: unknown | null; tokenAmounts: Map<string, bigint | null>; lamports: Map<string, bigint> } },
  expected: { accounts: Awaited<ReturnType<typeof conversionAccounts>>; wsolExists: boolean; maxRepay: bigint; collateral: bigint; maxFee: bigint },
): string | null {
  const s = snapshot.simulation;
  if (s.err !== null) return "SIMULATION_FAILED";
  const usdcBefore = snapshot.tokens.get(expected.accounts.customerUsdcAccount)?.amount ?? 0n;
  const usdcAfter = s.tokenAmounts.get(expected.accounts.customerUsdcAccount) ?? null;
  if (usdcAfter === null || usdcBefore - usdcAfter > expected.maxRepay || usdcAfter > usdcBefore) return "USDC_DEBIT";
  const lamportsDelta = (s.lamports.get(expected.accounts.customer) ?? 0n) - (snapshot.lamports.get(expected.accounts.customer) ?? 0n);
  if (expected.wsolExists) {
    const before = snapshot.tokens.get(expected.accounts.wsolAccount)?.amount ?? 0n;
    const after = s.tokenAmounts.get(expected.accounts.wsolAccount) ?? 0n;
    if (after - before < expected.collateral - 1n) return "COLLATERAL_NOT_RETURNED";
    if (-lamportsDelta > expected.maxFee) return "SOL_DEBIT_ABOVE_BOUND";
  } else if (lamportsDelta < expected.collateral - 1n - expected.maxFee) {
    return "COLLATERAL_NOT_RETURNED";
  }
  return null;
}

/**
 * Verifies, records and broadcasts the customer's signed repayment.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Session; must own the operation.
 *   operationId - From prepareRepay.
 *   signedBytes - The signed wire transaction.
 *
 * Returns:
 *   Operation id, signature and state.
 *
 * Errors:
 *   V2Error NOT_FOUND, SIGNER_MISMATCH, TRANSACTION_EXPIRED, DUPLICATE_PAYMENT, SIMULATION_FAILED.
 */
export async function submitRepay(ctx: V2Context, principal: SessionPrincipal, operationId: string, signedBytes: Uint8Array) {
  const op = (await ctx.pool.query<OperationRow>(`SELECT * FROM v2_lend_operations WHERE operation_id = $1 AND owner_wallet = $2 AND cluster = $3`,
    [operationId, principal.walletAddress, principal.cluster])).rows[0];
  if (op === undefined) throw new V2Error("NOT_FOUND", "Repayment not found.");
  const decoded = decodeWireTransaction(signedBytes);
  const signature = decoded.signatures.get(principal.walletAddress) ?? null;
  const others = [...decoded.signatures.entries()].some(([signer, value]) => signer !== principal.walletAddress && value !== null);
  if (!Buffer.from(decoded.messageBytes).equals(op.message_bytes) || signature === null || others ||
      !(await verifyMessageSignature(principal.walletAddress, signature, decoded.messageBytes))) {
    throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or for a different transaction. Nothing was sent.");
  }
  const txSignature = transactionSignatureOf(signedBytes);
  if (op.state !== "PREPARED") {
    if (op.signature === txSignature) return { operationId, signature: txSignature, state: op.state };
    throw new V2Error("DUPLICATE_PAYMENT", "This repayment was already sent.");
  }
  // The wallet may have broadcast these exact bytes itself before (or instead of) handing them to Payblo. On the
  // paths that would otherwise refuse, look first: a landed repayment is recorded, never reported as failed or expired.
  const recordIfLanded = async (): Promise<{ operationId: string; signature: string; state: OperationState } | null> => {
    const seen = await ctx.rpc.getSignatureStatus(txSignature).catch(() => null);
    if (seen === null) return null;
    const moved = await transition(ctx, op, "SUBMITTED", { signature: txSignature, signedBytes, source: "FOUND_ON_CHAIN" });
    const settled = moved.signature === txSignature ? await reconcileOperation(ctx, moved).catch(() => moved) : moved;
    return { operationId, signature: txSignature, state: settled.state };
  };
  if ((await ctx.rpc.getBlockHeight("confirmed")) > BigInt(op.last_valid_block_height)) {
    const landed = await recordIfLanded();
    if (landed !== null) return landed;
    // Not marked EXPIRED here: that needs the blockhash past on every verifier at finalized and the message proven
    // absent (reconcileOperation). Nothing was recorded or sent by this request.
    throw new V2Error("TRANSACTION_EXPIRED", "This repayment expired before it was sent. Prepare it again.");
  }
  const accounts = await conversionAccounts(principal.cluster, principal.walletAddress);
  const facts = analyseRepayMessage(decoded.messageBytes, op.lookup_tables, { ...accounts, vaultId: op.vault_id });
  const live = (await ctx.lend!.getPositions(principal.walletAddress)).find((p) => p.vaultId === op.vault_id && p.id === op.position_id);
  const vault = await ctx.lend!.getVault(op.vault_id);
  if (live === undefined) throw new V2Error("LENDING_POSITION_MISMATCH", "The lending protocol does not hold this position for this wallet.");
  // D1: the identical message with the customer's (fee payer) signature withheld: nothing executable leaves before the record.
  const snapshot = await consistentSimulation(ctx, withFeePayerSignatureWithheld(decoded.transaction), {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const maxFee = 5_000n + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n + (facts.createsWsolAccount ? 2_039_280n : 0n);
  const verdict = repayEffect(snapshot, { accounts, wsolExists: !facts.createsWsolAccount, maxRepay: repayBound(live.borrow, vault.borrowRate), collateral: live.supply, maxFee });
  if (verdict !== null) {
    // A repayment that already landed simulates as failing (the debt is gone): check before refusing.
    const landed = await recordIfLanded();
    if (landed !== null) return landed;
    throw new V2Error("SIMULATION_FAILED", `The repayment would fail on Solana (${verdict}), so it was not sent.`);
  }
  if ((await verifyAllSignatures(signedBytes, op.message_bytes)) === null) {
    throw new V2Error("SIGNER_MISMATCH", "The wallet signature is missing, wrong or for a different transaction. Nothing was sent.");
  }
  let commitError: unknown = null;
  try {
    await withTransaction(ctx.pool, async (client) => {
      const locked = await lockOne<OperationRow>(client, `SELECT * FROM v2_lend_operations WHERE operation_id = $1 FOR UPDATE`, [operationId]);
      if (locked === null || locked.state !== "PREPARED") return;
      await transition(ctx, locked, "SUBMITTED", { signature: txSignature, signedBytes, source: "RECORDED" }, client);
    });
  } catch (error) {
    if (error instanceof V2Error) throw error;
    commitError = error;
  }
  // Confirm the record by reading it back; broadcast only the bytes read from it (preflight on). An outage here leaves
  // the exact bytes for repayStatus to rebroadcast, never a second, different transaction.
  const row = await ctx.pool.query<OperationRow>(`SELECT * FROM v2_lend_operations WHERE operation_id = $1`, [operationId]).then((r) => r.rows[0] ?? null, () => null);
  if (row === null) throw new V2Error("INTERNAL_ERROR", "Your repayment could not be confirmed as recorded, so it was not sent from here. Check its status before trying again.");
  if (row.signed_bytes === null) {
    if (commitError !== null) throw commitError;
    throw new V2Error("INTERNAL_ERROR", "Your repayment was not recorded, so it was not sent.");
  }
  if (row.signature !== txSignature) throw new V2Error("DUPLICATE_PAYMENT", "This repayment was already sent.");
  await ctx.rpc.sendRaw(new Uint8Array(row.signed_bytes)).catch(() => undefined);
  return { operationId, signature: txSignature, state: "SUBMITTED" as const };
}

/**
 * Follows a submitted repayment: on finality re-reads the position from the
 * protocol; an expired blockhash with no landing marks it EXPIRED.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Session; must own the operation.
 *   operationId - The repayment.
 *
 * Returns:
 *   Its state and, once final, the verified position.
 *
 * Errors: V2Error NOT_FOUND; RpcUnavailableError.
 */
export async function repayStatus(ctx: V2Context, principal: SessionPrincipal, operationId: string) {
  const op = (await ctx.pool.query<OperationRow>(`SELECT * FROM v2_lend_operations WHERE operation_id = $1 AND owner_wallet = $2 AND cluster = $3`,
    [operationId, principal.walletAddress, principal.cluster])).rows[0];
  if (op === undefined) throw new V2Error("NOT_FOUND", "Repayment not found.");
  const current = await reconcileOperation(ctx, op);
  let position: LendPositionReport | null = null;
  if (current.state === "FINALIZED") {
    const row = (await ctx.pool.query<PositionRow>(`SELECT * FROM v2_lend_positions WHERE vault_id = $1 AND position_id = $2 AND cluster = $3`,
      [current.vault_id, current.position_id, current.cluster])).rows[0]!;
    position = await verifyPosition(ctx, row).catch(() => null);
  }
  // operationId, signature and state keep their earlier meaning; the rest is the M6.4 recovery view.
  return { ...repaymentView(current), position };
}
