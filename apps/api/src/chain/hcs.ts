import {
  AccountId,
  Client,
  PrivateKey,
  TopicId,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import type { Pool } from "pg";
import type { HcsConfig } from "../config.ts";
import { withTransaction } from "../db.ts";
import {
  claimNextPendingReceipt,
  markReceiptAbandoned,
  markReceiptFailed,
  markReceiptPublished,
} from "./outbox.ts";

/** Where one message landed on HCS. */
export type HcsSubmission = {
  topicId: string;
  sequenceNumber: string;
  transactionId: string;
};

/** The one thing the publisher needs from Hedera. A test supplies a fake one. */
export type HcsTransport = {
  submit(message: string): Promise<HcsSubmission>;
};

/**
 * Builds the HCS transport for Hedera testnet.
 *
 * Always testnet: the client is built with Client.forTestnet and there is no
 * setting that changes it. The operator key is parsed as DER when it looks
 * like DER (starts with 302), and as a hex ECDSA key otherwise, which is
 * what the Hedera portal issues by default.
 *
 * Inputs:
 *   config - Operator account, its key and the topic. The key is never
 *   logged.
 *
 * Returns:
 *   A transport whose submit waits for consensus and returns the receipt's
 *   sequence number.
 *
 * Errors:
 *   Error - If the operator id, key or topic id cannot be parsed. Its submit
 *   throws whatever the SDK throws when Hedera rejects or cannot be reached.
 */
export function createHcsTransport(config: HcsConfig): HcsTransport {
  const operatorKey = config.operatorKey.startsWith("302")
    ? PrivateKey.fromStringDer(config.operatorKey)
    : PrivateKey.fromStringECDSA(config.operatorKey);
  const client = Client.forTestnet().setOperator(AccountId.fromString(config.operatorId), operatorKey);
  const topicId = TopicId.fromString(config.topicId);

  return {
    async submit(message: string): Promise<HcsSubmission> {
      const response = await new TopicMessageSubmitTransaction()
        .setTopicId(topicId)
        .setMessage(message)
        .execute(client);
      const receipt = await response.getReceipt(client);
      if (receipt.topicSequenceNumber === null) {
        throw new Error("HCS receipt carried no topic sequence number");
      }
      return {
        topicId: topicId.toString(),
        sequenceNumber: receipt.topicSequenceNumber.toString(),
        transactionId: response.transactionId.toString(),
      };
    },
  };
}

/** A message that has failed this many times is marked FAILED and left for an operator. */
export const MAX_PUBLISH_ATTEMPTS = 5;

/** At most this many messages are published per job run, so one run stays short. */
export const PUBLISH_BATCH_SIZE = 10;

/**
 * Publishes pending outbox messages to HCS, one row at a time.
 *
 * Each row is claimed with FOR UPDATE SKIP LOCKED and held for the length of
 * its own submit, so two workers never publish the same row concurrently.
 * The message carries the receipt id and payload digest, so if a process
 * dies after Hedera accepted a message but before this row was marked
 * PUBLISHED, the resend is a duplicate a reader can drop by receipt id. A
 * publish never reruns the effect the receipt describes: this only reads the
 * outbox. A failure is recorded on the row and ends the run; the row is
 * retried on a later run, up to MAX_PUBLISH_ATTEMPTS, after which it is
 * marked FAILED.
 *
 * Inputs:
 *   pool - Database pool.
 *   transport - HCS transport.
 *
 * Returns:
 *   published - Rows published in this run.
 *   failed - Rows whose submit failed in this run.
 *
 * Errors:
 *   DatabaseError - If claiming or recording a row fails.
 */
export async function publishPendingReceipts(
  pool: Pool,
  transport: HcsTransport,
): Promise<{ published: number; failed: number }> {
  let published = 0;
  let failed = 0;
  for (let index = 0; index < PUBLISH_BATCH_SIZE; index += 1) {
    const outcome = await withTransaction(pool, async (client) => {
      const message = await claimNextPendingReceipt(client);
      if (message === null) return "empty" as const;
      let submission: HcsSubmission;
      try {
        submission = await transport.submit(
          JSON.stringify({
            receiptId: message.receiptId,
            payloadDigest: message.payloadDigest,
            payload: message.payload,
          }),
        );
      } catch (error) {
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
        if (message.attemptsMade + 1 >= MAX_PUBLISH_ATTEMPTS) {
          await markReceiptAbandoned(client, message.outboxId, reason);
        } else {
          await markReceiptFailed(client, message.outboxId, reason);
        }
        return "failed" as const;
      }
      await markReceiptPublished(
        client,
        message.outboxId,
        `${submission.topicId}:${submission.sequenceNumber}:${submission.transactionId}`,
      );
      return "published" as const;
    });
    if (outcome === "empty") break;
    if (outcome === "published") {
      published += 1;
    } else {
      // The failed row is still PENDING and still the oldest, so continuing
      // would claim it again at once and spend its whole attempt budget in
      // one run. Stop; the next interval retries it.
      failed += 1;
      break;
    }
  }
  return { published, failed };
}
