import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { encodeAbiParameters, encodeEventTopics, keccak256, toHex } from "viem";
import type { Log, PublicClient } from "viem";
import type { Address, Bytes32 } from "@payblo/shared";
import { ProtocolError } from "@payblo/shared";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import { INTENT_EVENTS_ABI, VAULT_EVENTS_ABI, decodeIntentConsumedLog, decodeVaultLog } from "../src/chain/events.ts";
import {
  MAX_BLOCK_SPAN,
  advanceCursor,
  observeRange,
  readCursor,
  toObservation,
} from "../src/chain/observer.ts";
import { readPaymentContext } from "../src/memory.ts";
import { loadChainConfig } from "../src/config.ts";
import { OBSERVE_INTERVAL_MS, enqueueObservation } from "../src/handlers.ts";

const ORDER_ID = `0x${"11".repeat(32)}` as Bytes32;
const OWNER = `0x${"22".repeat(20)}` as Address;
const SETTLER = `0x${"33".repeat(20)}` as Address;
const VAULT = `0x${"44".repeat(20)}` as Address;
const ASSET = `0x${"66".repeat(20)}` as Address;
const REF_HASH = `0x${"55".repeat(32)}` as Bytes32;
const ZERO_ADDRESS = `0x${"00".repeat(20)}` as Address;
const ZERO_BYTES32 = `0x${"00".repeat(32)}` as Bytes32;

/**
 * Builds a log the way a chain would present one, for a named vault event.
 *
 * Inputs:
 *   eventName - Event to encode.
 *   args - Event arguments by name.
 *
 * Returns:
 *   A log carrying real encoded topics and data.
 *
 * Errors:
 *   Error - If the arguments do not match the event's inputs.
 */
function vaultLog(eventName: string, args: Record<string, unknown>): Log {
  const abiEvent = VAULT_EVENTS_ABI.find((entry) => entry.name === eventName);
  assert.ok(abiEvent !== undefined, `unknown event ${eventName}`);

  const topics = encodeEventTopics({
    abi: VAULT_EVENTS_ABI,
    eventName: eventName as "OrderCreated",
    args: args as never,
  });
  const unindexed = abiEvent.inputs.filter((input) => !("indexed" in input && input.indexed));
  const data =
    unindexed.length === 0
      ? "0x"
      : encodeAbiParameters(
          unindexed.map((input) => ({ name: input.name, type: input.type })),
          unindexed.map((input) => args[input.name]) as never,
        );

  return {
    address: VAULT,
    topics,
    data,
    blockNumber: 100n,
    blockHash: `0x${"ab".repeat(32)}`,
    // A fresh hash per log. Receipts are unique on chain id, transaction hash
    // and log index, so reusing one would make a later log look already
    // applied and the test would be measuring the fixture, not the observer.
    transactionHash: `0x${randomBytes(32).toString("hex")}`,
    transactionIndex: 0,
    logIndex: 3,
    removed: false,
  } as unknown as Log;
}

/**
 * Builds the IntentConsumed log a real createAndLockOrder call emits
 * alongside OrderCreated, in the same transaction.
 *
 * Inputs:
 *   intentId - Intent the order consumed.
 *   orderId - Order it created.
 *   created - OrderCreated log that preceded this binding in the same transaction.
 *
 * Returns:
 *   A log carrying real encoded topics.
 *
 * Errors: None.
 */
function intentConsumedLog(
  intentId: Bytes32,
  orderId: Bytes32,
  created: Log,
): Log {
  const topics = encodeEventTopics({
    abi: INTENT_EVENTS_ABI,
    eventName: "IntentConsumed",
    args: { intentId, orderId },
  });
  return {
    ...created,
    topics,
    data: "0x",
    logIndex: created.logIndex! + 1,
  } as unknown as Log;
}

describe("vault event decoding", () => {
  it("decodes OrderCreated with the owner and ceiling carried for the authorization check", () => {
    const event = decodeVaultLog(
      vaultLog("OrderCreated", { orderId: ORDER_ID, owner: OWNER, maxDebitUsdc: 5_000_000n }),
    );
    assert.ok(event !== null);
    assert.equal(event.name, "OrderCreated");
    assert.equal(event.orderId, ORDER_ID);
    assert.equal(event.state, "LOCKED");
    assert.equal(event.ownerAddress, OWNER);
    assert.equal(event.maxDebitUsdc, 5_000_000n);
    assert.equal(event.attempt, 0n);
    assert.equal(event.providerStatus, "NONE");
    assert.equal(event.terminalFailureVerified, false);
  });

  it("decodes QuoteAssigned with its attempt and settler, and records the attempt", () => {
    const event = decodeVaultLog(
      vaultLog("QuoteAssigned", {
        orderId: ORDER_ID,
        attempt: 1n,
        settler: SETTLER,
        principalUsdc: 4_000_000n,
      }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "ASSIGNED");
    assert.equal(event.attempt, 1n);
    assert.equal(event.settlerAddress, SETTLER);
    assert.equal(event.recordsAttempt, true);
  });

  it("decodes PaymentInitiated and records the provider as initiated, not successful", () => {
    const event = decodeVaultLog(
      vaultLog("PaymentInitiated", { orderId: ORDER_ID, attempt: 1n, providerRefHash: REF_HASH }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "PAYING");
    assert.equal(event.providerRefHash, REF_HASH);
    assert.equal(event.providerStatus, "INITIATED");
    // The vault's markPaymentInitiated never touches order.settler.
    assert.equal(event.setsSettler, false);
  });

  it("records the provider as unknown while reconciling, never as a guess", () => {
    const event = decodeVaultLog(
      vaultLog("ReconciliationStarted", { orderId: ORDER_ID, attempt: 1n }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "RECONCILING");
    assert.equal(event.providerStatus, "UNKNOWN");
    assert.equal(event.setsSettler, false);
    assert.equal(event.setsProviderRefHash, false);
  });

  it("marks a final failure as verified, because the vault required an attestation", () => {
    const event = decodeVaultLog(
      vaultLog("FinalFailureRecorded", { orderId: ORDER_ID, attempt: 2n }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "FINAL_FAILED");
    assert.equal(event.providerStatus, "FINAL_FAILURE");
    assert.equal(event.terminalFailureVerified, true);
    // releaseAfterSuccess and recordTerminalFailure never clear the settler
    // or the provider reference; only state actually changes.
    assert.equal(event.setsSettler, false);
    assert.equal(event.setsProviderRefHash, false);
  });

  it("decodes Settled as settled and successful", () => {
    const event = decodeVaultLog(
      vaultLog("Settled", {
        orderId: ORDER_ID,
        attempt: 1n,
        principalUsdc: 4_000_000n,
        feeUsdc: 10_000n,
        unusedUsdc: 0n,
      }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "SETTLED");
    assert.equal(event.providerStatus, "SUCCESS");
  });

  it("returns an invalidated assignment and a reopened order to LOCKED", () => {
    // A name-based reading would miss this: neither event mentions locking, but
    // the vault sets order.state back to LOCKED for both.
    for (const name of ["AssignmentInvalidated", "OrderReopened"]) {
      const event = decodeVaultLog(vaultLog(name, { orderId: ORDER_ID, attempt: 1n }));
      assert.ok(event !== null, name);
      assert.equal(event.state, "LOCKED", name);
      assert.equal(event.providerStatus, "NONE", name);
      // Both clear the settler in the contract; AssignmentInvalidated does
      // not touch order.attempt, which OrderReopened's own attempt value does
      // (it is already equal to what was stored).
      assert.equal(event.setsSettler, true, name);
    }
  });

  it("decodes OrderCancelled as cancelled, and preserves attempt, settler and provider ref", () => {
    const event = decodeVaultLog(
      vaultLog("OrderCancelled", { orderId: ORDER_ID, amountUsdc: 5_000_000n }),
    );
    assert.ok(event !== null);
    assert.equal(event.state, "CANCELLED");
    // cancelOrder does not touch order.attempt, order.settler or
    // order.providerRefHash; the event does not even name an attempt.
    assert.equal(event.setsAttempt, false);
    assert.equal(event.setsSettler, false);
    assert.equal(event.setsProviderRefHash, false);
  });

  it("rejects malformed known signatures instead of treating them as unrelated", () => {
    const created = vaultLog("OrderCreated", { orderId: ORDER_ID, owner: OWNER, maxDebitUsdc: 1n });
    assert.throws(() => decodeVaultLog({ ...created, data: "0x" }), /Malformed/);
    const consumed = intentConsumedLog(REF_HASH, ORDER_ID, created);
    assert.throws(() => decodeIntentConsumedLog({ ...consumed, topics: [consumed.topics[0]!] }), /Malformed/);
  });

  it("ignores a log that is not one of the order events", () => {
    // Deposited moves a customer balance and names no order. Decoding it would
    // invite writing an order row for a log that identifies none.
    const topics = [keccak256(toHex("Deposited(address,uint256)"))];
    const log = {
      address: VAULT,
      topics,
      data: encodeAbiParameters([{ name: "amountUsdc", type: "uint256" }], [1n]),
      blockNumber: 1n,
      transactionHash: `0x${"ef".repeat(32)}`,
      logIndex: 0,
      removed: false,
    } as unknown as Log;
    assert.equal(decodeVaultLog(log), null);
  });

  it("ignores a log with unrelated topics instead of guessing a state", () => {
    const log = {
      address: VAULT,
      topics: [`0x${"99".repeat(32)}`],
      data: "0x",
      blockNumber: 1n,
      transactionHash: `0x${"ef".repeat(32)}`,
      logIndex: 0,
      removed: false,
    } as unknown as Log;
    assert.equal(decodeVaultLog(log), null);
  });

  it("covers every state the orders table allows except the ones no event sets", () => {
    const states = new Set<string>();
    for (const [name, args] of [
      ["OrderCreated", { orderId: ORDER_ID, owner: OWNER, maxDebitUsdc: 1n }],
      ["QuoteAssigned", { orderId: ORDER_ID, attempt: 1n, settler: SETTLER, principalUsdc: 1n }],
      ["PaymentInitiated", { orderId: ORDER_ID, attempt: 1n, providerRefHash: REF_HASH }],
      ["ReconciliationStarted", { orderId: ORDER_ID, attempt: 1n }],
      ["FinalFailureRecorded", { orderId: ORDER_ID, attempt: 1n }],
      [
        "Settled",
        { orderId: ORDER_ID, attempt: 1n, principalUsdc: 1n, feeUsdc: 0n, unusedUsdc: 0n },
      ],
      ["OrderCancelled", { orderId: ORDER_ID, amountUsdc: 1n }],
    ] as [string, Record<string, unknown>][]) {
      const event = decodeVaultLog(vaultLog(name, args));
      assert.ok(event !== null, name);
      states.add(event.state);
    }
    assert.deepEqual(
      [...states].sort(),
      ["ASSIGNED", "CANCELLED", "FINAL_FAILED", "LOCKED", "PAYING", "RECONCILING", "SETTLED"],
    );
  });
});

describe("observation assembly", () => {
  it("carries every decoded field, and the log's block position, into the observation", () => {
    const log = vaultLog("PaymentInitiated", {
      orderId: ORDER_ID,
      attempt: 2n,
      providerRefHash: REF_HASH,
    });
    const event = decodeVaultLog(log);
    assert.ok(event !== null);
    const intentId = `0x${"77".repeat(32)}` as Bytes32;

    const observation = toObservation(event, intentId, OWNER, 296n, VAULT, log);

    assert.equal(observation.chainId, 296n);
    assert.equal(observation.intentId, intentId);
    assert.equal(observation.orderId, ORDER_ID);
    assert.equal(observation.ownerAddress, OWNER);
    assert.equal(observation.vaultAddress, VAULT);
    assert.equal(observation.state, "PAYING");
    assert.equal(observation.attempt, 2n);
    assert.equal(observation.providerRefHash, REF_HASH);
    assert.equal(observation.providerStatus, "INITIATED");
    assert.equal(observation.kind, "PaymentInitiated");
    assert.equal(observation.logIndex, 3);
    assert.equal(observation.blockNumber, 100n);
    assert.equal(observation.blockHash, `0x${"ab".repeat(32)}`);
    assert.equal(observation.txIndex, 0);
    assert.equal(observation.setsSettler, false);
    assert.equal(observation.recordsAttempt, true);
  });

  it("refuses to build an observation from a log with no block position", () => {
    const log = {
      ...vaultLog("OrderCreated", { orderId: ORDER_ID, owner: OWNER, maxDebitUsdc: 1n }),
      blockNumber: null,
    } as unknown as Log;
    const event = decodeVaultLog(log);
    assert.ok(event !== null);
    assert.throws(
      () => toObservation(event, ZERO_BYTES32, OWNER, 296n, VAULT, log),
      (error: unknown) => error instanceof ProtocolError,
    );
  });
});

describe("chain configuration", () => {
  it("reports no vault when nothing is configured", () => {
    assert.equal(loadChainConfig({}), null);
  });

  it("loads a complete configuration", () => {
    const config = loadChainConfig({
      CHAIN_RPC_URL: "https://example.invalid/rpc",
      CHAIN_ID: "296",
      VAULT_ADDRESS: VAULT,
      VAULT_START_BLOCK: "1234",
      SETTLEMENT_TOKEN: ASSET,
    });
    assert.ok(config !== null);
    assert.equal(config.chainId, 296n);
    assert.equal(config.vaultAddress, VAULT);
    assert.equal(config.startBlock, 1234n);
    assert.equal(config.confirmations, 0n);
  });

  it("requires a nonzero settlement token whenever the observer is configured", () => {
    const config = {
      CHAIN_RPC_URL: "https://example.invalid/rpc", CHAIN_ID: "296",
      VAULT_ADDRESS: VAULT, VAULT_START_BLOCK: "1",
    };
    assert.throws(() => loadChainConfig(config), /SETTLEMENT_TOKEN/);
    assert.throws(() => loadChainConfig({ ...config, SETTLEMENT_TOKEN: ZERO_ADDRESS }), /SETTLEMENT_TOKEN/);
  });

  it("refuses a half-configured observer rather than reading the wrong vault", () => {
    // A missing vault address with everything else present would otherwise
    // leave the observer pointed at nothing, or at a default.
    assert.throws(
      () => loadChainConfig({ CHAIN_RPC_URL: "https://example.invalid/rpc", CHAIN_ID: "296" }),
      /VAULT_ADDRESS/,
    );
    assert.throws(
      () =>
        loadChainConfig({
          CHAIN_ID: "296",
          VAULT_ADDRESS: VAULT,
          VAULT_START_BLOCK: "1",
        }),
      /CHAIN_RPC_URL/,
    );
    assert.throws(
      () =>
        loadChainConfig({
          CHAIN_RPC_URL: "https://example.invalid/rpc",
          CHAIN_ID: "two hundred",
          VAULT_ADDRESS: VAULT,
          VAULT_START_BLOCK: "1",
        }),
      /CHAIN_ID/,
    );
  });
});

const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();
describe(
  "chain cursor and exact intent binding",
  {
    skip:
      testDatabaseUrl === ""
        ? "TEST_DATABASE_URL is not set, so the chain persistence suite cannot run"
        : false,
  },
  () => {
    let pool: Pool;
    let schema: string;

    before(async () => {
      schema = `payblo_chain_${randomBytes(6).toString("hex")}`;
      const setup = createPool(testDatabaseUrl, 2);
      await setup.query(`CREATE SCHEMA ${schema}`);
      await setup.end();
      pool = createPool(testDatabaseUrl, 4, schema);
      await runMigrations(pool, { mode: "local-scratch" });
    });

    after(async () => {
      await pool.end();
      const teardown = createPool(testDatabaseUrl, 2);
      await teardown.query(`DROP SCHEMA ${schema} CASCADE`);
      await teardown.end();
    });

    /** The default intent authorization the stub vault's getOrder returns, unless overridden. */
    const DEFAULT_RECIPIENT_COMMITMENT = `0x${"9a".repeat(32)}` as Bytes32;
    const DEFAULT_MAX_FEE_USDC = 0n;
    const DEFAULT_MIN_INR_PAISE = 1n;
    const DEFAULT_DEADLINE_SECONDS = 3600n;

    /** Fields of one stored intent, matching what insertIntent wrote. */
    type IntentFixture = {
      intentId: Bytes32;
      ownerAddress: Address;
      maxDebitUsdc: bigint;
      recipientCommitment: Bytes32;
      maxFeeUsdc: bigint;
      minInrPaise: bigint;
      deadlineSeconds: bigint;
    };

    /**
     * Inserts an intent directly, to stand in for a customer request.
     *
     * Inputs:
     *   ownerAddress - Owner of the intent.
     *   maxDebitUsdc - Debit ceiling in USDC native units.
     *   overrides - Fields to replace, for a test that needs a specific
     *   recipient commitment or ceiling to check the authorization logic.
     *
     * Returns:
     *   The fixture, with every field the on-chain Order would also carry.
     *
     * Errors:
     *   DatabaseError - If the insert failed.
     */
    async function insertIntent(
      ownerAddress: Address,
      maxDebitUsdc: bigint,
      overrides: Partial<
        Pick<IntentFixture, "recipientCommitment" | "maxFeeUsdc" | "minInrPaise" | "deadlineSeconds">
      > = {},
    ): Promise<IntentFixture> {
      const intentId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const recipientCommitment = overrides.recipientCommitment ?? DEFAULT_RECIPIENT_COMMITMENT;
      const maxFeeUsdc = overrides.maxFeeUsdc ?? DEFAULT_MAX_FEE_USDC;
      const minInrPaise = overrides.minInrPaise ?? DEFAULT_MIN_INR_PAISE;
      const deadlineSeconds = overrides.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS;
      await pool.query(
        `INSERT INTO intents (
           intent_id, owner_id, owner_address, idempotency_key, request_digest,
           recipient_commitment, recipient_ciphertext, recipient_iv, recipient_tag,
           recipient_salt, settlement_asset, max_debit_usdc, max_fee_usdc,
           min_inr_paise, risk_preference, deadline_seconds
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          intentId,
          "owner-1",
          ownerAddress,
          randomBytes(8).toString("hex"),
          `0x${randomBytes(32).toString("hex")}`,
          recipientCommitment,
          randomBytes(16),
          randomBytes(12),
          randomBytes(16),
          `0x${randomBytes(32).toString("hex")}`,
          ASSET,
          maxDebitUsdc.toString(),
          maxFeeUsdc.toString(),
          minInrPaise.toString(),
          "BALANCED",
          deadlineSeconds.toString(),
        ],
      );
      return {
        intentId,
        ownerAddress,
        maxDebitUsdc,
        recipientCommitment,
        maxFeeUsdc,
        minInrPaise,
        deadlineSeconds,
      };
    }

    /**
     * A chain client that answers only what observeRange asks, from a fixed
     * list of logs and a fixed map of orders getOrder may be asked about.
     * Real encoded logs go through the real decoder; only the transport is
     * stubbed, so the test still exercises decoding and mapping.
     *
     * Inputs:
     *   chainId - Chain id to report.
     *   logs - Logs to return for any range, filtered by block number.
     *   orders - What getOrder answers for a given order id, keyed by it.
     *   Defaults to an empty map for tests that never reach an authorization
     *   check (an AssignmentInvalidated with no OrderCreated, for instance).
     *   settlementToken - Token returned by the vault.
     *
     * Returns:
     *   An object usable where a PublicClient is expected.
     *
     * Errors:
     *   None.
     */
    function stubClient(
      chainId: bigint,
      logs: Log[],
      orders: Map<
        Bytes32,
        {
          owner: Address;
          recipientCommitment: Bytes32;
          maxDebitUsdc: bigint;
          maxFeeUsdc: bigint;
          minInrPaise: bigint;
          deadline: bigint;
        }
      > = new Map(),
      settlementToken: Address = ASSET,
    ): PublicClient {
      return {
        getChainId: async () => Number(chainId),
        getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
          logs.filter(
            (log) =>
              log.blockNumber !== null &&
              log.blockNumber >= fromBlock &&
              log.blockNumber <= toBlock,
          ),
        readContract: async ({ args, functionName }: { args: readonly [Bytes32]; functionName: string }) => {
          if (functionName === "settlementToken") return settlementToken;
          const fields = orders.get(args[0]);
          if (fields === undefined) {
            throw new Error(`stubClient has no getOrder fixture for ${args[0]}`);
          }
          return {
            owner: fields.owner,
            recipientCommitment: fields.recipientCommitment,
            maxDebitUsdc: fields.maxDebitUsdc,
            maxFeeUsdc: fields.maxFeeUsdc,
            minInrPaise: fields.minInrPaise,
            deadline: fields.deadline,
            state: 0,
            attempt: 0n,
            settler: ZERO_ADDRESS,
            providerRefHash: ZERO_BYTES32,
            quoteExpiry: 0n,
            failureVerified: false,
          };
        },
      } as unknown as PublicClient;
    }

    /**
     * Builds the getOrder fixture a fresh order built from this intent would
     * answer with, for stubClient's orders map.
     *
     * Inputs:
     *   intent - Intent fixture the order was created from.
     *
     * Returns:
     *   The fields readOrder would read back.
     *
     * Errors: None.
     */
    function orderFieldsFor(intent: IntentFixture) {
      return {
        owner: intent.ownerAddress,
        recipientCommitment: intent.recipientCommitment,
        maxDebitUsdc: intent.maxDebitUsdc,
        maxFeeUsdc: intent.maxFeeUsdc,
        minInrPaise: intent.minInrPaise,
        deadline: intent.deadlineSeconds,
      };
    }

    it("creates a cursor one block before the starting block, so the first scan includes it", async () => {
      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, VAULT, 500n);
        assert.equal(cursor.lastScannedBlock, 499n);
        assert.equal(cursor.chainId, 296n);
      });
    });

    it("keeps one cursor per vault, not one per read", async () => {
      await withTransaction(pool, async (tx) => {
        await readCursor(tx, 296n, VAULT, 500n);
      });
      await withTransaction(pool, async (tx) => {
        const again = await readCursor(tx, 296n, VAULT, 999n);
        // The starting block applies only when the cursor is created.
        assert.equal(again.lastScannedBlock, 499n);
      });
      const count = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM chain_cursors WHERE vault_address = $1",
        [VAULT],
      );
      assert.equal(count.rows[0]?.n, "1");
    });

    it("advances a cursor and refuses to move it backward", async () => {
      const vault = `0x${"a1".repeat(20)}` as Address;
      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, vault, 10n);
        await advanceCursor(tx, cursor, 42n);
      });
      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, vault, 10n);
        assert.equal(cursor.lastScannedBlock, 42n);
        // Moving back would re-open a range whose logs were already applied.
        await assert.rejects(
          () => advanceCursor(tx, cursor, 41n),
          (error: unknown) => error instanceof ProtocolError,
        );
      });
    });

    it("applies an observed order using the exact intent link, and advances the cursor past it", async () => {
      const vault = `0x${"c1".repeat(20)}` as Address;
      const owner = `0x${"c2".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 9_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 9_000_000n }),
        address: vault,
        blockNumber: 5n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);

      const result = await observeRange(
        pool,
        stubClient(296n, [created, consumed], orders),
        296n,
        vault,
        0n,
        10n,
      );

      assert.equal(result.decoded, 1);
      assert.equal(result.applied, 1);
      assert.equal(result.unresolved, 0);
      assert.equal(result.toBlock, 10n);

      const row = await pool.query<{ intent_id: string; state: string; owner_address: string }>(
        "SELECT intent_id, state, owner_address FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(row.rows[0]?.intent_id, intent.intentId);
      assert.equal(row.rows[0]?.state, "LOCKED");
      assert.equal(row.rows[0]?.owner_address, owner);

      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, vault, 0n);
        assert.equal(cursor.lastScannedBlock, 10n);
      });
    });

    it("applies the same log once when the range is read twice", async () => {
      const vault = `0x${"c3".repeat(20)}` as Address;
      const owner = `0x${"c4".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 8_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 8_000_000n }),
        address: vault,
        blockNumber: 2n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);
      const client = stubClient(296n, [created, consumed], orders);

      const first = await observeRange(pool, client, 296n, vault, 0n, 3n);
      assert.equal(first.applied, 1);

      // Re-reading the same range is safe: the cursor has moved, so nothing is
      // read again, and chain_receipts would reject it even if it were.
      const second = await observeRange(pool, client, 296n, vault, 0n, 3n);
      assert.equal(second.decoded, 0);
      assert.equal(second.applied, 0);

      const count = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM chain_receipts WHERE order_id = $1",
        [orderId],
      );
      assert.equal(count.rows[0]?.n, "1");
    });

    it("records an unresolved observation and still moves past it when no IntentConsumed names the order", async () => {
      // No IntentConsumed log at all, which the real vault only omits if it
      // never ran: inventing a link here would mean guessing it. The cursor
      // still advances: the log is history and will not change, and stopping
      // here would block every later order behind it.
      const vault = `0x${"c5".repeat(20)}` as Address;
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const log = {
        ...vaultLog("OrderCreated", {
          orderId,
          owner: `0x${"c6".repeat(20)}`,
          maxDebitUsdc: 1_234n,
        }),
        address: vault,
        blockNumber: 1n,
      } as Log;

      const result = await observeRange(pool, stubClient(296n, [log]), 296n, vault, 0n, 2n);

      assert.equal(result.decoded, 1);
      assert.equal(result.applied, 0);
      assert.equal(result.unresolved, 1);

      const row = await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [orderId]);
      assert.equal(row.rowCount, 0);
      const unresolved = await pool.query<{ reason: string }>(
        "SELECT reason FROM unresolved_observations WHERE order_id = $1",
        [orderId],
      );
      assert.equal(unresolved.rowCount, 1);
      assert.match(unresolved.rows[0]!.reason, /IntentConsumed/);
      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, vault, 0n);
        assert.equal(cursor.lastScannedBlock, 2n);
      });
    });

    it("rejects cross-transaction intent bindings and mismatched vault settlement tokens", async () => {
      for (const mismatch of ["transaction", "token", "owner", "debit"] as const) {
        const vault = `0x${randomBytes(20).toString("hex")}` as Address;
        const intent = await insertIntent(OWNER, 2_000_000n);
        const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
        const created = {
          ...vaultLog("OrderCreated", { orderId, owner: OWNER, maxDebitUsdc: 2_000_000n }),
          address: vault, blockNumber: 1n,
        } as Log;
        const consumed = intentConsumedLog(intent.intentId, orderId, created);
        const fields = orderFieldsFor(intent);
        if (mismatch === "transaction") consumed.transactionHash = REF_HASH;
        if (mismatch === "owner") fields.owner = SETTLER;
        if (mismatch === "debit") fields.maxDebitUsdc += 1n;
        const result = await observeRange(pool, stubClient(296n, [consumed, created],
          new Map([[orderId, fields]]), mismatch === "token" ? SETTLER : ASSET), 296n, vault, 1n, 1n);
        assert.equal(result.applied, 0);
        assert.equal(result.unresolved, 1);
        assert.equal((await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [orderId])).rowCount, 0);
      }
    });

    it("re-verifies the exact creation binding even when an order row already exists", async () => {
      const vault = `0x${randomBytes(20).toString("hex")}` as Address;
      const intent = await insertIntent(OWNER, 2_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner: OWNER, maxDebitUsdc: 2_000_000n }),
        address: vault, blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);
      const result = await observeRange(pool, stubClient(296n, [created, consumed], orders), 296n, vault, 1n, 1n);
      assert.equal(result.applied, 1);
      // Simulate a deliberate operator rescan rather than trusting the old row.
      await pool.query("UPDATE chain_cursors SET last_scanned_block = 0 WHERE chain_id = 296 AND vault_address = $1", [vault]);
      await assert.rejects(
        () => observeRange(pool, stubClient(296n, [created, { ...consumed, transactionHash: REF_HASH }], orders), 296n, vault, 1n, 1n),
        /Cannot reverify/,
      );
      const row = await pool.query("SELECT intent_id, state FROM orders WHERE order_id = $1", [orderId]);
      assert.deepEqual(row.rows[0], { intent_id: intent.intentId, state: "LOCKED" });
    });

    it("rolls back the entire range and cursor on a malformed or incomplete known log", async () => {
      for (const damage of ["data", "position", "removed", "binding"] as const) {
        const vault = `0x${randomBytes(20).toString("hex")}` as Address;
        const intent = await insertIntent(OWNER, 2_000_000n);
        const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
        const created = {
          ...vaultLog("OrderCreated", { orderId, owner: OWNER, maxDebitUsdc: 2_000_000n }),
          address: vault, blockNumber: 1n,
        } as Log;
        const consumed = intentConsumedLog(intent.intentId, orderId, created);
        const later = {
          ...vaultLog("QuoteAssigned", { orderId, attempt: 1n, settler: SETTLER, principalUsdc: 1n }),
          address: vault, blockNumber: 2n,
        } as Log;
        if (damage === "data") later.data = "0x";
        if (damage === "position") later.transactionHash = null;
        if (damage === "removed") later.removed = true;
        if (damage === "binding") consumed.topics = [consumed.topics[0]!];
        const chain = stubClient(296n, [later, consumed, created], new Map([[orderId, orderFieldsFor(intent)]]));
        await withTransaction(pool, (tx) => readCursor(tx, 296n, vault, 1n));
        await assert.rejects(() => observeRange(pool, chain, 296n, vault, 1n, 2n), ProtocolError);
        assert.equal((await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [orderId])).rowCount, 0);
        await withTransaction(pool, async (tx) => {
          assert.equal((await readCursor(tx, 296n, vault, 1n)).lastScannedBlock, 0n);
        });
      }
    });

    it("refuses to link an order whose on-chain fields do not match the stored intent", async () => {
      // Same owner and ceiling as a legitimate intent, but the on-chain order
      // carries a different recipient commitment than what was stored. This
      // is exactly the case the removed owner+amount heuristic could not
      // catch: it would have linked this order to the wrong authorization.
      const vault = `0x${"c7".repeat(20)}` as Address;
      const owner = `0x${"c8".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 2_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 2_000_000n }),
        address: vault,
        blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const mismatched = {
        ...orderFieldsFor(intent),
        recipientCommitment: `0x${"ff".repeat(32)}` as Bytes32,
      };
      const orders = new Map([[orderId, mismatched]]);

      const result = await observeRange(
        pool,
        stubClient(296n, [created, consumed], orders),
        296n,
        vault,
        0n,
        2n,
      );

      assert.equal(result.applied, 0);
      assert.equal(result.unresolved, 1);
      const row = await pool.query("SELECT 1 FROM orders WHERE order_id = $1", [orderId]);
      assert.equal(row.rowCount, 0);
      const unresolved = await pool.query<{ reason: string }>(
        "SELECT reason FROM unresolved_observations WHERE order_id = $1",
        [orderId],
      );
      assert.match(unresolved.rows[0]!.reason, /recipient commitment/);
    });

    it("does not let an unrelated on-chain order with matching owner and amount reuse another intent", async () => {
      // Two intents, same owner, same debit ceiling: exactly what the
      // removed heuristic could not tell apart. Each order now links by its
      // own IntentConsumed log, never by guessing from owner and amount.
      const vault = `0x${"c9".repeat(20)}` as Address;
      const owner = `0x${"d0".repeat(20)}` as Address;
      const first = await insertIntent(owner, 3_000_000n, {
        recipientCommitment: `0x${"a1".repeat(32)}` as Bytes32,
      });
      const second = await insertIntent(owner, 3_000_000n, {
        recipientCommitment: `0x${"a2".repeat(32)}` as Bytes32,
      });
      const firstOrderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const secondOrderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;

      const createdOne = {
        ...vaultLog("OrderCreated", { orderId: firstOrderId, owner, maxDebitUsdc: 3_000_000n }),
        address: vault, blockNumber: 1n,
      } as Log;
      const createdTwo = {
        ...vaultLog("OrderCreated", { orderId: secondOrderId, owner, maxDebitUsdc: 3_000_000n }),
        address: vault, blockNumber: 1n, transactionIndex: 1, logIndex: 5,
      } as Log;
      const logs = [
        createdOne, intentConsumedLog(first.intentId, firstOrderId, createdOne),
        createdTwo, intentConsumedLog(second.intentId, secondOrderId, createdTwo),
      ];
      const orders = new Map([
        [firstOrderId, orderFieldsFor(first)],
        [secondOrderId, orderFieldsFor(second)],
      ]);

      const result = await observeRange(pool, stubClient(296n, logs, orders), 296n, vault, 0n, 1n);
      assert.equal(result.applied, 2);

      const rows = await pool.query<{ order_id: string; intent_id: string }>(
        "SELECT order_id, intent_id FROM orders WHERE order_id = ANY($1)",
        [[firstOrderId, secondOrderId]],
      );
      const byOrder = new Map(rows.rows.map((row) => [row.order_id, row.intent_id]));
      assert.equal(byOrder.get(firstOrderId), first.intentId);
      assert.equal(byOrder.get(secondOrderId), second.intentId);
    });

    it("links a later event through the order row, not by guessing an intent", async () => {
      const vault = `0x${"d1".repeat(20)}` as Address;
      const owner = `0x${"d2".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 6_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 6_000_000n }),
        address: vault,
        blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      // QuoteAssigned names no owner and no ceiling, so its intent can only
      // come from the order row written by OrderCreated.
      const assigned = {
        ...vaultLog("QuoteAssigned", {
          orderId,
          attempt: 1n,
          settler: SETTLER,
          principalUsdc: 5_000_000n,
        }),
        address: vault,
        blockNumber: 2n,
        logIndex: 7,
      } as Log;
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);

      const result = await observeRange(
        pool,
        stubClient(296n, [created, consumed, assigned], orders),
        296n,
        vault,
        0n,
        2n,
      );
      assert.equal(result.applied, 2);

      const row = await pool.query<{ state: string; settler_address: string; intent_id: string }>(
        "SELECT state, settler_address, intent_id FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(row.rows[0]?.state, "ASSIGNED");
      assert.equal(row.rows[0]?.settler_address, SETTLER);
      assert.equal(row.rows[0]?.intent_id, intent.intentId);

      // QuoteAssigned's own bound settler is now the attempt's history.
      const attempt = await pool.query<{ settler_address: string }>(
        "SELECT settler_address FROM attempts WHERE order_id = $1 AND attempt_number = 1",
        [orderId],
      );
      assert.equal(attempt.rows[0]?.settler_address, SETTLER);
    });

    it("preserves the settler through PaymentInitiated instead of erasing it", async () => {
      const vault = `0x${"d3".repeat(20)}` as Address;
      const owner = `0x${"d4".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 6_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 6_000_000n }),
        address: vault,
        blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const assigned = {
        ...vaultLog("QuoteAssigned", { orderId, attempt: 1n, settler: SETTLER, principalUsdc: 1n }),
        address: vault,
        blockNumber: 2n,
        logIndex: 1,
      } as Log;
      // PaymentInitiated's own ABI names no settler at all.
      const initiated = {
        ...vaultLog("PaymentInitiated", { orderId, attempt: 1n, providerRefHash: REF_HASH }),
        address: vault,
        blockNumber: 3n,
        logIndex: 1,
      } as Log;
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);

      const result = await observeRange(
        pool,
        stubClient(296n, [initiated, assigned, consumed, created], orders),
        296n,
        vault,
        0n,
        3n,
      );
      assert.equal(result.applied, 3);

      const row = await pool.query<{ state: string; settler_address: string }>(
        "SELECT state, settler_address FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(row.rows[0]?.state, "PAYING");
      assert.equal(row.rows[0]?.settler_address, SETTLER);
    });

    it("applies reversed logs in canonical transaction and log order within one block", async () => {
      const vault = `0x${randomBytes(20).toString("hex")}` as Address;
      const intent = await insertIntent(OWNER, 2_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner: OWNER, maxDebitUsdc: 2_000_000n }),
        address: vault, blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const assigned = {
        ...vaultLog("QuoteAssigned", { orderId, attempt: 1n, settler: SETTLER, principalUsdc: 1n }),
        address: vault, blockNumber: 1n, transactionIndex: 1, logIndex: 5,
      } as Log;
      const providerRefHash = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const initiated = {
        ...vaultLog("PaymentInitiated", { orderId, attempt: 1n, providerRefHash }),
        address: vault, blockNumber: 1n, transactionIndex: 1,
        transactionHash: assigned.transactionHash, logIndex: 6,
      } as Log;
      const result = await observeRange(pool, stubClient(296n, [initiated, assigned, consumed, created],
        new Map([[orderId, orderFieldsFor(intent)]])), 296n, vault, 1n, 1n);
      assert.equal(result.applied, 3);
      const row = await pool.query("SELECT state, settler_address, provider_ref_hash FROM orders WHERE order_id = $1", [orderId]);
      assert.deepEqual(row.rows[0], { state: "PAYING", settler_address: SETTLER, provider_ref_hash: providerRefHash });
    });

    it("records terminal memory from verified block timestamps, once per attempt", async () => {
      // Synthetic encoded logs in an isolated TEST database only. The real
      // observer must read the terminal block before it may record evidence.
      const vault = `0x${randomBytes(20).toString("hex")}` as Address;
      const intent = await insertIntent(OWNER, 2_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner: OWNER, maxDebitUsdc: 2_000_000n }),
        address: vault, blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const assigned = {
        ...vaultLog("QuoteAssigned", { orderId, attempt: 1n, settler: SETTLER, principalUsdc: 1_900_000n }),
        address: vault, blockNumber: 2n,
      } as Log;
      const initiated = {
        ...vaultLog("PaymentInitiated", { orderId, attempt: 1n, providerRefHash: `0x${randomBytes(32).toString("hex")}` }),
        address: vault, blockNumber: 3n,
      } as Log;
      const settled = {
        ...vaultLog("Settled", { orderId, attempt: 1n, principalUsdc: 1_900_000n, feeUsdc: 50_000n, unusedUsdc: 50_000n }),
        address: vault, blockNumber: 4n,
        blockHash: `0x${randomBytes(32).toString("hex")}`,
      } as Log;
      const timestamp = 1_765_000_000n;
      const base = stubClient(296n, [settled, initiated, assigned, consumed, created],
        new Map([[orderId, orderFieldsFor(intent)]]));
      const client = {
        ...base,
        getBlock: async () => ({ hash: settled.blockHash, number: settled.blockNumber, timestamp }),
      } as unknown as PublicClient;
      const result = await observeRange(pool, client, 296n, vault, 1n, 4n);
      assert.equal(result.applied, 4);
      const caller = { ownerId: "owner-1", ownerAddress: OWNER };
      const memory = await readPaymentContext(pool, caller, { chainId: 296n, vaultAddress: vault }, timestamp + 1n);
      assert.equal(memory.lastSuccessfulPayment?.settlerAddress, SETTLER);
      assert.equal(memory.lastSuccessfulPayment?.settledDebitUsdc, "1950000");
      assert.equal(memory.lastSuccessfulPayment?.transactionHash, settled.transactionHash);
      assert.equal(memory.lastSuccessfulPayment?.terminalSeconds, timestamp.toString());
      assert.equal(memory.lastSuccessfulPayment?.amountInrPaise, null);
      assert.equal(memory.independentFiatVerification, false);
      assert.equal(memory.successfulPayments30Days, "1");
      assert.equal(memory.agents[0]?.trend, "INSUFFICIENT_EVIDENCE");
      // Re-reading the same block does not add another outcome.
      await pool.query("UPDATE chain_cursors SET last_scanned_block = 3 WHERE chain_id = 296 AND vault_address = $1", [vault]);
      assert.equal((await observeRange(pool, client, 296n, vault, 1n, 4n)).applied, 0);
      assert.equal((await pool.query("SELECT 1 FROM attempt_outcomes WHERE order_id = $1", [orderId])).rowCount, 1);
      // A bad block response must halt the read, even during replay.
      await pool.query("UPDATE chain_cursors SET last_scanned_block = 3 WHERE chain_id = 296 AND vault_address = $1", [vault]);
      const bad = { ...base, getBlock: async () => ({ hash: REF_HASH, number: 4n, timestamp }) } as unknown as PublicClient;
      await assert.rejects(() => observeRange(pool, bad, 296n, vault, 1n, 4n), /block time/);
      const cursor = await pool.query("SELECT last_scanned_block::text AS block FROM chain_cursors WHERE vault_address = $1", [vault]);
      assert.equal(cursor.rows[0]?.block, "3");
    });

    it("preserves the attempt number through OrderCancelled instead of resetting it to zero", async () => {
      const vault = `0x${"d5".repeat(20)}` as Address;
      const owner = `0x${"d6".repeat(20)}` as Address;
      const intent = await insertIntent(owner, 6_000_000n);
      const orderId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
      const created = {
        ...vaultLog("OrderCreated", { orderId, owner, maxDebitUsdc: 6_000_000n }),
        address: vault,
        blockNumber: 1n,
      } as Log;
      const consumed = intentConsumedLog(intent.intentId, orderId, created);
      const assigned = {
        ...vaultLog("QuoteAssigned", { orderId, attempt: 1n, settler: SETTLER, principalUsdc: 1n }),
        address: vault,
        blockNumber: 2n,
        logIndex: 1,
      } as Log;
      // OrderCancelled's own ABI names no attempt at all.
      const cancelled = {
        ...vaultLog("OrderCancelled", { orderId, amountUsdc: 6_000_000n }),
        address: vault,
        blockNumber: 3n,
        logIndex: 1,
      } as Log;
      const orders = new Map([[orderId, orderFieldsFor(intent)]]);

      const result = await observeRange(
        pool,
        stubClient(296n, [created, consumed, assigned, cancelled], orders),
        296n,
        vault,
        0n,
        3n,
      );
      assert.equal(result.applied, 3);

      const row = await pool.query<{ state: string; attempt: string }>(
        "SELECT state, attempt::text AS attempt FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(row.rows[0]?.state, "CANCELLED");
      assert.equal(row.rows[0]?.attempt, "1");
    });

    it("refuses to read a chain other than the one configured", async () => {
      // An RPC URL pointing at the wrong network would otherwise build the
      // projection from another chain's logs.
      await assert.rejects(
        () => observeRange(pool, stubClient(1n, []), 296n, VAULT, 0n, 1n),
        (error: unknown) => error instanceof ProtocolError,
      );
    });

    it("reads at most MAX_BLOCK_SPAN blocks in one pass", async () => {
      const vault = `0x${"ea".repeat(20)}` as Address;
      const result = await observeRange(
        pool,
        stubClient(296n, []),
        296n,
        vault,
        0n,
        MAX_BLOCK_SPAN * 5n,
      );
      assert.equal(result.fromBlock, 1n);
      assert.equal(result.toBlock, MAX_BLOCK_SPAN);
    });

    it("does nothing when the head is not ahead of the cursor", async () => {
      const vault = `0x${"eb".repeat(20)}` as Address;
      await withTransaction(pool, async (tx) => {
        const cursor = await readCursor(tx, 296n, vault, 0n);
        await advanceCursor(tx, cursor, 50n);
      });
      const result = await observeRange(pool, stubClient(296n, []), 296n, vault, 0n, 50n);
      assert.equal(result.decoded, 0);
      assert.equal(result.toBlock, 50n);
    });

    it("queues one observation job per interval, however often it ticks", async () => {
      const config = loadChainConfig({
        CHAIN_RPC_URL: "https://example.invalid/rpc",
        CHAIN_ID: "296",
        VAULT_ADDRESS: `0x${"ec".repeat(20)}`,
        VAULT_START_BLOCK: "0",
        SETTLEMENT_TOKEN: ASSET,
      })!;
      const now = 1_765_000_000_000;

      const first = await enqueueObservation(pool, config, now);
      const again = await enqueueObservation(pool, config, now + 1);
      assert.equal(first.created, true);
      // Same interval, so the dedupe key matches and the queue collapses it.
      assert.equal(again.created, false);
      assert.equal(again.jobId, first.jobId);

      // The next interval is a new job, or observation would stop after one.
      const next = await enqueueObservation(pool, config, now + OBSERVE_INTERVAL_MS);
      assert.equal(next.created, true);
      assert.notEqual(next.jobId, first.jobId);
    });

    it("queues observation separately for each vault", async () => {
      const base = {
        CHAIN_RPC_URL: "https://example.invalid/rpc",
        CHAIN_ID: "296",
        VAULT_START_BLOCK: "0",
        SETTLEMENT_TOKEN: ASSET,
      };
      const one = loadChainConfig({ ...base, VAULT_ADDRESS: `0x${"ed".repeat(20)}` })!;
      const two = loadChainConfig({ ...base, VAULT_ADDRESS: `0x${"ee".repeat(20)}` })!;
      const now = 1_766_000_000_000;

      const a = await enqueueObservation(pool, one, now);
      const b = await enqueueObservation(pool, two, now);
      assert.equal(a.created, true);
      assert.equal(b.created, true);
      assert.notEqual(a.jobId, b.jobId);
    });

    it("bounds the block span so a relay cannot silently truncate a range", () => {
      assert.ok(MAX_BLOCK_SPAN > 0n);
      assert.ok(MAX_BLOCK_SPAN <= 1000n);
    });
  },
);

/**
 * Guards the one thing the decode tests cannot: that this adapter's ABI is the
 * contract's ABI. Every decode test above builds its log from VAULT_EVENTS_ABI,
 * so they would all pass against an ABI that no deployed vault emits.
 */
const artifactPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "contracts",
  "out",
  "SettlementVault.sol",
  "SettlementVault.json",
);
describe(
  "vault ABI matches the compiled contract",
  {
    skip: existsSync(artifactPath)
      ? false
      : "contracts/out is absent; run `forge build` to check the ABI against the contract",
  },
  () => {
    type AbiInput = { name: string; type: string; indexed?: boolean };
    type AbiEntry = { type: string; name?: string; inputs?: AbiInput[] };

    const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as { abi: AbiEntry[] };
    const contractEvents = new Map<string, AbiInput[]>();
    for (const entry of artifact.abi) {
      if (entry.type === "event" && entry.name !== undefined) {
        contractEvents.set(entry.name, entry.inputs ?? []);
      }
    }

    /**
     * Checks one declared event's inputs against the contract's.
     *
     * Inputs:
     *   name - Event name.
     *   inputs - This adapter's declared inputs.
     *
     * Returns: nothing.
     *
     * Errors:
     *   AssertionError - If the event is missing, or an input's name, type,
     *   or indexed flag disagrees.
     */
    function assertEventMatches(
      name: string,
      inputs: readonly { name: string; type: string; indexed: boolean }[],
    ): void {
      const theirs = contractEvents.get(name);
      assert.ok(theirs !== undefined, `${name} is not an event on SettlementVault`);
      assert.equal(theirs.length, inputs.length, `${name} input count`);
      for (const [index, input] of inputs.entries()) {
        const other: AbiInput = theirs[index]!;
        assert.equal(other.name, input.name, `${name}.${input.name} name`);
        assert.equal(other.type, input.type, `${name}.${input.name} type`);
        // An indexed flag that disagrees moves the value between topics and
        // data, so decoding would read the wrong bytes.
        assert.equal(other.indexed ?? false, input.indexed, `${name}.${input.name} indexed`);
      }
    }

    it("declares every vault event with the contract's exact types and indexed flags", () => {
      for (const mine of VAULT_EVENTS_ABI) {
        assertEventMatches(mine.name, mine.inputs);
      }
    });

    it("declares IntentConsumed with the contract's exact types and indexed flags", () => {
      for (const mine of INTENT_EVENTS_ABI) {
        assertEventMatches(mine.name, mine.inputs);
      }
    });

    it("leaves out only events that name no order", () => {
      const declared = new Set<string>([
        ...VAULT_EVENTS_ABI.map((entry) => entry.name),
        ...INTENT_EVENTS_ABI.map((entry) => entry.name),
      ]);
      const omitted = [...contractEvents.keys()].filter((name) => !declared.has(name)).sort();
      assert.deepEqual(omitted, [
        "AttestorUpdated",
        "CoordinatorUpdated",
        "Deposited",
        "EIP712DomainChanged",
        "OwnershipTransferred",
        "Paused",
        "Unpaused",
        "Withdrawn",
      ]);
    });
  },
);
