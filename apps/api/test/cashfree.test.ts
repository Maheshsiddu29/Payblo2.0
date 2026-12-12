import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderStatus, type Address, type Bytes32 } from "@payblo/shared";
import { createHmac } from "node:crypto";
import { keccak256, toBytes } from "viem";
import {
  ProviderError,
  createCashfreeClient,
  providerRefHashFor,
  transferIdFor,
  verifyCashfreeWebhook,
} from "../src/providers/cashfree.ts";
import type { FetchLike } from "../src/providers/cashfree.ts";
import { payoutReference } from "../src/handlers.ts";

const CONFIG = { baseUrl: "https://sandbox.cashfree.com", clientId: "client", clientSecret: "secret" };
const REQUEST = { transferId: "pb_example_1", amountInrPaise: 123_456n, recipient: "someone@upi" };
const EVIDENCE = {
  transfer_id: REQUEST.transferId,
  cf_transfer_id: "cf999",
  transfer_amount: 1234.56,
  transfer_currency: "INR",
  transfer_mode: "upi",
  beneficiary_details: { beneficiary_instrument_details: { vpa: REQUEST.recipient } },
  status: "SUCCESS",
  status_code: "COMPLETED",
};

/** Records the supplied HTTP request and returns the fixture response.
 * Inputs: response - HTTP status and JSON.
 * Returns: fake fetch and collected calls.
 * Errors: None.
 */
function fakeFetch(response: { status: number; body: unknown }): { fetch: FetchLike; calls: unknown[] } {
  const calls: unknown[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { status: response.status, json: async () => response.body };
  };
  return { fetch, calls };
}

describe("Cashfree sandbox evidence", () => {
  it("uses the v2 header, numeric rupees and nested UPI instrument", async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: EVIDENCE });
    const result = await createCashfreeClient(CONFIG, fetch).initiateTransfer(REQUEST);
    assert.equal(result.providerEventId, "cf999");
    const call = calls[0] as { url: string; init: { method: string; body?: string; headers: Record<string, string> } };
    assert.equal(call.url, "https://sandbox.cashfree.com/payout/transfers");
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.headers["x-api-version"], "2024-01-01");
    const body = JSON.parse(call.init.body ?? "{}");
    assert.equal(body.transfer_amount, 1234.56);
    assert.equal(body.transfer_currency, "INR");
    assert.equal(body.beneficiary_details.beneficiary_instrument_details.vpa, "someone@upi");
  });

  it("rejects wrong provider host, transfer ID and response ID", async () => {
    const { fetch, calls } = fakeFetch({ status: 200, body: { ...EVIDENCE, transfer_id: "other" } });
    assert.throws(() => createCashfreeClient({ ...CONFIG, baseUrl: "https://cashfree.example" }, fetch), ProviderError);
    const client = createCashfreeClient(CONFIG, fetch);
    await assert.rejects(() => client.initiateTransfer({ ...REQUEST, transferId: "order:1" }), ProviderError);
    assert.equal(calls.length, 0);
    await assert.rejects(() => client.initiateTransfer(REQUEST), ProviderError);
  });

  it("rejects non-2xx, missing ID and malformed JSON", async () => {
    for (const fixture of [{ status: 500, body: EVIDENCE }, { status: 200, body: {} }]) {
      await assert.rejects(() => createCashfreeClient(CONFIG, fakeFetch(fixture).fetch).initiateTransfer(REQUEST), ProviderError);
    }
    const fetch: FetchLike = async () => ({ status: 200, json: async () => { throw new Error("not json"); } });
    await assert.rejects(() => createCashfreeClient(CONFIG, fetch).initiateTransfer(REQUEST), ProviderError);
  });

  it("only considers a matched SUCCESS/COMPLETED transfer final", async () => {
    for (const [status, code, expected] of [
      ["RECEIVED", "RECEIVED", ProviderStatus.PENDING],
      ["PENDING", "PENDING", ProviderStatus.PENDING],
      ["SUCCESS", "SENT_TO_BENEFICIARY", ProviderStatus.PENDING],
      ["SUCCESS", "COMPLETED", ProviderStatus.SUCCESS],
      ["FAILED", "FAILED", ProviderStatus.PENDING],
      ["FAILED", "INVALID_BENE_VPA", ProviderStatus.FINAL_FAILURE],
      ["FAILED", "INSUFFICIENT_BALANCE", ProviderStatus.FINAL_FAILURE],
      ["PENDING", "INSUFFICIENT_BALANCE", ProviderStatus.PENDING],
      ["REVERSED", "REVERSED", ProviderStatus.PENDING],
      ["REJECTED", "REJECTED", ProviderStatus.PENDING],
      ["UNKNOWN", "UNKNOWN", ProviderStatus.PENDING],
    ] as const) {
      const { fetch } = fakeFetch({ status: 200, body: { ...EVIDENCE, status, status_code: code } });
      assert.equal((await createCashfreeClient(CONFIG, fetch).getTransferStatus(REQUEST)).status, expected);
    }
  });

  /**
   * Checks normalized evidence without changing the Cashfree HTTP v2 request or paid-state rules.
   * Inputs: None. Returns: Nothing. Errors: AssertionError for a wrong digest, currency or completion state.
   */
  async function verifyNormalizedEvidence() {
    const raw = JSON.stringify({ ...EVIDENCE, paid_amount: 1234.55 }, null, 2);
    const transport: FetchLike = async () => new Response(raw);
    const client = createCashfreeClient(CONFIG, transport);
    const request = { transferId: REQUEST.transferId, recipient: REQUEST.recipient,
      payout: { currency: "INR" as const, minor: REQUEST.amountInrPaise } };
    const submitted = await client.initiateTransfer(request);
    assert.equal(submitted.evidence?.source, "acknowledgement");
    assert.equal(submitted.evidence?.state, "SUBMITTED");
    const read = await client.getTransferStatus(request);
    assert.equal(read.status, ProviderStatus.UNKNOWN);
    assert.equal(read.evidence?.state, "PARTIALLY_PAID");
    assert.equal(read.evidence?.rawStatus, "SUCCESS");
    assert.equal(read.evidence?.payloadDigest, keccak256(toBytes(raw)));
    assert.deepEqual(read.evidence?.paid, { currency: "INR", minor: 123_455n });
    await assert.rejects(client.initiateTransfer({ ...request, payout: { currency: "USDC", minor: 123_456n } }), ProviderError);
  }
  it("preserves raw Cashfree evidence while withholding completion for a partial amount", verifyNormalizedEvidence);

  it("allows omitted currency in the documented domestic UPI response", async () => {
    const { transfer_currency: _currency, ...body } = EVIDENCE;
    const { fetch } = fakeFetch({ status: 200, body });
    assert.equal((await createCashfreeClient(CONFIG, fetch).getTransferStatus(REQUEST)).status, ProviderStatus.SUCCESS);
  });

  it("rejects mismatches in ID, paise, currency, mode or recipient", async () => {
    for (const changed of [
      { transfer_id: "other" }, { transfer_amount: 1234.57 }, { transfer_amount: "1234.5601" },
      { transfer_currency: "USD" }, { transfer_mode: "banktransfer" },
      { beneficiary_details: { beneficiary_instrument_details: { vpa: "other@upi" } } },
      { status_code: undefined },
    ]) {
      const { fetch } = fakeFetch({ status: 200, body: { ...EVIDENCE, ...changed } });
      await assert.rejects(() => createCashfreeClient(CONFIG, fetch).getTransferStatus(REQUEST), ProviderError);
    }
  });

  it("uses distinct observation identities for pending and completed reads", async () => {
    const pending = await createCashfreeClient(CONFIG, fakeFetch({ status: 200, body: {
      ...EVIDENCE, status: "PENDING", status_code: "PENDING",
    } }).fetch).getTransferStatus(REQUEST);
    const completed = await createCashfreeClient(CONFIG, fakeFetch({ status: 200, body: EVIDENCE }).fetch).getTransferStatus(REQUEST);
    assert.notEqual(pending.providerEventId, completed.providerEventId);
  });

  it("records reported charges and tax in paise and leaves unreported charges unverified", async () => {
    const reported = await createCashfreeClient(CONFIG, fakeFetch({ status: 200, body: {
      ...EVIDENCE, transfer_service_charge: 1, transfer_service_tax: 0.18,
    } }).fetch).getTransferStatus(REQUEST);
    assert.equal(reported.serviceChargePaise, 100n);
    assert.equal(reported.serviceTaxPaise, 18n);
    const { transfer_service_charge: _charge, transfer_service_tax: _tax, ...silent } = EVIDENCE as Record<string, unknown>;
    const unreported = await createCashfreeClient(CONFIG, fakeFetch({ status: 200, body: silent }).fetch).getTransferStatus(REQUEST);
    assert.equal(unreported.serviceChargePaise, null);
    assert.equal(unreported.serviceTaxPaise, null);
    const odd = await createCashfreeClient(CONFIG, fakeFetch({ status: 200, body: { ...EVIDENCE, transfer_service_charge: 1.005 } }).fetch).getTransferStatus(REQUEST);
    assert.equal(odd.serviceChargePaise, null);
  });

  it("verifies funding through the documented balance endpoint and never assumes it", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const sequence = (responses: { status: number; body: unknown }[]): FetchLike => async (url, init) => {
      calls.push({ url, headers: init.headers });
      const next = responses.shift() ?? { status: 500, body: {} };
      return { status: next.status, json: async () => next.body };
    };
    const funded = await createCashfreeClient(CONFIG, sequence([
      { status: 200, body: { status: "SUCCESS", data: { token: "t-1" } } },
      { status: 200, body: { status: "SUCCESS", subCode: "200", data: { balance: "214735.50", availableBalance: "173980.5" } } },
    ])).getBalance!();
    assert.deepEqual(funded, { status: "VERIFIED", availablePaise: 17_398_050n, ledgerPaise: 21_473_550n });
    assert.equal(calls[0]?.url, "https://payout-gamma.cashfree.com/payout/v1/authorize");
    assert.equal(calls[1]?.url, "https://payout-gamma.cashfree.com/payout/v1/getBalance");
    assert.equal(calls[1]?.headers.Authorization, "Bearer t-1");
    for (const responses of [
      [{ status: 200, body: { status: "SUCCESS", message: "Token is valid" } }],
      [{ status: 401, body: { status: "ERROR", subCode: "401" } }],
      [{ status: 200, body: { status: "SUCCESS", data: { token: "t" } } }, { status: 403, body: { status: "ERROR", subCode: "403" } }],
      [{ status: 200, body: { status: "SUCCESS", data: { token: "t" } } }, { status: 200, body: { status: "SUCCESS", data: { availableBalance: 100 } } }],
    ]) {
      const result = await createCashfreeClient(CONFIG, sequence([...responses])).getBalance!();
      assert.equal(result.status, "UNVERIFIED");
    }
    const offline: FetchLike = async () => { throw new TypeError("offline"); };
    assert.deepEqual(await createCashfreeClient(CONFIG, offline).getBalance!(), { status: "UNVERIFIED", reason: "BALANCE_REQUEST_FAILED" });
  });

  it("derives the same provider-compatible ID across retries but isolates scopes", () => {
    const vault = `0x${"11".repeat(20)}` as Address;
    const order = `0x${"22".repeat(32)}` as Bytes32;
    const reference = payoutReference(296n, vault, order, 1n);
    assert.match(reference.transferId, /^[A-Za-z0-9_]{1,40}$/);
    assert.deepEqual(reference, payoutReference(296n, vault, order, 1n));
    assert.notEqual(reference.transferId, payoutReference(296n, vault, order, 2n).transferId);
    assert.notEqual(reference.providerRefHash, payoutReference(295n, vault, order, 1n).providerRefHash);
  });
});

describe("Cashfree ambiguity handling", () => {
  it("reads a 404 status as UNKNOWN, not as a failure", async () => {
    const { fetch } = fakeFetch({ status: 404, body: { message: "not found" } });
    const client = createCashfreeClient(CONFIG, fetch);
    const result = await client.getTransferStatus({ ...REQUEST, transferId: "pb_missing" });
    assert.equal(result.status, ProviderStatus.UNKNOWN);
  });

  it("reads back an already-submitted transfer on 409 instead of submitting a new one", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, method: init.method });
      if (init.method === "POST") return { status: 409, json: async () => ({ message: "exists" }) };
      return { status: 200, json: async () => ({ ...EVIDENCE, cf_transfer_id: "cf-first", status: "PENDING", transfer_id: "pb_same", transfer_amount: 1, beneficiary_details: {} }) };
    };
    const client = createCashfreeClient(CONFIG, fetch);
    const result = await client.initiateTransfer({
      transferId: "pb_same",
      amountInrPaise: 100n,
      recipient: "a@upi",
    });
    assert.equal(result.providerEventId, "cf-first");
    assert.deepEqual(
      calls.map((call) => call.method),
      ["POST", "GET"],
    );
  });
});

describe("transfer and reference ids", () => {
  const ORDER = `0x${"ab".repeat(32)}` as const;

  it("derives the same short transfer id for the same order and attempt", () => {
    const id = transferIdFor(ORDER, 1n);
    assert.equal(id, transferIdFor(ORDER, 1n));
    assert.match(id, /^pb_[0-9a-f]{32}$/);
  });

  it("derives a different transfer id for a different attempt", () => {
    assert.notEqual(transferIdFor(ORDER, 1n), transferIdFor(ORDER, 2n));
  });

  it("never lets simulator and sandbox references collide for the same transfer id", () => {
    const id = transferIdFor(ORDER, 1n);
    assert.notEqual(providerRefHashFor("cashfree", id), providerRefHashFor("cashfree-simulator", id));
  });
});

describe("verifyCashfreeWebhook", () => {
  const SECRET = "secret";
  const BODY = '{"data":{"transfer_id":"pb_1"}}';
  const TS = "1733450000000";
  const SIGNATURE = createHmac("sha256", SECRET).update(TS + BODY).digest("base64");

  it("accepts a signature over the exact timestamp and body", () => {
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, TS, SIGNATURE), true);
  });

  it("rejects a changed body, a changed timestamp, a wrong secret and garbage", () => {
    assert.equal(verifyCashfreeWebhook(SECRET, `${BODY} `, TS, SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, "1", SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook("other", BODY, TS, SIGNATURE), false);
    assert.equal(verifyCashfreeWebhook(SECRET, BODY, TS, "not-base64!"), false);
  });
});
