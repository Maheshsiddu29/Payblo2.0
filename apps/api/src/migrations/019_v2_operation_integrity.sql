-- 019_v2_operation_integrity (M6.2, M6.4, M6.5). Gated: needs DATABASE_MIGRATIONS_APPROVED. Requires 014, 015 and
-- 016 (v2_lend_operations); a deployed runner already refuses to skip an unapproved 016, so 019 never lands without it.
--
-- 1. Idempotent creation survives a crash between the creating transaction and the stored response: the creating
--    transaction binds the new resource to its idempotency record, and a retry replays that resource instead of
--    creating a second one (previously a retry after the 120 s abandonment window ran the creation again).
-- 2. Lending repayments: one open repayment per position across devices and idempotency keys, and a durable,
--    versioned status history on the existing status-event stream (long-pollable like intents and requests).
-- 3. A provider request budget shared by every API and worker instance (the in-process limiter could not bound
--    the combined rate of several instances).
-- 4. The payer activity list used for cross-device recovery reads by (payer, cluster, newest first).
--
-- Upgrade safety: only additive columns (nullable, no default rewrite), new tables and indexes, and one CHECK widened.
-- The partial unique index in (2) fails if a position already has two open repayments; none can exist on any database
-- today (lending is off everywhere and no repayment was ever prepared outside tests). Forward recovery if it does:
-- mark the older duplicates EXPIRED after confirming on chain that they cannot land, then re-run.
-- Rollback (no financial data is lost): DROP the two new tables and the index, DROP the two resource_id columns, and
-- restore the stream CHECK to ('intent', 'request') after deleting 'lend_operation' events.

-- 1. Idempotency resource binding ----------------------------------------------------------------------------------
ALTER TABLE v2_idempotency_records
  ADD COLUMN resource_id UUID NULL;
ALTER TABLE v2_merchant_idempotency_records
  ADD COLUMN resource_id UUID NULL;
-- A record that names its resource is either still being answered or answered; it never names a different one later
-- (enforced in code by binding only WHERE resource_id IS NULL inside the creating transaction).

ALTER TABLE v2_idempotency_records DROP CONSTRAINT v2_idempotency_records_operation_check;
ALTER TABLE v2_idempotency_records ADD CONSTRAINT v2_idempotency_records_operation_check CHECK (operation IN (
  'CREATE_REQUEST', 'CANCEL_REQUEST', 'CREATE_INTENT', 'PREPARE', 'SUBMIT', 'CANCEL_INTENT',
  'CREATE_CONTACT', 'RESOLVE_OBSERVED_TRANSFER', 'LEND_REPAY_PREPARE', 'LEND_REPAY_SUBMIT',
  'CREATE_RECIPIENT', 'UPDATE_RECIPIENT', 'REVOKE_RECIPIENT'));

-- 2. Lending repayment integrity -----------------------------------------------------------------------------------
CREATE UNIQUE INDEX v2_one_open_repayment_per_position ON v2_lend_operations (vault_id, position_id, cluster)
  WHERE state IN ('PREPARED', 'SUBMITTED', 'CONFIRMED');
CREATE INDEX v2_lend_operations_owner ON v2_lend_operations (owner_wallet, cluster, created_at DESC);

ALTER TABLE v2_lend_operations ADD COLUMN status_version BIGINT NOT NULL DEFAULT 1 CHECK (status_version > 0);
-- How an operation's signature became known: Payblo's own record-then-broadcast, or found on chain for a message the
-- wallet broadcast without Payblo (reconciled from the landed bytes; never assumed absent because unrecorded).
ALTER TABLE v2_lend_operations ADD COLUMN signature_source TEXT NULL CHECK (signature_source IN ('RECORDED', 'FOUND_ON_CHAIN'));
ALTER TABLE v2_lend_operations ADD CONSTRAINT v2_lend_operations_signature_source CHECK ((signature IS NULL) = (signature_source IS NULL)) NOT VALID;
UPDATE v2_lend_operations SET signature_source = 'RECORDED' WHERE signature IS NOT NULL AND signature_source IS NULL;
ALTER TABLE v2_lend_operations VALIDATE CONSTRAINT v2_lend_operations_signature_source;
ALTER TABLE v2_lend_operations ADD COLUMN expired_reason TEXT NULL
  CHECK (expired_reason IN ('BLOCKHASH_EXPIRED_UNSIGNED', 'BLOCKHASH_EXPIRED_NOT_LANDED'));
ALTER TABLE v2_lend_operations ADD CONSTRAINT v2_lend_operations_expired_reason CHECK ((state = 'EXPIRED') = (expired_reason IS NOT NULL)) NOT VALID;
UPDATE v2_lend_operations SET expired_reason = CASE WHEN signature IS NULL THEN 'BLOCKHASH_EXPIRED_UNSIGNED' ELSE 'BLOCKHASH_EXPIRED_NOT_LANDED' END
 WHERE state = 'EXPIRED' AND expired_reason IS NULL;
ALTER TABLE v2_lend_operations VALIDATE CONSTRAINT v2_lend_operations_expired_reason;
-- The terms disclosed when the repayment was prepared (debt, bound, collateral, fee), immutable: a second device that
-- resumes the operation sees exactly what the first was shown. NULL only for rows prepared before 019.
ALTER TABLE v2_lend_operations ADD COLUMN terms JSONB NULL;
-- Slot of the blockhash the message uses: the message cannot land before it, so a history scan for a landing the wallet
-- broadcast itself can stop there (block times are not compared with the server clock). NULL before 019.
ALTER TABLE v2_lend_operations ADD COLUMN prepared_slot v2_u64 NULL;
CREATE TRIGGER v2_lend_operation_terms_immutable BEFORE UPDATE OF terms, message_bytes, message_sha256 ON v2_lend_operations
  FOR EACH ROW WHEN (OLD.terms IS NOT NULL AND (NEW.terms IS DISTINCT FROM OLD.terms OR NEW.message_bytes <> OLD.message_bytes
                     OR NEW.message_sha256 <> OLD.message_sha256))
  EXECUTE FUNCTION v2_forbid_update();

ALTER TABLE v2_status_events DROP CONSTRAINT v2_status_events_stream_check;
ALTER TABLE v2_status_events ADD CONSTRAINT v2_status_events_stream_check CHECK (stream IN ('intent', 'request', 'lend_operation'));

-- 3. Shared provider request budget --------------------------------------------------------------------------------
-- One row per provider call slot taken, by any instance. A slot is taken under a transaction-scoped advisory lock on
-- (provider, environment), so the count in the window and the insert are one decision across instances.
CREATE TABLE v2_provider_request_slots (
  slot_id      BIGSERIAL   PRIMARY KEY,
  provider     TEXT        NOT NULL CHECK (provider IN ('rapyd')),
  environment  TEXT        NOT NULL CHECK (environment IN ('SANDBOX', 'PRODUCTION')),
  priority     TEXT        NOT NULL CHECK (priority IN ('payout', 'background')),
  taken_at     TIMESTAMPTZ NOT NULL,
  instance_id  TEXT        NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 64)
);
CREATE INDEX v2_provider_request_slots_window ON v2_provider_request_slots (provider, environment, taken_at);

-- A provider's 429/Retry-After pauses every instance until paused_until.
CREATE TABLE v2_provider_budget_state (
  provider          TEXT        NOT NULL CHECK (provider IN ('rapyd')),
  environment       TEXT        NOT NULL CHECK (environment IN ('SANDBOX', 'PRODUCTION')),
  paused_until      TIMESTAMPTZ NULL,
  consecutive_429   INTEGER     NOT NULL DEFAULT 0 CHECK (consecutive_429 >= 0),
  updated_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (provider, environment)
);

-- 4. Payer activity -----------------------------------------------------------------------------------------------
CREATE INDEX v2_payment_intents_payer_activity ON v2_payment_intents (payer_wallet, cluster, created_at DESC, intent_id DESC);
