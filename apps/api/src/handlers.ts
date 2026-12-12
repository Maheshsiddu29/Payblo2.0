import type { Pool } from "pg";
import { keccak256, toBytes, parseAbi } from "viem";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import {
  AttestationStatus,
  OrderState,
  ProtocolCode,
  ProtocolError,
  ProviderStatus,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type PayoutAttestation,
  parseBytes32,
  parseAddress,
  type Quote,
} from "@payblo/shared";
import { signAttestation } from "./attestor.ts";
import { observeRange } from "./chain/observer.ts";
import { sendVaultCall } from "./chain/relay.ts";
import {
  type VaultOrder,
  buildMarkPaymentInitiatedCall,
  buildMarkReconcilingCall,
  buildReleaseAfterSuccessCall,
  buildRecordTerminalFailureCall,
  readOrder,
} from "./chain/vault.ts";
import type { ChainConfig } from "./config.ts";
import { openBoundRecipient } from "./intents.ts";
import { type Job, JobKind, enqueueJob } from "./jobs.ts";
import { ASSIGN_QUOTE, assignSelectedQuote, runLiveAuction, type LiveAuctionDeps } from "./market/live.ts";
import { rapydMerchantReference } from "./market/rapyd-policy.ts";
import { markReceiptFailed, markReceiptPublished, readReceipt } from "./chain/outbox.ts";
import { createAuditEvent, memoryJournal, publishAudit, type HcsConfig, type HcsTransport } from "./integrations/hcs.ts";
import { amountToDecimalString } from "@payblo/shared";
import {
  listOrderAttemptsByState,
  readOrderForPayout,
  type PayoutOrder,
  recordProviderEvent,
} from "./orders.ts";
import { validateTransferRequest } from "./providers/cashfree.ts";
import { type PayoutClient, providerRefHashFor, transferIdFor } from "./providers/payout.ts";
import { readAssignedQuote } from "./quotes.ts";
import type { HandlerContext, JobHandler } from "./worker.ts";

/** What the observe handler needs beyond the worker's own context. */
export type ChainDeps = {
  client: PublicClient;
  config: ChainConfig;
};

/**
 * Builds the handler that reads vault logs into the orders projection.
 *
 * The handler deliberately does not call beginEffect. beginEffect exists to
 * quarantine a job whose external effect may already have happened, and that is
 * the right behaviour for a payout or a transaction. Observing is a read: it
 * sends nothing, changes nothing off our own database, and its writes are
 * idempotent through chain_receipts. Marking it as an effect would quarantine a
 * job that is safe to retry and stop the projection advancing.
 *
 * Inputs:
 *   deps.client - Chain client, verified to serve the configured chain.
 *   deps.config - Which vault to read and where to start.
 *
 * Returns:
 *   A handler for the OBSERVE_ORDER kind.
 *
 * Errors:
 *   None.
 */
export function makeObserveOrderHandler(deps: ChainDeps): JobHandler {
  /**
   * Reads one bounded range of vault logs and applies what it finds.
   *
   * Inputs:
   *   _job - The claimed job. Its payload is not used: the range to read comes
   *   from the stored cursor, not from the job, so a stale or repeated job
   *   cannot make the observer re-read or skip a range.
   *   context - Worker context, for the pool.
   *
   * Returns: nothing.
   *
   * Errors:
   *   ProtocolError INVALID_POLICY - If the client serves another chain.
   *   DatabaseError - If the transaction could not be completed.
   *   Error - If the chain could not be read.
   */
  return async function observeOrder(_job: Job, context: HandlerContext): Promise<void> {
    const head = await deps.client.getBlockNumber();
    // Stay behind the head by the configured margin. On a chain that can
    // reorganize, reading the tip would record state that is later undone, and
    // the cursor would already have moved past it.
    const safeHead = head > deps.config.confirmations ? head - deps.config.confirmations : 0n;
    if (safeHead === 0n) return;

    await observeRange(
      context.pool,
      deps.client,
      deps.config.chainId,
      deps.config.vaultAddress,
      deps.config.startBlock,
      safeHead,
    );
  };
}

/** What the EX04 payout handlers need beyond the worker's own context. */
export type PayoutDeps = {
  /** Bound to the coordinator account. Sends every vault write this file relays: markPaymentInitiated, markReconciling, releaseAfterSuccess, recordTerminalFailure. */
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  /** Same chain as walletClient, to wait for each call's receipt. */
  publicClient: PublicClient;
  /** Signs PayoutAttestation only. Never sends a transaction itself. */
  attestorPrivateKey: `0x${string}`;
  /** Derived once from attestorPrivateKey, for the expectedAttestor checks vault.ts's build*Call functions already do. */
  attestorAddress: Address;
  payoutClient: PayoutClient;
  chainId: bigint;
  vaultAddress: Address;
  /** Must consult the durable, policy-approved decision and verified ENS admission. */
  authorizeQuote?: (quote: Quote) => Promise<boolean>;
};

/**
 * Hashes a non-secret provider reference or event identity.
 *
 * Only for evidence digests. The on-chain providerRefHash comes from
 * providerRefHashFor, which follows docs/PROTOCOL.md. Never hash a recipient
 * identifier with this.
 *
 * Inputs:
 *   value - Provider-supplied text, e.g. an event id and status.
 *
 * Returns:
 *   The 32-byte digest.
 *
 * Errors: None.
 */
function digestOf(value: string): Bytes32 {
  return parseBytes32(keccak256(toBytes(value)) as Bytes32);
}

/**
 * Derives the provider-scoped on-chain reference while preserving historical Cashfree IDs.
 * Inputs: chainId, vault, orderId, attempt - Immutable attempt identity. provider - Configured payout provider.
 * Returns: stable 40-character merchant ID and 32-byte provider reference.
 * Errors: None.
 */
export function payoutReference(
  chainId: bigint, vault: Address, orderId: Bytes32, attempt: bigint, provider: PayoutClient["provider"] = "cashfree",
) {
  const transferId = provider === "rapyd" && chainId === 296n && attempt === 1n ? rapydMerchantReference(vault, orderId)
    : provider === "cashfree-simulator" ? transferIdFor(orderId, attempt)
      : "pb_" + digestOf(["payblo", provider, "v1", chainId, vault.toLowerCase(), orderId, attempt].join(":")).slice(2, 39);
  return { transferId, providerRefHash: providerRefHashFor(provider, transferId) };
}

/**
 * Checks the chain, exact vault authorization and settlement asset against the intent.
 * Inputs: deps - payout clients; order - database intent/order.
 * Returns: current on-chain order.
 * Errors: Error - Any mismatched scope, signature-independent authorization.
 */
async function readLivePayout(deps: PayoutDeps, order: PayoutOrder): Promise<VaultOrder> {
  if (order.chainId !== deps.chainId || order.vaultAddress !== parseAddress(deps.vaultAddress) ||
      BigInt(await deps.publicClient.getChainId()) !== deps.chainId) {
    throw new Error("Payout chain scope mismatch");
  }
  const live = await readOrder(deps.publicClient, deps.vaultAddress, order.orderId);
  const token = await deps.publicClient.readContract({
    address: deps.vaultAddress, abi: parseAbi(["function settlementToken() view returns (address)"]),
    functionName: "settlementToken",
  });
  if (live.owner !== order.ownerAddress ||
      live.recipientCommitment !== order.recipientCommitment ||
      parseAddress(token) !== order.settlementAsset ||
      live.maxDebitUsdc !== order.maxDebitUsdc || live.maxFeeUsdc !== order.maxFeeUsdc ||
      live.minInrPaise !== order.minInrPaise || live.deadline !== order.deadlineSeconds) {
    throw new Error("Live payout authorization mismatch");
  }
  return live;
}

/**
 * Starts a payout only after a confirmed on-chain PAYING transition and
 * recipient commitment verification. Any uncertain effect is quarantined.
 * Inputs: deps - Coordinator, RPC, provider and trusted quote authorization.
 * Returns: START_PAYOUT job handler.
 * Errors: None on construction; the handler throws on unsafe or unknown state.
 */
export function makeStartPayoutHandler(deps: PayoutDeps): JobHandler {
  /**
   * Inputs: job - durable order attempt; context - database, recipient key and effect fence.
   * Returns: nothing.
   * Errors: Error - Unsafe state, missing quote, mismatched recipient or unresolved external effect.
   */
  return async function startPayout(job: Job, context: HandlerContext): Promise<void> {
    if (job.orderId === null || job.attemptNumber === null) throw new Error("Missing payout attempt");
    const order = await readOrderForPayout(context.pool, job.orderId);
    if (!order) throw new Error("Missing payout order");
    const live = await readLivePayout(deps, order);
    if (live.state === OrderState.LOCKED && live.attempt <= job.attemptNumber) {
      throw new Error("Waiting for the live vault assignment");
    }
    if (live.state !== OrderState.ASSIGNED || live.attempt !== job.attemptNumber) return;
    if (live.failureVerified || live.quoteExpiry < BigInt(Math.floor(Date.now() / 1000))) {
      throw new Error("Payout authorization expired or failed");
    }
    const domain = { chainId: deps.chainId, verifyingContract: deps.vaultAddress };
    const quote = await readAssignedQuote(context.pool, deps.publicClient, domain, order.orderId, job.attemptNumber);
    if (parseAddress(quote.settler) !== live.settler || quote.recipientCommitment !== live.recipientCommitment ||
        parseAddress(quote.settlementAsset) !== order.settlementAsset || quote.expiry !== live.quoteExpiry ||
        !deps.authorizeQuote || !await deps.authorizeQuote(quote)) {
      throw new Error("Quote is not verified and approved for payout");
    }
    const recipient = openBoundRecipient(context.config.recipientKey, order.sealedRecipient, order.intentId, live.recipientCommitment);
    const provider = deps.payoutClient.provider;
    const { transferId, providerRefHash } = payoutReference(deps.chainId, deps.vaultAddress, order.orderId, job.attemptNumber, provider);
    const request = { transferId, payout: { currency: "INR" as const, minor: quote.amountInrPaise }, recipient };
    const prepared = await deps.payoutClient.prepareTransfer?.(request);
    if (prepared === undefined) await (deps.payoutClient.validateRecipient ?? validateTransferRequest)(request);
    // Funding is checked where Cashfree exposes it. A verified shortfall stops before any effect;
    // an unverified balance is neither treated as funded nor as zero, and Cashfree's own
    // INSUFFICIENT_BALANCE result remains the final word.
    const funding = deps.payoutClient.getBalance ? await deps.payoutClient.getBalance() : null;
    if (funding?.status === "VERIFIED" && funding.availablePaise < quote.amountInrPaise) {
      throw new Error("Provider available balance is below the payout amount");
    }
    // The deterministic reference and persisted job identify the same provider
    // transfer after restart. No second worker may start a new effect.
    if (!await context.beginEffect()) return;
    await sendVaultCall(deps.walletClient, deps.publicClient,
      buildMarkPaymentInitiatedCall(deps.vaultAddress, order.orderId, job.attemptNumber, providerRefHash));
    const paying = await readLivePayout(deps, order);
    if (paying.state !== OrderState.PAYING || paying.attempt !== job.attemptNumber ||
        paying.settler !== live.settler || paying.providerRefHash !== providerRefHash) {
      throw new Error("Payment initiation is not confirmed; reconciliation required");
    }
    const { providerEventId, evidence } = await (prepared === undefined ? deps.payoutClient.initiateTransfer(request) : prepared());
    const eventId = digestOf(`${transferId}:${providerEventId}:INITIATED`);
    await recordProviderEvent(context.pool, {
      provider, providerEventId: eventId, providerRefHash,
      providerStatus: ProviderStatus.INITIATED, payloadDigest: evidence?.payloadDigest ?? eventId, evidence,
    });
    await enqueueJob(context.pool, {
      kind: JobKind.RECONCILE_ATTEMPT,
      dedupeKey: `reconcile:${order.orderId}:${job.attemptNumber}`,
      orderId: order.orderId, attemptNumber: job.attemptNumber,
    });
  };
}

/**
 * Builds the handler that checks one attempt's provider status and, once
 * resolved, self-attests and relays the result.
 *
 * Runs once per claim and always completes: "still pending" is not a
 * failure, so it is never thrown (per worker.ts's own contract, a thrown
 * error is a failure the worker decides the retry for, which is the wrong
 * outcome for an attempt that simply has not resolved yet). PENDING and
 * UNKNOWN are both nonterminal: the order stays locked and the next tick
 * checks again. Only a status this handler read itself from the provider
 * is ever attested; a webhook's claim only triggers this read.
 *
 * beginEffect is called only once the result resolves, right before
 * relaying: a released or recorded order cannot be attested again.
 *
 * Inputs:
 *   deps - Coordinator clients, attestor key, chain and payout provider.
 *
 * Returns:
 *   A handler for the RECONCILE_ATTEMPT kind.
 *
 * Errors:
 *   None. Failures are the handler's own thrown errors.
 */
export function makeReconcileAttemptHandler(deps: PayoutDeps): JobHandler {
  /**
   * Inputs:
   *   job - The claimed job, carrying the order and attempt to check.
   *   context - Worker context.
   *
   * Returns: nothing.
   *
   * Errors:
   *   Error - If the job was enqueued without an order and attempt, names
   *   an order that does not exist, or is missing the quote or settler its
   *   attempt needs.
   *   ProtocolError - If relaying markReconciling, releaseAfterSuccess or
   *   recordTerminalFailure reverted, or the attestation signature did not
   *   recover to the configured attestor.
   *   ProviderError - If the provider could not be reached or answered oddly.
   */
  return async function reconcileAttempt(job: Job, context: HandlerContext): Promise<void> {
    if (job.orderId === null || job.attemptNumber === null) {
      throw new Error(
        `RECONCILE_ATTEMPT job ${job.jobId} was enqueued without an order and attempt`,
      );
    }
    const order = await readOrderForPayout(context.pool, job.orderId);
    if (order === null) {
      throw new Error(`RECONCILE_ATTEMPT job ${job.jobId} names an order that does not exist`);
    }
    const live = await readLivePayout(deps, order);
    if (live.attempt !== job.attemptNumber ||
        (live.state !== OrderState.PAYING && live.state !== OrderState.RECONCILING)) return;
    const domain: Eip712Domain = { chainId: deps.chainId, verifyingContract: deps.vaultAddress };
    const quote = await readAssignedQuote(context.pool, deps.publicClient, domain, job.orderId, job.attemptNumber);
    if (parseAddress(quote.settler) !== live.settler ||
        quote.recipientCommitment !== live.recipientCommitment ||
        parseAddress(quote.settlementAsset) !== order.settlementAsset) {
      throw new Error(
        `RECONCILE_ATTEMPT job ${job.jobId} is missing the quote or settler its attempt needs`,
      );
    }

    const provider = deps.payoutClient.provider;
    const { transferId, providerRefHash } = payoutReference(deps.chainId, deps.vaultAddress, order.orderId, job.attemptNumber, provider);
    if (live.providerRefHash !== providerRefHash) throw new Error("Payout reference mismatch");
    const recipient = openBoundRecipient(context.config.recipientKey, order.sealedRecipient, order.intentId, live.recipientCommitment);
    const request = { transferId, payout: { currency: "INR" as const, minor: quote.amountInrPaise }, recipient };
    const status = await deps.payoutClient.getTransferStatus(request);

    const { evidence } = status;
    const verifiedPaid = evidence?.source === "independent" && evidence.state === "VERIFIED_PAID" &&
      evidence.paid?.currency === request.payout.currency && evidence.paid?.minor === request.payout.minor;
    const verifiedFailure = evidence?.source === "independent" &&
      (evidence.state === "VERIFIED_FAILED" || evidence.state === "CANCELED") &&
      (evidence.paid === null || (evidence.paid.currency === request.payout.currency && evidence.paid.minor === 0n));
    const disputed = (evidence !== undefined || deps.payoutClient.capabilities !== undefined) &&
      ((status.status === ProviderStatus.SUCCESS && !verifiedPaid) ||
        (status.status === ProviderStatus.FINAL_FAILURE && !verifiedFailure));
    if (disputed || status.status === ProviderStatus.PENDING || status.status === ProviderStatus.UNKNOWN) {
      await recordProviderEvent(context.pool, {
        provider,
        providerEventId: status.providerEventId,
        providerRefHash,
        providerStatus: disputed ? ProviderStatus.UNKNOWN : status.status,
        payloadDigest: evidence?.payloadDigest ?? digestOf(`${status.providerEventId}:${status.status}`),
        evidence,
      });
      if (status.status === ProviderStatus.PENDING && evidence?.source === "independent" &&
          evidence.rawStatus === "Created" && evidence.paid?.minor === 0n && deps.payoutClient.completeSandboxTransfer &&
          await context.beginEffect()) {
        await deps.payoutClient.completeSandboxTransfer(request);
      }
      return;
    }

    const started = await context.beginEffect();
    if (!started) return;

    const fresh = await readLivePayout(deps, order);
    if (fresh.attempt !== job.attemptNumber || fresh.settler !== live.settler ||
        fresh.providerRefHash !== providerRefHash ||
        (fresh.state !== OrderState.PAYING && fresh.state !== OrderState.RECONCILING)) {
      throw new Error("Payout changed during reconciliation");
    }
    if (fresh.state !== OrderState.RECONCILING) {
      // The observer has not yet applied this order's ReconciliationStarted
      // from a prior run. If a concurrent run already relayed this and the
      // chain has moved past PAYING, this call simply reverts (no second
      // effect happens); the next tick, by when the observer should have
      // caught up, skips straight to the attestation below.
      await sendVaultCall(
        deps.walletClient,
        deps.publicClient,
        buildMarkReconcilingCall(deps.vaultAddress, order.orderId),
      );
    }

    const attestationStatus =
      status.status === ProviderStatus.SUCCESS
        ? AttestationStatus.SUCCESS
        : AttestationStatus.FINAL_FAILURE;
    const attestation: PayoutAttestation = {
      orderId: order.orderId,
      attempt: job.attemptNumber,
      settler: live.settler,
      recipientCommitment: order.recipientCommitment,
      settlementAsset: order.settlementAsset,
      principalUsdc: quote.principalUsdc,
      feeUsdc: quote.feeUsdc,
      amountInrPaise: quote.amountInrPaise,
      providerRefHash,
      status: attestationStatus,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    // Keep the independent provider observation even if the vault relay is interrupted.
    await recordProviderEvent(context.pool, {
      provider,
      providerEventId: status.providerEventId,
      providerRefHash,
      providerStatus:
        attestationStatus === AttestationStatus.SUCCESS
          ? ProviderStatus.SUCCESS
          : ProviderStatus.FINAL_FAILURE,
      payloadDigest: evidence?.payloadDigest ?? digestOf(`${status.providerEventId}:${attestationStatus}`),
      evidence,
      serviceChargePaise: status.serviceChargePaise,
      serviceTaxPaise: status.serviceTaxPaise,
    });
    const signature = await signAttestation(deps.attestorPrivateKey, domain, attestation);
    const call =
      attestationStatus === AttestationStatus.SUCCESS
        ? await buildReleaseAfterSuccessCall(domain, attestation, signature, deps.attestorAddress)
        : await buildRecordTerminalFailureCall(domain, attestation, signature, deps.attestorAddress);
    await sendVaultCall(deps.walletClient, deps.publicClient, call);

  };
}

/**
 * Assembles the handlers this process can actually run.
 *
 * A kind is registered only when its dependencies exist. An unregistered kind
 * makes the worker record the job as failed with that reason, which is the
 * honest outcome: pretending a job succeeded because nothing could run it would
 * mark a payout done that never happened.
 *
 * Inputs:
 *   chain - Chain dependencies, or null when no vault is configured.
 *   payout - Payout dependencies, or null when EX04 is not configured.
 *   auction - Signed-auction dependencies, or null when they are not configured.
 *   hcs - Existing topic and operator transport, or null. PUBLISH_RECEIPT is registered only with it.
 *
 * Returns:
 *   Handler per job kind, possibly empty.
 *
 * Errors:
 *   None.
 */
export function buildHandlers(
  chain: ChainDeps | null,
  payout: PayoutDeps | null = null,
  auction: LiveAuctionDeps | null = null,
  hcs: { config: HcsConfig; transport: HcsTransport } | null = null,
): Readonly<Record<string, JobHandler>> {
  const handlers: Record<string, JobHandler> = {};
  if (chain !== null) {
    const observe = makeObserveOrderHandler(chain);
    handlers.OBSERVE_ORDER = auction === null ? observe : async (job, context) => {
      await observe(job, context);
      await enqueueAuctions(context.pool, chain.config);
    };
  }
  if (auction !== null) handlers.RUN_AUCTION = makeAuctionHandler(auction);
  if (payout !== null) {
    handlers.START_PAYOUT = makeStartPayoutHandler(payout);
    handlers.RECONCILE_ATTEMPT = makeReconcileAttemptHandler(payout);
    if (payout.authorizeQuote !== undefined) handlers[ASSIGN_QUOTE] = makeAssignQuoteHandler(payout);
  }
  if (hcs !== null) {
    handlers.PUBLISH_RECEIPT = makePublishReceiptHandler(hcs);
  }
  return handlers;
}

/**
 * Builds the handler that publishes one queued HCS settlement audit event.
 *
 * Inputs:
 *   hcs - Topic configuration and the operator transport.
 *
 * Returns:
 *   A job handler. The submit is fenced; an unknown result is not resubmitted.
 *
 * Errors: None when built.
 */
export function makePublishReceiptHandler(hcs: { config: HcsConfig; transport: HcsTransport }): JobHandler {
  /**
   * Publishes the receipt named by the job's dedupe key.
   *
   * Inputs:
   *   job - PUBLISH_RECEIPT job whose dedupe key is publish:<receipt id>.
   *   context - Worker context with the pool and effect fence.
   *
   * Returns: nothing.
   *
   * Errors:
   *   Error - If the receipt is missing, or the submit failed or is ambiguous after the effect started.
   */
  return async function publishReceipt(job: Job, context: HandlerContext): Promise<void> {
    const receiptId = job.dedupeKey.startsWith("publish:") ? job.dedupeKey.slice("publish:".length) : "";
    const message = await readReceipt(context.pool, receiptId as Bytes32);
    if (message === null) throw new Error("PUBLISH_RECEIPT names no queued receipt");
    if (message.state === "PUBLISHED") return;
    const event = createAuditEvent(message.payload as Record<string, unknown>);
    if (!await context.beginEffect()) return;
    const record = await publishAudit({ event, config: hcs.config, transport: hcs.transport, journal: memoryJournal() });
    if (record.status === "SUBMITTED" && record.transactionId !== null) {
      await markReceiptPublished(context.pool, message.outboxId, record.transactionId);
      return;
    }
    const evidence = record.transactionId === null ? record.status : `${record.status} (HCS transaction ${record.transactionId})`;
    await markReceiptFailed(context.pool, message.outboxId, evidence);
    throw new Error(`HCS publication ${record.status}; reconcile before publishing again`);
  };
}

/**
 * Builds the handler that relays the auction's admitted selection to the vault.
 *
 * Inputs:
 *   deps - Payout dependencies with a real authorizeQuote guard.
 *
 * Returns:
 *   A job handler. The claim and the effect fence are taken before the single send, so a crash or
 *   an unknown send leaves the job for reconciliation instead of sending again.
 *
 * Errors:
 *   Error - If deps has no authorizeQuote.
 */
export function makeAssignQuoteHandler(deps: PayoutDeps): JobHandler {
  const authorizeQuote = deps.authorizeQuote;
  if (authorizeQuote === undefined) throw new Error("ASSIGN_QUOTE requires an authorizeQuote guard");
  /**
   * Assigns the selected quote for the job's order attempt.
   *
   * Inputs:
   *   job - ASSIGN_QUOTE job with an order id and attempt.
   *   context - Worker context with the pool and effect fence.
   *
   * Returns: nothing.
   *
   * Errors:
   *   ProtocolError - If admission or the live order check fails before any effect.
   *   Error - From the relay after the effect started; the job is then reconciled, not retried.
   */
  return async function assignQuote(job: Job, context: HandlerContext): Promise<void> {
    if (job.orderId === null || job.attemptNumber === null) throw new Error("ASSIGN_QUOTE needs an order and attempt");
    await assignSelectedQuote(
      { pool: context.pool, walletClient: deps.walletClient, publicClient: deps.publicClient, chainId: deps.chainId, vaultAddress: deps.vaultAddress, authorizeQuote },
      job.orderId,
      job.attemptNumber,
      context.beginEffect,
    );
  };
}

/**
 * Builds the handler that runs the signed auction for one locked order.
 *
 * Inputs:
 *   deps - Live auction dependencies.
 *
 * Returns:
 *   A job handler. It signs quotes in process and stores the decision; it sends no transaction
 *   and starts no payout.
 *
 * Errors: None when built.
 */
export function makeAuctionHandler(deps: LiveAuctionDeps): JobHandler {
  /**
   * Runs the auction for the job's order.
   *
   * Inputs:
   *   job - RUN_AUCTION job with an order id.
   *   _context - Worker context. The deps carry the pool.
   *
   * Returns: nothing.
   *
   * Errors:
   *   Error - If the job has no order id.
   *   ProtocolError, FxUnavailableError, DatabaseError - From runLiveAuction; the job fails and retries.
   */
  return async function runAuctionJob(job: Job, _context: HandlerContext): Promise<void> {
    if (job.orderId === null) throw new Error("RUN_AUCTION needs an order id");
    await runLiveAuction(deps, job.orderId, BigInt(Math.floor(Date.now() / 1000)));
  };
}

/** An auction skipped for a closed market or a stale rate is queued again after this long. */
export const AUCTION_RETRY_MS = 600_000;

/**
 * Queues one auction job for each locked order whose next attempt has no decision yet.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   chain - Observed chain and vault.
 *   nowMs - Current time in milliseconds. Jobs are deduplicated per ten-minute bucket.
 *
 * Returns:
 *   How many jobs were newly queued. At most one job per order attempt per bucket.
 *
 * Errors:
 *   DatabaseError - If the database is unavailable.
 */
export async function enqueueAuctions(pool: Pool, chain: ChainConfig, nowMs: number = Date.now()): Promise<number> {
  // An auction skipped for a closed market or a stale rate is tried again in the next bucket.
  // The one-decision-per-attempt index keeps repeats from deciding twice.
  const bucket = Math.floor(nowMs / AUCTION_RETRY_MS);
  const locked = await pool.query<{ order_id: string; attempt: string }>(
    `SELECT o.order_id, o.attempt::text AS attempt FROM orders o
      WHERE o.chain_id = $1 AND o.vault_address = $2 AND o.state = 'LOCKED'
        AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.order_id = o.order_id AND d.attempt_number = o.attempt + 1)`,
    [amountToDecimalString(chain.chainId), chain.vaultAddress],
  );
  let created = 0;
  for (const row of locked.rows) {
    const next = BigInt(row.attempt) + 1n;
    const result = await enqueueJob(pool, {
      kind: "RUN_AUCTION",
      dedupeKey: `auction:${row.order_id}:${next.toString(10)}:${bucket}`,
      orderId: row.order_id as `0x${string}`,
      attemptNumber: next,
      maxAttempts: 3,
    });
    if (result.created) created += 1;
  }
  return created;
}

/**
 * How often an observation job is queued, in milliseconds.
 *
 * Observation is polling, not a reaction to one order: an order appears in the
 * vault's logs some time after the intent was created, and later events arrive
 * later still. So nothing per-order can trigger it and a scheduler has to.
 */
export const OBSERVE_INTERVAL_MS = 5_000;

/**
 * Queues one observation job for the current interval, if none is queued yet.
 *
 * The dedupe key carries the interval the job belongs to, so the queue's own
 * unique constraint collapses repeats: two processes ticking at once, or one
 * ticking twice, produce a single job. That keeps the schedule in the database
 * rather than in a timer, so a restart does not lose or double it.
 *
 * Inputs:
 *   pool - Database pool.
 *   chain - Which vault is being observed.
 *   nowMs - Current unix milliseconds.
 *
 * Returns:
 *   created - False when this interval's job was already queued.
 *
 * Errors:
 *   None specific. A driver failure propagates unchanged.
 */
export async function enqueueObservation(
  pool: Pool,
  chain: ChainConfig,
  nowMs: number,
): Promise<{ jobId: string; created: boolean }> {
  const bucket = Math.floor(nowMs / OBSERVE_INTERVAL_MS);
  return enqueueJob(pool, {
    kind: JobKind.OBSERVE_ORDER,
    dedupeKey: `observe:${chain.chainId}:${chain.vaultAddress}:${bucket}`,
    // Reading a range is safe to retry, so a transient relay failure should not
    // burn through an attempt budget sized for a payout.
    maxAttempts: 3,
  });
}

/**
 * How often a reconciliation job is queued for every order still PAYING or
 * RECONCILING, in milliseconds.
 *
 * Checking Cashfree's status is polling for the same reason observation is:
 * nothing pushes a status change here, so a scheduler has to ask.
 */
export const RECONCILE_INTERVAL_MS = 10_000;

/**
 * Queues one reconciliation job for every order currently PAYING or
 * RECONCILING, for the current interval, if none is queued yet.
 *
 * PAYING is included, not only RECONCILING: a fresh order may not show as
 * RECONCILING in this projection yet if the observer has not applied its
 * ReconciliationStarted, and this tick is what notices it needs checking at
 * all, the same reason enqueueObservation does this for OBSERVE_ORDER.
 *
 * Inputs:
 *   pool - Database pool.
 *   nowMs - Current unix milliseconds.
 *
 * Returns:
 *   enqueued - How many jobs this call actually created.
 *
 * Errors:
 *   None specific. A driver failure propagates unchanged.
 */
export async function enqueueReconciliationTick(
  pool: Pool,
  nowMs: number,
): Promise<{ enqueued: number }> {
  const bucket = Math.floor(nowMs / RECONCILE_INTERVAL_MS);
  const [paying, reconciling] = await Promise.all([
    listOrderAttemptsByState(pool, OrderState.PAYING),
    listOrderAttemptsByState(pool, OrderState.RECONCILING),
  ]);
  let enqueued = 0;
  const assigned = await pool.query<{ order_id: Bytes32; attempt: string }>(
    `SELECT o.order_id, o.attempt::text FROM orders o
       WHERE o.state = 'ASSIGNED' AND EXISTS (
         SELECT 1 FROM quotes q WHERE q.order_id = o.order_id AND q.attempt_number = o.attempt
       )`,
  );
  for (const { order_id: orderId, attempt: attemptText } of assigned.rows) {
    const attempt = BigInt(attemptText);
    const { created } = await enqueueJob(pool, {
      kind: JobKind.START_PAYOUT, dedupeKey: `start-payout:${orderId}:${attempt}`,
      orderId, attemptNumber: attempt,
    });
    if (created) enqueued += 1;
  }
  for (const { orderId, attempt } of [...paying, ...reconciling]) {
    const { created } = await enqueueJob(pool, {
      kind: JobKind.RECONCILE_ATTEMPT,
      dedupeKey: `reconcile-tick:${orderId}:${attempt.toString()}:${bucket}`,
      orderId,
      attemptNumber: attempt,
      maxAttempts: 3,
    });
    if (created) enqueued += 1;
  }
  return { enqueued };
}

/** How often a publish job is queued, in milliseconds. */
export const PUBLISH_INTERVAL_MS = 5_000;

/**
 * Queues pending HCS receipts with their own stable effect identity.
 *
 * Inputs:
 *   pool - PostgreSQL pool.
 *
 * Returns: Number of newly scheduled jobs.
 *
 * Errors:
 *   DatabaseError - The outbox or queue could not be read.
 */
export async function enqueuePublish(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ receipt_id: string }>(
    `SELECT receipt_id FROM outbox o
      WHERE topic = 'hcs' AND state = 'PENDING'
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'publish:' || o.receipt_id)
      ORDER BY outbox_id LIMIT 20`,
  );
  const jobs = await Promise.all(rows.map(({ receipt_id }) =>
    enqueueJob(pool, { kind: JobKind.PUBLISH_RECEIPT, dedupeKey: `publish:${receipt_id}`, maxAttempts: 1 }),
  ));
  return jobs.filter((job) => job.created).length;
}
