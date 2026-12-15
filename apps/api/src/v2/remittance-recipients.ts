import type { PoolClient } from "pg";
import { withTransaction } from "../db.ts";
import type { SessionPrincipal } from "./auth.ts";
import { type V2Context, V2Error, newId } from "./context.ts";
import { RECIPIENT_CHECK_MAX_AGE_MS, reconcileRecipient, registrationForKey, requireAdapter, startRegistration, submitRegistration } from "./beneficiary-registration.ts";
import { evaluateCorridor } from "./remittance.ts";
import type { BeneficiaryProviderAdapter } from "./settlement/rapyd-beneficiaries.ts";

/**
 * Sender-owned remittance recipients (M6.3, migration 020).
 *
 * Payblo never stores bank account or routing numbers: the create request hands them once to the payout provider,
 * which answers with its own beneficiary reference; Payblo keeps that reference, the last four digits and a display
 * name. Responses show the last four digits only and never the provider reference. Nothing here is logged, and no
 * recipient detail ever reaches the Smart Funding advisor (JEV) or any other model.
 *
 * Every read and write is scoped to the signed-in wallet and its cluster; another wallet's recipient answers NOT_FOUND,
 * exactly as an unknown one. Recipients are sandbox and devnet only, and off unless the operator enables them AND a
 * qualified provider adapter is configured.
 *
 * M6.2.2: a recipient is created only through a durable beneficiary registration (beneficiary-registration.ts,
 * migration 023), committed before the provider write. Its verification is a provider registration: it establishes that
 * the provider accepted the details' format, never that the sender owns the account (accountOwnershipVerified: false).
 */

/** The one-step create body's bank details (US ACH, individual); handed to the registration once, never persisted. */
export type BeneficiaryDetails = {
  country: "US";
  currency: "USD";
  deliveryMethod: "us_standard_ach_bank";
  holder: { firstName: string; lastName: string };
  bank: { routingNumber: string; accountNumber: string; accountType: "CHECKING" | "SAVING" };
} | {
  /** 026: an individual's bank account in India (IFSC + account number). */
  country: "IN";
  currency: "INR";
  deliveryMethod: "in_ach_bank";
  holder: { firstName: string; lastName: string };
  bank: { ifsc: string; accountNumber: string; accountType: "Checking" | "Savings" };
};

export type RecipientsConfig = { enabled: boolean; provider: BeneficiaryProviderAdapter | null };

export type RecipientView = {
  recipientId: string;
  country: string;
  currency: string;
  deliveryMethod: string;
  displayName: string;
  accountLast4: string;
  /**
   * state VERIFIED means registered with and reconciled against the provider (method PROVIDER_REGISTRATION). It is not
   * bank-account ownership verification: accountOwnershipVerified is always false (no such mechanism exists).
   */
  verification: { state: "VERIFIED" | "REJECTED"; verifiedAt: string | null; method: "PROVIDER_REGISTRATION"; accountOwnershipVerified: false;
    /** IN_SYNC, or the provider's record changed or vanished since registration (then never payable again). */
    providerState: "IN_SYNC" | "PROVIDER_CHANGED" | "PROVIDER_MISSING"; providerCheckedAt: string | null };
  provider: { name: "rapyd"; environment: "SANDBOX" };
  state: "ACTIVE" | "REVOKED";
  version: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
};

type RecipientRow = {
  recipient_id: string; cluster: string; owner_wallet: string; country: string; currency: string; delivery_method: string;
  provider_beneficiary_id: string | null; display_name: string; account_last4: string; verification_state: "VERIFIED" | "REJECTED";
  verified_at: Date | null; revoked_at: Date | null; erased_at: Date | null; version: number; created_at: Date; updated_at: Date;
  provider_state?: "IN_SYNC" | "PROVIDER_CHANGED" | "PROVIDER_MISSING"; provider_checked_at?: Date | null;
};

/** Parsed create body: the stored part and the provider-only part. */
export type CreateRecipientRequest = { displayName: string; details: BeneficiaryDetails };

const NAME = /^[\p{L}\p{M}' .-]{1,40}$/u;

/**
 * Parses a create body. Bank numbers are checked for shape only (ABA routing checksum included) and returned for the
 * provider call; the caller never stores or logs them.
 *
 * Inputs:
 *   value - Request body.
 *
 * Returns:
 *   The parsed request.
 *
 * Errors:
 *   V2Error VALIDATION_FAILED - With the field path, never the value.
 */
export function parseCreateRecipient(value: unknown): CreateRecipientRequest {
  const b = (value ?? {}) as Record<string, unknown>;
  const fail = (field: string, message: string): never => { throw new V2Error("VALIDATION_FAILED", message, null, field); };
  for (const key of Object.keys(b)) if (!["country", "currency", "deliveryMethod", "displayName", "holder", "bank"].includes(key)) fail(key, "is not a supported field.");
  const india = b["country"] === "IN";
  const bankKeys = india ? ["ifsc", "accountNumber", "accountType"] : ["routingNumber", "accountNumber", "accountType"];
  for (const key of Object.keys((b["bank"] ?? {}) as object)) if (!bankKeys.includes(key)) fail(`bank.${key}`, "is not a supported field.");
  if (!((b["country"] === "US" && b["currency"] === "USD") || (india && b["currency"] === "INR"))) fail("corridor", "Saved recipients are available for US / USD and India / INR.");
  if (b["deliveryMethod"] !== (india ? "in_ach_bank" : "us_standard_ach_bank")) fail("deliveryMethod", india ? "Only in_ach_bank is supported for India." : "Only us_standard_ach_bank is supported.");
  const holder = (b["holder"] ?? {}) as Record<string, unknown>;
  const bank = (b["bank"] ?? {}) as Record<string, unknown>;
  const first = typeof holder["firstName"] === "string" ? holder["firstName"].trim() : "";
  const last = typeof holder["lastName"] === "string" ? holder["lastName"].trim() : "";
  if (!NAME.test(first)) fail("holder.firstName", "Enter the account holder's first name.");
  if (!NAME.test(last)) fail("holder.lastName", "Enter the account holder's last name.");
  if (india) {
    const ifsc = typeof bank["ifsc"] === "string" ? bank["ifsc"].trim().toUpperCase() : "";
    const accountNumber = typeof bank["accountNumber"] === "string" ? bank["accountNumber"] : "";
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) fail("bank.ifsc", "Enter a valid 11-character IFSC code.");
    if (!/^[0-9]{9,18}$/.test(accountNumber)) fail("bank.accountNumber", "Enter an account number of 9 to 18 digits.");
    const type = bank["accountType"] === undefined ? "Savings" : bank["accountType"];
    if (type !== "Checking" && type !== "Savings") fail("bank.accountType", "Use Checking or Savings.");
    const name = typeof b["displayName"] === "string" && b["displayName"].trim().length > 0 ? b["displayName"].trim() : `${first} ${last}`;
    if (name.length > 80) fail("displayName", "Use at most 80 characters.");
    return { displayName: name, details: { country: "IN", currency: "INR", deliveryMethod: "in_ach_bank", holder: { firstName: first, lastName: last },
      bank: { ifsc, accountNumber, accountType: type as "Checking" | "Savings" } } };
  }
  const routing = typeof bank["routingNumber"] === "string" ? bank["routingNumber"] : "";
  const account = typeof bank["accountNumber"] === "string" ? bank["accountNumber"] : "";
  if (!/^[0-9]{9}$/.test(routing) || !abaChecksumOk(routing)) fail("bank.routingNumber", "Enter a valid 9-digit ABA routing number.");
  if (!/^[0-9]{4,17}$/.test(account)) fail("bank.accountNumber", "Enter an account number of 4 to 17 digits.");
  const accountType = bank["accountType"] === undefined ? "CHECKING" : bank["accountType"];
  if (accountType !== "CHECKING" && accountType !== "SAVING") fail("bank.accountType", "Use CHECKING or SAVING.");
  const displayName = typeof b["displayName"] === "string" && b["displayName"].trim().length > 0 ? b["displayName"].trim() : `${first} ${last}`;
  if (displayName.length > 80) fail("displayName", "Use at most 80 characters.");
  return { displayName, details: { country: "US", currency: "USD", deliveryMethod: "us_standard_ach_bank", holder: { firstName: first, lastName: last },
    bank: { routingNumber: routing, accountNumber: account, accountType: accountType as "CHECKING" | "SAVING" } } };
}

/** ABA routing number checksum (3-7-1 weights). */
function abaChecksumOk(routing: string): boolean {
  const d = [...routing].map(Number);
  return (3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + (d[2]! + d[5]! + d[8]!)) % 10 === 0;
}

function view(row: RecipientRow): RecipientView {
  return {
    recipientId: row.recipient_id, country: row.country, currency: row.currency, deliveryMethod: row.delivery_method, displayName: row.display_name,
    accountLast4: row.account_last4, verification: { state: row.verification_state, verifiedAt: row.verified_at?.toISOString() ?? null,
      method: "PROVIDER_REGISTRATION", accountOwnershipVerified: false, providerState: row.provider_state ?? "IN_SYNC",
      providerCheckedAt: row.provider_checked_at?.toISOString() ?? null },
    provider: { name: "rapyd", environment: "SANDBOX" }, state: row.revoked_at === null ? "ACTIVE" : "REVOKED", version: row.version,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null,
  };
}

/** The caller's recipient, locked when a client is given. NOT_FOUND for unknown and for another wallet's. */
async function owned(db: V2Context["pool"] | PoolClient, principal: SessionPrincipal, recipientId: string, lock = false): Promise<RecipientRow> {
  const row = (await db.query<RecipientRow>(
    `SELECT * FROM v2_remittance_recipients WHERE recipient_id = $1 AND owner_wallet = $2 AND cluster = $3${lock ? " FOR UPDATE" : ""}`,
    [recipientId, principal.walletAddress, principal.cluster])).rows[0];
  if (row === undefined) throw new V2Error("NOT_FOUND", "Recipient not found.");
  return row;
}

/**
 * Creates a recipient in one call (the M6.3 endpoint, kept compatible): starts a durable beneficiary registration and
 * submits the details under the caller's Idempotency-Key. A resend with the same key and details answers with the same
 * recipient (or finishes an unknown outcome once); different details under the same key are refused.
 *
 * Inputs:
 *   ctx - Context.
 *   principal - Owner.
 *   request - Parsed body.
 *   idempotencyKey - The caller's key.
 *
 * Returns:
 *   The recipient (masked).
 *
 * Errors:
 *   V2Error FIAT_PAYOUT_DISABLED, VALIDATION_FAILED, RECIPIENT_INVALID, REGISTRATION_OUTCOME_UNKNOWN, REGISTRATION_IN_PROGRESS,
 *   IDEMPOTENCY_KEY_REUSED, CORRIDOR_UNSUPPORTED, RATE_LIMITED, PROVIDER_UNAVAILABLE.
 */
export async function createRecipient(ctx: V2Context, principal: SessionPrincipal, request: CreateRecipientRequest, idempotencyKey: string): Promise<RecipientView> {
  requireAdapter(ctx);
  const d = request.details;
  const body = { displayName: request.displayName, fields: d.country === "IN"
    ? { first_name: d.holder.firstName, last_name: d.holder.lastName, bank_account_type: d.bank.accountType, account_number: d.bank.accountNumber, ifsc: d.bank.ifsc }
    : { first_name: d.holder.firstName, last_name: d.holder.lastName, bank_account_type: d.bank.accountType, account_number: d.bank.accountNumber, aba: d.bank.routingNumber } };
  const registrationId = (await registrationForKey(ctx, principal, idempotencyKey))
    ?? (await startRegistration(ctx, principal, { country: d.country, currency: d.currency, deliveryMethod: d.deliveryMethod })).registrationId;
  const { recipient } = await submitRegistration(ctx, principal, registrationId, body, idempotencyKey);
  if (recipient === null) throw new V2Error("REGISTRATION_IN_PROGRESS", "This recipient is being registered.");
  return recipient;
}

/**
 * One of the caller's recipients as the app sees it (used by the registration flow).
 *
 * Errors: V2Error NOT_FOUND.
 */
export async function recipientView(ctx: V2Context, principal: SessionPrincipal, recipientId: string): Promise<RecipientView> {
  return view(await owned(ctx.pool, principal, recipientId));
}

/**
 * Lists the caller's recipients, newest first.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   includeRevoked - Also revoked ones (history screens).
 *
 * Returns:
 *   Up to 100 recipients.
 *
 * Errors: DatabaseError from pg.
 */
export async function listRecipients(ctx: V2Context, principal: SessionPrincipal, includeRevoked: boolean): Promise<{ items: RecipientView[] }> {
  const rows = (await ctx.pool.query<RecipientRow>(
    `SELECT * FROM v2_remittance_recipients WHERE owner_wallet = $1 AND cluster = $2 AND ($3::boolean OR revoked_at IS NULL)
      ORDER BY created_at DESC LIMIT 100`, [principal.walletAddress, principal.cluster, includeRevoked])).rows;
  return { items: rows.map(view) };
}

/** One of the caller's recipients. Errors: NOT_FOUND. */
export async function readRecipient(ctx: V2Context, principal: SessionPrincipal, recipientId: string): Promise<RecipientView> {
  return view(await owned(ctx.pool, principal, recipientId));
}

/**
 * Renames an active recipient. Bank details never change: a different account is a new recipient. Earlier
 * authorized payment terms are unaffected (they hold their own snapshot).
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   recipientId - Recipient.
 *   body - { displayName, expectedVersion } (optimistic concurrency across devices).
 *
 * Returns:
 *   The updated recipient.
 *
 * Errors:
 *   V2Error NOT_FOUND, VALIDATION_FAILED, INVALID_STATE (revoked, or another device changed it first).
 */
export async function updateRecipient(ctx: V2Context, principal: SessionPrincipal, recipientId: string, body: unknown): Promise<RecipientView> {
  const b = (body ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(b)) {
    if (key !== "displayName" && key !== "expectedVersion") throw new V2Error("VALIDATION_FAILED", "Only displayName can be changed. A different bank account is a new recipient.", null, key);
  }
  const name = typeof b["displayName"] === "string" ? b["displayName"].trim() : "";
  if (name.length < 1 || name.length > 80) throw new V2Error("VALIDATION_FAILED", "Use 1 to 80 characters.", null, "displayName");
  if (typeof b["expectedVersion"] !== "number" || !Number.isInteger(b["expectedVersion"])) throw new V2Error("VALIDATION_FAILED", "Send the version you are changing.", null, "expectedVersion");
  return withTransaction(ctx.pool, async (client) => {
    const row = await owned(client, principal, recipientId, true);
    if (row.revoked_at !== null) throw new V2Error("INVALID_STATE", "This recipient was removed.");
    if (row.version !== b["expectedVersion"]) throw new V2Error("INVALID_STATE", "This recipient was changed on another device. Reload it first.");
    const updated = (await client.query<RecipientRow>(
      `UPDATE v2_remittance_recipients SET display_name = $2, version = version + 1, updated_at = $3 WHERE recipient_id = $1 RETURNING *`,
      [recipientId, name, ctx.now()])).rows[0]!;
    return view(updated);
  });
}

/**
 * Revokes a recipient (no new use from now on), optionally erasing its name and last four digits.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   recipientId - Recipient.
 *   erase - Replace the stored name and digits with placeholders.
 *
 * Returns:
 *   The revoked recipient.
 *
 * Errors: V2Error NOT_FOUND.
 */
export async function revokeRecipient(ctx: V2Context, principal: SessionPrincipal, recipientId: string, erase: boolean): Promise<RecipientView> {
  return withTransaction(ctx.pool, async (client) => {
    const row = await owned(client, principal, recipientId, true);
    const now = ctx.now();
    if (row.revoked_at !== null && (!erase || row.erased_at !== null)) return view(row);
    const updated = (await client.query<RecipientRow>(
      `UPDATE v2_remittance_recipients
          SET revoked_at = COALESCE(revoked_at, $2), version = version + 1, updated_at = $2,
              display_name = CASE WHEN $3 THEN 'Removed recipient' ELSE display_name END,
              account_last4 = CASE WHEN $3 THEN '----' ELSE account_last4 END,
              erased_at = CASE WHEN $3 THEN $2 ELSE erased_at END
        WHERE recipient_id = $1 RETURNING *`, [recipientId, now, erase])).rows[0]!;
    return view(updated);
  });
}

export type DeliveryEligibility = {
  recipientId: string;
  corridor: { country: string; currency: string; deliveryMethod: string };
  /** Sandbox delivery to this recipient can be quoted and executed now. */
  eligible: boolean;
  environment: "SANDBOX";
  liveExecutable: false;
  /** Every reason it cannot (empty when eligible). */
  blockedReasons: string[];
  /** Facts that do not block sandbox delivery (for example, no production provider access). */
  notices: string[];
};

/**
 * Whether money can be delivered to this recipient now (Sandbox), with every reason it cannot. Read-only.
 *
 * Inputs:
 *   ctx, principal - Owner scope.
 *   recipientId - Recipient.
 *
 * Returns:
 *   The eligibility.
 *
 * Errors: V2Error NOT_FOUND.
 */
export async function recipientEligibility(ctx: V2Context, principal: SessionPrincipal, recipientId: string): Promise<DeliveryEligibility> {
  let row = await owned(ctx.pool, principal, recipientId);
  // A registered recipient is re-checked against the provider's record when the last check is stale (one read).
  if (row.revoked_at === null && row.provider_beneficiary_id !== null && (row.provider_state ?? "IN_SYNC") === "IN_SYNC" && ctx.recipients?.provider != null &&
      (row.provider_checked_at == null || ctx.now().getTime() - row.provider_checked_at.getTime() > RECIPIENT_CHECK_MAX_AGE_MS)) {
    await reconcileRecipient(ctx, recipientId).catch(() => undefined);
    row = await owned(ctx.pool, principal, recipientId);
  }
  const corridor = await evaluateCorridor(ctx, { country: row.country, currency: row.currency });
  const reasons = new Set<string>();
  const notices = new Set<string>();
  if (row.revoked_at !== null) reasons.add("RECIPIENT_REVOKED");
  if (row.verification_state !== "VERIFIED") reasons.add("RECIPIENT_NOT_VERIFIED");
  if ((row.provider_state ?? "IN_SYNC") !== "IN_SYNC") reasons.add(row.provider_state === "PROVIDER_MISSING" ? "RECIPIENT_PROVIDER_MISSING" : "RECIPIENT_PROVIDER_CHANGED");
  if (row.provider_checked_at == null || ctx.now().getTime() - row.provider_checked_at.getTime() > RECIPIENT_CHECK_MAX_AGE_MS) notices.add("PROVIDER_RECORD_NOT_RECENTLY_CHECKED");
  const unavailable = remittanceUnavailableReason(ctx);
  if (unavailable !== null) reasons.add(unavailable);
  if (corridor.routes.length === 0 || !corridor.routes.some((r) => r.sandboxExecutable)) reasons.add("NO_SANDBOX_ROUTE");
  for (const route of corridor.routes) for (const r of route.blockedReasons) notices.add(r);
  return { recipientId, corridor: { country: row.country, currency: row.currency, deliveryMethod: row.delivery_method }, eligible: reasons.size === 0,
    environment: "SANDBOX", liveExecutable: false, blockedReasons: [...reasons], notices: [...notices] };
}

/**
 * Why remittance to saved recipients is unavailable in this context, or null (M6.1-B).
 *
 * Errors: None.
 */
export function remittanceUnavailableReason(ctx: V2Context): string | null {
  if (ctx.cluster !== "solana-devnet" || ctx.settlement == null) return "SETTLEMENT_UNAVAILABLE";
  if (ctx.recipients == null || !ctx.recipients.enabled || ctx.recipients.provider === null) return "SAVED_RECIPIENTS_UNAVAILABLE";
  if (ctx.settlement.config.remittancePayouts !== true) return "REMITTANCE_PAYOUTS_DISABLED";
  return null;
}
