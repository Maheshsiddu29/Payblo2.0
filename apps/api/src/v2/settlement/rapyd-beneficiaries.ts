import { RapydError, requestWith } from "../../providers/rapyd.ts";
import { canonicalDigest } from "./rapyd-usd.ts";

/**
 * Beneficiary registration at a payout provider (M6.2.2): the provider-independent contract, and Rapyd Sandbox as its
 * first implementation.
 *
 * The contract states only what Payblo relies on and what the provider really offers. Rapyd facts this adapter is
 * built on, from genuine read-only Sandbox responses (evidence/fiat01, fiat02 and m6/beneficiary, 2026-12-13/14):
 *   - GET /v1/payout_method_types?beneficiary_country&payout_currency&sender_country&sender_currency&sender_entity_type
 *     &beneficiary_entity_type&category lists methods (status 1 = available); an unsupported country answers
 *     INVALID_COUNTRY, an unsupported pairing answers SUCCESS with an empty list.
 *   - GET /v1/payout_methods/:type/required_fields?... returns beneficiary_required_fields [{name, regex, is_required,
 *     type}]; for us_standard_ach_bank / individual: first_name, last_name, bank_account_type, account_number, aba
 *     (required) and date_of_birth (optional).
 *   - POST /v1/payouts/beneficiary creates; it echoes merchant_reference_id and returns the FULL account number.
 *   - GET /v1/payouts/beneficiary/:id retrieves (also with the full account number); unknown -> ERROR_GET_BENEFICIARY.
 *   - There is NO beneficiary search or list by merchant reference (both probed paths answer ERROR_GET_PAYOUT), so a
 *     lost create response cannot be resolved by lookup.
 *   - No account-ownership verification is offered or reported for a beneficiary.
 * Not verified in this pass (the documentation site did not serve pages to automated reads, and no provider write was
 * authorized): beneficiary deletion, idempotency-key retention, and 429 semantics for a POST. They are declared as such
 * in capabilities and the service never depends on them.
 */

/** The destination a sender registers. Sender side is the pinned Payblo sender (US company, USD). */
export type BeneficiaryCorridor = { country: string; currency: string; entityType: "individual" };

export type DeliveryMethod = {
  method: string;
  category: string;
  name: string;
  payoutCurrencies: string[];
  entityTypes: string[];
  available: boolean;
};

/** One field the provider requires, as Payblo presents and validates it. */
export type BeneficiaryField = {
  name: string;
  /** Provider type hint ("string" or "number"); every value travels as a string. */
  type: string;
  required: boolean;
  /** The provider's regular expression, or null. */
  pattern: string | null;
  /** Bank identifiers: never stored, logged, echoed or sent to any model. */
  sensitive: boolean;
  /** Collected by Payblo. Optional provider fields are not collected (data minimisation). */
  collected: boolean;
};

/** A provider beneficiary as Payblo keeps it: non-sensitive fields and last four digits only. */
export type ProviderBeneficiary = {
  id: string;
  merchantReference: string;
  country: string;
  currency: string;
  entityType: string;
  category: string;
  method: string;
  accountLast4: string | null;
  /** What Payblo stores and later compares to detect a provider-side change. */
  snapshot: Record<string, string | null>;
  snapshotDigest: string;
};

export type ProviderCapabilities = {
  /** A lost create can be found by its reference. Rapyd: false. */
  searchByReference: boolean;
  /** Rapyd lists a delete operation in its API; not qualified here, so the service never calls it automatically. */
  deletion: "UNQUALIFIED";
  /** No bank-account ownership check is offered. */
  ownershipVerification: "NONE";
  /** What a successful registration does establish. */
  registrationEstablishes: "PROVIDER_ACCEPTED_FORMAT";
  /** Rapyd returns full account numbers in create and retrieve responses (they are discarded on arrival). */
  responsesMaskAccountNumber: boolean;
};

/** Why a provider call failed, for the registration lifecycle. */
export class BeneficiaryProviderError extends Error {
  /**
   * rejected: definite refusal, nothing created. uncertain: a write whose outcome is unknown. not_sent: provably never
   * sent (local budget refusal, authentication refused). unavailable: a read failed. unsupported: corridor not offered.
   */
  readonly kind: "rejected" | "uncertain" | "not_sent" | "unavailable" | "unsupported";
  readonly code: string | null;

  constructor(kind: BeneficiaryProviderError["kind"], message: string, code: string | null = null) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.name = "BeneficiaryProviderError";
  }
}

/** The provider-independent beneficiary port. */
export interface BeneficiaryProviderAdapter {
  readonly provider: "rapyd";
  readonly environment: "SANDBOX";
  readonly capabilities: ProviderCapabilities;
  discoverMethods(corridor: BeneficiaryCorridor): Promise<DeliveryMethod[]>;
  requiredFields(method: string, corridor: BeneficiaryCorridor): Promise<BeneficiaryField[]>;
  /** One provider write. Throws BeneficiaryProviderError. */
  register(request: { method: string; corridor: BeneficiaryCorridor; fields: Record<string, string>; merchantReference: string; idempotencyKey: string }): Promise<ProviderBeneficiary>;
  /** Null when the provider does not know the id. */
  retrieve(beneficiaryId: string): Promise<ProviderBeneficiary | null>;
}

/** Field names that identify a bank account or person and are never stored. */
const SENSITIVE_FIELDS = new Set(["account_number", "aba", "ifsc", "iban", "routing_number", "bic_swift", "sort_code", "clabe", "identification_value", "date_of_birth"]);
/** What Payblo collects for a US ACH individual: the provider's required fields, nothing optional. */
export const COLLECTED_FIELDS: Record<string, readonly string[]> = {
  us_standard_ach_bank: ["first_name", "last_name", "bank_account_type", "account_number", "aba"],
  // 026, IN / INR individual. Field names as on the historical Rapyd Sandbox INR beneficiary (first_name, last_name,
  // account_number, ifsc); the current required list is re-read from the provider at every registration and a required
  // field Payblo does not collect refuses the corridor (startRegistration). Confirmed by the read-only check (pending).
  // R1 (Rapyd Sandbox, 2026-12-15): required first_name, ifsc (11 chars), country, bank_account_type (Checking|Savings),
  // account_number (1-34); optional last_name, date_of_birth (not collected). country is supplied by Payblo (corridor).
  in_ach_bank: ["first_name", "last_name", "bank_account_type", "account_number", "ifsc"],
};
/** Required provider fields Payblo fills from the corridor itself (never asked of the sender). */
const CORRIDOR_SUPPLIED = new Set(["country"]);
const BENEFICIARY = /^beneficiary_[0-9a-f]{32}$/;
const METHOD = /^[a-z0-9_]{3,64}$/;

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function last4(value: unknown): string | null {
  const digits = typeof value === "string" || typeof value === "number" ? String(value).replace(/[^0-9]/g, "") : "";
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/**
 * Reads a provider beneficiary record, keeping non-sensitive fields and last four digits only.
 *
 * Inputs:
 *   value - Provider `data`.
 *
 * Returns:
 *   The beneficiary, or null without a valid id.
 *
 * Errors: None.
 */
export function parseProviderBeneficiary(value: unknown): ProviderBeneficiary | null {
  const d = object(value);
  if (typeof d.id !== "string" || !BENEFICIARY.test(d.id)) return null;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const snapshot: Record<string, string | null> = {
    id: d.id, merchant_reference_id: text(d.merchant_reference_id), country: text(d.country)?.toUpperCase() ?? null,
    currency: text(d.currency)?.toUpperCase() ?? null, entity_type: text(d.entity_type), category: text(d.category),
    default_payout_method_type: text(d.default_payout_method_type) ?? text(d.payout_method_type), bank_account_type: text(d.bank_account_type),
    account_last4: last4(d.account_number), aba_last4: last4(d.aba),
  };
  return {
    id: d.id, merchantReference: snapshot.merchant_reference_id ?? "", country: snapshot.country ?? "", currency: snapshot.currency ?? "",
    entityType: snapshot.entity_type ?? "", category: snapshot.category ?? "", method: snapshot.default_payout_method_type ?? "",
    accountLast4: snapshot.account_last4 ?? null, snapshot, snapshotDigest: canonicalDigest(snapshot),
  };
}

/**
 * Reads the provider's required-field list for one method.
 *
 * Inputs:
 *   method - Delivery method.
 *   value - Provider `data` of required_fields.
 *
 * Returns:
 *   The fields, marked sensitive and collected.
 *
 * Errors:
 *   BeneficiaryProviderError unsupported - The provider returned no specification for this corridor.
 */
export function parseRequiredFields(method: string, value: unknown): BeneficiaryField[] {
  const d = object(value);
  const raw = Array.isArray(d.beneficiary_required_fields) ? d.beneficiary_required_fields : null;
  if (raw === null || d.payout_method_type !== method) throw new BeneficiaryProviderError("unsupported", "The provider offers no field specification for this corridor");
  const collected = new Set(COLLECTED_FIELDS[method] ?? []);
  return raw.map(object).filter((f) => typeof f.name === "string" && /^[a-z_]{2,40}$/.test(f.name) && !CORRIDOR_SUPPLIED.has(String(f.name))).map((f) => ({
    name: String(f.name), type: typeof f.type === "string" ? f.type : "string", required: f.is_required === true,
    pattern: typeof f.regex === "string" && f.regex.length > 0 && f.regex.length <= 200 ? f.regex : null,
    sensitive: SENSITIVE_FIELDS.has(String(f.name)), collected: collected.has(String(f.name)),
  }));
}

function corridorQuery(corridor: BeneficiaryCorridor, extra: Record<string, string> = {}): string {
  return new URLSearchParams({ beneficiary_country: corridor.country, payout_currency: corridor.currency, sender_country: "US", sender_currency: "USD",
    sender_entity_type: "company", beneficiary_entity_type: corridor.entityType, ...extra }).toString();
}

/** Maps a RapydError to the registration lifecycle's error. */
function lifecycleError(error: unknown, write: boolean): BeneficiaryProviderError {
  if (error instanceof BeneficiaryProviderError) return error;
  if (error instanceof RapydError) {
    if (error.code === "PROVIDER_RATE_LIMITED") return new BeneficiaryProviderError("not_sent", "Provider request budget exhausted; nothing was sent", error.code);
    // 401/403: the provider refused to authenticate the request, so it processed nothing.
    if (error.kind === "authentication") return new BeneficiaryProviderError("not_sent", "The provider refused authentication; nothing was registered", "AUTHENTICATION");
    if (error.kind === "rejected") return new BeneficiaryProviderError("rejected", "The provider refused the request", error.code ?? "REJECTED");
    if (write) return new BeneficiaryProviderError("uncertain", "The provider's answer did not establish an outcome");
    return new BeneficiaryProviderError("unavailable", "The provider could not be read");
  }
  return new BeneficiaryProviderError(write ? "uncertain" : "unavailable", "The provider call failed");
}

/**
 * Creates the Rapyd Sandbox beneficiary adapter. Requests are signed and pinned to the Sandbox host by requestWith (no
 * redirects, no retries); pass the settlement limiter's transport so every call spends the shared provider budget.
 *
 * Inputs:
 *   credentials - Sandbox access and secret keys.
 *   transport - HTTPS fetch (rate-limited in service).
 *
 * Returns:
 *   The adapter.
 *
 * Errors: None (calls throw BeneficiaryProviderError).
 */
export function createRapydBeneficiaryAdapter(credentials: { accessKey: string; secretKey: string }, transport: typeof fetch = fetch): BeneficiaryProviderAdapter {
  const call = requestWith(credentials, transport);
  return {
    provider: "rapyd",
    environment: "SANDBOX",
    capabilities: { searchByReference: false, deletion: "UNQUALIFIED", ownershipVerification: "NONE", registrationEstablishes: "PROVIDER_ACCEPTED_FORMAT",
      responsesMaskAccountNumber: false },
    async discoverMethods(corridor) {
      let data: unknown;
      try {
        data = await call("GET", `/v1/payout_method_types?${corridorQuery(corridor, { category: "bank" })}`);
      } catch (error) {
        if (error instanceof RapydError && error.kind === "rejected") throw new BeneficiaryProviderError("unsupported", "The provider does not serve this corridor");
        throw lifecycleError(error, false);
      }
      if (!Array.isArray(data)) throw new BeneficiaryProviderError("unavailable", "The provider did not return a method list");
      return data.map(object).filter((m) => typeof m.payout_method_type === "string" && METHOD.test(m.payout_method_type)).map((m) => ({
        method: String(m.payout_method_type), category: String(m.category ?? ""), name: typeof m.name === "string" ? m.name.slice(0, 80) : String(m.payout_method_type),
        payoutCurrencies: Array.isArray(m.payout_currencies) ? m.payout_currencies.map(String) : [],
        entityTypes: Array.isArray(m.beneficiary_entity_types) ? m.beneficiary_entity_types.map(String) : [],
        available: m.status === 1,
      }));
    },
    async requiredFields(method, corridor) {
      if (!METHOD.test(method)) throw new BeneficiaryProviderError("unsupported", "Unknown delivery method");
      let data: unknown;
      try {
        data = await call("GET", `/v1/payout_methods/${method}/required_fields?${corridorQuery(corridor)}`);
      } catch (error) {
        if (error instanceof RapydError && error.kind === "rejected") throw new BeneficiaryProviderError("unsupported", "The provider does not serve this corridor");
        throw lifecycleError(error, false);
      }
      return parseRequiredFields(method, data);
    },
    async register({ method, corridor, fields, merchantReference, idempotencyKey }) {
      const body: Record<string, string> = { category: "bank", country: corridor.country, currency: corridor.currency, entity_type: corridor.entityType,
        default_payout_method_type: method, merchant_reference_id: merchantReference };
      for (const name of COLLECTED_FIELDS[method] ?? []) {
        if (typeof fields[name] === "string") body[name] = fields[name]!;
      }
      let data: unknown;
      try {
        data = await call("POST", "/v1/payouts/beneficiary", body, idempotencyKey);
      } catch (error) {
        throw lifecycleError(error, true);
      }
      const parsed = parseProviderBeneficiary(data);
      if (parsed === null) throw new BeneficiaryProviderError("uncertain", "The provider acknowledged the beneficiary without a usable id");
      return parsed;
    },
    async retrieve(beneficiaryId) {
      if (!BENEFICIARY.test(beneficiaryId)) return null;
      try {
        return parseProviderBeneficiary(await call("GET", `/v1/payouts/beneficiary/${beneficiaryId}`));
      } catch (error) {
        // Only the provider's explicit "unknown beneficiary" answer means not known; any other failure is a failed read.
        if (error instanceof RapydError && error.code === "ERROR_GET_BENEFICIARY") return null;
        throw lifecycleError(error, false);
      }
    },
  };
}
