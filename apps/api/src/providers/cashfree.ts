import { createHmac, timingSafeEqual } from "node:crypto";
import { keccak256, toBytes } from "viem";
import { ProviderStatus } from "@payblo/shared";
import { payoutCapabilities, requestedPayout, type Funding, type PayoutClient, type TransferRequest,
  type TransferReceipt, type TransferStatus, type TransferStatusValue } from "./payout.ts";

/** Raised when Cashfree's sandbox could not be reached or answered oddly. Distinct from a validation error: this is an infrastructure failure, not the caller's to fix. */
export class ProviderError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ProviderError";
  }
}

/** Cashfree sandbox settings. */
export type CashfreeConfig = {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
};

export type { Funding, PayoutClient, TransferRequest, TransferStatus, TransferStatusValue } from "./payout.ts";
export { providerIdOf, providerRefHashFor, transferIdFor } from "./payout.ts";

/** Sandbox host of Cashfree's authorize and Get Balance endpoints, as documented. */
export const CASHFREE_SANDBOX_BALANCE_HOST = "https://payout-gamma.cashfree.com";

/** Provider statuses and references remain distinct from the Cashfree simulator. */
export type CashfreeClient = PayoutClient & { provider: "cashfree" | "cashfree-simulator" };

/**
 * The HTTP transport a CashfreeClient sends through. Narrowed from the
 * global fetch signature so a test can supply a fake one and nothing here
 * ever reaches the network under test.
 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: () => Promise<unknown>; text?: () => Promise<string> }>;

/**
 * Builds a CashfreeClient against the sandbox Payouts API.
 *
 * Matches the documented Payouts v2 shape and pins API version 2024-01-01.
 * The real sandbox response still needs verification with credentials.
 *
 * Inputs:
 *   config - Sandbox base URL and client credentials. Never logged.
 *   fetchImpl - HTTP transport. Pass a fake one in tests.
 *
 * Returns:
 *   A client that calls the sandbox over fetchImpl.
 *
 * Errors: None building it. Its methods throw ProviderError.
 */
export function createCashfreeClient(config: CashfreeConfig, fetchImpl: FetchLike): CashfreeClient {
  if (config.baseUrl !== "https://sandbox.cashfree.com") {
    throw new ProviderError("Only the Cashfree sandbox endpoint is allowed");
  }
  const headers = {
    "x-api-version": "2024-01-01",
    "Content-Type": "application/json",
    "X-Client-Id": config.clientId,
    "X-Client-Secret": config.clientSecret,
  };

  const client: CashfreeClient = {
    provider: "cashfree",
    capabilities: payoutCapabilities("cashfree", "upi", "INR", "INR", "none")!,
    validateRecipient: validateTransferRequest,

    /**
     * Verifies the signature over an unparsed Cashfree webhook.
     * Inputs: input - Raw body, timestamp and signature. Returns: Signature validity. Errors: None.
     */
    verifyWebhook(input) {
      return verifyCashfreeWebhook(config.clientSecret, input.rawBody, input.timestamp, input.signature);
    },

    /**
     * Submits once using the stable transfer ID and reads back exact evidence on conflict.
     * Inputs: request - Authorized INR payment. Returns: Provider acknowledgement.
     * Errors: ProviderError - Unusable or conflicting response.
     */
    async initiateTransfer(request: TransferRequest): Promise<TransferReceipt> {
      validateTransferRequest(request);
      const response = await fetchImpl(`${config.baseUrl}/payout/transfers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          transfer_id: request.transferId,
          transfer_amount: Number(inrPaiseToRupeeString(requestedPayout(request).minor)),
          transfer_currency: "INR",
          transfer_mode: "upi",
          beneficiary_details: {
            beneficiary_name: "Payblo sandbox recipient",
            beneficiary_instrument_details: { vpa: request.recipient },
          },
        }),
      });
      // A 409 means this transfer id was already submitted. The id is stable
      // per attempt, so that is our own earlier submission: read it back
      // rather than treat it as a failure or submit anything new.
      if (response.status === 409) {
        const existing = await readStatus(request, true);
        if (existing.status === ProviderStatus.UNKNOWN) throw new ProviderError("Existing transfer could not be verified");
        return { providerEventId: existing.providerEventId };
      }
      const { body, payloadDigest } = await readCashfreeEvidence(response, "initiateTransfer");
      if (body.transfer_id !== request.transferId) throw new ProviderError("Cashfree transfer ID mismatch");
      const providerEventId = stringField(body, "cf_transfer_id", "initiateTransfer");
      return { providerEventId, evidence: {
        state: "SUBMITTED", source: "acknowledgement", rawStatus: String(body.status ?? "UNKNOWN"),
        payloadDigest, providerReference: providerEventId,
        observedAt: Math.floor(Date.now() / 1000), providerCreatedAt: null, providerPaidAt: null, paid: null,
      } };
    },

    getTransferStatus: readStatus,

    async getBalance(): Promise<Funding> {
      try {
        const authorized = await fetchImpl(`${CASHFREE_SANDBOX_BALANCE_HOST}/payout/v1/authorize`, {
          method: "POST",
          headers: { "X-Client-Id": config.clientId, "X-Client-Secret": config.clientSecret },
        });
        const auth = await authorized.json() as { status?: unknown; data?: { token?: unknown } };
        // The documented authorize schema does not name the token field. data.token is read, and
        // anything else leaves funding unverified rather than assumed.
        const token = auth.status === "SUCCESS" && typeof auth.data?.token === "string" ? auth.data.token : null;
        if (authorized.status !== 200 || token === null) return { status: "UNVERIFIED", reason: "AUTHORIZE_TOKEN_UNAVAILABLE" };
        const response = await fetchImpl(`${CASHFREE_SANDBOX_BALANCE_HOST}/payout/v1/getBalance`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        });
        const body = await response.json() as { status?: unknown; data?: { balance?: unknown; availableBalance?: unknown } };
        const available = rupeeStringToPaise(body.data?.availableBalance);
        const ledger = rupeeStringToPaise(body.data?.balance);
        if (response.status !== 200 || body.status !== "SUCCESS" || available === null || ledger === null) {
          return { status: "UNVERIFIED", reason: "BALANCE_UNAVAILABLE" };
        }
        return { status: "VERIFIED", availablePaise: available, ledgerPaise: ledger };
      } catch {
        return { status: "UNVERIFIED", reason: "BALANCE_REQUEST_FAILED" };
      }
    },
  };
  return client;

  /**
   * Reads and validates status evidence for the exact authorized transfer.
   *
   * Inputs:
   *   request - Merchant transfer ID, amount in paise, and destination.
   *   existing - Keep the transfer ID when recovering an already accepted initiation.
   *
   * Returns: Verified evidence or UNKNOWN when the provider has no record.
   *
   * Errors: ProviderError - The request, provider response, or transfer evidence is invalid.
   */
  async function readStatus(request: TransferRequest, existing = false): Promise<TransferStatus> {
    validateTransferRequest(request);
    const response = await fetchImpl(
      `${config.baseUrl}/payout/transfers?transfer_id=${encodeURIComponent(request.transferId)}`,
      { method: "GET", headers },
    );
    if (response.status === 404) return { status: ProviderStatus.UNKNOWN, providerEventId: `${request.transferId}:not-found` };
    const { body, payloadDigest } = await readCashfreeEvidence(response, "getTransferStatus");
    const providerEventId = stringField(body, "cf_transfer_id", "getTransferStatus");
    const rawStatus = stringField(body, "status", "getTransferStatus");
    const code = stringField(body, "status_code", "getTransferStatus");
    const claimed = mapStatus(rawStatus, code);
    verifyStatus(body, request, claimed !== ProviderStatus.PENDING);
    const expectedPaise = requestedPayout(request).minor;
    const reportedPaid = reportedPaise(body.paid_amount);
    const partial = reportedPaid !== null && reportedPaid > 0n && reportedPaid < expectedPaise;
    // Legacy Cashfree status has no paid_amount. When one is supplied, any disagreement blocks attestation.
    const inconsistent = body.paid_amount !== undefined && (
      reportedPaid === null || (claimed === ProviderStatus.SUCCESS && reportedPaid !== expectedPaise) ||
      (claimed === ProviderStatus.FINAL_FAILURE && reportedPaid !== 0n));
    const status = partial || inconsistent ? ProviderStatus.UNKNOWN : claimed;
    const paid = reportedPaid ?? (status === ProviderStatus.SUCCESS ? expectedPaise : null);
    // Each distinct status observation has its own identity; cf_transfer_id
    // is a transfer identifier, not an event identifier.
    return {
      status,
      providerEventId: existing ? providerEventId : payloadDigest,
      evidence: {
        state: partial ? "PARTIALLY_PAID" : status === ProviderStatus.SUCCESS ? "VERIFIED_PAID" :
          status === ProviderStatus.FINAL_FAILURE ? "VERIFIED_FAILED" :
            status === ProviderStatus.PENDING ? "PROCESSING" : "UNCERTAIN",
        source: "independent", rawStatus, rawCode: code, payloadDigest, providerReference: providerEventId,
        observedAt: Math.floor(Date.now() / 1000), providerCreatedAt: null, providerPaidAt: null,
        paid: paid === null ? null : { currency: "INR", minor: paid },
      },
      serviceChargePaise: reportedPaise(body.transfer_service_charge),
      serviceTaxPaise: reportedPaise(body.transfer_service_tax),
    };
  }
}

/**
 * Converts a documented balance string such as "173980.50" to paise.
 *
 * Inputs:
 *   value - Balance as Cashfree returns it.
 *
 * Returns:
 *   Paise, or null when the value is not a non-negative amount with at most two decimals.
 *
 * Errors: None.
 */
function rupeeStringToPaise(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole ?? "0") * 100n + BigInt(fraction.padEnd(2, "0"));
}

/**
 * Converts a reported charge or tax to paise.
 *
 * Inputs:
 *   value - transfer_service_charge or transfer_service_tax, a number or numeric string.
 *
 * Returns:
 *   Paise, or null when absent or not an amount with at most two decimals.
 *
 * Errors: None.
 */
function reportedPaise(value: unknown): bigint | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  return rupeeStringToPaise(String(value));
}

/**
 * Formats INR paise exactly before converting to the API's numeric rupees.
}

/**
 * Checks a Cashfree webhook's signature over its exact raw body.
 *
 * Cashfree signs base64(HMAC-SHA256(timestamp + rawBody, clientSecret)) and
 * sends it in x-webhook-signature with the timestamp in
 * x-webhook-timestamp. This follows Cashfree's documented scheme and has not
 * been checked against a real sandbox callback yet. The comparison is
 * constant-time.
 *
 * Inputs:
 *   clientSecret - The sandbox client secret.
 *   rawBody - The request body exactly as received, before any parsing.
 *   timestamp - x-webhook-timestamp.
 *   signature - x-webhook-signature.
 *
 * Returns:
 *   True only when the signature matches.
 *
 * Errors: None.
 */
export function verifyCashfreeWebhook(
  clientSecret: string,
  rawBody: string,
  timestamp: string,
  signature: string,
): boolean {
  const expected = createHmac("sha256", clientSecret).update(timestamp + rawBody).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Maps a Cashfree status string onto a provider status, without throwing.
 * For a webhook's claimed status, which is recorded as evidence but never
 * acted on: anything unrecognized is UNKNOWN.
 *
 * Inputs:
 *   rawStatus - Cashfree's own status string.
 *
 * Returns:
 *   The matching status, or UNKNOWN.
 *
 * Errors: None.
 */
export function mapClaimedStatus(rawStatus: string): TransferStatusValue {
  if (rawStatus === "RECEIVED" || rawStatus === "PENDING") return ProviderStatus.PENDING;
  if (rawStatus === "SUCCESS") return ProviderStatus.SUCCESS;
  if (rawStatus === "REJECTED" || rawStatus === "REVERSED" || rawStatus === "FAILED") return ProviderStatus.FINAL_FAILURE;
  return ProviderStatus.UNKNOWN;
}

/**
 * Turns INR paise into the decimal rupee string Cashfree's API expects.
 *
 * Inputs:
 *   amountInrPaise - Whole paise. 100 paise is one rupee.
 *
 * Returns:
 *   A decimal string with exactly two fraction digits, e.g. "1234.56".
 *
 * Errors: None.
 */
function inrPaiseToRupeeString(amountInrPaise: bigint): string {
  const rupees = amountInrPaise / 100n;
  const paise = amountInrPaise % 100n;
  return `${rupees.toString()}.${paise.toString().padStart(2, "0")}`;
}

/**
 * Validates the exact sandbox request before either provider call.
 * Inputs: request - Stable transfer ID, integer paise and normalized VPA.
 * Returns: nothing.
 * Errors: ProviderError - Invalid ID, VPA or amount below one rupee or not exactly representable.
 */
export function validateTransferRequest(request: TransferRequest): void {
  const { currency, minor } = requestedPayout(request);
  const amount = Number(inrPaiseToRupeeString(minor));
  if (currency !== "INR" || !/^[A-Za-z0-9_]{1,40}$/.test(request.transferId) ||
      minor < 100n || !Number.isSafeInteger(Number(minor)) ||
      !Number.isFinite(amount) || Math.round(amount * 100) !== Number(minor) ||
      !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/.test(request.recipient)) {
    throw new ProviderError("Invalid Cashfree transfer ID or amount");
  }
}

/**
 * Checks provider evidence against the requested transfer, not only its status.
 * Inputs: body - Provider response; request - Exact authorized payout;
 *         terminal - Whether evidence will authorize an attestation.
 * Returns: nothing.
 * Errors: ProviderError - Missing or mismatched evidence. Never attest on it.
 */
function verifyStatus(body: Record<string, unknown>, request: TransferRequest, terminal: boolean): void {
  const details = body.beneficiary_details as { beneficiary_instrument_details?: { vpa?: unknown } } | undefined;
  const amount = body.transfer_amount;
  if (body.transfer_id !== request.transferId ||
      (typeof amount !== "number" && typeof amount !== "string") ||
      !/^\d+(?:\.\d{1,2})?$/.test(String(amount)) ||
      Number(amount) !== Number(inrPaiseToRupeeString(requestedPayout(request).minor)) ||
      // Currency is not in Cashfree's documented status response.
      // This adapter sends INR only, to the domestic UPI endpoint.
      (body.transfer_currency !== undefined && body.transfer_currency !== "INR") ||
      String(body.transfer_mode).toLowerCase() !== "upi" ||
      ((terminal || details?.beneficiary_instrument_details?.vpa !== undefined) &&
        details?.beneficiary_instrument_details?.vpa !== request.recipient)) {
    throw new ProviderError("Cashfree evidence does not match the authorized payout");
  }
}

/**
 * Only clearly documented non-payment codes are final failures.
 * Unknown, timeout, reversed and approval states remain locked.
 * Inputs: rawStatus - Provider status; code - Provider status code.
 * Returns: pending, confirmed success, or verified final failure.
 * Errors: None.
 */
function mapStatus(rawStatus: string, code: string): TransferStatus["status"] {
  if (rawStatus === "SUCCESS" && code === "COMPLETED") return ProviderStatus.SUCCESS;
  if (rawStatus === "FAILED" && ["INVALID_BENE_VPA", "INSUFFICIENT_BALANCE", "RETURNED_FROM_BENEFICIARY", "BENE"].includes(code)) {
    return ProviderStatus.FINAL_FAILURE;
  }
  return ProviderStatus.PENDING;
}

/**
 * Captures the exact response digest when the transport exposes raw text.
 * Inputs: response - Cashfree HTTP response. operation - Safe operation label.
 * Returns: Parsed object and digest. Errors: ProviderError on unusable evidence.
 */
async function readCashfreeEvidence(response: Awaited<ReturnType<FetchLike>>, operation: string) {
  const raw = response.text === undefined ? null : await response.text();
  const body = await parseJsonOrThrow(raw === null ? response : {
    status: response.status,
    json: async () => JSON.parse(raw),
  }, operation);
  return { body, payloadDigest: keccak256(toBytes(raw ?? JSON.stringify(body))) };
}

/**
 * Reads a response body as JSON, treating a non-2xx status or a body that
 * is not an object as an infrastructure failure.
 *
 * Inputs:
 *   response - What fetchImpl returned.
 *   operation - Name of the call, for the error message only.
 *
 * Returns:
 *   The parsed body.
 *
 * Errors:
 *   ProviderError - If the status is not 2xx, or the body cannot be parsed
 *   as a JSON object.
 */
async function parseJsonOrThrow(
  response: { status: number; json: () => Promise<unknown> },
  operation: string,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ProviderError(`Cashfree ${operation} returned a body that was not JSON`, error);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ProviderError(`Cashfree ${operation} failed with status ${response.status}`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ProviderError(`Cashfree ${operation} returned a body that was not a JSON object`);
  }
  return body as Record<string, unknown>;
}

/**
 * Reads a required string field from a parsed Cashfree response.
 *
 * Inputs:
 *   body - Parsed JSON object.
 *   field - Field name to read.
 *   operation - Name of the call, for the error message only.
 *
 * Returns:
 *   The field's string value.
 *
 * Errors:
 *   ProviderError - If the field is missing or not a string.
 */
function stringField(body: Record<string, unknown>, field: string, operation: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new ProviderError(`Cashfree ${operation} response is missing "${field}"`);
  }
  return value;
}
