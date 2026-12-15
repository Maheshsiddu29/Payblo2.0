-- Payblo 2.0 USD bank settlement in Rapyd Sandbox (settlement mode USD_BANK_SANDBOX).
--
-- Additive: every table is new and prefixed v2_; nothing in 014 is altered,
-- dropped or rewritten, so direct USDC settlement behaves exactly as before.
-- docs/v2/SETTLEMENT.md explains each invariant.
--
-- Rules enforced here rather than trusted to application code:
--   * Sandbox only. Every merchant, beneficiary, obligation, pool, payout and
--     receipt row is pinned to environment SANDBOX and to solana-devnet. A
--     LIVE or mainnet row needs a reviewed migration, not a configuration flag.
--     No state means "bank credited": the furthest a payout can go is
--     SANDBOX_COMPLETED, and a settlement receipt must say SIMULATED_NO_BANK_CREDIT.
--   * Three separate identities: the customer funding wallet (on the intent),
--     the settlement collection wallet (on the request and the obligation) and
--     the merchant bank beneficiary (a provider record, never a wallet).
--   * Financial terms are frozen when the invoice is created: an obligation is
--     immutable and must match its request exactly.
--   * Liquidity: at most one live USD reservation per obligation, created in the
--     same transaction as the prepared customer transaction and serialised on
--     the pool row. It is released only from recorded evidence.
--   * Payouts: one per obligation and one per finalized collection receipt,
--     with the merchant reference and exact request digest stored before any
--     provider call. States only move forward along the table below.
--
-- Deployed environments apply this file only when DATABASE_MIGRATIONS_APPROVED
-- names it. Scratch test databases apply it automatically.

-- ---------------------------------------------------------------------------
-- Merchants and demonstration access tokens
-- ---------------------------------------------------------------------------

CREATE TABLE v2_merchants (
  merchant_id     UUID        PRIMARY KEY,
  cluster         v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  display_name    TEXT        NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
  settlement_mode TEXT        NOT NULL CHECK (settlement_mode = 'USD_BANK_SANDBOX'),
  created_at      TIMESTAMPTZ NOT NULL,
  disabled_at     TIMESTAMPTZ,
  UNIQUE (merchant_id, cluster)
);

-- Operator-issued, single-merchant access token. Only its SHA-256 is stored.
CREATE TABLE v2_merchant_access_tokens (
  token_id          UUID        PRIMARY KEY,
  merchant_id       UUID        NOT NULL REFERENCES v2_merchants (merchant_id),
  token_hash        v2_sha256   NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL,
  expires_at        TIMESTAMPTZ NOT NULL,
  revoked_at        TIMESTAMPTZ,
  revoke_reason     TEXT CHECK (revoke_reason IN ('OPERATOR', 'SECURITY', 'ROTATED')),
  last_exchanged_at TIMESTAMPTZ,
  UNIQUE (token_id, merchant_id),
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '30 days'),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

CREATE TABLE v2_merchant_sessions (
  session_id    UUID        PRIMARY KEY,
  merchant_id   UUID        NOT NULL,
  token_id      UUID        NOT NULL,
  -- SHA-256 of the session bearer token; the token is held only in the web app's HttpOnly cookie.
  token_hash    v2_sha256   NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  revoke_reason TEXT CHECK (revoke_reason IN ('SIGN_OUT', 'TOKEN_REVOKED', 'OPERATOR')),
  FOREIGN KEY (token_id, merchant_id) REFERENCES v2_merchant_access_tokens (token_id, merchant_id),
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '12 hours'),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

CREATE INDEX v2_merchant_sessions_token ON v2_merchant_sessions (token_id) WHERE revoked_at IS NULL;

-- Idempotency for merchant mutations, keyed by merchant instead of wallet.
CREATE TABLE v2_merchant_idempotency_records (
  merchant_id     UUID        NOT NULL REFERENCES v2_merchants (merchant_id),
  operation       TEXT        NOT NULL CHECK (operation IN ('CREATE_FIAT_INVOICE', 'CANCEL_FIAT_INVOICE', 'RESOLVE_OBSERVED_TRANSFER')),
  idempotency_key TEXT        NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_hash    v2_sha256   NOT NULL,
  response_status INTEGER CHECK (response_status BETWEEN 200 AND 599),
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL,
  completed_at    TIMESTAMPTZ,
  PRIMARY KEY (merchant_id, operation, idempotency_key),
  CHECK ((response_status IS NULL) = (completed_at IS NULL))
);

-- ---------------------------------------------------------------------------
-- Merchant bank beneficiaries
-- ---------------------------------------------------------------------------
-- Registered only by the operator tool after an authoritative provider read.
-- No API route writes this table; invoice creation only reads the active row.

CREATE TABLE v2_bank_beneficiaries (
  beneficiary_id          UUID        PRIMARY KEY,
  merchant_id             UUID        NOT NULL REFERENCES v2_merchants (merchant_id),
  provider                TEXT        NOT NULL CHECK (provider = 'rapyd'),
  environment             TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  provider_beneficiary_id TEXT        NOT NULL CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  payout_method           TEXT        NOT NULL CHECK (payout_method = 'us_standard_ach_bank'),
  country                 TEXT        NOT NULL CHECK (country = 'US'),
  currency                TEXT        NOT NULL CHECK (currency = 'USD'),
  entity_type             TEXT        NOT NULL CHECK (entity_type = 'company'),
  display_name            TEXT        NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 100),
  account_last4           TEXT        NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'),
  -- Digest and checked fields of the provider read that verified this beneficiary.
  verification            JSONB       NOT NULL,
  verified_at             TIMESTAMPTZ NOT NULL,
  state                   TEXT        NOT NULL CHECK (state IN ('ACTIVE', 'RETIRED')),
  retired_at              TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL,
  UNIQUE (beneficiary_id, merchant_id),
  UNIQUE (provider, environment, provider_beneficiary_id),
  CHECK ((state = 'RETIRED') = (retired_at IS NOT NULL))
);

CREATE UNIQUE INDEX v2_one_active_beneficiary_per_merchant ON v2_bank_beneficiaries (merchant_id) WHERE state = 'ACTIVE';

CREATE FUNCTION v2_guard_beneficiary_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'ACTIVE' OR NEW.state <> 'RETIRED'
     OR ROW(NEW.beneficiary_id, NEW.merchant_id, NEW.provider, NEW.environment, NEW.provider_beneficiary_id, NEW.payout_method,
            NEW.country, NEW.currency, NEW.entity_type, NEW.display_name, NEW.account_last4, NEW.verification, NEW.verified_at, NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.beneficiary_id, OLD.merchant_id, OLD.provider, OLD.environment, OLD.provider_beneficiary_id, OLD.payout_method,
            OLD.country, OLD.currency, OLD.entity_type, OLD.display_name, OLD.account_last4, OLD.verification, OLD.verified_at, OLD.created_at) THEN
    RAISE EXCEPTION 'v2 beneficiaries are immutable except ACTIVE -> RETIRED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_beneficiary_update BEFORE UPDATE ON v2_bank_beneficiaries
  FOR EACH ROW EXECUTE FUNCTION v2_guard_beneficiary_update();
CREATE TRIGGER v2_beneficiary_no_delete BEFORE DELETE ON v2_bank_beneficiaries
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Settlement obligations (one per USD bank invoice, frozen at creation)
-- ---------------------------------------------------------------------------

CREATE TABLE v2_settlement_obligations (
  obligation_id            UUID        PRIMARY KEY,
  request_id               UUID        NOT NULL UNIQUE,
  cluster                  v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  merchant_id              UUID        NOT NULL,
  beneficiary_id           UUID        NOT NULL,
  settlement_mode          TEXT        NOT NULL CHECK (settlement_mode = 'USD_BANK_SANDBOX'),
  environment              TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  provider                 TEXT        NOT NULL CHECK (provider = 'rapyd'),
  pool_id                  TEXT        NOT NULL,
  collection_wallet        v2_address  NOT NULL,
  collection_token_account v2_address  NOT NULL,
  mint                     v2_address  NOT NULL,
  usd_amount_cents         v2_u64      NOT NULL CHECK (usd_amount_cents > 0 AND usd_amount_cents <= 450),
  settlement_atomic        v2_u64      NOT NULL,
  -- Canonical JSON of every bound term and its SHA-256.
  terms                    JSONB       NOT NULL,
  terms_sha256             v2_sha256   NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL,
  UNIQUE (obligation_id, cluster),
  FOREIGN KEY (request_id, cluster) REFERENCES v2_payment_requests (request_id, cluster),
  FOREIGN KEY (merchant_id, cluster) REFERENCES v2_merchants (merchant_id, cluster),
  FOREIGN KEY (beneficiary_id, merchant_id) REFERENCES v2_bank_beneficiaries (beneficiary_id, merchant_id),
  -- Nominal convention: 1 cent = 10,000 USDC atomic units.
  CHECK (settlement_atomic = usd_amount_cents * 10000)
);

CREATE INDEX v2_settlement_obligations_merchant ON v2_settlement_obligations (merchant_id, created_at DESC);

-- An obligation must match its request exactly: the collection wallet is the
-- request's recipient, and the USD price and USDC amount are the request's.
CREATE FUNCTION v2_check_obligation_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r v2_payment_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM v2_payment_requests WHERE request_id = NEW.request_id;
  IF r.recipient_wallet <> NEW.collection_wallet OR r.mint <> NEW.mint OR r.amount_atomic IS DISTINCT FROM NEW.settlement_atomic
     OR r.price_currency IS DISTINCT FROM 'USD' OR r.price_amount_minor IS DISTINCT FROM NEW.usd_amount_cents
     OR r.purpose <> 'MERCHANT' OR r.usage <> 'SINGLE_USE' OR r.amount_mode <> 'FIXED' OR r.state <> 'OPEN' OR r.cluster <> NEW.cluster THEN
    RAISE EXCEPTION 'v2 settlement obligation does not match its payment request' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_obligation_insert BEFORE INSERT ON v2_settlement_obligations
  FOR EACH ROW EXECUTE FUNCTION v2_check_obligation_insert();

CREATE FUNCTION v2_forbid_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER v2_obligation_no_update BEFORE UPDATE ON v2_settlement_obligations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_update();
CREATE TRIGGER v2_obligation_no_delete BEFORE DELETE ON v2_settlement_obligations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Provider USD liquidity
-- ---------------------------------------------------------------------------
-- One row per pinned provider funding wallet. The row is the lock every
-- reservation and payout takes, so two runtimes on this database serialise.
-- The observed balance is provider evidence with its time and digest, never
-- a guarantee; the breaker stops reservations and payouts when the provider
-- shows spending from this wallet that this database did not make.

CREATE TABLE v2_usd_liquidity_pools (
  pool_id                   TEXT        PRIMARY KEY CHECK (pool_id ~ '^rapyd-sandbox:ewallet_[0-9a-f]{32}$'),
  provider                  TEXT        NOT NULL CHECK (provider = 'rapyd'),
  environment               TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  provider_wallet_id        TEXT        NOT NULL UNIQUE CHECK (provider_wallet_id ~ '^ewallet_[0-9a-f]{32}$'),
  currency                  TEXT        NOT NULL CHECK (currency = 'USD'),
  observed_available_cents  v2_u64,
  -- Non-terminal provider payouts from this wallet that this database did not create.
  observed_foreign_pending_cents v2_u64,
  observed_at               TIMESTAMPTZ,
  observation_sha256        v2_sha256,
  breaker_reason            TEXT,
  breaker_at                TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL,
  updated_at                TIMESTAMPTZ NOT NULL,
  CHECK (pool_id = 'rapyd-sandbox:' || provider_wallet_id),
  CHECK ((observed_at IS NULL) = (observed_available_cents IS NULL)),
  CHECK ((observed_at IS NULL) = (observation_sha256 IS NULL)),
  CHECK ((breaker_reason IS NULL) = (breaker_at IS NULL))
);

ALTER TABLE v2_settlement_obligations ADD FOREIGN KEY (pool_id) REFERENCES v2_usd_liquidity_pools (pool_id);

CREATE TABLE v2_usd_liquidity_reservations (
  reservation_id          UUID        PRIMARY KEY,
  pool_id                 TEXT        NOT NULL REFERENCES v2_usd_liquidity_pools (pool_id),
  obligation_id           UUID        NOT NULL REFERENCES v2_settlement_obligations (obligation_id),
  cluster                 v2_cluster  NOT NULL,
  intent_id               UUID        NOT NULL,
  -- The single-use request reservation and the prepared attempt this USD reservation backs.
  request_reservation_id  UUID        NOT NULL,
  prepared_transaction_id UUID        NOT NULL UNIQUE,
  amount_cents            v2_u64      NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 450),
  -- Exact customer-authorised debit the attempt carries.
  debit_mint              v2_address  NOT NULL,
  debit_atomic            v2_u64      NOT NULL CHECK (debit_atomic > 0),
  -- The provider observation and our own exposure this reservation was checked against.
  observation_sha256      v2_sha256   NOT NULL,
  observed_available_cents v2_u64     NOT NULL,
  committed_cents_before  v2_u64      NOT NULL,
  state                   TEXT        NOT NULL CHECK (state IN ('ACTIVE', 'SETTLED', 'RELEASED')),
  release_reason          TEXT CHECK (release_reason IN ('NOT_AUTHORISED', 'PROVEN_NOT_LANDED', 'VERIFIED_FAILURE', 'PAYOUT_FAILED_VERIFIED')),
  created_at              TIMESTAMPTZ NOT NULL,
  settled_at              TIMESTAMPTZ,
  released_at             TIMESTAMPTZ,
  UNIQUE (reservation_id, obligation_id),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  FOREIGN KEY (request_reservation_id, intent_id) REFERENCES v2_request_reservations (reservation_id, intent_id),
  FOREIGN KEY (prepared_transaction_id, cluster) REFERENCES v2_transactions (prepared_transaction_id, cluster),
  CHECK ((state = 'SETTLED') = (settled_at IS NOT NULL)),
  CHECK ((state = 'RELEASED') = (released_at IS NOT NULL)),
  CHECK ((state = 'RELEASED') = (release_reason IS NOT NULL)),
  CHECK (observed_available_cents >= committed_cents_before + amount_cents)
);

CREATE UNIQUE INDEX v2_one_live_usd_reservation_per_obligation
  ON v2_usd_liquidity_reservations (obligation_id) WHERE state IN ('ACTIVE', 'SETTLED');
CREATE INDEX v2_usd_reservations_active ON v2_usd_liquidity_reservations (pool_id) WHERE state = 'ACTIVE';

CREATE FUNCTION v2_guard_usd_reservation_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.reservation_id, NEW.pool_id, NEW.obligation_id, NEW.cluster, NEW.intent_id, NEW.request_reservation_id,
         NEW.prepared_transaction_id, NEW.amount_cents, NEW.debit_mint, NEW.debit_atomic, NEW.observation_sha256,
         NEW.observed_available_cents, NEW.committed_cents_before, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.reservation_id, OLD.pool_id, OLD.obligation_id, OLD.cluster, OLD.intent_id, OLD.request_reservation_id,
         OLD.prepared_transaction_id, OLD.amount_cents, OLD.debit_mint, OLD.debit_atomic, OLD.observation_sha256,
         OLD.observed_available_cents, OLD.committed_cents_before, OLD.created_at) THEN
    RAISE EXCEPTION 'v2 USD reservation facts are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> NEW.state AND NOT (OLD.state = 'ACTIVE' AND NEW.state IN ('SETTLED', 'RELEASED')) THEN
    RAISE EXCEPTION 'v2 USD reservation % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'ACTIVE' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'v2 USD reservation % is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_usd_reservation_update BEFORE UPDATE ON v2_usd_liquidity_reservations
  FOR EACH ROW EXECUTE FUNCTION v2_guard_usd_reservation_update();
CREATE TRIGGER v2_usd_reservation_no_delete BEFORE DELETE ON v2_usd_liquidity_reservations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- USD payouts
-- ---------------------------------------------------------------------------
-- PAYOUT_PENDING  durable identity and exact request recorded; nothing sent
-- SUBMITTED       the one create call was started; its outcome is not yet known
-- PAYOUT_ACCEPTED the provider holds the payout (independently read)
-- SANDBOX_COMPLETED the provider reports Completed in Sandbox: simulated, no bank credit
-- PAYOUT_FAILED   the provider reports a terminal failure (independently read)
-- RECONCILIATION_REQUIRED evidence is missing, ambiguous or contradictory

CREATE TABLE v2_usd_payouts (
  payout_id                UUID        PRIMARY KEY,
  obligation_id            UUID        NOT NULL UNIQUE REFERENCES v2_settlement_obligations (obligation_id),
  collection_receipt_id    UUID        NOT NULL UNIQUE REFERENCES v2_receipts (receipt_id),
  liquidity_reservation_id UUID        NOT NULL UNIQUE,
  pool_id                  TEXT        NOT NULL REFERENCES v2_usd_liquidity_pools (pool_id),
  provider                 TEXT        NOT NULL CHECK (provider = 'rapyd'),
  environment              TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  payout_method            TEXT        NOT NULL CHECK (payout_method = 'us_standard_ach_bank'),
  merchant_reference       TEXT        NOT NULL UNIQUE CHECK (merchant_reference ~ '^pb_[0-9a-f]{37}$'),
  provider_sender_id       TEXT        NOT NULL CHECK (provider_sender_id ~ '^sender_[0-9a-f]{32}$'),
  provider_beneficiary_id  TEXT        NOT NULL CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  provider_wallet_id       TEXT        NOT NULL CHECK (provider_wallet_id ~ '^ewallet_[0-9a-f]{32}$'),
  amount_cents             v2_u64      NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 450),
  currency                 TEXT        NOT NULL CHECK (currency = 'USD'),
  request_body             JSONB       NOT NULL,
  request_sha256           v2_sha256   NOT NULL,
  state                    TEXT        NOT NULL CHECK (state IN (
                             'PAYOUT_PENDING', 'SUBMITTED', 'PAYOUT_ACCEPTED', 'SANDBOX_COMPLETED', 'PAYOUT_FAILED', 'RECONCILIATION_REQUIRED')),
  provider_payout_id       TEXT        UNIQUE CHECK (provider_payout_id ~ '^payout_[0-9a-f]{32}$'),
  provider_status          TEXT,
  -- Exactly one create call per payout. Rapyd documents neither an idempotency-key retention window nor
  -- merchant-reference uniqueness, so an unanswered create is never sent again automatically.
  submit_count             INTEGER     NOT NULL DEFAULT 0 CHECK (submit_count BETWEEN 0 AND 1),
  first_submitted_at       TIMESTAMPTZ,
  last_submitted_at        TIMESTAMPTZ,
  accepted_at              TIMESTAMPTZ,
  completion_requested_at  TIMESTAMPTZ,
  completed_at             TIMESTAMPTZ,
  failed_at                TIMESTAMPTZ,
  failure_code             TEXT,
  review_reason            TEXT,
  last_evidence            JSONB,
  last_evidence_sha256     v2_sha256,
  last_reconciled_at       TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL,
  updated_at               TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (liquidity_reservation_id, obligation_id) REFERENCES v2_usd_liquidity_reservations (reservation_id, obligation_id),
  CHECK (state NOT IN ('PAYOUT_ACCEPTED', 'SANDBOX_COMPLETED') OR provider_payout_id IS NOT NULL),
  CHECK (state = 'PAYOUT_PENDING' OR submit_count > 0 OR state = 'RECONCILIATION_REQUIRED'),
  CHECK ((state = 'SANDBOX_COMPLETED') = (completed_at IS NOT NULL) OR state = 'RECONCILIATION_REQUIRED'),
  CHECK ((state = 'PAYOUT_FAILED') = (failed_at IS NOT NULL)),
  CHECK (state <> 'RECONCILIATION_REQUIRED' OR review_reason IS NOT NULL)
);

CREATE INDEX v2_usd_payouts_open ON v2_usd_payouts (updated_at)
  WHERE state IN ('PAYOUT_PENDING', 'SUBMITTED', 'PAYOUT_ACCEPTED', 'RECONCILIATION_REQUIRED');

CREATE FUNCTION v2_guard_usd_payout_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF ROW(NEW.payout_id, NEW.obligation_id, NEW.collection_receipt_id, NEW.liquidity_reservation_id, NEW.pool_id, NEW.provider,
         NEW.environment, NEW.payout_method, NEW.merchant_reference, NEW.provider_sender_id, NEW.provider_beneficiary_id,
         NEW.provider_wallet_id, NEW.amount_cents, NEW.currency, NEW.request_body, NEW.request_sha256, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.payout_id, OLD.obligation_id, OLD.collection_receipt_id, OLD.liquidity_reservation_id, OLD.pool_id, OLD.provider,
         OLD.environment, OLD.payout_method, OLD.merchant_reference, OLD.provider_sender_id, OLD.provider_beneficiary_id,
         OLD.provider_wallet_id, OLD.amount_cents, OLD.currency, OLD.request_body, OLD.request_sha256, OLD.created_at) THEN
    RAISE EXCEPTION 'v2 USD payout identity and request are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.provider_payout_id IS NOT NULL AND NEW.provider_payout_id IS DISTINCT FROM OLD.provider_payout_id)
     OR NEW.submit_count < OLD.submit_count
     OR (OLD.first_submitted_at IS NOT NULL AND NEW.first_submitted_at IS DISTINCT FROM OLD.first_submitted_at)
     OR (OLD.completion_requested_at IS NOT NULL AND NEW.completion_requested_at IS DISTINCT FROM OLD.completion_requested_at)
     OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at) THEN
    RAISE EXCEPTION 'v2 USD payout facts are written once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'PAYOUT_PENDING' THEN ARRAY['SUBMITTED', 'RECONCILIATION_REQUIRED']
      WHEN 'SUBMITTED' THEN ARRAY['PAYOUT_ACCEPTED', 'SANDBOX_COMPLETED', 'PAYOUT_FAILED', 'RECONCILIATION_REQUIRED']
      WHEN 'PAYOUT_ACCEPTED' THEN ARRAY['SANDBOX_COMPLETED', 'PAYOUT_FAILED', 'RECONCILIATION_REQUIRED']
      WHEN 'RECONCILIATION_REQUIRED' THEN ARRAY['PAYOUT_ACCEPTED', 'SANDBOX_COMPLETED', 'PAYOUT_FAILED']
      WHEN 'SANDBOX_COMPLETED' THEN ARRAY['RECONCILIATION_REQUIRED']
      ELSE ARRAY[]::TEXT[]
    END;
    IF NOT (NEW.state = ANY (allowed)) THEN
      RAISE EXCEPTION 'v2 USD payout % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_usd_payout_update BEFORE UPDATE ON v2_usd_payouts
  FOR EACH ROW EXECUTE FUNCTION v2_guard_usd_payout_update();
CREATE TRIGGER v2_usd_payout_no_delete BEFORE DELETE ON v2_usd_payouts
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- Authenticated provider callbacks, deduplicated by provider event id. A
-- callback only triggers an authoritative read; it never sets a payout state.
CREATE TABLE v2_usd_payout_events (
  event_id           BIGSERIAL   PRIMARY KEY,
  provider           TEXT        NOT NULL CHECK (provider = 'rapyd'),
  provider_event_id  TEXT        NOT NULL CHECK (provider_event_id ~ '^wh_[0-9a-f]{32}$'),
  event_type         TEXT        NOT NULL CHECK (char_length(event_type) <= 64),
  merchant_reference TEXT        NOT NULL,
  payout_id          UUID        REFERENCES v2_usd_payouts (payout_id),
  payload_sha256     v2_sha256   NOT NULL,
  provider_timestamp BIGINT      NOT NULL,
  received_at        TIMESTAMPTZ NOT NULL,
  processed_at       TIMESTAMPTZ,
  outcome            TEXT,
  UNIQUE (provider, provider_event_id)
);

CREATE TRIGGER v2_usd_payout_event_no_delete BEFORE DELETE ON v2_usd_payout_events
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Combined settlement receipts
-- ---------------------------------------------------------------------------

CREATE TABLE v2_settlement_receipts (
  settlement_receipt_id  UUID         PRIMARY KEY,
  obligation_id          UUID         NOT NULL UNIQUE REFERENCES v2_settlement_obligations (obligation_id),
  payout_id              UUID         NOT NULL UNIQUE REFERENCES v2_usd_payouts (payout_id),
  collection_receipt_id  UUID         NOT NULL UNIQUE REFERENCES v2_receipts (receipt_id),
  cluster                v2_cluster   NOT NULL CHECK (cluster = 'solana-devnet'),
  signature              v2_signature NOT NULL,
  slot                   v2_u64       NOT NULL,
  collection_finalized_at TIMESTAMPTZ NOT NULL,
  collection_wallet      v2_address   NOT NULL,
  amount_received_atomic v2_u64       NOT NULL,
  provider               TEXT         NOT NULL CHECK (provider = 'rapyd'),
  environment            TEXT         NOT NULL CHECK (environment = 'SANDBOX'),
  provider_payout_id     TEXT         NOT NULL,
  provider_status        TEXT         NOT NULL CHECK (provider_status = 'Completed'),
  provider_paid_at       TIMESTAMPTZ,
  amount_cents           v2_u64       NOT NULL,
  delivery_claim         TEXT         NOT NULL CHECK (delivery_claim = 'SIMULATED_NO_BANK_CREDIT'),
  evidence_sha256        v2_sha256    NOT NULL,
  created_at             TIMESTAMPTZ  NOT NULL
);

CREATE TRIGGER v2_settlement_receipt_no_update BEFORE UPDATE ON v2_settlement_receipts
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_update();
CREATE TRIGGER v2_settlement_receipt_no_delete BEFORE DELETE ON v2_settlement_receipts
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Settlement latency marks (server clock; repeated stages keep the first mark)
-- ---------------------------------------------------------------------------

CREATE TABLE v2_settlement_marks (
  obligation_id UUID        NOT NULL REFERENCES v2_settlement_obligations (obligation_id),
  stage         TEXT        NOT NULL CHECK (stage IN (
                  'COLLECTION_FINALIZED_OBSERVED', 'PAYOUT_RECORDED', 'PAYOUT_CREATE_SENT', 'PAYOUT_ACCEPTED_OBSERVED',
                  'SANDBOX_COMPLETION_REQUESTED', 'SANDBOX_COMPLETION_OBSERVED', 'PAYOUT_FAILED_OBSERVED', 'MERCHANT_PAYOUT_NOTIFIED')),
  at            TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (obligation_id, stage)
);
