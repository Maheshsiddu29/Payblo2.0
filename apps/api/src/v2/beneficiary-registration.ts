import { createHash, randomBytes, scrypt } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, newId } from "./context.ts";
import { type RecipientView, recipientView } from "./remittance-recipients.ts";
import { canonicalDigest } from "./settlement/rapyd-usd.ts";
import {
  type BeneficiaryField,
  type BeneficiaryProviderAdapter,
  BeneficiaryProviderError,
  type DeliveryMethod,
  type ProviderBeneficiary,
} from "./settlement/rapyd-beneficiaries.ts";

/**
 * Beneficiary registration lifecycle (M6.2.2, migration 023). One settlement engine: this only creates the provider
 * beneficiary a saved recipient (020) names; paying it stays on the existing payout path (021, 022).
 *
 *   1. The sender picks a destination country and currency; discoverDeliveryMethods reads the provider's methods.
 *   2. startRegistration reads the provider's required fields and commits a durable registration (AWAITING_DETAILS) with
 *      its own provider reference and idempotency key, before any provider write.
 *   3. submitRegistration validates the details against that stored specification (and Payblo's own checks), fences
 *      the registration (SUBMITTING, committed), makes ONE provider write, and binds the answer only if the provider's
 *      record carries our reference, corridor, method and the submitted last four digits. The recipient is created in
 *      the same transaction as REGISTERED.
 *   4. A lost answer is OUTCOME_UNKNOWN: Rapyd has no search by reference, so it is never retried blindly. Only the
 *      sender resending the same details under the same Idempotency-Key, within REPLAY_WINDOW_MS, repeats the same
 *      provider write once (same reference, same provider idempotency key). Otherwise MANUAL_REVIEW.
 *   5. reconcileRecipient compares the provider's current record with the stored snapshot: a change or disappearance
 *      takes the recipient out of sync for good (no quote, no payout).
 *
 * Bank numbers exist in memory for one request only. They are never stored, logged, echoed or sent to any model; a
 * salted scrypt fingerprint recognises a resend of the same details. A registration establishes that the provider
 * accepted the details' format, never that the sender owns the account.
 */

export const SESSION_TTL_MS = 15 * 60_000;
export const REPLAY_WINDOW_MS = 10 * 60_000;
/** A SUBMITTING registration older than this lost its process (the write's outcome is unknown). */
export const STALE_SUBMIT_MS = 2 * 60_000;
/** A recipient checked against the provider longer ago than this is checked again before it is quoted. */
export const RECIPIENT_CHECK_MAX_AGE_MS = 10 * 60_000;
/** Corridors Payblo can pay out today (the payout engine's pinned sender, method and currency). */
export const SUPPORTED_CORRIDORS = [
  { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", entityType: "individual" as const },
  // 026: INR personal remittance (Rapyd Sandbox, bank transfer to an individual in India).
  { country: "IN", currency: "INR", deliveryMethod: "in_ach_bank", entityType: "individual" as const },
];

export type RegistrationState = "AWAITING_DETAILS" | "SUBMITTING" | "REGISTERED" | "REJECTED" | "OUTCOME_UNKNOWN" | "EXPIRED" | "MANUAL_REVIEW";

/** What the app sees of a registration. Never a bank number, a provider reference or a provider id. */
export type RegistrationView = {
  registrationId: string;
  state: RegistrationState;
  corridor: { country: string; currency: string; deliveryMethod: string; entityType: "individual" };
  /** Fields to collect (collected: true), with the provider's pattern. Sensitive fields are shown only as inputs. */
  fields: { name: string; type: string; required: boolean; pattern: string | null; sensitive: boolean; collected: boolean }[];
  provider: { name: "rapyd"; environment: "SANDBOX" };
  /** What a successful registration establishes, and what it does not. */
  verification: { method: "PROVIDER_REGISTRATION"; establishes: "PROVIDER_ACCEPTED_FORMAT"; accountOwnershipVerified: false };
  displayName: string | null;
  accountLast4: string | null;
  recipientId: string | null;
  /** REJECTED: the provider's error code (no message). MANUAL_REVIEW: the reason. */
  failureCode: string | null;
  reviewReason: string | null;
  /** OUTCOME_UNKNOWN: the sender may resend the same details with the same key until this time. */
  replayUntil: string | null;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
};

type RegistrationRow = {
  registration_id: string; cluster: string; owner_wallet: string; provider: string; environment: string; country: string; currency: string;
  entity_type: "individual"; delivery_method: string; field_spec: BeneficiaryField[]; field_spec_sha256: Buffer; provider_reference: string;
  provider_idempotency_key: string; submit_key: string | null; details_salt: Buffer | null; details_fingerprint: Buffer | null; display_name: string | null;
  account_last4: string | null; state: RegistrationState; submit_count: number; provider_beneficiary_id: string | null; provider_snapshot: Record<string, unknown> | null;
  failure_code: string | null; review_reason: string | null; recipient_id: string | null; created_at: Date; expires_at: Date;
  first_submitted_at: Date | null; last_submitted_at: Date | null; resolved_at: Date | null; updated_at: Date;
};

/** Refuses unless saved recipients are enabled with a qualified adapter, on devnet. */
export function requireAdapter(ctx: V2Context): BeneficiaryProviderAdapter {
  const config = ctx.recipients;
  if (ctx.cluster !== "solana-devnet" || config == null || !config.enabled || config.provider === null) {
    throw new V2Error("FIAT_PAYOUT_DISABLED", "Saved bank recipients are not available.");
  }
  return config.provider;
}

/** Runs provider calls in the background class of the shared provider budget: they never take the payout reserve. */
function budgeted<T>(ctx: V2Context, fn: () => Promise<T>): Promise<T> {
  const limiter = ctx.settlement?.limiter;
  return limiter === undefined ? fn() : limiter.withPriority("background", fn);
}

function providerFailure(error: unknown): never {
  if (error instanceof BeneficiaryProviderError) {
    if (error.kind === "unsupported") throw new V2Error("CORRIDOR_UNSUPPORTED", "Bank delivery is not available for this destination.");
    if (error.kind === "not_sent" && error.code === "PROVIDER_RATE_LIMITED") throw new V2Error("RATE_LIMITED", "Too many requests to the bank partner. Try again shortly.");
  }
  throw new V2Error("PROVIDER_UNAVAILABLE", "The bank partner could not be reached. Try again shortly.");
}

function view(row: RegistrationRow, now: Date): RegistrationView {
  const replayUntil = row.state === "OUTCOME_UNKNOWN" && row.first_submitted_at !== null && row.submit_count < 2
    ? new Date(row.first_submitted_at.getTime() + REPLAY_WINDOW_MS) : null;
  return {
    registrationId: row.registration_id, state: row.state,
    corridor: { country: row.country, currency: row.currency, deliveryMethod: row.delivery_method, entityType: row.entity_type },
    fields: row.field_spec.map((f) => ({ name: f.name, type: f.type, required: f.required, pattern: f.pattern, sensitive: f.sensitive, collected: f.collected })),
    provider: { name: "rapyd", environment: "SANDBOX" },
    verification: { method: "PROVIDER_REGISTRATION", establishes: "PROVIDER_ACCEPTED_FORMAT", accountOwnershipVerified: false },
    displayName: row.display_name, accountLast4: row.account_last4, recipientId: row.recipient_id, failureCode: row.failure_code, reviewReason: row.review_reason,
    replayUntil: replayUntil !== null && replayUntil.getTime() > now.getTime() ? replayUntil.toISOString() : null,
    createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

async function owned(db: V2Context["pool"] | PoolClient, principal: SessionPrincipal, registrationId: string, lock = false): Promise<RegistrationRow> {
  const row = (await db.query<RegistrationRow>(
    `SELECT * FROM v2_beneficiary_registrations WHERE registration_id = $1 AND owner_wallet = $2 AND cluster = $3${lock ? " FOR UPDATE" : ""}`,
    [registrationId, principal.walletAddress, principal.cluster])).rows[0];
  if (row === undefined) throw new V2Error("NOT_FOUND", "Registration not found.");
  return row;
}

function corridorOf(body: unknown): { country: string; currency: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const country = typeof b["country"] === "string" ? b["country"] : "";
  const currency = typeof b["currency"] === "string" ? b["currency"] : "";
  if (!/^[A-Z]{2}$/.test(country)) throw new V2Error("VALIDATION_FAILED", "Use a two-letter country code.", null, "country");
  if (!/^[A-Z]{3}$/.test(currency)) throw new V2Error("VALIDATION_FAILED", "Use a three-letter currency code.", null, "currency");
  return { country, currency };
}

/**
 * Lists the provider's delivery methods for a destination, marking the ones Payblo can register and pay today. Read-only.
 *
 * Inputs:
 *   ctx - Context.
 *   query - { country, currency }.
 *
 * Returns:
 *   The corridor, the methods (supported: Payblo can register and pay it) and whether any is supported.
 *
 * Errors:
 *   V2Error FIAT_PAYOUT_DISABLED, VALIDATION_FAILED, CORRIDOR_UNSUPPORTED (the provider does not serve the country),
 *   RATE_LIMITED, PROVIDER_UNAVAILABLE.
 */
export async function discoverDeliveryMethods(ctx: V2Context, query: unknown):
  Promise<{ corridor: { country: string; currency: string }; methods: (DeliveryMethod & { supported: boolean })[]; supported: boolean }> {
  const adapter = requireAdapter(ctx);
  const corridor = corridorOf(query);
  let methods: DeliveryMethod[];
  try {
    methods = await budgeted(ctx, () => adapter.discoverMethods({ ...corridor, entityType: "individual" }));
  } catch (error) {
    providerFailure(error);
  }
  const marked = methods.filter((m) => m.payoutCurrencies.includes(corridor.currency) || m.payoutCurrencies.length === 0).map((m) => ({ ...m,
    supported: m.available && SUPPORTED_CORRIDORS.some((c) => c.country === corridor.country && c.currency === corridor.currency && c.deliveryMethod === m.method) }));
  return { corridor, methods: marked, supported: marked.some((m) => m.supported) };
}

/**
 * Starts a registration: reads the provider's required fields for the chosen method and commits the durable record.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   body - { country, currency, deliveryMethod }.
 *
 * Returns:
 *   The registration (AWAITING_DETAILS) with the fields to collect.
 *
 * Errors:
 *   V2Error FIAT_PAYOUT_DISABLED, VALIDATION_FAILED, CORRIDOR_UNSUPPORTED, RATE_LIMITED, PROVIDER_UNAVAILABLE.
 */
export async function startRegistration(ctx: V2Context, principal: SessionPrincipal, body: unknown): Promise<RegistrationView> {
  const adapter = requireAdapter(ctx);
  const corridor = corridorOf(body);
  const method = (body as Record<string, unknown> | null)?.["deliveryMethod"];
  const supported = SUPPORTED_CORRIDORS.find((c) => c.country === corridor.country && c.currency === corridor.currency && c.deliveryMethod === method);
  if (supported === undefined) throw new V2Error("CORRIDOR_UNSUPPORTED", "Saved bank recipients are available for US / USD ACH and India / INR bank accounts only.");
  let fields: BeneficiaryField[];
  try {
    fields = await budgeted(ctx, () => adapter.requiredFields(supported.deliveryMethod, { ...corridor, entityType: supported.entityType }));
  } catch (error) {
    providerFailure(error);
  }
  // Every field the provider requires must be one Payblo collects, or the registration could never be completed.
  const missing = fields.filter((f) => f.required && !f.collected);
  if (missing.length > 0) throw new V2Error("CORRIDOR_UNSUPPORTED", "The bank partner now requires details Payblo does not collect.");
  const now = ctx.now();
  const id = newId();
  const tag = createHash("sha256").update(`payblo:v2:beneficiary-registration:${id}`).digest("hex");
  const row = (await ctx.pool.query<RegistrationRow>(
    `INSERT INTO v2_beneficiary_registrations (registration_id, cluster, owner_wallet, provider, environment, country, currency, entity_type, delivery_method,
       field_spec, field_spec_sha256, provider_reference, provider_idempotency_key, state, created_at, expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'AWAITING_DETAILS', $14, $15, $14) RETURNING *`,
    [id, principal.cluster, principal.walletAddress, adapter.provider, adapter.environment, corridor.country, corridor.currency, supported.entityType,
      supported.deliveryMethod, JSON.stringify(fields), Buffer.from(canonicalDigest(fields), "hex"), `pbr_${tag.slice(0, 32)}`, `pbri_${tag.slice(32, 64)}`,
      now, new Date(now.getTime() + SESSION_TTL_MS)])).rows[0]!;
  return view(row, now);
}

/** Parsed submission: provider field values (in memory only) and what Payblo keeps. */
export type RegistrationDetails = { fields: Record<string, string>; displayName: string; accountLast4: string };

/** ABA routing number checksum (3-7-1 weights). */
function abaChecksumOk(routing: string): boolean {
  const d = [...routing].map(Number);
  return (3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]! + d[8]!)) % 10 === 0;
}

/**
 * Validates submitted details against the registration's stored provider specification and Payblo's own checks.
 * Errors name the field, never the value.
 *
 * Inputs:
 *   spec - The stored required fields.
 *   body - { displayName?, fields: { name: value } }.
 *
 * Returns:
 *   The details.
 *
 * Errors:
 *   V2Error VALIDATION_FAILED.
 */
export function parseRegistrationDetails(spec: BeneficiaryField[], body: unknown): RegistrationDetails {
  const b = (body ?? {}) as Record<string, unknown>;
  const fail = (field: string, message: string): never => { throw new V2Error("VALIDATION_FAILED", message, null, field); };
  for (const key of Object.keys(b)) if (key !== "fields" && key !== "displayName") fail(key, "is not a supported field.");
  const given = (typeof b["fields"] === "object" && b["fields"] !== null && !Array.isArray(b["fields"]) ? b["fields"] : fail("fields", "Send the requested details.")) as Record<string, unknown>;
  const collected = spec.filter((f) => f.collected);
  for (const key of Object.keys(given)) if (!collected.some((f) => f.name === key)) fail(`fields.${key}`, "is not requested for this destination.");
  const fields: Record<string, string> = {};
  for (const f of collected) {
    const raw = given[f.name];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") {
      if (f.required) fail(`fields.${f.name}`, "is required.");
      continue;
    }
    if (value.length > 100) fail(`fields.${f.name}`, "is too long.");
    if (f.pattern !== null) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(f.pattern);
      } catch {
        return fail(`fields.${f.name}`, "cannot be validated right now.");
      }
      // The provider's own rule: what it would refuse is refused here, before any provider write.
      if (!pattern.test(value)) fail(`fields.${f.name}`, "is not in the format the bank partner accepts.");
    }
    fields[f.name] = value;
  }
  if (fields["aba"] !== undefined && (!/^[0-9]{9}$/.test(fields["aba"]) || !abaChecksumOk(fields["aba"]))) fail("fields.aba", "Enter a valid 9-digit ABA routing number.");
  if (fields["ifsc"] !== undefined && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(fields["ifsc"])) fail("fields.ifsc", "Enter a valid 11-character IFSC code.");
  if (fields["ifsc"] !== undefined) {
    if (fields["account_number"] !== undefined && !/^[0-9]{9,18}$/.test(fields["account_number"])) fail("fields.account_number", "Enter an account number of 9 to 18 digits.");
  } else if (fields["account_number"] !== undefined && !/^[0-9]{4,17}$/.test(fields["account_number"])) fail("fields.account_number", "Enter an account number of 4 to 17 digits.");
  if (fields["bank_account_type"] !== undefined) {
    // US ACH: CHECKING | SAVING; India (in_ach_bank, R1): Checking | Savings.
    const allowed = fields["ifsc"] !== undefined ? ["Checking", "Savings"] : ["CHECKING", "SAVING"];
    if (!allowed.includes(fields["bank_account_type"])) fail("fields.bank_account_type", `Use ${allowed.join(" or ")}.`);
  }
  const name = typeof b["displayName"] === "string" && b["displayName"].trim() !== "" ? b["displayName"].trim()
    : [fields["first_name"], fields["last_name"]].filter(Boolean).join(" ");
  if (name.length < 1 || name.length > 80) fail("displayName", "Use 1 to 80 characters.");
  const last4 = (fields["account_number"] ?? "").slice(-4);
  if (!/^[0-9]{4}$/.test(last4)) fail("fields.account_number", "is required.");
  return { fields, displayName: name, accountLast4: last4 };
}

/** Salted scrypt over the exact provider fields: recognises a resend of the same details without storing them. */
function fingerprint(details: RegistrationDetails, salt: Buffer): Promise<Buffer> {
  const canonical = JSON.stringify(Object.keys(details.fields).sort().map((k) => [k, details.fields[k]]));
  return new Promise((resolve, reject) => scrypt(canonical, salt, 32, { N: 16_384, r: 8, p: 1 }, (error, key) => (error ? reject(error) : resolve(key))));
}

/** Why a provider answer does not bind to this registration, or null. */
export function registrationMismatch(row: Pick<RegistrationRow, "provider_reference" | "country" | "currency" | "entity_type" | "delivery_method">,
  found: ProviderBeneficiary, last4: string | null): string | null {
  if (found.merchantReference !== row.provider_reference) return "PROVIDER_REFERENCE";
  if (found.country !== row.country || found.currency !== row.currency) return "PROVIDER_CORRIDOR";
  if (found.entityType !== row.entity_type || found.category !== "bank") return "PROVIDER_ENTITY";
  if (found.method !== row.delivery_method) return "PROVIDER_METHOD";
  if (last4 !== null && found.accountLast4 !== last4) return "PROVIDER_ACCOUNT_LAST4";
  return null;
}

async function settle(ctx: V2Context, registrationId: string, update: (client: PoolClient, row: RegistrationRow, now: Date) => Promise<void>): Promise<RegistrationRow> {
  return withTransaction(ctx.pool, async (client) => {
    const row = (await client.query<RegistrationRow>(`SELECT * FROM v2_beneficiary_registrations WHERE registration_id = $1 FOR UPDATE`, [registrationId])).rows[0]!;
    await update(client, row, ctx.now());
    return (await client.query<RegistrationRow>(`SELECT * FROM v2_beneficiary_registrations WHERE registration_id = $1`, [registrationId])).rows[0]!;
  });
}

/**
 * Submits the details for a registration: validate, fence, one provider write, bind. Idempotent on the caller's key.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   registrationId - The registration (from startRegistration).
 *   body - { displayName?, fields }.
 *   submitKey - The caller's Idempotency-Key.
 *
 * Returns:
 *   The registration and, when REGISTERED, the recipient.
 *
 * Errors:
 *   V2Error NOT_FOUND, VALIDATION_FAILED, REGISTRATION_EXPIRED, REGISTRATION_IN_PROGRESS, REGISTRATION_OUTCOME_UNKNOWN (resend
 *   the same details with the same key), IDEMPOTENCY_KEY_REUSED (same key, different details), INVALID_STATE (final),
 *   RECIPIENT_INVALID (provider refused), RATE_LIMITED / PROVIDER_UNAVAILABLE (nothing was sent).
 */
export async function submitRegistration(ctx: V2Context, principal: SessionPrincipal, registrationId: string, body: unknown, submitKey: string):
  Promise<{ registration: RegistrationView; recipient: RecipientView | null }> {
  const adapter = requireAdapter(ctx);
  if (submitKey.length < 8 || submitKey.length > 128) throw new V2Error("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key of 8 to 128 characters.");
  const current = await owned(ctx.pool, principal, registrationId);
  const details = parseRegistrationDetails(current.field_spec, body);
  const salt = current.details_salt ?? randomBytes(16);
  const print = await fingerprint(details, salt);
  const done = (row: RegistrationRow) => resultOf(ctx, principal, row);

  // Decide, under the row lock, whether this call may write to the provider. Everything is committed before the write.
  const decision = await withTransaction(ctx.pool, async (client) => {
    const row = await owned(client, principal, registrationId, true);
    const now = ctx.now();
    const sameKey = row.submit_key === null || row.submit_key === submitKey;
    const sameDetails = row.details_fingerprint === null || row.details_fingerprint.equals(print);
    switch (row.state) {
      case "REGISTERED":
      case "REJECTED":
        if (row.submit_key === submitKey && sameDetails) return { kind: "answer" as const, row };
        throw new V2Error("INVALID_STATE", "This registration is complete. Start a new one for different details.");
      case "EXPIRED":
        throw new V2Error("REGISTRATION_EXPIRED", "This registration expired. Start again.");
      case "MANUAL_REVIEW":
        throw new V2Error("INVALID_STATE", "This registration needs review by Payblo. Start a new one or contact support.");
      case "SUBMITTING":
        throw new V2Error("REGISTRATION_IN_PROGRESS", "This registration is being submitted.");
      case "AWAITING_DETAILS": {
        if (row.expires_at.getTime() <= now.getTime()) {
          await client.query(`UPDATE v2_beneficiary_registrations SET state = 'EXPIRED', resolved_at = $2, updated_at = $2 WHERE registration_id = $1`, [row.registration_id, now]);
          return { kind: "expired" as const };
        }
        if (!sameKey) throw new V2Error("IDEMPOTENCY_KEY_REUSED", "This registration was submitted with another key.");
        if (!sameDetails) throw new V2Error("IDEMPOTENCY_KEY_REUSED", "Different details were submitted for this registration.");
        break;
      }
      case "OUTCOME_UNKNOWN": {
        if (row.submit_key !== submitKey || !sameDetails) {
          throw new V2Error("REGISTRATION_OUTCOME_UNKNOWN", "Resend exactly the same details with the same key to finish this registration.");
        }
        if (row.submit_count >= 2 || now.getTime() - row.first_submitted_at!.getTime() > REPLAY_WINDOW_MS) {
          await client.query(`UPDATE v2_beneficiary_registrations SET state = 'MANUAL_REVIEW', review_reason = 'OUTCOME_UNKNOWN_UNRESOLVED', resolved_at = $2,
            updated_at = $2 WHERE registration_id = $1`, [row.registration_id, now]);
          return { kind: "review" as const };
        }
        break;
      }
    }
    // The fence: the provider write is recorded as started before it is made. A concurrent submit loses here.
    const moved = await client.query(
      `UPDATE v2_beneficiary_registrations SET state = 'SUBMITTING', submit_count = submit_count + 1, submit_key = $2, details_salt = COALESCE(details_salt, $3),
         details_fingerprint = COALESCE(details_fingerprint, $4), display_name = $5, account_last4 = $6, first_submitted_at = COALESCE(first_submitted_at, $7),
         last_submitted_at = $7, updated_at = $7
       WHERE registration_id = $1 AND state IN ('AWAITING_DETAILS', 'OUTCOME_UNKNOWN')`,
      [row.registration_id, submitKey, salt, print, details.displayName, details.accountLast4, now]);
    if ((moved.rowCount ?? 0) !== 1) throw new V2Error("REGISTRATION_IN_PROGRESS", "This registration is being submitted.");
    return { kind: "write" as const, row };
  });
  if (decision.kind === "answer") return done(decision.row);
  if (decision.kind === "expired") throw new V2Error("REGISTRATION_EXPIRED", "This registration expired. Start again.");
  if (decision.kind === "review") throw new V2Error("INVALID_STATE", "This registration needs review by Payblo. Start a new one or contact support.");

  const row = decision.row;
  let found: ProviderBeneficiary;
  try {
    found = await budgeted(ctx, () => adapter.register({
      method: row.delivery_method, corridor: { country: row.country, currency: row.currency, entityType: row.entity_type },
      fields: details.fields, merchantReference: row.provider_reference, idempotencyKey: row.provider_idempotency_key,
    }));
  } catch (error) {
    const kind = error instanceof BeneficiaryProviderError ? error.kind : "uncertain";
    if (kind === "not_sent") {
      // Provably never left Payblo: back to AWAITING_DETAILS (the one allowed decrement), retryable with the same key.
      await settle(ctx, row.registration_id, async (client, r, now) => {
        await client.query(`UPDATE v2_beneficiary_registrations SET state = 'AWAITING_DETAILS', submit_count = submit_count - 1, updated_at = $2
          WHERE registration_id = $1 AND state = 'SUBMITTING'`, [r.registration_id, now]);
      });
      providerFailure(error);
    }
    if (kind === "rejected") {
      const code = (error as BeneficiaryProviderError).code ?? "REJECTED";
      await settle(ctx, row.registration_id, async (client, r, now) => {
        await client.query(`UPDATE v2_beneficiary_registrations SET state = 'REJECTED', failure_code = $2, resolved_at = $3, updated_at = $3
          WHERE registration_id = $1 AND state = 'SUBMITTING'`, [r.registration_id, code.slice(0, 64), now]);
      });
      // The provider's message may echo submitted details: never passed on.
      throw new V2Error("RECIPIENT_INVALID", "The bank partner did not accept these details. Check them and start again.");
    }
    await settle(ctx, row.registration_id, async (client, r, now) => {
      await client.query(`UPDATE v2_beneficiary_registrations SET state = 'OUTCOME_UNKNOWN', updated_at = $2 WHERE registration_id = $1 AND state = 'SUBMITTING'`,
        [r.registration_id, now]);
    });
    throw new V2Error("REGISTRATION_OUTCOME_UNKNOWN", "The bank partner did not confirm the registration. Send the same details again with the same key.");
  }
  const bound = await bindRegistration(ctx, row.registration_id, found, details.accountLast4);
  return done(bound);
}

/** Binds a provider answer to a SUBMITTING registration and creates the recipient, or sends it to review. */
async function bindRegistration(ctx: V2Context, registrationId: string, found: ProviderBeneficiary, last4: string): Promise<RegistrationRow> {
  return settle(ctx, registrationId, async (client, row, now) => {
    if (row.state !== "SUBMITTING") return;
    let reason = registrationMismatch(row, found, last4);
    if (reason === null) {
      const taken = (await client.query(`SELECT 1 FROM v2_beneficiary_registrations WHERE provider_beneficiary_id = $1 AND registration_id <> $2
        UNION ALL SELECT 1 FROM v2_remittance_recipients WHERE provider_beneficiary_id = $1`, [found.id, registrationId])).rowCount ?? 0;
      if (taken > 0) reason = "PROVIDER_ID_ALREADY_BOUND";
    }
    if (reason !== null) {
      await client.query(`UPDATE v2_beneficiary_registrations SET state = 'MANUAL_REVIEW', review_reason = $2, resolved_at = $3, updated_at = $3
        WHERE registration_id = $1`, [registrationId, reason, now]);
      return;
    }
    const recipientId = newId();
    await client.query(
      `INSERT INTO v2_remittance_recipients (recipient_id, cluster, owner_wallet, country, currency, delivery_method, provider, environment,
         provider_beneficiary_id, display_name, account_last4, verification_state, verified_at, provider_checked_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'VERIFIED', $12, $12, $12, $12)`,
      [recipientId, row.cluster, row.owner_wallet, row.country, row.currency, row.delivery_method, row.provider, row.environment, found.id,
        row.display_name, row.account_last4, now]);
    await client.query(
      `UPDATE v2_beneficiary_registrations SET state = 'REGISTERED', provider_beneficiary_id = $2, provider_snapshot = $3, provider_snapshot_sha256 = $4,
         recipient_id = $5, resolved_at = $6, updated_at = $6 WHERE registration_id = $1`,
      [registrationId, found.id, JSON.stringify(found.snapshot), Buffer.from(found.snapshotDigest, "hex"), recipientId, now]);
  });
}

async function resultOf(ctx: V2Context, principal: SessionPrincipal, row: RegistrationRow): Promise<{ registration: RegistrationView; recipient: RecipientView | null }> {
  if (row.state === "REJECTED") throw new V2Error("RECIPIENT_INVALID", "The bank partner did not accept these details. Check them and start again.");
  if (row.state === "MANUAL_REVIEW") throw new V2Error("INVALID_STATE", "This registration needs review by Payblo. Start a new one or contact support.");
  const recipient = row.recipient_id === null ? null : await recipientView(ctx, principal, row.recipient_id);
  return { registration: view(row, ctx.now()), recipient };
}

/**
 * One of the caller's registrations. Errors: NOT_FOUND.
 */
export async function readRegistration(ctx: V2Context, principal: SessionPrincipal, registrationId: string): Promise<RegistrationView> {
  return view(await owned(ctx.pool, principal, registrationId), ctx.now());
}

/**
 * Finds the caller's registration submitted under a key, for the one-step recipient endpoint's replays.
 *
 * Returns: The registration id, or null.
 *
 * Errors: DatabaseError from pg.
 */
export async function registrationForKey(ctx: V2Context, principal: SessionPrincipal, submitKey: string): Promise<string | null> {
  return (await ctx.pool.query<{ registration_id: string }>(
    `SELECT registration_id FROM v2_beneficiary_registrations WHERE owner_wallet = $1 AND cluster = $2 AND submit_key = $3`,
    [principal.walletAddress, principal.cluster, submitKey])).rows[0]?.registration_id ?? null;
}

/**
 * Background recovery (no provider call): expires stale sessions, marks a SUBMITTING registration whose process died as
 * OUTCOME_UNKNOWN, and sends an OUTCOME_UNKNOWN past its replay window to MANUAL_REVIEW.
 *
 * Inputs:
 *   ctx - Context.
 *
 * Returns:
 *   Counts per transition.
 *
 * Errors: DatabaseError from pg.
 */
export async function recoverRegistrations(ctx: V2Context): Promise<{ expired: number; unknown: number; review: number }> {
  const now = ctx.now();
  const expired = await ctx.pool.query(`UPDATE v2_beneficiary_registrations SET state = 'EXPIRED', resolved_at = $1, updated_at = $1
    WHERE state = 'AWAITING_DETAILS' AND expires_at <= $1`, [now]);
  const unknown = await ctx.pool.query(`UPDATE v2_beneficiary_registrations SET state = 'OUTCOME_UNKNOWN', updated_at = $1
    WHERE state = 'SUBMITTING' AND last_submitted_at <= $2`, [now, new Date(now.getTime() - STALE_SUBMIT_MS)]);
  const review = await ctx.pool.query(`UPDATE v2_beneficiary_registrations SET state = 'MANUAL_REVIEW', review_reason = 'OUTCOME_UNKNOWN_UNRESOLVED',
      resolved_at = $1, updated_at = $1
    WHERE state = 'OUTCOME_UNKNOWN' AND (submit_count >= 2 OR first_submitted_at <= $2)`, [now, new Date(now.getTime() - REPLAY_WINDOW_MS)]);
  return { expired: expired.rowCount ?? 0, unknown: unknown.rowCount ?? 0, review: review.rowCount ?? 0 };
}

/**
 * Compares a recipient's provider beneficiary with what was registered. A changed or missing provider record takes the
 * recipient out of sync for good (it can no longer be quoted or paid). Payblo never edits a provider beneficiary.
 *
 * Inputs:
 *   ctx - Context.
 *   recipientId - Recipient.
 *
 * Returns:
 *   The recipient's provider state after the check.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE / RATE_LIMITED (the read failed; nothing changed).
 */
export async function reconcileRecipient(ctx: V2Context, recipientId: string): Promise<"IN_SYNC" | "PROVIDER_CHANGED" | "PROVIDER_MISSING"> {
  const adapter = requireAdapter(ctx);
  const recipient = (await ctx.pool.query<{ provider_beneficiary_id: string | null; provider_state: "IN_SYNC" | "PROVIDER_CHANGED" | "PROVIDER_MISSING";
    account_last4: string; snapshot: Record<string, unknown> | null; reference: string | null }>(
    `SELECT r.provider_beneficiary_id, r.provider_state, r.account_last4, g.provider_snapshot AS snapshot, g.provider_reference AS reference
       FROM v2_remittance_recipients r LEFT JOIN v2_beneficiary_registrations g ON g.recipient_id = r.recipient_id WHERE r.recipient_id = $1`, [recipientId])).rows[0];
  if (recipient === undefined || recipient.provider_beneficiary_id === null) throw new V2Error("NOT_FOUND", "Recipient not found.");
  if (recipient.provider_state !== "IN_SYNC") return recipient.provider_state;
  let found: ProviderBeneficiary | null;
  try {
    found = await budgeted(ctx, () => adapter.retrieve(recipient.provider_beneficiary_id!));
  } catch (error) {
    providerFailure(error);
  }
  let state: "IN_SYNC" | "PROVIDER_CHANGED" | "PROVIDER_MISSING" = "IN_SYNC";
  if (found === null) state = "PROVIDER_MISSING";
  else if (recipient.snapshot !== null ? canonicalDigest(recipient.snapshot) !== found.snapshotDigest : found.accountLast4 !== recipient.account_last4) state = "PROVIDER_CHANGED";
  await ctx.pool.query(`UPDATE v2_remittance_recipients SET provider_state = $2, provider_checked_at = $3, updated_at = CASE WHEN $2 = 'IN_SYNC' THEN updated_at ELSE $3 END
    WHERE recipient_id = $1 AND provider_state = 'IN_SYNC'`, [recipientId, state, ctx.now()]);
  return state;
}
