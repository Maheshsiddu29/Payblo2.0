import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { amountFromDecimalString, maskDestination, parseAddress, type TrustedFx } from "@payblo/shared";
import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { withTransaction } from "./db.ts";
import { createIntentInTransaction, isUniqueViolation, openRecipient, encryptRecipient, type IntentRequest } from "./intents.ts";
import { parsePurposeCorrection } from "./intelligence/purpose.ts";

type Db = Pool | PoolClient;
type Sealed = { recipient_ciphertext: Buffer; recipient_iv: Buffer; recipient_tag: Buffer };
type Contact = {
  id: string; owner_id: string; owner_address: string; name: string; payer_address: string | null; version: number;
} & { [Field in keyof Sealed]: Buffer | null };
type PaymentRequest = Sealed & {
  id: string; requester_id: string; requester_address: string; payer_id: string; payer_address: string;
  currency: "INR" | "USDC"; amount_minor: string; purpose: string; request_digest: string;
  created_at: Date; expires_at: Date; declined_at: Date | null; intent_id: string | null;
};
const REQUEST_PREFIX = "payment-request/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CustomerError extends Error {
  readonly status: number;
  readonly code: string;

  /** Carries a safe API error. Inputs: status, code, message - Public response fields. Returns: Error. Errors: None. */
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Reads an object body. Inputs: value - Request payload. Returns: Fields. Errors: CustomerError on invalid input. */
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CustomerError(400, "INVALID_BODY", "A JSON object is required.");
  }
  return value as Record<string, unknown>;
}

/** Reads a public row ID. Inputs: value - Supplied UUID. Returns: Canonical ID. Errors: CustomerError if malformed. */
function rowId(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new CustomerError(404, "NOT_FOUND", "Record not found.");
  return value.toLowerCase();
}

/** Validates the payout identifier against the existing provider's accepted format.
 * Inputs: value - Entered UPI. Returns: Normalized identifier. Errors: CustomerError for invalid input.
 */
function recipient(value: unknown): string {
  if (typeof value !== "string" || value.trim().length > 120 || !/^[a-z0-9._-]+@[a-z0-9]+$/i.test(value.trim())) {
    throw new CustomerError(422, "INVALID_RECIPIENT", "Enter a valid sandbox UPI identifier.");
  }
  return value.trim().toLowerCase();
}

/** Binds a ciphertext key to a private row and its owner.
 * Inputs: config - Server key. domain - Record type. id - Row ID. owner - Identity tuple.
 * Returns: Domain-separated AES key. Errors: None.
 */
function rowKey(config: PersistenceConfig, domain: "contact" | "request", id: string, owner: ApiCaller): Buffer {
  return createHmac("sha256", config.recipientKey).update(JSON.stringify([domain, id, owner.ownerId, owner.ownerAddress])).digest();
}

/** Decrypts one selected contact after owner checks.
 * Inputs: config - Server key. owner - Authenticated scope. row - Matching contact.
 * Returns: UPI or null for a wallet-only contact. Errors: Authentication failure.
 */
function contactRecipient(config: PersistenceConfig, owner: ApiCaller, row: Contact): string | null {
  if (!row.recipient_ciphertext || !row.recipient_iv || !row.recipient_tag) return null;
  return openRecipient(rowKey(config, "contact", row.id, owner), {
    ciphertext: row.recipient_ciphertext, iv: row.recipient_iv, tag: row.recipient_tag,
  });
}

/** Returns public contact fields. Inputs: config - Server key. owner - Verified owner. row - Contact.
 * Returns: Contact with a masked destination. Errors: Ciphertext authentication failure.
 */
function contactView(config: PersistenceConfig, owner: ApiCaller, row: Contact) {
  const upi = contactRecipient(config, owner, row);
  return { id: row.id, name: row.name, payerAddress: row.payer_address, version: row.version,
    destination: upi === null ? null : maskDestination(upi) };
}

/** Lists one account's contact book. Inputs: db - Database. config - Server key. owner - Authenticated customer.
 * Returns: Masked contacts and customer's wallet. Errors: Database or ciphertext failure.
 */
export async function listContacts(db: Db, config: PersistenceConfig, owner: ApiCaller) {
  const rows = await db.query<Contact>(
    "SELECT * FROM contacts WHERE owner_id = $1 AND owner_address = $2 ORDER BY lower(name), id", [owner.ownerId, owner.ownerAddress],
  );
  return { wallet: owner.ownerAddress, contacts: rows.rows.map((row) => contactView(config, owner, row)) };
}

/** Reads a contact in one account. Inputs: db - Database. owner - Authenticated scope. id - Contact ID.
 * Returns: Matching row. Errors: CustomerError if absent, or database failure.
 */
async function ownedContact(db: Db, owner: ApiCaller, id: unknown): Promise<Contact> {
  const rows = await db.query<Contact>("SELECT * FROM contacts WHERE id = $1 AND owner_id = $2 AND owner_address = $3",
    [rowId(id), owner.ownerId, owner.ownerAddress]);
  if (!rows.rows[0]) throw new CustomerError(404, "NOT_FOUND", "Contact not found.");
  return rows.rows[0];
}

/** Refuses to act on outdated contact information. Inputs: row - Selected contact. version - Reviewed revision.
 * Returns: Nothing. Errors: CustomerError on a stale or missing revision.
 */
function checkVersion(row: Contact, version: unknown): void {
  if (version !== row.version) throw new CustomerError(409, "CONTACT_CHANGED", "Refresh this contact before continuing.");
}

/** Creates or changes a scoped contact. Inputs: db - Database. config - Server key. owner - Authenticated account.
 *   value - Contact fields. id - Optional existing contact ID. Returns: Masked contact.
 * Errors: Validation, stale version, name conflict or database failure.
 */
export async function saveContact(db: Db, config: PersistenceConfig, owner: ApiCaller, value: unknown, id?: string) {
  const body = object(value);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 40 || /[@\x00-\x1f]/.test(name)) {
    throw new CustomerError(422, "INVALID_NAME", "Enter a name or nickname of up to 40 characters.");
  }
  const previous = id === undefined ? null : await ownedContact(db, owner, id);
  if (previous) checkVersion(previous, body.version);
  const contactId = previous?.id ?? randomUUID();
  if (body.payerAddress !== undefined && body.payerAddress !== null && typeof body.payerAddress !== "string") {
    throw new CustomerError(422, "INVALID_PAYER", "Enter a payer wallet address.");
  }
  const payer = body.payerAddress === undefined ? previous?.payer_address ?? null
    : body.payerAddress === null || body.payerAddress === "" ? null : parseAddress(body.payerAddress as string);
  const upi = body.upi === undefined ? undefined : recipient(body.upi);
  const sealed = upi === undefined ? null : encryptRecipient(rowKey(config, "contact", contactId, owner), upi);
  const ciphertext = sealed?.ciphertext ?? previous?.recipient_ciphertext ?? null;
  if (payer === null && ciphertext === null) {
    throw new CustomerError(422, "CONTACT_DESTINATION_REQUIRED", "Enter a sandbox UPI or payer wallet address.");
  }
  const fields = [contactId, owner.ownerId, owner.ownerAddress, name, payer, ciphertext,
    sealed?.iv ?? previous?.recipient_iv ?? null, sealed?.tag ?? previous?.recipient_tag ?? null];
  try {
    const saved = previous === null ? await db.query<Contact>(
      `INSERT INTO contacts (id, owner_id, owner_address, name, payer_address, recipient_ciphertext, recipient_iv, recipient_tag)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, fields,
    ) : await db.query<Contact>(
      `UPDATE contacts SET name = $4, payer_address = $5, recipient_ciphertext = $6, recipient_iv = $7,
         recipient_tag = $8, version = version + 1
       WHERE id = $1 AND owner_id = $2 AND owner_address = $3 AND version = $9 RETURNING *`, [...fields, previous.version],
    );
    if (!saved.rows[0]) throw new CustomerError(409, "CONTACT_CHANGED", "Refresh this contact before continuing.");
    return contactView(config, owner, saved.rows[0]);
  } catch (error) {
    if (isUniqueViolation(error, "contacts_owner_name")) throw new CustomerError(409, "DUPLICATE_CONTACT", "A contact with this name already exists.");
    throw error;
  }
}

/** Removes a contact without touching prior intents. Inputs: db - Database. owner - Authenticated account.
 *   id - Contact ID. version - Known revision. Returns: Nothing. Errors: Missing/stale contact or database failure.
 */
export async function removeContact(db: Db, owner: ApiCaller, id: string, version: unknown): Promise<void> {
  const row = await ownedContact(db, owner, id);
  checkVersion(row, version);
  const deleted = await db.query("DELETE FROM contacts WHERE id = $1 AND owner_id = $2 AND owner_address = $3 AND version = $4",
    [row.id, owner.ownerId, owner.ownerAddress, row.version]);
  if (deleted.rowCount !== 1) throw new CustomerError(409, "CONTACT_CHANGED", "Refresh this contact before continuing.");
}

/** Resolves the reviewed contact for pricing or payment. Inputs: db - Database. config - Server key.
 *   owner - Authenticated account. id, version - Reviewed contact. Returns: UPI for server use.
 * Errors: Wrong scope, stale revision, unavailable recipient or decryption failure.
 */
export async function readContactRecipient(db: Db, config: PersistenceConfig, owner: ApiCaller, id: unknown, version: unknown): Promise<string> {
  const row = await ownedContact(db, owner, id);
  checkVersion(row, version);
  const upi = contactRecipient(config, owner, row);
  if (upi === null) throw new CustomerError(422, "CONTACT_UPI_REQUIRED", "This contact needs a sandbox UPI to receive a payout.");
  return upi;
}

/** Unseals an immutable request destination. Inputs: config - Server key. row - Scoped request.
 * Returns: UPI for the existing intent path. Errors: Ciphertext authentication failure.
 */
function requestRecipient(config: PersistenceConfig, row: PaymentRequest): string {
  const key = rowKey(config, "request", row.id, { ownerId: row.requester_id, ownerAddress: parseAddress(row.requester_address) });
  return openRecipient(key, { ciphertext: row.recipient_ciphertext, iv: row.recipient_iv, tag: row.recipient_tag });
}

const REQUEST_SCOPE = `((r.requester_id = $1 AND r.requester_address = $2) OR (r.payer_id = $1 AND r.payer_address = $2))`;
const REQUEST_PAID = `o.state = 'SETTLED' AND EXISTS (
  SELECT 1 FROM attempt_outcomes a
  JOIN chain_receipts c ON c.chain_id = a.chain_id AND c.tx_hash = a.tx_hash AND c.log_index = a.log_index
  WHERE a.order_id = o.order_id AND a.attempt_number = o.attempt AND a.chain_id = o.chain_id
    AND a.status = 'SUCCESS' AND c.order_id = o.order_id AND c.kind = 'Settled'
)`;

const REQUEST_VIEW = `
  SELECT r.id, r.requester_address AS "requesterAddress", r.payer_address AS "payerAddress",
         CASE WHEN r.requester_id = $1 AND r.requester_address = $2 THEN 'OUTGOING' ELSE 'INCOMING' END AS direction,
         r.currency, r.amount_minor::text AS amount, r.purpose, r.created_at AS "createdAt", r.expires_at AS "expiresAt",
         r.declined_at AS "declinedAt", o.order_id AS "orderId",
         CASE WHEN ${REQUEST_PAID} THEN 'PAID'
              WHEN o.state = 'CANCELLED' THEN 'CANCELLED'
              WHEN o.state = 'FINAL_FAILED' THEN 'FAILED'
              WHEN o.state = 'RECONCILING' OR o.provider_status = 'UNKNOWN' THEN 'RECONCILING'
              WHEN o.order_id IS NOT NULL THEN 'PROCESSING'
              WHEN r.declined_at IS NOT NULL THEN 'DECLINED'
              WHEN r.expires_at <= now() OR i.deadline_seconds <= EXTRACT(epoch FROM now()) THEN 'EXPIRED'
              WHEN r.intent_id IS NOT NULL THEN 'AWAITING_WALLET'
              ELSE 'PENDING' END AS status,
         CASE WHEN r.payer_id = $1 AND r.payer_address = $2 AND i.state = 'RECEIVED'
                    AND o.order_id IS NULL AND r.expires_at > now() AND i.deadline_seconds > EXTRACT(epoch FROM now())
              THEN json_build_object('intentId', i.intent_id, 'ownerAddress', i.owner_address,
                'recipientCommitment', i.recipient_commitment, 'settlementAsset', i.settlement_asset,
                'maxDebitUsdc', i.max_debit_usdc::text, 'maxFeeUsdc', i.max_fee_usdc::text,
                'minInrPaise', i.min_inr_paise::text, 'deadlineSeconds', i.deadline_seconds::text,
                'riskPreference', i.risk_preference, 'state', i.state, 'orderId', NULL, 'replayed', true)
              ELSE NULL END AS authorization
    FROM payment_requests r
    LEFT JOIN intents i ON i.intent_id = r.intent_id AND i.owner_id = r.payer_id AND i.owner_address = r.payer_address
    LEFT JOIN orders o ON o.intent_id = i.intent_id AND o.owner_address = r.payer_address
   WHERE ${REQUEST_SCOPE}`;

/** Reads a request as one of its two authenticated parties. Inputs: db - Database. caller - Request party.
 *   id - Request UUID. Returns: Public request view. Errors: Missing row or database failure.
 */
export async function readRequest(db: Db, caller: ApiCaller, id: string) {
  const rows = await db.query(`${REQUEST_VIEW} AND r.id = $3`, [caller.ownerId, caller.ownerAddress, rowId(id)]);
  if (!rows.rows[0]) throw new CustomerError(404, "NOT_FOUND", "Request not found.");
  return rows.rows[0];
}

/** Lists incoming and outgoing requests belonging to the customer. Inputs: db - Database. caller - Customer.
 * Returns: Requests ordered by creation. Errors: Database failure.
 */
export async function listRequests(db: Db, caller: ApiCaller) {
  const rows = await db.query(`${REQUEST_VIEW} ORDER BY r.created_at DESC, r.id`, [caller.ownerId, caller.ownerAddress]);
  return rows.rows;
}

/** Stores an idempotent request addressed to a configured payer.
 * Inputs: db - Database. config - Caller registry and crypto key. caller - Requester. value - Draft fields.
 * Returns: Acknowledged request and replay marker. Errors: Input, conflict or storage failure.
 */
export async function createRequest(db: Pool, config: PersistenceConfig, caller: ApiCaller, value: unknown) {
  const body = object(value);
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  const currency = body.currency;
  const purpose = typeof body.purpose === "string" ? body.purpose.trim() : "";
  const expiresIn = body.expiresInSeconds ?? 86_400;
  if (!idempotencyKey || idempotencyKey.length > 100 || (currency !== "USDC" && currency !== "INR") ||
      typeof body.amount !== "string" || purpose.length > 100 || /[@\x00-\x1f]/.test(purpose) ||
      typeof expiresIn !== "number" || !Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 604_800) {
    throw new CustomerError(422, "INVALID_REQUEST", "Enter an amount, currency, and valid request terms.");
  }
  const amount = amountFromDecimalString(body.amount);
  if (amount < (currency === "INR" ? 100n : 1n) || currency === "INR" && amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CustomerError(422, "INVALID_AMOUNT", "Enter a positive supported amount. INR payouts start at one rupee.");
  }
  if (typeof body.payerAddress !== "string") throw new CustomerError(422, "INVALID_PAYER", "Enter the payer wallet address.");
  const address = parseAddress(body.payerAddress);
  const upi = recipient(body.recipient);
  if (address === caller.ownerAddress) throw new CustomerError(422, "SELF_REQUEST", "Choose a different payer.");
  const digest = `0x${createHmac("sha256", config.recipientKey).update(JSON.stringify(
    ["payment-request", caller.ownerId, caller.ownerAddress, address, amount.toString(), currency, purpose, upi, expiresIn],
  )).digest("hex")}`;
  return withTransaction(db, async (tx) => {
    const id = randomUUID();
    const sealed = encryptRecipient(rowKey(config, "request", id, caller), upi);
    const payers = [...config.callersByTokenDigest.values()].filter((payer) => payer.ownerAddress === address);
    const payer = payers.length === 1 ? payers[0] : undefined;
    let inserted = false;
    if (payer) {
      const write = await tx.query(
        `INSERT INTO payment_requests (id, requester_id, requester_address, payer_id, payer_address, recipient_ciphertext,
           recipient_iv, recipient_tag, amount_minor, currency, purpose, idempotency_key, request_digest, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now() + ($14::integer * interval '1 second'))
         ON CONFLICT (requester_id, requester_address, idempotency_key) DO NOTHING`,
        [id, caller.ownerId, caller.ownerAddress, payer.ownerId, address, sealed.ciphertext, sealed.iv, sealed.tag,
          amount.toString(), currency, purpose, idempotencyKey, digest, expiresIn],
      );
      inserted = write.rowCount === 1;
    }
    const saved = await tx.query<Pick<PaymentRequest, "id" | "request_digest">>(
      "SELECT id, request_digest FROM payment_requests WHERE requester_id = $1 AND requester_address = $2 AND idempotency_key = $3",
      [caller.ownerId, caller.ownerAddress, idempotencyKey],
    );
    const row = saved.rows[0];
    if (!row) throw new CustomerError(422, "PAYER_UNAVAILABLE", "Use the wallet of a registered Payblo payer.");
    if (row.request_digest !== digest) throw new CustomerError(409, "IDEMPOTENCY_CONFLICT", "This request key was already used with different terms.");
    return { request: await readRequest(tx, caller, row.id), replayed: !inserted };
  });
}

/** Applies a payer-only decline before a wallet authorization is prepared.
 * Inputs: db - Database. payer - Authenticated payer. id - Request UUID.
 * Returns: Declined request. Errors: Missing/closed request or database failure.
 */
export async function declineRequest(db: Db, payer: ApiCaller, id: string) {
  const changed = await db.query<Pick<PaymentRequest, "id">>(
    `UPDATE payment_requests SET declined_at = COALESCE(declined_at, now())
      WHERE id = $3 AND payer_id = $1 AND payer_address = $2 AND intent_id IS NULL
        AND (declined_at IS NOT NULL OR expires_at > now()) RETURNING id`, [payer.ownerId, payer.ownerAddress, rowId(id)],
  );
  if (!changed.rows[0]) {
    await payerRequest(db, payer, id, false);
    throw new CustomerError(409, "REQUEST_CLOSED", "This request can no longer be declined.");
  }
  return readRequest(db, payer, id);
}

/** Looks up a request as the payer, optionally holding its row for an atomic link.
 * Inputs: db - Database or open transaction. payer - Authenticated party. id - UUID. lock - Lock flag.
 * Returns: Scoped request fields. Errors: Missing request or database failure.
 */
async function payerRequest(db: Db, payer: ApiCaller, id: unknown, lock: boolean): Promise<PaymentRequest> {
  const rows = await db.query<PaymentRequest>(
    `SELECT * FROM payment_requests WHERE id = $3 AND payer_id = $1 AND payer_address = $2${lock ? " FOR UPDATE" : ""}`,
    [payer.ownerId, payer.ownerAddress, rowId(id)],
  );
  if (!rows.rows[0]) throw new CustomerError(404, "NOT_FOUND", "Request not found.");
  return rows.rows[0];
}

/** Resolves the protected recipient and original terms for payer pricing.
 * Inputs: db - Database. config - Server key. payer - Authenticated party. id - Request ID.
 * Returns: Original request terms and UPI for server use. Errors: Missing/closed request or decryption failure.
 */
export async function priceRequest(db: Db, config: PersistenceConfig, payer: ApiCaller, id: unknown) {
  const row = await payerRequest(db, payer, id, false);
  if (row.intent_id || row.declined_at || row.expires_at.getTime() <= Date.now()) {
    throw new CustomerError(409, "REQUEST_CLOSED", "This request is no longer open to review.");
  }
  return { recipient: requestRecipient(config, row), amount: BigInt(row.amount_minor), currency: row.currency, purpose: row.purpose };
}

/** Creates a normal payment intent, resolving the recipient from exactly one source.
 * Inputs: db - Database. config - Existing intent settings. caller - Authenticated payer. value - Reviewed fields.
 *   now - Unix seconds. market - Configured token and verified FX read.
 *   allowedRecipient - Optional sandbox-only recipient. Returns: Existing intent acknowledgment.
 * Errors: Invalid terms, stale contact, unavailable FX, replay conflict or storage failure.
 */
export async function createCustomerIntent(
  db: Pool, config: PersistenceConfig, caller: ApiCaller, value: unknown, now: bigint,
  market?: { asset: string; readFx: (timestamp: bigint) => Promise<TrustedFx> },
  allowedRecipient?: string,
) {
  const body = object(value);
  const sources = [body.recipient, body.contactId, body.paymentRequestId].filter((source) => source !== undefined).length;
  if (sources !== 1 || typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim() === "" ||
      body.idempotencyKey.startsWith(REQUEST_PREFIX)) {
    throw new CustomerError(422, "INVALID_INTENT", "Choose one recipient and provide a valid submission key.");
  }
  /**
   * Applies the sandbox beneficiary restriction before creating an intent.
   * Inputs: recipient - Resolved direct, contact or payment request identifier.
   * Returns: Nothing. Errors: CustomerError on an unsupported recipient.
   */
  function checkRecipient(recipient: string): void {
    if (allowedRecipient !== undefined && recipient.trim().toLowerCase() !== allowedRecipient) {
      throw new CustomerError(422, "INVALID_RECIPIENT", "Choose the configured sandbox bank beneficiary.");
    }
  }
  return withTransaction(db, async (tx) => {
    if (body.paymentRequestId === undefined) {
      const recipient = body.contactId === undefined
        ? typeof body.recipient === "string" ? body.recipient : null
        : await readContactRecipient(tx, config, caller, body.contactId, body.contactVersion);
      if (recipient === null) throw new CustomerError(422, "INVALID_RECIPIENT", "Enter a recipient identifier.");
      checkRecipient(recipient);
      return createIntentInTransaction(tx, config, caller, { ...body, recipient } as IntentRequest, now);
    }
    const row = await payerRequest(tx, caller, body.paymentRequestId, true);
    const recipient = requestRecipient(config, row);
    checkRecipient(recipient);
    const request = { ...body, idempotencyKey: REQUEST_PREFIX + row.id, recipient } as IntentRequest;
    if (row.intent_id !== null) {
      // An existing slot is immutable. Only the same reviewed terms may replay it.
      const result = await createIntentInTransaction(tx, config, caller, request, now);
      if (result.record.intentId !== row.intent_id) throw new Error("Request authorization binding mismatch");
      return result;
    }
    if (row.declined_at || row.expires_at.getTime() <= Number(now) * 1000) {
      throw new CustomerError(409, "REQUEST_CLOSED", "This request can no longer be paid.");
    }
    const deadline = amountFromDecimalString(request.deadlineSeconds);
    const maxDebit = amountFromDecimalString(request.maxDebitUsdc);
    const maxFee = amountFromDecimalString(request.maxFeeUsdc);
    if (deadline <= now || deadline > BigInt(Math.floor(row.expires_at.getTime() / 1000))) {
      throw new CustomerError(409, "REQUEST_DEADLINE", "Refresh the payment review before continuing.");
    }
    if (!market || typeof request.settlementAsset !== "string" || parseAddress(request.settlementAsset) !== parseAddress(market.asset)) {
      throw new CustomerError(503, "MARKET_UNAVAILABLE", "The request settlement market is unavailable.");
    }
    let minimum = BigInt(row.amount_minor);
    if (row.currency === "USDC") {
      if (maxDebit - maxFee !== minimum) {
        throw new CustomerError(422, "REQUEST_AMOUNT_CHANGED", "Review the requested USDC amount before fees.");
      }
      const fx = await market.readFx(now);
      if (fx.usdcDenominator <= 0n || fx.paiseNumerator <= 0n || fx.observedAt > now || now - fx.observedAt > fx.maxAgeSeconds) {
        throw new CustomerError(503, "MARKET_UNAVAILABLE", "The request exchange rate is unavailable.");
      }
      minimum = minimum * fx.paiseNumerator / fx.usdcDenominator;
    }
    if (minimum < 100n || amountFromDecimalString(request.minInrPaise) < minimum) {
      throw new CustomerError(422, "REQUEST_AMOUNT_CHANGED", "The reviewed INR minimum no longer covers this request. Refresh the quote.");
    }
    const result = await createIntentInTransaction(tx, config, caller, request, now);
    if (result.replayed) throw new Error("Request authorization existed without its link");
    await tx.query("UPDATE payment_requests SET intent_id = $2 WHERE id = $1", [row.id, result.record.intentId]);
    const purpose = parsePurposeCorrection(row.purpose);
    if (purpose) {
      await tx.query(`UPDATE intents SET purpose = $2, purpose_source = 'USER_CONFIRMED', purpose_updated_at = now()
        WHERE intent_id = $1`, [result.record.intentId, purpose]);
    }
    return result;
  });
}

/** Tests whether a verified order receipt belongs to this receiver.
 * Inputs: db - Database. caller - Requester. orderId - Actual observed order ID.
 * Returns: Whether the paid request grants receipt access. Errors: Database failure.
 */
export async function isReceiver(db: Db, caller: ApiCaller, orderId: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM payment_requests r
     JOIN intents i ON i.intent_id = r.intent_id AND i.owner_id = r.payer_id AND i.owner_address = r.payer_address
     JOIN orders o ON o.intent_id = i.intent_id AND o.owner_address = r.payer_address
     WHERE r.requester_id = $1 AND r.requester_address = $2 AND o.order_id = $3 AND ${REQUEST_PAID}`,
    [caller.ownerId, caller.ownerAddress, orderId],
  );
  return result.rowCount === 1;
}
