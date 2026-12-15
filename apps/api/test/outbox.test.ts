import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { Bytes32 } from "@payblo/shared";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import {
  ReceiptPayloadMismatchError,
  claimNextPendingReceipt,
  enqueueReceipt,
  markReceiptFailed,
  markReceiptPublished,
  payloadDigestOf,
} from "../src/chain/outbox.ts";
import {
  type HcsTransport,
  MAX_PUBLISH_ATTEMPTS,
  publishPendingReceipts,
} from "../src/chain/hcs.ts";

const testDatabaseUrl = (process.env.TEST_DATABASE_URL ?? "").trim();

/**
 * Builds a fresh receipt id so each test owns rows no other test can see.
 *
 * Inputs: none.
 *
 * Returns:
 *   A 32-byte hex id.
 *
 * Errors: None.
 */
function freshReceiptId(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}` as Bytes32;
}

describe(
  "outbox (EX02)",
  {
    skip:
      testDatabaseUrl === ""
        ? "TEST_DATABASE_URL is not set, so the outbox suite cannot run"
        : false,
  },
  () => {
    let pool: Pool;
    let schema: string;

    // A fresh schema per test, not per file: several tests here assert which
    // row is the oldest pending one or that none is left pending, and a row
    // another test in this file left PENDING would otherwise be claimed
    // first and make an unrelated test fail.
    beforeEach(async () => {
      schema = `payblo_outbox_${randomBytes(6).toString("hex")}`;
      const setup = createPool(testDatabaseUrl, 2);
      await setup.query(`CREATE SCHEMA ${schema}`);
      await setup.end();
      pool = createPool(testDatabaseUrl, 8, schema);
      await runMigrations(pool, { mode: "local-scratch" });
    });

    afterEach(async () => {
      await pool.end();
      const teardown = createPool(testDatabaseUrl, 2);
      await teardown.query(`DROP SCHEMA ${schema} CASCADE`);
      await teardown.end();
    });

    it("queues a new message and reports it was not already queued", async () => {
      const receiptId = freshReceiptId();
      const result = await enqueueReceipt(pool, "hcs-decisions", receiptId, {
        orderId: "0x01",
        mode: "DETERMINISTIC",
      });
      assert.equal(result.alreadyQueued, false);
      assert.ok(result.outboxId.length > 0);
    });

    it("returns the original row when the same receipt and payload are queued again", async () => {
      const receiptId = freshReceiptId();
      const payload = { orderId: "0x02", mode: "ABSTAINED" };
      const first = await enqueueReceipt(pool, "hcs-decisions", receiptId, payload);
      const second = await enqueueReceipt(pool, "hcs-decisions", receiptId, payload);
      assert.equal(second.alreadyQueued, true);
      assert.equal(second.outboxId, first.outboxId);
    });

    it("is insensitive to key order when deciding a payload repeats", async () => {
      const receiptId = freshReceiptId();
      const first = await enqueueReceipt(pool, "hcs-decisions", receiptId, { a: 1, b: 2 });
      const second = await enqueueReceipt(pool, "hcs-decisions", receiptId, { b: 2, a: 1 });
      assert.equal(second.alreadyQueued, true);
      assert.equal(second.outboxId, first.outboxId);
    });

    it("refuses a receipt id reused with a different payload", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { orderId: "0x03" });
      await assert.rejects(
        () => enqueueReceipt(pool, "hcs-decisions", receiptId, { orderId: "0x04" }),
        ReceiptPayloadMismatchError,
      );
    });

    it("computes the same digest regardless of key order, and a different one for different content", () => {
      const a = payloadDigestOf({ x: 1, y: 2 });
      const b = payloadDigestOf({ y: 2, x: 1 });
      const c = payloadDigestOf({ x: 1, y: 3 });
      assert.equal(a, b);
      assert.notEqual(a, c);
    });

    it("claims the oldest pending message and leaves none pending for a second claim", async () => {
      const first = await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: 1 });
      const second = await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: 2 });

      const claimed = new Set<string>();
      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        // Claiming does not change state, so the same row would be returned
        // again by a second claim inside the same transaction; mark it
        // published here to prove the caller, not this function, owns that.
        await markReceiptPublished(tx, message!.outboxId, "topic.0.1");
        claimed.add(message!.outboxId);
      });
      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        await markReceiptPublished(tx, message!.outboxId, "topic.0.2");
        claimed.add(message!.outboxId);
      });

      assert.equal(claimed.size, 2);
      assert.ok(claimed.has(first.outboxId));
      assert.ok(claimed.has(second.outboxId));

      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.equal(message, null);
      });
    });

    it("skips a row another transaction still holds, instead of waiting or doubling up", async () => {
      await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: "lock-a" });
      await enqueueReceipt(pool, "hcs-decisions", freshReceiptId(), { seq: "lock-b" });

      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        const held = await claimNextPendingReceipt(holder);
        assert.ok(held !== null);

        // A second transaction claiming at the same time must not see the row
        // the first one is still holding.
        const other = await withTransaction(pool, (tx) => claimNextPendingReceipt(tx));
        assert.ok(other !== null);
        assert.notEqual(other!.outboxId, held!.outboxId);

        await holder.query("ROLLBACK");
      } finally {
        holder.release();
      }
    });

    it("records a failure without changing state, so the row stays pending for a retry", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { seq: "retry-me" });

      await withTransaction(pool, async (tx) => {
        const message = await claimNextPendingReceipt(tx);
        assert.ok(message !== null);
        assert.equal(message!.receiptId, receiptId);
        await markReceiptFailed(tx, message!.outboxId, "HCS transport is not configured");
      });

      // The row was not moved to FAILED, so it is still the one a fresh claim
      // picks up: state is the caller's decision, not this module's.
      const stillPending = await withTransaction(pool, (tx) => claimNextPendingReceipt(tx));
      assert.ok(stillPending !== null);
      assert.equal(stillPending!.receiptId, receiptId);
      assert.equal(stillPending!.attemptsMade, 1);
      assert.equal(stillPending!.lastError, "HCS transport is not configured");
    });
    it("publishes pending receipts to HCS and records where each landed", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { mode: "DETERMINISTIC" });
      const submitted: string[] = [];
      const transport: HcsTransport = {
        submit: async (message) => {
          submitted.push(message);
          return { topicId: "0.0.5005", sequenceNumber: "7", transactionId: "0.0.42@1.2" };
        },
      };

      const result = await publishPendingReceipts(pool, transport);
      assert.deepEqual(result, { published: 1, failed: 0 });

      // The message carries the receipt id, so a resend after a crash is a
      // duplicate a reader can drop.
      const sent = JSON.parse(submitted[0]!) as { receiptId: string; payloadDigest: string };
      assert.equal(sent.receiptId, receiptId);
      assert.equal(sent.payloadDigest, payloadDigestOf({ mode: "DETERMINISTIC" }));

      const row = await pool.query<{ state: string; published_ref: string }>(
        "SELECT state, published_ref FROM outbox WHERE receipt_id = $1",
        [receiptId],
      );
      assert.equal(row.rows[0]?.state, "PUBLISHED");
      assert.equal(row.rows[0]?.published_ref, "0.0.5005:7:0.0.42@1.2");

      // Nothing left to publish: a second run sends nothing.
      assert.deepEqual(await publishPendingReceipts(pool, transport), { published: 0, failed: 0 });
      assert.equal(submitted.length, 1);
    });

    it("keeps a receipt pending after a failed publish and gives up after the attempt budget", async () => {
      const receiptId = freshReceiptId();
      await enqueueReceipt(pool, "hcs-decisions", receiptId, { mode: "FALLBACK" });
      const transport: HcsTransport = {
        submit: async () => {
          throw new Error("INSUFFICIENT_PAYER_BALANCE");
        },
      };

      for (let run = 1; run < MAX_PUBLISH_ATTEMPTS; run += 1) {
        assert.deepEqual(await publishPendingReceipts(pool, transport), { published: 0, failed: 1 });
        const row = await pool.query<{ state: string }>(
          "SELECT state FROM outbox WHERE receipt_id = $1",
          [receiptId],
        );
        assert.equal(row.rows[0]?.state, "PENDING");
      }

      await publishPendingReceipts(pool, transport);
      const final = await pool.query<{ state: string; attempts_made: number; last_error: string }>(
        "SELECT state, attempts_made, last_error FROM outbox WHERE receipt_id = $1",
        [receiptId],
      );
      assert.equal(final.rows[0]?.state, "FAILED");
      assert.equal(final.rows[0]?.attempts_made, MAX_PUBLISH_ATTEMPTS);
      assert.match(final.rows[0]?.last_error ?? "", /INSUFFICIENT_PAYER_BALANCE/);
    });
  },
);
