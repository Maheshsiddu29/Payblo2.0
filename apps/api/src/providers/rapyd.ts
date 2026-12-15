import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { ProviderStatus, parseAddress, type Bytes32 } from "@payblo/shared";
import { keccak256, parseAbi, recoverAddress, toBytes, type Hex, type PublicClient } from "viem";
import { RAPYD_SANDBOX_LIMITS } from "../market/rapyd-pricing.ts";
import {
  RAPYD_SANDBOX_ORIGIN as ORIGIN, hashRapydConfirmation, rapydMerchantReference, rapydProfileHash,
  verifyRapydCommitment, type RapydPolicyInput, type RapydPolicySource,
} from "../market/rapyd-policy.ts";
import {
  buildRapydReview, persistRapydReview, readFeeSplit, readRapydCostConfig, readRapydReview, readSignedQuote,
  type RapydReview, type RapydReviewEvidence, type RapydReviewReference,
} from "../market/rapyd-review.ts";
import {
  assertRapydDemoVault, RAPYD_DEMO_MODEL_USD_CENTS, RAPYD_DEMO_PAISE, RAPYD_DEMO_USDC_FLOOR_E8,
  verifyRapydDemoApproval, type RapydDemoApproval,
} from "../market/rapyd-sandbox.ts";
import {
  payoutCapabilities, providerRefHashFor, requestedPayout, type FxMode, type PaymentEvidence, type PaymentState, type PayoutClient,
  type ProviderQuote, type TransferReceipt, type TransferRequest, type TransferStatus,
} from "./payout.ts";

const TRANSFER_ID = /^pb_[0-9a-f]{37}$/;
const METHOD = /^in_[a-z0-9_]{1,77}$/;
const PAYOUT_ID = /^payout_[0-9a-f]{32}$/;
const ENTITY_ID = /^(?:sender|beneficiary|ewallet)_[0-9a-f]{32}$/;
const WEBHOOK_ID = /^wh_[0-9a-f]{32}$/;
const MAX_TIMEOUT_MS = 10_000;
const RATE_SCALE = 10n ** 12n;
const BPS = 10_000n;

type EntityType = "company" | "individual";
type Data = Record<string, unknown>;
type StoredEvidence = Omit<PaymentEvidence, "paid"> & { paidMinor: string | null };
type FxApproval = {
  reference: string;
  inrPaise: bigint;
  maxDebitUsdCents: bigint;
  maxFeeUsdCents: bigint;
  maxMoveBps: bigint;
  providerTtlSeconds: number;
};
type FxBaseline = {
  observedAt: number;
  validUntil: number;
  rate: string;
  maxDebitUsdCents: string;
  maxFeeUsdCents: string;
  maxMoveBps: string;
  senderIndicationUsdCents?: string;
  commitmentDigest?: string;
  preconfirmationChargeUsdCents?: string;
};
type FxTerms = {
  createdAt: number;
  rate: string;
  senderUsdCents: string;
  feeUsdCents: string;
  debitUsdCents: string;
};
type StoredPayout = {
  request_digest: string;
  payout_id: string | null;
  fx_phase: "CREATING" | "AWAITING_CONFIRMATION" | "CONFIRMING" | "ACKNOWLEDGED" | null;
  fx_baseline: FxBaseline | null;
  fx_terms: FxTerms | null;
  create_evidence: (StoredEvidence & { termsDigest: string | null }) | null;
};

type Credentials = { accessKey: string; secretKey: string };
type Corridor = { senderCountry: string; senderCurrency: string; senderType: EntityType; beneficiaryType: EntityType };
export type RapydWebhookConfig = Credentials & { url: string };
export type RapydConfig = Credentials & Corridor & {
  method: string; beneficiaryId: string; senderId: string; walletId: string; webhookUrl?: string;
  options: Partial<Record<"purpose_code" | "beneficiary_relationship" | "statement_descriptor", string>>;
  fxApproval: FxApproval | null;
};

/** The Rapyd adapter. Only it can send the FX confirmation, and only after a persisted stage D review. */
export type RapydClient = PayoutClient & {
  provider: "rapyd";
  /**
   * Runs and persists the stage D economics review of the bound FX proposal for one order.
   * Inputs: transfer - Committed payout. orderId - Order the reference derives from.
   *   costConfigHash - Approved operating cost configuration. Returns: The persisted review.
   * Errors: RapydError when the payout, authorization, quote or configuration cannot be bound.
   */
  reviewEconomics(transfer: TransferRequest, orderId: Bytes32, costConfigHash: Hex): Promise<RapydReview>;
};

type RapydErrorKind = "validation" | "authentication" | "unavailable" | "rejected" | "uncertain" | "evidence";

/** Separates input, transport and outcome failures without attaching vendor bodies or secrets. */
export class RapydError extends Error {
  readonly kind: RapydErrorKind;
  readonly code?: string;
  readonly payloadDigest?: Bytes32;

  /**
   * Records a sanitized Rapyd failure.
   * Inputs: kind - Failure class. message - Safe explanation. code - Recognized provider code.
   *   payloadDigest - Digest of the provider response.
   * Returns: An error. Errors: None.
   */
  constructor(kind: RapydErrorKind, message: string, code?: string, payloadDigest?: Bytes32) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.payloadDigest = payloadDigest;
    this.name = "RapydError";
  }
}

/**
 * Reads the sandbox keys and the requested India bank corridor without needing saved entities.
 * Inputs: env - Server environment.
 * Returns: Validated credentials and corridor. Errors: RapydError for invalid settings.
 */
function readCorridor(env: NodeJS.ProcessEnv): Credentials & Corridor {
  const accessKey = env.RAPYD_ACCESS_KEY?.trim() ?? "";
  const secretKey = env.RAPYD_SECRET_KEY?.trim() ?? "";
  const senderCountry = env.RAPYD_SENDER_COUNTRY?.trim().toUpperCase() ?? "";
  const senderCurrency = env.RAPYD_SENDER_CURRENCY?.trim().toUpperCase() ?? "";
  const senderType = env.RAPYD_SENDER_ENTITY_TYPE?.trim() ?? "company";
  const beneficiaryType = env.RAPYD_BENEFICIARY_ENTITY_TYPE?.trim() ?? "individual";
  if (!/^[!-~]{1,200}$/.test(accessKey) || !/^[!-~]{1,200}$/.test(secretKey)) {
    throw new RapydError("validation", "Rapyd sandbox access and secret keys are required");
  }
  if (!/^[A-Z]{2}$/.test(senderCountry) || !/^[A-Z]{3}$/.test(senderCurrency) ||
      (senderType !== "company" && senderType !== "individual") ||
      (beneficiaryType !== "company" && beneficiaryType !== "individual")) {
    throw new RapydError("validation", "Rapyd sender country, currency and entity types must be valid");
  }
  return { accessKey, secretKey, senderCountry, senderCurrency, senderType, beneficiaryType };
}

/**
 * Pins execution to one discovered bank method and a saved sandbox beneficiary, sender and wallet.
 * Inputs: env - Server environment. Returns: Rapyd sandbox configuration.
 * Errors: RapydError - A configured setting is invalid.
 */
export function loadRapydConfig(env: NodeJS.ProcessEnv): RapydConfig {
  const corridor = readCorridor(env);
  const method = env.RAPYD_PAYOUT_METHOD?.trim() ?? "";
  const beneficiaryId = env.RAPYD_BENEFICIARY_ID?.trim() ?? "";
  const senderId = env.RAPYD_SENDER_ID?.trim() ?? "";
  const walletId = env.RAPYD_WALLET_ID?.trim() ?? "";
  const webhookUrl = env.RAPYD_WEBHOOK_URL?.trim() || undefined;
  if (!METHOD.test(method) ||
      !ENTITY_ID.test(beneficiaryId) || !beneficiaryId.startsWith("beneficiary_") ||
      !ENTITY_ID.test(senderId) || !senderId.startsWith("sender_") ||
      !ENTITY_ID.test(walletId) || !walletId.startsWith("ewallet_")) {
    throw new RapydError("validation", "Rapyd requires an India payout method and saved sandbox entity IDs");
  }
  if (webhookUrl !== undefined) {
    const url = URL.parse(webhookUrl);
    if (url === null || url.protocol !== "https:" || url.username || url.password ||
        url.pathname !== "/webhooks/payout" || url.search || url.hash) {
      throw new RapydError("validation", "RAPYD_WEBHOOK_URL must be the HTTPS /webhooks/payout endpoint");
    }
  }
  const options: RapydConfig["options"] = {};
  for (const [field, name] of [["purpose_code", "RAPYD_PURPOSE_CODE"],
    ["beneficiary_relationship", "RAPYD_BENEFICIARY_RELATIONSHIP"],
    ["statement_descriptor", "RAPYD_STATEMENT_DESCRIPTOR"]] as const) {
    const value = env[name]?.trim();
    if (!value) continue;
    if (value.length > (field === "statement_descriptor" ? 35 : 100) || /[\x00-\x1f\x7f]/.test(value)) {
      throw new RapydError("validation", "Invalid Rapyd payout option");
    }
    options[field] = value;
  }
  const fxApproval = readFxApproval(env);
  if (fxApproval !== null && corridor.senderCurrency !== "USD") {
    throw new RapydError("validation", "The approved Rapyd FX corridor must debit USD");
  }
  return { ...corridor, method, beneficiaryId, senderId, walletId, webhookUrl, options, fxApproval };
}

/**
 * Loads the explicit one-attempt approval. Setting a provider alone cannot start FX execution.
 * Inputs: env - Server settings, including the Rapyd-confirmed corridor minimum validity.
 * Returns: Approved limits or null. Errors: RapydError for incomplete or invalid approval.
 */
function readFxApproval(env: NodeJS.ProcessEnv): FxApproval | null {
  const reference = env.RAPYD_FX_APPROVED_REFERENCE?.trim() ?? "";
  if (!reference) return null;
  const values = [env.RAPYD_FX_APPROVED_INR_PAISE, env.RAPYD_FX_MAX_DEBIT_USD_CENTS,
    env.RAPYD_FX_MAX_FEE_USD_CENTS, env.RAPYD_FX_MAX_MOVE_BPS, env.RAPYD_FX_PROVIDER_TTL_SECONDS];
  if (!TRANSFER_ID.test(reference) || values.some((value) => !/^\d{1,12}$/.test(value ?? ""))) {
    throw new RapydError("validation", "Rapyd FX requires a single merchant reference and explicit amount, debit, fee, movement and validity limits");
  }
  const [inrPaise, maxDebitUsdCents, maxFeeUsdCents, maxMoveBps, ttl] = values.map((value) => BigInt(value!));
  const limits = RAPYD_SANDBOX_LIMITS;
  if (inrPaise !== limits.recipientPaise || maxDebitUsdCents! === 0n ||
      maxDebitUsdCents! > limits.providerDebitUsdCents || maxFeeUsdCents! >= maxDebitUsdCents! ||
      maxFeeUsdCents! > limits.providerFeeUsdCents || maxMoveBps! > limits.fxMovementBps ||
      ttl! <= BigInt(MAX_TIMEOUT_MS / 1000) || ttl! > limits.rateAgeSeconds) {
    throw new RapydError("validation", "Rapyd FX approval limits are invalid");
  }
  return { reference, inrPaise: inrPaise!, maxDebitUsdCents: maxDebitUsdCents!,
    maxFeeUsdCents: maxFeeUsdCents!, maxMoveBps: maxMoveBps!, providerTtlSeconds: Number(ttl) };
}

/**
 * Computes the documented Rapyd encoding of an HMAC-SHA256 digest.
 * Inputs: credentials - Sandbox keys. prefix - Method plus path, or the webhook URL.
 *   salt, timestamp, body - Exact signed strings. Returns: Base64 signature.
 * Errors: None.
 */
function signature(credentials: Credentials, prefix: string, salt: string, timestamp: string, body: string): string {
  const { accessKey, secretKey } = credentials;
  const hex = createHmac("sha256", secretKey).update(prefix + salt + timestamp + accessKey + secretKey + body).digest("hex");
  return Buffer.from(hex, "ascii").toString("base64");
}

/**
 * Webhook salt: Rapyd sends Base64 text (letters, digits, '+', '/', up to two '=' of padding), for example
 * 24 characters for 16 random bytes. Bounded to 64 characters. The salt is part of the signed string, so
 * accepting its real alphabet does not weaken the HMAC check.
 */
const WEBHOOK_SALT = /^(?=.{1,64}$)[A-Za-z0-9+/]+={0,2}$/;

/** Why a webhook was refused. Safe to log: categories only, never values. */
export type RapydWebhookRejection =
  | "MISSING_HEADER" | "SALT_FORMAT" | "TIMESTAMP_FORMAT" | "TIMESTAMP_SKEW" | "SIGNATURE_FORMAT" | "SIGNATURE_MISMATCH";

/**
 * Checks exact webhook bytes against the registered URL and rejects stale or malformed deliveries.
 * The signed string is url + salt + timestamp + access_key + secret_key + body (no HTTP method), and the
 * signature is Base64 of the lowercase hex HMAC-SHA256 digest, compared in constant time.
 * Inputs: config - Keys and registered URL. body - Raw JSON. headers - HTTP headers.
 *   nowSeconds - Unix seconds. Returns: ok, or the rejection category. Errors: None.
 */
export function checkRapydWebhook(
  config: RapydWebhookConfig, body: string, headers: Record<string, unknown>, nowSeconds = Math.floor(Date.now() / 1000),
): { ok: true } | { ok: false; reason: RapydWebhookRejection } {
  const { salt, timestamp, signature: supplied } = headers;
  if (typeof salt !== "string" || typeof timestamp !== "string" || typeof supplied !== "string") return { ok: false, reason: "MISSING_HEADER" };
  if (!WEBHOOK_SALT.test(salt)) return { ok: false, reason: "SALT_FORMAT" };
  if (!/^\d{10}$/.test(timestamp)) return { ok: false, reason: "TIMESTAMP_FORMAT" };
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return { ok: false, reason: "TIMESTAMP_SKEW" };
  if (!/^[A-Za-z0-9+/]{86}==$/.test(supplied)) return { ok: false, reason: "SIGNATURE_FORMAT" };
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(signature(config, config.url, salt, timestamp, body)))
    ? { ok: true } : { ok: false, reason: "SIGNATURE_MISMATCH" };
}

/**
 * Verifies exact webhook bytes against the registered URL and rejects stale or malformed deliveries.
 * Inputs: config - Keys and registered URL. body - Raw JSON. headers - HTTP headers.
 *   nowSeconds - Unix seconds. Returns: Whether the signature is valid. Errors: None.
 */
export function verifyRapydWebhook(
  config: RapydWebhookConfig, body: string, headers: Record<string, unknown>, nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  return checkRapydWebhook(config, body, headers, nowSeconds).ok;
}

/** Character classes present in a header value. */
type CharClasses = { alnum: boolean; plus: boolean; slash: boolean; equals: boolean; dash: boolean; underscore: boolean; other: boolean };

/**
 * Bounded, sanitized shape of a webhook's authentication headers, for diagnosing refusals. Lengths
 * (capped), character classes and timestamp skew only: never a salt, signature, key or body.
 * Inputs: headers - HTTP headers. bodyLength - Raw body length. nowSeconds - Unix seconds.
 * Returns: The shape. Errors: None.
 */
export function rapydWebhookHeaderShape(headers: Record<string, unknown>, bodyLength: number, nowSeconds = Math.floor(Date.now() / 1000)) {
  const classes = (v: string): CharClasses => ({
    alnum: /[A-Za-z0-9]/.test(v), plus: v.includes("+"), slash: v.includes("/"), equals: v.includes("="),
    dash: v.includes("-"), underscore: v.includes("_"), other: /[^A-Za-z0-9+/=_-]/.test(v),
  });
  const field = (name: string) => {
    const v = headers[name];
    return typeof v === "string" ? { present: true, length: Math.min(v.length, 999), classes: classes(v) } : { present: false };
  };
  const ts = headers.timestamp;
  const tsDigits = typeof ts === "string" && /^\d{1,16}$/.test(ts);
  const skew = tsDigits && ts.length === 10 ? Math.max(-99_999, Math.min(99_999, nowSeconds - Number(ts))) : null;
  const contentType = typeof headers["content-type"] === "string"
    ? headers["content-type"].split(";")[0]!.trim().toLowerCase().replace(/[^a-z0-9/+.-]/g, "").slice(0, 40) : null;
  return {
    salt: field("salt"), signature: field("signature"),
    timestamp: { present: typeof ts === "string", digitsOnly: tsDigits, length: typeof ts === "string" ? Math.min(ts.length, 999) : 0, skewSeconds: skew },
    accessKeyHeaderPresent: typeof headers.access_key === "string",
    contentType, bodyLength: Math.min(bodyLength, 1_000_000),
  };
}

/**
 * Why an authenticated webhook was not recognized as a payout event. Categories and the event type name only.
 * Inputs: value - Authenticated webhook JSON. Returns: The facts. Errors: None.
 */
export function rapydWebhookRecognition(value: unknown) {
  const event = object(value);
  const type = typeof event.type === "string" && /^[A-Z_]{1,40}$/.test(event.type) ? event.type : null;
  return {
    idField: typeof event.id === "string" ? (WEBHOOK_ID.test(event.id) ? "VALID" : "BAD_FORMAT") : "ABSENT",
    tokenField: typeof event.token === "string" ? (WEBHOOK_ID.test(event.token) ? "VALID" : "BAD_FORMAT") : "ABSENT",
    type, typeRecognized: type !== null && /^PAYOUT_(?:CREATED|CREATION_FAILED|COMPLETED|CANCELED|EXPIRED|FAILED|RETURNED|UPDATED)$/.test(type),
    referenceFormat: typeof object(event.data).merchant_reference_id === "string"
      ? (TRANSFER_ID.test(object(event.data).merchant_reference_id as string) ? "PAYBLO" : "OTHER") : "ABSENT",
  };
}

/**
 * Extracts only the callback identity and merchant reference used to request a fresh status read.
 * Inputs: value - Authenticated webhook JSON. Returns: A recognized payout event or null. Errors: None.
 */
export function rapydWebhookEvent(value: unknown): { id: string; transferId: string } | null {
  const event = object(value);
  const id = event.id;
  const transferId = object(event.data).merchant_reference_id;
  return typeof id === "string" && WEBHOOK_ID.test(id) &&
    typeof event.type === "string" && /^PAYOUT_(?:CREATED|CREATION_FAILED|COMPLETED|CANCELED|EXPIRED|FAILED|RETURNED|UPDATED)$/.test(event.type) &&
    typeof transferId === "string" && TRANSFER_ID.test(transferId) ? { id, transferId } : null;
}

/**
 * Narrows JSON objects without treating arrays as records.
 * Inputs: value - Untrusted JSON. Returns: Its record or an empty record. Errors: None.
 */
function object(value: unknown): Data {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Data : {};
}

/**
 * Signs the exact URL path, query and body sent over HTTPS.
 * Inputs: credentials - Sandbox keys. transport - HTTPS fetch, injectable in tests.
 * Returns: A sandbox request function. Errors: The function throws sanitized RapydError on failure.
 */
export function requestWith(credentials: Credentials, transport: typeof fetch) {
  /**
   * Sends one request with a bounded deadline and no redirect or retry.
   * Inputs: method, path - Internal route and exact query. payload - Optional compact JSON.
   *   transferId - Stable operation reference. capture - Optional raw response digest consumer. Returns: Provider data.
   * Errors: RapydError - Authentication, infrastructure, rejection or an uncertain POST.
   */
  return async (
    method: "GET" | "POST", path: string, payload?: Data, transferId?: string, capture?: (digest: Bytes32) => void,
  ): Promise<unknown> => {
    // Rapyd Request Signatures: an empty body is signed AND sent as "" (never "{}"); a payload with no fields is no body.
    // The signed string and the transmitted bytes are the same value.
    const body = payload === undefined || Object.keys(payload).length === 0 ? "" : JSON.stringify(payload);
    const salt = randomBytes(8).toString("hex");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      "content-type": "application/json", access_key: credentials.accessKey, salt, timestamp,
      signature: signature(credentials, method.toLowerCase() + path, salt, timestamp, body),
      ...(transferId === undefined ? {} : { idempotency: transferId }),
    };
    let response: Response;
    let envelope: Data;
    let digest: Bytes32;
    try {
      response = await transport(ORIGIN + path, {
        method, headers, ...(body === "" ? {} : { body }),
        redirect: "error", signal: AbortSignal.timeout(MAX_TIMEOUT_MS),
      });
      if (response.status === 401 || response.status === 403) {
        throw new RapydError("authentication", "Rapyd sandbox authentication was rejected");
      }
      const raw = await response.text();
      digest = keccak256(toBytes(raw));
      envelope = object(JSON.parse(raw));
      capture?.(digest);
    } catch (error) {
      if (error instanceof RapydError) throw error;
      throw new RapydError(method === "POST" ? "uncertain" : "unavailable", "Rapyd did not return a usable response");
    }
    if (!response.ok || object(envelope.status).status !== "SUCCESS" || !Object.hasOwn(envelope, "data")) {
      const status = object(envelope.status);
      const rejected = (response.status === 400 || response.status === 422) && status.status === "ERROR";
      // A read of an unknown object: payouts answer ERROR_GET_PAYOUT, beneficiaries ERROR_GET_BENEFICIARY (Sandbox, 2026-12-14).
      const notFound = method === "GET" && response.status === 400 && rejected &&
        (status.error_code === "ERROR_GET_PAYOUT" || status.error_code === "ERROR_GET_BENEFICIARY") ? String(status.error_code) : undefined;
      // A definite refusal carries the provider's code (an identifier such as ERROR_CREATE_BENEFICIARY, never its message).
      const refusal = rejected && typeof status.error_code === "string" && /^[A-Z0-9_]{1,64}$/.test(status.error_code) ? status.error_code : undefined;
      throw new RapydError(rejected ? "rejected" : method === "POST" ? "uncertain" : "unavailable",
        rejected ? "Rapyd rejected the sandbox request" : "Rapyd response did not establish an outcome",
        notFound ?? refusal, digest);
    }
    return envelope.data;
  };
}

/**
 * Builds the exact corridor query shared by method discovery and required fields.
 * Inputs: config - Sender country, source currency and the two entity types.
 * Returns: URL query without question mark. Errors: None.
 */
function corridorQuery(config: Corridor): string {
  return new URLSearchParams({
    beneficiary_country: "IN", payout_currency: "INR", sender_country: config.senderCountry,
    sender_currency: config.senderCurrency, sender_entity_type: config.senderType, beneficiary_entity_type: config.beneficiaryType,
  }).toString();
}

/**
 * Lists account-enabled Indian bank methods supporting the requested corridor.
 * Inputs: env - Sandbox credentials and sender corridor. transport - API transport.
 * Returns: Unique method IDs. Errors: RapydError if the provider read cannot be verified.
 */
export async function discoverRapydMethods(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch): Promise<string[]> {
  return readMethods(readCorridor(env), transport);
}

/**
 * Reads only available INR bank method IDs from Rapyd's discovery response.
 * Inputs: config - Credentials and corridor. transport - API transport.
 * Returns: Method IDs. Errors: RapydError if discovery fails.
 */
async function readMethods(config: Credentials & Corridor, transport: typeof fetch): Promise<string[]> {
  const data = await requestWith(config, transport)("GET", "/v1/payout_method_types?" + corridorQuery(config) + "&category=bank");
  if (!Array.isArray(data)) throw new RapydError("evidence", "Rapyd method discovery did not return a list");
  return [...new Set(data.flatMap(value => {
    const method = object(value);
    const id = method.payout_method_type;
    return typeof id === "string" && METHOD.test(id) && method.status === 1 && method.category === "bank" &&
      String(method.beneficiary_country).toUpperCase() === "IN" && Array.isArray(method.payout_currencies) &&
      method.payout_currencies.includes("INR") ? [id] : [];
  }))];
}

/**
 * Converts a two-decimal currency amount into exact minor units.
 * Inputs: value - JSON decimal string or number. Returns: Minor units or null. Errors: None.
 */
export function minorUnits(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "number" && !Number.isSafeInteger(Math.round(value * 100))) return null;
  const match = /^(\d{1,20})(?:\.(\d{1,2}))?$/.exec(String(value));
  return match === null ? null : BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
}

/**
 * Validates the committed beneficiary alias and constructs the exact fixed-payout payload.
 * Inputs: config - Sandbox payout profile. transfer - Authorized, commitment-checked payout.
 * Returns: Compact-JSON-compatible body. Errors: RapydError on invalid amount, identity or reference.
 */
export function buildRapydPayoutBody(config: RapydConfig, transfer: TransferRequest): Data {
  const { currency, minor } = requestedPayout(transfer);
  if (currency !== "INR" || !TRANSFER_ID.test(transfer.transferId) || minor <= 0n ||
      minor > BigInt(Number.MAX_SAFE_INTEGER) || transfer.recipient !== "rapyd:" + config.beneficiaryId) {
    throw new RapydError("validation", "The payout does not match the approved Rapyd sandbox beneficiary or amount rules");
  }
  return fixedPayoutBody(config, minor, transfer.transferId, false);
}

/**
 * Builds the fixed-recipient wallet payout payload for an already scoped operation.
 * Inputs: config - Validated sandbox profile. amount - INR paise. reference - Merchant reference.
 *   automatic - Whether creation also confirms FX. Returns: Exact provider request body. Errors: None.
 */
function fixedPayoutBody(config: RapydConfig, amount: bigint, reference: string, automatic: boolean): Data {
  return {
    ...config.options, beneficiary: config.beneficiaryId, beneficiary_country: "IN",
    beneficiary_entity_type: config.beneficiaryType, ewallet: config.walletId, payout_method_type: config.method,
    payout_amount: (amount / 100n).toString() + "." + (amount % 100n).toString().padStart(2, "0"),
    payout_currency: "INR", sender: config.senderId, sender_country: config.senderCountry,
    sender_currency: config.senderCurrency, sender_entity_type: config.senderType,
    confirm_automatically: automatic, merchant_reference_id: reference,
  };
}

/**
 * Verifies that a stored profile has the current method's required fields and allowed values.
 * Inputs: fields - Rapyd requirement descriptors. profile - Saved sender, recipient or options.
 * Returns: Nothing. Errors: RapydError for absent or invalid required values.
 */
function checkRequired(fields: unknown, profile: Data): void {
  if (fields == null) return;
  if (!Array.isArray(fields)) throw new RapydError("evidence", "Unrecognized Rapyd required-fields response");
  for (const raw of fields) {
    const rule = object(raw);
    if (typeof rule.name !== "string" || typeof rule.is_required !== "boolean") {
      throw new RapydError("evidence", "Unrecognized Rapyd field requirement");
    }
    const present = Object.hasOwn(profile, rule.name);
    const value = present ? profile[rule.name] : null;
    if (rule.is_required && (value == null || (typeof value === "string" && !value.trim()))) {
      throw new RapydError("validation", "A required Rapyd payout field is missing from the sandbox profile");
    }
    if (present && value != null && Array.isArray(rule.allowed_values) &&
        rule.allowed_values.length > 0 && !rule.allowed_values.includes(value)) {
      throw new RapydError("validation", "A Rapyd sandbox profile field is outside its allowed values");
    }
  }
}

/**
 * Checks the account's current method, corridor, saved identities and amount limits before fencing.
 * Inputs: config - Sandbox payout profile. body - Exact request to be fenced. transport - HTTPS fetch.
 * Returns: Nothing. Errors: RapydError if the method or either required profile cannot be verified.
 */
async function preflight(config: RapydConfig, body: Data, transport: typeof fetch): Promise<void> {
  const get = requestWith(config, transport);
  const [methods, fields, beneficiary, sender] = await Promise.all([
    readMethods(config, transport),
    get("GET", "/v1/payout_methods/" + config.method + "/required_fields?" + corridorQuery(config) + "&payout_amount=" + body.payout_amount),
    get("GET", "/v1/payouts/beneficiary/" + config.beneficiaryId),
    get("GET", "/v1/payouts/sender/" + config.senderId),
  ]);
  const requirements = object(fields);
  const bene = object(beneficiary);
  const payer = object(sender);
  const amount = minorUnits(body.payout_amount)!;
  const minimum = minorUnits(requirements.minimum_amount);
  const maximum = minorUnits(requirements.maximum_amount);
  if (!methods.includes(config.method) || requirements.status !== 1 ||
      requirements.payout_method_type !== config.method || String(requirements.payout_currency).toUpperCase() !== "INR" ||
      (requirements.minimum_amount != null && (minimum === null || amount < minimum)) ||
      (requirements.maximum_amount != null && (maximum === null || amount > maximum)) ||
      bene.id !== config.beneficiaryId || bene.category !== "bank" || String(bene.country).toUpperCase() !== "IN" ||
      String(bene.currency).toUpperCase() !== "INR" || bene.entity_type !== config.beneficiaryType ||
      payer.id !== config.senderId || String(payer.country).toUpperCase() !== config.senderCountry ||
      payer.entity_type !== config.senderType || String(payer.currency).toUpperCase() !== config.senderCurrency) {
    throw new RapydError("validation", "Rapyd sandbox corridor, amount or saved payout profile is incompatible");
  }
  if (!Array.isArray(requirements.beneficiary_required_fields) || !Array.isArray(requirements.sender_required_fields)) {
    throw new RapydError("evidence", "Rapyd did not return both saved-party field schemas");
  }
  checkRequired(requirements.beneficiary_required_fields, bene);
  checkRequired(requirements.sender_required_fields, payer);
  checkRequired(requirements.payout_options, body);
}

/**
 * Validates Rapyd's payout object against the frozen economic action before accepting an ID or status.
 * Inputs: data - Object returned by Rapyd. body - Frozen payout request. Returns: Rapyd payout ID.
 * Errors: RapydError - The evidence does not bind to the exact request.
 */
function verifyEvidence(data: Data, body: Data): string {
  const id = data.id;
  const wallets: unknown[] = Array.isArray(data.ewallets) ? data.ewallets : [];
  if (typeof id !== "string" || !PAYOUT_ID.test(id) || data.merchant_reference_id !== body.merchant_reference_id ||
      data.payout_type !== "bank" || data.payout_method_type !== body.payout_method_type ||
      String(data.payout_currency).toUpperCase() !== "INR" || minorUnits(data.amount) !== minorUnits(body.payout_amount) ||
      String(data.sender_currency).toUpperCase() !== body.sender_currency ||
      object(data.beneficiary).id !== body.beneficiary || object(data.sender).id !== body.sender ||
      wallets.length !== 1 || object(wallets[0]).ewallet_id !== body.ewallet) {
    throw new RapydError("evidence", "Rapyd payout evidence does not match the authorized request");
  }
  return id;
}

/**
 * Reads the positive INR-per-USD provider rate without floating-point arithmetic.
 * Inputs: value - Rapyd decimal. Returns: Rate scaled by 10^12 or null. Errors: None.
 */
function fxRate(value: unknown): bigint | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d{1,8})(?:\.(\d{1,12}))?$/.exec(String(value));
  if (match === null) return null;
  const rate = BigInt(match[1]!) * RATE_SCALE + BigInt((match[2] ?? "").padEnd(12, "0"));
  return rate > 0n ? rate : null;
}

/**
 * Gets a fresh, size-specific Rapyd sandbox indication. Its markup belongs to the provider;
 * the indication is neither independent market data nor a locked offer.
 * Inputs: quote - FX endpoint reader. inrPaise - Exact INR recipient amount.
 * Returns: Observed rate and USD cents. Errors: RapydError for missing, stale or inconsistent data.
 */
async function readFxIndication(quote: () => Promise<unknown>, inrPaise: bigint) {
  const observedAt = Math.floor(Date.now() / 1000);
  const data = object(await quote());
  const rate = fxRate(data.rate);
  const sell = minorUnits(data.sell_amount);
  const date = new Date(observedAt * 1000).toISOString().slice(0, 10);
  if (data.action_type !== "payout" || data.fixed_side !== "buy" || data.date !== date ||
      data.buy_currency !== "INR" || data.sell_currency !== "USD" || minorUnits(data.buy_amount) !== inrPaise ||
      sell === null || sell === 0n || rate === null) {
    throw new RapydError("evidence", "Rapyd did not return a usable USD/INR sandbox indication within the approved debit limit");
  }
  return { observedAt, rate, sell };
}

/**
 * Verifies the fixed recipient amount and full USD wallet debit against both persisted limits and
 * the returned rate. Missing fee evidence and recipient-side fees leave the payout unresolved.
 * Inputs: data - Verified payout object. baseline - Frozen indication and limits. expected - INR paise.
 * Returns: Exact normalized FX terms or null. Errors: None on unrecognized vendor fields.
 */
function settledTerms(data: Data, baseline: FxBaseline, expected: bigint): FxTerms | null {
  if (!/^[1-9]\d{9}$/.test(String(data.created_at))) return null;
  const rate = fxRate(data.fx_rate);
  const sender = minorUnits(data.sender_amount);
  const fees = object(data.payout_fees);
  const gross = minorUnits(fees.gross_fees);
  const net = minorUnits(fees.net_fees);
  const wallet = object((data.ewallets as unknown[])[0]);
  const debit = minorUnits(wallet.amount);
  const preCharge = baseline.preconfirmationChargeUsdCents;
  if (preCharge === undefined) return null;
  if (rate === null || sender === null || sender === 0n || gross === null || net !== 0n || debit === null ||
      fees.fee_currency !== "USD" || minorUnits(fees.total_merchant_fees) !== gross || wallet.currency !== "USD" ||
      wallet.percent !== 100 || debit !== sender + gross ||
      debit + BigInt(preCharge) > BigInt(baseline.maxDebitUsdCents) ||
      gross + BigInt(preCharge) > BigInt(baseline.maxFeeUsdCents)) return null;
  const quoted = BigInt(baseline.rate);
  const movement = rate > quoted ? rate - quoted : quoted - rate;
  if (movement * BPS > quoted * BigInt(baseline.maxMoveBps)) return null;
  // Both currencies use two decimals. The converted sender amount may differ by one USD cent due to rounding.
  const difference = sender * rate - expected * RATE_SCALE;
  if (difference < -rate || difference > rate) return null;
  return { createdAt: Number(data.created_at), rate: rate.toString(), senderUsdCents: sender.toString(), feeUsdCents: gross.toString(), debitUsdCents: debit.toString() };
}

/**
 * Compares normalized economics without relying on PostgreSQL JSONB's key order.
 * Inputs: left, right - Retrieved and frozen terms. Returns: Exact match. Errors: None.
 */
function sameTerms(left: FxTerms | null, right: FxTerms | null): boolean {
  return left !== null && right !== null && left.createdAt === right.createdAt && left.rate === right.rate && left.senderUsdCents === right.senderUsdCents &&
    left.feeUsdCents === right.feeUsdCents && left.debitUsdCents === right.debitUsdCents;
}

/**
 * Checks the authorized confirmation window, based on the corridor validity supplied by Rapyd
 * and a payout creation timestamp. Bank payout validity cannot be inferred from cash expiration.
 * Inputs: createdAt - Provider creation time. baseline - Frozen timing. now - Epoch seconds.
 * Returns: True while confirmation can finish before the conservative deadline. Errors: None.
 */
function confirmationWindow(createdAt: number, baseline: FxBaseline, now: number): boolean {
  return Number.isSafeInteger(createdAt) && createdAt >= baseline.observedAt &&
    createdAt <= now && now + MAX_TIMEOUT_MS / 1000 < baseline.validUntil;
}

/**
 * Maps a verified payout read. Only exact full payment with matching confirmed terms can succeed.
 * Inputs: data - Verified payout. expected - INR paise. confirmedTerms - Exact economics matched.
 * Returns: Provider status safe for the settlement worker. Errors: None.
 */
function outcome(data: Data, expected: bigint, confirmedTerms: boolean): TransferStatus["status"] {
  const paid = minorUnits(data.paid_amount);
  if (data.status === "Completed" && confirmedTerms && paid === expected && /^[1-9]\d{9}$/.test(String(data.paid_at)) &&
      Number(data.paid_at) >= Number(data.created_at) &&
      Number(data.paid_at) <= Math.floor(Date.now() / 1000)) return ProviderStatus.SUCCESS;
  if ((data.status === "Canceled" || data.status === "Declined" || data.status === "Expired") &&
      paid === 0n && data.paid_at === null) return ProviderStatus.FINAL_FAILURE;
  return ["Created", "Confirmation", "Pending", "Hold", "Updated"].includes(String(data.status))
    ? ProviderStatus.PENDING : ProviderStatus.UNKNOWN;
}

/**
 * Hashes normalized provider economics before the separate manual approval is signed.
 * Inputs: terms - Exact rate, amounts and creation time from the accepted provider record.
 * Returns: Digest of ordered decimal strings. Errors: None.
 */
export function rapydFrozenTermsHash(terms: FxTerms) {
  return keccak256(toBytes(JSON.stringify([
    String(terms.createdAt), terms.rate, terms.senderUsdCents, terms.feeUsdCents, terms.debitUsdCents,
  ])));
}

/**
 * Builds the persistent sandbox adapter. Creation and confirmation have independent, durable one-shot fences.
 * Inputs: config - Sandbox profile. db - Attempt store. transport - HTTPS fetch. policy - Verified authorization source.
 *   mode - Integrated FX mode, which must allow an enforced pre-execution cost bound.
 * Returns: Provider client. Errors: Its methods reject unsafe outcomes.
 */
export function createRapydClient(
  config: RapydConfig, db: Pool, transport: typeof fetch = fetch, policy?: RapydPolicySource, mode: FxMode = "manual",
): RapydClient {
  const capabilities = payoutCapabilities("rapyd", config.method, "USD", "INR", mode);
  if (!capabilities || config.senderCurrency !== capabilities.sourceCurrency || capabilities.preExecutionCost === "unverified") {
    throw new RapydError("validation", "Rapyd integrated execution requires a supported corridor and verified spending constraints");
  }
  const call = requestWith(config, transport);

  /**
   * Lists sandbox methods discovered for this corridor.
   * Inputs: None. Returns: Account-enabled methods with adapter capabilities. Errors: RapydError on discovery failure.
   */
  async function discoverCorridors() {
    const methods = await readMethods(config, transport);
    return methods.map(method => payoutCapabilities("rapyd", method, "USD", "INR", mode)!);
  }

  /**
   * Verifies the saved sender and recipient against the current account method.
   * Inputs: transfer - Committed INR payout and beneficiary. Returns: Nothing.
   * Errors: RapydError on invalid input or unavailable profile evidence.
   */
  async function validateRecipient(transfer: TransferRequest): Promise<void> {
    await preflight(config, buildRapydPayoutBody(config, transfer), transport);
  }

  /**
   * Gets an indicative fixed-INR quote. Rapyd does not guarantee the all-in debit or fee on this endpoint.
   * Inputs: transfer - INR payout. Returns: Indicative quote with unknown fees and expiry. Errors: RapydError on unusable evidence.
   */
  async function quoteTransfer(transfer: TransferRequest): Promise<ProviderQuote & { rateInrPerUsdE12: bigint }> {
    const fxQuery = new URLSearchParams({ action_type: "payout", buy_currency: "INR", sell_currency: "USD",
      fixed_side: "buy", amount: String(buildRapydPayoutBody(config, transfer).payout_amount) });
    const payout = requestedPayout(transfer);
    const indication = await readFxIndication(() => call("GET", "/v1/fx_rates?" + fxQuery), payout.minor);
    return { kind: "indicative", rateInrPerUsdE12: indication.rate, payout,
      senderAmount: { currency: "USD", minor: indication.sell }, fees: null, totalDebit: null,
      observedAt: indication.observedAt, expiresAt: null };
  }
  const profileHash = rapydProfileHash(config.method, config.beneficiaryId, config.senderId, config.walletId);

  /**
   * Loads the signed policy against the exact request and live attempt immediately before a send.
   * Inputs: approval - Configured scope. hash - Request SHA-256. requirePaying - Requires the observed provider fence.
   * Returns: Independently verified grant and source bundle, or null. Errors: Source infrastructure failures.
   */
  async function authorize(approval: FxApproval, hash: string, requirePaying: boolean) {
    const input = await policy?.readAuthorization(approval.reference);
    if (!policy || !input) return null;
    const grant = await verifyRapydCommitment(input, {
      vault: policy.vault, merchantReference: approval.reference, recipient: "rapyd:" + config.beneficiaryId,
      profileHash, requestSha256: hash,
      configuredDebitUsdCents: approval.maxDebitUsdCents, configuredFeeUsdCents: approval.maxFeeUsdCents,
      configuredMoveBps: approval.maxMoveBps, requirePaying,
    }, BigInt(Math.floor(Date.now() / 1000)));
    return grant === null ? null : { grant, input };
  }

  /**
   * Checks the prefunded USD sandbox wallet as its own inventory.
   * Inputs: debitUsdCents - Required available USD cents. Returns: Nothing.
   * Errors: RapydError when the balance is ambiguous or insufficient.
   */
  async function requireWalletFunds(debitUsdCents: bigint): Promise<void> {
    const balances = await call("GET", "/v1/ewallets/" + config.walletId + "/accounts");
    const usd = Array.isArray(balances) ? balances.map(object).filter((item) => item.currency === "USD") : [];
    const available = usd.length === 1 ? minorUnits(usd[0]!.balance) : null;
    if (available === null || available < debitUsdCents) {
      throw new RapydError("evidence", "The Rapyd sandbox wallet does not show sufficient available USD for the approved debit");
    }
  }

  /**
   * Checks the authorized amount and current corridor before the vault transition.
   * Inputs: transfer - Committed payout. Returns: One-shot creation callback. Errors: RapydError for unsafe setup.
   */
  async function prepareTransfer(transfer: TransferRequest): Promise<() => Promise<TransferReceipt>> {
    const body = buildRapydPayoutBody(config, transfer);
    const approval = config.fxApproval;
    const expectedPaise = requestedPayout(transfer).minor;
    if (!approval || approval.reference !== transfer.transferId || approval.inrPaise !== expectedPaise) {
      throw new RapydError("validation", "Rapyd FX execution needs explicit approval for this exact payout reference and INR amount");
    }
    const hash = rapydRequestDigest(body);
    const accepted = await authorize(approval, hash, false);
    if (!accepted || !accepted.input.exposure) {
      throw new RapydError("evidence", "Rapyd creation requires the signed conditional commitment and verified provider exposure");
    }
    const { grant } = accepted;
    await Promise.all([preflight(config, body, transport), requireWalletFunds(grant.maxDebitUsdCents)]);
    const current = await quoteTransfer(transfer);
    if (current.rateInrPerUsdE12 !== accepted.input.exposure.rateInrPerUsdE12 ||
        current.senderAmount?.minor !== accepted.input.exposure.senderIndicationUsdCents ||
        current.senderAmount.minor > grant.maxDebitUsdCents) {
      throw new RapydError("evidence", "Rapyd indication differs from the customer and agent approval");
    }
    const baseline: FxBaseline = { observedAt: current.observedAt,
      validUntil: Math.min(current.observedAt + approval.providerTtlSeconds, Number(grant.validUntil)),
      rate: current.rateInrPerUsdE12.toString(), senderIndicationUsdCents: current.senderAmount.minor.toString(),
      maxDebitUsdCents: grant.maxDebitUsdCents.toString(), maxFeeUsdCents: grant.maxFeeUsdCents.toString(),
      maxMoveBps: grant.maxMoveBps.toString(), commitmentDigest: grant.digest,
      preconfirmationChargeUsdCents: grant.preconfirmationChargeUsdCents.toString() };
    /**
     * Persists the exact intent before the first side effect.
     * Inputs: None. Returns: Bound payout ID. Errors: RapydError or database failure.
     */
    return async () => {
      const live = await authorize(approval, hash, true);
      if (!live || live.input.live.state !== "PAYING" || live.grant.digest !== grant.digest) {
        throw new RapydError("evidence", "Rapyd conditional authorization changed before creation");
      }
      baseline.validUntil = Math.min(baseline.validUntil, Number(live.grant.validUntil));
      if (Math.floor(Date.now() / 1000) + MAX_TIMEOUT_MS / 1000 >= baseline.validUntil) {
        throw new RapydError("evidence", "Rapyd FX indication expired before the payout could be created");
      }
      const inserted = await db.query(
        "INSERT INTO rapyd_payouts (merchant_reference, request_digest, provider_ref_hash, fx_phase, fx_baseline) " +
        "VALUES ($1,$2,$3,'CREATING',$4) ON CONFLICT DO NOTHING",
        [transfer.transferId, hash, providerRefHashFor("rapyd", transfer.transferId), baseline],
      );
      if (inserted.rowCount !== 1) throw new RapydError("uncertain", "Rapyd creation already fenced; reconcile without sending");
      if (Math.floor(Date.now() / 1000) + MAX_TIMEOUT_MS / 1000 >= baseline.validUntil) {
        throw new RapydError("evidence", "Rapyd FX indication expired after the creation fence; reconcile without sending");
      }
      let digest!: Bytes32;
      const data = object(await call("POST", "/v1/payouts", body, transfer.transferId, value => { digest = value; }));
      const id = verifyEvidence(data, body);
      const terms = unsettledTerms(data, baseline, expectedPaise);
      const evidence = payoutEvidence(data, id, digest, "preliminary", terms === null ? "UNCERTAIN" : "PREPARED");
      await bindPayout(db, transfer.transferId, hash, id, terms, evidence);
      return { providerEventId: id, evidence };
    };
  }

  /**
   * Runs preflight and submits through the durable creation fence.
   * Inputs: transfer - Committed payout. Returns: Bound payout ID. Errors: RapydError or database failure.
   */
  async function initiateTransfer(transfer: TransferRequest): Promise<TransferReceipt> {
    return (await prepareTransfer(transfer))();
  }

  /**
   * Reads one independent payout record, recovering a lost creation acknowledgement by exact reference.
   * Inputs: transfer - Committed payout. Returns: Retrieved evidence, or null if unresolved.
   * Errors: RapydError or database failure. Only sends GETs.
   */
  async function retrieve(transfer: TransferRequest) {
    const body = buildRapydPayoutBody(config, transfer);
    const result = await db.query<StoredPayout>(
      "SELECT request_digest,payout_id,fx_phase,fx_baseline,fx_terms,create_evidence FROM rapyd_payouts WHERE merchant_reference = $1",
      [transfer.transferId],
    );
    let stored = result.rows[0];
    if (!stored) return null;
    // Preserve read-only recovery for attempts created with the pre-migration request shape.
    const hash = rapydRequestDigest(stored.fx_phase === null ? { ...body, confirm_automatically: true } : body);
    if (stored.request_digest !== hash) throw new RapydError("evidence", "Rapyd payout settings differ from the fenced request");
    let id = stored.payout_id;
    if (id === null) {
      const records = await call("GET", "/v1/payouts?merchant_reference_id=" + transfer.transferId + "&limit=2");
      if (!Array.isArray(records) || records.length !== 1) return null;
      const candidate = object(records[0]);
      if (candidate.merchant_reference_id !== transfer.transferId ||
          typeof candidate.id !== "string" || !PAYOUT_ID.test(candidate.id)) return null;
      id = candidate.id;
    }
    let payout: Data;
    let digest!: Bytes32;
    try {
      payout = object(await call("GET", "/v1/payouts/" + id, undefined, undefined, value => { digest = value; }));
    } catch (error) {
      if (!(error instanceof RapydError) || error.code !== "ERROR_GET_PAYOUT" || error.payloadDigest === undefined) throw error;
      return { payout: null, stored, id, digest: error.payloadDigest };
    }
    if (verifyEvidence(payout, body) !== id) throw new RapydError("evidence", "Rapyd returned a different payout ID");
    if (stored.payout_id === null) {
      const terms = stored.fx_baseline === null ? null : unsettledTerms(payout, stored.fx_baseline, requestedPayout(transfer).minor);
      await bindPayout(db, transfer.transferId, hash, id, terms);
      stored = { ...stored, payout_id: id, fx_terms: terms,
        fx_phase: stored.fx_phase === "CREATING" ? "AWAITING_CONFIRMATION" : stored.fx_phase };
    }
    return { payout, stored, id, digest };
  }

  /**
   * Chooses live terms when available. Before creation completes, an authenticated, frozen proposal
   * may supply pricing. A missing GET alone can never supply terms or establish an outcome.
   * Inputs: found - Reference-bound observation. expected - INR paise.
   * Returns: Reviewable terms, or null. Errors: None.
   */
  function confirmationTerms(found: NonNullable<Awaited<ReturnType<typeof retrieve>>>, expected: bigint): FxTerms | null {
    const { payout, stored, id } = found;
    const baseline = stored.fx_baseline;
    if (!baseline || stored.fx_phase !== "AWAITING_CONFIRMATION" || !stored.fx_terms) return null;
    if (payout !== null) {
      const terms = unsettledTerms(payout, baseline, expected);
      return sameTerms(terms, stored.fx_terms) ? terms : null;
    }
    const proposal = stored.create_evidence;
    return proposal?.source === "preliminary" && proposal.state === "PREPARED" &&
      proposal.rawStatus === "Confirmation" && proposal.providerReference === id &&
      proposal.providerCreatedAt === stored.fx_terms.createdAt && proposal.paidMinor === "0" &&
      proposal.termsDigest === rapydFrozenTermsHash(stored.fx_terms) &&
      confirmationWindow(stored.fx_terms.createdAt, baseline, Math.floor(Date.now() / 1000)) ? stored.fx_terms : null;
  }

  /**
   * Gathers stage D evidence for one bound FX proposal from the persisted order and the live authorization.
   * Amounts come from the persisted signed quote and the provider record, never from the caller.
   * Inputs: transfer - Exact payout amount verified against the provider. orderId - Order. costConfigHash - Approved costs.
   *   id - Provider proposal ID. terms, baseline - Frozen terms and limits. live - Verified authorization. reference - USDC/USD
   *   observation. authorizationValidUntil - Authorization limit as reviewed. reviewedAt - Unix seconds.
   * Returns: Evidence. Errors: RapydError without a persisted quote.
   */
  async function reviewEvidence(
    transfer: TransferRequest, orderId: Bytes32, costConfigHash: Hex, id: string, terms: FxTerms,
    baseline: FxBaseline, live: { grant: { digest: Hex }; input: RapydPolicyInput },
    reference: RapydReviewReference | null, authorizationValidUntil: bigint, reviewedAt: bigint,
  ): Promise<RapydReviewEvidence> {
    const quote = await readSignedQuote(db, orderId, 1n);
    const recipientPaise = requestedPayout(transfer).minor;
    if (!quote) throw new RapydError("evidence", "The Rapyd order has no persisted signed quote");
    const { commitment } = live.input;
    return {
      vault: policy!.vault, merchantReference: transfer.transferId, payoutId: id, orderId, quote,
      liveQuote: live.input.live.quote, authorizationDigest: live.grant.digest,
      commitmentQuoteDigest: commitment.quoteDigest, commitmentSettler: commitment.settler,
      signedUsdcUsdFloorE8: commitment.usdcUsdFloorE8, signedMinMarginUsdc: commitment.minMarginUsdc,
      recipientPaise, terms, termsDigest: rapydFrozenTermsHash(terms),
      providerDeadline: BigInt(baseline.validUntil), authorizationValidUntil,
      reference, costConfigHash, costConfig: await readRapydCostConfig(db, costConfigHash),
      feeSplit: await readFeeSplit(db, quote.quoteDigest), reviewedAt,
    };
  }

  /**
   * Runs stage D for the preliminary proposal awaiting confirmation and persists the immutable result, covered or refused.
   * Sends only GETs. Inputs: transfer - Committed payout. orderId - Order. costConfigHash - Approved costs.
   * Returns: Persisted review. Errors: RapydError when evidence cannot be bound; nothing is persisted then.
   */
  async function reviewEconomics(transfer: TransferRequest, orderId: Bytes32, costConfigHash: Hex): Promise<RapydReview> {
    const approval = config.fxApproval;
    if (!policy || !approval || approval.reference !== transfer.transferId ||
        rapydMerchantReference(policy.vault, orderId) !== transfer.transferId) {
      throw new RapydError("validation", "Stage D review needs the approved policy and the order behind this reference");
    }
    const found = await retrieve(transfer);
    if (!found) throw new RapydError("uncertain", "No Rapyd FX proposal is bound to this attempt");
    const { stored, id } = found;
    const baseline = stored.fx_baseline;
    const terms = confirmationTerms(found, requestedPayout(transfer).minor);
    if (!baseline || !terms) {
      throw new RapydError("evidence", "Rapyd FX proposal is missing complete, current frozen terms");
    }
    const live = await authorize(approval, stored.request_digest, true);
    if (!live || live.grant.digest !== baseline.commitmentDigest) {
      throw new RapydError("evidence", "The Rapyd conditional authorization is not live");
    }
    if (await readRapydCostConfig(db, costConfigHash) === null) {
      throw new RapydError("validation", "No approved operating cost configuration matches the review");
    }
    const evidence = await reviewEvidence(transfer, orderId, costConfigHash, id, terms, baseline, live,
      live.input.reference, live.grant.validUntil, BigInt(Math.floor(Date.now() / 1000)));
    const review = buildRapydReview(evidence);
    await persistRapydReview(db, review, evidence);
    return review;
  }

  /**
   * Confirms the exact frozen terms once after separate manual approval and a verified FX expiry.
   * The approval must name a persisted COVERED stage D review. That review is rebuilt from the persisted
   * signed quote, fee split, cost configuration, the review's own USDC/USD observation and the
   * bound current terms, and must reproduce the approved digest exactly. The approval is persisted, and the
   * database fence consumes the review and approval together before their expiry.
   * Inputs: transfer - Committed payout, authorizationExpiry - Latest allowed time, epoch seconds.
   * Returns: Nothing. Errors: An uncertain POST stays fenced for independent retrieval.
   */
  async function confirmTransfer(transfer: TransferRequest, authorizationExpiry: bigint): Promise<void> {
    const approval = config.fxApproval;
    const expectedPaise = requestedPayout(transfer).minor;
    if (!policy || !approval || approval.reference !== transfer.transferId || approval.inrPaise !== expectedPaise) return;
    const found = await retrieve(transfer);
    if (!found) return;
    const { stored, id } = found;
    const baseline = stored.fx_baseline;
    const terms = confirmationTerms(found, expectedPaise);
    if (!baseline || !terms ||
        BigInt(terms.debitUsdCents) > approval.maxDebitUsdCents || BigInt(terms.feeUsdCents) > approval.maxFeeUsdCents ||
        BigInt(Math.floor(Date.now() / 1000) + MAX_TIMEOUT_MS / 1000) >= authorizationExpiry) return;
    const live = await authorize(approval, stored.request_digest, true);
    if (!live || live.grant.digest !== baseline.commitmentDigest ||
        BigInt(terms.debitUsdCents) + live.grant.preconfirmationChargeUsdCents > live.grant.maxDebitUsdCents ||
        BigInt(terms.feeUsdCents) + live.grant.preconfirmationChargeUsdCents > live.grant.maxFeeUsdCents) return;
    const manual = await policy.readConfirmation(transfer.transferId, id);
    if (!manual) return;
    const m = manual.approval;
    if (m.authorizationDigest !== live.grant.digest || m.payoutIdHash !== keccak256(toBytes(id)) ||
        m.termsDigest !== rapydFrozenTermsHash(terms) || m.fxExpiresAt !== manual.verifiedFxExpiresAt ||
        m.fxExpiresAt <= BigInt(terms.createdAt) || m.approvalExpiry > live.input.commitment.authorizationExpiry ||
        m.deadlineEvidenceHash !== manual.evidenceHash || !/^0x[0-9a-f]{64}$/.test(manual.evidenceHash) ||
        manual.evidenceHash === "0x" + "0".repeat(64)) return;
    let approvalDigest: Hex;
    let approver: string;
    try {
      approver = parseAddress(policy.confirmationApprover);
      approvalDigest = hashRapydConfirmation(policy.vault, m);
      const signer = await recoverAddress({ hash: approvalDigest, signature: manual.signature });
      if (parseAddress(signer) !== approver || approver === parseAddress(live.input.commitment.customer) ||
          approver === parseAddress(live.input.commitment.settler)) return;
    } catch {
      return;
    }
    // Stage D is mandatory: the approval must accept a persisted COVERED review that fresh evidence reproduces.
    const review = await readRapydReview(db, m.economicsReviewDigest);
    if (!review || review.status !== "COVERED" || review.merchantReference !== transfer.transferId || review.payoutId !== id ||
        rapydMerchantReference(policy.vault, review.orderId) !== transfer.transferId ||
        m.reviewExpiresAt !== review.expiresAt || m.approvalExpiry > review.expiresAt) return;
    // The live grant's own limit still bounds the deadline below; the rebuild uses the reviewed one.
    const evidence = await reviewEvidence(transfer, review.orderId, review.costConfigHash, id, terms, baseline, live,
      review.reference, review.authorizationValidUntil, review.reviewedAt);
    const rebuilt = buildRapydReview(evidence);
    if (rebuilt.status !== "COVERED" || rebuilt.digest !== review.digest) return;
    const deadline = [BigInt(baseline.validUntil), live.grant.validUntil, authorizationExpiry, m.fxExpiresAt, m.approvalExpiry,
      review.expiresAt].reduce((a, b) => a < b ? a : b);
    if (BigInt(Math.floor(Date.now() / 1000) + MAX_TIMEOUT_MS / 1000) >= deadline) return;
    await requireWalletFunds(BigInt(terms.debitUsdCents));
    // The first approval stored for a review is the only one; a different approval cannot consume it.
    await db.query(
      "INSERT INTO rapyd_confirmation_approvals (review_digest, approval_digest, approver, approval_expiry, signature) " +
      "VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [review.digest, approvalDigest, approver.toLowerCase(), m.approvalExpiry.toString(), manual.signature.toLowerCase()],
    );
    const started = await db.query(
      "UPDATE rapyd_payouts p SET fx_phase='CONFIRMING', economics_review=$6 " +
      "WHERE p.merchant_reference=$1 AND p.request_digest=$2 AND p.payout_id=$3 AND p.fx_phase='AWAITING_CONFIRMATION' " +
      "AND p.fx_terms=$4::jsonb AND clock_timestamp() < to_timestamp($5::double precision) " +
      "AND EXISTS (SELECT 1 FROM rapyd_economics_reviews r JOIN rapyd_confirmation_approvals a USING (review_digest) " +
      "WHERE r.review_digest=$6 AND r.status='COVERED' AND r.merchant_reference=p.merchant_reference " +
      "AND r.payout_id=p.payout_id AND a.approval_digest=$7 " +
      "AND clock_timestamp() < to_timestamp(LEAST(r.expires_at, a.approval_expiry) - $8::double precision))",
      [transfer.transferId, stored.request_digest, id, terms, Number(deadline) - MAX_TIMEOUT_MS / 1000,
        review.digest, approvalDigest, MAX_TIMEOUT_MS / 1000],
    );
    const sendBy = BigInt(Math.floor(Date.now() / 1000) + MAX_TIMEOUT_MS / 1000);
    if (started.rowCount !== 1 || sendBy >= deadline) return;
    const confirmationId = "pbc_" + createHash("sha256").update(transfer.transferId).digest("hex").slice(0, 36);
    const acknowledgement = object(await call("POST", "/v1/payouts/confirm/" + id, undefined, confirmationId));
    if (verifyEvidence(acknowledgement, buildRapydPayoutBody(config, transfer)) !== id ||
        !["Created", "Pending", "Hold", "Completed"].includes(String(acknowledgement.status)) ||
        !sameTerms(settledTerms(acknowledgement, baseline, expectedPaise), terms)) {
      throw new RapydError("evidence", "Rapyd confirmation acknowledgement differs from the approved payout");
    }
    await db.query(
      "UPDATE rapyd_payouts SET fx_phase='ACKNOWLEDGED' WHERE merchant_reference=$1 AND payout_id=$2 AND fx_phase='CONFIRMING'",
      [transfer.transferId, id],
    );
  }

  /**
   * Maps independently retrieved payout evidence to a safe settlement status.
   * Inputs: transfer - Committed payout. Returns: Provider status. Errors: RapydError or database failure.
   */
  async function getTransferStatus(transfer: TransferRequest): Promise<TransferStatus> {
    const expectedPaise = requestedPayout(transfer).minor;
    const found = await retrieve(transfer);
    if (found === null) return { status: ProviderStatus.UNKNOWN, providerEventId: transfer.transferId + ":UNKNOWN" };
    const { payout, stored, id, digest } = found;
    if (payout === null) {
      const state = confirmationTerms(found, expectedPaise) === null ? "UNCERTAIN" : "PREPARED";
      return { status: state === "PREPARED" ? ProviderStatus.PENDING : ProviderStatus.UNKNOWN,
        providerEventId: id + ":" + state + ":" + digest, evidence: {
          ...payoutEvidence({ status: "ERROR" }, id, digest, "independent", state), rawCode: "ERROR_GET_PAYOUT",
        } };
    }
    const confirmed = stored.fx_phase === "CONFIRMING" || stored.fx_phase === "ACKNOWLEDGED";
    const matches = stored.fx_baseline !== null &&
      sameTerms(settledTerms(payout, stored.fx_baseline, expectedPaise), stored.fx_terms);
    const status = outcome(payout, expectedPaise, confirmed && matches);
    const paid = minorUnits(payout.paid_amount);
    const state = paid !== null && paid > 0n && paid < expectedPaise ? "PARTIALLY_PAID" :
      status === ProviderStatus.SUCCESS ? "VERIFIED_PAID" :
        status === ProviderStatus.FINAL_FAILURE ? (payout.status === "Canceled" ? "CANCELED" : "VERIFIED_FAILED") :
          payout.status === "Confirmation" && !confirmed
            ? (confirmationTerms(found, expectedPaise) === null ? "UNCERTAIN" : "PREPARED")
            : status === ProviderStatus.PENDING ? "PROCESSING" : "UNCERTAIN";
    return { status, providerEventId: id + ":" + state + ":" + digest,
      evidence: payoutEvidence(payout, id, digest, "independent", state) };
  }

  return { provider: "rapyd", capabilities, discoverCorridors, validateRecipient, quoteTransfer,
    prepareTransfer, initiateTransfer, confirmTransfer, getTransferStatus, reviewEconomics,
    /**
     * Verifies an unparsed request with the configured public callback URL.
     * Inputs: input - Raw body and signed headers. Returns: Signature validity. Errors: None.
     */
    verifyWebhook(input) {
      return config.webhookUrl !== undefined && input.salt !== undefined &&
        verifyRapydWebhook({ ...config, url: config.webhookUrl }, input.rawBody, { salt: input.salt, timestamp: input.timestamp, signature: input.signature });
    },
  };
}

/**
 * Parses the unconfirmed economic terms only for the documented FX-confirmation status.
 * Inputs: payout - Bound provider object, baseline - Frozen limits, expected - INR paise.
 * Returns: Awaiting-confirmation terms, or null. Errors: None.
 */
function unsettledTerms(payout: Data, baseline: FxBaseline, expected: bigint): FxTerms | null {
  const now = Math.floor(Date.now() / 1000);
  if (payout.status !== "Confirmation" || minorUnits(payout.paid_amount) !== 0n || payout.paid_at !== null ||
      !confirmationWindow(Number(payout.created_at), baseline, now)) return null;
  return settledTerms(payout, baseline, expected);
}

/**
 * Hashes the exact request shape for durable reference binding.
 * Inputs: body - Rapyd request. Returns: SHA-256 as hex. Errors: None.
 */
export function rapydRequestDigest(body: Data): string {
  return "0x" + createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

/**
 * Persists the matching payout ID and initial terms once, including recovery after a lost response.
 * Inputs: db - Attempt store. transferId - Merchant reference. hash - Request digest. id - Rapyd ID. terms - Validated economics.
 * Returns: Nothing. Errors: RapydError on conflicting identity or database failure.
 */
async function bindPayout(
  db: Pool, transferId: string, hash: string, id: string, terms: FxTerms | null, evidence?: PaymentEvidence,
): Promise<void> {
  const updated = await db.query(
    "UPDATE rapyd_payouts SET payout_id=$3, fx_terms=CASE WHEN fx_phase='CREATING' THEN $4::jsonb ELSE fx_terms END, " +
    "fx_phase=CASE WHEN fx_phase='CREATING' THEN 'AWAITING_CONFIRMATION' ELSE fx_phase END, " +
    "create_evidence=COALESCE(create_evidence,$5::jsonb) " +
    "WHERE merchant_reference=$1 AND request_digest=$2 AND (payout_id IS NULL OR payout_id=$3)",
    [transferId, hash, id, terms, evidence === undefined ? null : {
      ...storeEvidence(evidence), termsDigest: terms === null ? null : rapydFrozenTermsHash(terms),
    }],
  );
  if (updated.rowCount !== 1) throw new RapydError("evidence", "Rapyd payout identity changed during reconciliation");
}

/**
 * Captures safe provider evidence metadata without persisting recipient or wallet data.
 * Inputs: data - Bound provider object. id - Provider ID. digest - Exact HTTP body digest.
 *   source - Provenance. state - Verified lifecycle interpretation. Returns: Evidence. Errors: None.
 */
function payoutEvidence(data: Data, id: string, digest: Bytes32, source: PaymentEvidence["source"], state: PaymentState): PaymentEvidence {
  const paid = minorUnits(data.paid_amount);
  return { state, source, rawStatus: typeof data.status === "string" ? data.status : "UNKNOWN",
    payloadDigest: digest, providerReference: id, observedAt: Math.floor(Date.now() / 1000),
    providerCreatedAt: /^[1-9]\d{9}$/.test(String(data.created_at)) ? Number(data.created_at) : null,
    providerPaidAt: /^[1-9]\d{9}$/.test(String(data.paid_at)) ? Number(data.paid_at) : null,
    paid: paid === null ? null : { currency: "INR", minor: paid } };
}

/**
 * Converts INR evidence for PostgreSQL JSONB without losing precision.
 * Inputs: evidence - Bound Rapyd observation. Returns: JSON-safe metadata. Errors: None.
 */
function storeEvidence(evidence: PaymentEvidence): StoredEvidence {
  const { paid, ...metadata } = evidence;
  return { ...metadata, paidMinor: paid?.minor.toString() ?? null };
}

/** Independent sandbox experiment. Its reference cannot match a customer attempt or a webhook. */
export const RAPYD_AUTO_FX_EXPERIMENT = "d06d2_f59109c7cb3944c79d69bbaa5798ef65";

/**
 * Builds the exact automatic-FX characterization request. This operation performs no I/O.
 * Inputs: config - Existing synthetic USD sender, beneficiary and sandbox wallet profile.
 * Returns: Exact request and digest for approval. Errors: RapydError if the corridor is outside the experiment.
 */
export function planRapydAutomaticFx(config: RapydConfig) {
  if (config.method !== "in_ach_bank" || config.senderCurrency !== "USD") {
    throw new RapydError("validation", "The automatic FX experiment requires the sandbox USD to INR ACH profile");
  }
  const reference = RAPYD_AUTO_FX_EXPERIMENT;
  const body = fixedPayoutBody(config, 10_000n, reference, true);
  return { origin: ORIGIN, path: "/v1/payouts", reference, body, digest: rapydRequestDigest(body) };
}

/**
 * Submits the separately approved sandbox experiment once. Only standalone tooling may call this
 * operation. Response loss leaves the experiment fenced for read-only recovery.
 * Inputs: config - Synthetic sandbox profile. db - Durable experiment store. approvedDigest - Exact approved request digest.
 *   transport - HTTPS fetch. Returns: Submission evidence. Errors: RapydError or database failure.
 */
export async function submitRapydAutomaticFx(
  config: RapydConfig, db: Pool, approvedDigest: string, transport: typeof fetch = fetch,
): Promise<TransferReceipt> {
  const plan = planRapydAutomaticFx(config);
  if (approvedDigest !== plan.digest) throw new RapydError("validation", "Exact experiment request approval is required");
  const call = requestWith(config, transport);
  await preflight(config, plan.body, transport);
  const existing = await call("GET", "/v1/payouts?merchant_reference_id=" + plan.reference + "&limit=2");
  if (!Array.isArray(existing) || existing.length !== 0) {
    throw new RapydError("uncertain", "The experiment reference could not be verified as unused");
  }
  const inserted = await db.query(
    "INSERT INTO rapyd_fx_experiments (merchant_reference,request_digest) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [plan.reference, plan.digest],
  );
  if (inserted.rowCount !== 1) throw new RapydError("uncertain", "Rapyd experiment is already fenced; reconcile without sending");
  let digest!: Bytes32;
  const data = object(await call("POST", plan.path, plan.body, plan.reference, value => { digest = value; }));
  const id = verifyEvidence(data, plan.body);
  const evidence = payoutEvidence(data, id, digest, "acknowledgement", "SUBMITTED");
  await db.query("UPDATE rapyd_fx_experiments SET payout_id=$2,evidence=$3 WHERE merchant_reference=$1",
    [plan.reference, id, storeEvidence(evidence)]);
  return { providerEventId: id, evidence };
}

/**
 * Builds the exact automatic request for the approved, ordinary vault attempt reference.
 * Inputs: config - Sandbox route. transfer - Exact authorized INR payment.
 * Returns: Request bytes as a provider object. Errors: Invalid currency, recipient, method or amount.
 */
export function buildRapydSandboxAutoBody(config: RapydConfig, transfer: TransferRequest): Data {
  const body = buildRapydPayoutBody(config, transfer);
  if (config.method !== "in_ach_bank" || config.senderCurrency !== "USD" || requestedPayout(transfer).minor !== RAPYD_DEMO_PAISE) {
    throw new RapydError("validation", "The sandbox automatic exception is limited to INR 100 on the saved USD bank route");
  }
  return { ...body, confirm_automatically: true };
}

type DemoFence = {
  authorization: Hex;
  availableBeforeUsdCents: string;
  ledgerStartSeconds: number;
  ledgerBefore: string[];
  completionStartedAt?: string;
  accounting?: Data;
};
const DEMO_ROLE_ABI = parseAbi(["function coordinator() view returns (address)"]);

/**
 * Binds the one-use adapter to a distinct isolated schema, actual chain scope, and signed consent.
 * Inputs: config - Rapyd Sandbox profile. db - Isolated schema. chain - Hedera testnet client.
 *   approval - Fixed intent, quote and signatures. usd - Fresh public USD per USDC in 10^8 units.
 *   transport - Rapyd HTTPS transport. Returns: Worker payout adapter. Errors: Scope or signature failure.
 */
export async function createRapydSandboxAutoClient(
  config: RapydConfig, db: Pool, chain: PublicClient, approval: RapydDemoApproval,
  usd: () => Promise<{ bidE8: bigint; observedAt: number }>, transport: typeof fetch = fetch,
): Promise<PayoutClient> {
  const orderId = approval.selected.quote.orderId;
  const transferId = rapydMerchantReference(approval.vault, orderId);
  const recipient = "rapyd:" + config.beneficiaryId;
  const body = buildRapydSandboxAutoBody(config, { transferId, recipient, payout: { currency: "INR", minor: RAPYD_DEMO_PAISE } });
  const requestDigest = rapydRequestDigest(body);
  const profileHash = rapydProfileHash(config.method, config.beneficiaryId, config.senderId, config.walletId);
  const scope = await db.query<{ schema: string; isolated: boolean }>(
    "SELECT current_schema() AS schema, inet_server_addr() IS NOT NULL AS isolated",
  );
  if (scope.rows[0]?.schema !== "payblo_demo06e" || !scope.rows[0].isolated || BigInt(await chain.getChainId()) !== 296n) {
    throw new RapydError("validation", "Automatic FX requires the isolated DEMO-06E worker schema on Hedera testnet");
  }
  const operator = await chain.readContract({ address: approval.vault, abi: DEMO_ROLE_ABI, functionName: "coordinator" });
  const { digest: authorization } = await verifyRapydDemoApproval(approval, operator, profileHash, requestDigest, approval.consent.issuedAt);
  const call = requestWith(config, transport);
  const walletPath = "/v1/ewallets/" + config.walletId;
  const listPath = "/v1/payouts?merchant_reference_id=" + transferId + "&limit=2";

  /**
   * Rejects any attempt besides the signed vault reference and exact request body.
   * Inputs: transfer - Worker request. Returns: Nothing. Errors: Validation failure.
   */
  function assertTransfer(transfer: TransferRequest): void {
    if (rapydRequestDigest(buildRapydSandboxAutoBody(config, transfer)) !== requestDigest) {
      throw new RapydError("validation", "Automatic FX request differs from the isolated signed scope");
    }
  }

  /**
   * Reads recent Sandbox USD wallet and ledger balances for this exact selected wallet.
   * Inputs: since - Inclusive epoch seconds. Returns: USD cents and recent ledger rows. Errors: Unusable balance or ledger.
   */
  async function walletSnapshot(since: number) {
    const [accounts, ledger] = await Promise.all([
      call("GET", walletPath + "/accounts"),
      call("GET", walletPath + "/transactions?currency=USD&start_date=" + since + "&page_size=100&page_number=1"),
    ]);
    const balances = Array.isArray(accounts) ? accounts.map(object).filter(row => row.currency === "USD") : [];
    const available = balances.length === 1 ? minorUnits(balances[0]!.balance) : null;
    const rows = Array.isArray(ledger) ? ledger.map(object) : null;
    if (available === null || rows === null || rows.length >= 100 ||
        rows.some(row => typeof row.id !== "string" || row.currency !== "USD" || row.ewallet_id !== config.walletId) ||
        new Set(rows.map(row => row.id)).size !== rows.length) {
      throw new RapydError("evidence", "The selected USD sandbox wallet and ledger cannot be reconciled");
    }
    return { available, rows };
  }

  /**
   * Rechecks fresh independent USDC pricing, the indicated USD principal and sandbox liquidity.
   * Inputs: None. Returns: Wallet baseline. Errors: Read failure, stale reference or modeled spend violation.
   */
  async function prepareCosts() {
    const since = Math.floor(Date.now() / 1000) - 120;
    const [reference, indication, wallet] = await Promise.all([usd(), readFxIndication(() =>
      call("GET", "/v1/fx_rates?action_type=payout&buy_currency=INR&sell_currency=USD&fixed_side=buy&amount=100.00"),
    RAPYD_DEMO_PAISE), walletSnapshot(since)]);
    const now = Math.floor(Date.now() / 1000);
    if (reference.observedAt > now || now - reference.observedAt > 60 ||
        reference.bidE8 < RAPYD_DEMO_USDC_FLOOR_E8 || reference.bidE8 > 103_000_000n ||
        now - indication.observedAt > 60 || indication.sell > RAPYD_DEMO_MODEL_USD_CENTS ||
        wallet.available < RAPYD_DEMO_MODEL_USD_CENTS) {
      throw new RapydError("evidence", "Automatic FX failed the fresh modeled cost or wallet preflight");
    }
    return { authorization, availableBeforeUsdCents: wallet.available.toString(), ledgerStartSeconds: since,
      ledgerBefore: wallet.rows.map(row => String(row.id)), observedUsdcUsdE8: reference.bidE8.toString(),
      senderIndicationUsdCents: indication.sell.toString(), rateInrPerUsdE12: indication.rate.toString() };
  }

  /**
   * Prepares a provider submission behind the existing settlement worker and a single committed attempt fence.
   * Inputs: transfer - Exact committed transfer. Returns: One-shot execution. Errors: Unsafe approval, state or read.
   */
  async function prepareTransfer(transfer: TransferRequest) {
    assertTransfer(transfer);
    await verifyRapydDemoApproval(approval, operator, profileHash, requestDigest, BigInt(Math.floor(Date.now() / 1000)));
    await assertRapydDemoVault(chain, approval, "ASSIGNED");
    await Promise.all([preflight(config, body, transport), prepareCosts()]);
    /**
     * Creates the exact payout after the vault has bound the attempt and the database accepts the fence.
     * Inputs: None. Returns: Acknowledgement only. Errors: Failed fence or provider acknowledgement.
     */
    return async (): Promise<TransferReceipt> => {
      await verifyRapydDemoApproval(approval, operator, profileHash, requestDigest, BigInt(Math.floor(Date.now() / 1000)));
      const [baseline, existing] = await Promise.all([prepareCosts(), call("GET", listPath)]);
      if (!Array.isArray(existing) || existing.length !== 0) throw new RapydError("uncertain", "Sandbox reference is already present or ambiguous");
      await assertRapydDemoVault(chain, approval, "PAYING");
      const inserted = await db.query(
        "INSERT INTO rapyd_payouts (merchant_reference,request_digest,provider_ref_hash,create_evidence) " +
        "SELECT $1,$2,$3,jsonb_build_object('sandbox_automatic',$4::jsonb) " +
        "WHERE clock_timestamp() + interval '10 seconds' < to_timestamp($5::double precision) ON CONFLICT DO NOTHING",
        [transferId, requestDigest, approval.consent.providerRefHash, baseline, approval.consent.expiry.toString()],
      );
      if (inserted.rowCount !== 1) throw new RapydError("uncertain", "Automatic FX submission is expired or already fenced");
      if (BigInt(Math.floor(Date.now() / 1000) + 10) >= approval.consent.expiry) {
        throw new RapydError("uncertain", "Automatic FX expired after fencing");
      }
      let digest!: Bytes32;
      const vendor = object(await call("POST", "/v1/payouts", body, transferId, value => { digest = value; }));
      const id = verifyEvidence(vendor, body);
      const evidence = payoutEvidence(vendor, id, digest, "acknowledgement", "SUBMITTED");
      await db.query(
        "UPDATE rapyd_payouts SET payout_id=$2,create_evidence=jsonb_set(create_evidence,'{acknowledgement}',$3::jsonb) " +
        "WHERE merchant_reference=$1 AND (payout_id IS NULL OR payout_id=$2)", [transferId, id, storeEvidence(evidence)],
      );
      return { providerEventId: id, evidence };
    };
  }

  /**
   * Processes the same guarded preparation path for direct adapter consumers.
   * Inputs: transfer - Exact committed transfer. Returns: Acknowledgement. Errors: Unsafe scope or provider failure.
   */
  async function initiateTransfer(transfer: TransferRequest): Promise<TransferReceipt> {
    return (await prepareTransfer(transfer))();
  }

  /**
   * Reads and binds the one independent provider record, including recovery after a lost creation response.
   * Inputs: transfer - Committed request. Returns: Payout, digest and persisted baseline, or null. Errors: Conflicting evidence.
   */
  async function independentlyRead(transfer: TransferRequest) {
    assertTransfer(transfer);
    const row = (await db.query<{ payout_id: string | null; fence: DemoFence }>(
      "SELECT payout_id,create_evidence->'sandbox_automatic' AS fence FROM rapyd_payouts " +
      "WHERE merchant_reference=$1 AND request_digest=$2 AND provider_ref_hash=$3 AND fx_phase IS NULL",
      [transferId, requestDigest, approval.consent.providerRefHash],
    )).rows[0];
    if (row?.fence?.authorization !== authorization) return null;
    let id = row.payout_id;
    if (!id) {
      const list = await call("GET", listPath);
      if (!Array.isArray(list) || list.length !== 1 || object(list[0]).merchant_reference_id !== transferId ||
          !PAYOUT_ID.test(String(object(list[0]).id))) return null;
      id = String(object(list[0]).id);
    }
    let digest!: Bytes32;
    let vendor: Data;
    try {
      vendor = object(await call("GET", "/v1/payouts/" + id, undefined, undefined, value => { digest = value; }));
    } catch (error) {
      if (error instanceof RapydError && error.code === "ERROR_GET_PAYOUT") return null;
      throw error;
    }
    if (verifyEvidence(vendor, body) !== id) throw new RapydError("evidence", "Sandbox automatic payout evidence differs");
    if (row.payout_id === null) {
      const bound = await db.query("UPDATE rapyd_payouts SET payout_id=$2 WHERE merchant_reference=$1 AND (payout_id IS NULL OR payout_id=$2)",
        [transferId, id]);
      if (bound.rowCount !== 1) throw new RapydError("evidence", "Sandbox payout identifier is already bound elsewhere");
    }
    return { vendor, id, digest, fence: row.fence };
  }

  /**
   * Completes an eligible independently verified Sandbox payout with a signed empty request body at most once.
   * Inputs: transfer - Exact committed transfer. Returns: Nothing. Errors: Provider uncertainty remains fenced.
   */
  async function completeSandboxTransfer(transfer: TransferRequest): Promise<void> {
    const found = await independentlyRead(transfer);
    if (!found || found.fence.completionStartedAt || found.vendor.status !== "Created" ||
        minorUnits(found.vendor.paid_amount) !== 0n || found.vendor.paid_at !== null) return;
    await assertRapydDemoVault(chain, approval, "PAYING");
    const started = await db.query(
      "UPDATE rapyd_payouts SET create_evidence=jsonb_set(create_evidence,'{sandbox_automatic,completionStartedAt}',to_jsonb(clock_timestamp())) " +
      "WHERE merchant_reference=$1 AND payout_id=$2 AND create_evidence#>>'{sandbox_automatic,authorization}'=$3 " +
      "AND create_evidence#>>'{sandbox_automatic,completionStartedAt}' IS NULL",
      [transferId, found.id, authorization],
    );
    if (started.rowCount !== 1) return;
    const key = "pbe_" + createHash("sha256").update(transferId).digest("hex").slice(0, 36);
    let digest!: Bytes32;
    const vendor = object(await call("POST", "/v1/payouts/complete/" + found.id, undefined, key, value => { digest = value; }));
    if (verifyEvidence(vendor, body) !== found.id) throw new RapydError("evidence", "Completion response cannot bind to this payout");
    await db.query("UPDATE rapyd_payouts SET create_evidence=jsonb_set(create_evidence,'{completionAcknowledgement}',$2::jsonb) " +
      "WHERE merchant_reference=$1 AND payout_id=$3",
    [transferId, storeEvidence(payoutEvidence(vendor, found.id, digest, "acknowledgement", "SUBMITTED")), found.id]);
  }

  /**
   * Reconciles the isolated provider wallet and persists exact observed exposure without imputing missing fees.
   * Inputs: found - Independently retrieved full payment. Returns: Whether wallet and ledger agree.
   * Errors: Provider or database failure.
   */
  async function reconcileWallet(found: NonNullable<Awaited<ReturnType<typeof independentlyRead>>>): Promise<boolean> {
    const wallet = await walletSnapshot(found.fence.ledgerStartSeconds);
    const rows = wallet.rows.filter(row => !found.fence.ledgerBefore.includes(String(row.id)));
    const line = rows.find(row => row.type === "payout_funds_out" && row.status === "CLOSED" &&
      Number(row.created_at) === Number(found.vendor.created_at));
    const amounts = rows.map(row => {
      const amount = String(row.amount);
      return row.status === "CLOSED" && amount.startsWith("-") ? minorUnits(amount.slice(1)) : null;
    });
    const debit = BigInt(found.fence.availableBeforeUsdCents) - wallet.available;
    if (!line || debit <= 0n || amounts.some(value => value === null) ||
        amounts.reduce<bigint>((total, value) => total + (value ?? 0n), 0n) !== debit ||
        rows.some(row => row !== line && !String(row.type).toLowerCase().includes("fee"))) return false;
    const fees = object(found.vendor.payout_fees);
    const feeUsdCents = (fees.fee_currency ?? fees.currency_code) === "USD" ? minorUnits(fees.total_merchant_fees) : null;
    const evidence = {
      debitUsdCents: debit.toString(), feeUsdCents: feeUsdCents?.toString() ?? null,
      budgetVarianceUsdCents: (debit - RAPYD_DEMO_MODEL_USD_CENTS).toString(),
      operatorOverrunUsdCents: (debit > RAPYD_DEMO_MODEL_USD_CENTS ? debit - RAPYD_DEMO_MODEL_USD_CENTS : 0n).toString(),
      ledger: rows.map(row => ({ id: row.id, amount: row.amount, createdAt: row.created_at, type: row.type })),
      availableAfterUsdCents: wallet.available.toString(), paidPaise: RAPYD_DEMO_PAISE.toString(),
      fxRate: String(found.vendor.fx_rate), retrievedDigest: found.digest,
      customerDebitUsdc: approval.consent.customerDebitUsdc.toString(),
    };
    const recorded = await db.query(
      "UPDATE rapyd_payouts SET create_evidence=jsonb_set(create_evidence,'{sandbox_automatic,accounting}',$2::jsonb) " +
      "WHERE merchant_reference=$1 AND payout_id=$3", [transferId, evidence, found.id],
    );
    return recorded.rowCount === 1;
  }

  /**
   * Provides independent payout status. Only an exact full payment with reconciled expenses can release funds.
   * Inputs: transfer - Exact committed transfer. Returns: Verified or unresolved outcome. Errors: Unsafe vendor data.
   */
  async function getTransferStatus(transfer: TransferRequest): Promise<TransferStatus> {
    const found = await independentlyRead(transfer);
    if (!found) return { status: ProviderStatus.UNKNOWN, providerEventId: transferId + ":MISSING" };
    const paid = minorUnits(found.vendor.paid_amount);
    const exact = outcome(found.vendor, RAPYD_DEMO_PAISE, true) === ProviderStatus.SUCCESS;
    const full = exact && fxRate(found.vendor.fx_rate) !== null && await reconcileWallet(found);
    const partial = paid !== null && paid > 0n && paid < RAPYD_DEMO_PAISE;
    if (partial || (found.vendor.status === "Completed" && !full) || (paid !== null && paid > RAPYD_DEMO_PAISE)) {
      const conflicted = payoutEvidence(found.vendor, found.id, found.digest, "independent", partial ? "PARTIALLY_PAID" : "UNCERTAIN");
      await db.query(
        "UPDATE rapyd_payouts SET create_evidence=jsonb_set(create_evidence,'{sandbox_automatic,reconciliationConflict}',$2::jsonb) " +
        "WHERE merchant_reference=$1 AND payout_id=$3",
        [transferId, storeEvidence(conflicted), found.id],
      );
      throw new RapydError("evidence", "Sandbox payout amount or ledger movement could not be reconciled");
    }
    const active = ["Created", "Pending", "Hold", "Updated"].includes(String(found.vendor.status));
    const state = full ? "VERIFIED_PAID" : active ? "PROCESSING" : "UNCERTAIN";
    const status = full ? ProviderStatus.SUCCESS : active ? ProviderStatus.PENDING : ProviderStatus.UNKNOWN;
    return { status, providerEventId: found.id + ":" + state + ":" + found.digest,
      evidence: payoutEvidence(found.vendor, found.id, found.digest, "independent", state) };
  }

  return { provider: "rapyd", capabilities: payoutCapabilities("rapyd", config.method, "USD", "INR", "automatic")!,
    prepareTransfer, initiateTransfer, getTransferStatus, completeSandboxTransfer };
}
