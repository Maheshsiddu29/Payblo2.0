-- 023_v2_beneficiary_registrations (M6.2.2). Gated: needs DATABASE_MIGRATIONS_APPROVED; applies after 020 (and 022).
--
-- Provider-independent beneficiary registration with a durable operation record. The registration row is committed
-- BEFORE any provider write, with its own provider reference (sent as merchant_reference_id) and provider idempotency
-- key, so a lost response, a crash or a concurrent submit can never produce an unrecorded provider beneficiary.
--
--   AWAITING_DETAILS  a session: corridor, delivery method and the provider's required-field specification (digest
--                     pinned); no bank detail yet. Expires (EXPIRED) if not submitted in time.
--   SUBMITTING        the provider write was started (fenced, submit_count 1 or 2). Bank details exist only in memory.
--   REGISTERED        the provider answered with a beneficiary whose reference, corridor, method and last four digits
--                     equal what was submitted; the recipient row (020) was created in the same transaction.
--   REJECTED          the provider definitively refused it (validation). Nothing exists at the provider.
--   OUTCOME_UNKNOWN   the write's outcome is unknown (lost response, timeout, 5xx, 429). Rapyd offers no beneficiary
--                     search by reference (verified read-only 2026-12-14), so it is resolved only by the sender resending
--                     the SAME details under the SAME Idempotency-Key within the replay window, which repeats the SAME
--                     provider idempotency key and reference once (submit_count 2). Otherwise MANUAL_REVIEW.
--   MANUAL_REVIEW     contradictory or unresolved evidence; nothing becomes payable.
--
-- Data minimisation: bank account and routing numbers are never stored. A salted scrypt fingerprint of the submitted
-- details exists only to recognise a resend of the same details; the provider snapshot keeps non-sensitive fields and
-- last four digits only (Rapyd returns the full account number in create and retrieve responses; it is discarded).
--
-- Verification honesty: a provider registration proves the provider accepted the details' format, not that the sender
-- or the named holder owns the account. Recipients therefore record verification_method PROVIDER_REGISTRATION and
-- account_ownership_verified = false, and no code path can set it true (no ownership mechanism exists).
--
-- Upgrade safety: one new table; four columns with defaults on v2_remittance_recipients (no row changes meaning:
-- existing recipients are PROVIDER_REGISTRATION, not ownership-verified, IN_SYNC until the next provider check).
-- Rollback (only while no registration row exists): DROP TABLE v2_beneficiary_registrations; DROP TRIGGER
-- v2_recipient_provider_state ON v2_remittance_recipients; DROP FUNCTION v2_guard_recipient_provider_state(); ALTER TABLE
-- v2_remittance_recipients DROP COLUMN verification_method, DROP COLUMN account_ownership_verified, DROP COLUMN
-- provider_state, DROP COLUMN provider_checked_at; DROP FUNCTION v2_guard_beneficiary_registration_update().

CREATE TABLE v2_beneficiary_registrations (
  registration_id          UUID        PRIMARY KEY,
  cluster                  v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  owner_wallet             v2_address  NOT NULL,
  provider                 TEXT        NOT NULL CHECK (provider = 'rapyd'),
  environment              TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  country                  TEXT        NOT NULL CHECK (country = 'US'),
  currency                 TEXT        NOT NULL CHECK (currency = 'USD'),
  entity_type              TEXT        NOT NULL CHECK (entity_type = 'individual'),
  delivery_method          TEXT        NOT NULL CHECK (delivery_method = 'us_standard_ach_bank'),
  -- The provider's required fields as read for this session, and their digest; submission is validated against these.
  field_spec               JSONB       NOT NULL,
  field_spec_sha256        v2_sha256   NOT NULL,
  provider_reference       TEXT        NOT NULL UNIQUE CHECK (provider_reference ~ '^pbr_[0-9a-f]{32}$'),
  provider_idempotency_key TEXT        NOT NULL UNIQUE CHECK (provider_idempotency_key ~ '^pbri_[0-9a-f]{32}$'),
  submit_key               TEXT        NULL CHECK (submit_key IS NULL OR length(submit_key) BETWEEN 8 AND 128),
  details_salt             BYTEA       NULL CHECK (details_salt IS NULL OR length(details_salt) = 16),
  details_fingerprint      BYTEA       NULL CHECK (details_fingerprint IS NULL OR length(details_fingerprint) = 32),
  display_name             TEXT        NULL CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 80),
  account_last4            TEXT        NULL CHECK (account_last4 IS NULL OR account_last4 ~ '^[0-9]{4}$'),
  state                    TEXT        NOT NULL CHECK (state IN ('AWAITING_DETAILS', 'SUBMITTING', 'REGISTERED', 'REJECTED', 'OUTCOME_UNKNOWN', 'EXPIRED', 'MANUAL_REVIEW')),
  submit_count             INTEGER     NOT NULL DEFAULT 0 CHECK (submit_count BETWEEN 0 AND 2),
  provider_beneficiary_id  TEXT        NULL UNIQUE CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  provider_snapshot        JSONB       NULL,
  provider_snapshot_sha256 v2_sha256   NULL,
  failure_code             TEXT        NULL CHECK (failure_code IS NULL OR length(failure_code) <= 64),
  review_reason            TEXT        NULL CHECK (review_reason IS NULL OR length(review_reason) <= 64),
  recipient_id             UUID        NULL UNIQUE REFERENCES v2_remittance_recipients (recipient_id),
  created_at               TIMESTAMPTZ NOT NULL,
  expires_at               TIMESTAMPTZ NOT NULL,
  first_submitted_at       TIMESTAMPTZ NULL,
  last_submitted_at        TIMESTAMPTZ NULL,
  resolved_at              TIMESTAMPTZ NULL,
  updated_at               TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((state = 'REGISTERED') = (provider_beneficiary_id IS NOT NULL AND recipient_id IS NOT NULL AND provider_snapshot_sha256 IS NOT NULL)),
  CHECK (state IN ('AWAITING_DETAILS', 'EXPIRED') OR (submit_key IS NOT NULL AND details_fingerprint IS NOT NULL AND first_submitted_at IS NOT NULL)),
  CHECK (state <> 'MANUAL_REVIEW' OR review_reason IS NOT NULL),
  CHECK (state <> 'REJECTED' OR failure_code IS NOT NULL)
);

-- One submission identity per caller key: a resend with the same Idempotency-Key finds its registration.
CREATE UNIQUE INDEX v2_beneficiary_registrations_key ON v2_beneficiary_registrations (owner_wallet, cluster, submit_key) WHERE submit_key IS NOT NULL;
CREATE INDEX v2_beneficiary_registrations_owner ON v2_beneficiary_registrations (owner_wallet, cluster, created_at DESC);
CREATE INDEX v2_beneficiary_registrations_open ON v2_beneficiary_registrations (updated_at)
  WHERE state IN ('AWAITING_DETAILS', 'SUBMITTING', 'OUTCOME_UNKNOWN');

CREATE TRIGGER v2_beneficiary_registration_no_delete BEFORE DELETE ON v2_beneficiary_registrations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

CREATE FUNCTION v2_guard_beneficiary_registration_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF ROW(NEW.registration_id, NEW.cluster, NEW.owner_wallet, NEW.provider, NEW.environment, NEW.country, NEW.currency, NEW.entity_type,
         NEW.delivery_method, NEW.field_spec, NEW.field_spec_sha256, NEW.provider_reference, NEW.provider_idempotency_key, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     ROW(OLD.registration_id, OLD.cluster, OLD.owner_wallet, OLD.provider, OLD.environment, OLD.country, OLD.currency, OLD.entity_type,
         OLD.delivery_method, OLD.field_spec, OLD.field_spec_sha256, OLD.provider_reference, OLD.provider_idempotency_key, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'v2 beneficiary registration identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.provider_beneficiary_id IS NOT NULL AND NEW.provider_beneficiary_id IS DISTINCT FROM OLD.provider_beneficiary_id)
     OR (OLD.submit_key IS NOT NULL AND NEW.submit_key IS DISTINCT FROM OLD.submit_key)
     OR (OLD.details_fingerprint IS NOT NULL AND NEW.details_fingerprint IS DISTINCT FROM OLD.details_fingerprint)
     OR (OLD.details_salt IS NOT NULL AND NEW.details_salt IS DISTINCT FROM OLD.details_salt)
     OR (OLD.first_submitted_at IS NOT NULL AND NEW.first_submitted_at IS DISTINCT FROM OLD.first_submitted_at)
     OR (OLD.recipient_id IS NOT NULL AND NEW.recipient_id IS DISTINCT FROM OLD.recipient_id) THEN
    RAISE EXCEPTION 'v2 beneficiary registration facts are written once' USING ERRCODE = 'check_violation';
  END IF;
  -- submit_count only grows, except when a write provably never left Payblo (SUBMITTING -> AWAITING_DETAILS).
  IF NEW.submit_count < OLD.submit_count AND NOT (OLD.state = 'SUBMITTING' AND NEW.state = 'AWAITING_DETAILS' AND NEW.submit_count = OLD.submit_count - 1) THEN
    RAISE EXCEPTION 'v2 beneficiary registration submit_count cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'AWAITING_DETAILS' THEN ARRAY['SUBMITTING', 'EXPIRED']
      WHEN 'SUBMITTING' THEN ARRAY['REGISTERED', 'REJECTED', 'OUTCOME_UNKNOWN', 'AWAITING_DETAILS', 'MANUAL_REVIEW']
      WHEN 'OUTCOME_UNKNOWN' THEN ARRAY['SUBMITTING', 'MANUAL_REVIEW']
      ELSE ARRAY[]::TEXT[]
    END;
    IF NOT (NEW.state = ANY (allowed)) THEN
      RAISE EXCEPTION 'v2 beneficiary registration % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.state IN ('REGISTERED', 'REJECTED', 'EXPIRED', 'MANUAL_REVIEW') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'v2 beneficiary registration % is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'SUBMITTING' AND OLD.state = 'OUTCOME_UNKNOWN' AND NEW.submit_count <> 2 THEN
    RAISE EXCEPTION 'an unknown registration outcome is replayed at most once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_beneficiary_registration_update BEFORE UPDATE ON v2_beneficiary_registrations
  FOR EACH ROW EXECUTE FUNCTION v2_guard_beneficiary_registration_update();

-- Recipients: what their verification actually is, and whether the provider still holds what was registered.
ALTER TABLE v2_remittance_recipients
  ADD COLUMN verification_method TEXT NOT NULL DEFAULT 'PROVIDER_REGISTRATION' CHECK (verification_method = 'PROVIDER_REGISTRATION'),
  ADD COLUMN account_ownership_verified BOOLEAN NOT NULL DEFAULT false CHECK (account_ownership_verified = false),
  ADD COLUMN provider_state TEXT NOT NULL DEFAULT 'IN_SYNC' CHECK (provider_state IN ('IN_SYNC', 'PROVIDER_CHANGED', 'PROVIDER_MISSING')),
  ADD COLUMN provider_checked_at TIMESTAMPTZ NULL;

-- A recipient whose provider record changed or vanished never returns to IN_SYNC: a different account is a new recipient.
CREATE FUNCTION v2_guard_recipient_provider_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.provider_state <> 'IN_SYNC' AND NEW.provider_state <> OLD.provider_state THEN
    RAISE EXCEPTION 'a recipient out of sync with its provider record is not restored' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER v2_recipient_provider_state BEFORE UPDATE ON v2_remittance_recipients
  FOR EACH ROW EXECUTE FUNCTION v2_guard_recipient_provider_state();

