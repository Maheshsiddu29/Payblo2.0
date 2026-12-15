import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { ProviderStatus, hashQuote, recipientCommitment, type Bytes32, type PayoutIntent, type Quote } from "@payblo/shared";
import { keccak256, toBytes, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  RAPYD_SANDBOX_ORIGIN, hashRapydExposure, hashRapydCommitment, hashRapydConfirmation, rapydProfileHash,
  type RapydCommitment, type RapydExposure, type RapydPolicyInput, type RapydPolicySource,
} from "../src/market/rapyd-policy.ts";
import { payoutExecutionHeld } from "../src/config.ts";
import { createPool, runMigrations } from "../src/db.ts";
import { recordFeeSplit, recordRapydCostConfig, type RapydCostConfig, type RapydReview } from "../src/market/rapyd-review.ts";
import { recordQuote } from "../src/quotes.ts";
import { payoutReference } from "../src/handlers.ts";
import {
  buildRapydPayoutBody, createRapydClient, discoverRapydMethods, loadRapydConfig, planRapydAutomaticFx,
  rapydFrozenTermsHash, rapydRequestDigest, rapydWebhookEvent, submitRapydAutomaticFx, verifyRapydWebhook,
  checkRapydWebhook, rapydWebhookHeaderShape, rapydWebhookRecognition,
} from "../src/providers/rapyd.ts";
import { CURRENCY_DECIMALS, payoutCapabilities } from "../src/providers/payout.ts";

const ENV = {
  RAPYD_ACCESS_KEY: "sandbox-access-test",
  RAPYD_SECRET_KEY: "sandbox-secret-test",
  RAPYD_SENDER_COUNTRY: "US",
  RAPYD_SENDER_CURRENCY: "USD",
  RAPYD_PAYOUT_METHOD: "in_test_fixture_bank",
  RAPYD_SENDER_ID: "sender_" + "a".repeat(32),
  RAPYD_BENEFICIARY_ID: "beneficiary_" + "b".repeat(32),
  RAPYD_WALLET_ID: "ewallet_" + "e".repeat(32),
  RAPYD_WEBHOOK_URL: "https://sandbox.example.test/webhooks/payout",
};
const ORDER = ("0x" + "2".repeat(64)) as `0x${string}`;
const VAULT = ("0x" + "1".repeat(40)) as `0x${string}`;
const REF = payoutReference(296n, VAULT, ORDER, 1n, "rapyd");
const APPROVAL_ENV = { ...ENV, RAPYD_FX_APPROVED_REFERENCE: REF.transferId,
  RAPYD_FX_APPROVED_INR_PAISE: "10000", RAPYD_FX_MAX_DEBIT_USD_CENTS: "150",
  RAPYD_FX_MAX_FEE_USD_CENTS: "2", RAPYD_FX_MAX_MOVE_BPS: "50", RAPYD_FX_PROVIDER_TTL_SECONDS: "60" };
const CONFIG = loadRapydConfig(APPROVAL_ENV);
const TRANSFER = { transferId: REF.transferId, amountInrPaise: 10000n, recipient: "rapyd:" + CONFIG.beneficiaryId };
const ID = "payout_" + "d".repeat(32);
const CUSTOMER = privateKeyToAccount(generatePrivateKey());
const SETTLER = privateKeyToAccount(generatePrivateKey());
const APPROVER = privateKeyToAccount(generatePrivateKey());
const INTENT = ("0x" + "3".repeat(64)) as Hex;
const ASSET = ("0x" + "4".repeat(40)) as Hex;
const SALT = ("0x" + "5".repeat(64)) as Hex;
const RECIPIENT = recipientCommitment(INTENT, TRANSFER.recipient, SALT);
const DOCUMENT = ("0x" + "6".repeat(64)) as Hex;
const PROFILE = rapydProfileHash(CONFIG.method, CONFIG.beneficiaryId, CONFIG.senderId, CONFIG.walletId);
const DRAFT_REQUEST_HASH = rapydRequestDigest(buildRapydPayoutBody(CONFIG, TRANSFER)) as Hex;

/**
 * Creates a minimal one-shot persistence fixture and an injectable, signed Rapyd sandbox transport.
 * Inputs: database - Optional persistent adapter store. afterCreationFence - Optional mock clock hook.
 * Returns: Provider client, request trace and fixture controls. Errors: Fixture assertion failures.
 */
function fixture(database?: Pool, afterCreationFence?: () => void) {
  const now = () => Math.floor(Date.now() / 1000);
  const state = { posts: 0, confirms: 0, reserved: false, timeout: false, confirmTimeout: false,
    duplicate: false, noResults: false, proposalNotRetrievable: false, requiredBeneficiaryField: "account_number",
    paidAmount: 0 as unknown, status: "Confirmation", paidAt: null as string | null, walletUsd: "100.00",
    principalUsdc: 1_500_000n, providerDebitUsdCents: 150n, unknownExposure: false, unknownOperatingCosts: false, wrongRecipientSalt: false,
    tampered: false, confirmation: "VALID" as "VALID" | "MISSING" | "WRONG_SIGNER" | "WRONG_PAYOUT" | "UNKNOWN_EXPIRY",
    review: null as RapydReview | null, approvalExpiry: null as bigint | null, referenceAgeSeconds: null as number | null };
  let createdAt = now();
  const dbRow = { request_digest: "", payout_id: null as string | null,
    fx_phase: "", fx_baseline: { validUntil: 0 }, fx_terms: null as unknown, create_evidence: null as unknown };
  const paths: string[] = [];
  const receipts: Record<string, unknown> = {};
  const db = {
    /** Implements the adapter's insert, exact lookup and compare-and-set ID bind. */
    async query(sql: string, args: unknown[]) {
      if (database) return database.query(sql, args);
      if (sql.startsWith("INSERT")) {
        if (state.reserved) return { rowCount: 0 };
        state.reserved = true;
        dbRow.request_digest = String(args[1]);
        dbRow.fx_baseline = args[3] as typeof dbRow.fx_baseline;
        dbRow.fx_phase = "CREATING";
        afterCreationFence?.();
        return { rowCount: 1 };
      }
      if (sql.includes("SET fx_phase='CONFIRMING'")) {
        if (dbRow.fx_phase !== "AWAITING_CONFIRMATION") return { rowCount: 0 };
        dbRow.fx_phase = "CONFIRMING";
        return { rowCount: 1 };
      }
      if (sql.includes("SET fx_phase='ACKNOWLEDGED'")) {
        assert.equal(dbRow.fx_phase, "CONFIRMING");
        dbRow.fx_phase = "ACKNOWLEDGED";
        return { rowCount: 1 };
      }
      if (sql.startsWith("UPDATE")) {
        if (dbRow.request_digest !== args[1] || (dbRow.payout_id !== null && dbRow.payout_id !== args[2])) return { rowCount: 0 };
        dbRow.payout_id = String(args[2]);
        dbRow.create_evidence ??= args[4];
        if (dbRow.fx_phase === "CREATING") {
          dbRow.fx_phase = "AWAITING_CONFIRMATION";
          dbRow.fx_terms = args[3];
        }
        return { rowCount: 1 };
      }
      assert.match(sql, /^SELECT request_digest/);
      return { rows: state.reserved ? [dbRow] : [] };
    },
  } as unknown as Pool;
  /** Returns a fresh documented payout shape with the current fixture status and paid amount. */
  function payout() {
    return { id: ID, merchant_reference_id: TRANSFER.transferId, payout_type: "bank",
      payout_method_type: CONFIG.method, payout_currency: "INR", sender_currency: "USD", amount: "100.00",
      beneficiary: { id: CONFIG.beneficiaryId }, sender: { id: CONFIG.senderId },
      ewallets: [{ ewallet_id: CONFIG.walletId, amount: "1.19", currency: "USD", percent: 100 }],
      status: state.status, created_at: createdAt, fx_rate: "84.7241778352", sender_amount: "1.18",
      payout_fees: { fee_currency: "USD", gross_fees: "0.01", net_fees: "0", total_merchant_fees: "0.01" },
      paid_amount: state.paidAmount, paid_at: state.paidAt, ...receipts };
  }
  const transport: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin, "https://sandboxapi.rapyd.net");
    const path = target.pathname + target.search;
    paths.push(path);
    const h = new Headers(init?.headers);
    const body = String(init?.body ?? "");
    const signed = String(init?.method).toLowerCase() + path + h.get("salt") + h.get("timestamp") +
      CONFIG.accessKey + CONFIG.secretKey + body;
    assert.equal(h.get("signature"), Buffer.from(createHmac("sha256", CONFIG.secretKey).update(signed).digest("hex")).toString("base64"));
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    let data: unknown;
    if (target.pathname === "/v1/payout_method_types") {
      assert.equal(target.searchParams.get("beneficiary_country"), "IN");
      assert.equal(target.searchParams.get("category"), "bank");
      data = [{ payout_method_type: CONFIG.method, status: 1, category: "bank", beneficiary_country: "in", payout_currencies: ["INR"] },
        { payout_method_type: "in_unavailable_fixture", status: 0, category: "bank", beneficiary_country: "IN", payout_currencies: ["INR"] }];
    } else if (target.pathname.endsWith("/required_fields")) {
      data = { status: 1, payout_method_type: CONFIG.method, payout_currency: "INR", minimum_amount: 1,
        maximum_amount: 1000, beneficiary_required_fields: [{ name: state.requiredBeneficiaryField, is_required: true }],
        sender_required_fields: [{ name: "company_name", is_required: true }], payout_options: null };
    } else if (target.pathname === "/v1/payouts/beneficiary/" + CONFIG.beneficiaryId) {
      data = { id: CONFIG.beneficiaryId, category: "bank", country: "IN", currency: "INR",
        entity_type: "individual", account_number: "fixture" };
    } else if (target.pathname === "/v1/payouts/sender/" + CONFIG.senderId) {
      data = { id: CONFIG.senderId, entity_type: "company", country: "US", currency: "USD", company_name: "Fixture" };
    } else if (target.pathname === "/v1/ewallets/" + CONFIG.walletId + "/accounts") {
      data = [{ currency: "USD", balance: state.walletUsd }];
    } else if (target.pathname === "/v1/fx_rates") {
      assert.equal(init?.method, "GET");
      assert.equal(target.searchParams.get("fixed_side"), "buy");
      data = { action_type: "payout", buy_currency: "INR", sell_currency: "USD", fixed_side: "buy",
        date: new Date().toISOString().slice(0, 10), buy_amount: "100.00", sell_amount: "1.18", rate: "84.7241778352" };
    } else if (target.pathname === "/v1/payouts/confirm/" + ID && init?.method === "POST") {
      const phase = database
        ? (await database.query("SELECT fx_phase FROM rapyd_payouts WHERE merchant_reference=$1", [REF.transferId])).rows[0]?.fx_phase
        : dbRow.fx_phase;
      assert.equal(phase, "CONFIRMING");
      assert.match(h.get("idempotency") ?? "", /^pbc_[0-9a-f]{36}$/);
      // Rapyd Request Signatures: the confirmation has no body; "" is signed and nothing is sent (never "{}").
      assert.equal(body, "");
      assert.equal(init?.body, undefined);
      state.confirms++;
      state.status = "Created";
      if (state.confirmTimeout) throw new Error("confirmation response lost");
      data = payout();
    } else if (init?.method === "POST") {
      assert.equal(path, "/v1/payouts");
      const reserved = database
        ? (await database.query("SELECT fx_phase FROM rapyd_payouts WHERE merchant_reference=$1", [REF.transferId])).rows[0]?.fx_phase === "CREATING"
        : state.reserved;
      assert.equal(reserved, true);
      assert.equal(h.get("idempotency"), TRANSFER.transferId);
      assert.equal(JSON.parse(body).payout_amount, "100.00");
      assert.equal(JSON.parse(body).confirm_automatically, false);
      assert.equal(JSON.parse(body).beneficiary, CONFIG.beneficiaryId);
      state.posts++;
      createdAt = now();
      if (state.timeout) throw new Error("response lost");
      data = payout();
    } else if (target.pathname === "/v1/payouts") {
      assert.equal(target.searchParams.get("merchant_reference_id"), TRANSFER.transferId);
      data = state.noResults ? [] : state.duplicate ? [payout(), payout()] : [payout()];
    } else {
      assert.equal(target.pathname, "/v1/payouts/" + ID);
      if (state.proposalNotRetrievable && state.status === "Confirmation") {
        return Response.json({ status: { status: "ERROR", error_code: "ERROR_GET_PAYOUT" } }, { status: 400 });
      }
      data = payout();
    }
    return Response.json({ status: { status: "SUCCESS" }, data });
  };
  let approved: Promise<RapydPolicyInput> | null = null;
  /**
   * Uses fixture keys to sign the customer and agent's bounded, independently reviewed example.
   * Inputs: None. Returns: Signed fixture bundle. Errors: Signing errors.
   */
  async function signedApproval(): Promise<RapydPolicyInput> {
    const issuedAt = BigInt(now());
    const intent: PayoutIntent = { intentId: INTENT, owner: CUSTOMER.address, settlementAsset: ASSET,
      recipientCommitment: RECIPIENT, maxDebitUsdc: 2_000_000n, maxFeeUsdc: 250_000n, minInrPaise: 10_000n,
      riskPreference: "BALANCED", deadline: issuedAt + 600n };
    const quote: Quote = { orderId: ORDER, attempt: 1n, settler: SETTLER.address, settlementAsset: ASSET,
      recipientCommitment: RECIPIENT, amountInrPaise: 10_000n, principalUsdc: state.principalUsdc, feeUsdc: 35_000n,
      expiry: issuedAt + 180n, nonce: 1n };
    const exposure: RapydExposure = { origin: RAPYD_SANDBOX_ORIGIN, profileHash: PROFILE, providerDocumentHash: DOCUMENT,
      issuedAt, expiresAt: issuedAt + 60n, rateInrPerUsdE12: 84_724_177_835_200n, senderIndicationUsdCents: 118n,
      maximumTotalUsdCents: state.providerDebitUsdCents, maximumFeeUsdCents: 2n, maximumPreconfirmationChargeUsdCents: 0n,
      maximumPreconfirmationHoldUsdCents: 120n, maximumUnrecoverableFailureUsdCents: 0n, recipientDeductionPaise: 0n };
    const commitment: RapydCommitment = {
      intentId: INTENT, orderId: ORDER, attempt: 1n, customer: CUSTOMER.address, settler: SETTLER.address, settlementAsset: ASSET,
      recipientCommitment: RECIPIENT, quoteDigest: hashQuote({ chainId: 296n, verifyingContract: VAULT }, quote),
      providerRefHash: REF.providerRefHash, providerProfileHash: PROFILE, requestSha256: DRAFT_REQUEST_HASH,
      costEvidenceHash: hashRapydExposure(exposure), amountInrPaise: 10_000n, maxCustomerDebitUsdc: 2_000_000n,
      maxCustomerFeeUsdc: 250_000n, riskPreference: 1, principalUsdc: quote.principalUsdc, feeUsdc: quote.feeUsdc,
      maxProviderDebitUsdCents: 150n, maxProviderFeeUsdCents: 25n, maxRecipientDeductionPaise: 0n,
      maxPreconfirmationChargeUsdCents: 0n, maxPreconfirmationHoldUsdCents: state.providerDebitUsdCents, maxFailureCostUsdCents: 0n,
      maxNetworkUsdc: 10_000n, maxTreasuryUsdc: 10_000n, minMarginUsdc: 10_000n, usdcUsdFloorE8: 100_000_000n,
      baselineInrPerUsdE12: exposure.rateInrPerUsdE12, baselineIssuedAt: issuedAt, maxFxMoveBps: 100n, maxRateAgeSeconds: 60n,
      authorizationExpiry: issuedAt + 60n, manualConfirmationRequired: true, allowSubsidy: false,
    };
    const hash = hashRapydCommitment(VAULT, commitment);
    return { commitment, exposure, reference: { source: "KRAKEN_USDC_USD", usdcUsdE8: 100_000_000n, observedAt: issuedAt },
      operatingCosts: { networkUsdc: 10_000n, treasuryUsdc: 10_000n },
      customerSignature: await CUSTOMER.sign({ hash }), settlerSignature: await SETTLER.sign({ hash }),
      live: { intent, quote, recipientSalt: SALT, quoteSignature: await SETTLER.sign({ hash: commitment.quoteDigest }),
        providerRefHash: REF.providerRefHash, state: "PAYING" } };
  }
  const policy: RapydPolicySource = {
    vault: VAULT, confirmationApprover: APPROVER.address,
    /** Returns the same signed bundle for both effect fences, or the input condition under test. */
    async readAuthorization(reference) {
      assert.equal(reference, REF.transferId);
      approved ??= signedApproval();
      const bundle = await approved;
      return { ...bundle, exposure: state.unknownExposure ? null : bundle.exposure,
        operatingCosts: state.unknownOperatingCosts ? null : bundle.operatingCosts,
        live: state.wrongRecipientSalt ? { ...bundle.live, recipientSalt: DOCUMENT } : bundle.live,
        reference: state.referenceAgeSeconds === null ? bundle.reference
          : { ...bundle.reference!, observedAt: BigInt(now() - state.referenceAgeSeconds) },
        commitment: state.tampered ? { ...bundle.commitment, minMarginUsdc: 10_001n } : bundle.commitment };
    },
    /** Simulates an independent reviewer of a fixture payout and its provider deadline. */
    async readConfirmation(reference, id) {
      assert.equal(reference, REF.transferId);
      assert.equal(id, ID);
      if (state.confirmation === "MISSING" || state.confirmation === "UNKNOWN_EXPIRY") return null;
      const { commitment } = await approved!;
      const verifiedFxExpiresAt = BigInt(createdAt) + 45n;
      const approval = { authorizationDigest: hashRapydCommitment(VAULT, commitment),
        payoutIdHash: keccak256(toBytes(state.confirmation === "WRONG_PAYOUT" ? "another-payout" : id)),
        termsDigest: rapydFrozenTermsHash({ createdAt, rate: "84724177835200", senderUsdCents: "118", feeUsdCents: "1", debitUsdCents: "119" }),
        fxExpiresAt: verifiedFxExpiresAt, deadlineEvidenceHash: DOCUMENT,
        // The approval names one persisted stage D review and cannot outlive it.
        economicsReviewDigest: state.review?.digest ?? (("0x" + "0".repeat(64)) as Hex), reviewExpiresAt: state.review?.expiresAt ?? 0n,
        approvalExpiry: state.approvalExpiry ?? (state.review !== null && state.review.expiresAt < commitment.authorizationExpiry
          ? state.review.expiresAt : commitment.authorizationExpiry) };
      return { approval, verifiedFxExpiresAt, evidenceHash: DOCUMENT,
        signature: await (state.confirmation === "WRONG_SIGNER" ? SETTLER : APPROVER).sign({ hash: hashRapydConfirmation(VAULT, approval) }) };
    },
  };
  /** Returns the one signed bundle the policy serves, creating it on first use. */
  const bundle = () => approved ??= signedApproval();
  return { state, dbRow, paths, receipts, transport, now, db, policy, bundle, client: createRapydClient(CONFIG, db, transport, policy) };
}

test("discovers only available INR bank methods and preserves distinct historical Cashfree references", async () => {
  const { transport } = fixture();
  assert.deepEqual(await discoverRapydMethods(ENV, transport), [CONFIG.method]);
  assert.notEqual(REF.providerRefHash, payoutReference(296n, VAULT, ORDER, 1n).providerRefHash);
  assert.notEqual(REF.providerRefHash, payoutReference(296n, VAULT, ORDER, 2n, "rapyd").providerRefHash);
});

test("rejects a non-allowlisted beneficiary or missing required field before submitting", async () => {
  const { client, state, paths } = fixture();
  await assert.rejects(client.initiateTransfer({ ...TRANSFER, recipient: "somebody@upi" }), { kind: "validation" });
  assert.deepEqual(paths, []);
  state.requiredBeneficiaryField = "bank_code";
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "validation" });
  assert.equal(state.reserved, false);
  assert.equal(state.posts, 0);
});

test("competing prepared callbacks can submit only one payout and reconciliation retrieves it", async () => {
  const { client, state, paths, dbRow } = fixture();
  const a = await client.prepareTransfer!(TRANSFER);
  const b = await client.prepareTransfer!(TRANSFER);
  const results = await Promise.allSettled([a(), b()]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(state.posts, 1);
  assert.equal(dbRow.payout_id, ID);
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
  assert.equal(paths.at(-1), "/v1/payouts/" + ID);
});

test("a lost create response is queried by merchant reference and cannot be resubmitted", async () => {
  const { client, state, paths, dbRow } = fixture();
  state.timeout = true;
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "uncertain" });
  state.timeout = false;
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "uncertain" });
  assert.equal(state.posts, 1);
  assert.equal(dbRow.payout_id, null);
  state.noResults = true;
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
  state.noResults = false;
  state.duplicate = true;
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
  assert.equal(dbRow.payout_id, null);
  state.duplicate = false;
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
  assert.equal(dbRow.payout_id, ID);
  assert.equal(paths.at(-1), "/v1/payouts/" + ID);
});

test("partial amounts, holds, returns and ambiguous errors stay unresolved", async () => {
  const { client, state } = fixture();
  await client.initiateTransfer(TRANSFER);
  state.status = "Completed";
  state.paidAmount = "99.99";
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
  for (const status of ["Hold", "Confirmation", "Created"]) {
    state.status = status;
    assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
  }
  for (const status of ["Returned", "Error", "Canceled", "Declined"]) {
    state.status = status;
    assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
  }
  state.status = "Declined";
  state.paidAt = null;
  state.paidAmount = 0;
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.FINAL_FAILURE);
});

test("a 200 cannot attest mismatched Rapyd payout identity, INR amount or currency", async () => {
  const { client, receipts } = fixture();
  await client.initiateTransfer(TRANSFER);
  for (const [key, value] of [["amount", "101"], ["payout_currency", "USD"],
    ["merchant_reference_id", "another-reference"], ["beneficiary", { id: "another-beneficiary" }]] as const) {
    receipts[key] = value;
    await assert.rejects(client.getTransferStatus(TRANSFER), { kind: "evidence" });
    delete receipts[key];
  }
  await assert.rejects(client.getTransferStatus({ ...TRANSFER, amountInrPaise: 999n }), { kind: "evidence" });
});

/**
 * Proves a worker that spends its remaining rate window writing the fence never sends the payout.
 * Inputs: t - Mock clock. Returns: Nothing. Errors: AssertionError if an expired attempt is sent.
 */
async function expiredAfterFence(t: import("node:test").TestContext): Promise<void> {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-10T10:00:00Z") });
  const { client, state, dbRow } = fixture(undefined, () => t.mock.timers.tick(51_000));
  state.noResults = true;
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "evidence" });
  assert.equal(state.posts, 0);
  assert.equal(dbRow.fx_phase, "CREATING");
  assert.equal((await client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
}

test("an FX indication expiring at the creation fence cannot send a Rapyd payout", expiredAfterFence);

/**
 * Confirms an approval cannot widen the fixed DEMO-05B limits.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if an unsafe configuration is accepted.
 */
function rejectWiderApproval(): void {
  for (const [key, value] of [
    ["RAPYD_FX_APPROVED_INR_PAISE", "10001"],
    ["RAPYD_FX_MAX_DEBIT_USD_CENTS", "151"],
    ["RAPYD_FX_MAX_FEE_USD_CENTS", "26"],
    ["RAPYD_FX_MAX_MOVE_BPS", "101"],
    ["RAPYD_FX_PROVIDER_TTL_SECONDS", "61"],
  ]) {
    assert.throws(() => loadRapydConfig({ ...APPROVAL_ENV, [key!]: value }), { kind: "validation" });
  }
}

test("Rapyd approval settings cannot widen the DEMO-05B amount, cost, rate or age limits", rejectWiderApproval);

test("Rapyd configuration alone cannot approve funds for a payout", async () => {
  const { db, transport, state } = fixture();
  const client = createRapydClient(loadRapydConfig(ENV), db, transport);
  await assert.rejects(client.prepareTransfer!(TRANSFER), { kind: "validation" });
  assert.equal(state.reserved, false);
  assert.equal(state.posts, 0);
});

test("Rapyd webhook verification accepts Rapyd's Base64 salts (punctuation and padding) and nothing weaker", () => {
  const config = { url: CONFIG.webhookUrl!, accessKey: CONFIG.accessKey, secretKey: CONFIG.secretKey };
  const timestamp = "1786200000";
  const body = JSON.stringify({ id: "wh_" + "b".repeat(32), type: "PAYOUT_CREATED", data: { merchant_reference_id: TRANSFER.transferId } });
  const sign = (salt: string, url = config.url, ts = timestamp, text = body) => Buffer.from(
    createHmac("sha256", config.secretKey).update(url + salt + ts + config.accessKey + config.secretKey + text).digest("hex")).toString("base64");
  // Rapyd webhook salts look like Base64 of random bytes: 24 characters, '+', '/' and '=' padding.
  for (const salt of ["Ab+3/x9QzR2mK7pL0wE5tA==", "MNhhCEfDN4WSiEpGq5wJPg==", "q/Lr+0Z8yT1vW3cXn6bH9w==", "dGVzdA="]) {
    assert.ok(verifyRapydWebhook(config, body, { salt, timestamp, signature: sign(salt) }, +timestamp), salt);
  }
  const salt = "Ab+3/x9QzR2mK7pL0wE5tA==";
  const signed = { salt, timestamp, signature: sign(salt) };
  // Nothing about signature, URL, body, timestamp or replay handling is weakened.
  assert.equal(verifyRapydWebhook(config, body + " ", signed, +timestamp), false, "exact body");
  assert.equal(verifyRapydWebhook({ ...config, url: config.url + "/" }, body, signed, +timestamp), false, "exact configured URL");
  assert.equal(verifyRapydWebhook(config, body, signed, +timestamp + 301), false, "fresh timestamp");
  assert.equal(verifyRapydWebhook(config, body, { ...signed, salt: salt.replace("A", "B") }, +timestamp), false, "salt is signed");
  for (const bad of ["", "a".repeat(65), "has space", "semi;colon", "équipe", "a=b", "===", "ab==="]) {
    assert.equal(verifyRapydWebhook(config, body, { salt: bad, timestamp, signature: sign(bad) }, +timestamp), false, `malformed salt ${JSON.stringify(bad)}`);
  }
});

test("Rapyd webhook refusals carry a category, and the diagnostic shape never carries a value", () => {
  const config = { url: CONFIG.webhookUrl!, accessKey: CONFIG.accessKey, secretKey: CONFIG.secretKey };
  const timestamp = "1786200000";
  const body = JSON.stringify({ id: "wh_" + "c".repeat(32), type: "PAYOUT_UPDATED", data: { merchant_reference_id: TRANSFER.transferId } });
  const salt = "q/Lr+0Z8yT1vW3cXn6bH9w==";
  const sig = Buffer.from(createHmac("sha256", config.secretKey).update(config.url + salt + timestamp + config.accessKey + config.secretKey + body).digest("hex")).toString("base64");
  const reason = (h: Record<string, unknown>, now = +timestamp) => { const r = checkRapydWebhook(config, body, h, now); return r.ok ? "OK" : r.reason; };
  assert.equal(reason({ salt, timestamp, signature: sig }), "OK");
  assert.equal(reason({ timestamp, signature: sig }), "MISSING_HEADER");
  assert.equal(reason({ salt: "bad salt", timestamp, signature: sig }), "SALT_FORMAT");
  assert.equal(reason({ salt, timestamp: timestamp + "000", signature: sig }), "TIMESTAMP_FORMAT");
  assert.equal(reason({ salt, timestamp, signature: sig }, +timestamp + 301), "TIMESTAMP_SKEW");
  assert.equal(reason({ salt, timestamp, signature: sig.replace(/=+$/u, "") }), "SIGNATURE_FORMAT");
  assert.equal(reason({ salt, timestamp, signature: "A" + sig.slice(1) }), "SIGNATURE_MISMATCH");
  // The shape: lengths, character classes and skew only.
  for (let i = 0; i < 50; i += 1) {
    const s = randomBytes(18).toString("base64"), g = randomBytes(64).toString("base64");
    const shape = JSON.stringify(rapydWebhookHeaderShape({ salt: s, timestamp, signature: g, access_key: CONFIG.accessKey, "content-type": "application/json; charset=utf-8" }, body.length, +timestamp + 7));
    for (const secret of [s, g, CONFIG.accessKey, CONFIG.secretKey, body]) assert.ok(!shape.includes(secret), "no header value, key or body in the shape");
  }
  const shape = rapydWebhookHeaderShape({ salt, timestamp, signature: sig, "content-type": "Application/JSON; charset=utf-8" }, body.length, +timestamp + 7);
  assert.deepEqual([shape.salt, shape.timestamp.skewSeconds, shape.contentType, shape.accessKeyHeaderPresent],
    [{ present: true, length: 24, classes: { alnum: true, plus: true, slash: true, equals: true, dash: false, underscore: false, other: false } }, 7, "application/json", false]);
  // Recognition facts for an authenticated but unrecognized event: categories and the type name only.
  assert.deepEqual(rapydWebhookRecognition({ token: "wh_" + "d".repeat(32), type: "PAYOUT_CREATED", data: { merchant_reference_id: TRANSFER.transferId, beneficiary: { account_number: "000123456789" } } }),
    { idField: "ABSENT", tokenField: "VALID", type: "PAYOUT_CREATED", typeRecognized: true, referenceFormat: "PAYBLO" });
});

test("Rapyd webhook verification covers the registered URL and exact fresh JSON", () => {
  const config = { url: CONFIG.webhookUrl!, accessKey: CONFIG.accessKey, secretKey: CONFIG.secretKey };
  const timestamp = "1786200000";
  const salt = "unique123";
  const event = { id: "wh_" + "a".repeat(32), type: "PAYOUT_COMPLETED",
    data: { merchant_reference_id: TRANSFER.transferId, status: "Completed" } };
  const body = JSON.stringify(event);
  const hmac = createHmac("sha256", config.secretKey).update(config.url + salt + timestamp + config.accessKey + config.secretKey + body);
  const headers = { salt, timestamp, signature: Buffer.from(hmac.digest("hex")).toString("base64") };
  assert.ok(verifyRapydWebhook(config, body, headers, +timestamp));
  assert.equal(verifyRapydWebhook(config, body + " ", headers, +timestamp), false);
  assert.equal(verifyRapydWebhook({ ...config, url: config.url + "/" }, body, headers, +timestamp), false);
  assert.equal(verifyRapydWebhook(config, body, headers, +timestamp + 301), false);
  assert.deepEqual(rapydWebhookEvent(event), { id: event.id, transferId: TRANSFER.transferId });
  assert.equal(rapydWebhookEvent({ ...event, type: "PAYMENT_COMPLETED" }), null);
});

/**
 * Confirms that economic and signature failures stop before a send or a provider fence.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if an unsafe input can submit.
 */
async function rejectUnsafeCommitment(): Promise<void> {
  // 1_081_314 is Gamma's original DEMO-05 principal, priced from the reference rate below the provider's USD debit.
  for (const change of [{ unknownExposure: true }, { unknownOperatingCosts: true }, { wrongRecipientSalt: true }, { tampered: true },
    { principalUsdc: 1_450_000n }, { principalUsdc: 1_081_314n }]) {
    const { client, state, paths } = fixture();
    Object.assign(state, change);
    await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "evidence" });
    assert.equal(state.reserved, false);
    assert.equal(state.posts, 0);
    assert.deepEqual(paths, []);
  }
  const { db, transport, state } = fixture();
  await assert.rejects(createRapydClient(CONFIG, db, transport).initiateTransfer(TRANSFER), { kind: "evidence" });
  assert.equal(state.posts, 0);
}
test("unknown exposure, wrong recipient commitment, tampering, Gamma's original principal and missing consent block creation", rejectUnsafeCommitment);

/**
 * Confirms that the persisted attempt uses the verified debit upper bound, even under a higher configured ceiling.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if the provider fence preserves an unaffordable debit.
 */
async function verifyNarrowerCap(): Promise<void> {
  const { client, state, dbRow } = fixture();
  state.principalUsdc = 1_450_000n;
  state.providerDebitUsdCents = 145n;
  await client.initiateTransfer(TRANSFER);
  assert.equal((dbRow.fx_baseline as { maxDebitUsdCents?: string }).maxDebitUsdCents, "145");
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "uncertain" });
  assert.equal(state.posts, 1);
}
test("the effective provider limit uses the smaller verified bound and cannot be authorized twice", verifyNarrowerCap);


test("the Rapyd sandbox USD balance is checked before creating a payout", async () => {
  const { client, state } = fixture();
  state.walletUsd = "1.49";
  await assert.rejects(client.initiateTransfer(TRANSFER), { kind: "evidence" });
  assert.equal(state.posts, 0);
  assert.equal(state.reserved, false);
});

test("the Rapyd execution hold stays active whatever approval, execution or cost settings are supplied", async () => {
  assert.equal(payoutExecutionHeld({ ...APPROVAL_ENV, PAYOUT_PROVIDER: "rapyd", PAYOUT_EXECUTION_ENABLED: "true" }), true);
  assert.equal(payoutExecutionHeld({ PAYOUT_PROVIDER: " RAPYD " }), true);
  assert.equal(payoutExecutionHeld({ PAYOUT_PROVIDER: "cashfree" }), false);
  // The held server builds its client without a policy source. That client never confirms.
  const { db, transport, state, now } = fixture();
  const held = createRapydClient(CONFIG, db, transport);
  await held.confirmTransfer!(TRANSFER, BigInt(now() + 100));
  assert.equal(state.confirms, 0);
  await assert.rejects(held.reviewEconomics(TRANSFER, ORDER, ("0x" + "0".repeat(64)) as Hex), { kind: "validation" });
});

/**
 * Checks method, currency and mode boundaries without making a provider call.
 * Inputs: None. Returns: Nothing. Errors: AssertionError if a route is inferred or automatic FX is enabled.
 */
async function verifyCapabilities(): Promise<void> {
  const { client, paths, transport, db, policy } = fixture();
  assert.deepEqual(CURRENCY_DECIMALS, { USD: 2, INR: 2, USDC: 6 });
  assert.equal(payoutCapabilities("cashfree", "upi", "USD", "INR", "none"), null);
  assert.equal(payoutCapabilities("rapyd", "in_ach_bank", "USDC", "INR", "manual"), null);
  const caps = payoutCapabilities("rapyd", "in_ach_bank", "USD", "INR", "automatic");
  assert.equal(caps?.preExecutionCost, "unverified");
  assert.equal(caps?.retrieval, "after_submission");
  assert.equal(caps?.idempotency, "local_fence");
  assert.throws(() => createRapydClient(CONFIG, db, transport, policy, "automatic"), { kind: "validation" });
  assert.equal(client.cancelTransfer, undefined);
  await assert.rejects(client.quoteTransfer!({ transferId: TRANSFER.transferId, recipient: TRANSFER.recipient,
    payout: { currency: "USDC", minor: 10_000n } }), { kind: "validation" });
  assert.deepEqual(paths, []);
  const quote = await client.quoteTransfer!(TRANSFER);
  assert.equal(quote.kind, "indicative");
  assert.deepEqual(quote.payout, { currency: "INR", minor: 10_000n });
  assert.deepEqual(quote.senderAmount, { currency: "USD", minor: 118n });
  assert.equal(quote.fees, null);
  assert.equal(quote.totalDebit, null);
  assert.equal(quote.expiresAt, null);
}
test("scopes capabilities by currency and method and blocks integrated automatic FX with unverified cost", verifyCapabilities);

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const DB_SKIP = TEST_DATABASE_URL === "" ? "TEST_DATABASE_URL is required for the Rapyd stage D and confirmation suite" : false;
const DOMAIN = { chainId: 296n, verifyingContract: VAULT };
const COSTS: RapydCostConfig = { approvalReference: "demo-05c-fixture-costs", networkUsdc: 10_000n, treasuryUsdc: 10_000n,
  expectedLossBps: 50n, usdcUsdHaircutBps: 0n, marginFloorUsdc: 10_000n, validUntil: 0n };
const SPLIT = { networkAllowanceUsdc: 10_000n, treasuryAllowanceUsdc: 10_000n, baseCompensationUsdc: 8_000n,
  liquidityPremiumUsdc: 4_000n, riskPremiumUsdc: 3_000n };
type Fixture = ReturnType<typeof fixture>;

/**
 * Runs one case in a fresh migrated schema seeded with the order, signed quote, fee split and approved costs.
 * Inputs: run - Case body. costs - Cost overrides. split - Fee split, or null to leave it unrecorded.
 * Returns: Nothing. Errors: Assertion or database failures; the schema is always dropped.
 */
async function onDatabase(
  run: (database: Pool, fx: Fixture, costs: Hex) => Promise<void>,
  costs: Partial<RapydCostConfig> = {}, split: typeof SPLIT | null = SPLIT,
): Promise<void> {
  const schema = "payblo_rapyd_" + randomBytes(6).toString("hex");
  const admin = createPool(TEST_DATABASE_URL, 2);
  const database = createPool(TEST_DATABASE_URL, 6, schema);
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const applied = await runMigrations(database, { mode: "local-scratch" });
    assert.ok(applied.includes("013_payment_adapter.sql"), "the payment adapter migration must be applied");
    const fx = fixture(database);
    const { live } = await fx.bundle();
    await database.query(
      "INSERT INTO intents (intent_id, owner_id, owner_address, idempotency_key, request_digest, recipient_commitment, " +
      "recipient_ciphertext, recipient_iv, recipient_tag, recipient_salt, settlement_asset, max_debit_usdc, max_fee_usdc, " +
      "min_inr_paise, risk_preference, deadline_seconds, state) " +
      "VALUES ($1,'fixture-owner',$2,'fixture-key',$3,$4,'\\x00','\\x00','\\x00',$5,$6,2000000,250000,10000,'BALANCED',$7,'ORDER_OPEN')",
      [INTENT, CUSTOMER.address.toLowerCase(), "0x" + "7".repeat(64), RECIPIENT, SALT, ASSET, live.intent.deadline.toString()],
    );
    await database.query(
      "INSERT INTO orders (order_id, intent_id, owner_address, state, attempt, settler_address, provider_ref_hash, chain_id, vault_address) " +
      "VALUES ($1,$2,$3,'PAYING',1,$4,$5,296,$6)",
      [ORDER, INTENT, CUSTOMER.address.toLowerCase(), SETTLER.address.toLowerCase(), REF.providerRefHash, VAULT],
    );
    await recordQuote(database, DOMAIN, live.quote, live.quoteSignature);
    if (split !== null) await recordFeeSplit(database, hashQuote(DOMAIN, live.quote) as Bytes32, split);
    const hash = await recordRapydCostConfig(database, { ...COSTS, validUntil: BigInt(fx.now() + 3600), ...costs });
    await run(database, fx, hash);
  } finally {
    await database.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
}

/**
 * Creates the payout once, persists stage D for it and points the fixture's manual approval at that review.
 * Inputs: fx - Fixture. costs - Approved cost configuration hash. Returns: The review. Errors: RapydError.
 */
async function reviewed(fx: Fixture, costs: Hex): Promise<RapydReview> {
  if (fx.state.posts === 0) await fx.client.initiateTransfer(TRANSFER);
  fx.state.review = await fx.client.reviewEconomics(TRANSFER, ORDER, costs);
  return fx.state.review;
}

/**
 * Reads the durable confirmation fence. Inputs: database - Test schema.
 * Returns: Phase and consumed review. Errors: Database failure.
 */
async function fence(database: Pool): Promise<{ fx_phase: string; economics_review: string | null }> {
  const result = await database.query("SELECT fx_phase, economics_review FROM rapyd_payouts WHERE merchant_reference=$1", [REF.transferId]);
  return result.rows[0];
}

describe("Rapyd stage D review and manual confirmation against PostgreSQL", { skip: DB_SKIP }, () => {
  /**
   * Exercises the complete manual proposal path while the independent GET reports ERROR_GET_PAYOUT.
   * Inputs: None. Returns: Database test. Errors: AssertionError on a premature attestation or repeat write.
   */
  function confirmPreliminaryProposal() {
    return onDatabase(async (database, fx, costs) => {
      fx.state.proposalNotRetrievable = true;
      const receipt = await fx.client.initiateTransfer(TRANSFER);
      assert.equal(receipt.evidence?.state, "PREPARED");
      assert.equal(receipt.evidence?.source, "preliminary");
      const row = (await database.query("SELECT create_evidence FROM rapyd_payouts")).rows[0]!;
      assert.equal(row.create_evidence.payloadDigest, receipt.evidence?.payloadDigest);
      // An authenticated proposal must bind the precise terms saved for confirmation.
      await database.query("UPDATE rapyd_payouts SET create_evidence = jsonb_set(create_evidence,'{termsDigest}',to_jsonb($1::text))",
        [DOCUMENT]);
      await assert.rejects(fx.client.reviewEconomics(TRANSFER, ORDER, costs), { kind: "evidence" });
      await database.query("UPDATE rapyd_payouts SET create_evidence = $1", [row.create_evidence]);
      let observed = await fx.client.getTransferStatus(TRANSFER);
      assert.equal(observed.evidence?.rawCode, "ERROR_GET_PAYOUT");
      assert.equal(observed.evidence?.state, "PREPARED");
      assert.equal(observed.status, ProviderStatus.PENDING);
      const review = await reviewed(fx, costs);
      assert.equal(review.status, "COVERED");
      assert.equal(fx.state.confirms, 0);
      const restarted = createRapydClient(CONFIG, database, fx.transport, fx.policy);
      await Promise.all([fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)),
        restarted.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100))]);
      assert.equal(fx.state.confirms, 1);
      assert.equal((await restarted.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
      fx.state.status = "Completed";
      fx.state.paidAmount = "99.99";
      fx.state.paidAt = String(fx.now());
      observed = await restarted.getTransferStatus(TRANSFER);
      assert.equal(observed.evidence?.state, "PARTIALLY_PAID");
      assert.deepEqual(observed.evidence?.paid, { currency: "INR", minor: 9_999n });
      assert.equal(observed.status, ProviderStatus.UNKNOWN);
      fx.state.paidAmount = "100.00";
      assert.equal((await restarted.getTransferStatus(TRANSFER)).evidence?.state, "VERIFIED_PAID");
    });
  }
  test("a complete preliminary proposal can be reviewed and confirmed once when the payout is not yet retrievable",
    confirmPreliminaryProposal);

  /**
   * Reproduces the original missing economics and missing payout sequence with a synthetic new attempt.
   * Inputs: None. Returns: Database test. Errors: AssertionError if an unresolved fence permits a write.
   */
  function holdMissingProposal() {
    return onDatabase(async (database, fx, costs) => {
      fx.state.proposalNotRetrievable = true;
      fx.state.noResults = true;
      fx.receipts.payout_fees = null;
      fx.receipts.created_at = 0;
      fx.receipts.ewallets = [{ ewallet_id: CONFIG.walletId, amount: "1.18", percent: 100 }];
      const receipt = await fx.client.initiateTransfer(TRANSFER);
      assert.equal(receipt.evidence?.state, "UNCERTAIN");
      const before = (await database.query("SELECT * FROM rapyd_payouts")).rows[0]!;
      for (let i = 0; i < 2; i++) {
        const observation = await fx.client.getTransferStatus(TRANSFER);
        assert.equal(observation.evidence?.state, "UNCERTAIN");
        assert.equal(observation.evidence?.rawCode, "ERROR_GET_PAYOUT");
        assert.equal(observation.status, ProviderStatus.UNKNOWN);
      }
      await assert.rejects(fx.client.reviewEconomics(TRANSFER, ORDER, costs), { kind: "evidence" });
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
      await assert.rejects(fx.client.initiateTransfer(TRANSFER), { kind: "uncertain" });
      assert.equal(fx.state.posts, 1);
      assert.equal(fx.state.confirms, 0);
      assert.equal(before.fx_terms, null);
      assert.deepEqual((await database.query("SELECT * FROM rapyd_payouts")).rows[0], before);
    });
  }
  test("the DEMO-06D missing-fee, zero-time and ERROR_GET_PAYOUT sequence stays unresolved and fenced", holdMissingProposal);

  /**
   * Tests the separate automatic FX fence and exact body with a synthetic sandbox transport.
   * Inputs: None. Returns: Database test. Errors: AssertionError if the request or one-shot fence changes.
   */
  function verifyAutomaticExperiment() {
    return onDatabase(async (database) => {
      const config = { ...CONFIG, method: "in_ach_bank" };
      const plan = planRapydAutomaticFx(config);
      let posts = 0;
      let loseAcknowledgement = false;
      /**
       * Simulates the approved sandbox profile and a synchronous creation acknowledgement.
       * Inputs: url, init - Signed Rapyd request. Returns: Sandbox acknowledgement. Errors: Lost response fixture.
       */
      const transport: typeof fetch = async (url, init) => {
        const route = new URL(String(url));
        assert.equal(route.origin, RAPYD_SANDBOX_ORIGIN);
        let data: unknown;
        if (init?.method === "POST") {
          posts++;
          assert.equal(route.pathname, "/v1/payouts");
          assert.deepEqual(JSON.parse(String(init.body)), plan.body);
          assert.equal(new Headers(init.headers).get("idempotency"), plan.reference);
          const reserved = (await database.query("SELECT request_digest FROM rapyd_fx_experiments")).rows[0];
          assert.equal(reserved.request_digest, plan.digest);
          if (loseAcknowledgement) throw new Error("lost acknowledgement");
          data = { id: ID, merchant_reference_id: plan.reference, payout_type: "bank",
            payout_method_type: config.method, payout_currency: "INR", sender_currency: "USD", amount: "100.00",
            status: "Created", paid_amount: 0, beneficiary: { id: config.beneficiaryId }, sender: { id: config.senderId },
            ewallets: [{ ewallet_id: config.walletId }] };
        } else if (route.pathname === "/v1/payouts") {
          assert.equal(route.searchParams.get("merchant_reference_id"), plan.reference);
          data = [];
        } else if (route.pathname.endsWith("/required_fields")) {
          data = { status: 1, payout_method_type: config.method, payout_currency: "INR", minimum_amount: 1, maximum_amount: 1000,
            beneficiary_required_fields: [], sender_required_fields: [] };
        } else if (route.pathname.includes("/beneficiary/")) {
          data = { id: config.beneficiaryId, country: "IN", currency: "INR", category: "bank", entity_type: config.beneficiaryType };
        } else if (route.pathname.includes("/sender/")) {
          data = { id: config.senderId, country: "US", currency: "USD", entity_type: config.senderType };
        } else {
          assert.equal(route.pathname, "/v1/payout_method_types");
          data = [{ payout_method_type: config.method, status: 1, category: "bank", beneficiary_country: "IN", payout_currencies: ["INR"] }];
        }
        return Response.json({ status: { status: "SUCCESS" }, data });
      };
      assert.equal(plan.body.confirm_automatically, true);
      assert.equal(plan.body.payout_amount, "100.00");
      assert.equal(plan.body.sender_currency, "USD");
      assert.equal(plan.body.payout_currency, "INR");
      await assert.rejects(submitRapydAutomaticFx(config, database, DOCUMENT, transport), { kind: "validation" });
      const results = await Promise.allSettled([
        submitRapydAutomaticFx(config, database, plan.digest, transport),
        submitRapydAutomaticFx(config, database, plan.digest, transport),
      ]);
      assert.deepEqual(results.map(item => item.status).sort(), ["fulfilled", "rejected"]);
      const submitted = results.find(item => item.status === "fulfilled")?.value;
      assert.equal(submitted?.evidence?.state, "SUBMITTED");
      assert.equal(submitted?.evidence?.source, "acknowledgement");
      const row = (await database.query("SELECT payout_id FROM rapyd_fx_experiments")).rows[0];
      assert.equal(row.payout_id, ID);
      assert.equal(posts, 1);
      assert.equal((await database.query("SELECT count(*)::int AS n FROM rapyd_payouts")).rows[0].n, 0);

      // Reset the test-only fixture to exercise a first submission with a lost acknowledgement.
      await database.query("TRUNCATE TABLE rapyd_fx_experiments");
      loseAcknowledgement = true;
      await assert.rejects(submitRapydAutomaticFx(config, database, plan.digest, transport), { kind: "uncertain" });
      await assert.rejects(submitRapydAutomaticFx(config, database, plan.digest, transport), { kind: "uncertain" });
      assert.equal(posts, 2);
      assert.equal((await database.query("SELECT payout_id FROM rapyd_fx_experiments")).rows[0].payout_id, null);
    });
  }
  test("automatic FX uses the exact approved standalone request and cannot be resubmitted after acknowledgement loss",
    verifyAutomaticExperiment);

  test("a covered review and its approval allow one confirmation; only retrieved full payment succeeds", () => onDatabase(async (database, fx, costs) => {
    const review = await reviewed(fx, costs);
    // 119 cents at 1.0000 is 1.190000 USDC. Signed total 1.535000 less 1.210000 expenses leaves 0.325000 cash;
    // 50 bps expected loss on the exposure (0.005950) leaves 0.319050 risk-adjusted, above the 0.010000 floor.
    assert.equal(review.status, "COVERED");
    assert.deepEqual(review.economics, { usdcUsdFloorE8: 100_000_000n, providerSpendUsdc: 1_190_000n, networkUsdc: 10_000n,
      treasuryUsdc: 10_000n, reimbursedExpensesUsdc: 1_210_000n, principalHeadroomUsdc: 310_000n, allowanceVarianceUsdc: 0n,
      baseCompensationUsdc: 8_000n, liquidityPremiumUsdc: 4_000n, riskPremiumUsdc: 3_000n, expectedLossUsdc: 5_950n,
      netCashMarginUsdc: 325_000n, riskAdjustedMarginUsdc: 319_050n, marginFloorUsdc: 10_000n });
    const stored = await database.query("SELECT status, settler_address, quote_digest FROM rapyd_economics_reviews WHERE review_digest=$1", [review.digest]);
    assert.deepEqual(stored.rows, [{ status: "COVERED", settler_address: SETTLER.address.toLowerCase(),
      quote_digest: hashQuote(DOMAIN, (await fx.bundle()).live.quote) }]);
    await Promise.all([fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)), fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100))]);
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 1);
    assert.deepEqual(await fence(database), { fx_phase: "ACKNOWLEDGED", economics_review: review.digest });
    const approvals = await database.query("SELECT review_digest, approver FROM rapyd_confirmation_approvals");
    assert.deepEqual(approvals.rows, [{ review_digest: review.digest, approver: APPROVER.address.toLowerCase() }]);
    assert.equal((await fx.client.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
    fx.state.status = "Completed";
    fx.state.paidAmount = "99.99";
    fx.state.paidAt = String(fx.now());
    assert.equal((await fx.client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
    fx.receipts.payout_fees = null;
    fx.state.paidAmount = "100.00";
    assert.equal((await fx.client.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
    delete fx.receipts.payout_fees;
    assert.equal((await fx.client.getTransferStatus(TRANSFER)).status, ProviderStatus.SUCCESS);
  }));

  test("concurrent workers send one confirmation and a lost acknowledgement stays fenced and reserved across restart", () => onDatabase(async (database, fx, costs) => {
    const review = await reviewed(fx, costs);
    fx.state.confirmTimeout = true;
    const second = createRapydClient(CONFIG, database, fx.transport, fx.policy);
    const results = await Promise.allSettled([
      fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)), second.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)),
    ]);
    assert.deepEqual(results.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((results.find((item) => item.status === "rejected") as PromiseRejectedResult).reason.kind, "uncertain");
    assert.equal(fx.state.confirms, 1);
    assert.deepEqual(await fence(database), { fx_phase: "CONFIRMING", economics_review: review.digest });
    // The provider outcome is ambiguous. A restarted worker reads only and the payout stays unresolved.
    fx.state.status = "Confirmation";
    const restarted = createRapydClient(CONFIG, database, fx.transport, fx.policy);
    await restarted.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 1);
    assert.equal((await restarted.getTransferStatus(TRANSFER)).status, ProviderStatus.PENDING);
    fx.state.status = "Error";
    assert.equal((await restarted.getTransferStatus(TRANSFER)).status, ProviderStatus.UNKNOWN);
    fx.state.status = "Completed";
    fx.state.paidAt = String(fx.now());
    fx.state.paidAmount = "100.00";
    assert.equal((await restarted.getTransferStatus(TRANSFER)).status, ProviderStatus.SUCCESS);
  }));

  test("a review persisted before a backend restart is the one the restarted worker confirms", () => onDatabase(async (database, fx, costs) => {
    const review = await reviewed(fx, costs);
    const restarted = createRapydClient(CONFIG, database, fx.transport, fx.policy);
    await restarted.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 1);
    assert.deepEqual(await fence(database), { fx_phase: "ACKNOWLEDGED", economics_review: review.digest });
  }));

  for (const [name, costs, split, reason] of [
    ["insufficient signed principal at the conservative conversion", { usdcUsdHaircutBps: 2_100n }, SPLIT, "PRINCIPAL_SHORTFALL"],
    ["insufficient agent margin after expected loss", { marginFloorUsdc: 319_051n }, SPLIT, "BELOW_MARGIN"],
    ["missing operating costs", { networkUsdc: null }, SPLIT, "UNKNOWN_COST"],
    ["a missing expected loss estimate", { expectedLossBps: null }, SPLIT, "UNKNOWN_COST"],
    ["an unrecorded fee split", {}, null, "UNKNOWN_FEE_SPLIT"],
  ] as const) {
    test(`${name} persists a refused review that cannot be confirmed`, () => onDatabase(async (database, fx, hash) => {
      const review = await reviewed(fx, hash);
      assert.equal(review.status, "REFUSED");
      assert.equal(review.reason, reason);
      const stored = await database.query("SELECT status, reason FROM rapyd_economics_reviews WHERE review_digest=$1", [review.digest]);
      assert.deepEqual(stored.rows, [{ status: "REFUSED", reason }]);
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
      assert.equal(fx.state.confirms, 0);
      assert.deepEqual(await fence(database), { fx_phase: "AWAITING_CONFIRMATION", economics_review: null });
    }, costs, split));
  }

  /**
   * Reviews with a 40-second-old observation that keeps refreshing on later reads, waits, then confirms.
   * Inputs: t - Mock clock. waitSeconds - Delay after the review. Returns: Confirmations sent. Errors: Assertion failures.
   */
  async function confirmAfter(t: import("node:test").TestContext, waitSeconds: number): Promise<number> {
    let sent = -1;
    await onDatabase(async (database, fx, costs) => {
      await fx.client.initiateTransfer(TRANSFER);
      fx.state.referenceAgeSeconds = 40;
      const review = await reviewed(fx, costs);
      assert.equal(review.status, "COVERED");
      // The 60-second observation limit, not the quote, provider or authorization deadline, bounds this review.
      assert.equal(review.expiresAt, BigInt(fx.now() - 40 + 60));
      t.mock.timers.tick(waitSeconds * 1000);
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
      sent = fx.state.confirms;
      assert.equal((await fence(database)).fx_phase, sent === 1 ? "ACKNOWLEDGED" : "AWAITING_CONFIRMATION");
    });
    return sent;
  }

  test("a review stays confirmable while its observation is fresh, though later reads move the live window", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    assert.equal(await confirmAfter(t, 4), 1);
  });

  test("an independent FX observation that ages past the review stops confirmation", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    assert.equal(await confirmAfter(t, 15), 0);
  });

  test("changed provider costs, a recipient amount mismatch and an expired approval stop confirmation", () => onDatabase(async (database, fx, costs) => {
    await fx.client.initiateTransfer(TRANSFER);
    // Keep the review inside the live authorization so only the approval's own bound is tested below.
    fx.state.referenceAgeSeconds = 20;
    const review = await reviewed(fx, costs);
    assert.ok(review.expiresAt < (await fx.bundle()).commitment.authorizationExpiry);
    for (const [key, value] of [
      ["payout_fees", { fee_currency: "USD", gross_fees: "0.02", net_fees: "0", total_merchant_fees: "0.02" }],
      ["ewallets", [{ ewallet_id: CONFIG.walletId, amount: "1.20", currency: "USD", percent: 100 }]],
      ["fx_rate", "84.80"],
    ] as const) {
      fx.receipts[key] = value;
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
      delete fx.receipts[key];
      assert.equal(fx.state.confirms, 0, key);
    }
    fx.receipts.amount = "99.99";
    await assert.rejects(fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)), { kind: "evidence" });
    await assert.rejects(fx.client.reviewEconomics(TRANSFER, ORDER, costs), { kind: "evidence" });
    delete fx.receipts.amount;
    // Expired, and outliving the review it approves.
    for (const expiry of [BigInt(fx.now() - 1), review.expiresAt + 1n]) {
      fx.state.approvalExpiry = expiry;
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
      assert.equal(fx.state.confirms, 0, String(expiry));
    }
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() - 1));
    assert.equal(fx.state.confirms, 0);
    assert.deepEqual(await fence(database), { fx_phase: "AWAITING_CONFIRMATION", economics_review: null });
    assert.equal((await database.query("SELECT count(*)::int AS n FROM rapyd_confirmation_approvals")).rows[0].n, 0);
    // The same payout, review and approval confirm once every condition holds again.
    fx.state.approvalExpiry = null;
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 1);
  }));

  test("the frozen deadline, wallet balance and the manual signature, payout and expiry are all still required", () => onDatabase(async (database, fx, costs) => {
    await reviewed(fx, costs);
    for (const kind of ["MISSING", "WRONG_SIGNER", "WRONG_PAYOUT", "UNKNOWN_EXPIRY"] as const) {
      fx.state.confirmation = kind;
      await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    }
    fx.state.confirmation = "VALID";
    fx.state.walletUsd = "1.18";
    await assert.rejects(fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100)), { kind: "evidence" });
    fx.state.walletUsd = "100.00";
    await database.query("UPDATE rapyd_payouts SET fx_baseline = jsonb_set(fx_baseline, '{validUntil}', to_jsonb($1::bigint))", [fx.now() - 1]);
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 0);
    assert.deepEqual(await fence(database), { fx_phase: "AWAITING_CONFIRMATION", economics_review: null });
    for (const status of ["Canceled", "Expired"]) {
      fx.state.status = status;
      assert.equal((await fx.client.getTransferStatus(TRANSFER)).status, ProviderStatus.FINAL_FAILURE);
    }
  }));

  test("stage D cannot be bypassed, forged, amended or replaced by a second approval", () => onDatabase(async (database, fx, costs) => {
    await fx.client.initiateTransfer(TRANSFER);
    // No review: a valid manual signature over an empty review digest does nothing.
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    // A forged COVERED row does not hash to its key and is ignored.
    const forged = ("0x" + "9".repeat(64)) as Hex;
    const { live } = await fx.bundle();
    await database.query(
      "INSERT INTO rapyd_economics_reviews (review_digest, merchant_reference, payout_id, order_id, quote_digest, settler_address, " +
      "authorization_digest, terms_digest, cost_config_hash, status, reason, record, reviewed_at, expires_at) " +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,'COVERED',NULL,'{}'::jsonb,$9,$10)",
      [forged, REF.transferId, ID, ORDER, hashQuote(DOMAIN, live.quote), SETTLER.address.toLowerCase(), DOCUMENT, costs, fx.now(), fx.now() + 50],
    );
    fx.state.review = { digest: forged, expiresAt: BigInt(fx.now() + 50) } as RapydReview;
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    // A refused review cannot be amended to COVERED, and approving it does nothing.
    const strict = await recordRapydCostConfig(database, { ...COSTS, marginFloorUsdc: 400_000n, validUntil: BigInt(fx.now() + 3600) });
    const refused = await reviewed(fx, strict);
    assert.equal(refused.reason, "BELOW_MARGIN");
    await assert.rejects(database.query("UPDATE rapyd_economics_reviews SET status='COVERED', reason=NULL WHERE review_digest=$1", [refused.digest]),
      /immutable/);
    await assert.rejects(database.query("UPDATE quotes SET principal_usdc = principal_usdc + 1"), /immutable/);
    await assert.rejects(database.query("UPDATE quote_fee_splits SET risk_premium_usdc = 0"), /immutable/);
    await assert.rejects(database.query("UPDATE rapyd_cost_configs SET network_usdc = 0"), /immutable/);
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    // The fence itself refuses a confirmation phase without a consumed review.
    await assert.rejects(database.query("UPDATE rapyd_payouts SET fx_phase='CONFIRMING'"), /rapyd_confirmation_reviewed/);
    // A covered review already bound to another approval cannot be consumed by this one.
    const covered = await reviewed(fx, costs);
    assert.equal(covered.status, "COVERED");
    await database.query(
      "INSERT INTO rapyd_confirmation_approvals (review_digest, approval_digest, approver, approval_expiry, signature) VALUES ($1,$2,$3,$4,$5)",
      [covered.digest, DOCUMENT, APPROVER.address.toLowerCase(), covered.expiresAt.toString(), "0x" + "1".repeat(130)],
    );
    await fx.client.confirmTransfer!(TRANSFER, BigInt(fx.now() + 100));
    assert.equal(fx.state.confirms, 0);
    assert.deepEqual(await fence(database), { fx_phase: "AWAITING_CONFIRMATION", economics_review: null });
  }));
});
