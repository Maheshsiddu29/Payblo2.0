import type { Pool, PoolClient } from "pg";
import type { Address } from "@payblo/shared";
import type { Hex } from "viem";
import { lockOwner, withTransaction } from "../db.ts";
import { type SpendLedger, type TreasuryDecision } from "../agents/treasury.ts";
import { createAuditEvent, HCS_OUTBOX_TOPIC, HcsEventType, serializeAuditEvent, type AuditEvent } from "../integrations/hcs.ts";
import { enqueueReceipt, payloadDigestOf } from "../chain/outbox.ts";
import { swapJson, type SwapEvidence } from "./execute.ts";
import type { SwapPlan, SwapVenue } from "./policy.ts";

export type TreasuryScope = { agentId: Hex; chainId: bigint; wallet: Address; venue: SwapVenue };
export type PendingSwap = { action_id: Hex; plan: Record<string, string | number | null>; tx_hash: Hex; audit: AuditEvent };

const OPEN = "('RESERVED','SUBMITTED','RECONCILIATION_REQUIRED')";

/**
 * Labels the chosen action using its observed treasury condition and selection reason.
 * Inputs: decision - evaluated treasury decision.
 * Returns: stable operator-facing reason.
 * Errors: None.
 */
function reasonFor(decision: TreasuryDecision): string {
  if (decision.fallbackReason) return decision.fallbackReason;
  switch (decision.selected?.kind ?? decision.proposal?.kind) {
    case "TOP_UP_SETTLEMENT_TOKEN": return "SETTLEMENT_INVENTORY_BELOW_TARGET";
    case "REDUCE_EXCESS_INVENTORY": return "SETTLEMENT_INVENTORY_ABOVE_RESERVE";
    case "SUSPEND_NEW_ORDERS": return "GAS_BELOW_RESERVE";
    case "HOLD": return decision.liquidityDeficit > 0n ? "HELD_WITH_SETTLEMENT_SHORTFALL" : "HELD_CURRENT_INVENTORY";
    default: return decision.selectionMode;
  }
}

/**
 * Reads the current day's confirmed source spend and all unresolved source spend.
 * Inputs: db - PostgreSQL connection; scope - verified agent and chain; token - source asset.
 * Returns: balances in that token's native units.
 * Errors: PostgreSQL error - The ledger could not be read.
 */
export async function readSpend(db: Pool | PoolClient, scope: TreasuryScope, token: Address): Promise<SpendLedger> {
  const { rows: [row] } = await db.query<{ pending: string; confirmed: string; day: string }>(
    `WITH clock AS (SELECT clock_timestamp() AS reading)
     SELECT
       coalesce(sum(amount_in) FILTER (WHERE status IN ('SUBMITTED','RECONCILIATION_REQUIRED')
         OR (status = 'RESERVED' AND lease_until > (SELECT reading FROM clock))), 0)::text AS pending,
       coalesce(sum(amount_in) FILTER (WHERE status = 'CONFIRMED'
         AND confirmed_at >= date_trunc('day', (SELECT reading FROM clock) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::text AS confirmed,
       floor(extract(epoch from (SELECT reading FROM clock)) / 86400)::text AS day
     FROM treasury_actions WHERE agent_id = $1 AND chain_id = $2 AND token_in = $3`,
    [scope.agentId, scope.chainId.toString(), token],
  );
  if (!row) throw new Error("Treasury balance query returned no row");
  return { chainId: scope.chainId, token, pendingSpend: BigInt(row.pending), confirmedSpend: BigInt(row.confirmed),
    dailySpendDay: BigInt(row.day), usedActionIds: new Set(), durable: true };
}

/**
 * Locks the source spending bucket and the wallet, then leases one reservation.
 * Inputs: pool - PostgreSQL; scope - verified agent and wallet; decision - selected action; plan - exact transaction;
 *   cap - source units per UTC day; interval - minimum seconds between wallet executions; audit - decision evidence.
 * Returns: true only when a fresh reservation was inserted.
 * Errors: PostgreSQL error - The transaction failed without authorizing a send.
 */
export async function reserveTreasury(
  pool: Pool, scope: TreasuryScope, decision: TreasuryDecision, plan: SwapPlan, cap: bigint, interval: bigint, audit: AuditEvent,
): Promise<boolean> {
  const proposal = decision.proposal;
  if (!proposal || proposal.agentId !== scope.agentId || proposal.chainId !== scope.chainId ||
      plan.chainId !== scope.chainId || plan.venue !== scope.venue || plan.recipient !== scope.wallet ||
      plan.tokenIn !== proposal.quote.tokenIn || plan.tokenOut !== proposal.quote.tokenOut ||
      plan.amountIn !== proposal.spendSettlement || plan.amountIn <= 0n) throw new Error("Treasury reservation scope mismatch");
  return withTransaction(pool, async (client) => {
    await lockOwner(client, `treasury:wallet:${scope.chainId}:${scope.wallet}`);
    await lockOwner(client, `treasury:source:${scope.agentId}:${scope.chainId}:${plan.tokenIn}`);
    await client.query(
      `UPDATE treasury_actions SET status = 'RELEASED'
       WHERE chain_id = $1 AND (wallet = $2 OR agent_id = $3) AND status = 'RESERVED' AND lease_until <= clock_timestamp()`,
      [scope.chainId.toString(), scope.wallet, scope.agentId],
    );
    const ledger = await readSpend(client, scope, plan.tokenIn);
    if (ledger.pendingSpend + ledger.confirmedSpend + plan.amountIn > cap) return false;
    const { rowCount } = await client.query(
      `INSERT INTO treasury_actions
        (action_id, decision_id, agent_id, chain_id, venue, wallet, action, reason, status,
         token_in, token_out, amount_in, plan, audit, lease_until)
       SELECT $1::bytes32_hex,$2::bytes32_hex,$3::bytes32_hex,$4::uint256,$5::text,$6::address_hex,$7::text,$8::text,'RESERVED',
         $9::address_hex,$10::address_hex,$11::uint256,$12::jsonb,$13::jsonb,
         least(to_timestamp($14::double precision), clock_timestamp() + interval '60 seconds')
       WHERE NOT EXISTS (SELECT 1 FROM treasury_actions WHERE chain_id = $4::uint256 AND (wallet = $6::address_hex OR agent_id = $3::bytes32_hex)
         AND (status IN ${OPEN} OR (status IN ('CONFIRMED','REVERTED') AND
           created_at >= now() - make_interval(secs => $15::double precision))))
       ON CONFLICT DO NOTHING`,
      [proposal.actionId, decision.decisionId, scope.agentId, scope.chainId.toString(), scope.venue, scope.wallet,
        proposal.kind, reasonFor(decision), plan.tokenIn, plan.tokenOut,
        plan.amountIn.toString(), swapJson(plan), JSON.stringify(audit), plan.deadlineSeconds.toString(), interval.toString()],
    );
    return rowCount === 1;
  });
}

/**
 * Records a decision that has no swap, for treasury health and eligibility.
 * Inputs: pool - PostgreSQL; scope - verified identity; decision - evaluated result.
 * Returns: nothing.
 * Errors: PostgreSQL error - The decision could not be written.
 */
export async function recordTreasuryDecision(pool: Pool, scope: TreasuryScope, decision: TreasuryDecision) {
  await withTransaction(pool, async (client) => {
    await lockOwner(client, `treasury:wallet:${scope.chainId}:${scope.wallet}`);
    await client.query(
      `INSERT INTO treasury_actions (action_id, decision_id, agent_id, chain_id, venue, wallet, action, reason, status)
       SELECT $1::bytes32_hex,$1::bytes32_hex,$2::bytes32_hex,$3::uint256,$4::text,$5::address_hex,$6::text,$7::text,'NO_SWAP'
       WHERE NOT EXISTS (SELECT 1 FROM (
         SELECT action, reason FROM treasury_actions WHERE chain_id = $3::uint256 AND wallet = $5::address_hex
           ORDER BY created_at DESC, action_id LIMIT 1
       ) AS latest WHERE latest.action = $6::text AND latest.reason = $7::text) ON CONFLICT DO NOTHING`,
      [decision.decisionId, scope.agentId, scope.chainId.toString(), scope.venue, scope.wallet,
        decision.selected?.kind ?? "ABSTAIN", reasonFor(decision)],
    );
  });
}

/**
 * Atomically records the signed hash from the uncontested lease before submission.
 * Inputs: pool - PostgreSQL; actionId - lease identity; hash - hash of signed bytes.
 * Returns: nothing on a successful fence.
 * Errors: Error - The lease expired or was already fenced.
 */
export async function fenceTreasury(pool: Pool, actionId: string, hash: Hex) {
  const { rowCount } = await pool.query(
    `UPDATE treasury_actions SET status = 'SUBMITTED', tx_hash = $2
       WHERE action_id = $1 AND status = 'RESERVED' AND lease_until > clock_timestamp()`, [actionId, hash],
  );
  if (rowCount !== 1) throw new Error("Treasury submission lease is no longer valid");
}

/**
 * Releases a pre-submission reservation or quarantines a fenced ambiguous effect.
 * Inputs: pool - PostgreSQL; actionId - previously reserved action.
 * Returns: nothing.
 * Errors: PostgreSQL error - The existing status stays unchanged.
 */
export async function interruptTreasury(pool: Pool, actionId: string) {
  await pool.query(
    `UPDATE treasury_actions SET status = CASE WHEN tx_hash IS NULL THEN 'RELEASED' ELSE 'RECONCILIATION_REQUIRED' END
       WHERE action_id = $1 AND status IN ('RESERVED','SUBMITTED')`, [actionId],
  );
}

/**
 * Lists sent or ambiguous swaps for receipt-only reconciliation.
 * Inputs: pool - PostgreSQL; scope - chain and dedicated wallet.
 * Returns: stored plans and hashes for the configured wallet.
 * Errors: PostgreSQL error - Reads failed.
 */
export async function pendingTreasury(pool: Pool, scope: TreasuryScope): Promise<PendingSwap[]> {
  return (await pool.query<PendingSwap>(
    `SELECT action_id, plan, tx_hash, audit FROM treasury_actions WHERE agent_id = $1 AND chain_id = $2 AND wallet = $3
        AND status IN ('SUBMITTED','RECONCILIATION_REQUIRED')`, [scope.agentId, scope.chainId.toString(), scope.wallet],
  )).rows;
}

/**
 * Stores mined evidence once and queues its audit event in the existing outbox.
 * Inputs: pool - PostgreSQL; actionId - fenced action; evidence - verified receipt; audit - immutable decision context.
 * Returns: nothing.
 * Errors: PostgreSQL or audit validation error - The terminal outcome and audit roll back together.
 */
export async function finishTreasury(pool: Pool, actionId: string, evidence: SwapEvidence, audit: AuditEvent) {
  await withTransaction(pool, async (client) => {
    const json = swapJson(evidence);
    const { rowCount } = await client.query(
      `UPDATE treasury_actions SET status = $3, evidence = $4,
          confirmed_at = CASE WHEN $3 = 'CONFIRMED' THEN clock_timestamp() END
         WHERE action_id = $1 AND tx_hash = $2 AND status IN ('SUBMITTED','RECONCILIATION_REQUIRED')`,
      [actionId, evidence.txHash, evidence.status, json],
    );
    if (rowCount !== 1 || evidence.status !== "CONFIRMED") return;
    const event = createAuditEvent({
      ...audit, eventType: HcsEventType.TREASURY_CONFIRMED, executionStatus: "EXECUTED",
      transactionHash: evidence.txHash, evidenceHash: payloadDigestOf(JSON.parse(json)),
      recordedAt: BigInt(Math.floor(Date.now() / 1000)).toString(),
    });
    const { eventId } = serializeAuditEvent(event);
    await enqueueReceipt(client, HCS_OUTBOX_TOPIC, eventId, event);
  });
}

/**
 * Finds agents whose latest actual Hedera treasury outcome suspends new orders.
 * Inputs: pool - PostgreSQL.
 * Returns: suspended agent namehashes.
 * Errors: PostgreSQL error - Eligibility cannot be determined.
 */
export async function readTreasurySuspensions(pool: Pool): Promise<Set<string>> {
  const { rows } = await pool.query<{ agent_id: string }>(
    `SELECT agent_id FROM (
       SELECT DISTINCT ON (agent_id) agent_id, action FROM treasury_actions
       WHERE chain_id = 296 AND status IN ('NO_SWAP','CONFIRMED') AND action <> 'ABSTAIN'
       ORDER BY agent_id, created_at DESC, action_id
     ) AS latest WHERE action = 'SUSPEND_NEW_ORDERS'`,
  );
  return new Set(rows.map((row) => row.agent_id));
}

/**
 * Reads each requested verified agent's latest confirmed evidence per chain.
 * Inputs: pool - PostgreSQL; agents - agent namehashes admitted by the market.
 * Returns: visible confirmed evidence and decision context.
 * Errors: PostgreSQL error - Evidence could not be read.
 */
export async function readTreasuryEvidence(pool: Pool, agents: readonly string[]) {
  const { rows } = await pool.query<{
    agent_id: string; venue: string; action: string; reason: string; chain_id: string; tx_hash: string;
    token_in: string; token_out: string; amount_in: string; amount_out: string; gas_cost: string;
  }>(
    `SELECT DISTINCT ON (t.agent_id, t.chain_id) t.agent_id, t.chain_id::text AS chain_id, venue, action, reason, tx_hash,
            token_in, token_out, evidence->>'observedAmountIn' AS amount_in,
            evidence->>'observedAmountOut' AS amount_out, evidence->>'gasCost' AS gas_cost
       FROM treasury_actions t
      WHERE t.agent_id = ANY($1::text[]) AND status = 'CONFIRMED'
      ORDER BY t.agent_id, t.chain_id, confirmed_at DESC, action_id`, [agents],
  );
  return rows;
}
