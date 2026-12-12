import assert from "node:assert/strict";
import { test } from "node:test";
import { PrivateKey, Status, TopicMessageSubmitTransaction, TransactionReceiptQuery, TransactionRecordQuery, type TransactionReceipt, type TransactionRecord, type TransactionResponse } from "@hiero-ledger/sdk";
import { keccak256, toBytes } from "viem";
import { SelectionMode } from "@payblo/shared";
import type { AuctionDecision } from "../src/agents/coordinator.ts";
import type { TreasuryDecision } from "../src/agents/treasury.ts";
import {
  HCS_SCHEMA_VERSION,
  MAX_HCS_MESSAGE_BYTES,
  HcsError,
  SMOKE_LABEL,
  auditEventFromAuction,
  auditEventFromTreasury,
  createAuditEvent,
  hederaTopicTransport,
  loadHcsConfig,
  memoryJournal,
  publishAfterSettlement,
  publishAudit,
  serializeAuditEvent,
  settlementAuditFromAuction,
  smokeAuditEvent,
  type HcsTransport,
} from "../src/integrations/hcs.ts";

const NOW = 1_700_000_000n;
const INPUT = `0x${"11".repeat(32)}`;
const CANDIDATES = `0x${"22".repeat(32)}`;
const DECISION = `0x${"33".repeat(32)}`;
const ORDER = `0x${"44".repeat(32)}`;
const ENS = `0x${"55".repeat(32)}`;
const TX = `0x${"66".repeat(32)}`;
const CONFIG = { network: "testnet" as const, topicId: "0.0.1234" };

/**
 * Builds the auction fields the audit mapper reads.
 *
 * Inputs:
 *   inputStateHash - Hash stored on the decision and the receipt.
 *   freshStateHash - Hash stored on the fresh-state fields.
 *
 * Returns:
 *   A partial auction decision cast to the receipt type.
 *
 * Errors: None.
 */
function auction(receiptInput = INPUT): AuctionDecision {
  return {
    orderId: ORDER,
    decisionId: DECISION,
    inputStateHash: INPUT,
    candidateSetHash: CANDIDATES,
    freshStateHash: INPUT,
    deterministicCandidateId: "c1",
    selectedCandidateId: "c2",
    selectionMode: SelectionMode.JEV_ASSISTED,
    returnedModel: "jev-1.14.0",
    modelLatencyMs: 190n,
    decidedAt: NOW,
    executionStatus: "NOT_EXECUTED",
    receipt: {
      decision: { inputStateHash: receiptInput, summary: "hidden chain of thought" },
      freshStateHash: INPUT,
    },
  } as AuctionDecision;
}

/**
 * Builds the treasury fields the audit mapper reads.
 *
 * Inputs: none.
 *
 * Returns:
 *   A partial treasury decision.
 *
 * Errors: None.
 */
function treasury(): TreasuryDecision {
  return {
    decisionId: DECISION,
    inputStateHash: INPUT,
    candidateSetHash: CANDIDATES,
    baselineId: "hold",
    selected: { localId: "top-up" },
    selectionMode: SelectionMode.DETERMINISTIC,
    returnedModel: null,
    modelLatencyMs: null,
    executionStatus: "NOT_EXECUTED",
  } as TreasuryDecision;
}

/**
 * Serializes JSON with sorted keys so the test does not call the production serializer.
 *
 * Inputs:
 *   value - Parsed audit JSON.
 *
 * Returns:
 *   Canonical JSON text.
 *
 * Errors: None.
 */
function sortedJson(value: unknown): string {
  if (value === null || typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object" || Array.isArray(value)) return "null";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${sortedJson(record[key])}`).join(",")}}`;
}

test("canonical serialization uses sorted keys and decimal strings", () => {
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  const serialized = serializeAuditEvent(event);
  const parsed = JSON.parse(serialized.message) as Record<string, unknown>;
  assert.equal(serialized.message.includes(": "), false);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).slice().sort());
  assert.equal(parsed.schemaVersion, HCS_SCHEMA_VERSION);
  assert.equal(parsed.modelLatencyMs, "190");
  assert.equal(parsed.recordedAt, "1700000000");
  const { eventId, ...body } = parsed;
  assert.equal(eventId, keccak256(toBytes(sortedJson(body))));
  assert.equal(serialized.eventId, eventId);
});

test("published hashes match the auction receipt", () => {
  const decision = auction();
  const event = auditEventFromAuction(decision, ENS, "PASSED");
  const parsed = JSON.parse(serializeAuditEvent(event).message) as Record<string, unknown>;
  assert.equal(parsed.inputStateHash, decision.receipt.decision.inputStateHash);
  assert.equal(parsed.candidateSetHash, decision.candidateSetHash);
  assert.equal(parsed.deterministicCandidateId, "c1");
  assert.equal(parsed.selectedCandidateId, "c2");
});

test("a receipt hash mismatch is rejected", () => {
  assert.throws(
    () => auditEventFromAuction(auction(CANDIDATES), ENS, "PASSED"),
    (error: unknown) => error instanceof HcsError && error.code === "INVALID_EVENT",
  );
});

test("a missing required field is rejected", () => {
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  assert.throws(
    () => createAuditEvent({ ...event, decisionId: "" }),
    (error: unknown) => error instanceof HcsError && error.code === "MISSING_FIELD",
  );
});

test("sensitive fields and model reasoning are left out", () => {
  const event = createAuditEvent({
    ...auditEventFromAuction(auction(), ENS, "PASSED"),
    privateKey: "super-secret-operator-key",
    apiKey: "typesafe-secret-key",
    recipient: "user@upi",
    reasoning: "hidden chain of thought",
    summary: "hidden chain of thought",
  });
  const message = serializeAuditEvent(event).message;
  assert.equal(message.includes("super-secret-operator-key"), false);
  assert.equal(message.includes("typesafe-secret-key"), false);
  assert.equal(message.includes("user@upi"), false);
  assert.equal(message.includes("hidden chain of thought"), false);
  assert.equal(message.includes("privateKey"), false);
});

test("mainnet and a bad topic id are rejected", () => {
  assert.throws(() => loadHcsConfig({ HEDERA_NETWORK: "mainnet", HCS_TOPIC_ID: "0.0.1234" }), (error: unknown) => error instanceof HcsError && error.code === "INVALID_NETWORK");
  assert.throws(() => loadHcsConfig({ HEDERA_NETWORK: "testnet", HCS_TOPIC_ID: "topic" }), (error: unknown) => error instanceof HcsError && error.code === "INVALID_TOPIC");
  assert.throws(() => loadHcsConfig({ HEDERA_NETWORK: "testnet", HCS_TOPIC_ID: "0.0.0" }), (error: unknown) => error instanceof HcsError && error.code === "INVALID_TOPIC");
});

test("an oversized audit message is rejected", () => {
  const event = createAuditEvent({
    eventType: "SETTLEMENT_CONFIRMED",
    decisionId: DECISION,
    orderId: ORDER,
    ensNamehash: ENS,
    inputStateHash: INPUT,
    candidateSetHash: CANDIDATES,
    deterministicCandidateId: "c".repeat(66),
    selectedCandidateId: "d".repeat(66),
    selectionMode: "JEV_ASSISTED",
    policyResult: "PASSED",
    executionStatus: "EXECUTED",
    transactionHash: TX,
    modelId: "m".repeat(64),
    modelLatencyMs: "190",
    recordedAt: NOW,
    label: null,
  });
  assert.throws(
    () => serializeAuditEvent(event),
    (error: unknown) => error instanceof HcsError && error.code === "MESSAGE_TOO_LARGE",
  );
});

test("a failed HCS submit leaves the settlement result in place", async () => {
  let payouts = 0;
  const financial = { status: "SETTLED", transactionHash: TX };
  payouts += 1;
  const event = settlementAuditFromAuction(auction(), ENS, { status: "SUCCESS", transactionHash: TX }, NOW);
  const result = await publishAfterSettlement(financial, {
    event,
    config: CONFIG,
    journal: memoryJournal(),
    transport: async () => {
      throw new Error("topic unavailable");
    },
  });
  assert.equal(payouts, 1);
  assert.equal(result.financial, financial);
  assert.equal(result.financial.status, "SETTLED");
  assert.equal(result.publication.status, "FAILED");
  assert.equal(result.publication.transactionId, null);
  assert.equal(result.publication.sequenceNumber, null);
});

test("an unknown receipt is ambiguous and is not retried", async () => {
  let calls = 0;
  const transport: HcsTransport = async () => {
    calls += 1;
    return {
      transactionId: "0.0.100@1700000000.000000000",
      sequenceNumber: "99",
      consensusTimestamp: "1700000000.1",
      outcome: "UNKNOWN",
    };
  };
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  const journal = memoryJournal();
  const first = await publishAudit({ event, config: CONFIG, transport, journal });
  const second = await publishAudit({ event, config: CONFIG, transport, journal, confirmRetry: true });
  assert.equal(calls, 1);
  assert.equal(first.status, "AMBIGUOUS");
  assert.equal(first.transactionId, "0.0.100@1700000000.000000000");
  assert.equal(first.sequenceNumber, null);
  assert.equal(first.consensusTimestamp, null);
  assert.equal(second, first);
});

test("a submitted event is not published again", async () => {
  let calls = 0;
  const transport: HcsTransport = async () => {
    calls += 1;
    return {
      transactionId: "0.0.100@1700000000.000000001",
      sequenceNumber: "7",
      consensusTimestamp: "1700000001.0",
      outcome: "CONSENSUS",
    };
  };
  const event = auditEventFromTreasury(treasury(), ENS, NOW, "PASSED");
  const journal = memoryJournal();
  const first = await publishAudit({ event, config: CONFIG, transport, journal });
  const second = await publishAudit({ event, config: CONFIG, transport, journal });
  assert.equal(calls, 1);
  assert.equal(first.status, "SUBMITTED");
  assert.equal(second.sequenceNumber, "7");
  assert.equal(second.eventType, "TREASURY_DECISION");
});

test("a failed publication does not invent a transaction id", async () => {
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  const publication = await publishAudit({
    event,
    config: CONFIG,
    journal: memoryJournal(),
    transport: async () => ({
      transactionId: null,
      sequenceNumber: null,
      consensusTimestamp: null,
      outcome: "UNKNOWN",
    }),
  });
  assert.equal(publication.status, "AMBIGUOUS");
  assert.equal(publication.transactionId, null);
  assert.equal(publication.sequenceNumber, null);
  assert.equal(publication.consensusTimestamp, null);
  assert.equal(publication.message.includes("0.0."), false);
});

test("a decision stays unexecuted and a confirmation needs a real hash", () => {
  const decision = auditEventFromAuction(auction(), ENS, "PASSED");
  assert.equal(decision.executionStatus, "NOT_EXECUTED");
  assert.equal(decision.transactionHash, null);
  assert.equal(decision.eventType, "AUCTION_DECISION");
  const rejected = auditEventFromTreasury(treasury(), ENS, NOW, "REJECTED");
  assert.equal(rejected.eventType, "POLICY_REJECTION");
  assert.equal(rejected.executionStatus, "NOT_EXECUTED");
  assert.equal(rejected.orderId, null);
  assert.throws(
    () => settlementAuditFromAuction(auction(), ENS, { status: "SUCCESS", transactionHash: null }, NOW),
    (error: unknown) => error instanceof HcsError && error.code === "MISSING_FIELD",
  );
  const confirmed = settlementAuditFromAuction(auction(), ENS, { status: "SUCCESS", transactionHash: TX }, NOW);
  assert.equal(confirmed.eventType, "SETTLEMENT_CONFIRMED");
  assert.equal(confirmed.executionStatus, "EXECUTED");
  assert.equal(confirmed.transactionHash, TX);
  const failed = settlementAuditFromAuction(auction(), ENS, { status: "FAILED", transactionHash: null }, NOW);
  assert.equal(failed.executionStatus, "FAILED");
  assert.equal(failed.transactionHash, null);
  const unknown = settlementAuditFromAuction(auction(), ENS, { status: "UNKNOWN", transactionHash: TX }, NOW);
  assert.equal(unknown.eventType, "RECONCILIATION_REQUIRED");
  assert.equal(unknown.executionStatus, "RECONCILING");
  assert.notEqual(unknown.eventType, "SETTLEMENT_CONFIRMED");
});

test("a rejected submit is FAILED and keeps the transaction id", async () => {
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  const publication = await publishAudit({
    event,
    config: CONFIG,
    journal: memoryJournal(),
    transport: async () => ({
      transactionId: "0.0.100@1700000000.000000009",
      sequenceNumber: null,
      consensusTimestamp: null,
      outcome: "REJECTED",
    }),
  });
  assert.equal(publication.status, "FAILED");
  assert.equal(publication.transactionId, "0.0.100@1700000000.000000009");
  assert.equal(publication.sequenceNumber, null);
});

test("a failed publication is sent again only when retry is requested", async () => {
  let calls = 0;
  const transport: HcsTransport = async () => {
    calls += 1;
    if (calls === 1) throw new Error("topic unavailable");
    return {
      transactionId: "0.0.100@1700000000.000000002",
      sequenceNumber: "8",
      consensusTimestamp: "1700000002.0",
      outcome: "CONSENSUS",
    };
  };
  const event = auditEventFromAuction(auction(), ENS, "PASSED");
  const journal = memoryJournal();
  const failed = await publishAudit({ event, config: CONFIG, transport, journal });
  const held = await publishAudit({ event, config: CONFIG, transport, journal });
  const retried = await publishAudit({ event, config: CONFIG, transport, journal, confirmRetry: true });
  assert.equal(failed.status, "FAILED");
  assert.equal(held.status, "FAILED");
  assert.equal(calls, 2);
  assert.equal(retried.status, "SUBMITTED");
  assert.equal(retried.sequenceNumber, "8");
});

test("the smoke event is labelled and is not a settlement", () => {
  const event = smokeAuditEvent(NOW);
  const parsed = JSON.parse(serializeAuditEvent(event).message) as Record<string, unknown>;
  assert.equal(parsed.label, SMOKE_LABEL);
  assert.equal(parsed.executionStatus, "NOT_EXECUTED");
  assert.equal(parsed.transactionHash, null);
  assert.equal(parsed.eventType, "AUCTION_DECISION");
});

/**
 * Tests the inclusive HCS byte boundary for the two Payblo payment receipt shapes.
 * Inputs: None. Returns: Nothing. Errors: AssertionError for an off-by-one size limit.
 */
function checkReceiptByteBoundary(): void {
  const common = {
    decisionId: DECISION, orderId: ORDER, ensNamehash: ENS, inputStateHash: INPUT,
    candidateSetHash: CANDIDATES, deterministicCandidateId: CANDIDATES, selectedCandidateId: TX,
    selectionMode: "JEV_ASSISTED", policyResult: "PASSED", modelId: "m",
    recordedAt: NOW, label: null,
  };
  for (const shape of [
    { eventType: "AUCTION_DECISION", executionStatus: "NOT_EXECUTED", transactionHash: null, modelLatencyMs: "9".repeat(38) },
    { eventType: "SETTLEMENT_CONFIRMED", executionStatus: "EXECUTED", transactionHash: TX, modelLatencyMs: "9".repeat(12) },
  ]) {
    const minimum = serializeAuditEvent(createAuditEvent({ ...common, ...shape })).bytes.length;
    const limitModel = "m".repeat(1 + MAX_HCS_MESSAGE_BYTES - minimum);
    const atLimit = createAuditEvent({ ...common, ...shape, modelId: limitModel });
    assert.equal(serializeAuditEvent(atLimit).bytes.length, 1024);
    assert.throws(
      () => serializeAuditEvent(createAuditEvent({ ...common, ...shape, modelId: limitModel + "m" })),
      { code: "MESSAGE_TOO_LARGE" },
    );
  }
}
test("decision and settlement receipts accept 1024 bytes and reject 1025", checkReceiptByteBoundary);

/**
 * Holds one send open while the same event is offered for publication again.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if a concurrent call starts another send.
 */
async function checkConcurrentPublication(): Promise<void> {
  let finish!: (receipt: Awaited<ReturnType<HcsTransport>>) => void;
  const response = new Promise<Awaited<ReturnType<HcsTransport>>>((resolve) => { finish = resolve; });
  let sends = 0;
  const input = {
    event: auditEventFromAuction(auction(), ENS, "PASSED"),
    config: CONFIG,
    journal: memoryJournal(),
    /** Holds the fake network response until the competing caller reads the fence. */
    async transport() {
      sends += 1;
      return response;
    },
  };
  const first = publishAudit(input);
  const duplicate = await publishAudit({ ...input, confirmRetry: true });
  finish({ transactionId: "0.0.100@1700000000.000000001", sequenceNumber: "1", consensusTimestamp: null, outcome: "CONSENSUS" });
  assert.equal(duplicate.status, "PENDING");
  assert.equal((await first).status, "SUBMITTED");
  assert.equal(sends, 1);
}
test("concurrent duplicate publications share the send fence even with retry requested", checkConcurrentPublication);

/**
 * Mocks SDK I/O to exercise real transport mapping and a lost acknowledgement without broadcasting.
 * Inputs: t - Test context. Returns: Nothing. Errors: AssertionError on receipt or resend mistakes.
 */
async function checkSdkReceipts(t: import("node:test").TestContext): Promise<void> {
  let status = Status.Success;
  let lost = false;
  let attemptedId: string | null = null;
  /** Captures the exact frozen transaction ID and returns a mock precheck acknowledgement. */
  function execute(this: TopicMessageSubmitTransaction): Promise<TransactionResponse> {
    attemptedId = this.transactionId?.toString() ?? null;
    if (lost) return Promise.reject(new Error("Submit acknowledgement lost"));
    return Promise.resolve({
      /** Supplies an explicit receipt query so the convenience resend method stays unused. */
      getReceiptQuery: () => new TransactionReceiptQuery(),
      /** Supplies the independent record query. */
      getRecordQuery: () => new TransactionRecordQuery(),
    } as TransactionResponse);
  }
  const sends = t.mock.method(TopicMessageSubmitTransaction.prototype, "execute", execute);
  t.mock.method(TransactionReceiptQuery.prototype, "execute", async (): Promise<TransactionReceipt> =>
    ({ status, topicSequenceNumber: 1n }) as unknown as TransactionReceipt);
  const recordReads = t.mock.method(TransactionRecordQuery.prototype, "execute", async (): Promise<TransactionRecord> =>
    ({ consensusTimestamp: null }) as unknown as TransactionRecord);
  const transport = hederaTopicTransport({ accountId: "0.0.123", privateKey: PrivateKey.generateECDSA().toStringDer() });
  const request = { ...CONFIG, message: new Uint8Array([1]) };
  const confirmed = await transport(request);
  assert.equal(confirmed.outcome, "CONSENSUS");
  assert.equal(confirmed.sequenceNumber, "1");
  assert.equal(confirmed.transactionId, attemptedId);

  status = Status.Ok;
  const precheckOnly = await transport(request);
  assert.equal(precheckOnly.outcome, "UNKNOWN");
  assert.equal(precheckOnly.sequenceNumber, null);
  assert.equal(recordReads.mock.callCount(), 1);

  lost = true;
  const input = { event: auditEventFromAuction(auction(), ENS, "PASSED"), config: CONFIG, journal: memoryJournal(), transport };
  const ambiguous = await publishAudit(input);
  assert.equal(ambiguous.status, "AMBIGUOUS");
  assert.equal(ambiguous.transactionId, attemptedId);
  assert.ok(ambiguous.transactionId);
  assert.equal((await publishAudit({ ...input, confirmRetry: true })).status, "AMBIGUOUS");
  assert.equal(sends.mock.callCount(), 3);
}
test("SDK success is consensus, precheck OK is ambiguous and a lost send is fenced by transaction ID", checkSdkReceipts);
