import type { Pool } from "pg";
import { createPublicClient, http, keccak256, toBytes, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  type Address,
  type Bytes32,
  type ExecutionPolicy,
  type Order,
  type PayoutIntent,
  type RiskPreference,
  ProtocolCode,
  ProtocolError,
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  QUOTE_TYPES,
  amountFromDecimalString,
  amountToDecimalString,
  formatRupees,
  formatScaled,
  assertExecutionPolicy,
  assertPayoutAuthorized,
  createLockedOrder,
  hashQuote,
  utcDayStart,
  type Quote,
  type Signature,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";
import {
  ALPHA,
  BETA,
  GAMMA,
  MarketError,
  agentState,
  calculateFee,
  createSettler,
  inrForPrincipal,
  type AgentRuntimeState,
  type FxRate,
  type QuoteOffer,
  type QuoteSigner,
  type StrategyConfig,
  type StrategyId,
} from "../agents/settler.ts";
import { resolveIdentity, ENS_CHAIN_ID, type EthCall, type ResolvedIdentity } from "../agents/identity.ts";
import { runAuction, type AuctionDecision, type TrustedSnapshot } from "../agents/coordinator.ts";
import { FAILURE_CAP_BPS, type JevConfig, type JevTransport } from "../intelligence/jev.ts";
import { buildAssignQuoteCall, readOrder, readSettlerBond, type SettlerBond } from "../chain/vault.ts";
import { sendVaultCall } from "../chain/relay.ts";
import type { Account, Chain, Transport, WalletClient } from "viem";
import { withTransaction } from "../db.ts";
import { enqueueJob } from "../jobs.ts";
import { recordQuote } from "../quotes.ts";
import {
  compareRanked,
  estimateFailureBps,
  profileForPreference,
  scoreQuote,
  type ReliabilityObservation,
  type RiskProfile,
} from "./auction.ts";
import { FxUnavailableError, readReferenceRate, type FeedReader, type FxConfig, type ReferenceRate } from "./fx.ts";
import { RAPYD_DEMO_FEE_BASE_USDC, RAPYD_DEMO_PAISE, RAPYD_DEMO_PRINCIPAL_USDC,
  type RapydDemoConsent } from "./rapyd-sandbox.ts";
import {
  paymentModelContext,
  readPaymentContext,
  readSettlerEvidence,
  type AgentHistory,
  type MemoryPreference,
  type Purpose,
  type SettlerEvidence,
} from "../memory.ts";

export const STRATEGIES: readonly StrategyConfig[] = [ALPHA, BETA, GAMMA];
/**
 * Fiat liquidity is not verified anywhere yet. Pricing runs with its liquidity check disabled and
 * every result says NOT_VERIFIED. This is the uint256 maximum, never shown as a balance.
 */
const UNVERIFIED_LIQUIDITY = (1n << 256n) - 1n;
/** Local label for the indicative order. It is never signed, stored, or sent on chain. */
const INDICATIVE_ID = keccak256(toBytes("payblo:indicative-quote:v1"));
const AUCTION_DEADLINE_MS = 2_000;

export type VerifiedAgent = {
  strategy: StrategyConfig;
  /** Set only when the identity gate passed with no reason. Never a hardcoded fallback. */
  ensName: string | null;
  account: Address | null;
  ensNamehash: Bytes32;
  bond: SettlerBond | null;
  reasons: string[];
};

export type IndicativeQuote = {
  strategy: StrategyId;
  ensName: string | null;
  settlerAddress: Address | null;
  eligible: boolean;
  reasons: string[];
  sendUsdc: bigint | null;
  feeUsdc: bigint | null;
  principalUsdc: bigint | null;
  recipientPaise: bigint | null;
  failureBps: bigint;
  terminalSamples: number;
  availableBondUsdc: bigint | null;
  unresolved: number;
  trend: AgentHistory["trend"];
  recent: AgentHistory["recent"] | null;
  earlier: AgentHistory["earlier"] | null;
  score: bigint | null;
};

export type IndicativeComparison = {
  rate: ReferenceRate;
  profile: RiskProfile;
  riskBps: bigint;
  quotes: IndicativeQuote[];
  recommended: IndicativeQuote | null;
  purposeChoice: { preference: MemoryPreference; quote: IndicativeQuote } | null;
  /** Common debit every quote was priced at, and the fee ceiling the customer would authorize. */
  debitUsdc: bigint;
  feeCeilingUsdc: bigint;
  /** PROVIDER_BALANCE when Cashfree's available balance was read; otherwise the check is skipped. */
  liquidity: "PROVIDER_BALANCE" | "NOT_VERIFIED";
  /** Cashfree charges are known only per completed transfer, so quotes never include them. */
  providerCost: "UNVERIFIED";
  binding: false;
};

/**
 * Finds the settlers whose ENS identity and registry bond are verified.
 *
 * Each strategy's configured name is only a claim. The name is shown only when resolveIdentity
 * reports no problem, its payblo.registry record is the configured registry, and the bound account
 * is registered there. Bonds come from the registry contract.
 *
 * Inputs:
 *   input.call - Sepolia ENS calls for the identity gate.
 *   input.client - Settlement-chain client for registry reads.
 *   input.registry - SettlerRegistry address.
 *   input.now - Unix seconds.
 *   input.resolve, input.readBond - Injected for tests; default to the identity gate and registry reader.
 *
 * Returns:
 *   One entry per strategy, with every identity and registry problem found.
 *
 * Errors: None. Failures become reasons.
 */
export async function discoverAgents(input: {
  call: EthCall;
  client: PublicClient;
  registry: Address;
  now: bigint;
  resolve?: (name: string, call: EthCall, now: bigint) => Promise<ResolvedIdentity>;
  readBond?: (client: PublicClient, registry: Address, account: Address) => Promise<SettlerBond>;
}): Promise<VerifiedAgent[]> {
  const resolve = input.resolve ?? resolveIdentity;
  const readBond = input.readBond ?? readSettlerBond;
  const registry = parseAddress(input.registry);
  return Promise.all(STRATEGIES.map(async (strategy) => {
    const identity = await resolve(strategy.ensName, input.call, input.now);
    const reasons = [...identity.reasons];
    let account: Address | null = null;
    try {
      account = parseAddress(identity.records["payblo.account"]);
    } catch {
      if (identity.records["payblo.account"] && !reasons.includes("INVALID_ACCOUNT")) reasons.push("INVALID_ACCOUNT");
    }
    let recordRegistry: Address | null = null;
    try {
      recordRegistry = parseAddress(identity.records["payblo.registry"]);
    } catch {
      recordRegistry = null;
    }
    if (identity.records["payblo.registry"] && recordRegistry !== registry) reasons.push("REGISTRY_MISMATCH");
    let bond: SettlerBond | null = null;
    if (account !== null) {
      try {
        bond = await readBond(input.client, registry, account);
        if (!bond.registered) reasons.push("NOT_REGISTERED");
        if (!bond.active) reasons.push("INACTIVE");
      } catch {
        reasons.push("REGISTRY_UNAVAILABLE");
      }
    }
    const unique = [...new Set(reasons)];
    return { strategy, ensName: unique.length === 0 ? strategy.ensName : null, account, ensNamehash: identity.ensNamehash, bond, reasons: unique };
  }));
}

/**
 * Prices non-binding indicative quotes with each verified agent's own fee logic, then ranks them.
 *
 * All agents are priced at one debit, as the signed auction does: the principal plus a fee ceiling
 * that covers every eligible agent, or the customer's cap. A lower fee therefore delivers more
 * rupees, and every eligible agent delivers at least the requested amount at the reference rate.
 * Provider cost is not known yet and is not included. Fiat liquidity is not verified. Nothing is
 * signed, and the result is never an executable quote.
 *
 * Inputs:
 *   input.agents - Agents from discoverAgents. Unverified agents are listed as ineligible.
 *   input.rate - Fresh reference rate.
 *   input.now - Unix seconds.
 *   input.owner, input.settlementAsset - For the local indicative order.
 *   input.principalUsdc - Amount to convert, or null when the customer named rupees.
 *   input.targetInrPaise - Rupees the recipient should get, or null.
 *   input.maxFeeUsdc, input.maxDebitUsdc - The customer's ceilings, or null.
 *   input.expirySeconds - Draft expiry.
 *   input.preference - Draft preference, which sets the ranking profile.
 *   input.savedPreference - Saved preference for the purpose, shown as an alternative only.
 *   input.evidence - Verified outcomes by lowercase settler.
 *   input.history - Recent and earlier trend rows.
 *   input.fiatLiquidityPaise - Verified Cashfree available balance, or null when unverified.
 *
 * Returns:
 *   Every agent's quote or decline reasons, the recommendation under the draft profile, and the
 *   one the saved purpose preference would favor when it differs.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If no amount was given or the rate cannot cover it.
 */
export function compareIndicativeQuotes(input: {
  agents: readonly VerifiedAgent[];
  rate: ReferenceRate;
  now: bigint;
  owner: Address;
  settlementAsset: Address;
  principalUsdc: bigint | null;
  targetInrPaise: bigint | null;
  maxFeeUsdc: bigint | null;
  maxDebitUsdc: bigint | null;
  expirySeconds: bigint;
  preference: RiskPreference;
  savedPreference: MemoryPreference | null;
  evidence: ReadonlyMap<Address, SettlerEvidence>;
  history: readonly AgentHistory[];
  /** Cashfree available balance in paise when verified, else null. */
  fiatLiquidityPaise?: bigint | null;
}): IndicativeComparison {
  const fx = input.rate.fx;
  const principal = input.principalUsdc ?? (input.targetInrPaise === null ? null
    : (input.targetInrPaise * fx.usdcDenominator + fx.paiseNumerator - 1n) / fx.paiseNumerator);
  if (principal === null || principal <= 0n) throw new ProtocolError(ProtocolCode.INVALID_POLICY, "An amount is required for indicative quotes");
  const minInr = input.targetInrPaise ?? inrForPrincipal(principal, fx);
  const all: ReliabilityObservation[] = [...input.evidence.values()].flatMap((item) => item.observations);
  const riskBps = estimateFailureBps(all, input.now).failureBps;
  const profile = profileForPreference(input.preference);

  const priced = (agent: VerifiedAgent, debit: bigint, feeCap: bigint, minimum: bigint = minInr) => {
    if (agent.account === null || agent.bond === null) throw new MarketError("IDENTITY_UNVERIFIED", "Agent is not verified");
    const intent: PayoutIntent = {
      intentId: INDICATIVE_ID,
      owner: parseAddress(input.owner),
      recipientCommitment: INDICATIVE_ID,
      settlementAsset: parseAddress(input.settlementAsset),
      maxDebitUsdc: debit,
      maxFeeUsdc: feeCap,
      minInrPaise: minimum,
      riskPreference: input.preference,
      deadline: input.now + input.expirySeconds,
    };
    return calculateFee(agent.strategy, localState(agent, agent.account, agent.bond, input.fiatLiquidityPaise ?? UNVERIFIED_LIQUIDITY), {
      order: createLockedOrder(INDICATIVE_ID, intent),
      requestedDebitUsdc: debit,
      fx,
      providerCostUsdc: 0n,
      operatingCostUsdc: 0n,
      riskBps,
      now: input.now,
    });
  };
  const codeOf = (error: unknown) => (error instanceof MarketError || error instanceof ProtocolError ? error.code : "PRICING_FAILED");

  // Every agent is priced at one debit, as in the signed auction: principal plus a fee ceiling that
  // covers each eligible agent (or the customer's own cap), so a lower fee means more rupees.
  const verified = input.agents.filter((agent) => agent.reasons.length === 0 && agent.account !== null && agent.bond !== null);
  const declined = new Map<StrategyId, string>();
  let ceiling = input.maxFeeUsdc ?? 0n;
  let debit = principal + ceiling;
  if (input.maxFeeUsdc === null) {
    for (let round = 0; round < 8; round += 1) {
      let highest = 0n;
      for (const agent of verified) {
        if (declined.has(agent.strategy.id)) continue;
        try {
          // Only the fee is read here, so the recipient minimum is not applied yet.
          highest = maxOf(highest, priced(agent, debit, debit, 1n).feeUsdc);
        } catch (error) {
          declined.set(agent.strategy.id, codeOf(error));
        }
      }
      if (principal + highest === debit) break;
      ceiling = highest;
      debit = principal + highest;
    }
  }
  if (input.maxDebitUsdc !== null && debit > input.maxDebitUsdc) debit = input.maxDebitUsdc;

  const quotes = input.agents.map((agent): IndicativeQuote => {
    const evidence = agent.account === null ? undefined : input.evidence.get(agent.account);
    const history = agent.account === null ? undefined : input.history.find((row) => row.settlerAddress === agent.account);
    const base = {
      strategy: agent.strategy.id,
      ensName: agent.ensName,
      settlerAddress: agent.account,
      failureBps: estimateFailureBps(evidence?.observations ?? [], input.now).failureBps,
      terminalSamples: evidence?.terminalSamples ?? 0,
      availableBondUsdc: agent.ensName !== null ? agent.bond?.availableBondUsdc ?? null : null,
      unresolved: (evidence?.pending ?? 0) + (evidence?.unknown ?? 0),
      trend: history?.trend ?? "INSUFFICIENT_EVIDENCE" as const,
      recent: history?.recent ?? null,
      earlier: history?.earlier ?? null,
      score: null,
    };
    const empty = { sendUsdc: null, feeUsdc: null, principalUsdc: null, recipientPaise: null };
    if (agent.reasons.length > 0 || agent.account === null || agent.bond === null) {
      return { ...base, ...empty, eligible: false, reasons: agent.reasons.length > 0 ? agent.reasons : ["IDENTITY_UNVERIFIED"] };
    }
    const earlier = declined.get(agent.strategy.id);
    if (earlier !== undefined) return { ...base, ...empty, eligible: false, reasons: [earlier] };
    try {
      const breakdown = priced(agent, debit, ceiling);
      return {
        ...base,
        eligible: true,
        reasons: [],
        sendUsdc: debit,
        feeUsdc: breakdown.feeUsdc,
        principalUsdc: breakdown.principalUsdc,
        recipientPaise: breakdown.amountInrPaise,
      };
    } catch (error) {
      return { ...base, ...empty, eligible: false, reasons: [codeOf(error)] };
    }
  });

  const ranked = rank(quotes, profile);
  const recommended = ranked[0] ?? null;
  let purposeChoice: IndicativeComparison["purposeChoice"] = null;
  if (input.savedPreference !== null) {
    const favored = rank(quotes, input.savedPreference)[0] ?? null;
    if (favored !== null && recommended !== null && favored.strategy !== recommended.strategy) {
      purposeChoice = { preference: input.savedPreference, quote: favored };
    }
  }
  return {
    rate: input.rate,
    profile,
    riskBps,
    quotes: quotes.map((quote) => ({ ...quote, score: ranked.find((item) => item.strategy === quote.strategy)?.score ?? null })),
    recommended,
    purposeChoice,
    debitUsdc: debit,
    feeCeilingUsdc: ceiling,
    liquidity: input.fiatLiquidityPaise === null || input.fiatLiquidityPaise === undefined ? "NOT_VERIFIED" : "PROVIDER_BALANCE",
    providerCost: "UNVERIFIED",
    binding: false,
  };
}

export type LiveAuctionDeps = {
  pool: Pool;
  client: PublicClient;
  chainId: bigint;
  vaultAddress: Address;
  settlementToken: Address;
  /** SettlerRegistry. discoverAgents already required each agent's ENS record to name it. */
  registry: Address;
  maxDailyDebitUsdc: bigint;
  fx: FxConfig | null;
  readFeed?: FeedReader;
  /** Isolated sandbox pricing serves its own fresh USD and Rapyd indication. */
  readFx?: (now: bigint) => Promise<FxRate>;
  discover: (now: bigint) => Promise<VerifiedAgent[]>;
  ensCall: EthCall;
  /** Cashfree available balance in paise when it can be verified. Absent or null, liquidity is unverified. */
  readFunding?: () => Promise<bigint | null>;
  /** Identity gate. Defaults to resolveIdentity; tests inject one. */
  resolve?: typeof resolveIdentity;
  signers: ReadonlyMap<StrategyId, Hex>;
  jev?: { config: JevConfig; transport?: JevTransport };
};

type RapydDemoPreview = {
  intent: PayoutIntent;
  ownerId: string;
  /** Re-simulates the exact lock and compares its order ID, without writing to Hedera. */
  assertSimulatedLock: () => Promise<void>;
};

export type LiveAuctionResult = {
  status: "DECIDED" | "SKIPPED";
  reason: string | null;
  decision: AuctionDecision | null;
};

/**
 * Runs the signed auction for an order the vault has locked, with fresh verified state.
 *
 * The order must be LOCKED on chain and match its stored intent exactly. Only identity-verified,
 * registered agents with a configured signer whose address is the verified account take part. The
 * coordinator re-reads chain order, rate and bonds before accepting a choice. The selected quote is
 * then checked again against the authorized debit, fee, recipient minimum, deadline, recipient
 * commitment and risk profile. Quotes and the decision are stored as NOT_EXECUTED: nothing is
 * assigned, relayed or paid here.
 *
 * Inputs:
 *   deps - Database, settlement-chain client, vault, FX, agent discovery, ENS calls, signers, JEV.
 *   orderId - Locked order.
 *   now - Unix seconds. preview - Optional isolated simulated vault lock for an unsigned approval package.
 *
 * Returns:
 *   DECIDED with the decision, or SKIPPED with a reason when a decision for this attempt exists.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the order is not locked, does not match its intent, or the
 *   selection leaves the authorization.
 *   DatabaseError - If the database is unavailable.
 *   A closed forex market or a stale or missing rate returns SKIPPED with that reason instead.
 */
export async function runLiveAuction(
  deps: LiveAuctionDeps, orderId: Bytes32, now: bigint, preview?: RapydDemoPreview,
): Promise<LiveAuctionResult> {
  const id = parseBytes32(orderId);
  const stored = preview === undefined ? await deps.pool.query<{
    intent_id: string; owner_id: string; owner_address: string; attempt: string; state: string;
    recipient_commitment: string; settlement_asset: string; max_debit_usdc: string; max_fee_usdc: string;
    min_inr_paise: string; risk_preference: RiskPreference; deadline_seconds: string; purpose: Purpose | null;
  }>(
    `SELECT o.intent_id, i.owner_id, i.owner_address, o.attempt::text AS attempt, o.state,
            i.recipient_commitment, i.settlement_asset, i.max_debit_usdc::text AS max_debit_usdc,
            i.max_fee_usdc::text AS max_fee_usdc, i.min_inr_paise::text AS min_inr_paise,
            i.risk_preference, i.deadline_seconds::text AS deadline_seconds, i.purpose
       FROM orders o JOIN intents i ON i.intent_id = o.intent_id
      WHERE o.order_id = $1 AND o.chain_id = $2 AND o.vault_address = $3 AND o.owner_address = i.owner_address`,
    [id, amountToDecimalString(deps.chainId), parseAddress(deps.vaultAddress)],
  ) : { rows: [{
    intent_id: preview.intent.intentId, owner_id: preview.ownerId, owner_address: preview.intent.owner,
    attempt: "0", state: "LOCKED", recipient_commitment: preview.intent.recipientCommitment,
    settlement_asset: preview.intent.settlementAsset, max_debit_usdc: preview.intent.maxDebitUsdc.toString(),
    max_fee_usdc: preview.intent.maxFeeUsdc.toString(), min_inr_paise: preview.intent.minInrPaise.toString(),
    risk_preference: preview.intent.riskPreference, deadline_seconds: preview.intent.deadline.toString(), purpose: null,
  }] };
  const row = stored.rows[0];
  if (row === undefined) throw new ProtocolError(ProtocolCode.INVALID_POLICY, "No observed order for this vault");
  const attempt = BigInt(row.attempt);
  const existing = await deps.pool.query(
    "SELECT 1 FROM decisions WHERE order_id = $1 AND attempt_number = $2",
    [id, amountToDecimalString(attempt + 1n)],
  );
  if ((existing.rowCount ?? 0) > 0) return { status: "SKIPPED", reason: "ALREADY_DECIDED", decision: null };

  const intent: PayoutIntent = {
    intentId: parseBytes32(row.intent_id),
    owner: parseAddress(row.owner_address),
    recipientCommitment: parseBytes32(row.recipient_commitment),
    settlementAsset: parseAddress(row.settlement_asset),
    maxDebitUsdc: amountFromDecimalString(row.max_debit_usdc),
    maxFeeUsdc: amountFromDecimalString(row.max_fee_usdc),
    minInrPaise: amountFromDecimalString(row.min_inr_paise),
    riskPreference: row.risk_preference,
    deadline: amountFromDecimalString(row.deadline_seconds),
  };
  if (preview !== undefined && (deps.chainId !== 296n || deps.readFx === undefined ||
      intent.minInrPaise !== RAPYD_DEMO_PAISE)) throw new Error("Invalid sandbox auction preview scope");
  /**
   * Rechecks the exact live lock or its read-only simulation.
   * Inputs: None. Returns: Current authorization. Errors: Scope or RPC failure.
   */
  async function readLock() {
    if (preview === undefined) return lockedOrder(deps, id, intent, attempt);
    await preview.assertSimulatedLock();
    return { state: "LOCKED" as const, deadline: intent.deadline };
  }
  /**
   * Reads the relevant fresh quote market inputs.
   * Inputs: None. Returns: Rate. Errors: Stale FX or RPC failure.
   */
  async function readFx() {
    return deps.readFx ? deps.readFx(now) : (await readReferenceRate(deps.fx, now, deps.readFeed)).fx;
  }
  const chainOrder = await readLock();
  const order: Order = { ...createLockedOrder(id, intent), attempt };

  const agents = (await deps.discover(now)).filter((agent) => agent.reasons.length === 0 && agent.account !== null && agent.bond !== null);
  const participants = agents.flatMap((agent) => {
    const key = deps.signers.get(agent.strategy.id);
    if (key === undefined || agent.account === null || agent.bond === null) return [];
    const signer = privateKeyToAccount(key);
    if (parseAddress(signer.address) !== agent.account) return [];
    return [{ agent, settler: createSettler(agent.strategy, localState(agent, agent.account, agent.bond, UNVERIFIED_LIQUIDITY)), sign: quoteSigner(key) }];
  });
  let fx: FxRate;
  try {
    fx = await readFx();
  } catch (error) {
    // A closed market or a stale feed is not a failure of the order: a later tick tries again.
    if (error instanceof FxUnavailableError) return { status: "SKIPPED", reason: error.reason, decision: null };
    throw error;
  }
  const funding = deps.readFunding ? await deps.readFunding() : null;
  if (funding !== null) {
    for (const item of participants) item.settler.state.reportedFiatLiquidity = funding;
  }
  const accounts = participants.map((item) => item.settler.state.account);
  const evidence = await readSettlerEvidence(deps.pool, { chainId: deps.chainId, vaultAddress: deps.vaultAddress }, accounts, now);
  const caller = { ownerId: row.owner_id, ownerAddress: parseAddress(row.owner_address) };
  const context = await readPaymentContext(deps.pool, caller, { chainId: deps.chainId, vaultAddress: deps.vaultAddress }, now);
  const consumed = await deps.pool.query<{ settler_address: string; nonce: string }>(
    "SELECT settler_address, nonce::text AS nonce FROM quotes WHERE settler_address = ANY($1)",
    [accounts],
  );
  const consumedNonces = new Set(consumed.rows.map((item) => `${item.settler_address}:${item.nonce}`));
  const policy: ExecutionPolicy = {
    maxOrderAmount: intent.maxDebitUsdc,
    maxDailySpend: deps.maxDailyDebitUsdc,
    maxFee: intent.maxFeeUsdc,
    maxSlippageBps: 0n,
    allowedAssets: [parseAddress(deps.settlementToken)],
    allowedChains: [deps.chainId],
    expiry: chainOrder.deadline,
  };
  const all = [...evidence.values()].flatMap((item) => item.observations);
  const decision = await runAuction({
    order,
    agents: participants.map((item) => item.settler),
    signers: new Map(participants.map((item) => [item.settler.state.account.toLowerCase(), item.sign])),
    request: {
      order,
      requestedDebitUsdc: intent.maxDebitUsdc,
      fx,
      providerCostUsdc: 0n,
      operatingCostUsdc: preview === undefined ? 0n : RAPYD_DEMO_FEE_BASE_USDC,
      ...(preview === undefined ? {} : { fixedPayout: {
        amountInrPaise: RAPYD_DEMO_PAISE, principalUsdc: RAPYD_DEMO_PRINCIPAL_USDC, ttlSeconds: 900n,
      } }),
      riskBps: estimateFailureBps(all, now).failureBps,
      now,
    },
    policy,
    domain: { chainId: deps.chainId, verifyingContract: parseAddress(deps.vaultAddress) },
    deadlineMs: AUCTION_DEADLINE_MS,
    latencyPaisePerMs: 0n,
    reliability: new Map([...evidence.entries()].map(([account, item]) => [account, item.observations])),
    memory: {
      agents: new Map(context.agents.map((item) => [item.settlerAddress, item])),
      evidence,
      payment: paymentModelContext(context, intent.maxDebitUsdc, row.purpose ?? "UNKNOWN"),
    },
    consumedNonces,
    ...(deps.jev ? { jev: deps.jev } : {}),
    readState: async (): Promise<TrustedSnapshot> => {
      const fresh = await readLock();
      const freshFx = await readFx();
      const states = await Promise.all(participants.map(async (item) => {
        const bond = await readSettlerBond(deps.client, deps.registry, item.settler.state.account);
        return [item.settler.state.account.toLowerCase(), localState(item.agent, item.settler.state.account, bond, funding ?? UNVERIFIED_LIQUIDITY)] as const;
      }));
      return {
        order: fresh.state === "LOCKED" ? order : { ...order, state: fresh.state },
        now,
        fx: freshFx,
        consumedNonces,
        agents: new Map(states),
      };
    },
    identity: {
      call: deps.ensCall,
      ...(deps.resolve ? { resolve: deps.resolve } : {}),
      readRegistry: async () => ({
        source: "INJECTED" as const,
        agents: new Map(await Promise.all(participants.map(async (item) => {
          const bond = await readSettlerBond(deps.client, deps.registry, item.settler.state.account);
          return [item.settler.state.account.toLowerCase(), { active: bond.active && bond.registered, ensNamehash: item.agent.ensNamehash, availableBond: bond.availableBondUsdc }] as const;
        }))),
      }),
    },
  });
  assertWithinAuthorization(decision, order);
  if (preview !== undefined) return { status: "DECIDED", reason: null, decision };
  const identities = new Map(participants.map((item) => [item.settler.state.account.toLowerCase(), { namehash: item.agent.ensNamehash, ensName: item.agent.ensName }]));
  const recorded = await storeDecision(deps.pool, decision, order, { chainId: deps.chainId, verifyingContract: parseAddress(deps.vaultAddress) }, identities);
  if (!recorded) return { status: "SKIPPED", reason: "ALREADY_DECIDED", decision: null };
  return { status: "DECIDED", reason: null, decision };
}

/**
 * Checks the selected quote against everything the customer authorized.
 *
 * Inputs:
 *   decision - Auction result.
 *   order - Locked order with the authorized intent.
 *
 * Returns: nothing. An abstention passes, because nothing is selected.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the selection is outside the debit, fee, recipient minimum,
 *   deadline, recipient commitment, asset, or the failure cap of the authorized profile.
 *   ProtocolError BUDGET_EXCEEDED, FEE_EXCEEDED, BELOW_MINIMUM - From assertPayoutAuthorized.
 */
export function assertWithinAuthorization(decision: AuctionDecision, order: Order): void {
  if (decision.selectedCandidateId === null) return;
  const selected = decision.rank.eligible.find((item) => item.offer.candidateId === decision.selectedCandidateId);
  if (selected === undefined) throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Selected quote is not in the eligible set");
  const quote = selected.offer.signed.quote;
  assertPayoutAuthorized({
    principalUsdc: quote.principalUsdc,
    feeUsdc: quote.feeUsdc,
    amountInrPaise: quote.amountInrPaise,
    maxDebitUsdc: order.intent.maxDebitUsdc,
    maxFeeUsdc: order.intent.maxFeeUsdc,
    minInrPaise: order.intent.minInrPaise,
  });
  if (quote.expiry > order.intent.deadline || quote.recipientCommitment !== order.intent.recipientCommitment ||
      parseAddress(quote.settlementAsset) !== parseAddress(order.intent.settlementAsset) ||
      quote.orderId !== order.orderId || quote.attempt !== order.attempt + 1n) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Selected quote does not match the authorized order");
  }
  const profile = profileForPreference(order.intent.riskPreference);
  if (profile !== "BEST_PRICE") {
    const cap = profile === "CONSERVATIVE" ? FAILURE_CAP_BPS.CONSERVATIVE : FAILURE_CAP_BPS.BALANCED;
    if (selected.score.trustedFailureBps > cap) {
      throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Selected quote exceeds the authorized risk profile");
    }
  }
}

/**
 * Builds the Sepolia call function the identity gate uses. Reads only.
 *
 * Inputs:
 *   rpcUrl - Sepolia JSON-RPC URL.
 *
 * Returns:
 *   An EthCall that refuses to answer from any chain but Sepolia.
 *
 * Errors: None when built. Calls reject on RPC failure or a wrong chain.
 */
export function sepoliaCall(rpcUrl: string): EthCall {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 5_000, retryCount: 1 }) });
  let verifiedChain: Promise<number> | undefined;
  return async (to, data) => {
    verifiedChain ??= client.getChainId().catch((error: unknown) => {
      verifiedChain = undefined;
      throw error;
    });
    if (BigInt(await verifiedChain) !== ENS_CHAIN_ID) throw new Error("ENS RPC is not Sepolia");
    return client.request({ method: "eth_call", params: [{ to, data }, "latest"] });
  };
}

/**
 * Reads the settlers' signing keys for the post-lock auction. Keys stay on the server.
 *
 * Inputs:
 *   env - SETTLER_ALPHA_PRIVATE_KEY, SETTLER_BETA_PRIVATE_KEY, SETTLER_GAMMA_PRIVATE_KEY, each optional.
 *
 * Returns:
 *   Keys by strategy. A missing key means that agent cannot sign.
 *
 * Errors:
 *   Error - If a key is set but is not 32 bytes of hex. The key is not included in the message.
 */
export function loadSettlerKeys(env: NodeJS.ProcessEnv = process.env): Map<StrategyId, Hex> {
  const keys = new Map<StrategyId, Hex>();
  for (const id of ["ALPHA", "BETA", "GAMMA"] as const) {
    const value = (env[`SETTLER_${id}_PRIVATE_KEY`] ?? "").trim();
    if (value.length === 0) continue;
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(`SETTLER_${id}_PRIVATE_KEY must be 32 bytes of hex`);
    keys.set(id, value as Hex);
  }
  return keys;
}

/**
 * Builds the local agent state from verified registry values.
 *
 * Inputs:
 *   agent - Verified agent.
 *   account - Its verified account.
 *   bond - Registry bond.
 *   liquidity - Fiat liquidity in paise. Unverified callers pass UNVERIFIED_LIQUIDITY.
 *
 * Returns:
 *   Agent state. The verified ENS namehash stands in for the registry agent id, which the registry
 *   does not expose by account; it is used only as a local label.
 *
 * Errors: None.
 */
function localState(agent: VerifiedAgent, account: Address, bond: SettlerBond, liquidity: bigint): AgentRuntimeState {
  return {
    ...agentState({
      agentId: agent.ensNamehash,
      ensNamehash: agent.ensNamehash,
      account,
      totalBond: bond.totalBondUsdc,
      reservedBond: bond.reservedBondUsdc,
      reportedFiatLiquidity: liquidity,
      outstandingExposure: bond.reservedBondUsdc,
      availability: bond.active && bond.registered ? "ACTIVE" : "INACTIVE",
      strategyId: agent.strategy.id,
      minMarginBps: agent.strategy.minMarginBps,
    }),
    availableBond: bond.availableBondUsdc,
  };
}

/**
 * Ranks eligible indicative quotes with the auction's own scorer and tie-break.
 *
 * Inputs:
 *   quotes - Indicative quotes.
 *   preference - Draft or saved preference.
 *
 * Returns:
 *   Eligible quotes, best first, each with its score.
 *
 * Errors: None.
 */
function rank(quotes: readonly IndicativeQuote[], preference: RiskPreference | MemoryPreference): IndicativeQuote[] {
  const profile = preference === "BEST_PRICE" ? "BEST_PRICE" : profileForPreference(preference);
  return quotes
    .filter((quote) => quote.eligible && quote.recipientPaise !== null && quote.feeUsdc !== null && quote.settlerAddress !== null)
    .map((quote) => {
      // The scorer reads only the amount, fee, settler and id. This shape is never signed or sent.
      const offer = {
        candidateId: `indicative:${quote.strategy}`,
        signed: { quote: { amountInrPaise: quote.recipientPaise, settler: quote.settlerAddress } },
        breakdown: { feeUsdc: quote.feeUsdc },
      } as unknown as QuoteOffer;
      return { quote, offer, score: scoreQuote(offer, profile, null, 0n, quote.failureBps) };
    })
    .sort(compareRanked)
    .map((item) => ({ ...item.quote, score: item.score.score }));
}

/**
 * Reads the vault order and checks it is LOCKED and matches the stored intent.
 *
 * Inputs:
 *   deps - Settlement-chain client and vault.
 *   orderId - Order id.
 *   intent - Stored intent. Every authorized field, including the absolute deadline, must match.
 *   attempt - Projected attempt.
 *
 * Returns:
 *   The vault order.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the order is not locked or any authorized field differs.
 */
async function lockedOrder(deps: LiveAuctionDeps, orderId: Bytes32, intent: PayoutIntent, attempt: bigint) {
  const chain = await readOrder(deps.client, deps.vaultAddress, orderId);
  if (chain.state !== "LOCKED" || chain.attempt !== attempt || chain.owner !== intent.owner ||
      chain.recipientCommitment !== intent.recipientCommitment || chain.maxDebitUsdc !== intent.maxDebitUsdc ||
      chain.maxFeeUsdc !== intent.maxFeeUsdc || chain.minInrPaise !== intent.minInrPaise ||
      chain.deadline !== intent.deadline ||
      parseAddress(intent.settlementAsset) !== parseAddress(deps.settlementToken)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "The vault order is not a locked match for its intent");
  }
  return chain;
}

/**
 * Builds an EIP-712 quote signer from a server-held key.
 *
 * Inputs:
 *   key - Settler private key.
 *
 * Returns:
 *   A signer for runAuction.
 *
 * Errors: None.
 */
function quoteSigner(key: Hex): QuoteSigner {
  const account = privateKeyToAccount(key);
  return (quote, domain) => account.signTypedData({
    domain: { name: PROTOCOL_NAME, version: PROTOCOL_VERSION, chainId: domain.chainId, verifyingContract: domain.verifyingContract },
    types: QUOTE_TYPES,
    primaryType: "Quote",
    message: quote,
  });
}


/**
 * Stores the decision and its selected signed quote in one transaction, once per attempt, and
 * queues the assignment job when the selection passed live admission.
 *
 * Only the selected quote is written to quotes, through recordQuote, because quotes holds exactly
 * the quote an attempt is assigned. The other candidates stay covered by the decision's hashes.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   decision - Verified auction decision.
 *   order - Order auctioned.
 *   domain - EIP-712 domain of the vault.
 *   identities - Verified ENS name and namehash by lowercase settler account.
 *
 * Returns:
 *   True when this call stored the decision, false when one already existed for the attempt.
 *
 * Errors:
 *   DatabaseError - If the database is unavailable.
 */
async function storeDecision(
  pool: Pool,
  decision: AuctionDecision,
  order: Order,
  domain: { chainId: bigint; verifyingContract: Address },
  identities: ReadonlyMap<string, { namehash: Bytes32; ensName: string | null }>,
): Promise<boolean> {
  const attempt = order.attempt + 1n;
  const selected = decision.rank.eligible.find((item) => item.offer.candidateId === decision.selectedCandidateId) ?? null;
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [order.orderId]);
    const existing = await client.query("SELECT 1 FROM decisions WHERE order_id = $1 AND attempt_number = $2", [order.orderId, amountToDecimalString(attempt)]);
    if ((existing.rowCount ?? 0) > 0) return false;
    if (selected !== null) await recordQuote(client, domain, selected.offer.signed.quote, selected.offer.signed.signature);
    await client.query(
      `INSERT INTO decisions (receipt_id, order_id, attempt_number, selection_mode, input_state_hash, fresh_state_hash,
         selected_agent_id, policy_version, model_latency_ms, execution_status, selected_quote_digest, live_admission,
         candidate_set_hash, deterministic_candidate_id, selected_ens_namehash, model_id, selected_ens_name)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,'live-auction-v1',$7,'NOT_EXECUTED',$8,$9,$10,$11,$12,$13,$14)`,
      [
        parseBytes32(decision.decisionId), order.orderId, amountToDecimalString(attempt), decision.selectionMode,
        parseBytes32(decision.inputStateHash), parseBytes32(decision.freshStateHash),
        decision.modelLatencyMs === null ? null : amountToDecimalString(decision.modelLatencyMs),
        selected === null ? null : parseBytes32(selected.offer.candidateId),
        decision.liveAdmission,
        parseBytes32(decision.candidateSetHash),
        decision.deterministicCandidateId === null ? null : parseBytes32(decision.deterministicCandidateId),
        selected === null ? null : identities.get(selected.offer.signed.quote.settler.toLowerCase())?.namehash ?? null,
        decision.returnedModel,
        selected === null ? null : identities.get(selected.offer.signed.quote.settler.toLowerCase())?.ensName ?? null,
      ],
    );
    if (selected !== null && decision.liveAdmission === "VERIFIED") {
      await enqueueJob(client, {
        kind: ASSIGN_QUOTE,
        dedupeKey: `assign:${order.orderId}:${attempt.toString(10)}`,
        orderId: order.orderId,
        attemptNumber: attempt,
        maxAttempts: 3,
      });
    }
    return true;
  });
}

/**
 * Publishes the approved auction selection to the ordinary assignment queue only after the observed lock matches.
 * Inputs: deps - Verified live auction dependencies. intent, consent - Signed execution scope.
 *   decision - The prepared signed auction. now - Unix seconds.
 * Returns: Whether a new decision was stored. Errors: Missing observed lock, changed scope or inadmissible agent.
 */
export async function adoptRapydSandboxAuction(
  deps: LiveAuctionDeps, intent: PayoutIntent, consent: RapydDemoConsent, decision: AuctionDecision, now: bigint,
): Promise<boolean> {
  const orderId = parseBytes32(consent.orderId);
  const selected = decision.rank.eligible.find(item => item.offer.candidateId === decision.selectedCandidateId)?.offer.signed;
  const domain = { chainId: deps.chainId, verifyingContract: parseAddress(deps.vaultAddress) };
  const observed = await deps.pool.query("SELECT 1 FROM orders WHERE order_id=$1 AND intent_id=$2 AND chain_id=296 AND vault_address=$3",
    [orderId, intent.intentId, domain.verifyingContract]);
  if (!selected || observed.rowCount !== 1 || deps.chainId !== 296n || decision.liveAdmission !== "VERIFIED" ||
      decision.decisionId !== consent.auctionDecisionId || hashQuote(domain, selected.quote) !== consent.quoteDigest ||
      consent.expiry <= now + 10n) throw new Error("The prepared sandbox auction differs from the live signed scope");
  await lockedOrder(deps, orderId, intent, 0n);
  const order = createLockedOrder(orderId, intent);
  assertWithinAuthorization(decision, order);
  const agents = await deps.discover(now);
  const winner = agents.find(agent => agent.account === parseAddress(selected.quote.settler) && agent.reasons.length === 0 &&
    agent.ensName !== null && agent.bond && agent.bond.availableBondUsdc >= selected.quote.principalUsdc);
  if (!winner) throw new Error("Prepared sandbox winner no longer passes ENS or collateral checks");
  return storeDecision(deps.pool, decision, order, domain,
    new Map([[winner.account!, { namehash: winner.ensNamehash, ensName: winner.ensName }]]));
}

/** Job kind that relays the auction's selected quote to the vault. */
export const ASSIGN_QUOTE = "ASSIGN_QUOTE";

/**
 * Describes an indicative comparison in plain sentences, naming only verified agents.
 *
 * Inputs:
 *   comparison - Result of compareIndicativeQuotes.
 *   now - Unix seconds, for the age of the rate.
 *   purposeLabel - Purpose in words, or null when unknown.
 *
 * Returns:
 *   Display lines and a short spoken summary. Every amount is labelled as an estimate.
 *
 * Errors: None.
 */
export function describeComparison(
  comparison: IndicativeComparison,
  now: bigint,
  purposeLabel: string | null,
): { lines: string[]; spoken: string } {
  const decimals = comparison.rate.tokenDecimals;
  const token = (units: bigint) => `${formatScaled(units, decimals)} USDC`;
  const rupees = (paise: bigint) => `₹${formatRupees(paise)}`;
  const minutes = now > comparison.rate.observedAt ? (now - comparison.rate.observedAt) / 60n : 0n;
  const lines: string[] = [];
  const spoken: string[] = [];
  const updated = new Date(Number(comparison.rate.inrUsd.updatedAt) * 1000).toISOString();
  const rateText = `Reference rate ${rupees(comparison.rate.paisePerToken)} per USDC from Chainlink USDC/USD (chain ${comparison.rate.usdcUsd.chainId.toString(10)}) and INR/USD (chain ${comparison.rate.inrUsd.chainId.toString(10)}), INR/USD updated ${updated} (${minutes.toString(10)} minutes ago).`;
  lines.push(rateText);
  if (comparison.rate.market === "CLOSED") {
    const closed = "Forex markets are closed until Sunday 18:00 New York time. This is the last published level, not a live rate, so these estimates cannot be authorized until the market reopens.";
    lines.push(closed);
    spoken.push(closed);
  }
  const best = comparison.recommended;
  const eligible = comparison.quotes.filter((quote) => quote.eligible);
  if (best === null || best.sendUsdc === null || best.recipientPaise === null || best.feeUsdc === null) {
    const text = "No verified agent can price this payment right now, so I have no indicative quote.";
    lines.push(text);
    spoken.push(text);
  } else {
    const name = agentName(best);
    const text = `Estimate: ${name} would deliver about ${rupees(best.recipientPaise)} for a ${token(best.feeUsdc)} fee, sending ${token(best.sendUsdc)}.`;
    lines.push(text);
    spoken.push(text);
    lines.push(best.terminalSamples === 0
      ? `${name} has no verified settlements yet, so its reliability uses the default estimate.`
      : `${name}: estimated failure ${best.failureBps.toString(10)} bps from ${best.terminalSamples} verified settlements.`);
    for (const other of eligible) {
      if (other.strategy === best.strategy || other.recipientPaise === null || other.feeUsdc === null) continue;
      const delta = other.recipientPaise - best.recipientPaise;
      const otherName = agentName(other);
      const evidence = other.terminalSamples === 0 ? "no verified settlements" : `${other.terminalSamples} verified settlements`;
      let text: string;
      if (delta > 0n && other.trend === "WORSENING" && other.recent !== null && other.earlier !== null) {
        text = `${otherName} offers ${rupees(delta)} more, but its recent reliability has declined: ${other.recent.failures} of its latest ${other.recent.samples} settlements failed, against ${other.earlier.failures} of ${other.earlier.samples} before.`;
        spoken.push(text);
      } else if (delta > 0n) {
        text = `${otherName} offers ${rupees(delta)} more, with estimated failure ${other.failureBps.toString(10)} bps from ${evidence}.`;
      } else {
        text = `${otherName} would deliver ${rupees(-delta)} less, fee ${token(other.feeUsdc)}, ${evidence}.`;
      }
      lines.push(text);
    }
    if (comparison.purposeChoice !== null) {
      const scope = purposeLabel === null ? "Your saved preference" : `Your saved preference for ${purposeLabel} payments`;
      const text = `${scope} (${comparison.purposeChoice.preference}) would favor ${agentName(comparison.purposeChoice.quote)}.`;
      lines.push(text);
      spoken.push(text);
    }
    if (eligible.length >= 2 && eligible.some((quote) => quote.terminalSamples < 10)) {
      lines.push("There is not enough verified history to compare reliability; this rests mainly on price.");
    }
  }
  const unverified = comparison.quotes.filter((quote) => !quote.eligible && quote.ensName === null).length;
  if (unverified > 0) lines.push(`${unverified} agent${unverified === 1 ? "" : "s"} could not be verified or could not price this payment.`);
  lines.push(comparison.liquidity === "PROVIDER_BALANCE"
    ? "These are non-binding estimates. Cashfree's available balance was checked; its transfer charges are unverified and not included. The signed quote comes after you authorize."
    : "These are non-binding estimates. Cashfree funding and transfer charges are unverified and not included. The signed quote comes after you authorize.");
  spoken.push("These are estimates; the signed quote comes after you authorize.");
  return { lines, spoken: spoken.join(" ") };
}

/**
 * Names an agent by its verified ENS name, or by a shortened address when unverified.
 *
 * Inputs:
 *   quote - Indicative quote.
 *
 * Returns:
 *   A display name. No hardcoded fallback name is used.
 *
 * Errors: None.
 */
function agentName(quote: IndicativeQuote): string {
  if (quote.ensName !== null) return quote.ensName;
  return quote.settlerAddress === null ? "An unverified agent" : `Agent ${quote.settlerAddress.slice(0, 6)}…${quote.settlerAddress.slice(-4)}`;
}

/**
 * Returns the larger of two integers.
 *
 * Inputs:
 *   left, right - Integers.
 *
 * Returns:
 *   The larger one.
 *
 * Errors: None.
 */
function maxOf(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

export type AdmissionDeps = {
  /** Fresh, open-market reference rate. A closed market or stale rate refuses execution. */
  readRate: (now: bigint) => Promise<unknown>;
  pool: Pool;
  chainId: bigint;
  vaultAddress: Address;
  settlementToken: Address;
  maxDailyDebitUsdc: bigint;
  discover: (now: bigint) => Promise<VerifiedAgent[]>;
};

export type Admission = { ok: true } | { ok: false; reason: string };

/**
 * Decides whether a signed quote may be assigned or paid, from durable and fresh evidence only.
 *
 * The quote must be the exact selection of a stored auction decision whose live admission was
 * VERIFIED. Its settler must pass the identity gate again now. The quote must fit a freshly built
 * execution policy (authorized debit, fee and recipient minimum, the owner's daily cap including
 * other claimed assignments today, asset, chain and deadline), must not be expired, the forex
 * market must be open with a fresh reference rate, and its
 * settler's current failure estimate must stay inside the authorized profile's cap.
 *
 * Inputs:
 *   deps - Database, vault scope, daily cap and agent discovery.
 *   quote - Signed quote to check.
 *   now - Unix seconds.
 *
 * Returns:
 *   ok, or the first reason the quote is refused.
 *
 * Errors:
 *   DatabaseError - If the database is unavailable. An unverifiable agent is a refusal, not an error.
 */
export async function admitQuote(deps: AdmissionDeps, quote: Quote, now: bigint): Promise<Admission> {
  const domain = { chainId: deps.chainId, verifyingContract: parseAddress(deps.vaultAddress) };
  const digest = parseBytes32(hashQuote(domain, quote));
  const found = await deps.pool.query<{
    live_admission: string | null; selection_mode: string; owner_id: string; recipient_commitment: string;
    settlement_asset: string; max_debit_usdc: string; max_fee_usdc: string; min_inr_paise: string;
    risk_preference: RiskPreference; deadline_seconds: string; quote_settler: string;
  }>(
    `SELECT d.live_admission, d.selection_mode, i.owner_id, i.recipient_commitment, i.settlement_asset,
            i.max_debit_usdc::text AS max_debit_usdc, i.max_fee_usdc::text AS max_fee_usdc,
            i.min_inr_paise::text AS min_inr_paise, i.risk_preference, i.deadline_seconds::text AS deadline_seconds,
            q.settler_address AS quote_settler
       FROM decisions d
       JOIN quotes q ON q.quote_digest = d.selected_quote_digest
       JOIN orders o ON o.order_id = d.order_id
       JOIN intents i ON i.intent_id = o.intent_id
      WHERE d.order_id = $1 AND d.attempt_number = $2 AND d.selected_quote_digest = $3
        AND o.chain_id = $4 AND o.vault_address = $5`,
    [parseBytes32(quote.orderId), amountToDecimalString(quote.attempt), digest, amountToDecimalString(deps.chainId), domain.verifyingContract],
  );
  const row = found.rows[0];
  if (row === undefined) return { ok: false, reason: "NOT_AUCTION_SELECTION" };
  if (row.live_admission !== "VERIFIED" || row.selection_mode === "ABSTAINED") return { ok: false, reason: "ADMISSION_NOT_VERIFIED" };
  const settler = parseAddress(quote.settler);
  if (parseAddress(row.quote_settler) !== settler) return { ok: false, reason: "NOT_AUCTION_SELECTION" };

  let agents: VerifiedAgent[];
  try {
    agents = await deps.discover(now);
  } catch {
    return { ok: false, reason: "IDENTITY_UNAVAILABLE" };
  }
  if (!agents.some((agent) => agent.account === settler && agent.reasons.length === 0 && agent.ensName !== null)) {
    return { ok: false, reason: "IDENTITY_NOT_VERIFIED" };
  }

  const intent = {
    maxDebitUsdc: amountFromDecimalString(row.max_debit_usdc),
    maxFeeUsdc: amountFromDecimalString(row.max_fee_usdc),
    minInrPaise: amountFromDecimalString(row.min_inr_paise),
    deadline: amountFromDecimalString(row.deadline_seconds),
  };
  if (quote.recipientCommitment !== parseBytes32(row.recipient_commitment) ||
      parseAddress(quote.settlementAsset) !== parseAddress(row.settlement_asset) ||
      parseAddress(quote.settlementAsset) !== parseAddress(deps.settlementToken)) {
    return { ok: false, reason: "WRONG_ORDER_BINDING" };
  }
  if (quote.expiry <= now || quote.expiry > intent.deadline) return { ok: false, reason: "EXPIRED_QUOTE" };
  try {
    await deps.readRate(now);
  } catch (error) {
    return { ok: false, reason: error instanceof FxUnavailableError ? error.reason : "FX_UNAVAILABLE" };
  }
  const spent = await deps.pool.query<{ total: string }>(
    `SELECT COALESCE(sum(q.principal_usdc + q.fee_usdc), 0)::text AS total
       FROM decisions d
       JOIN quotes q ON q.quote_digest = d.selected_quote_digest
       JOIN orders o ON o.order_id = d.order_id
       JOIN intents i ON i.intent_id = o.intent_id
      WHERE i.owner_id = $1 AND d.execution_status <> 'NOT_EXECUTED'
        AND d.created_at >= to_timestamp($2) AND d.order_id <> $3`,
    [row.owner_id, utcDayStart(now).toString(10), parseBytes32(quote.orderId)],
  );
  try {
    assertPayoutAuthorized({
      principalUsdc: quote.principalUsdc,
      feeUsdc: quote.feeUsdc,
      amountInrPaise: quote.amountInrPaise,
      maxDebitUsdc: intent.maxDebitUsdc,
      maxFeeUsdc: intent.maxFeeUsdc,
      minInrPaise: intent.minInrPaise,
    });
    assertExecutionPolicy({
      maxOrderAmount: intent.maxDebitUsdc,
      maxDailySpend: deps.maxDailyDebitUsdc,
      maxFee: intent.maxFeeUsdc,
      maxSlippageBps: 0n,
      allowedAssets: [parseAddress(deps.settlementToken)],
      allowedChains: [deps.chainId],
      expiry: intent.deadline,
    }, {
      orderAmountUsdc: quote.principalUsdc + quote.feeUsdc,
      feeUsdc: quote.feeUsdc,
      spentTodayUsdc: amountFromDecimalString(spent.rows[0]?.total ?? "0"),
      asset: parseAddress(quote.settlementAsset),
      chainId: deps.chainId,
      now,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof ProtocolError ? error.code : "POLICY_REJECTED" };
  }
  const profile = profileForPreference(row.risk_preference);
  if (profile !== "BEST_PRICE") {
    const evidence = await readSettlerEvidence(deps.pool, { chainId: deps.chainId, vaultAddress: domain.verifyingContract }, [settler], now);
    const failureBps = estimateFailureBps(evidence.get(settler)?.observations ?? [], now).failureBps;
    const cap = profile === "CONSERVATIVE" ? FAILURE_CAP_BPS.CONSERVATIVE : FAILURE_CAP_BPS.BALANCED;
    if (failureBps > cap) return { ok: false, reason: "RISK_PROFILE_EXCEEDED" };
  }
  return { ok: true };
}

/**
 * Builds the authorizeQuote guard the assignment route and payout handlers require.
 *
 * Inputs:
 *   deps - Admission dependencies.
 *
 * Returns:
 *   A function that is true only when admitQuote admits the quote at the current time.
 *
 * Errors: None when built.
 */
export function quoteAuthorizer(deps: AdmissionDeps): (quote: Quote) => Promise<boolean> {
  return async (quote) => (await admitQuote(deps, quote, BigInt(Math.floor(Date.now() / 1000)))).ok;
}

export type AssignDeps = {
  pool: Pool;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  publicClient: PublicClient;
  chainId: bigint;
  vaultAddress: Address;
  authorizeQuote: (quote: Quote) => Promise<boolean>;
};

export type AssignResult =
  | { status: "SENT"; txHash: Bytes32; quote: Quote }
  | { status: "ALREADY_CLAIMED" | "NOT_STARTED" };

/**
 * Relays the auction's selected quote to the vault, at most once per attempt.
 *
 * The decision is claimed (CLAIMED) in the same transaction that re-checks the live vault order and
 * starts the job's effect fence. Only then is assignQuote sent. A mined receipt moves it to
 * SUBMITTED; a failed or unknown send moves it to RECONCILING and the error propagates so the job is
 * held for reconciliation. Only the observer, on QuoteAssigned for this quote's settler, marks it
 * EXECUTED. A second caller sees any claim and sends nothing; nothing is resent automatically.
 *
 * Inputs:
 *   deps - Database, coordinator clients, vault scope and the authorizeQuote guard.
 *   orderId - Order the decision belongs to.
 *   attempt - Attempt the quote is for.
 *   beginEffect - The worker's effect fence. Returns false when the claim was lost.
 *
 * Returns:
 *   SENT with the transaction hash, ALREADY_CLAIMED, or NOT_STARTED when the fence was refused.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If there is no admitted selection, the guard refuses it, or the
 *   live order no longer matches.
 *   Error - From the relay. The job must then be reconciled from the chain.
 */
export async function assignSelectedQuote(
  deps: AssignDeps,
  orderId: Bytes32,
  attempt: bigint,
  beginEffect: () => Promise<boolean>,
): Promise<AssignResult> {
  const domain = { chainId: deps.chainId, verifyingContract: parseAddress(deps.vaultAddress) };
  const selected = await readSelectedQuote(deps.pool, domain, orderId, attempt);
  if (selected === null) throw new ProtocolError(ProtocolCode.INVALID_POLICY, "No admitted auction selection for this attempt");
  if (selected.executed) return { status: "ALREADY_CLAIMED" };
  if (!await deps.authorizeQuote(selected.quote)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Quote is not approved by the auction admission");
  }
  const call = await buildAssignQuoteCall(domain, selected.quote, selected.signature);
  const claimed = await withTransaction(deps.pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [orderId]);
    const status = await client.query<{ execution_status: string }>(
      "SELECT execution_status FROM decisions WHERE order_id = $1 AND attempt_number = $2 FOR UPDATE",
      [orderId, amountToDecimalString(attempt)],
    );
    if (status.rows[0]?.execution_status !== "NOT_EXECUTED") return "ALREADY_CLAIMED" as const;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const live = await readOrder(deps.publicClient, domain.verifyingContract, orderId);
    const quote = selected.quote;
    if (BigInt(await deps.publicClient.getChainId()) !== deps.chainId || live.state !== "LOCKED" ||
        live.attempt + 1n !== quote.attempt || live.owner !== selected.owner ||
        live.recipientCommitment !== quote.recipientCommitment ||
        quote.principalUsdc + quote.feeUsdc > live.maxDebitUsdc || quote.feeUsdc > live.maxFeeUsdc ||
        quote.amountInrPaise < live.minInrPaise || quote.expiry <= now || live.deadline <= now) {
      throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Live assignment authorization mismatch");
    }
    if (!await beginEffect()) throw new LostClaim();
    await client.query(
      "UPDATE decisions SET execution_status = 'CLAIMED' WHERE order_id = $1 AND attempt_number = $2",
      [orderId, amountToDecimalString(attempt)],
    );
    return "CLAIMED" as const;
  }).catch((error: unknown) => {
    if (error instanceof LostClaim) return "NOT_STARTED" as const;
    throw error;
  });
  if (claimed !== "CLAIMED") return { status: claimed };
  let sent: Awaited<ReturnType<typeof sendVaultCall>>;
  try {
    sent = await sendVaultCall(deps.walletClient, deps.publicClient, call);
  } catch (error) {
    // The transaction may or may not have reached the chain. It stays in reconciliation until the
    // observer sees QuoteAssigned or an operator proves it did not land.
    await deps.pool.query(
      "UPDATE decisions SET execution_status = 'RECONCILING' WHERE order_id = $1 AND attempt_number = $2 AND execution_status = 'CLAIMED'",
      [orderId, amountToDecimalString(attempt)],
    );
    throw error;
  }
  // A mined receipt is a submission, not confirmed execution: only the observed QuoteAssigned is.
  await deps.pool.query(
    "UPDATE decisions SET execution_status = 'SUBMITTED', assignment_tx_hash = $3 WHERE order_id = $1 AND attempt_number = $2 AND execution_status = 'CLAIMED'",
    [orderId, amountToDecimalString(attempt), parseBytes32(sent.txHash)],
  );
  return { status: "SENT", txHash: sent.txHash, quote: selected.quote };
}

/**
 * Raised inside the assignment transaction when the worker's effect fence is refused.
 *
 * Inputs: none.
 *
 * Returns:
 *   An Error named LostClaim. It rolls the claim back.
 *
 * Errors: None.
 */
class LostClaim extends Error {
  constructor() {
    super("Effect claim lost");
    this.name = "LostClaim";
  }
}

/**
 * Rebuilds the decision's selected signed quote and proves it by its stored digest.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   domain - Vault EIP-712 domain.
 *   orderId - Order id.
 *   attempt - Attempt number.
 *
 * Returns:
 *   The quote, its signature, the order owner and whether it was already claimed, or null when the
 *   attempt has no VERIFIED selection.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the rebuilt quote does not hash to the stored digest.
 */
export async function readSelectedQuote(
  pool: Pool,
  domain: { chainId: bigint; verifyingContract: Address },
  orderId: Bytes32,
  attempt: bigint,
): Promise<{ quote: Quote; signature: Signature; owner: Address; executed: boolean } | null> {
  const found = await pool.query<{
    quote_digest: string; settler_address: string; principal_usdc: string; fee_usdc: string; amount_inr_paise: string;
    expiry_seconds: string; nonce: string; signature: string; recipient_commitment: string; settlement_asset: string;
    owner_address: string; execution_status: string;
  }>(
    `SELECT q.quote_digest, q.settler_address, q.principal_usdc::text AS principal_usdc, q.fee_usdc::text AS fee_usdc,
            q.amount_inr_paise::text AS amount_inr_paise, q.expiry_seconds::text AS expiry_seconds, q.nonce::text AS nonce,
            q.signature, i.recipient_commitment, i.settlement_asset, i.owner_address, d.execution_status
       FROM decisions d
       JOIN quotes q ON q.quote_digest = d.selected_quote_digest
       JOIN orders o ON o.order_id = d.order_id
       JOIN intents i ON i.intent_id = o.intent_id
      WHERE d.order_id = $1 AND d.attempt_number = $2 AND d.live_admission = 'VERIFIED'`,
    [parseBytes32(orderId), amountToDecimalString(attempt)],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const quote: Quote = {
    orderId: parseBytes32(orderId),
    attempt,
    settler: parseAddress(row.settler_address),
    recipientCommitment: parseBytes32(row.recipient_commitment),
    settlementAsset: parseAddress(row.settlement_asset),
    principalUsdc: amountFromDecimalString(row.principal_usdc),
    feeUsdc: amountFromDecimalString(row.fee_usdc),
    amountInrPaise: amountFromDecimalString(row.amount_inr_paise),
    expiry: amountFromDecimalString(row.expiry_seconds),
    nonce: amountFromDecimalString(row.nonce),
  };
  if (parseBytes32(hashQuote(domain, quote)) !== parseBytes32(row.quote_digest)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Stored selection does not match its digest");
  }
  return { quote, signature: row.signature as Signature, owner: parseAddress(row.owner_address), executed: row.execution_status !== "NOT_EXECUTED" };
}
