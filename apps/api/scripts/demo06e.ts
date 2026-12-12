import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { PrivateKey } from "@hiero-ledger/sdk";
import { createPublicClient, createWalletClient, encodeFunctionData, hashTypedData, http, keccak256, parseAbi, parseTransaction,
  parseUnits, recoverTransactionAddress, type Hex, type TransactionSerialized } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashQuote, parseAddress, parseBytes32, type Bytes32, type PayoutIntent } from "@payblo/shared";
import { loadChainConfig, loadPayoutConfig, loadPersistenceConfig } from "../src/config.ts";
import { checkSchemaCurrent, createPool, runMigrations } from "../src/db.ts";
import { observeRange, peekCursor } from "../src/chain/observer.ts";
import { readReceipt, enqueueReceipt } from "../src/chain/outbox.ts";
import { readSettlerBond } from "../src/chain/vault.ts";
import { buildHandlers, enqueuePublish, enqueueReconciliationTick } from "../src/handlers.ts";
import { createIntent } from "../src/intents.ts";
import { loadJevConfig } from "../src/intelligence/jev.ts";
import { auditEventFromAuction, hederaTopicTransport, HCS_OUTBOX_TOPIC, loadHcsConfig, serializeAuditEvent } from "../src/integrations/hcs.ts";
import { adoptRapydSandboxAuction, discoverAgents, loadSettlerKeys, quoteAuthorizer, runLiveAuction, sepoliaCall,
  type LiveAuctionDeps } from "../src/market/live.ts";
import { rapydMerchantReference, rapydProfileHash } from "../src/market/rapyd-policy.ts";
import { RAPYD_DEMO_MAX_USDC, RAPYD_DEMO_MODEL_USD_CENTS, RAPYD_DEMO_PAISE, RAPYD_DEMO_USDC_FLOOR_E8, rapydDemoTypedData,
  verifyRapydDemoApproval, type RapydDemoApproval, type RapydDemoConsent } from "../src/market/rapyd-sandbox.ts";
import { buildRapydSandboxAutoBody, createRapydClient, createRapydSandboxAutoClient, rapydRequestDigest } from "../src/providers/rapyd.ts";
import { providerRefHashFor } from "../src/providers/payout.ts";
import { JobKind } from "../src/jobs.ts";
import { runOnce, type JobHandler } from "../src/worker.ts";

const SCHEMA = "payblo_demo06e";
const OWNER = "0x8eb15d381f8559b91b0b9b4d2fee9ea68d3588b6";
const VAULT = "0x43977fce30ea1084557f5ddf780fc23327dc59f7";
const ABI = parseAbi([
  "function createAndLockOrder((bytes32 intentId,address owner,bytes32 recipientCommitment,address settlementAsset,uint256 maxDebitUsdc,uint256 maxFeeUsdc,uint256 minInrPaise,uint8 riskPreference,uint256 deadline) intent) returns (bytes32)",
  "function coordinator() view returns(address)", "function attestor() view returns(address)",
  "function availableBalance(address) view returns(uint256)", "function lockedBalance(address) view returns(uint256)",
]);
const chain = loadChainConfig();
const persistence = loadPersistenceConfig();
const payout = loadPayoutConfig();
const url = new URL(persistence.databaseUrl);
if (!chain || chain.chainId !== 296n || chain.vaultAddress !== VAULT || chain.rpcUrl !== "https://testnet.hashio.io/api" ||
    !payout || payout.provider !== "rapyd" || url.hostname !== "127.0.0.1" || url.pathname !== "/payblo_demo02c" ||
    !["PAYOUT_EXECUTION_ENABLED", "TREASURY_EXECUTION_ENABLED", "HCS_PUBLISH_ENABLED"].every(name => process.env[name] === "false")) {
  throw new Error("DEMO-06E requires the existing isolated Hedera testnet, sandbox and local database settings");
}
const chainConfig = chain;
const rapyd = payout.rapyd;
const roles = payout;
const chainClient = createPublicClient({ transport: http(chain.rpcUrl, { timeout: 12_000, retryCount: 1 }), cacheTime: 0 });
const coordinator = privateKeyToAccount(payout.coordinatorPrivateKey);
const attestor = privateKeyToAccount(payout.attestorPrivateKey);
const pool = createPool(persistence.databaseUrl, 8, SCHEMA);
const registry = parseAddress(process.env.REGISTRY_ADDRESS ?? "");
const caller = [...persistence.callersByTokenDigest.values()].find(item => item.ownerAddress === OWNER);
if (!caller) throw new Error("The designated customer is unavailable");
const customer = caller;
const recipient = "rapyd:" + rapyd.beneficiaryId;
const readAdapter = createRapydClient(rapyd, pool);
const ens = sepoliaCall(process.env.SEPOLIA_RPC_URL ?? "");
const out = "evidence/demo06e";

/**
 * Returns the UTC timestamp for quote pricing and deadline checks.
 * Inputs: None. Returns: Epoch seconds. Errors: None.
 */
function now(): bigint { return BigInt(Math.floor(Date.now() / 1000)); }

/**
 * Writes a private, single-use approval or evidence file with exact signed integers.
 * Inputs: name - Evidence file label. value - JSON-ready evidence. tagged - Preserve integer types on read.
 * Returns: Nothing. Errors: File exists or is unavailable.
 */
function save(name: string, value: unknown, tagged = false): void {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const file = openSync(out + "/" + name + ".json", "wx", 0o600);
  try {
    writeFileSync(file, JSON.stringify(value, (_, value: unknown) => typeof value === "bigint"
      ? (tagged ? { integer: value.toString() } : value.toString()) : value, 2) + "\n");
    fsyncSync(file);
  } finally { closeSync(file); }
  const dir = openSync(out, "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

/**
 * Reads the approved public USDC/USD spot reference.
 * Inputs: None. Returns: Bid, ask and observation timestamp in epoch seconds. Errors: Missing or invalid public quote.
 */
async function readUsd() {
  const observedAt = Number(now());
  const response = await fetch("https://api.kraken.com/0/public/Ticker?pair=USDCUSD", { redirect: "error", signal: AbortSignal.timeout(6_000) });
  const data = await response.json() as { error: string[]; result: Record<string, { b: string[]; a: string[] }> };
  const ticker = Object.values(data.result ?? {})[0];
  if (!response.ok || data.error?.length || !ticker?.a[0] || !ticker.b[0]) throw new Error("Independent USDC/USD quote unavailable");
  const bidE8 = parseUnits(ticker.b[0], 8);
  const askE8 = parseUnits(ticker.a[0], 8);
  if (bidE8 < RAPYD_DEMO_USDC_FLOOR_E8 || askE8 > 103_000_000n || askE8 < bidE8) throw new Error("Independent USDC/USD quote is outside the reviewed range");
  return { bidE8, askE8, observedAt };
}

/**
 * Reads all three agents through the same live ENS and registry path the worker uses.
 * Inputs: time - Epoch seconds. Returns: Agent identities and collateral. Errors: Resolver failure.
 */
function discover(time: bigint) {
  return discoverAgents({ call: ens, client: chainClient, registry, now: time });
}

/**
 * Advances the isolated observer through verified testnet logs without starting financial jobs.
 * Inputs: None. Returns: Cursor and sampled head. Errors: Invalid chain or unresolved event.
 */
async function catchUp() {
  const head = await chainClient.getBlockNumber();
  const target = head - chainConfig.confirmations;
  let cursor = await peekCursor(pool, chainConfig.chainId, chainConfig.vaultAddress);
  if (!cursor) throw new Error("Isolated cursor has no verified historical checkpoint");
  while (cursor.lastScannedBlock < target) {
    const range = await observeRange(pool, chainClient, 296n, chainConfig.vaultAddress, chainConfig.startBlock, target);
    if (range.unresolved > 0 || range.toBlock <= cursor.lastScannedBlock) throw new Error("Observer encountered unresolved history");
    cursor = { ...cursor, lastScannedBlock: range.toBlock };
  }
  return { head, cursor: cursor.lastScannedBlock };
}

/**
 * Migrates and seeds an empty isolated worker from the existing observed testnet checkpoint.
 * Inputs: None. Returns: Migration and observer evidence. Errors: Unresolved state, job or migration failure.
 */
async function prepareSchema() {
  const source = createPool(persistence.databaseUrl, 2);
  try {
    const counts = (await source.query("SELECT (SELECT count(*) FROM jobs WHERE state IN ('PENDING','CLAIMED','NEEDS_RECONCILIATION'))::int AS jobs, " +
      "(SELECT count(*) FROM orders)::int AS orders, (SELECT count(*) FROM unresolved_observations)::int AS unresolved")).rows[0];
    if (counts.jobs !== 0 || counts.orders !== 0 || counts.unresolved !== 0) throw new Error("Existing observer is not a clean seed");
    const previous = await peekCursor(source, 296n, VAULT);
    if (!previous) throw new Error("Existing observer has no checkpoint");
    const appliedSource = await runMigrations(source);
    await source.query("CREATE SCHEMA IF NOT EXISTS payblo_demo06e");
    const applied = await runMigrations(pool);
    await pool.query("INSERT INTO chain_cursors (chain_id,vault_address,last_scanned_block) VALUES (296,$1,$2) ON CONFLICT DO NOTHING",
      [VAULT, previous.lastScannedBlock.toString()]);
    const states = (await pool.query("SELECT (SELECT count(*) FROM jobs)::int AS jobs,(SELECT count(*) FROM orders)::int AS orders")).rows[0];
    if (states.orders !== 0 || states.jobs !== 0) throw new Error("The one-use worker scope has prior activity");
    return { appliedSource, applied, ...(await catchUp()), schema: await checkSchemaCurrent(pool) };
  } finally { await source.end(); }
}

/**
 * Encodes and simulates the customer call so quote signatures can bind the prospective order before a broadcast.
 * Inputs: intent - Exact persisted but unsigned customer authorization. Returns: Approved transaction data and predicted order ID.
 * Errors: Customer or relay rejects the lock simulation.
 */
async function simulateLock(intent: PayoutIntent) {
  const args = [{ ...intent, riskPreference: 1 }] as const;
  const transaction = { chainId: 296, from: OWNER as Hex, to: VAULT as Hex, value: 0n,
    data: encodeFunctionData({ abi: ABI, functionName: "createAndLockOrder", args }) };
  const simulated = await chainClient.simulateContract({ address: transaction.to, account: transaction.from,
    abi: ABI, functionName: "createAndLockOrder", args });
  return { orderId: simulated.result, transaction };
}

/**
 * Prices the provider indication against the independent USD reference for the approved fixed recipient amount.
 * Inputs: orderId - Predicted or observed order. Returns: Fresh provider quote and market evidence. Errors: Insufficient pricing evidence.
 */
async function readMarket(orderId: Bytes32) {
  const transferId = rapydMerchantReference(VAULT, orderId);
  const transfer = { transferId, recipient, payout: { currency: "INR" as const, minor: RAPYD_DEMO_PAISE } };
  const [reference, quote] = await Promise.all([readUsd(), readAdapter.quoteTransfer!(transfer)]);
  if (quote.senderAmount?.currency !== "USD" || quote.senderAmount.minor > RAPYD_DEMO_MODEL_USD_CENTS) {
    throw new Error("The fresh Rapyd indication is outside the modeled budget");
  }
  const observedAt = Math.min(reference.observedAt, quote.observedAt);
  return { transfer, quote, reference, fx: { observedAt: BigInt(observedAt), maxAgeSeconds: 60n,
    paiseNumerator: RAPYD_DEMO_PAISE, usdcDenominator: (quote.senderAmount.minor * 10n ** 12n) / reference.bidE8 } };
}

/**
 * Proves live coordinator, attestor and customer balance before approving the lock.
 * Inputs: None. Returns: Addresses and balances. Errors: Account or scope mismatch.
 */
async function checkVaultScope() {
  const [id, liveCoordinator, liveAttestor, available, locked] = await Promise.all([
    chainClient.getChainId(), chainClient.readContract({ address: VAULT, abi: ABI, functionName: "coordinator" }),
    chainClient.readContract({ address: VAULT, abi: ABI, functionName: "attestor" }),
    chainClient.readContract({ address: VAULT, abi: ABI, functionName: "availableBalance", args: [OWNER] }),
    chainClient.readContract({ address: VAULT, abi: ABI, functionName: "lockedBalance", args: [OWNER] }),
  ]);
  if (id !== 296 || parseAddress(liveCoordinator) !== parseAddress(coordinator.address) ||
      parseAddress(liveAttestor) !== parseAddress(attestor.address) || coordinator.address === attestor.address ||
      available !== RAPYD_DEMO_MAX_USDC || locked !== 0n) throw new Error("Live customer balance or vault roles differ from the approved demonstration");
  return { available, locked, coordinator: liveCoordinator, attestor: liveAttestor };
}

/**
 * Drafts one immutable unsigned approval and runs the same live signed auction without storing a decision or broadcasting.
 * Inputs: None. Returns: Nothing. Errors: Unsafe funds, scope, insufficent agents or unavailable auction.
 */
async function prepare() {
  const observer = await prepareSchema();
  const balances = await checkVaultScope();
  const time = now();
  const { record } = await createIntent(pool, persistence, customer, {
    idempotencyKey: "demo06e-" + time, recipient, settlementAsset: chainConfig.settlementToken,
    maxDebitUsdc: RAPYD_DEMO_MAX_USDC.toString(), maxFeeUsdc: "250000", minInrPaise: RAPYD_DEMO_PAISE.toString(),
    riskPreference: "BALANCED", deadlineSeconds: (time + 1800n).toString(),
  }, time);
  const intent: PayoutIntent = { intentId: record.intentId, owner: record.ownerAddress, recipientCommitment: record.recipientCommitment,
    settlementAsset: record.settlementAsset, maxDebitUsdc: record.maxDebitUsdc, maxFeeUsdc: record.maxFeeUsdc,
    minInrPaise: record.minInrPaise, riskPreference: record.riskPreference, deadline: record.deadlineSeconds };
  const simulated = await simulateLock(intent);
  const [gas, gasPrice, nonce] = await Promise.all([
    chainClient.estimateGas({ account: simulated.transaction.from, to: simulated.transaction.to,
      data: simulated.transaction.data, value: 0n }),
    chainClient.getGasPrice(),
    chainClient.getTransactionCount({ address: OWNER, blockTag: "pending" }),
  ]);
  const [market, agents] = await Promise.all([readMarket(simulated.orderId), discover(now())]);
  await readAdapter.validateRecipient?.(market.transfer);
  if (agents.length !== 3 || agents.some(agent => agent.reasons.length !== 0 || agent.account === null)) {
    throw new Error("Three agents must pass live ENS and collateral preflight");
  }
  const jev = loadJevConfig({ ...process.env, JEV_ENABLED: "true" });
  const deps: LiveAuctionDeps = { pool, client: chainClient, chainId: 296n, vaultAddress: VAULT,
    settlementToken: chainConfig.settlementToken, registry, maxDailyDebitUsdc: persistence.maxDailyDebitUsdc, fx: null,
    readFx: async () => market.fx, discover, ensCall: ens, signers: loadSettlerKeys(), jev: { config: jev } };
  const result = await runLiveAuction(deps, simulated.orderId, now(), { intent, ownerId: customer.ownerId,
    assertSimulatedLock: async () => {
      if ((await simulateLock(intent)).orderId !== simulated.orderId) throw new Error("Predicted vault order changed");
    } });
  const decision = result.decision;
  const selected = decision?.rank.eligible.find(item => item.offer.candidateId === decision.selectedCandidateId)?.offer.signed;
  if (!decision || !selected || decision.rank.eligible.length !== 3 || decision.liveAdmission !== "VERIFIED") {
    throw new Error("Fresh auction did not produce three eligible signed quotes");
  }
  const body = buildRapydSandboxAutoBody(rapyd, market.transfer);
  const quote = selected.quote;
  const consent: RapydDemoConsent = { intentId: intent.intentId, orderId: quote.orderId, attempt: 1n, customer: intent.owner,
    operator: parseAddress(coordinator.address), quoteDigest: hashQuote({ chainId: 296n, verifyingContract: VAULT }, quote),
    auctionDecisionId: parseBytes32(decision.decisionId), providerProfileHash: rapydProfileHash(rapyd.method, rapyd.beneficiaryId, rapyd.senderId, rapyd.walletId),
    providerRequestSha256: rapydRequestDigest(body) as Hex, providerRefHash: providerRefHashFor("rapyd", market.transfer.transferId),
    recipientPaise: RAPYD_DEMO_PAISE, customerDebitUsdc: quote.principalUsdc + quote.feeUsdc, maxCustomerDebitUsdc: intent.maxDebitUsdc,
    modeledProviderBudgetUsdCents: RAPYD_DEMO_MODEL_USD_CENTS, usdcUsdFloorE8: RAPYD_DEMO_USDC_FLOOR_E8,
    providerDebitCeilingUnverified: true, operatorAcceptsSimulatedCostExposure: true, allowSandboxCompletion: true,
    issuedAt: time, expiry: quote.expiry < time + 900n ? quote.expiry : time + 900n };
  const name = "package-" + time.toString();
  save(name, { version: 1, balances, observer, intent, transaction: simulated.transaction, gas, gasPrice, nonce, decision, selected, consent,
    reference: market.reference, indicative: market.quote, merchantReference: market.transfer.transferId,
    agents, jevRequired: true, liveJevObserved: decision.returnedModel !== null }, true);
  save(name + "-wallet", { transaction: simulated.transaction, expectedGas: gas, gasPrice, expectedNonce: nonce,
    typedData: rapydDemoTypedData(VAULT, consent),
    digest: hashTypedData(rapydDemoTypedData(VAULT, consent)), needsJev: decision.returnedModel === null });
  console.log(JSON.stringify({ approvalPackage: out + "/" + name + ".json", customerWallet: out + "/" + name + "-wallet.json",
    orderId: quote.orderId, settler: quote.settler, merchantReference: market.transfer.transferId, debitUsdc: consent.customerDebitUsdc.toString(),
    model: decision.returnedModel, candidateCount: decision.rank.eligible.length }, null, 2));
}

/**
 * Executes the exact signed package with the ordinary scoped queue, observer and settlement handlers.
 * Inputs: packageFile - Prepared package. signatureFile - Customer, operator and wallet authorization.
 * Returns: Verified outcome evidence when the worker settles. Errors: Approval mismatch or unverified result.
 */
async function execute(packageFile: string, signatureFile: string) {
  const data = JSON.parse(readFileSync(packageFile, "utf8"), (_, value: unknown) =>
    value && typeof value === "object" && "integer" in value && Object.keys(value).length === 1 ? BigInt(String(value.integer)) : value);
  const signatures = JSON.parse(readFileSync(signatureFile, "utf8"));
  const { intent, selected, consent, decision } = data as { intent: PayoutIntent; selected: RapydDemoApproval["selected"];
    consent: RapydDemoConsent; decision: NonNullable<Awaited<ReturnType<typeof runLiveAuction>>["decision"]> };
  const approval: RapydDemoApproval = { vault: VAULT, intent, selected, consent,
    customerSignature: signatures.customerSignature, operatorSignature: signatures.operatorSignature };
  const orderId = parseAddress(intent.owner) === OWNER ? consent.orderId : null;
  if (!orderId || !data.liveJevObserved || !decision.returnedModel || consent.auctionDecisionId !== decision.decisionId ||
      selected.quote.orderId !== orderId) throw new Error("Approved package must include a fresh live JEV-evaluated auction");
  const raw = signatures.customerSignedTransaction as TransactionSerialized | undefined;
  if (Boolean(raw) === Boolean(signatures.customerTransactionHash)) throw new Error("Supply one authorized customer wallet transaction");
  const transfer = { transferId: rapydMerchantReference(VAULT, orderId), recipient,
    payout: { currency: "INR" as const, minor: RAPYD_DEMO_PAISE } };
  if (!/^0x[0-9a-f]{64}$/.test(orderId)) throw new Error("Approved order id is malformed");
  const active = (await pool.query("SELECT count(*)::int AS n FROM orders WHERE order_id<>$1", [orderId])).rows[0].n;
  if (active !== 0) throw new Error("Isolated database includes a different activated order");
  const simDigest = rapydRequestDigest(buildRapydSandboxAutoBody(rapyd, transfer));
  const { digest } = await verifyRapydDemoApproval(approval, parseAddress(coordinator.address),
    rapydProfileHash(rapyd.method, rapyd.beneficiaryId, rapyd.senderId, rapyd.walletId), simDigest, raw ? now() : consent.issuedAt);
  const hcs = loadHcsConfig();
  if (hcs.network !== "testnet" || hcs.topicId !== "0.0.11820554") throw new Error("HCS is outside the approved topic");
  const adapter = await createRapydSandboxAutoClient(rapyd, pool, chainClient, approval, readUsd);
  const deps: LiveAuctionDeps = { pool, client: chainClient, chainId: 296n, vaultAddress: VAULT,
    settlementToken: chainConfig.settlementToken, registry, maxDailyDebitUsdc: persistence.maxDailyDebitUsdc,
    fx: null, discover, ensCall: ens, signers: loadSettlerKeys() };
  const standard = quoteAuthorizer({ ...deps, readRate: async () => { await readMarket(orderId); } });
  /** Checks the exact selected quote and reruns fresh ENS, risk and debit admission. Inputs: quote - Signed winner. Returns: Eligibility. Errors: Read failure. */
  const authorizeQuote: typeof standard = async quote => now() + 10n < consent.expiry &&
    hashQuote({ chainId: 296n, verifyingContract: VAULT }, quote) === consent.quoteDigest && await standard(quote);
  let lockHash: Hex;
  if (raw) {
    const parsed = parseTransaction(raw);
    const fresh = await simulateLock(intent);
    await Promise.all([checkVaultScope(), readMarket(orderId), readAdapter.validateRecipient?.(transfer)]);
    if (fresh.orderId !== orderId || parsed.chainId !== 296 || parsed.data !== fresh.transaction.data ||
        parseAddress(parsed.to ?? "") !== VAULT || (parsed.value ?? 0n) !== 0n ||
        parseAddress(await recoverTransactionAddress({ serializedTransaction: raw })) !== OWNER) throw new Error("Signed customer lock bytes differ from the approved transaction");
    lockHash = keccak256(raw);
    save("fence-customer-lock-" + orderId, { lockHash, orderId, digest });
    await chainClient.sendRawTransaction({ serializedTransaction: raw });
  } else {
    lockHash = signatures.customerTransactionHash as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(lockHash ?? "")) throw new Error("An approved customer wallet transaction signature or observed hash is required");
    const observed = await chainClient.getTransaction({ hash: lockHash });
    const expected = encodeFunctionData({ abi: ABI, functionName: "createAndLockOrder", args: [{ ...intent, riskPreference: 1 }] });
    if (parseAddress(observed.from) !== OWNER || parseAddress(observed.to ?? "") !== VAULT ||
        observed.input !== expected || observed.value !== 0n) throw new Error("Observed customer wallet transaction does not match the approved call");
  }
  const lock = await chainClient.waitForTransactionReceipt({ hash: lockHash });
  if (lock.status !== "success") throw new Error("Customer lock failed");
  const minedLock = await chainClient.getBlock({ blockNumber: lock.blockNumber });
  if (minedLock.timestamp < consent.issuedAt || minedLock.timestamp >= consent.expiry) {
    throw new Error("Customer lock is outside the signed authorization window");
  }
  const wallet = createWalletClient({ account: coordinator, transport: http(chainConfig.rpcUrl, { retryCount: 0 }) });
  const handlers = buildHandlers({ client: chainClient, config: chainConfig }, {
    walletClient: wallet, publicClient: chainClient, attestorPrivateKey: roles.attestorPrivateKey,
    attestorAddress: parseAddress(attestor.address), payoutClient: adapter, chainId: 296n, vaultAddress: VAULT, authorizeQuote,
  }, null, { config: hcs, transport: hederaTopicTransport({
    accountId: process.env.COORDINATOR_HEDERA_ACCOUNT_ID ?? "",
    privateKey: PrivateKey.fromStringECDSA(roles.coordinatorPrivateKey.slice(2)).toStringDer(),
  }) });
  const scoped: Record<string, JobHandler> = {};
  for (const [kind, handler] of Object.entries(handlers)) {
    /** Refuses jobs outside this approval. Inputs: job, context - Leased worker job. Returns: Nothing. Errors: Scope or handler failure. */
    scoped[kind] = async (job, context) => {
      if ((job.orderId !== orderId && (kind !== JobKind.PUBLISH_RECEIPT || job.orderId !== null)) ||
          (job.attemptNumber !== null && job.attemptNumber !== 1n)) throw new Error("Worker scope is limited to the approved order");
      if (kind === JobKind.PUBLISH_RECEIPT) {
        const receipt = await readReceipt(pool, job.dedupeKey.slice("publish:".length) as Bytes32);
        if ((receipt?.payload as { orderId?: string } | undefined)?.orderId !== orderId) throw new Error("HCS event names another order");
      }
      await handler(job, context);
    };
  }
  const started = Date.now();
  let adopted = false;
  for (let turn = 0; turn < 150; turn++) {
    await catchUp();
    const row = (await pool.query("SELECT state FROM orders WHERE order_id=$1 AND intent_id=$2", [orderId, intent.intentId])).rows[0];
    if (row?.state === "LOCKED" && !adopted) {
      await adoptRapydSandboxAuction(deps, intent, consent, decision, now());
      adopted = true;
      const winner = (await discover(now())).find(agent => agent.account === parseAddress(selected.quote.settler));
      if (!winner) throw new Error("Cannot bind the HCS receipt to the admitted agent");
      const event = auditEventFromAuction(decision, winner.ensNamehash, "PASSED");
      const { eventId } = serializeAuditEvent(event);
      await enqueueReceipt(pool, HCS_OUTBOX_TOPIC, eventId, event);

    }
    await enqueueReconciliationTick(pool, Date.now());
    if (row?.state === "SETTLED") await enqueuePublish(pool);
    for (let work = 0; work < 5; work++) {
      const tick = await runOnce({ pool, config: persistence, handlers: scoped, workerId: "demo06e" });
      if (tick.outcome === "idle") break;
      if (tick.outcome === "failed") {
        console.log(JSON.stringify(tick));
        throw new Error("A scoped worker effect needs reconciliation before another effect is allowed");
      }
    }
    if (row?.state === "SETTLED") {
      const receipts = (await pool.query("SELECT tx_hash,kind,observed_at FROM chain_receipts WHERE order_id=$1 ORDER BY observed_at,log_index", [orderId])).rows;
      const published = (await pool.query("SELECT published_ref,state,receipt_id FROM outbox WHERE payload->>'orderId'=$1", [orderId])).rows;
      const vendor = (await pool.query("SELECT payout_id,create_evidence FROM rapyd_payouts WHERE merchant_reference=$1", [transfer.transferId])).rows[0];
      const [available, locked, collateral] = await Promise.all([
        chainClient.readContract({ address: VAULT, abi: ABI, functionName: "availableBalance", args: [OWNER] }),
        chainClient.readContract({ address: VAULT, abi: ABI, functionName: "lockedBalance", args: [OWNER] }),
        readSettlerBond(chainClient, registry, selected.quote.settler),
      ]);
      if (published.length < 2 || published.some(row => row.state === "PENDING")) { await delay(2000); continue; }
      const mirror = await fetch("https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11820554/messages?limit=100&order=desc",
        { redirect: "error", signal: AbortSignal.timeout(8_000) });
      const messages = await mirror.json() as { messages?: { message: string; sequence_number: number; consensus_timestamp: string }[] };
      const hcsReceipts = (messages.messages ?? []).flatMap(row => {
        const body = JSON.parse(Buffer.from(row.message, "base64").toString("utf8"));
        return body.orderId === orderId && published.some(item => item.receipt_id === body.eventId) ?
          [{ sequenceNumber: row.sequence_number, consensusTimestamp: row.consensus_timestamp, eventType: body.eventType, eventId: body.eventId }] : [];
      });
      const hcsFailed = published.some(row => row.state === "FAILED");
      if (!hcsFailed && hcsReceipts.length < 2) { await delay(2000); continue; }
      const txs = await Promise.all([...new Set<Hex>(receipts.map(row => row.tx_hash as Hex))].map(async hash => {
        const receipt = await chainClient.getTransactionReceipt({ hash });
        const block = await chainClient.getBlock({ blockNumber: receipt.blockNumber });
        return { hash, blockNumber: receipt.blockNumber, timestamp: block.timestamp, status: receipt.status,
          feeWeibar: receipt.gasUsed * receipt.effectiveGasPrice, from: receipt.from };
      }));
      const terminalHash = receipts.find(row => row.kind === "Settled")?.tx_hash;
      const lockTime = txs.find(tx => tx.hash === lockHash)?.timestamp;
      const settledTime = txs.find(tx => tx.hash === terminalHash)?.timestamp;
      const actualDebit = (await pool.query("SELECT debit_usdc FROM attempt_outcomes WHERE order_id=$1 AND attempt_number=1 AND status='SUCCESS'",
        [orderId])).rows[0]?.debit_usdc;
      if (actualDebit !== consent.customerDebitUsdc.toString() || available !== intent.maxDebitUsdc - consent.customerDebitUsdc ||
          locked !== 0n) throw new Error("Independent settlement accounting differs from the signed charge");
      save("result-" + orderId, { orderId, lockHash, receipts, txs, published, hcsReceipts, vendor, available, locked, collateral,
        initialAvailableUsdc: RAPYD_DEMO_MAX_USDC, signedReimbursementUsdc: consent.customerDebitUsdc,
        reservedCollateralUsdc: selected.quote.principalUsdc, customerDebitUsdc: actualDebit,
        refundUsdc: intent.maxDebitUsdc - consent.customerDebitUsdc, selectedAgent: selected.quote.settler,
        actualAgentOperatingExpenseUsdc: null, actualAgentMarginUsdc: null,
        settlementLatencySeconds: lockTime === undefined || settledTime === undefined ? null : settledTime - lockTime,
        workerLatencyMs: Date.now() - started });
      if (hcsFailed) throw new Error("Settlement verified and recorded, HCS publication requires independent reconciliation");
      return;
    }
    await delay(2_000);
  }
  throw new Error("Worker did not independently verify settlement in its bounded monitor window. Reconcile existing fences.");
}

try {
  if (process.argv[2] === "prepare") await prepare();
  else if (process.argv[2] === "execute" && process.argv[3] && process.argv[4]) {
    const session = await pool.connect();
    try {
      if (!(await session.query("SELECT pg_try_advisory_lock(2960605) AS acquired")).rows[0].acquired) throw new Error("The isolated worker is already running");
      await execute(process.argv[3], process.argv[4]);
    } finally { session.release(true); }
  } else throw new Error("Expected prepare or execute with a package and signature file");
} finally { await pool.end(); }
