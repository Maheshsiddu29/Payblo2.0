import { pathToFileURL } from "node:url";
import { keccak256, toBytes, type Hex } from "viem";
import { Client, PrivateKey, Status, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { SelectionMode, amountFromDecimalString, amountToDecimalString } from "@payblo/shared";
import type { AuctionDecision } from "../agents/coordinator.ts";
import type { TreasuryDecision } from "../agents/treasury.ts";

export const HCS_SCHEMA_VERSION = "payblo.hcs.v1";
export const MAX_HCS_MESSAGE_BYTES = 1024;
export const SMOKE_LABEL = "PAYBLO_HCS_SMOKE_TEST";

export const HcsEventType = {
  AUCTION_DECISION: "AUCTION_DECISION",
  TREASURY_DECISION: "TREASURY_DECISION",
  POLICY_REJECTION: "POLICY_REJECTION",
  SETTLEMENT_CONFIRMED: "SETTLEMENT_CONFIRMED",
  SETTLEMENT_FAILED: "SETTLEMENT_FAILED",
  RECONCILIATION_REQUIRED: "RECONCILIATION_REQUIRED",
} as const;

export type HcsEventType = (typeof HcsEventType)[keyof typeof HcsEventType];
export type HcsNetworkName = "testnet" | "previewnet";
export type PolicyResult = "PASSED" | "REJECTED";
export type AuditExecutionStatus = "NOT_EXECUTED" | "EXECUTED" | "FAILED" | "RECONCILING";
export type PublicationStatus = "PENDING" | "SUBMITTED" | "FAILED" | "AMBIGUOUS";

const EVENT_TYPES = new Set<string>(Object.values(HcsEventType));
const SELECTION_MODES = new Set<string>(Object.values(SelectionMode));
const HASH = /^0x[0-9a-fA-F]{64}$/;
const TOPIC_ID = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const CANDIDATE_ID = /^[A-Za-z0-9._:-]{1,66}$/;
const MODEL_ID = /^[A-Za-z0-9._-]{1,64}$/;
const DECISION_TYPES = new Set<HcsEventType>([
  HcsEventType.AUCTION_DECISION,
  HcsEventType.TREASURY_DECISION,
  HcsEventType.POLICY_REJECTION,
]);
const SETTLEMENT_TYPES = new Set<HcsEventType>([
  HcsEventType.SETTLEMENT_CONFIRMED,
  HcsEventType.SETTLEMENT_FAILED,
  HcsEventType.RECONCILIATION_REQUIRED,
]);

export type HcsConfig = {
  network: HcsNetworkName;
  topicId: string;
};

/** Operator material stays inside the transport. The deployment owner supplies it. */
export type HcsOperator = {
  accountId: string;
  privateKey: string;
};

export type AuditEvent = {
  schemaVersion: typeof HCS_SCHEMA_VERSION;
  eventType: HcsEventType;
  decisionId: string;
  orderId: string | null;
  ensNamehash: string;
  inputStateHash: string;
  candidateSetHash: string;
  deterministicCandidateId: string | null;
  selectedCandidateId: string | null;
  selectionMode: SelectionMode;
  policyResult: PolicyResult;
  executionStatus: AuditExecutionStatus;
  transactionHash: string | null;
  modelId: string | null;
  modelLatencyMs: string | null;
  recordedAt: string;
  label: string | null;
};

export type AuditRecord = {
  eventId: string;
  eventType: HcsEventType;
  status: PublicationStatus;
  transactionId: string | null;
  sequenceNumber: string | null;
  consensusTimestamp: string | null;
  message: string;
};

export type AuditJournal = {
  read(eventId: string): Promise<AuditRecord | null>;
  write(record: AuditRecord): Promise<void>;
};

export type HcsSubmitRequest = {
  network: HcsNetworkName;
  topicId: string;
  message: Uint8Array;
};

export type HcsNetworkReceipt = {
  transactionId: string | null;
  sequenceNumber: string | null;
  consensusTimestamp: string | null;
  outcome: "CONSENSUS" | "REJECTED" | "UNKNOWN";
};

export type HcsTransport = (request: HcsSubmitRequest) => Promise<HcsNetworkReceipt>;

/** A receipt read from execution. A hash without this status is not a confirmation. */
export type ExecutionEvidence = {
  status: "SUCCESS" | "FAILED" | "UNKNOWN";
  transactionHash: string | null;
};

const HCS_CODES = {
  INVALID_NETWORK: "INVALID_NETWORK",
  INVALID_TOPIC: "INVALID_TOPIC",
  INVALID_OPERATOR: "INVALID_OPERATOR",
  MESSAGE_TOO_LARGE: "MESSAGE_TOO_LARGE",
  INVALID_EVENT: "INVALID_EVENT",
  MISSING_FIELD: "MISSING_FIELD",
} as const;

type HcsCode = (typeof HCS_CODES)[keyof typeof HCS_CODES];

/**
 * Rejects an audit input or Hedera setting without calling it a published message.
 *
 * Inputs:
 *   code - Stable code from the HCS validation set.
 *   message - What failed. It must not include a key, a recipient, or a credential.
 *
 * Returns:
 *   An Error named HcsError.
 *
 * Errors: None.
 */
export class HcsError extends Error {
  readonly code: HcsCode;

  constructor(code: HcsCode, message: string) {
    super(message);
    this.name = "HcsError";
    this.code = code;
  }
}

/**
 * Reads the topic and network the deployment owner already created.
 *
 * Inputs:
 *   env - Process environment. HCS_TOPIC_ID and HEDERA_NETWORK are required here.
 *
 * Returns:
 *   The testnet or previewnet name and the existing topic id.
 *
 * Errors:
 *   HcsError INVALID_NETWORK - If the network is missing, mainnet, or unknown.
 *   HcsError INVALID_TOPIC - If the topic id is missing or not a Hedera shard.realm.num id.
 */
export function loadHcsConfig(env: NodeJS.ProcessEnv = process.env): HcsConfig {
  const network = (env.HEDERA_NETWORK ?? "").trim();
  if (network === "mainnet") {
    throw new HcsError("INVALID_NETWORK", "HCS publication does not use mainnet");
  }
  if (network !== "testnet" && network !== "previewnet") {
    throw new HcsError("INVALID_NETWORK", "HEDERA_NETWORK must be testnet or previewnet");
  }
  const topicId = (env.HCS_TOPIC_ID ?? "").trim();
  if (!TOPIC_ID.test(topicId) || topicId === "0.0.0") {
    throw new HcsError("INVALID_TOPIC", "HCS_TOPIC_ID must be an existing Hedera topic id");
  }
  return { network, topicId };
}

/**
 * Reads the operator account the Hedera deployment owner keeps on the server.
 *
 * Inputs:
 *   env - Process environment. HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are optional.
 *
 * Returns:
 *   The account id and key, or null when either value is absent. The key is not logged.
 *
 * Errors: None.
 */
export function operatorFromEnv(env: NodeJS.ProcessEnv = process.env): HcsOperator | null {
  const accountId = (env.HEDERA_OPERATOR_ID ?? "").trim();
  const privateKey = (env.HEDERA_OPERATOR_KEY ?? "").trim();
  if (!accountId || !privateKey) return null;
  return { accountId, privateKey };
}

/**
 * Holds publication state in this process.
 *
 * Inputs: none.
 *
 * Returns:
 *   A journal whose records disappear when the process exits.
 *
 * Errors: None.
 *
 * shortcut: this map is process-local and is not exactly-once. EX-03 must persist AuditRecord before a retry can survive a restart.
 */
export function memoryJournal(): AuditJournal {
  const records = new Map<string, AuditRecord>();
  return {
    async read(eventId) {
      return records.get(eventId) ?? null;
    },
    async write(record) {
      records.set(record.eventId, record);
    },
  };
}

/**
 * Copies an auction receipt into an audit event. It does not publish or execute.
 *
 * Inputs:
 *   decision - Auction receipt. Its execution status stays NOT_EXECUTED.
 *   ensNamehash - ENS namehash of the agent that was ranked.
 *   policyResult - PASSED or REJECTED. REJECTED becomes a policy-rejection event.
 *
 * Returns:
 *   An audit event whose hashes match the receipt. The summary is not copied.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the receipt hashes do not match the decision.
 *   HcsError MISSING_FIELD - If a required hash or the order id is empty.
 */
export function auditEventFromAuction(
  decision: AuctionDecision,
  ensNamehash: string,
  policyResult: PolicyResult,
): AuditEvent {
  if (
    decision.inputStateHash !== decision.receipt.decision.inputStateHash
    || decision.freshStateHash !== decision.receipt.freshStateHash
  ) {
    throw new HcsError("INVALID_EVENT", "Auction receipt hashes do not match the decision");
  }
  return createAuditEvent({
    eventType: policyResult === "REJECTED" ? HcsEventType.POLICY_REJECTION : HcsEventType.AUCTION_DECISION,
    decisionId: decision.decisionId,
    orderId: decision.orderId,
    ensNamehash,
    inputStateHash: decision.inputStateHash,
    candidateSetHash: decision.candidateSetHash,
    deterministicCandidateId: decision.deterministicCandidateId,
    selectedCandidateId: decision.selectedCandidateId,
    selectionMode: decision.selectionMode,
    policyResult,
    executionStatus: "NOT_EXECUTED",
    transactionHash: null,
    modelId: decision.returnedModel,
    modelLatencyMs: decision.modelLatencyMs,
    recordedAt: decision.decidedAt,
    label: null,
  });
}

/**
 * Copies a treasury decision into an audit event. It does not broadcast a swap.
 *
 * Inputs:
 *   decision - Treasury receipt. executionStatus stays NOT_EXECUTED.
 *   ensNamehash - ENS namehash of the settler. The treasury receipt does not store one.
 *   recordedAt - Unix time in seconds when the decision was made.
 *   policyResult - PASSED or REJECTED. REJECTED becomes a policy-rejection event.
 *
 * Returns:
 *   An audit event with no order id and no transaction hash.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If a required hash is empty.
 *   HcsError INVALID_EVENT - If a copied field has the wrong shape.
 */
export function auditEventFromTreasury(
  decision: TreasuryDecision,
  ensNamehash: string,
  recordedAt: bigint,
  policyResult: PolicyResult,
): AuditEvent {
  return createAuditEvent({
    eventType: policyResult === "REJECTED" ? HcsEventType.POLICY_REJECTION : HcsEventType.TREASURY_DECISION,
    decisionId: decision.decisionId,
    orderId: null,
    ensNamehash,
    inputStateHash: decision.inputStateHash,
    candidateSetHash: decision.candidateSetHash,
    deterministicCandidateId: decision.baselineId,
    selectedCandidateId: decision.selected?.localId ?? null,
    selectionMode: decision.selectionMode,
    policyResult,
    executionStatus: "NOT_EXECUTED",
    transactionHash: null,
    modelId: decision.returnedModel,
    modelLatencyMs: decision.modelLatencyMs,
    recordedAt,
    label: null,
  });
}

/**
 * Builds the audit event for a settlement from execution evidence.
 *
 * Inputs:
 *   decision - Auction receipt whose hashes are copied. This does not settle the order again.
 *   ensNamehash - ENS namehash of the selected agent.
 *   evidence - Status from a receipt read. SUCCESS is the only path to SETTLEMENT_CONFIRMED.
 *   recordedAt - Unix time in seconds for this execution result.
 *
 * Returns:
 *   An execution event. UNKNOWN becomes reconciliation and is not a confirmation. No hash is generated here.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If a success receipt has no transaction hash.
 *   HcsError INVALID_EVENT - If the auction receipt hashes disagree or the hash is not 32 bytes.
 */
export function settlementAuditFromAuction(
  decision: AuctionDecision,
  ensNamehash: string,
  evidence: ExecutionEvidence,
  recordedAt: bigint,
): AuditEvent {
  if (
    decision.inputStateHash !== decision.receipt.decision.inputStateHash
    || decision.freshStateHash !== decision.receipt.freshStateHash
  ) {
    throw new HcsError("INVALID_EVENT", "Auction receipt hashes do not match the decision");
  }
  const eventType = evidence.status === "SUCCESS"
    ? HcsEventType.SETTLEMENT_CONFIRMED
    : evidence.status === "FAILED"
      ? HcsEventType.SETTLEMENT_FAILED
      : HcsEventType.RECONCILIATION_REQUIRED;
  const executionStatus: AuditExecutionStatus = evidence.status === "SUCCESS"
    ? "EXECUTED"
    : evidence.status === "FAILED"
      ? "FAILED"
      : "RECONCILING";
  return createAuditEvent({
    eventType,
    decisionId: decision.decisionId,
    orderId: decision.orderId,
    ensNamehash,
    inputStateHash: decision.inputStateHash,
    candidateSetHash: decision.candidateSetHash,
    deterministicCandidateId: decision.deterministicCandidateId,
    selectedCandidateId: decision.selectedCandidateId,
    selectionMode: decision.selectionMode,
    policyResult: "PASSED",
    executionStatus,
    transactionHash: evidence.transactionHash,
    modelId: decision.returnedModel,
    modelLatencyMs: decision.modelLatencyMs,
    recordedAt,
    label: null,
  });
}

/**
 * Builds one labelled test event. It is not a settlement and has no transaction hash.
 *
 * Inputs:
 *   recordedAt - Unix time in seconds printed on the test message.
 *
 * Returns:
 *   An auction-shaped event whose label is PAYBLO_HCS_SMOKE_TEST.
 *   Its hashes are keccak256 of that label, not vault state.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If recordedAt is not a uint256.
 */
export function smokeAuditEvent(recordedAt: bigint): AuditEvent {
  const marker = (name: string): Hex => keccak256(toBytes(`${SMOKE_LABEL}:${name}`));
  return createAuditEvent({
    eventType: HcsEventType.AUCTION_DECISION,
    decisionId: marker("decision"),
    orderId: null,
    ensNamehash: marker("ens"),
    inputStateHash: marker("input"),
    candidateSetHash: marker("candidates"),
    deterministicCandidateId: "SMOKE",
    selectedCandidateId: "SMOKE",
    selectionMode: SelectionMode.DETERMINISTIC,
    policyResult: "PASSED",
    executionStatus: "NOT_EXECUTED",
    transactionHash: null,
    modelId: null,
    modelLatencyMs: null,
    recordedAt,
    label: SMOKE_LABEL,
  });
}

/**
 * Keeps the allowlisted audit fields and checks them.
 *
 * Inputs:
 *   record - Caller fields. Unknown keys, keys, recipients, and reasoning are ignored.
 *
 * Returns:
 *   A versioned audit event. Bigints are decimal strings.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If a required field is absent.
 *   HcsError INVALID_EVENT - If a field has the wrong shape or the event type disagrees with execution.
 */
export function createAuditEvent(record: Record<string, unknown>): AuditEvent {
  const eventType = requiredString(record, "eventType");
  if (!EVENT_TYPES.has(eventType)) throw new HcsError("INVALID_EVENT", "Event type is not in the HCS schema");
  const typed = eventType as HcsEventType;
  const policyResult = requiredString(record, "policyResult");
  if (policyResult !== "PASSED" && policyResult !== "REJECTED") {
    throw new HcsError("INVALID_EVENT", "Policy result must be PASSED or REJECTED");
  }
  const executionStatus = requiredString(record, "executionStatus");
  if (!isExecutionStatus(executionStatus)) throw new HcsError("INVALID_EVENT", "Execution status is not in the HCS schema");
  assertExecutionPair(typed, executionStatus, policyResult);
  const transactionHash = optionalHash(record, "transactionHash");
  if (DECISION_TYPES.has(typed) && transactionHash !== null) {
    throw new HcsError("INVALID_EVENT", "A decision event cannot carry a transaction hash");
  }
  if (typed === HcsEventType.SETTLEMENT_CONFIRMED && transactionHash === null) {
    throw new HcsError("MISSING_FIELD", "A confirmed settlement needs the caller's transaction hash");
  }
  const orderId = optionalHash(record, "orderId");
  if (SETTLEMENT_TYPES.has(typed) && orderId === null) {
    throw new HcsError("MISSING_FIELD", "A settlement event needs an order id");
  }
  const selectionMode = requiredString(record, "selectionMode");
  if (!SELECTION_MODES.has(selectionMode)) throw new HcsError("INVALID_EVENT", "Selection mode is not recognized");
  const label = optionalText(record, "label");
  if (label !== null && label !== SMOKE_LABEL) throw new HcsError("INVALID_EVENT", "Audit label is only used for the smoke test");
  return {
    schemaVersion: HCS_SCHEMA_VERSION,
    eventType: typed,
    decisionId: requiredHash(record, "decisionId"),
    orderId,
    ensNamehash: requiredHash(record, "ensNamehash"),
    inputStateHash: requiredHash(record, "inputStateHash"),
    candidateSetHash: requiredHash(record, "candidateSetHash"),
    deterministicCandidateId: optionalCandidate(record, "deterministicCandidateId"),
    selectedCandidateId: optionalCandidate(record, "selectedCandidateId"),
    selectionMode: selectionMode as SelectionMode,
    policyResult,
    executionStatus,
    transactionHash,
    modelId: optionalModel(record),
    modelLatencyMs: optionalDecimal(record, "modelLatencyMs"),
    recordedAt: requiredDecimal(record, "recordedAt"),
    label,
  };
}

/**
 * Serializes an audit event with sorted keys and a deterministic id.
 *
 * Inputs:
 *   event - A validated audit event. Bigints are already decimal strings.
 *
 * Returns:
 *   eventId - keccak256 of the canonical body without the id.
 *   message - Canonical JSON, including the id.
 *   bytes - UTF-8 bytes of that JSON.
 *
 * Errors:
 *   HcsError MESSAGE_TOO_LARGE - If the UTF-8 message is larger than 1024 bytes.
 */
export function serializeAuditEvent(event: AuditEvent): { eventId: Hex; message: string; bytes: Uint8Array } {
  const body = {
    schemaVersion: event.schemaVersion,
    eventType: event.eventType,
    decisionId: event.decisionId,
    orderId: event.orderId,
    ensNamehash: event.ensNamehash,
    inputStateHash: event.inputStateHash,
    candidateSetHash: event.candidateSetHash,
    deterministicCandidateId: event.deterministicCandidateId,
    selectedCandidateId: event.selectedCandidateId,
    selectionMode: event.selectionMode,
    policyResult: event.policyResult,
    executionStatus: event.executionStatus,
    transactionHash: event.transactionHash,
    modelId: event.modelId,
    modelLatencyMs: event.modelLatencyMs,
    recordedAt: event.recordedAt,
    label: event.label,
  };
  const eventId = keccak256(toBytes(canonical(body)));
  const message = canonical({ ...body, eventId });
  const bytes = new TextEncoder().encode(message);
  if (bytes.byteLength > MAX_HCS_MESSAGE_BYTES) {
    throw new HcsError("MESSAGE_TOO_LARGE", `HCS message is ${bytes.byteLength} bytes and the limit is ${MAX_HCS_MESSAGE_BYTES}`);
  }
  return { eventId, message, bytes };
}

/**
 * Submits one audit message, or returns the stored result when it was already submitted.
 *
 * Inputs:
 *   event - Audit event. Publication does not execute a payout or a swap.
 *   config - Existing topic and test network.
 *   transport - Hedera submit function. Tests inject this.
 *   journal - Publication store. A process-local journal is not durable.
 *   confirmRetry - When true, a FAILED or PENDING record may be submitted again.
 *
 * Returns:
 *   The publication record. Sequence and timestamp are copied from the transport or left null.
 *
 * Errors:
 *   HcsError - If the event, topic, or message is invalid. A transport failure is recorded as FAILED and is not thrown.
 */
export async function publishAudit(input: {
  event: AuditEvent;
  config: HcsConfig;
  transport: HcsTransport;
  journal: AuditJournal;
  confirmRetry?: boolean;
}): Promise<AuditRecord> {
  const config = checkedConfig(input.config);
  const serialized = serializeAuditEvent(input.event);
  const existing = await input.journal.read(serialized.eventId);
  if (existing?.status === "SUBMITTED" || existing?.status === "AMBIGUOUS") return existing;
  if (existing && input.confirmRetry !== true) return existing;
  const pending: AuditRecord = {
    eventId: serialized.eventId,
    eventType: input.event.eventType,
    status: "PENDING",
    transactionId: null,
    sequenceNumber: null,
    consensusTimestamp: null,
    message: serialized.message,
  };
  await input.journal.write(pending);
  try {
    const receipt = await input.transport({
      network: config.network,
      topicId: config.topicId,
      message: serialized.bytes,
    });
    const record = recordFromReceipt(pending, receipt);
    await input.journal.write(record);
    return record;
  } catch {
    const failed: AuditRecord = { ...pending, status: "FAILED" };
    await input.journal.write(failed);
    return failed;
  }
}

/**
 * Publishes an audit event after a financial result already exists.
 *
 * Inputs:
 *   financial - The settlement or treasury result. This function does not change it or run it again.
 *   event - Audit event for that result.
 *   config - Topic and network.
 *   transport - Hedera submit function.
 *   journal - Publication store.
 *   confirmRetry - When true, a failed publication may be sent again.
 *
 * Returns:
 *   The same financial result and the publication record.
 *
 * Errors:
 *   HcsError - If the event or topic is invalid. A transport failure stays on the publication record.
 */
export async function publishAfterSettlement<T>(
  financial: T,
  input: {
    event: AuditEvent;
    config: HcsConfig;
    transport: HcsTransport;
    journal: AuditJournal;
    confirmRetry?: boolean;
  },
): Promise<{ financial: T; publication: AuditRecord }> {
  const publication = await publishAudit(input);
  return { financial, publication };
}

/**
 * Submits one message with the Hedera SDK. It does not create a topic.
 *
 * Inputs:
 *   operator - Server-side account id and key from the Hedera deployment owner.
 *
 * Returns:
 *   A transport that uses testnet or previewnet, one chunk, and the receipt the network returns.
 *
 * Errors:
 *   HcsError INVALID_OPERATOR - If the account id or key is rejected. The key is not included.
 *   Error - If the node submit throws. The publisher records that as FAILED.
 */
export function hederaTopicTransport(operator: HcsOperator): HcsTransport {
  if (!TOPIC_ID.test(operator.accountId)) {
    throw new HcsError("INVALID_OPERATOR", "Hedera operator account id was rejected");
  }
  let privateKey: PrivateKey;
  try {
    privateKey = PrivateKey.fromString(operator.privateKey);
  } catch {
    throw new HcsError("INVALID_OPERATOR", "Hedera operator key was rejected");
  }
  return async (request) => {
    const client = request.network === "previewnet"
      ? Client.forPreviewnet({ scheduleNetworkUpdate: false })
      : Client.forTestnet({ scheduleNetworkUpdate: false });
    client.setOperator(operator.accountId, privateKey);
    try {
      const response = await new TopicMessageSubmitTransaction()
        .setTopicId(request.topicId)
        .setMessage(request.message)
        .setMaxChunks(1)
        .execute(client);
      const transactionId = response.transactionId?.toString() ?? null;
      let receipt: Awaited<ReturnType<typeof response.getReceipt>>;
      try {
        receipt = await response.getReceipt(client);
      } catch {
        return { transactionId, sequenceNumber: null, consensusTimestamp: null, outcome: "UNKNOWN" };
      }
      const sequenceNumber = receipt.topicSequenceNumber?.toString() ?? null;
      if (receipt.status.toString() !== Status.Ok.toString()) {
        return { transactionId, sequenceNumber, consensusTimestamp: null, outcome: "REJECTED" };
      }
      if (!sequenceNumber) {
        return { transactionId, sequenceNumber: null, consensusTimestamp: null, outcome: "UNKNOWN" };
      }
      let consensusTimestamp: string | null = null;
      try {
        const record = await response.getRecord(client);
        consensusTimestamp = record.consensusTimestamp ? record.consensusTimestamp.toString() : null;
      } catch {
        consensusTimestamp = null;
      }
      return { transactionId, sequenceNumber, consensusTimestamp, outcome: "CONSENSUS" };
    } finally {
      client.close();
    }
  };
}

/**
 * Publishes one labelled test message when HCS_SMOKE=1.
 *
 * Inputs:
 *   env - Process environment. The topic, network, and operator key stay on the server.
 *
 * Returns: nothing. Prints whether a message was sent and any receipt fields the network returned.
 *
 * Errors: None. Missing approval, topic, or operator returns without a broadcast.
 */
export async function runHcsSmoke(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.HCS_SMOKE !== "1") {
    console.log("Live HCS smoke test was not run. Set HCS_SMOKE=1 to publish one labelled test message.");
    return;
  }
  let config: HcsConfig;
  try {
    config = loadHcsConfig(env);
  } catch (error) {
    console.error(error instanceof HcsError ? error.message : "HCS configuration was rejected");
    process.exitCode = 1;
    return;
  }
  const operator = operatorFromEnv(env);
  if (!operator) {
    console.error("Hedera operator was not set. No HCS message was sent.");
    process.exitCode = 1;
    return;
  }
  const event = smokeAuditEvent(BigInt(Math.floor(Date.now() / 1000)));
  const publication = await publishAudit({
    event,
    config,
    transport: hederaTopicTransport(operator),
    journal: memoryJournal(),
  });
  console.log(JSON.stringify({
    label: SMOKE_LABEL,
    status: publication.status,
    transactionId: publication.transactionId,
    sequenceNumber: publication.sequenceNumber,
    consensusTimestamp: publication.consensusTimestamp,
    note: "This is a test audit message. It does not settle a payout.",
  }));
}

/**
 * Checks a caller-supplied config against the same rules as the environment.
 *
 * Inputs:
 *   config - Network and topic id.
 *
 * Returns:
 *   The same config when both fields are usable.
 *
 * Errors:
 *   HcsError INVALID_NETWORK - If the network is not testnet or previewnet.
 *   HcsError INVALID_TOPIC - If the topic id is not an existing-id shape.
 */
function checkedConfig(config: HcsConfig): HcsConfig {
  return loadHcsConfig({ HEDERA_NETWORK: config.network, HCS_TOPIC_ID: config.topicId });
}

/**
 * Maps a transport receipt onto a publication record without filling missing ids.
 *
 * Inputs:
 *   pending - The message that was submitted.
 *   receipt - Ids and outcome returned by the transport.
 *
 * Returns:
 *   SUBMITTED only when consensus produced both a transaction id and a sequence.
 *   REJECTED becomes FAILED. Anything incomplete stays AMBIGUOUS.
 *
 * Errors: None.
 */
function recordFromReceipt(pending: AuditRecord, receipt: HcsNetworkReceipt): AuditRecord {
  if (receipt.outcome === "CONSENSUS" && receipt.transactionId && receipt.sequenceNumber) {
    return {
      ...pending,
      status: "SUBMITTED",
      transactionId: receipt.transactionId,
      sequenceNumber: receipt.sequenceNumber,
      consensusTimestamp: receipt.consensusTimestamp,
    };
  }
  if (receipt.outcome === "REJECTED") {
    return {
      ...pending,
      status: "FAILED",
      transactionId: receipt.transactionId,
      sequenceNumber: receipt.sequenceNumber,
      consensusTimestamp: null,
    };
  }
  return {
    ...pending,
    status: "AMBIGUOUS",
    transactionId: receipt.transactionId,
    sequenceNumber: null,
    consensusTimestamp: null,
  };
}

/**
 * Checks that the event type, execution status, and policy result describe one fact.
 *
 * Inputs:
 *   eventType - Schema event name.
 *   executionStatus - Decision or execution state.
 *   policyResult - PASSED or REJECTED.
 *
 * Returns: nothing.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If a decision claims execution, or a rejection is marked passed.
 */
function assertExecutionPair(eventType: HcsEventType, executionStatus: AuditExecutionStatus, policyResult: PolicyResult): void {
  if (DECISION_TYPES.has(eventType) && executionStatus !== "NOT_EXECUTED") {
    throw new HcsError("INVALID_EVENT", "A decision event is not an execution");
  }
  if (eventType === HcsEventType.POLICY_REJECTION && policyResult !== "REJECTED") {
    throw new HcsError("INVALID_EVENT", "A policy rejection must be REJECTED");
  }
  if (eventType === HcsEventType.SETTLEMENT_CONFIRMED && executionStatus !== "EXECUTED") {
    throw new HcsError("INVALID_EVENT", "A confirmed settlement is an execution");
  }
  if (eventType === HcsEventType.SETTLEMENT_FAILED && executionStatus !== "FAILED") {
    throw new HcsError("INVALID_EVENT", "A failed settlement is not a confirmation");
  }
  if (eventType === HcsEventType.RECONCILIATION_REQUIRED && executionStatus !== "RECONCILING") {
    throw new HcsError("INVALID_EVENT", "Reconciliation is not a confirmed execution");
  }
}

/**
 * Serializes JSON with sorted keys and no extra whitespace.
 *
 * Inputs:
 *   value - Audit data. Strings and null are copied. Bigints become decimal strings.
 *
 * Returns:
 *   Canonical JSON text.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If a value is a number or another unsupported type.
 */
function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(amountToDecimalString(value));
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  throw new HcsError("INVALID_EVENT", "Audit values must be strings, null, or uint256");
}

/**
 * Reads a required text field.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   The trimmed text.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If the field is absent or blank.
 */
function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HcsError("MISSING_FIELD", `${key} is required`);
  }
  return value.trim();
}

/**
 * Reads a required 32-byte hex field.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   The lowercase hash.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If the field is absent.
 *   HcsError INVALID_EVENT - If the field is not 32 bytes.
 */
function requiredHash(record: Record<string, unknown>, key: string): Hex {
  if (record[key] === undefined || record[key] === null || record[key] === "") {
    throw new HcsError("MISSING_FIELD", `${key} is required`);
  }
  return hashValue(record[key], key);
}

/**
 * Reads an optional 32-byte hex field.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   The lowercase hash, or null when the field is empty.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If a present value is not 32 bytes.
 */
function optionalHash(record: Record<string, unknown>, key: string): Hex | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  return hashValue(value, key);
}

/**
 * Checks one hash string.
 *
 * Inputs:
 *   value - Caller value.
 *   key - Field name used in the error.
 *
 * Returns:
 *   The lowercase 32-byte hash.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the value is not 32 bytes of hex.
 */
function hashValue(value: unknown, key: string): Hex {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new HcsError("INVALID_EVENT", `${key} must be a 32-byte hex hash`);
  }
  return value.toLowerCase() as Hex;
}

/**
 * Reads an optional candidate id.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   The id, or null when it is empty.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the id contains whitespace or is too long.
 */
function optionalCandidate(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !CANDIDATE_ID.test(value)) {
    throw new HcsError("INVALID_EVENT", `${key} must be a short candidate id`);
  }
  return value;
}

/**
 * Reads an optional model id.
 *
 * Inputs:
 *   record - Caller object.
 *
 * Returns:
 *   The model id, or null when it is empty.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the id is not a short token.
 */
function optionalModel(record: Record<string, unknown>): string | null {
  const value = record.modelId;
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !MODEL_ID.test(value)) {
    throw new HcsError("INVALID_EVENT", "modelId must be a short identifier");
  }
  return value;
}

/**
 * Reads an optional uint256 and returns its decimal text.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   A canonical decimal string, or null when the field is empty.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the value is negative, fractional, or not a uint256.
 */
function optionalDecimal(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  return decimal(value, key);
}

/**
 * Reads a required uint256 and returns its decimal text.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   A canonical decimal string.
 *
 * Errors:
 *   HcsError MISSING_FIELD - If the field is empty.
 *   HcsError INVALID_EVENT - If the value is not a uint256.
 */
function requiredDecimal(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (value === undefined || value === null || value === "") {
    throw new HcsError("MISSING_FIELD", `${key} is required`);
  }
  return decimal(value, key);
}

/**
 * Converts a uint256 into a canonical decimal string.
 *
 * Inputs:
 *   value - A bigint or a decimal string.
 *   key - Field name used in the error.
 *
 * Returns:
 *   The decimal text.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the value is not a uint256.
 */
function decimal(value: unknown, key: string): string {
  try {
    if (typeof value === "bigint") return amountToDecimalString(value);
    if (typeof value === "string") return amountToDecimalString(amountFromDecimalString(value));
  } catch {
    throw new HcsError("INVALID_EVENT", `${key} must be a uint256 decimal string`);
  }
  throw new HcsError("INVALID_EVENT", `${key} must be a uint256 decimal string`);
}

/**
 * Reads an optional short label.
 *
 * Inputs:
 *   record - Caller object.
 *   key - Field name.
 *
 * Returns:
 *   The text, or null when it is empty.
 *
 * Errors:
 *   HcsError INVALID_EVENT - If the value is not text.
 */
function optionalText(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new HcsError("INVALID_EVENT", `${key} must be text`);
  return value;
}

/**
 * Narrows text to an execution status.
 *
 * Inputs:
 *   value - Caller text.
 *
 * Returns:
 *   True when the text is one of the four execution states.
 *
 * Errors: None.
 */
function isExecutionStatus(value: string): value is AuditExecutionStatus {
  return value === "NOT_EXECUTED" || value === "EXECUTED" || value === "FAILED" || value === "RECONCILING";
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) await runHcsSmoke();
