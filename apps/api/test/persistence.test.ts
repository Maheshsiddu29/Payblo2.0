import { enqueuePublish, payoutReference } from "../src/handlers.ts";
import { fenceTreasury, finishTreasury, interruptTreasury, pendingTreasury, readSpend, readTreasuryEvidence, readTreasurySuspensions, recordTreasuryDecision, reserveTreasury } from "../src/dex/treasury-ledger.ts";
import { SwapVenue, type SwapPlan } from "../src/dex/policy.ts";
import { type TreasuryDecision } from "../src/agents/treasury.ts";
import { auditEventFromTreasury } from "../src/integrations/hcs.ts";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { type Address, type Bytes32, OrderState, ProtocolError, ProviderStatus } from "@payblo/shared";
import { buildApp } from "../src/app.ts";
import { type PersistenceConfig, loadPersistenceConfig } from "../src/config.ts";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import {
  IdempotencyConflictError,
  type IntentRequest,
  createIntent,
  recipientHistoryKey,
  readVerifiedPayoutRecipient,
} from "../src/intents.ts";
import {
  JobKind,
  JobState,
  claimJob,
  enqueueJob,
  failJob,
  markEffectStarted,
  readJob,
  recoverExpiredLeases,
  resolveReconciliation,
} from "../src/jobs.ts";

/** Every job kind the legacy worker handles. Claims are filtered to these. */
const LEGACY_TEST_KINDS = Object.values(JobKind);
import {
  DuplicateAttemptError,
  OrderIdentityMismatchError,
  applyChainObservation,
  listOrderAttemptsByState,
  readOrderForPayout,
  recordAttempt,
  recordProviderEvent,
  recordUnresolvedObservation,
} from "../src/orders.ts";
import {
  analyzeRememberedSettler,
  assessPaymentAmount,
  assessRecipient,
  memoryAdviceText,
  paymentModelContext,
  readPaymentContext,
  readSettlerEvidence,
  saveMemoryPreference,
} from "../src/memory.ts";
import { advanceCursor, readCursor } from "../src/chain/observer.ts";
import { setIntentPurpose } from "../src/intelligence/purpose.ts";
import { privateKeyToAccount } from "viem/accounts";
import { ALPHA, GAMMA } from "../src/agents/settler.ts";
import { INR_USD, USDC_USD, readReferenceRate, type FeedRound, type FxConfig } from "../src/market/fx.ts";
import { admitQuote, assignSelectedQuote, quoteAuthorizer, runLiveAuction, type LiveAuctionDeps, type VerifiedAgent } from "../src/market/live.ts";
import { DuplicateQuoteError, recordQuote, readQuote } from "../src/quotes.ts";
import { providerRefHashFor, transferIdFor } from "../src/providers/cashfree.ts";
import { runOnce } from "../src/worker.ts";
import { enqueueAuctions, enqueueReconciliationTick, makePublishReceiptHandler } from "../src/handlers.ts";
import { queueSettlementAudit } from "../src/integrations/hcs.ts";
import type { JobHandler } from "../src/worker.ts";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { sign, privateKeyToAddress } from "viem/accounts";
import { type Quote, hashQuote } from "@payblo/shared";

/**
 * These tests need a real PostgreSQL. They verify row locking, unique
 * constraints and lease recovery, none of which can be checked against a
 * stub. Set TEST_DATABASE_URL to a scratch database; the suite creates its
 * own schema and drops it afterwards, so it never touches tables it did not
 * create.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set, so the persistence suite cannot run"
    : false;

const KEY_HEX = "11".repeat(32);
const TOKEN = "a".repeat(32);
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_OWNER = "0x9999999999999999999999999999999999999999" as Address;
const ASSET = "0x2222222222222222222222222222222222222222" as Address;
const SETTLER = "0x3333333333333333333333333333333333333333" as Address;
const VAULT = "0x4444444444444444444444444444444444444444" as Address;

let pool: Pool;
let schema: string;
let config: PersistenceConfig;

/**
 * Builds persistence settings for the suite.
 *
 * Inputs:
 *   overrides - Environment values to replace.
 *
 * Returns:
 *   The settings, with two callers so owner scoping can be tested.
 *
 * Errors: None.
 */
function testConfig(overrides: Record<string, string> = {}): PersistenceConfig {
  return loadPersistenceConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    RECIPIENT_ENCRYPTION_KEY: KEY_HEX,
    API_TOKENS: `${TOKEN}:demo:${OWNER},${"b".repeat(32)}:other:${OTHER_OWNER}`,
    ...overrides,
  });
}

/**
 * Builds a valid intent request.
 *
 * Inputs:
 *   overrides - Fields to replace.
 *
 * Returns:
 *   A request body.
 *
 * Errors: None.
 */
function intentRequest(overrides: Partial<IntentRequest> = {}): IntentRequest {
  return {
    idempotencyKey: `key-${randomBytes(6).toString("hex")}`,
    recipient: "payee@upi",
    settlementAsset: ASSET,
    maxDebitUsdc: "1000000",
    maxFeeUsdc: "10000",
    minInrPaise: "8000000",
    riskPreference: "BALANCED",
    deadlineSeconds: "4000000000",
    ...overrides,
  };
}

/** A fresh 32-byte hex value. */
function hex32(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}`;
}

/** Current unix seconds. */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/**
 * Creates an intent and the on-chain order that belongs to it.
 *
 * Inputs:
 *   caller - Owner the intent belongs to.
 *
 * Returns:
 *   The intent id and the order id now recorded in the projection.
 *
 * Errors:
 *   ProtocolError - If the generated request is invalid.
 */
async function createIntentWithOrder(
  caller: { ownerId: string; ownerAddress: Address } = { ownerId: "demo", ownerAddress: OWNER },
): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const { record } = await createIntent(pool, config, caller, intentRequest(), nowSeconds());
  const orderId = hex32();
  await withTransaction(pool, (client) =>
    applyChainObservation(client, {
      chainId: 296n,
      txHash: hex32(),
      logIndex: 0,
      blockNumber: 1n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "OrderCreated",
      orderId,
      intentId: record.intentId,
      ownerAddress: caller.ownerAddress,
      vaultAddress: VAULT,
      state: OrderState.LOCKED,
      attempt: 0n,
      settlerAddress: null,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: false,
    }),
  );
  return { intentId: record.intentId, orderId };
}

/**
 * Creates an intent and order, then advances it to ASSIGNED with attempt 1
 * and SETTLER bound, as a real QuoteAssigned observation would.
 *
 * Inputs:
 *   caller - Owner the intent belongs to.
 *
 * Returns:
 *   The intent and order id, now in ASSIGNED.
 *
 * Errors:
 *   ProtocolError - If the generated request is invalid.
 */
async function createAssignedOrder(
  caller: { ownerId: string; ownerAddress: Address } = { ownerId: "demo", ownerAddress: OWNER },
): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const { intentId, orderId } = await createIntentWithOrder(caller);
  await withTransaction(pool, (client) =>
    applyChainObservation(client, {
      chainId: 296n,
      txHash: hex32(),
      logIndex: 0,
      blockNumber: 2n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "QuoteAssigned",
      orderId,
      intentId,
      ownerAddress: caller.ownerAddress,
      vaultAddress: VAULT,
      state: OrderState.ASSIGNED,
      attempt: 1n,
      settlerAddress: SETTLER,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: true,
    }),
  );
  return { intentId, orderId };
}

/**
 * Builds a Quote for one assigned order, with a well-formed but not
 * cryptographically verified signature: recordQuote stores what it is given
 * and leaves verifying the signer to buildAssignQuoteCall, which is already
 * tested separately against real signatures.
 *
 * Inputs:
 *   orderId - Order the quote assigns.
 *   overrides - Fields to replace.
 *
 * Returns:
 *   The quote and a signature shaped like a real one.
 *
 * Errors: None.
 */
function quoteFor(orderId: Bytes32, overrides: Partial<Quote> = {}): { quote: Quote; signature: `0x${string}` } {
  const quote: Quote = {
    orderId,
    attempt: 1n,
    settler: SETTLER,
    recipientCommitment: hex32(),
    settlementAsset: ASSET,
    principalUsdc: 1_000_000n,
    feeUsdc: 10_000n,
    amountInrPaise: 8_000_000n,
    expiry: nowSeconds() + 3600n,
    nonce: BigInt(Math.floor(Math.random() * 1_000_000_000)),
    ...overrides,
  };
  return { quote, signature: `0x${"cd".repeat(65)}` };
}

const WEBHOOK_SECRET = "sandbox-client-secret-for-tests";

/**
 * Signs a webhook body the way Cashfree does, for the webhook route tests.
 *
 * Inputs:
 *   rawBody - Exact body to send.
 *   timestamp - Value for x-webhook-timestamp.
 *
 * Returns:
 *   Headers carrying the timestamp and a valid signature.
 *
 * Errors: None.
 */
function signedWebhookHeaders(rawBody: string, timestamp = "1733450000000"): Record<string, string> {
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(timestamp + rawBody).digest("base64");
  return {
    "content-type": "application/json",
    "x-webhook-timestamp": timestamp,
    "x-webhook-signature": signature,
  };
}

const QUOTE_SETTLER_KEY = `0x${"ee".repeat(32)}` as `0x${string}`;

/**
 * Builds a Quote for one order, actually signed by QUOTE_SETTLER_KEY over
 * its EIP-712 digest, for the route tests that relay through
 * buildAssignQuoteCall and need a signature that recovers correctly.
 *
 * Inputs:
 *   orderId - Order the quote assigns.
 *   domain - chainId and verifyingContract to sign against.
 *   overrides - Fields to replace before signing.
 *
 * Returns:
 *   The quote, signed with settler set to QUOTE_SETTLER_KEY's address.
 *
 * Errors: None.
 */
async function signedQuoteFor(
  orderId: Bytes32,
  domain: { chainId: bigint; verifyingContract: Address },
  overrides: Partial<Quote> = {},
): Promise<{ quote: Quote; signature: `0x${string}` }> {
  const { quote: base } = quoteFor(orderId, {
    settler: privateKeyToAddress(QUOTE_SETTLER_KEY) as Address,
    ...overrides,
  });
  const digest = hashQuote(domain, base);
  const signature = await sign({ hash: digest, privateKey: QUOTE_SETTLER_KEY, to: "hex" });
  return { quote: base, signature };
}

/**
 * Builds a fake payout dependency for POST /quotes/assign: a wallet client
 * that records what it was sent and returns a fixed hash, and a public
 * client that reports it was mined. Never touches a real RPC endpoint.
 *
 * Inputs:
 *   domain - chainId and vaultAddress to report as this payout's target.
 *
 * Returns:
 *   payout - What ApiDeps.payout needs.
 *   sentTransactions - Every argument sendTransaction was called with.
 *
 * Errors: None.
 */
function fakePayout(
  domain: { chainId: bigint; vaultAddress: Address },
  orderId: Bytes32 | null = null,
  webhookSecret: string | null = WEBHOOK_SECRET,
): {
  payout: {
    walletClient: WalletClient<Transport, Chain | undefined, Account>;
    publicClient: PublicClient;
    chainId: bigint;
    vaultAddress: Address;
    authorizeQuote?: (quote: Quote) => Promise<boolean>;
    provider: "cashfree" | "cashfree-simulator";
    webhookSecret: string | null;
  };
  sentTransactions: unknown[];
} {
  const sentTransactions: unknown[] = [];
  const walletClient = {
    sendTransaction: async (args: unknown) => {
      sentTransactions.push(args);
      return hex32();
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  const publicClient = {
    waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 7n }),
    getChainId: async () => Number(domain.chainId),
    readContract: async () => {
      assert.ok(orderId, "A test that relays a quote supplies its order");
      const order = await readOrderForPayout(pool, orderId);
      assert.ok(order);
      return {
        owner: order.ownerAddress, recipientCommitment: order.recipientCommitment,
        maxDebitUsdc: order.maxDebitUsdc, maxFeeUsdc: order.maxFeeUsdc,
        minInrPaise: order.minInrPaise, deadline: order.deadlineSeconds,
        state: 0, attempt: 0n, settler: `0x${"00".repeat(20)}`,
        providerRefHash: `0x${"00".repeat(32)}`, quoteExpiry: 0n, failureVerified: false,
      };
    },
  } as unknown as PublicClient;
  return {
    payout: {
      walletClient,
      publicClient,
      chainId: domain.chainId,
      vaultAddress: domain.vaultAddress,
      authorizeQuote: async () => true,
      provider: webhookSecret === null ? "cashfree-simulator" : "cashfree",
      webhookSecret,
    },
    sentTransactions,
  };
}

/**
 * Records a quote as the selection of a VERIFIED signed auction, as runLiveAuction stores it.
 * Synthetic test data only.
 *
 * Inputs:
 *   orderId - Order of the decision.
 *   quote - Selected signed quote.
 *   signature - Its settler signature.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DatabaseError - If a write fails.
 */
async function storeSelection(orderId: Bytes32, quote: Quote, signature: `0x${string}`): Promise<void> {
  const domain = { chainId: 296n, verifyingContract: VAULT };
  await withTransaction(pool, async (client) => {
    await recordQuote(client, domain, quote, signature);
    await client.query(
      `INSERT INTO decisions (receipt_id, order_id, attempt_number, selection_mode, input_state_hash, fresh_state_hash,
         policy_version, execution_status, selected_quote_digest, live_admission, candidate_set_hash, selected_ens_namehash)
       VALUES ($1,$2,$3,'DETERMINISTIC',$4,$4,'test','NOT_EXECUTED',$5,'VERIFIED',$6,$7)`,
      [hex32(), orderId, quote.attempt.toString(), hex32(), hashQuote(domain, quote), hex32(), hex32()],
    );
  });
}

/**
 * Forces a claimed job's lease to look expired.
 *
 * A restart is indistinguishable from a lease that ran out, so expiring the
 * lease directly is how the restart path is exercised without sleeping.
 *
 * Inputs:
 *   jobId - Job to expire.
 *
 * Returns: nothing.
 *
 * Errors: None specific.
 */
async function expireLease(jobId: string): Promise<void> {
  await pool.query(
    "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1::bigint",
    [jobId],
  );
}


/**
 * Returns the claim token of a job a test has just claimed.
 *
 * Inputs:
 *   job - A job returned by claimJob or readJob while CLAIMED, or null.
 *
 * Returns:
 *   The claim token.
 *
 * Errors:
 *   AssertionError - If there is no job or it carries no token.
 */
function tokenOf(job: { claimToken: string | null } | null | undefined): string {
  assert.ok(job !== null && job !== undefined, "expected a job");
  assert.ok(job.claimToken !== null, "a claimed job must carry its claim token");
  return job.claimToken;
}

describe("persistence", { skip }, () => {
  before(async () => {
    schema = `payblo_test_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();

    pool = createPool(TEST_DATABASE_URL, 10, schema);
    const applied = await runMigrations(pool, { mode: "local-scratch" });
    assert.deepEqual(applied, [
      "001_init.sql",
      "002_chain_cursor.sql",
      "003_claim_fencing.sql",
      "004_monotonic_projection.sql",
      "005_attempt_memory.sql",
      "006_payment_purpose.sql",
      "007_decision_execution.sql",
      "008_customer_payments.sql",
      "009_treasury_execution.sql",
      "010_rapyd_payouts.sql",
      "011_rapyd_fx_confirmation.sql",
      "012_rapyd_economics_review.sql",
      "013_payment_adapter.sql",
      "014_v2_payments.sql",
      "015_v2_usd_settlement.sql",
      "016_v2_lending.sql",
      "017_v2_payment_codes.sql",
      "018_v2_latency_instrumentation.sql",
      "019_v2_operation_integrity.sql",
      "020_v2_remittance_recipients.sql",
      "021_v2_remittance_settlement.sql",
      "022_v2_payout_authorizations.sql",
      "023_v2_beneficiary_registrations.sql",
      "024_v2_price_protection.sql",
      "025_v2_merchant_wallet_access.sql",
      "026_v2_inr_remittance.sql",
      "027_v2_customer_refunds.sql",
    ]);
    config = testConfig();
  });

  after(async () => {
    await pool.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("fences one concurrent treasury reservation and keeps unknown spend across UTC days", async () => {
    const agentId = hex32();
    const wallet = `0x${"dd".repeat(20)}` as Address;
    const scope = { agentId, chainId: 296n, venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET, wallet };
    const tokenOut = `0x${"ee".repeat(20)}` as Address;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const plan: SwapPlan = {
      venue: scope.venue, chainId: scope.chainId, to: VAULT, data: "0x12", value: 0n, amountIn: 60n,
      amountOutMin: 70n, quotedAmountOut: 71n, slippageBps: 100n, feeTier: 100,
      recipient: wallet, tokenIn: ASSET, tokenOut, deadlineSeconds: now + 60n, gasEstimate: 10n, quotedAtMs: Date.now(),
    };
    /**
     * Supplies an independently selected action for the same spending bucket.
     * Inputs: none. Returns: decision with unique ids. Errors: None.
     */
    const decision = (): TreasuryDecision => ({
      decisionId: hex32(), agentId, chainId: scope.chainId, chainKind: "HEDERA", inputStateHash: hex32(),
      candidateSetHash: hex32(), liquidityDeficit: 100n, eligible: [], rejected: [], selected: null, baselineId: null,
      selectionMode: "DETERMINISTIC", confidenceBps: null, probabilitiesBps: null, modelLatencyMs: null,
      inputTokens: null, outputTokens: null, returnedModel: null, fallbackReason: null, policyChecks: [],
      stateSource: "INJECTED", dataKind: "LIVE", executionStatus: "NOT_EXECUTED",
      proposal: { actionId: hex32(), agentId, chainId: scope.chainId, kind: "TOP_UP_SETTLEMENT_TOKEN",
        spendSettlement: plan.amountIn, quote: { chainId: scope.chainId, tokenIn: ASSET, tokenOut, amountIn: 60n,
          expectedOut: 71n, minOut: 70n, expiry: plan.deadlineSeconds, router: VAULT, recipient: wallet,
          estimatedGas: 10n, priceImpactBps: 1n, observedAt: now } },
    });
    /** Reserves with the operator cap. Inputs: choice - selected action. Returns: lease grant. Errors: database failure. */
    const reserve = (choice: TreasuryDecision) => reserveTreasury(
      pool, scope, choice, plan, 100n, 60n, auditEventFromTreasury(choice, agentId, now, "PASSED"),
    );
    const choices = [decision(), decision()];
    const results = await Promise.all(choices.map(reserve));
    assert.equal(results.filter(Boolean).length, 1);
    const winner = choices[results.indexOf(true)]!;
    const id = winner.proposal!.actionId;
    const hash = hex32();
    await fenceTreasury(pool, id, hash);
    await assert.rejects(fenceTreasury(pool, id, hex32()), /lease/);
    await interruptTreasury(pool, id);
    await pool.query("UPDATE treasury_actions SET created_at = now() - interval '2 days' WHERE action_id = $1", [id]);
    assert.equal((await readSpend(pool, scope, ASSET)).pendingSpend, 60n);
    assert.equal((await pendingTreasury(pool, scope))[0]?.tx_hash, hash);
    assert.equal(await reserve(decision()), false);
    const audit = auditEventFromTreasury(winner, agentId, now, "PASSED");
    const evidence = {
      txHash: hash, payer: wallet, plan, blockNumber: 2n, blockHash: hex32(),
      gasUsed: 10n, effectiveGasPrice: 2n, gasCost: 20n, observedAmountIn: 60n, observedAmountOut: 71n,
      payerTokenInAtBlock: 40n, recipientTokenOutAtBlock: 71n, status: "CONFIRMED" as const,
    };
    await Promise.all([finishTreasury(pool, id, evidence, audit), finishTreasury(pool, id, evidence, audit)]);
    assert.equal((await readSpend(pool, scope, ASSET)).pendingSpend, 0n);
    assert.equal((await readSpend(pool, scope, ASSET)).confirmedSpend, 60n);
    assert.equal((await readTreasuryEvidence(pool, [agentId]))[0]?.gas_cost, "20");
    assert.equal(await reserve(winner), false);
    assert.equal(await reserve(decision()), false);
    assert.equal((await pool.query("SELECT 1 FROM outbox WHERE payload->>'transactionHash' = $1", [hash])).rowCount, 1);
    assert.equal(await enqueuePublish(pool), 1);
    assert.equal(await enqueuePublish(pool), 0);
    const held = { ...decision(), proposal: null };
    const suspended: TreasuryDecision = {
      ...held, selected: { localId: "suspend", kind: "SUSPEND_NEW_ORDERS", amountIn: 0n,
        expectedOut: 0n, minOut: 0n, estimatedGas: 0n, slippageBps: 0n, priceImpactBps: null,
        marketAgeSeconds: 0n, spendSettlement: 0n, tokenInDecimals: 0, tokenOutDecimals: 0, quote: null },
    };
    await recordTreasuryDecision(pool, scope, suspended);
    await recordTreasuryDecision(pool, scope, { ...suspended, decisionId: hex32() });
    assert.equal((await readTreasurySuspensions(pool)).has(agentId), true);
    assert.equal((await pool.query("SELECT 1 FROM treasury_actions WHERE agent_id = $1 AND status = 'NO_SWAP'", [agentId])).rowCount, 1);
    assert.equal((await pendingTreasury(pool, scope)).length, 0);
  });


  it("learns from distinct terminal attempts and suggests only a verified eligible alternative", async () => {
    // Test-only lifecycle fixtures in a disposable database. No real payouts
    // or model calls. The production route never writes synthetic outcomes.
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const other = { ownerId: "other", ownerAddress: OTHER_OWNER };
    const scope = { chainId: 296n, vaultAddress: VAULT };
    const alpha = `0x${"a1".repeat(20)}` as Address;
    const beta = `0x${"b2".repeat(20)}` as Address;
    const now = nowSeconds();

    /**
     * Records a complete test lifecycle, or leaves it unresolved.
     * Inputs: owner - Fixture customer; settler - Agent address.
     *   time - Fixture block seconds; outcome - Terminal status or null.
     * Returns: Order ID. Errors: DB/protocol failures.
     */
    async function fixture(owner: typeof caller, settler: Address, time: bigint, outcome: "SUCCESS" | "FINAL_FAILURE" | null) {
      const { intentId, orderId } = await createIntentWithOrder(owner);
      const fields = {
        chainId: 296n, logIndex: 0, txIndex: 0, orderId, intentId, ownerAddress: owner.ownerAddress,
        vaultAddress: VAULT, attempt: 1n, settlerAddress: settler, providerRefHash: null,
        providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
        setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: true,
      } as const;
      await withTransaction(pool, async (tx) => {
        await applyChainObservation(tx, {
          ...fields, txHash: hex32(), blockNumber: 2n, blockHash: hex32(),
          kind: "QuoteAssigned", state: OrderState.ASSIGNED,
        });
        await applyChainObservation(tx, {
          ...fields, txHash: hex32(), blockNumber: 3n, blockHash: hex32(),
          kind: "PaymentInitiated", state: OrderState.PAYING, providerRefHash: hex32(),
          providerStatus: ProviderStatus.INITIATED, setsSettler: false,
        });
        if (outcome === null) return;
        const observation = {
          ...fields, txHash: hex32(), blockNumber: 4n, blockHash: hex32(),
          kind: outcome === "SUCCESS" ? "Settled" : "FinalFailureRecorded",
          state: outcome === "SUCCESS" ? OrderState.SETTLED : OrderState.FINAL_FAILED,
          providerStatus: outcome, terminalFailureVerified: outcome === "FINAL_FAILURE",
          setsSettler: false, setsProviderRefHash: false,
          terminalEvidence: { timestampSeconds: time, debitUsdc: outcome === "SUCCESS" ? 990_000n : null },
        };
        assert.equal((await applyChainObservation(tx, observation)).applied, true);
        assert.equal((await applyChainObservation(tx, observation)).applied, false);
      });
      return orderId;
    }

    // Earlier five alpha successes; two verified final failures among its latest five.
    const ownOrder = await fixture(caller, alpha, now - 1000n, "SUCCESS");
    for (let n = 1; n <= 4; n++) await fixture(n <= 2 ? caller : other, alpha, now - 1000n - BigInt(n), "SUCCESS");
    for (let n = 0; n < 5; n++) await fixture(other, alpha, now - 500n + BigInt(n), n >= 3 ? "FINAL_FAILURE" : "SUCCESS");
    for (let n = 0; n < 5; n++) await fixture(other, beta, now - 400n + BigInt(n), "SUCCESS");
    await fixture(caller, alpha, now - 10n, null);

    await withTransaction(pool, async (tx) => {
      const cursor = await readCursor(tx, scope.chainId, scope.vaultAddress, 1n);
      await advanceCursor(tx, cursor, 4n);
    });
    const context = await readPaymentContext(pool, caller, scope, now);
    assert.equal(context.lastSuccessfulPayment?.orderId, ownOrder);
    assert.equal(context.successfulPayments30Days, "3");
    assert.ok(BigInt(context.unresolvedPayments) >= 1n);
    assert.equal(context.recentOutcomes.length, 3);
    assert.equal(context.observer.recentlyAdvanced, true);
    assert.equal(analyzeRememberedSettler({ ...context, observer: { ...context.observer, recentlyAdvanced: false } }, [alpha,beta]).disposition, "STALE_OBSERVATION");
    const trend = context.agents.find((a) => a.settlerAddress === alpha);
    assert.deepEqual(trend?.recent, { samples: 5, failures: 2, failureBps: 1200 });
    assert.deepEqual(trend?.earlier, { samples: 5, failures: 0, failureBps: 400 });
    assert.equal(trend?.trend, "WORSENING");
    assert.equal(analyzeRememberedSettler(context, [alpha]).disposition, "WORSENING_NO_VERIFIED_ALTERNATIVE");
    const advice = analyzeRememberedSettler(context, [alpha, beta]);
    assert.equal(advice.disposition, "SUGGEST_ELIGIBLE_ALTERNATIVE");
    if (advice.disposition === "SUGGEST_ELIGIBLE_ALTERNATIVE") assert.equal(advice.alternative.settlerAddress, beta);
    const explanation = memoryAdviceText(advice, new Map([[alpha, "alpha.payblo.eth"], [beta, "beta.payblo.eth"]]));
    assert.match(explanation, /latest 5 terminal attempts include 2 final failures, compared with 0/);
    assert.match(explanation, /beta.payblo.eth has 0 final failures/);
    assert.match(explanation, /vault recorded/);
    assert.doesNotMatch(explanation, /guaranteed|INR delivered/);
    const unknown = await readPaymentContext(pool, { ownerId: "other", ownerAddress: OWNER }, scope, now);
    assert.equal(unknown.lastSuccessfulPayment, null);
    assert.equal(analyzeRememberedSettler(unknown, [alpha,beta]).disposition, "NO_PAYMENT_HISTORY");
    assert.equal((await readPaymentContext(pool, caller, { ...scope, chainId: 1n }, now)).recentOutcomes.length, 0);

    const key = recipientHistoryKey(config.recipientKey, caller, "payee@upi");
    assert.notEqual(key, recipientHistoryKey(config.recipientKey, other, "payee@upi"));
    const recipientContext = await readPaymentContext(pool, caller, scope, now, key);
    assert.equal(recipientContext.lastSuccessfulPayment?.orderId, ownOrder);
    assert.equal(assessPaymentAmount(recipientContext, 10_000_000n).disposition, "UNUSUALLY_LARGE");
    assert.equal(assessPaymentAmount(recipientContext, 1_000_000n).disposition, "NO_LARGE_AMOUNT_FLAG");
    assert.equal(assessPaymentAmount(context, 10_000_000n).disposition, "INSUFFICIENT_EVIDENCE");
    const missingKey = recipientHistoryKey(config.recipientKey, caller, "different@upi");
    assert.equal((await readPaymentContext(pool, caller, scope, now, missingKey)).lastSuccessfulPayment, null);

    assert.equal(assessRecipient(recipientContext).disposition, "PREVIOUSLY_PAID");
    assert.equal(assessRecipient(context).disposition, "NOT_RECIPIENT_SCOPED");
    assert.deepEqual(paymentModelContext(recipientContext, 10_000_000n), {
      savedPreference: null, purpose: "UNKNOWN", purposePreference: null, recipient: "PREVIOUSLY_PAID", amount: "UNUSUALLY_LARGE",
    });

    const gamma = `0x${"c3".repeat(20)}` as Address;
    const evidence = await readSettlerEvidence(pool, scope, [alpha, beta, gamma], now);
    assert.equal(evidence.get(alpha)?.terminalSamples, 10);
    assert.equal(evidence.get(alpha)?.observations.filter((item) => item.status === "FINAL_FAILURE").length, 2);
    assert.ok(evidence.get(alpha)?.observations.every((item) => item.origin === "OBSERVED" && item.observedAt !== undefined));
    assert.equal(evidence.get(alpha)?.pending, 1);
    assert.equal(evidence.get(alpha)?.unknown, 0);
    assert.equal(evidence.get(beta)?.terminalSamples, 5);
    assert.deepEqual(evidence.get(gamma), { observations: [], terminalSamples: 0, pending: 0, unknown: 0 });
    assert.equal((await readSettlerEvidence(pool, { ...scope, chainId: 1n }, [alpha], now)).get(alpha)?.terminalSamples, 0);
    assert.equal((await readSettlerEvidence(pool, scope, [alpha], now - 2_000n)).get(alpha)?.terminalSamples, 0);

    await saveMemoryPreference(pool, caller, "CONSERVATIVE");
    assert.equal((await readPaymentContext(pool, caller, scope, now)).explicitRiskPreference, "CONSERVATIVE");
    assert.equal((await readPaymentContext(pool, other, scope, now)).explicitRiskPreference, null);
    await assert.rejects(() => saveMemoryPreference(pool, caller, "anything"), ProtocolError);
    await saveMemoryPreference(pool, caller, null);
    assert.equal((await readPaymentContext(pool, caller, scope, now)).explicitRiskPreference, null);

    const app = buildApp({ deps: { pool, config, chain: scope } });
    try {
      assert.equal((await app.inject({ method: "GET", url: "/memory" })).statusCode, 401);
      const headers = { authorization: `Bearer ${TOKEN}`, origin: "http://localhost:3000" };
      const account = await app.inject({ method: "GET", url: "/memory", headers });
      assert.equal(account.statusCode, 200);
      assert.equal(account.headers["access-control-allow-origin"], headers.origin);
      assert.equal(account.json().chainId, "296");
      assert.equal(account.json().lastSuccessfulPayment.orderId, ownOrder);
      const response = await app.inject({ method: "POST", url: "/memory/recipient", headers, payload: { recipient: "payee@upi" } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.json().lastSuccessfulPayment.orderId, ownOrder);
      assert.ok(!response.body.includes("payee@upi") && !response.body.includes(key));
    } finally { await app.close(); }
  });

  it("stores purposes per owner, keeps corrections, counts only verified outcomes and never changes authorization", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const other = { ownerId: "other", ownerAddress: OTHER_OWNER };
    const scope = { chainId: 296n, vaultAddress: VAULT };
    const settler = `0x${"d4".repeat(20)}` as Address;

    /**
     * Settles or fails one order of the caller through the chain projection. Synthetic test data.
     *
     * Inputs:
     *   owner - Caller that owns the intent.
     *   outcome - SUCCESS, FINAL_FAILURE, or null to stop at PaymentInitiated.
     *
     * Returns:
     *   The intent id.
     *
     * Errors:
     *   AssertionError - If a projection step is not applied.
     */
    async function settle(owner: typeof caller, outcome: "SUCCESS" | "FINAL_FAILURE" | null): Promise<Bytes32> {
      const { intentId, orderId } = await createIntentWithOrder(owner);
      const fields = {
        chainId: 296n, logIndex: 0, txIndex: 0, orderId, intentId, ownerAddress: owner.ownerAddress,
        vaultAddress: VAULT, attempt: 1n, settlerAddress: settler, providerRefHash: null,
        providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
        setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: true,
      } as const;
      await withTransaction(pool, async (tx) => {
        await applyChainObservation(tx, { ...fields, txHash: hex32(), blockNumber: 2n, blockHash: hex32(), kind: "QuoteAssigned", state: OrderState.ASSIGNED });
        await applyChainObservation(tx, {
          ...fields, txHash: hex32(), blockNumber: 3n, blockHash: hex32(), kind: "PaymentInitiated", state: OrderState.PAYING,
          providerRefHash: hex32(), providerStatus: ProviderStatus.INITIATED, setsSettler: false,
        });
        if (outcome === null) return;
        assert.equal((await applyChainObservation(tx, {
          ...fields, txHash: hex32(), blockNumber: 4n, blockHash: hex32(),
          kind: outcome === "SUCCESS" ? "Settled" : "FinalFailureRecorded",
          state: outcome === "SUCCESS" ? OrderState.SETTLED : OrderState.FINAL_FAILED,
          providerStatus: outcome, terminalFailureVerified: outcome === "FINAL_FAILURE",
          setsSettler: false, setsProviderRefHash: false,
          terminalEvidence: { timestampSeconds: nowSeconds() - 100n, debitUsdc: outcome === "SUCCESS" ? 990_000n : null },
        })).applied, true);
      });
      return intentId;
    }

    const paid = await settle(caller, "SUCCESS");
    const failed = await settle(caller, "FINAL_FAILURE");
    const unsettled = await settle(caller, null);
    const otherPaid = await settle(other, "SUCCESS");
    const before = (await pool.query("SELECT request_digest, max_debit_usdc::text, max_fee_usdc::text, min_inr_paise::text, risk_preference, state FROM intents WHERE intent_id = $1", [paid])).rows[0];

    const inferred = await setIntentPurpose(pool, caller, paid, { purpose: "FAMILY_SUPPORT", source: "INFERRED", confidenceBps: 9_100n });
    assert.equal(inferred?.changed, true);
    assert.equal(inferred?.confidenceBps, 9_100);
    assert.equal((await setIntentPurpose(pool, caller, paid, { purpose: "FAMILY_SUPPORT", source: "INFERRED", confidenceBps: 9_100n }))?.changed, false);
    const corrected = await setIntentPurpose(pool, caller, paid, { purpose: "EDUCATION", source: "USER_CONFIRMED" });
    assert.deepEqual(
      { purpose: corrected?.purpose, source: corrected?.source, inferredPurpose: corrected?.inferredPurpose, confidenceBps: corrected?.confidenceBps },
      { purpose: "EDUCATION", source: "USER_CONFIRMED", inferredPurpose: "FAMILY_SUPPORT", confidenceBps: null },
    );
    const notOverridden = await setIntentPurpose(pool, caller, paid, { purpose: "BUSINESS", source: "EXPLICIT" });
    assert.equal(notOverridden?.purpose, "EDUCATION");
    assert.equal(notOverridden?.changed, false);
    await setIntentPurpose(pool, caller, failed, { purpose: "EDUCATION", source: "EXPLICIT" });
    await setIntentPurpose(pool, caller, unsettled, { purpose: "EDUCATION", source: "EXPLICIT" });
    assert.equal(await setIntentPurpose(pool, other, paid, { purpose: "OTHER", source: "USER_CONFIRMED" }), null);
    await setIntentPurpose(pool, other, otherPaid, { purpose: "EDUCATION", source: "USER_CONFIRMED" });
    await assert.rejects(
      () => pool.query("UPDATE intents SET purpose_confidence_bps = 5000 WHERE intent_id = $1", [paid]),
      /intents_purpose_confidence_inferred/,
    );

    const after = (await pool.query("SELECT request_digest, max_debit_usdc::text, max_fee_usdc::text, min_inr_paise::text, risk_preference, state FROM intents WHERE intent_id = $1", [paid])).rows[0];
    assert.deepEqual(after, before);

    const now = nowSeconds();
    const context = await readPaymentContext(pool, caller, scope, now);
    assert.deepEqual({ successful: context.purposes.EDUCATION?.successful, failed: context.purposes.EDUCATION?.failed }, { successful: 1, failed: 1 });
    assert.equal(context.purposes.FAMILY_SUPPORT, undefined);
    assert.ok(context.recentOutcomes.some((row) => row.purpose === "EDUCATION" && row.purposeSource === "USER_CONFIRMED"));
    const otherContext = await readPaymentContext(pool, other, scope, now);
    assert.equal(otherContext.purposes.EDUCATION?.successful, 1);
    assert.equal(otherContext.purposes.EDUCATION?.failed, 0);

    await saveMemoryPreference(pool, caller, "CONSERVATIVE", "EDUCATION");
    await saveMemoryPreference(pool, caller, "BEST_PRICE", "PERSONAL_TRANSFER");
    await saveMemoryPreference(pool, caller, "BALANCED");
    const preferred = await readPaymentContext(pool, caller, scope, now);
    assert.deepEqual(preferred.purposePreferences, { ANY: "BALANCED", EDUCATION: "CONSERVATIVE", PERSONAL_TRANSFER: "BEST_PRICE" });
    assert.equal(preferred.explicitRiskPreference, "BALANCED");
    assert.deepEqual((await readPaymentContext(pool, other, scope, now)).purposePreferences, {});
    await assert.rejects(() => saveMemoryPreference(pool, caller, "CONSERVATIVE", "UNKNOWN"), ProtocolError);
    await saveMemoryPreference(pool, caller, null, "PERSONAL_TRANSFER");
    await saveMemoryPreference(pool, caller, null);
    assert.deepEqual((await readPaymentContext(pool, caller, scope, now)).purposePreferences, { EDUCATION: "CONSERVATIVE" });
    await saveMemoryPreference(pool, caller, null, "EDUCATION");

    const app = buildApp({ deps: { pool, config, chain: scope } });
    try {
      const headers = { authorization: `Bearer ${TOKEN}` };
      const partial = await app.inject({ method: "POST", url: "/intelligence/purpose", headers, payload: { text: "school fees", final: false } });
      assert.equal(partial.json().status, "SKIPPED");
      const explicit = await app.inject({ method: "POST", url: "/intelligence/purpose", headers, payload: { text: "school fees for Ravi", final: true } });
      assert.equal(explicit.json().purpose, "EDUCATION");
      assert.equal(explicit.json().source, "EXPLICIT");
      const cancelled = await app.inject({ method: "PUT", url: `/intents/${unsettled}/purpose`, headers, payload: { text: "rent, actually don't send it", final: true } });
      assert.equal(cancelled.json().stored, null);
      const correction = await app.inject({ method: "PUT", url: `/intents/${unsettled}/purpose`, headers, payload: { correction: "no, it's for rent" } });
      assert.equal(correction.json().stored.purpose, "RENT_AND_BILLS");
      assert.equal(correction.json().stored.inferredPurpose, "EDUCATION");
      const unclear = await app.inject({ method: "PUT", url: `/intents/${unsettled}/purpose`, headers, payload: { correction: "hmm" } });
      assert.equal(unclear.statusCode, 409);
      const foreign = await app.inject({ method: "PUT", url: `/intents/${otherPaid}/purpose`, headers, payload: { purpose: "OTHER" } });
      assert.equal(foreign.statusCode, 404);
      const bad = await app.inject({ method: "PUT", url: `/intents/${unsettled}/purpose`, headers, payload: { purpose: "UNKNOWN" } });
      assert.equal(bad.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it("payment intelligence classifies finalized requests, suggests per-owner preferences and stores nothing", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const scope = { chainId: 296n, vaultAddress: VAULT };
    const app = buildApp({ deps: { pool, config, chain: scope } });
    const intentsBefore = (await pool.query("SELECT count(*)::int AS n FROM intents")).rows[0]?.n;
    const outcomesBefore = (await pool.query("SELECT count(*)::int AS n FROM attempt_outcomes")).rows[0]?.n;
    try {
      const headers = { authorization: `Bearer ${TOKEN}` };
      const otherHeaders = { authorization: `Bearer ${"b".repeat(32)}` };
      const post = (payload: Record<string, unknown>, auth = headers) =>
        app.inject({ method: "POST", url: "/intelligence/payment", headers: auth, payload });
      const base = { text: "send 20 USDC to Ravi for school fees", final: true, riskPreference: "BALANCED", preferenceSource: "DEFAULT" };

      assert.equal((await app.inject({ method: "POST", url: "/intelligence/payment", payload: base })).statusCode, 401);
      assert.equal((await post({ ...base, riskPreference: "RISKY" })).statusCode, 400);
      assert.deepEqual((await post({ ...base, final: false })).json(), { skipped: true, reason: "PARTIAL" });
      assert.deepEqual((await post({ ...base, text: "send 20 for school fees, actually don't send it" })).json(), { skipped: true, reason: "CANCELLED" });

      const saved = await app.inject({ method: "PUT", url: "/memory/preference", headers, payload: { riskPreference: "CONSERVATIVE", purposeText: "always the most reliable for tuition" } });
      assert.equal(saved.statusCode, 200);
      assert.equal((await app.inject({ method: "PUT", url: "/memory/preference", headers, payload: { riskPreference: "BALANCED", purposeText: "for rent or business" } })).statusCode, 409);

      const tuition = await post({ ...base, recipient: "payee@upi", debitUsdc: "20000000" });
      assert.equal(tuition.statusCode, 200);
      const insight = tuition.json();
      assert.equal(insight.purpose, "EDUCATION");
      assert.equal(insight.purposeSource, "EXPLICIT");
      assert.equal(insight.riskSuggestion.suggested, "CONSERVATIVE");
      assert.equal(insight.riskSuggestion.scope, "PURPOSE");
      assert.equal(insight.authorizes, false);
      assert.equal(insight.quotes, "UNAVAILABLE");
      assert.equal(insight.market, null);
      assert.equal(tuition.headers["cache-control"], "no-store");
      assert.ok(!tuition.body.includes("payee@upi"));

      const other = (await post({ ...base, recipient: "payee@upi" }, otherHeaders)).json();
      assert.equal(other.riskSuggestion, null);

      const corrected = (await post({ ...base, purposeCorrection: "no, it's for rent" })).json();
      assert.equal(corrected.purpose, "RENT_AND_BILLS");
      assert.equal(corrected.purposeSource, "USER_CONFIRMED");
      assert.equal(corrected.riskSuggestion, null);
      assert.equal((await post({ ...base, purposeCorrection: "hmm" })).statusCode, 409);
      const confirmed = (await post({ ...base, text: "send 20 USDC to Ravi", purpose: "EDUCATION" })).json();
      assert.equal(confirmed.purposeSource, "USER_CONFIRMED");
      assert.equal(confirmed.riskSuggestion.suggested, "CONSERVATIVE");

      const unknown = (await post({ ...base, text: "send 20 USDC to Ravi" })).json();
      assert.equal(unknown.purpose, "UNKNOWN");
      assert.equal(unknown.clarify, "Is this payment for education? Your saved preference depends on it.");
      await saveMemoryPreference(pool, caller, null, "EDUCATION");
      const plain = (await post({ ...base, text: "send 20 USDC to Ravi" })).json();
      assert.equal(plain.clarify, null);
      assert.doesNotMatch(plain.announce ?? "", /Is this payment for/);
    } finally {
      await app.close();
    }
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM intents")).rows[0]?.n, intentsBefore);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM attempt_outcomes")).rows[0]?.n, outcomesBefore);
  });

  it("runs the signed auction only for a verified locked order and keeps it inside the authorization", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const registry = `0x${"77".repeat(20)}` as Address;
    const keys = {
      ALPHA: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      GAMMA: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    } as const;
    const verified = (strategy: typeof ALPHA, key: `0x${string}`): VerifiedAgent => ({
      strategy,
      ensName: strategy.ensName,
      account: privateKeyToAccount(key).address.toLowerCase() as Address,
      ensNamehash: `0x${"ab".repeat(32)}`,
      bond: { totalBondUsdc: 10_000_000_000n, reservedBondUsdc: 0n, availableBondUsdc: 10_000_000_000n, active: true, registered: true },
      reasons: [],
    });
    const agents = [verified(ALPHA, keys.ALPHA), verified(GAMMA, keys.GAMMA)];
    const fxConfig: FxConfig = {
      usdcUsd: { rpcUrl: "https://usdc.invalid", chainId: 1n, address: `0x${"88".repeat(20)}` as Address, description: USDC_USD },
      inrUsd: { rpcUrl: "https://inr.invalid", chainId: 56n, address: `0x${"99".repeat(20)}` as Address, description: INR_USD },
      maxAgeSeconds: 90_000n,
      tokenDecimals: 6,
      // Synthetic: the session is held open so the test does not depend on the weekday it runs.
      marketOpen: () => marketOpen,
    };
    let age = 600n;
    let marketOpen = true;
    const readFeed = async (feed: { description: string }): Promise<FeedRound> => ({
      chainId: feed.description === USDC_USD ? 1n : 56n,
      description: feed.description, decimals: 8, roundId: 5n, answeredInRound: 5n, updatedAt: nowSeconds() - age,
      answer: feed.description === USDC_USD ? 100_000_000n : 1_200_000n,
    });

    /**
     * Creates an intent and its LOCKED order projection with realistic limits. Synthetic test data.
     *
     * Inputs: none.
     *
     * Returns:
     *   Ids and the stored recipient commitment.
     *
     * Errors:
     *   DatabaseError - If a write fails.
     */
    async function lockedIntent() {
      const { record } = await createIntent(pool, config, caller, intentRequest({ maxDebitUsdc: "100000000", maxFeeUsdc: "3000000", minInrPaise: "780000" }), nowSeconds());
      const orderId = hex32();
      await withTransaction(pool, (tx) => applyChainObservation(tx, {
        chainId: 296n, txHash: hex32(), logIndex: 0, blockNumber: 1n, blockHash: hex32(), txIndex: 0, kind: "OrderCreated",
        orderId, intentId: record.intentId, ownerAddress: OWNER, vaultAddress: VAULT, state: OrderState.LOCKED, attempt: 0n,
        settlerAddress: null, providerRefHash: null, providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
        setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: false,
      }));
      return { orderId, commitment: record.recipientCommitment };
    }

    /**
     * Fakes the settlement-chain reads: the vault order and registry bonds. No RPC is contacted.
     *
     * Inputs:
     *   chainOrder - Order fields getOrder returns.
     *
     * Returns:
     *   A PublicClient with readContract only.
     *
     * Errors: None.
     */
    function chainClient(chainOrder: Record<string, unknown>): PublicClient {
      return {
        readContract: async ({ functionName }: { functionName: string }) => {
          if (functionName === "getOrder") return chainOrder;
          if (functionName === "totalBondOf" || functionName === "availableBond") return 10_000_000_000n;
          if (functionName === "reservedBondOf") return 0n;
          return true;
        },
      } as unknown as PublicClient;
    }

    const first = await lockedIntent();
    // intents.deadline_seconds is the absolute deadline, and the vault must hold the same one.
    const deadline = 4_000_000_000n;
    const chainOrder = {
      owner: OWNER, recipientCommitment: first.commitment, maxDebitUsdc: 100_000_000n, maxFeeUsdc: 3_000_000n,
      minInrPaise: 780_000n, deadline, state: 0, attempt: 0n, settler: `0x${"00".repeat(20)}`,
      providerRefHash: `0x${"00".repeat(32)}`, quoteExpiry: 0n, failureVerified: false,
    };
    const deps: LiveAuctionDeps = {
      pool, client: chainClient(chainOrder), chainId: 296n, vaultAddress: VAULT, settlementToken: ASSET, registry,
      maxDailyDebitUsdc: config.maxDailyDebitUsdc, fx: fxConfig, readFeed, discover: async () => agents,
      ensCall: async () => "0x",
      resolve: async (name) => ({
        ensName: name, ensNamehash: `0x${"ab".repeat(32)}`, records: {} as never, parentExpiry: null, nameExpiry: null,
        effectiveExpiry: null, owner: null, resolver: null, reasons: [],
      }),
      signers: new Map([["ALPHA", keys.ALPHA], ["GAMMA", keys.GAMMA]]),
    };

    assert.equal(await enqueueAuctions(pool, { rpcUrl: "x", chainId: 296n, vaultAddress: VAULT, settlementToken: ASSET, startBlock: 0n, confirmations: 0n }) >= 1, true);
    const result = await runLiveAuction(deps, first.orderId, nowSeconds());
    assert.equal(result.status, "DECIDED");
    const decision = result.decision!;
    assert.equal(decision.executionStatus, "NOT_EXECUTED");
    assert.equal(decision.liveAdmission, "VERIFIED");
    assert.equal(decision.stateSource, "INJECTED");
    assert.notEqual(decision.selectedCandidateId, null);
    const selected = decision.rank.eligible.find((item) => item.offer.candidateId === decision.selectedCandidateId)!;
    assert.ok(selected.offer.signed.quote.feeUsdc <= 3_000_000n);
    assert.ok(selected.offer.signed.quote.amountInrPaise >= 780_000n);
    assert.ok(selected.offer.signed.quote.principalUsdc + selected.offer.signed.quote.feeUsdc <= 100_000_000n);
    assert.ok(selected.offer.signed.quote.expiry <= deadline);
    const stored = (await pool.query(
      "SELECT execution_status, attempt_number::text AS attempt, live_admission, selected_quote_digest FROM decisions WHERE order_id = $1",
      [first.orderId],
    )).rows;
    assert.deepEqual(stored, [{ execution_status: "NOT_EXECUTED", attempt: "1", live_admission: "VERIFIED", selected_quote_digest: decision.selectedCandidateId }]);
    const identity = (await pool.query("SELECT selected_ens_name, selected_ens_namehash FROM decisions WHERE order_id = $1", [first.orderId])).rows[0];
    assert.ok(["alpha.payblo.eth", "gamma.payblo.eth"].includes(identity?.selected_ens_name));
    assert.equal(identity?.selected_ens_namehash, `0x${"ab".repeat(32)}`);
    // quotes holds exactly the selected quote for the attempt, as PR #5's readQuote requires.
    assert.equal((await readQuote(pool, first.orderId, 1n))?.settlerAddress, selected.offer.signed.quote.settler.toLowerCase());
    assert.equal((await pool.query("SELECT state FROM orders WHERE order_id = $1", [first.orderId])).rows[0]?.state, "LOCKED");
    assert.equal((await pool.query("SELECT 1 FROM jobs WHERE kind = 'ASSIGN_QUOTE' AND order_id = $1", [first.orderId])).rowCount, 1);
    assert.equal((await runLiveAuction(deps, first.orderId, nowSeconds())).reason, "ALREADY_DECIDED");

    // The admission guard reads the stored selection, a fresh identity check and a fresh policy.
    const selectedQuote = selected.offer.signed.quote;
    const admission = {
      readRate: (now: bigint) => readReferenceRate(fxConfig, now, readFeed),
      pool, chainId: 296n, vaultAddress: VAULT, settlementToken: ASSET, maxDailyDebitUsdc: config.maxDailyDebitUsdc, discover: async () => agents,
    };
    assert.deepEqual(await admitQuote(admission, selectedQuote, nowSeconds()), { ok: true });
    assert.deepEqual(await admitQuote(admission, { ...selectedQuote, nonce: selectedQuote.nonce + 1n }, nowSeconds()), { ok: false, reason: "NOT_AUCTION_SELECTION" });
    const lapsed = agents.map((agent) => ({ ...agent, ensName: null, reasons: ["EXPIRED"] }));
    assert.deepEqual(await admitQuote({ ...admission, discover: async () => lapsed }, selectedQuote, nowSeconds()), { ok: false, reason: "IDENTITY_NOT_VERIFIED" });
    assert.deepEqual(await admitQuote(admission, selectedQuote, selectedQuote.expiry), { ok: false, reason: "EXPIRED_QUOTE" });
    assert.deepEqual(await admitQuote({ ...admission, maxDailyDebitUsdc: 1n }, selectedQuote, nowSeconds()), { ok: false, reason: "BUDGET_EXCEEDED" });
    marketOpen = false;
    assert.deepEqual(await admitQuote(admission, selectedQuote, nowSeconds()), { ok: false, reason: "MARKET_CLOSED" });
    marketOpen = true;

    // Assignment is claimed once and relayed once; a second caller sends nothing.
    const sends: unknown[] = [];
    const coordinator = (fail: boolean) => ({
      walletClient: {
        sendTransaction: async (args: unknown) => {
          sends.push(args);
          if (fail) throw new Error("relay timed out");
          return hex32();
        },
      } as unknown as WalletClient<Transport, Chain | undefined, Account>,
      publicClient: {
        getChainId: async () => 296,
        waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 9n }),
        readContract: async () => chainOrder,
      } as unknown as PublicClient,
    });
    const assignDeps = { pool, chainId: 296n, vaultAddress: VAULT, authorizeQuote: quoteAuthorizer(admission), ...coordinator(false) };
    const sent = await assignSelectedQuote(assignDeps, first.orderId, 1n, async () => true);
    assert.equal(sent.status, "SENT");
    assert.equal(sends.length, 1);
    assert.equal((await assignSelectedQuote(assignDeps, first.orderId, 1n, async () => true)).status, "ALREADY_CLAIMED");
    assert.equal(sends.length, 1);
    // A mined relay receipt is a submission, not confirmed execution, and is never published as one.
    const submitted = (await pool.query("SELECT execution_status, assignment_tx_hash FROM decisions WHERE order_id = $1", [first.orderId])).rows[0];
    assert.equal(submitted?.execution_status, "SUBMITTED");
    assert.equal(submitted?.assignment_tx_hash, sent.status === "SENT" ? sent.txHash.toLowerCase() : null);
    assert.equal(await queueSettlementAudit(pool, { orderId: first.orderId, attempt: "1", success: true, txHash: hex32(), terminalSeconds: nowSeconds() }), null);

    // The verified terminal outcome updates agent memory and queues one HCS audit event.
    const settler = selectedQuote.settler.toLowerCase() as Address;
    const fields = {
      chainId: 296n, logIndex: 0, txIndex: 0, orderId: first.orderId, intentId: (await readOrderForPayout(pool, first.orderId))!.intentId,
      ownerAddress: OWNER, vaultAddress: VAULT, attempt: 1n, settlerAddress: settler, providerRefHash: null,
      providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: true,
    } as const;
    const settledTx = hex32();
    const settledAt = nowSeconds() - 30n;
    const providerRefHash = hex32();
    const assignedTx = hex32();
    await withTransaction(pool, async (tx) => {
      await applyChainObservation(tx, { ...fields, txHash: assignedTx, blockNumber: 2n, blockHash: hex32(), kind: "QuoteAssigned", state: OrderState.ASSIGNED });
      await applyChainObservation(tx, { ...fields, txHash: hex32(), blockNumber: 3n, blockHash: hex32(), kind: "PaymentInitiated", state: OrderState.PAYING, providerRefHash, providerStatus: ProviderStatus.INITIATED, setsSettler: false });
      await applyChainObservation(tx, {
        ...fields, txHash: settledTx, blockNumber: 4n, blockHash: hex32(), kind: "Settled", state: OrderState.SETTLED,
        providerStatus: ProviderStatus.SUCCESS, setsSettler: false, setsProviderRefHash: false,
        terminalEvidence: { timestampSeconds: settledAt, debitUsdc: selectedQuote.principalUsdc + selectedQuote.feeUsdc },
      });
    });
    assert.deepEqual((await pool.query("SELECT execution_status, assignment_tx_hash FROM decisions WHERE order_id = $1", [first.orderId])).rows[0], {
      execution_status: "EXECUTED", assignment_tx_hash: assignedTx,
    });
    const memory = await readSettlerEvidence(pool, { chainId: 296n, vaultAddress: VAULT }, [settler], nowSeconds());
    assert.equal(memory.get(settler)?.terminalSamples, 1);
    const queued = (await pool.query("SELECT receipt_id, payload FROM outbox WHERE topic = 'hcs' AND payload->>'orderId' = $1", [first.orderId])).rows;
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.payload.eventType, "SETTLEMENT_CONFIRMED");
    assert.equal(queued[0]?.payload.transactionHash, settledTx);
    assert.equal(queued[0]?.payload.selectedCandidateId, decision.selectedCandidateId);
    const receiptId = queued[0]?.receipt_id as string;
    assert.equal((await pool.query("SELECT 1 FROM jobs WHERE kind = 'PUBLISH_RECEIPT' AND dedupe_key = $1", [`publish:${receiptId}`])).rowCount, 1);
    const publishJob = { dedupeKey: `publish:${receiptId}` } as Parameters<JobHandler>[0];
    const context = { pool, config, beginEffect: async () => true };
    const ambiguousId = "0.0.5@1.000000002";
    const ambiguous = makePublishReceiptHandler({ config: { network: "testnet", topicId: "0.0.1234" }, transport: async () => ({ transactionId: ambiguousId, sequenceNumber: null, consensusTimestamp: null, outcome: "UNKNOWN" }) });
    await assert.rejects(() => ambiguous(publishJob, context), /AMBIGUOUS; reconcile/);
    assert.deepEqual((await pool.query("SELECT state, last_error FROM outbox WHERE receipt_id = $1", [receiptId])).rows[0], {
      state: "PENDING", last_error: `AMBIGUOUS (HCS transaction ${ambiguousId})`,
    });
    const publish = makePublishReceiptHandler({ config: { network: "testnet", topicId: "0.0.1234" }, transport: async () => ({ transactionId: "0.0.5@1.2", sequenceNumber: "7", consensusTimestamp: "1.2", outcome: "CONSENSUS" }) });
    await publish(publishJob, context);
    await publish(publishJob, {
      ...context,
      /** Detects any second attempt to take a submit fence for a published receipt. */
      async beginEffect() { throw new Error("A published receipt must not begin another send"); },
    });
    assert.deepEqual((await pool.query("SELECT state, published_ref FROM outbox WHERE receipt_id = $1", [receiptId])).rows[0], { state: "PUBLISHED", published_ref: "0.0.5@1.2" });
    await recordProviderEvent(pool, {
      provider: "cashfree", providerEventId: "receipt-provider-fixture", providerRefHash,
      providerStatus: ProviderStatus.SUCCESS, payloadDigest: hex32(),
    });
    const receiptApi = buildApp({ deps: { pool, config } });
    try {
      const receipt = await receiptApi.inject({
        method: "GET", url: `/orders/${first.orderId}`,
        headers: { authorization: `Bearer ${TOKEN}`, origin: "http://localhost:3000" },
      });
      assert.equal(receipt.statusCode, 200);
      assert.equal(receipt.headers["access-control-allow-origin"], "http://localhost:3000");
      const settlement = receipt.json().settlement;
      assert.equal(settlement.provider, "CASHFREE_SANDBOX");
      assert.equal(settlement.debitUsdc, (selectedQuote.principalUsdc + selectedQuote.feeUsdc).toString());
      assert.equal(settlement.feeUsdc, selectedQuote.feeUsdc.toString());
      assert.equal(settlement.recipientPaise, selectedQuote.amountInrPaise.toString());
      assert.equal(settlement.hcs.txId, "0.0.5-1-000000002");
      assert.equal(settlement.hcs.receiptId, receiptId);
    } finally { await receiptApi.close(); }


    // An unknown relay result stays claimed for reconciliation and is never resent.
    const third = await lockedIntent();
    const thirdChain = { ...chainOrder, recipientCommitment: third.commitment };
    assert.equal((await runLiveAuction({ ...deps, client: chainClient(thirdChain) }, third.orderId, nowSeconds())).status, "DECIDED");
    const failing = { ...assignDeps, ...coordinator(true), publicClient: { ...coordinator(true).publicClient, readContract: async () => thirdChain } as unknown as PublicClient };
    await assert.rejects(() => assignSelectedQuote(failing, third.orderId, 1n, async () => true), /relay timed out/);
    assert.equal((await pool.query("SELECT execution_status FROM decisions WHERE order_id = $1", [third.orderId])).rows[0]?.execution_status, "RECONCILING");
    const before = sends.length;
    assert.equal((await assignSelectedQuote(failing, third.orderId, 1n, async () => true)).status, "ALREADY_CLAIMED");
    assert.equal(sends.length, before);
    // Later worker tests claim any runnable job, so this test's queued jobs are removed.
    await pool.query("DELETE FROM jobs WHERE kind IN ('RUN_AUCTION', 'ASSIGN_QUOTE', 'PUBLISH_RECEIPT')");

    const second = await lockedIntent();
    await assert.rejects(
      () => runLiveAuction({ ...deps, client: chainClient({ ...chainOrder, recipientCommitment: second.commitment, maxFeeUsdc: 9_000_000n }) }, second.orderId, nowSeconds()),
      /not a locked match/,
    );
    await assert.rejects(
      () => runLiveAuction({ ...deps, client: chainClient({ ...chainOrder, recipientCommitment: second.commitment, state: 2 }) }, second.orderId, nowSeconds()),
      /not a locked match/,
    );
    age = 100_000n;
    const staleRun = await runLiveAuction({ ...deps, client: chainClient({ ...chainOrder, recipientCommitment: second.commitment }) }, second.orderId, nowSeconds());
    assert.deepEqual({ status: staleRun.status, reason: staleRun.reason }, { status: "SKIPPED", reason: "STALE" });
    age = 600n;
    marketOpen = false;
    const closedRun = await runLiveAuction({ ...deps, client: chainClient({ ...chainOrder, recipientCommitment: second.commitment }) }, second.orderId, nowSeconds());
    assert.deepEqual({ status: closedRun.status, reason: closedRun.reason }, { status: "SKIPPED", reason: "MARKET_CLOSED" });
    marketOpen = true;
    assert.equal((await pool.query("SELECT 1 FROM decisions WHERE order_id = $1", [second.orderId])).rowCount, 0);

    age = 600n;
    const app = buildApp({
      deps: {
        pool, config, chain: { chainId: 296n, vaultAddress: VAULT },
        market: { readRate: (now, options) => readReferenceRate(fxConfig, now, readFeed, options), readAgents: async () => agents, settlementToken: ASSET },
      },
    });
    try {
      const origin = "http://localhost:3000";
      const preflight = await app.inject({
        method: "OPTIONS", url: "/intelligence/payment",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
      });
      assert.equal(preflight.statusCode, 204);
      assert.equal(preflight.headers["access-control-allow-origin"], origin);
      assert.equal((await app.inject({ method: "OPTIONS", url: "/intelligence/payment", headers: { origin: "https://untrusted.example" } })).statusCode, 403);
      const headers = { authorization: `Bearer ${TOKEN}`, origin };
      const body = { text: "send 100 USDC to Ravi for school fees", final: true, riskPreference: "BALANCED", preferenceSource: "DEFAULT", amountUsdc: "100000000", expirySeconds: "3600" };
      const indicative = (await app.inject({ method: "POST", url: "/intelligence/payment", headers, payload: body })).json();
      assert.equal(indicative.quotes, "INDICATIVE");
      assert.equal(indicative.market.status, "INDICATIVE");
      assert.equal(indicative.market.binding, false);
      assert.equal(indicative.market.rate.paisePerToken, "8333");
      assert.equal(indicative.market.rate.usdcUsd.answer, "100000000");
      assert.equal(indicative.market.rate.inrUsd.answer, "1200000");
      assert.match(indicative.market.trustedFx.paiseNumerator, /^[0-9]+$/);
      assert.ok(BigInt(indicative.market.feeCeilingUsdc) > 0n);
      assert.ok(["alpha.payblo.eth", "gamma.payblo.eth"].includes(indicative.market.recommendedName));
      assert.ok(indicative.lines.some((line: string) => /^Estimate: /.test(line)));
      assert.match(indicative.announce, /These are estimates; the signed quote comes after you authorize\./);
      assert.equal(indicative.authorizes, false);
      age = 100_000n;
      const stale = (await app.inject({ method: "POST", url: "/intelligence/payment", headers, payload: body })).json();
      assert.equal(stale.market.status, "UNAVAILABLE");
      assert.equal(stale.market.reason, "STALE");
      assert.match(stale.market.lastUpdatedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(stale.quotes, "UNAVAILABLE");
      assert.ok(stale.lines.some((line: string) => /The last Chainlink INR\/USD update was at .* \(STALE\)\. It is not a live rate/.test(line)));
      age = 600n;
      marketOpen = false;
      const closed = (await app.inject({ method: "POST", url: "/intelligence/payment", headers, payload: body })).json();
      assert.equal(closed.quotes, "MARKET_CLOSED");
      assert.equal(closed.market.status, "MARKET_CLOSED");
      assert.equal(closed.market.rate.market, "CLOSED");
      assert.equal(closed.market.trustedFx, null);
      assert.equal(closed.market.feeCeilingUsdc, null);
      assert.ok(closed.lines.some((line: string) => /Forex markets are closed/.test(line)));
      marketOpen = true;
    } finally {
      await app.close();
    }
  });

  it("payout recipient gate requires the exact live initiated order and rejects ciphertext transplant", async () => {
    // Isolated test database and injected read-only chain fixture, not a payout.
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const { intentId, orderId } = await createIntentWithOrder(caller);
    const providerRefHash = hex32();
    const fields = {
      chainId: 296n, logIndex: 0, txIndex: 0, orderId, intentId, ownerAddress: OWNER,
      vaultAddress: VAULT, attempt: 1n, settlerAddress: SETTLER, providerRefHash: null,
      providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: true,
    } as const;
    await withTransaction(pool, async (tx) => {
      await applyChainObservation(tx, {
        ...fields, txHash: hex32(), blockNumber: 2n, blockHash: hex32(),
        kind: "QuoteAssigned", state: OrderState.ASSIGNED,
      });
      await applyChainObservation(tx, {
        ...fields, txHash: hex32(), blockNumber: 3n, blockHash: hex32(),
        kind: "PaymentInitiated", state: OrderState.PAYING, providerRefHash,
        providerStatus: ProviderStatus.INITIATED, setsSettler: false,
      });
    });
    const row = (await pool.query("SELECT * FROM intents WHERE intent_id = $1", [intentId])).rows[0]!;
    const live = {
      owner: OWNER, recipientCommitment: row.recipient_commitment,
      maxDebitUsdc: BigInt(row.max_debit_usdc), maxFeeUsdc: BigInt(row.max_fee_usdc),
      minInrPaise: BigInt(row.min_inr_paise), deadline: BigInt(row.deadline_seconds),
      state: 2, attempt: 1n, settler: SETTLER, providerRefHash,
      quoteExpiry: 4_000_000_000n, failureVerified: false,
    };
    const scope = { chainId: 296n, vaultAddress: VAULT, settlementToken: ASSET };
    const expected = { orderId, intentId, attempt: 1n, settlerAddress: SETTLER, providerRefHash };
    /**
     * Supplies read-only chain responses for a test.
     * Inputs: overrides - Changed live order fields; chainId - Fixture chain; token - Fixture asset.
     * Returns: Injected public client. Errors: None.
     */
    function rpc(overrides = {}, chainId = 296, token = ASSET): PublicClient {
      return {
        getChainId: async () => chainId,
        readContract: async ({ functionName }: { functionName: string }) =>
          functionName === "settlementToken" ? token : { ...live, ...overrides },
      } as unknown as PublicClient;
    }
    assert.equal(await readVerifiedPayoutRecipient(pool, config.recipientKey, rpc(), scope, expected), "payee@upi");
    for (const overrides of [
      { state: 3 }, { state: 5 }, { owner: OTHER_OWNER }, { providerRefHash: hex32() },
      { recipientCommitment: hex32() }, { attempt: 2n }, { maxDebitUsdc: live.maxDebitUsdc + 1n },
    ]) {
      await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc(overrides), scope, expected), ProtocolError);
    }
    await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc({}, 1), scope, expected), ProtocolError);
    await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc({}, 296, SETTLER), scope, expected), ProtocolError);
    await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc(), scope, { ...expected, intentId: hex32() }), ProtocolError);

    const other = (await createIntent(pool, config, caller, intentRequest({ recipient: "different@upi" }), nowSeconds())).record;
    // Transplant a completely valid GCM ciphertext, IV, tag and salt. Its
    // authentication alone is valid; the on-chain commitment must reject it.
    await pool.query(`UPDATE intents i SET recipient_ciphertext = other.recipient_ciphertext,
      recipient_iv = other.recipient_iv, recipient_tag = other.recipient_tag, recipient_salt = other.recipient_salt
      FROM intents other WHERE i.intent_id = $1 AND other.intent_id = $2`, [intentId, other.intentId]);
    await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc(), scope, expected), /Recipient binding verification failed/);
    await pool.query("UPDATE orders SET state = 'RECONCILING', provider_status = 'UNKNOWN' WHERE order_id = $1", [orderId]);
    await assert.rejects(() => readVerifiedPayoutRecipient(pool, config.recipientKey, rpc(), scope, expected), /No matching initiated payout attempt/);
  });

  it("applies migrations once and reports nothing outstanding on a second run", async () => {
    assert.deepEqual(await runMigrations(pool, { mode: "local-scratch" }), []);
  });

  it("rejects a fraction or an out-of-range amount instead of rounding it", async () => {
    // NUMERIC(78, 0) would round 1.5 to 2 before the check ran, which would
    // silently increase a debit, and it would admit 78-digit values above
    // uint256 max. The domain must refuse all of those.
    const refused = [
      "-1",
      "1.5",
      "0.0001",
      // uint256 max plus one.
      "115792089237316195423570985008687907853269984665640564039457584007913129639936",
    ];
    for (const value of refused) {
      await assert.rejects(
        () => pool.query(`SELECT (${value})::uint256`),
        /uint256/,
        `${value} must be refused by the uint256 domain`,
      );
    }

    const uint256Max =
      "115792089237316195423570985008687907853269984665640564039457584007913129639935";
    const accepted = await pool.query<{ value: string }>(
      `SELECT (${uint256Max})::uint256::text AS value`,
    );
    assert.equal(accepted.rows[0]?.value, uint256Max);
  });

  it("returns the same intent when one idempotency key is replayed", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();

    const first = await createIntent(pool, config, caller, request, nowSeconds());
    const second = await createIntent(pool, config, caller, request, nowSeconds());

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.record.intentId, first.record.intentId);

    const count = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM intents WHERE owner_id = $1 AND idempotency_key = $2",
      [caller.ownerId, request.idempotencyKey],
    );
    assert.equal(count.rows[0]?.total, "1");
  });

  it("rejects one idempotency key reused for a different payout", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();
    await createIntent(pool, config, caller, request, nowSeconds());

    await assert.rejects(
      () =>
        createIntent(
          pool,
          config,
          caller,
          { ...request, maxDebitUsdc: "2000000" },
          nowSeconds(),
        ),
      IdempotencyConflictError,
    );
  });

  it("creates exactly one intent when duplicate requests arrive concurrently", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        createIntent(pool, config, caller, request, nowSeconds()),
      ),
    );

    const ids = new Set(results.map((result) => result.record.intentId));
    assert.equal(ids.size, 1, "concurrent duplicates must resolve to one intent");
    assert.equal(results.filter((result) => !result.replayed).length, 1);

    const count = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM intents WHERE owner_id = $1 AND idempotency_key = $2",
      [caller.ownerId, request.idempotencyKey],
    );
    assert.equal(count.rows[0]?.total, "1");
  });

  it("refuses a request that would pass the owner's daily cap", async () => {
    const caller = { ownerId: "capped", ownerAddress: OWNER };
    const capped = testConfig({ MAX_DAILY_DEBIT_USDC: "1500000" });

    await createIntent(pool, capped, caller, intentRequest(), nowSeconds());

    await assert.rejects(
      () => createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "BUDGET_EXCEEDED",
    );
  });

  it("lets only one of two concurrent requests through a cap that fits one", async () => {
    const caller = { ownerId: `race-${randomBytes(4).toString("hex")}`, ownerAddress: OWNER };
    const capped = testConfig({ MAX_DAILY_DEBIT_USDC: "1000000" });

    const results = await Promise.allSettled([
      createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
      createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
    ]);

    const accepted = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(accepted.length, 1, "the cap must admit exactly one");
    assert.equal(refused.length, 1);
  });

  it("records an attempt number once per order", async () => {
    const { orderId } = await createIntentWithOrder();

    await recordAttempt(pool, { orderId, attemptNumber: 1n, settlerAddress: SETTLER });
    await assert.rejects(
      () => recordAttempt(pool, { orderId, attemptNumber: 1n, settlerAddress: SETTLER }),
      DuplicateAttemptError,
    );

    // The next attempt is accepted, so a reroute is still possible.
    await recordAttempt(pool, { orderId, attemptNumber: 2n, settlerAddress: SETTLER });

    await assert.rejects(
      () => recordAttempt(pool, { orderId, attemptNumber: 0n, settlerAddress: SETTLER }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "ATTEMPT_NOT_INCREASING",
    );
  });

  it("refuses to reuse a provider reference on another attempt or order", async () => {
    const first = await createIntentWithOrder();
    const second = await createIntentWithOrder();
    const providerRefHash = hex32();

    await recordAttempt(pool, {
      orderId: first.orderId,
      attemptNumber: 1n,
      settlerAddress: SETTLER,
      providerRefHash,
    });

    await assert.rejects(
      () =>
        recordAttempt(pool, {
          orderId: first.orderId,
          attemptNumber: 2n,
          settlerAddress: SETTLER,
          providerRefHash,
        }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "DUPLICATE_PROVIDER_REF",
    );

    await assert.rejects(
      () =>
        recordAttempt(pool, {
          orderId: second.orderId,
          attemptNumber: 1n,
          settlerAddress: SETTLER,
          providerRefHash,
        }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "DUPLICATE_PROVIDER_REF",
    );
  });

  it("applies one chain log once even when it is observed twice", async () => {
    const { intentId, orderId } = await createIntentWithOrder();
    const txHash = hex32();

    const observation = {
      chainId: 296n,
      txHash,
      logIndex: 3,
      blockNumber: 2n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "QuoteAssigned",
      orderId,
      intentId,
      ownerAddress: OWNER,
      vaultAddress: VAULT,
      state: OrderState.ASSIGNED,
      attempt: 1n,
      settlerAddress: SETTLER,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: true,
    } as const;

    const first = await withTransaction(pool, (client) =>
      applyChainObservation(client, observation),
    );
    const second = await withTransaction(pool, (client) =>
      applyChainObservation(client, observation),
    );

    assert.equal(first.applied, true);
    assert.equal(second.applied, false);

    const receipts = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM chain_receipts WHERE order_id = $1",
      [orderId],
    );
    // One for the OrderCreated in the helper, one for this log.
    assert.equal(receipts.rows[0]?.total, "2");

    const order = await pool.query<{ state: string; attempt: string }>(
      "SELECT state, attempt::text AS attempt FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "ASSIGNED");
    assert.equal(order.rows[0]?.attempt, "1");
  });

  it("rejects a stale observation instead of moving the projection backward", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 5n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    // A log from block 2, earlier than the block 5 state already applied: a
    // reorg replaying history, or a batch processed out of order, not a new
    // effect. Reported as a fresh log (a different transaction hash), so the
    // receipt insert itself does not reject it; only the order update must.
    const stale = await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "AssignmentInvalidated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.LOCKED,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: false,
        setsSettler: true,
        setsProviderRefHash: false,
        recordsAttempt: false,
      }),
    );
    assert.equal(stale.applied, false);

    const order = await pool.query<{ state: string; settler_address: string }>(
      "SELECT state, settler_address FROM orders WHERE order_id = $1",
      [orderId],
    );
    // The block 5 state survives untouched; the stale log never moved it
    // back to LOCKED or cleared its settler.
    assert.equal(order.rows[0]?.state, "ASSIGNED");
    assert.equal(order.rows[0]?.settler_address, SETTLER);
  });

  it("preserves the settler through PaymentInitiated instead of erasing it", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const providerRefHash = hex32();
    // PaymentInitiated's own ABI names no settler; this is the bug the
    // remediation closed: a blind update would have set settler_address to
    // null here.
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "PaymentInitiated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.PAYING,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash,
        providerStatus: ProviderStatus.INITIATED,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: false,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const order = await pool.query<{ state: string; settler_address: string }>(
      "SELECT state, settler_address FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "PAYING");
    assert.equal(order.rows[0]?.settler_address, SETTLER);

    // The attempt row carries the provider reference PaymentInitiated bound,
    // and the settler QuoteAssigned bound, atomically with the projection.
    const attempt = await pool.query<{ settler_address: string; provider_ref_hash: string }>(
      "SELECT settler_address, provider_ref_hash FROM attempts WHERE order_id = $1 AND attempt_number = 1",
      [orderId],
    );
    assert.equal(attempt.rows[0]?.settler_address, SETTLER);
    assert.equal(attempt.rows[0]?.provider_ref_hash, providerRefHash);
  });

  it("preserves the attempt number through OrderCancelled instead of resetting it to zero", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    // OrderCancelled's own ABI names no attempt at all; a blind update would
    // have reset it to zero.
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "OrderCancelled",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.CANCELLED,
        attempt: 0n,
        settlerAddress: null,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: false,
        setsSettler: false,
        setsProviderRefHash: false,
        recordsAttempt: false,
      }),
    );

    const order = await pool.query<{ state: string; attempt: string }>(
      "SELECT state, attempt::text AS attempt FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "CANCELLED");
    assert.equal(order.rows[0]?.attempt, "1");
  });

  it("fences concurrent receipt reuse before another order can be inserted", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const first = (await createIntent(pool, config, caller, intentRequest(), nowSeconds())).record;
    const second = (await createIntent(pool, config, caller, intentRequest(), nowSeconds())).record;
    const observation = {
      chainId: 296n, txHash: hex32(), logIndex: 3, blockNumber: 1n, blockHash: hex32(), txIndex: 0,
      kind: "OrderCreated", orderId: hex32(), intentId: first.intentId, ownerAddress: OWNER,
      vaultAddress: VAULT, state: OrderState.LOCKED, attempt: 0n, settlerAddress: null,
      providerRefHash: null, providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: false,
    } as const;
    const conflicting = { ...observation, orderId: hex32(), intentId: second.intentId };
    const results = await Promise.allSettled([
      withTransaction(pool, (client) => applyChainObservation(client, observation)),
      withTransaction(pool, (client) => applyChainObservation(client, conflicting)),
    ]);
    const accepted = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(accepted.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]?.reason instanceof OrderIdentityMismatchError);
    const rows = await pool.query("SELECT order_id FROM orders WHERE order_id = ANY($1)", [[observation.orderId, conflicting.orderId]]);
    assert.equal(rows.rowCount, 1);
  });

  it("rechecks identity when concurrent creation observations race for the same order id", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const first = (await createIntent(pool, config, caller, intentRequest(), nowSeconds())).record;
    const second = (await createIntent(pool, config, caller, intentRequest(), nowSeconds())).record;
    const observation = {
      chainId: 296n, txHash: hex32(), logIndex: 3, blockNumber: 1n, blockHash: hex32(), txIndex: 0,
      kind: "OrderCreated", orderId: hex32(), intentId: first.intentId, ownerAddress: OWNER,
      vaultAddress: VAULT, state: OrderState.LOCKED, attempt: 0n, settlerAddress: null,
      providerRefHash: null, providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: false,
    } as const;
    const conflicting = { ...observation, txHash: hex32(), intentId: second.intentId };
    const results = await Promise.allSettled([
      withTransaction(pool, (client) => applyChainObservation(client, observation)),
      withTransaction(pool, (client) => applyChainObservation(client, conflicting)),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.ok(rejected?.reason instanceof OrderIdentityMismatchError);
    const receipts = await pool.query("SELECT tx_hash FROM chain_receipts WHERE order_id = $1", [observation.orderId]);
    assert.equal(receipts.rowCount, 1);
  });

  it("rejects forged owners and non-creation events before inserting a new order", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const { record } = await createIntent(pool, config, caller, intentRequest(), nowSeconds());
    const observation = {
      chainId: 296n, txHash: hex32(), logIndex: 3, blockNumber: 1n, blockHash: hex32(), txIndex: 0,
      kind: "OrderCreated", orderId: hex32(), intentId: record.intentId, ownerAddress: OTHER_OWNER,
      vaultAddress: VAULT, state: OrderState.LOCKED, attempt: 0n, settlerAddress: null,
      providerRefHash: null, providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: false,
    } as const;
    await assert.rejects(() => withTransaction(pool, (client) => applyChainObservation(client, observation)), OrderIdentityMismatchError);
    await assert.rejects(() => withTransaction(pool, (client) => applyChainObservation(client, {
      ...observation, kind: "QuoteAssigned", ownerAddress: OWNER,
    })), OrderIdentityMismatchError);
    assert.equal((await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [observation.orderId])).rowCount, 0);
    assert.equal((await pool.query("SELECT 1 FROM chain_receipts WHERE tx_hash = $1", [observation.txHash])).rowCount, 0);
  });

  it("refuses an observation whose owner, intent, chain or vault disagrees with what is recorded", async () => {
    const { intentId, orderId } = await createIntentWithOrder();
    const otherIntent = await createIntentWithOrder({ ownerId: "other", ownerAddress: OTHER_OWNER });

    await assert.rejects(
      () =>
        withTransaction(pool, (client) =>
          applyChainObservation(client, {
            chainId: 296n,
            txHash: hex32(),
            logIndex: 0,
            blockNumber: 2n,
            blockHash: hex32(),
            txIndex: 0,
            kind: "QuoteAssigned",
            orderId,
            // Same order id, but the intent a second, unrelated order
            // belongs to: must never silently relink an existing order.
            intentId: otherIntent.intentId,
            ownerAddress: OWNER,
            vaultAddress: VAULT,
            state: OrderState.ASSIGNED,
            attempt: 1n,
            settlerAddress: SETTLER,
            providerRefHash: null,
            providerStatus: ProviderStatus.NONE,
            terminalFailureVerified: false,
            setsAttempt: true,
            setsSettler: true,
            setsProviderRefHash: true,
            recordsAttempt: true,
          }),
        ),
      OrderIdentityMismatchError,
    );

    const order = await pool.query<{ intent_id: string; state: string }>(
      "SELECT intent_id, state FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.intent_id, intentId);
    assert.equal(order.rows[0]?.state, "LOCKED");
  });

  it("queues one job per dedupe key", async () => {
    const { intentId } = await createIntentWithOrder();
    const dedupeKey = `observe:${intentId}`;

    const first = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey, intentId });
    const second = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey, intentId });

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.jobId, first.jobId);
  });

  it("never hands one job to two workers", async () => {
    const dedupeKey = `single:${randomBytes(6).toString("hex")}`;
    await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    const claims = await Promise.all([
      claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS),
      claimJob(pool, "worker-b", 30, LEGACY_TEST_KINDS),
      claimJob(pool, "worker-c", 30, LEGACY_TEST_KINDS),
    ]);

    const claimed = claims.filter((job) => job !== null && job.dedupeKey === dedupeKey);
    assert.equal(claimed.length, 1, "exactly one worker may hold the job");
  });

  it("returns an unstarted job to pending after a restart", async () => {
    const dedupeKey = `unstarted:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    const claimed = await claimJob(pool, "worker-that-died", 30, LEGACY_TEST_KINDS);
    assert.equal(claimed?.jobId, jobId);
    await expireLease(jobId);

    const recovered = await recoverExpiredLeases(pool);
    assert.equal(recovered.returnedToPending >= 1, true);

    const job = await readJob(pool, jobId);
    assert.equal(job?.state, JobState.PENDING);
    assert.equal(job?.effectStarted, false);

    // It is runnable again, because nothing external had happened.
    const reclaimed = await claimJob(pool, "worker-b", 30, LEGACY_TEST_KINDS);
    assert.equal(reclaimed?.jobId, jobId);
  });

  it("quarantines a job whose effect had started and never resends it", async () => {
    const dedupeKey = `started:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "START_PAYOUT", dedupeKey });

    const died = await claimJob(pool, "worker-that-died", 30, LEGACY_TEST_KINDS);
    assert.equal(await markEffectStarted(pool, jobId, tokenOf(died)), true);
    await expireLease(jobId);

    const recovered = await recoverExpiredLeases(pool);
    assert.equal(recovered.quarantined >= 1, true);

    const job = await readJob(pool, jobId);
    assert.equal(job?.state, JobState.NEEDS_RECONCILIATION);
    assert.equal(job?.effectStarted, true);

    // The crucial property: a job that may already have moved money is not
    // runnable, so nothing resends the payout.
    const claims: (string | null)[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claimed = await claimJob(pool, "worker-b", 30, LEGACY_TEST_KINDS);
      claims.push(claimed?.jobId ?? null);
    }
    assert.equal(claims.includes(jobId), false, "a quarantined job must not be claimable");
  });

  it("closes a quarantined job only through reconciliation", async () => {
    const dedupeKey = `reconcile:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "START_PAYOUT", dedupeKey });
    await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
    const held = await readJob(pool, jobId);
    await markEffectStarted(pool, jobId, tokenOf(held));
    await expireLease(jobId);
    await recoverExpiredLeases(pool);

    assert.equal(
      await resolveReconciliation(pool, jobId, "DONE", "provider confirmed the transfer"),
      true,
    );
    assert.equal((await readJob(pool, jobId))?.state, JobState.DONE);
    // A second resolution changes nothing, so a replayed reconciliation is safe.
    assert.equal(await resolveReconciliation(pool, jobId, "FAILED", "late"), false);
    await assert.rejects(
      () => resolveReconciliation(pool, jobId, "RETRY" as "DONE", "x"),
      /DONE or FAILED/,
    );
  });

  it("retries a handler that failed before its effect started", async () => {
    const dedupeKey = `retry:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "OBSERVE_ORDER",
      dedupeKey,
      maxAttempts: 3,
    });

    await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
    assert.equal(await failJob(pool, jobId, tokenOf(await readJob(pool, jobId)), "read timed out"), JobState.PENDING);

    const job = await readJob(pool, jobId);
    assert.equal(job?.attemptsMade, 1);
    assert.equal(job?.lastError, "read timed out");
  });

  it("stops retrying once the attempt budget is spent", async () => {
    const dedupeKey = `budget:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "OBSERVE_ORDER",
      dedupeKey,
      maxAttempts: 1,
    });

    await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
    assert.equal(await failJob(pool, jobId, tokenOf(await readJob(pool, jobId)), "still failing"), JobState.FAILED);
    assert.equal((await readJob(pool, jobId))?.state, JobState.FAILED);
  });

  it("quarantines rather than retries a handler that failed after its effect", async () => {
    const dedupeKey = `after:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "START_PAYOUT",
      dedupeKey,
      maxAttempts: 5,
    });

    const claimed = await claimJob(pool, "worker-a", 30, LEGACY_TEST_KINDS);
    await markEffectStarted(pool, jobId, tokenOf(claimed));
    assert.equal(
      await failJob(pool, jobId, tokenOf(claimed), "provider connection dropped"),
      JobState.NEEDS_RECONCILIATION,
    );
  });

  it("runs a handler through the worker and marks the job done", async () => {
    const dedupeKey = `handled:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    let sawLease = false;
    const handlers: Record<string, JobHandler> = {
      OBSERVE_ORDER: async (_job, context) => {
        sawLease = await context.beginEffect();
      },
    };

    const tick = await runOnce({ pool, config, handlers, workerId: "worker-a" });
    assert.equal(tick.outcome, "completed");
    assert.equal(sawLease, true);
    assert.equal((await readJob(pool, jobId))?.state, JobState.DONE);
  });

  it("never claims a job whose kind has no handler, and never treats it as done", async () => {
    const dedupeKey = `unhandled:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "NOT_REGISTERED", dedupeKey });

    const tick = await runOnce({ pool, config, handlers: {}, workerId: "worker-a" });
    assert.equal(tick.outcome, "idle");
    const job = await readJob(pool, jobId);
    assert.equal(job?.state, JobState.PENDING);
    assert.equal(job?.attemptsMade, 0);
    assert.equal(job?.lastError, null);
  });

  it("reports ready once the schema is current", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const ready = await app.inject({ method: "GET", url: "/readyz" });
      assert.equal(ready.statusCode, 200);
      assert.equal(ready.json().status, "ready");
      assert.equal(typeof ready.json().jobs, "object");
      assert.equal(typeof ready.json().unresolvedObservations, "number");
      assert.equal(ready.json().observer, null);
    } finally {
      await app.close();
    }
  });

  it("reports observer lag and unresolved reconciliation work once a vault is configured", async () => {
    const chainId = 296n;
    const vaultAddress = `0x${"e1".repeat(20)}` as Address;
    await recordUnresolvedObservation(pool, {
      chainId,
      txHash: `0x${randomBytes(32).toString("hex")}` as Bytes32,
      logIndex: 0,
      kind: "OrderCreated",
      orderId: null,
      reason: "No IntentConsumed log in this range named this order",
    });
    await withTransaction(pool, (tx) => readCursor(tx, chainId, vaultAddress, 10n));

    const app = buildApp({ deps: { pool, config, chain: { chainId, vaultAddress } } });
    try {
      const before = await app.inject({ method: "GET", url: "/readyz" });
      const body = before.json();
      assert.equal(body.status, "ready");
      assert.ok(body.unresolvedObservations >= 1);
      assert.equal(body.observer.chainId, chainId.toString());
      assert.equal(body.observer.vaultAddress, vaultAddress);
      assert.equal(body.observer.lastScannedBlock, "9");
      assert.equal(typeof body.observer.lastAdvancedAt, "string");
    } finally {
      await app.close();
    }
  });

  it("accepts an intent over HTTP and reads it back without the recipient", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const request = intentRequest();
      const created = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: request,
      });
      assert.equal(created.statusCode, 201);
      const body = created.json();
      assert.equal(body.replayed, false);
      assert.equal(body.orderId, null);
      // Amounts cross the wire as canonical decimal strings, never numbers.
      assert.equal(body.maxDebitUsdc, "1000000");

      const replay = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: request,
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json().intentId, body.intentId);

      const read = await app.inject({
        method: "GET",
        url: `/orders/${body.intentId}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(read.statusCode, 200);
      const view = read.json();
      assert.equal(view.order, null);
      assert.equal(view.intent.intentId, body.intentId);
      assert.equal(JSON.stringify(view).includes("payee@upi"), false);

      // Another owner's token must not reveal that the id exists.
      const foreign = await app.inject({
        method: "GET",
        url: `/orders/${body.intentId}`,
        headers: { authorization: `Bearer ${"b".repeat(32)}` },
      });
      assert.equal(foreign.statusCode, 404);

      const anonymous = await app.inject({ method: "GET", url: `/orders/${body.intentId}` });
      assert.equal(anonymous.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it("rejects an invalid intent body with a protocol code, not a 500", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const bad = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: intentRequest({ maxDebitUsdc: "0" }),
      });
      assert.equal(bad.statusCode, 422);
      assert.equal(bad.json().error, "BUDGET_EXCEEDED");

      const malformed = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: intentRequest({ maxDebitUsdc: "01" }),
      });
      assert.equal(malformed.statusCode, 422);
      assert.equal(malformed.json().error, "AMOUNT_FORMAT");

      const notAnObject = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        payload: "[]",
      });
      assert.equal(notAnObject.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it("refuses an order id that is not 32 bytes", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/orders/0x1234",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(response.statusCode, 422);
      assert.equal(response.json().error, "INVALID_ADDRESS");
    } finally {
      await app.close();
    }
  });

  it("persists a quote and reads back its economics by order and attempt", async () => {
    const { orderId } = await createAssignedOrder();
    const { quote, signature } = quoteFor(orderId);
    const domain = { chainId: 296n, verifyingContract: VAULT };

    await recordQuote(pool, domain, quote, signature);

    const record = await readQuote(pool, orderId, 1n);
    assert.ok(record !== null);
    assert.equal(record.settlerAddress, SETTLER);
    assert.equal(record.principalUsdc, quote.principalUsdc);
    assert.equal(record.feeUsdc, quote.feeUsdc);
    assert.equal(record.amountInrPaise, quote.amountInrPaise);
  });

  it("returns null from readQuote when no quote was ever assigned for that attempt", async () => {
    const { orderId } = await createAssignedOrder();
    const record = await readQuote(pool, orderId, 2n);
    assert.equal(record, null);
  });

  it("rejects recording the same signed quote twice", async () => {
    const { orderId } = await createAssignedOrder();
    const { quote, signature } = quoteFor(orderId);
    const domain = { chainId: 296n, verifyingContract: VAULT };

    await recordQuote(pool, domain, quote, signature);
    await assert.rejects(() => recordQuote(pool, domain, quote, signature), DuplicateQuoteError);
  });

  it("records a payout-provider event once and ignores a repeat of the same provider event id", async () => {
    const providerRefHash = hex32();
    const event = {
      provider: "cashfree",
      providerEventId: `evt-${randomBytes(6).toString("hex")}`,
      providerRefHash,
      providerStatus: ProviderStatus.INITIATED,
      payloadDigest: hex32(),
    };

    await recordProviderEvent(pool, event);
    // A duplicate read (e.g. a retried webhook) must be a no-op, not a
    // second row or a thrown unique-violation.
    await recordProviderEvent(pool, event);

    const rows = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM provider_events WHERE provider_event_id = $1",
      [event.providerEventId],
    );
    assert.equal(rows.rows[0]?.total, "1");
  });

  it("reads an order for payout with its sealed recipient and invariant fields", async () => {
    const { intentId, orderId } = await createAssignedOrder();

    const order = await readOrderForPayout(pool, orderId);
    assert.ok(order !== null);
    assert.equal(order.orderId, orderId);
    assert.equal(order.intentId, intentId);
    assert.equal(order.state, OrderState.ASSIGNED);
    assert.equal(order.attempt, 1n);
    assert.equal(order.settlerAddress, SETTLER);
    assert.equal(order.settlementAsset, ASSET);
    assert.ok(Buffer.isBuffer(order.sealedRecipient.ciphertext));
    assert.ok(order.sealedRecipient.ciphertext.length > 0);
  });

  it("returns null from readOrderForPayout for an order id that does not exist", async () => {
    const order = await readOrderForPayout(pool, hex32());
    assert.equal(order, null);
  });

  it("lists only the orders currently in the requested state", async () => {
    const { orderId: assignedOrderId } = await createAssignedOrder();
    const { orderId: lockedOrderId } = await createIntentWithOrder();

    const assigned = await listOrderAttemptsByState(pool, OrderState.ASSIGNED);
    assert.ok(assigned.some((entry) => entry.orderId === assignedOrderId && entry.attempt === 1n));
    assert.ok(!assigned.some((entry) => entry.orderId === lockedOrderId));

    const locked = await listOrderAttemptsByState(pool, OrderState.LOCKED);
    assert.ok(locked.some((entry) => entry.orderId === lockedOrderId));
    assert.ok(!locked.some((entry) => entry.orderId === assignedOrderId));
  });

  it("answers 503 for POST /quotes/assign when no payout provider is configured", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const { orderId } = await createIntentWithOrder();
      const domain = { chainId: 296n, verifyingContract: VAULT };
      const { quote, signature } = await signedQuoteFor(orderId, domain);

      const response = await app.inject({
        method: "POST",
        url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          quote: {
            ...quote,
            attempt: quote.attempt.toString(),
            principalUsdc: quote.principalUsdc.toString(),
            feeUsdc: quote.feeUsdc.toString(),
            amountInrPaise: quote.amountInrPaise.toString(),
            expiry: quote.expiry.toString(),
            nonce: quote.nonce.toString(),
          },
          signature,
        },
      });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error, "PAYOUT_NOT_CONFIGURED");
    } finally {
      await app.close();
    }
  });

  it("persists a valid approved quote before relay, schedules payout only when observed", async () => {
    const { orderId, intentId } = await createIntentWithOrder();
    const domain = { chainId: 296n, verifyingContract: VAULT };
    const { payout, sentTransactions } = fakePayout({ chainId: domain.chainId, vaultAddress: VAULT }, orderId);
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const order = await readOrderForPayout(pool, orderId);
      assert.ok(order);
      const { quote, signature } = await signedQuoteFor(orderId, domain, {
        recipientCommitment: order.recipientCommitment, principalUsdc: 990_000n,
      });
      const payload = {
        quote: {
          ...quote,
          attempt: quote.attempt.toString(),
          principalUsdc: quote.principalUsdc.toString(),
          feeUsdc: quote.feeUsdc.toString(),
          amountInrPaise: quote.amountInrPaise.toString(),
          expiry: quote.expiry.toString(),
          nonce: quote.nonce.toString(),
        },
        signature,
      };
      const post = () => app.inject({ method: "POST", url: "/quotes/assign", headers: { authorization: `Bearer ${TOKEN}` }, payload });

      // A valid signature is not enough: only the auction's admitted selection can be assigned.
      const unselected = await post();
      assert.equal(unselected.statusCode, 422);
      assert.equal(unselected.json().error, "QUOTE_NOT_APPROVED");
      assert.equal(sentTransactions.length, 0);

      await storeSelection(orderId, quote, signature);
      const response = await post();
      assert.equal(response.statusCode, 201);
      const body = response.json() as { orderId: string; attempt: string; startPayoutJobId: null };
      assert.equal(body.orderId, orderId);
      assert.equal(body.attempt, "1");
      // The quote was relayed as a real transaction, not skipped.
      assert.equal(sentTransactions.length, 1);
      assert.equal((await pool.query("SELECT execution_status FROM decisions WHERE order_id = $1", [orderId])).rows[0]?.execution_status, "SUBMITTED");
      const replay = await post();
      assert.equal(replay.statusCode, 409);
      assert.equal(sentTransactions.length, 1);

      const record = await readQuote(pool, orderId, 1n);
      assert.ok(record !== null);
      assert.equal(record.feeUsdc, quote.feeUsdc);

      assert.equal(body.startPayoutJobId, null);
      await enqueueReconciliationTick(pool, Date.now());
      assert.equal((await pool.query("SELECT 1 FROM jobs WHERE kind='START_PAYOUT' AND order_id=$1", [orderId])).rowCount, 0);
      await withTransaction(pool, (client) => applyChainObservation(client, {
        chainId: 296n, txHash: hex32(), logIndex: 0, blockNumber: 2n,
        blockHash: hex32(), txIndex: 0, kind: "QuoteAssigned", orderId, intentId,
        ownerAddress: OWNER, vaultAddress: VAULT, state: OrderState.ASSIGNED,
        attempt: 1n, settlerAddress: quote.settler, providerRefHash: null,
        providerStatus: ProviderStatus.NONE, terminalFailureVerified: false,
        setsAttempt: true, setsSettler: true, setsProviderRefHash: true, recordsAttempt: true,
      }));
      assert.equal((await pool.query("SELECT execution_status FROM decisions WHERE order_id = $1", [orderId])).rows[0]?.execution_status, "EXECUTED");
      await enqueueReconciliationTick(pool, Date.now());
      await enqueueReconciliationTick(pool, Date.now());
      assert.equal((await pool.query("SELECT 1 FROM jobs WHERE kind='START_PAYOUT' AND order_id=$1", [orderId])).rowCount, 1);
    } finally {
      await app.close();
    }
  });

  it("blocks assignment without a trusted auction approval", async () => {
    const { orderId } = await createIntentWithOrder();
    const domain = { chainId: 296n, verifyingContract: VAULT };
    const { payout, sentTransactions } = fakePayout({ chainId: 296n, vaultAddress: VAULT }, orderId);
    delete payout.authorizeQuote;
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const { quote, signature } = await signedQuoteFor(orderId, domain);
      const response = await app.inject({ method: "POST", url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: { quote: JSON.parse(JSON.stringify(quote, (_, value) => typeof value === "bigint" ? value.toString() : value)), signature } });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error, "AUCTION_ADMISSION_REQUIRED");
      assert.equal(sentTransactions.length, 0);
      assert.equal(await readQuote(pool, orderId, 1n), null);
    } finally {
      await app.close();
    }
  });

  it("rejects a quote whose signature does not recover to the claimed settler", async () => {
    const { orderId } = await createIntentWithOrder();
    const domain = { chainId: 296n, verifyingContract: VAULT };
    const { payout, sentTransactions } = fakePayout({ chainId: domain.chainId, vaultAddress: VAULT }, orderId);
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      // Signed correctly, then the settler field is swapped afterward, so
      // the signature no longer recovers to the claimed settler.
      const { quote, signature } = await signedQuoteFor(orderId, domain);
      const tamperedSettler = quote.settler === ASSET ? SETTLER : ASSET;

      const response = await app.inject({
        method: "POST",
        url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          quote: {
            ...quote,
            settler: tamperedSettler,
            attempt: quote.attempt.toString(),
            principalUsdc: quote.principalUsdc.toString(),
            feeUsdc: quote.feeUsdc.toString(),
            amountInrPaise: quote.amountInrPaise.toString(),
            expiry: quote.expiry.toString(),
            nonce: quote.nonce.toString(),
          },
          signature,
        },
      });

      assert.equal(response.statusCode, 422);
      assert.equal(response.json().error, "UNAUTHORIZED_ATTESTATION");
      // Nothing was relayed or persisted off the back of a forged signature.
      assert.equal(sentTransactions.length, 0);
      assert.equal(await readQuote(pool, orderId, 1n), null);
    } finally {
      await app.close();
    }
  });
  it("refuses a payout webhook whose signature does not verify", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: "pb_x", status: "SUCCESS" } });
      const headers = signedWebhookHeaders(rawBody);
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers,
        // Same signature, one byte changed in the body.
        payload: rawBody.replace("SUCCESS", "SUCCESs"),
      });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error, "INVALID_SIGNATURE");
    } finally {
      await app.close();
    }
  });

  it("records a verified webhook once and queues an independent status read for its attempt", async () => {
    const { intentId, orderId } = await createAssignedOrder();
    const transferId = transferIdFor(orderId, 1n);
    const providerRefHash = providerRefHashFor("cashfree", transferId);
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "PaymentInitiated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.PAYING,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash,
        providerStatus: ProviderStatus.INITIATED,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: false,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({
        type: "TRANSFER_SUCCESS",
        data: { transfer_id: transferId, cf_transfer_id: "cf-77", status: "SUCCESS" },
      });
      const first = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().reconcileQueued, true);

      // A redelivery of the same webhook changes nothing.
      const again = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(again.statusCode, 200);

      const events = await pool.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM provider_events WHERE provider_ref_hash = $1",
        [providerRefHash],
      );
      assert.equal(events.rows[0]?.total, "1");
      const jobs = await pool.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM jobs WHERE order_id = $1 AND kind = 'RECONCILE_ATTEMPT'",
        [orderId],
      );
      assert.equal(jobs.rows[0]?.total, "1");

      // The webhook's claim alone moved nothing: the order is still PAYING
      // until RECONCILE_ATTEMPT reads the status from the provider itself.
      const order = await pool.query<{ state: string }>(
        "SELECT state FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(order.rows[0]?.state, "PAYING");
    } finally {
      await app.close();
    }
  });

  it("deduplicates Rapyd webhooks by event ID and never treats the callback as terminal evidence", async () => {
    const { intentId, orderId } = await createAssignedOrder();
    const { transferId, providerRefHash } = payoutReference(296n, VAULT, orderId, 1n, "rapyd");
    await withTransaction(pool, (client) => applyChainObservation(client, {
      chainId: 296n, txHash: hex32(), logIndex: 0, blockNumber: 3n, blockHash: hex32(), txIndex: 0,
      kind: "PaymentInitiated", orderId, intentId, ownerAddress: OWNER, vaultAddress: VAULT,
      state: OrderState.PAYING, attempt: 1n, settlerAddress: null, providerRefHash,
      providerStatus: ProviderStatus.INITIATED, terminalFailureVerified: false,
      setsAttempt: true, setsSettler: false, setsProviderRefHash: true, recordsAttempt: true,
    }));
    const { payout, sentTransactions } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const webhook = { url: "https://sandbox.example.test/webhooks/payout", accessKey: "test-access", secretKey: WEBHOOK_SECRET };
    const app = buildApp({ deps: { pool, config, payout: { ...payout, provider: "rapyd", webhookSecret: null, rapydWebhook: webhook } } });
    try {
      for (const salt of ["fixture1", "fixture2"]) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const payload = JSON.stringify({
          id: "wh_" + "1".repeat(32), type: "PAYOUT_COMPLETED",
          data: { merchant_reference_id: transferId, status: "Completed" },
          delivery: salt,
        });
        const hex = createHmac("sha256", webhook.secretKey)
          .update(webhook.url + salt + timestamp + webhook.accessKey + webhook.secretKey + payload).digest("hex");
        const response = await app.inject({
          method: "POST", url: "/webhooks/payout", payload,
          headers: { "content-type": "application/json", salt, timestamp, signature: Buffer.from(hex).toString("base64") },
        });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().reconcileQueued, true);
      }
      const events = await pool.query("SELECT provider_status FROM provider_events WHERE provider_ref_hash = $1", [providerRefHash]);
      assert.deepEqual(events.rows, [{ provider_status: "UNKNOWN" }]);
      const jobs = await pool.query("SELECT count(*)::int AS total FROM jobs WHERE order_id = $1 AND kind = 'RECONCILE_ATTEMPT'", [orderId]);
      assert.equal(jobs.rows[0].total, 1);
      assert.deepEqual(sentTransactions, []);
    } finally {
      await app.close();
    }
  });

  it("accepts a verified webhook that arrives before its attempt is observed, without queuing", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: transferIdFor(hex32(), 1n), status: "PENDING" } });
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().reconcileQueued, false);
    } finally {
      await app.close();
    }
  });

  it("answers 503 to a payout webhook in simulator mode, which has no webhooks", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT }, null, null);
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: "pb_x" } });
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(response.statusCode, 503);
    } finally {
      await app.close();
    }
  });
});
