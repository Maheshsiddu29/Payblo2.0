import { createCashfreeSimulator } from "./fixtures/cashfree.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { encodeFunctionData, decodeFunctionData } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { type Address, type Bytes32, type Quote, OrderState, ProviderStatus, recipientCommitment } from "@payblo/shared";
import { type PersistenceConfig, loadPersistenceConfig } from "../src/config.ts";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import { type IntentRequest, createIntent, sealRecipient } from "../src/intents.ts";
import { type Job, JobKind, JobState, enqueueJob, readJob } from "../src/jobs.ts";
import { applyChainObservation, readOrderForPayout } from "../src/orders.ts";
import { recordQuote } from "../src/quotes.ts";
import { type PayoutDeps, buildHandlers, payoutReference, makeStartPayoutHandler } from "../src/handlers.ts";
import { runOnce } from "../src/worker.ts";
import { VAULT_WRITE_ABI } from "../src/chain/vault.ts";
import {
  providerRefHashFor,
  transferIdFor,
} from "../src/providers/cashfree.ts";
import type { CashfreeClient, PayoutClient, TransferStatus } from "../src/providers/cashfree.ts";

/**
 * These tests need a real PostgreSQL, the same requirement persistence.test.ts
 * has: they verify what the START_PAYOUT and RECONCILE_ATTEMPT handlers
 * actually write, not only what they return. Set TEST_DATABASE_URL to a
 * scratch database; the suite creates its own schema and drops it after.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set, so the payout handler suite cannot run"
    : false;

const KEY_HEX = "11".repeat(32);
const TOKEN = "a".repeat(32);
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ASSET = "0x2222222222222222222222222222222222222222" as Address;
const SETTLER = "0x3333333333333333333333333333333333333333" as Address;
const VAULT = "0x4444444444444444444444444444444444444444" as Address;
const ATTESTOR_KEY = `0x${"bb".repeat(32)}` as `0x${string}`;
const ATTESTOR_ADDRESS = privateKeyToAddress(ATTESTOR_KEY) as Address;

let pool: Pool;
let schema: string;
let config: PersistenceConfig;
const fixtureQuotes = new Map<Bytes32, Quote>();

/** A fresh 32-byte hex value. */
function hex32(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}`;
}

/** Current unix seconds. */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** A valid intent request, with a real UPI-shaped recipient to seal and later open. */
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

/** Creates an intent and the LOCKED order that belongs to it. */
async function createIntentWithOrder(): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const caller = { ownerId: "demo", ownerAddress: OWNER };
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
 * Creates an order, advances it to ASSIGNED with attempt 1 and SETTLER
 * bound, and records a quote for that attempt, exactly what START_PAYOUT
 * needs to find before it will call Cashfree.
 *
 * Inputs:
 *   amountInrPaise - Amount the recorded quote carries.
 *
 * Returns:
 *   The order id and intent id, ready for START_PAYOUT.
 *
 * Errors: None.
 */
async function createAssignedOrderWithQuote(
  amountInrPaise = 8_000_000n,
): Promise<{ orderId: Bytes32; intentId: Bytes32 }> {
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
  const order = await readOrderForPayout(pool, orderId);
  assert.ok(order);
  const quote: Quote = {
    orderId, attempt: 1n, settler: SETTLER,
    recipientCommitment: order.recipientCommitment,
    settlementAsset: ASSET,
    principalUsdc: 990_000n, feeUsdc: 10_000n, amountInrPaise,
    expiry: nowSeconds() + 3600n,
    nonce: BigInt(Math.floor(Math.random() * 1_000_000_000)),
  };
  fixtureQuotes.set(orderId, quote);
  await recordQuote(pool, { chainId: 296n, verifyingContract: VAULT }, quote, `0x${"cd".repeat(65)}`);
  return { orderId, intentId };
}

/** Advances an order already at ASSIGNED/attempt 1 to PAYING, as PaymentInitiated would. */
async function markPaying(orderId: Bytes32, intentId: Bytes32, provider: PayoutClient["provider"] = "cashfree"): Promise<void> {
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
      providerRefHash: payoutReference(296n, VAULT, orderId, 1n, provider).providerRefHash,
      providerStatus: ProviderStatus.INITIATED,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: false,
      setsProviderRefHash: true,
      recordsAttempt: true,
    }),
  );
}

/**
 * Builds a fake wallet client that records every call and always reports a
 * successful receipt, a public client whose vault reads report the order as
 * PAYING under whatever reference markPaymentInitiated last bound (or as
 * vaultState says), and a matching PayoutDeps around a given CashfreeClient.
 *
 * Inputs:
 *   cashfreeClient - Fake Cashfree the handler under test should call.
 *   vaultState - Overrides what readOrder reports, to simulate a chain that
 *   does not agree with what was relayed.
 *
 * Returns:
 *   payout - Dependencies for makeStartPayoutHandler / makeReconcileAttemptHandler.
 *   sent - Every call sendTransaction was made with.
 *
 * Errors: None.
 */
function fakePayoutDeps(cashfreeClient: PayoutClient, orderId: Bytes32, vaultState?: { stateCode: number; providerRefHash?: Bytes32 }): {
  payout: PayoutDeps; sent: Array<{ data: `0x${string}` }>;
} {
  const sent: Array<{ data: `0x${string}` }> = [];
  let overrideState: number | undefined;
  let overrideRef: Bytes32 | undefined;
  const walletClient = {
    sendTransaction: async (args: { data: `0x${string}` }) => {
      sent.push(args);
      const decoded = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: args.data });
      if (decoded.functionName === "markPaymentInitiated") {
        overrideState = 2;
        overrideRef = decoded.args[2];
      }
      if (decoded.functionName === "markReconciling") overrideState = 3;
      return hex32();
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  const publicClient = {
    getChainId: async () => 296,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "settlementToken") return ASSET;
      const order = await readOrderForPayout(pool, orderId);
      assert.ok(order);
      return {
        owner: order.ownerAddress, recipientCommitment: order.recipientCommitment,
        maxDebitUsdc: order.maxDebitUsdc, maxFeeUsdc: order.maxFeeUsdc,
        minInrPaise: order.minInrPaise, deadline: order.deadlineSeconds,
        state: vaultState?.stateCode ?? overrideState ?? [OrderState.LOCKED, OrderState.ASSIGNED, OrderState.PAYING, OrderState.RECONCILING].indexOf(order.state as never),
        attempt: order.attempt, settler: SETTLER,
        providerRefHash: overrideRef ?? vaultState?.providerRefHash ?? (cashfreeClient.provider === "cashfree-simulator"
          ? providerRefHashFor(cashfreeClient.provider, transferIdFor(orderId, 1n))
          : payoutReference(296n, VAULT, orderId, 1n, cashfreeClient.provider).providerRefHash),
        quoteExpiry: fixtureQuotes.get(orderId)?.expiry ?? 0n, failureVerified: false,
      };
    },
    getTransaction: async () => ({
      to: VAULT,
      input: encodeFunctionData({ abi: VAULT_WRITE_ABI, functionName: "assignQuote",
        args: [fixtureQuotes.get(orderId)!, `0x${"cd".repeat(65)}`] }),
    }),
    getTransactionReceipt: async () => ({ status: "success" }),
    waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 9n }),
  } as unknown as PublicClient;
  return {
    payout: {
      walletClient, publicClient, attestorPrivateKey: ATTESTOR_KEY,
      attestorAddress: ATTESTOR_ADDRESS, payoutClient: cashfreeClient, chainId: 296n,
      vaultAddress: VAULT, authorizeQuote: async () => true,
    },
    sent,
  };
}

/** A sandbox-labeled CashfreeClient stub whose two methods return whatever this test supplies. */
function stubCashfree(
  initiateTransfer: CashfreeClient["initiateTransfer"],
  getTransferStatus: CashfreeClient["getTransferStatus"],
): CashfreeClient {
  return { provider: "cashfree", initiateTransfer, getTransferStatus };
}

describe("payout handlers", { skip }, () => {
  before(async () => {
    schema = `payblo_test_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();

    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
    config = loadPersistenceConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      RECIPIENT_ENCRYPTION_KEY: KEY_HEX,
      API_TOKENS: `${TOKEN}:demo:${OWNER}`,
    });
  });

  after(async () => {
    await pool.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  // runOnce's claimJob takes the single oldest PENDING job across the whole
  // table, not the one a given test just enqueued. Without this, a job left
  // behind by an earlier test (e.g. the RECONCILE_ATTEMPT a successful
  // START_PAYOUT enqueues, which nothing here ever runs) would be claimed
  // ahead of the job under test.
  beforeEach(async () => {
    await pool.query("DELETE FROM jobs");
  });

  describe("START_PAYOUT", () => {
    it("confirms markPaymentInitiated before calling Cashfree and enqueues reconciliation", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      let initiateCalls = 0;
      const cashfree = stubCashfree(
        async (request) => {
          initiateCalls += 1;
          // Cashfree is reached only after the reference is bound on chain.
          assert.equal(sent.length, 1);
          assert.equal(request.transferId, payoutReference(296n, VAULT, orderId, 1n).transferId);
          assert.equal(request.recipient, "payee@upi");
          assert.deepEqual(request.payout, { currency: "INR", minor: 8_000_000n });
          return { providerEventId: "cf-success-1" };
        },
        async () => {
          throw new Error("getTransferStatus should not be called by START_PAYOUT");
        },
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(initiateCalls, 1);
      // The only relay is markPaymentInitiated, and it carries the protocol
      // reference for the stable transfer id.
      assert.equal(sent.length, 1);
      const bound = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: sent[0]!.data });
      assert.equal(bound.functionName, "markPaymentInitiated");
      assert.equal(
        (bound.args as readonly unknown[])[2],
        payoutReference(296n, VAULT, orderId, 1n).providerRefHash,
      );

      const job = await readJob(pool, jobId);
      assert.equal(job?.state, JobState.DONE);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider = 'cashfree'",
      );
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0]?.provider_status, "INITIATED");

      const reconcileJobs = await pool.query<{ kind: string }>(
        "SELECT kind FROM jobs WHERE order_id = $1 AND kind = 'RECONCILE_ATTEMPT'",
        [orderId],
      );
      assert.equal(reconcileJobs.rows.length, 1);
    });

    it("does not call Cashfree again when the order already left ASSIGNED", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      let initiateCalls = 0;
      const cashfree = stubCashfree(
        async () => {
          initiateCalls += 1;
          return { providerEventId: "cf-should-not-run" };
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:retry`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(initiateCalls, 0);
    });

    it("does not start a payout with a tampered recipient commitment or unapproved quote", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      const cashfree = stubCashfree(
        async () => { assert.fail("must not call Cashfree"); },
        async () => { assert.fail("must not read status"); },
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      payout.authorizeQuote = async () => false;
      await enqueueJob(pool, { kind: JobKind.START_PAYOUT, dedupeKey: "unapproved:" + orderId, orderId, attemptNumber: 1n });
      assert.equal((await runOnce({ pool, config, handlers: buildHandlers(null, payout) })).outcome, "failed");
      assert.equal(sent.length, 0);
      await pool.query("DELETE FROM jobs");
      await pool.query("UPDATE intents SET recipient_salt = $1 WHERE intent_id = $2", [hex32(), intentId]);
      payout.authorizeQuote = async () => true;
      await enqueueJob(pool, { kind: JobKind.START_PAYOUT, dedupeKey: "tampered:" + orderId, orderId, attemptNumber: 1n });
      assert.equal((await runOnce({ pool, config, handlers: buildHandlers(null, payout) })).outcome, "failed");
      assert.equal(sent.length, 0);
    });

    it("retries rather than quarantines when the quote is missing, since no effect began", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      // Remove the quote recordQuote stored in the fixture above, so the
      // handler finds the order ASSIGNED but has nothing to read the
      // payout's amount from.
      await pool.query("DELETE FROM quotes WHERE order_id = $1", [orderId]);

      const cashfree = stubCashfree(
        async () => {
          throw new Error("must not be called without a quote");
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree, orderId);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:no-quote`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "failed");
      assert.match(tick.reason, /quote/);
      const job = await readJob(pool, jobId);
      // The handler threw before beginEffect, so this is a plain retry, not
      // a quarantine: nothing irreversible could have happened yet.
      assert.equal(job?.state, JobState.PENDING);
    });

    it("quarantines rather than retries when Cashfree fails after the effect was marked started", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      const cashfree = stubCashfree(
        async () => {
          throw new Error("Cashfree sandbox unreachable");
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree, orderId);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:crash`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "failed");
      const job = await readJob(pool, jobId);
      // beginEffect already recorded the attempt as started before
      // initiateTransfer threw, so the worker must quarantine this rather
      // than hand it to another run: a blind retry could pay twice.
      assert.equal(job?.state, JobState.NEEDS_RECONCILIATION);
    });
    it("never calls Cashfree when the vault does not show PAYING under the bound reference", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      let initiateCalls = 0;
      const cashfree = stubCashfree(
        async () => {
          initiateCalls += 1;
          return { providerEventId: "cf-must-not-run" };
        },
        async () => {
          throw new Error("not used");
        },
      );
      // The relay "succeeds" but the chain still reports ASSIGNED (code 1).
      const { payout } = fakePayoutDeps(cashfree, orderId, { stateCode: 1 });
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:mismatch`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "failed");
      assert.equal(initiateCalls, 0);
      // The bind was already attempted, so this is quarantined for a human,
      // not retried automatically.
      assert.equal((await readJob(pool, jobId))?.state, JobState.NEEDS_RECONCILIATION);
    });
  });

  describe("RECONCILE_ATTEMPT", () => {
    it("records a PENDING read and completes without relaying anything", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.PENDING,
          providerEventId: "cf-pending-1",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(sent.length, 0);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-pending-1'",
      );
      assert.equal(events.rows[0]?.provider_status, "PENDING");
    });

    it("relays markReconciling and releaseAfterSuccess once Cashfree reports SUCCESS", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.SUCCESS,
          providerEventId: "cf-success-2",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      // One relay for markReconciling (order was PAYING, not yet
      // RECONCILING in this projection) and one for releaseAfterSuccess.
      assert.equal(sent.length, 2);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-success-2'",
      );
      assert.equal(events.rows[0]?.provider_status, "SUCCESS");
    });

    it("relays recordTerminalFailure once Cashfree reports a final failure", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.FINAL_FAILURE,
          providerEventId: "cf-failed-1",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(sent.length, 2);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-failed-1'",
      );
      assert.equal(events.rows[0]?.provider_status, "FINAL_FAILURE");
    });

    it("does not relay markReconciling twice once the order already shows RECONCILING", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      await withTransaction(pool, (client) =>
        applyChainObservation(client, {
          chainId: 296n,
          txHash: hex32(),
          logIndex: 0,
          blockNumber: 4n,
          blockHash: hex32(),
          txIndex: 0,
          kind: "ReconciliationStarted",
          orderId,
          intentId,
          ownerAddress: OWNER,
          vaultAddress: VAULT,
          state: OrderState.RECONCILING,
          attempt: 1n,
          settlerAddress: null,
          providerRefHash: null,
          providerStatus: ProviderStatus.UNKNOWN,
          terminalFailureVerified: false,
          setsAttempt: false,
          setsSettler: false,
          setsProviderRefHash: false,
          recordsAttempt: false,
        }),
      );
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.SUCCESS,
          providerEventId: "cf-success-3",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      // Only the attestation relay: markReconciling was skipped because the
      // projection already shows RECONCILING.
      assert.equal(sent.length, 1);
    });

    it("keeps the order locked and relays nothing when the provider has no record (UNKNOWN)", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.UNKNOWN,
          providerEventId: "cf-unknown-1",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(sent.length, 0);
      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-unknown-1'",
      );
      assert.equal(events.rows[0]?.provider_status, "UNKNOWN");
    });

    /**
     * Exercises reconciliation after the configured adapter changes during an unresolved attempt.
     * Inputs: None. Returns: Nothing. Errors: AssertionError if the new provider is contacted.
     */
    async function rejectProviderSwitch() {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId, "rapyd");
      let calls = 0;
      /**
       * Counts an unauthorized provider call.
       * Inputs: None. Returns: Never. Errors: Error if the adapter is reached.
       */
      async function unexpectedCall(): Promise<never> {
        calls++;
        throw new Error("Provider switch must be rejected");
      }
      const cashfree = stubCashfree(unexpectedCall, unexpectedCall);
      const { payout, sent } = fakePayoutDeps(cashfree, orderId, {
        stateCode: 2, providerRefHash: payoutReference(296n, VAULT, orderId, 1n, "rapyd").providerRefHash,
      });
      for (const kind of [JobKind.START_PAYOUT, JobKind.RECONCILE_ATTEMPT]) {
        await enqueueJob(pool, { kind, dedupeKey: `${kind}:${orderId}:switch`, orderId, attemptNumber: 1n });
        const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
        if (kind === JobKind.RECONCILE_ATTEMPT) {
          assert.equal(tick.outcome, "failed");
          assert.match(tick.reason, /Payout reference mismatch/);
        }
      }
      assert.equal(calls, 0);
      assert.equal(sent.length, 0);
      assert.equal((await readOrderForPayout(pool, orderId))?.state, OrderState.PAYING);
    }
    it("rejects a different provider while the original attempt is unresolved", rejectProviderSwitch);

    it("holds a pending Rapyd payout even when the quote is admitted, until manual confirmation", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId, "rapyd");
      let approved = false;
      let confirmations = 0;
      const provider: PayoutClient = {
        provider: "rapyd",
        initiateTransfer: async () => { throw new Error("Creation already occurred"); },
        getTransferStatus: async () => ({ status: ProviderStatus.PENDING, providerEventId: "rapyd-pending-fx" }),
        confirmTransfer: async (request, expiry) => {
          assert.equal(request.transferId, payoutReference(296n, VAULT, orderId, 1n, "rapyd").transferId);
          assert.equal(expiry, fixtureQuotes.get(orderId)?.expiry);
          confirmations++;
        },
      };
      const { payout, sent } = fakePayoutDeps(provider, orderId);
      payout.authorizeQuote = async () => approved;
      for (const authorized of [false, true]) {
        approved = authorized;
        await enqueueJob(pool, {
          kind: JobKind.RECONCILE_ATTEMPT,
          dedupeKey: `reconcile:${orderId}:1:${authorized}`,
          orderId,
          attemptNumber: 1n,
        });
        const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
        assert.equal(tick.outcome, "completed", tick.outcome === "failed" ? tick.reason : undefined);
        assert.equal(confirmations, 0);
        assert.equal(sent.length, 0);
        assert.equal((await readOrderForPayout(pool, orderId))?.state, OrderState.PAYING);
      }
    });

    it("attests the same reference START_PAYOUT bound, not the provider's own id", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.SUCCESS,
          providerEventId: "cf-success-ref",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree, orderId);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      const release = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: sent.at(-1)!.data });
      assert.equal(release.functionName, "releaseAfterSuccess");
      const attestation = (release.args as readonly unknown[])[0] as { providerRefHash: Bytes32 };
      assert.equal(
        attestation.providerRefHash,
        payoutReference(296n, VAULT, orderId, 1n).providerRefHash,
      );
    });
  });

  describe("simulator mode", () => {
    it("runs START_PAYOUT then two reconcile reads to a labeled success", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      const { payout, sent } = fakePayoutDeps(createCashfreeSimulator(), orderId);
      const handlers = buildHandlers(null, payout);
      await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });
      assert.equal((await runOnce({ pool, config, handlers })).outcome, "completed");
      // The observer would apply PaymentInitiated; here the fixture does.
      await markPaying(orderId, intentId);

      // First read: PENDING, nothing relayed.
      assert.equal((await runOnce({ pool, config, handlers })).outcome, "completed");
      assert.equal(sent.length, 1);

      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1:second`,
        orderId,
        attemptNumber: 1n,
      });
      assert.equal((await runOnce({ pool, config, handlers })).outcome, "completed");
      const last = decodeFunctionData({ abi: VAULT_WRITE_ABI, data: sent.at(-1)!.data });
      assert.equal(last.functionName, "releaseAfterSuccess");

      const providers = await pool.query<{ provider: string }>(
        "SELECT DISTINCT provider FROM provider_events WHERE provider_ref_hash = $1",
        [providerRefHashFor("cashfree-simulator", transferIdFor(orderId, 1n))],
      );
      assert.deepEqual(
        providers.rows.map((row) => row.provider),
        ["cashfree-simulator"],
      );
    });

    it("resolves a recipient starting with fail to a confirmed failure", async () => {
      const simulator = createCashfreeSimulator();
      const transferId = transferIdFor(hex32(), 1n);
      await simulator.initiateTransfer({ transferId, amountInrPaise: 100n, recipient: "fail@upi" });
      assert.equal((await simulator.getTransferStatus({ transferId, amountInrPaise: 500n, recipient: "fail@upi" })).status, ProviderStatus.PENDING);
      assert.equal(
        (await simulator.getTransferStatus({ transferId, amountInrPaise: 500n, recipient: "fail@upi" })).status,
        ProviderStatus.FINAL_FAILURE,
      );
    });
  });
});

/** Builds a no-network, no-Postgres harness around the actual payout handler.
 * Inputs: overrides - Which chain/authorization/effect failure to inject.
 * Returns: job, dependencies, context and chronological effect trace.
 * Errors: None on construction.
 */
function payoutHarness(overrides: { reverted?: boolean; wrongRecipient?: boolean; missingApproval?: boolean; wrongQuote?: boolean; timeout?: boolean; stale?: boolean } = {}) {
  const orderId = hex32();
  const intentId = hex32();
  const key = Buffer.from(KEY_HEX, "hex");
  const salt = hex32();
  const commitment = recipientCommitment(intentId, "payee@upi", salt);
  const sealed = sealRecipient(key, "payee@upi", salt);
  const quote: Quote = {
    orderId, attempt: 1n, settler: SETTLER, recipientCommitment: commitment,
    settlementAsset: ASSET, principalUsdc: 990_000n, feeUsdc: 10_000n,
    amountInrPaise: 8_000_000n, expiry: nowSeconds() + 3600n, nonce: 1n,
  };
  const row = {
    order_id: orderId, intent_id: intentId, state: "ASSIGNED", attempt: "1",
    settler_address: SETTLER, chain_id: "296", vault_address: VAULT,
    recipient_commitment: commitment, settlement_asset: ASSET,
    owner_address: OWNER, max_debit_usdc: "1000000", max_fee_usdc: "10000",
    min_inr_paise: "8000000", deadline_seconds: "4000000000",
    recipient_ciphertext: sealed.ciphertext, recipient_iv: sealed.iv,
    recipient_tag: sealed.tag, recipient_salt: overrides.wrongRecipient ? hex32() : salt,
  };
  const trace: string[] = [];
  let chainState = overrides.stale ? 2 : 1;
  const ref = payoutReference(296n, VAULT, orderId, 1n);
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("JOIN intents")) return { rows: [row] };
      if (sql.includes("FROM chain_receipts")) return { rows: [{ tx_hash: hex32() }] };
      if (sql.includes("FROM quotes")) return { rowCount: overrides.wrongQuote ? 0 : 1 };
      if (sql.includes("INSERT INTO provider_events")) return { rowCount: 1 };
      if (sql.includes("INSERT INTO jobs")) return { rows: [{ job_id: "2" }] };
      throw new Error("Unexpected test query");
    },
  } as unknown as Pool;
  const payout: PayoutDeps = {
    chainId: 296n, vaultAddress: VAULT,
    walletClient: {
      sendTransaction: async () => { trace.push("mark-paying"); return hex32(); },
    } as unknown as PayoutDeps["walletClient"],
    publicClient: {
      getChainId: async () => 296,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "settlementToken") return ASSET;
        return {
          owner: OWNER, recipientCommitment: commitment, maxDebitUsdc: 1_000_000n,
          maxFeeUsdc: 10_000n, minInrPaise: 8_000_000n, deadline: 4_000_000_000n,
          state: chainState, attempt: 1n, settler: SETTLER,
          providerRefHash: chainState === 2 ? ref.providerRefHash : `0x${"00".repeat(32)}`,
          quoteExpiry: quote.expiry, failureVerified: false,
        };
      },
      getTransaction: async () => ({ to: VAULT, input: encodeFunctionData({
        abi: VAULT_WRITE_ABI, functionName: "assignQuote", args: [quote, `0x${"cd".repeat(65)}`],
      }) }),
      getTransactionReceipt: async () => ({ status: "success" }),
      waitForTransactionReceipt: async () => {
        if (overrides.reverted) return { status: "reverted", blockNumber: 9n };
        trace.push("confirmed");
        chainState = 2;
        return { status: "success", blockNumber: 9n };
      },
    } as unknown as PublicClient,
    attestorPrivateKey: ATTESTOR_KEY, attestorAddress: ATTESTOR_ADDRESS,
    authorizeQuote: async () => !overrides.missingApproval,
    payoutClient: {
      provider: "cashfree",
      initiateTransfer: async (request) => {
        trace.push("provider");
        assert.equal(chainState, 2);
        assert.equal(request.transferId, ref.transferId);
        assert.equal(request.recipient, "payee@upi");
        assert.deepEqual(request.payout, { currency: "INR", minor: quote.amountInrPaise });
        if (overrides.timeout) throw new Error("uncertain provider result");
        return { providerEventId: "cf_test" };
      },
      getTransferStatus: async () => { throw new Error("unexpected status read"); },
    },
  };
  const job: Job = {
    jobId: "1", kind: JobKind.START_PAYOUT, dedupeKey: "start:" + orderId,
    orderId, intentId, attemptNumber: 1n, state: JobState.CLAIMED, claimToken: "test",
    attemptsMade: 1, maxAttempts: 5, effectStarted: false, lastError: null,
  };
  const context = {
    pool, config: { recipientKey: key } as PersistenceConfig,
    beginEffect: async () => { trace.push("fence"); return true; },
  };
  return { job, payout, context, trace };
}

describe("payout authorization without external services", () => {
  it("fences, confirms PAYING, then submits the provider request", async () => {
    const { payout, job, context, trace } = payoutHarness();
    await makeStartPayoutHandler(payout)(job, context);
    assert.deepEqual(trace, ["fence", "mark-paying", "confirmed", "provider"]);
  });

  it("never calls the provider if markPaymentInitiated reverts", async () => {
    const { payout, job, context, trace } = payoutHarness({ reverted: true });
    await assert.rejects(() => makeStartPayoutHandler(payout)(job, context));
    assert.deepEqual(trace, ["fence", "mark-paying"]);
  });

  it("rejects an unapproved quote, unrecorded digest or changed recipient before effects", async () => {
    for (const overrides of [{ missingApproval: true }, { wrongRecipient: true }, { wrongQuote: true }]) {
      const { payout, job, context, trace } = payoutHarness(overrides);
      await assert.rejects(() => makeStartPayoutHandler(payout)(job, context));
      assert.deepEqual(trace, []);
    }
  });

  it("does not resubmit a payout after an uncertain provider result", async () => {
    const { payout, job, context, trace } = payoutHarness({ timeout: true });
    await assert.rejects(() => makeStartPayoutHandler(payout)(job, context));
    const first = [...trace];
    await makeStartPayoutHandler(payout)(job, context);
    assert.deepEqual(trace, first);
    assert.deepEqual(trace, ["fence", "mark-paying", "confirmed", "provider"]);
  });
});
