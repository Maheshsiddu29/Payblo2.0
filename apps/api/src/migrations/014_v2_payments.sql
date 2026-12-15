-- Payblo 2.0 Solana payments schema.
--
-- Every table is prefixed v2_ and nothing here alters, references or drops a
-- legacy table. docs/v2/DATABASE.md explains each invariant.
--
-- Isolation rules enforced here rather than trusted to application code:
--   * Every row carries its cluster, and every foreign key between v2 tables
--     includes the cluster, so a devnet quote can never be attached to a
--     mainnet intent (or any other cross-cluster mix).
--   * Amounts are integers in atomic units, bounded to u64, never fractions.
--   * At most one transaction attempt per intent can be open (prepared,
--     signed or possibly landing) at a time, and a single-use request is
--     reserved by at most one intent from preparation until that intent's
--     attempts are proven unable to land or it settles.
--   * Transaction attempts and receipts are append-only history: their
--     recorded facts cannot be rewritten or deleted, and their states can
--     only move along the shared state machines.
--   * Fiat payouts cannot be written in LIVE mode until a reviewed migration
--     removes that constraint.
--   * Payblo's fee payer pays only for direct settlement-asset transfers into
--     existing token accounts: no conversions and no rent.
--
-- Deployed environments apply this file only when DATABASE_MIGRATIONS_APPROVED
-- names it (see db.ts). Scratch test databases apply it automatically.

CREATE DOMAIN v2_cluster AS TEXT
  CHECK (VALUE IN ('solana-devnet', 'solana-mainnet'));

-- Base58, 32 bytes. Exact length and canonical form are checked in code.
CREATE DOMAIN v2_address AS TEXT
  CHECK (VALUE ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$');

-- Base58, 64 bytes.
CREATE DOMAIN v2_signature AS TEXT
  CHECK (VALUE ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$');

-- Unconstrained NUMERIC on purpose: NUMERIC(20,0) would silently round 1.5
-- to 2, while this domain rejects any fraction.
CREATE DOMAIN v2_u64 AS NUMERIC
  CHECK (VALUE >= 0 AND VALUE <= 18446744073709551615 AND VALUE = trunc(VALUE));

CREATE DOMAIN v2_sha256 AS BYTEA
  CHECK (octet_length(VALUE) = 32);

-- ---------------------------------------------------------------------------
-- Wallet sign-in
-- ---------------------------------------------------------------------------

CREATE TABLE v2_wallet_challenges (
  challenge_id   UUID        PRIMARY KEY,
  cluster        v2_cluster  NOT NULL,
  wallet_address v2_address  NOT NULL,
  nonce          TEXT        NOT NULL UNIQUE CHECK (nonce ~ '^[0-9a-f]{32,64}$'),
  domain         TEXT        NOT NULL,
  -- Exact text issued. The signature is verified against these bytes only.
  message        TEXT        NOT NULL,
  issued_at      TIMESTAMPTZ NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  consumed_at    TIMESTAMPTZ,
  -- Target of the session's composite foreign key: a session can only be
  -- created for the wallet and cluster its challenge was issued for.
  UNIQUE (challenge_id, wallet_address, cluster),
  CHECK (expires_at > issued_at),
  CHECK (consumed_at IS NULL OR consumed_at >= issued_at)
);

CREATE INDEX v2_wallet_challenges_expiry ON v2_wallet_challenges (expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE v2_sessions (
  session_id     UUID        PRIMARY KEY,
  -- SHA-256 of the bearer token. The token itself is never stored.
  token_hash     v2_sha256   NOT NULL UNIQUE,
  -- A challenge can create at most one session.
  challenge_id   UUID        NOT NULL UNIQUE,
  cluster        v2_cluster  NOT NULL,
  wallet_address v2_address  NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  revoked_at     TIMESTAMPTZ,
  revoke_reason  TEXT CHECK (revoke_reason IN ('SIGN_OUT', 'SIGN_OUT_ALL', 'OPERATOR', 'SECURITY')),
  FOREIGN KEY (challenge_id, wallet_address, cluster)
    REFERENCES v2_wallet_challenges (challenge_id, wallet_address, cluster),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

CREATE INDEX v2_sessions_wallet ON v2_sessions (wallet_address, cluster) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Idempotency
-- ---------------------------------------------------------------------------
-- One row per (owner, cluster, operation, key). The request hash detects a
-- key reused with a different body. The stored response is replayed
-- byte-for-byte for a retry of the same request.

CREATE TABLE v2_idempotency_records (
  wallet_address  v2_address  NOT NULL,
  cluster         v2_cluster  NOT NULL,
  operation       TEXT        NOT NULL CHECK (operation IN (
                    'CREATE_REQUEST', 'CANCEL_REQUEST', 'CREATE_INTENT', 'PREPARE', 'SUBMIT', 'CANCEL_INTENT',
                    'CREATE_CONTACT', 'RESOLVE_OBSERVED_TRANSFER')),
  idempotency_key TEXT        NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_hash    v2_sha256   NOT NULL,
  -- NULL while the first request is still running.
  response_status INTEGER CHECK (response_status BETWEEN 200 AND 599),
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL,
  completed_at    TIMESTAMPTZ,
  PRIMARY KEY (wallet_address, cluster, operation, idempotency_key),
  CHECK ((response_status IS NULL) = (completed_at IS NULL))
);

-- ---------------------------------------------------------------------------
-- Payment requests (merchant and personal QR codes)
-- ---------------------------------------------------------------------------

CREATE TABLE v2_payment_requests (
  request_id       UUID        PRIMARY KEY,
  cluster          v2_cluster  NOT NULL,
  -- The requester is the recipient. A request cannot name someone else.
  recipient_wallet v2_address  NOT NULL,
  purpose          TEXT        NOT NULL CHECK (purpose IN ('MERCHANT', 'PERSONAL')),
  usage            TEXT        NOT NULL CHECK (usage IN ('SINGLE_USE', 'REUSABLE')),
  amount_mode      TEXT        NOT NULL CHECK (amount_mode IN ('FIXED', 'PAYER_ENTERED')),
  mint             v2_address  NOT NULL,
  decimals         SMALLINT    NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  amount_atomic    v2_u64,
  -- Random 32 bytes. Unique across clusters, so a reference identifies one request.
  reference        v2_address  NOT NULL UNIQUE,
  label            TEXT        NOT NULL CHECK (char_length(label) BETWEEN 1 AND 64),
  message          TEXT        CHECK (char_length(message) <= 140),
  state            TEXT        NOT NULL CHECK (state IN ('OPEN', 'PAID', 'EXPIRED', 'CANCELLED')),
  paid_intent_id   UUID,
  -- Increases by one with every change to the request or its authoritative
  -- payment. Public status, events and Last-Event-ID use it.
  status_version   BIGINT      NOT NULL DEFAULT 1 CHECK (status_version > 0),
  -- USD price of a USD invoice, kept apart from the exact USDC settlement in
  -- amount_atomic. Linked only by the convention the merchant accepted.
  price_currency         TEXT CHECK (price_currency IN ('USD')),
  price_amount_minor     v2_u64 CHECK (price_amount_minor > 0 AND price_amount_minor <= 1000000),
  settlement_convention  TEXT CHECK (settlement_convention IN ('NOMINAL_USD_1_TO_1_USDC')),
  convention_version     TEXT,
  convention_accepted_at TIMESTAMPTZ,
  -- CoinGecko USDC reference checked when the invoice was created.
  price_reference        JSONB,
  created_at       TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL,
  expires_at       TIMESTAMPTZ,
  UNIQUE (request_id, cluster),
  CHECK ((amount_mode = 'FIXED') = (amount_atomic IS NOT NULL)),
  CHECK (amount_atomic IS NULL OR amount_atomic > 0),
  CHECK (usage = 'REUSABLE' OR (amount_mode = 'FIXED' AND expires_at IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK ((state = 'PAID') = (paid_intent_id IS NOT NULL)),
  CHECK (state <> 'PAID' OR usage = 'SINGLE_USE'),
  CHECK (updated_at >= created_at),
  -- Pricing columns exist together or not at all.
  CHECK ((price_currency IS NULL) = (price_amount_minor IS NULL)
     AND (price_currency IS NULL) = (settlement_convention IS NULL)
     AND (price_currency IS NULL) = (convention_version IS NULL)
     AND (price_currency IS NULL) = (convention_accepted_at IS NULL)
     AND (price_currency IS NULL) = (price_reference IS NULL)),
  -- Nominal convention: 1 cent = 10,000 USDC atomic units, exactly; fixed amount, 6 decimals.
  CHECK (price_currency IS NULL OR (amount_mode = 'FIXED' AND decimals = 6
         AND amount_atomic = price_amount_minor * 10000))
);

CREATE INDEX v2_payment_requests_owner ON v2_payment_requests (recipient_wallet, cluster, created_at DESC);
CREATE INDEX v2_payment_requests_open_expiry ON v2_payment_requests (expires_at) WHERE state = 'OPEN';

-- ---------------------------------------------------------------------------
-- Payment intents
-- ---------------------------------------------------------------------------

CREATE TABLE v2_payment_intents (
  intent_id              UUID        PRIMARY KEY,
  cluster                v2_cluster  NOT NULL,
  payer_wallet           v2_address  NOT NULL,
  kind                   TEXT        NOT NULL CHECK (kind IN ('MERCHANT', 'P2P', 'REMITTANCE')),
  recipient_source       TEXT        NOT NULL CHECK (recipient_source IN (
                           'PAYMENT_REQUEST', 'SOLANA_PAY_URL', 'WALLET', 'CONTACT', 'FIAT_BENEFICIARY')),
  recipient_wallet       v2_address  NOT NULL,
  recipient_token_account v2_address NOT NULL,
  recipient_display_name TEXT        CHECK (char_length(recipient_display_name) <= 64),
  payment_request_id     UUID,
  -- Copied from the request so the single-use index below needs no join.
  request_single_use     BOOLEAN     NOT NULL DEFAULT false,
  mint                   v2_address  NOT NULL,
  decimals               SMALLINT    NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  amount_atomic          v2_u64      NOT NULL CHECK (amount_atomic > 0),
  reference              v2_address  NOT NULL UNIQUE,
  external_references    TEXT[]      NOT NULL DEFAULT '{}' CHECK (cardinality(external_references) <= 4),
  funding_preferences    JSONB       NOT NULL,
  -- AES-GCM ciphertext of the private note, never on chain.
  note_ciphertext        BYTEA,
  state                  TEXT        NOT NULL CHECK (state IN (
                           'CREATED', 'QUOTED', 'READY', 'PROCESSING', 'CONFIRMED', 'FINALIZED',
                           'FAILED', 'EXPIRED', 'CANCELLED', 'REQUIRES_REVIEW')),
  version                INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  selected_quote_id      UUID,
  -- Exact customer debit of the selected quote. Set when a transaction is prepared.
  customer_debit_mint    v2_address,
  customer_debit_atomic  v2_u64,
  failure_code           TEXT,
  idempotency_key        TEXT        NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL,
  updated_at             TIMESTAMPTZ NOT NULL,
  expires_at             TIMESTAMPTZ NOT NULL,
  -- Number of transaction attempts prepared so far.
  attempt_count          INTEGER     NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  UNIQUE (intent_id, cluster),
  -- Target of the reservation foreign key: a reservation names an intent of the same single-use request.
  UNIQUE (intent_id, payment_request_id, request_single_use),
  UNIQUE (payer_wallet, cluster, idempotency_key),
  FOREIGN KEY (payment_request_id, cluster) REFERENCES v2_payment_requests (request_id, cluster),
  CHECK (payer_wallet <> recipient_wallet),
  CHECK (kind <> 'MERCHANT' OR recipient_source IN ('PAYMENT_REQUEST', 'SOLANA_PAY_URL')),
  CHECK ((recipient_source = 'PAYMENT_REQUEST') = (payment_request_id IS NOT NULL)),
  CHECK (NOT request_single_use OR payment_request_id IS NOT NULL),
  CHECK ((customer_debit_mint IS NULL) = (customer_debit_atomic IS NULL)),
  CHECK (customer_debit_atomic IS NULL OR customer_debit_atomic > 0),
  CHECK (state IN ('CREATED', 'QUOTED', 'EXPIRED', 'CANCELLED') OR customer_debit_atomic IS NOT NULL),
  CHECK (expires_at > created_at)
);

-- Backstop to the reservation rule below: at most one payment in flight or settled per single-use request.
CREATE UNIQUE INDEX v2_one_live_payment_per_single_use_request
  ON v2_payment_intents (payment_request_id)
  WHERE request_single_use AND state IN ('PROCESSING', 'CONFIRMED', 'FINALIZED', 'REQUIRES_REVIEW');

CREATE INDEX v2_payment_intents_payer ON v2_payment_intents (payer_wallet, cluster, created_at DESC, intent_id);
CREATE INDEX v2_payment_intents_recipient ON v2_payment_intents (recipient_wallet, cluster, created_at DESC, intent_id)
  WHERE state IN ('PROCESSING', 'CONFIRMED', 'FINALIZED', 'FAILED', 'REQUIRES_REVIEW');
CREATE INDEX v2_payment_intents_request ON v2_payment_intents (payment_request_id) WHERE payment_request_id IS NOT NULL;
CREATE INDEX v2_payment_intents_open_expiry ON v2_payment_intents (expires_at)
  WHERE state IN ('CREATED', 'QUOTED', 'READY');

ALTER TABLE v2_payment_requests
  ADD FOREIGN KEY (paid_intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster);

-- ---------------------------------------------------------------------------
-- Single-use request reservations
-- ---------------------------------------------------------------------------
-- A single-use request is reserved by one intent before Payblo issues any
-- transaction the customer could sign. Reservation, cancellation and
-- submission all lock the request row first, so they exclude each other.
-- The partial unique index makes a second ACTIVE or SETTLED reservation
-- impossible even if application code is wrong. A reservation is released
-- only once every attempt of its intent is proven unable to land, or has
-- landed with a verified failure.

CREATE TABLE v2_request_reservations (
  reservation_id UUID        PRIMARY KEY,
  request_id     UUID        NOT NULL,
  cluster        v2_cluster  NOT NULL,
  intent_id      UUID        NOT NULL,
  -- Always true: lets the foreign key below require a single-use intent of this request.
  single_use     BOOLEAN     NOT NULL DEFAULT true CHECK (single_use),
  payer_wallet   v2_address  NOT NULL,
  state          TEXT        NOT NULL CHECK (state IN ('ACTIVE', 'SETTLED', 'RELEASED')),
  release_reason TEXT        CHECK (release_reason IN ('NOT_AUTHORISED', 'PROVEN_NOT_LANDED', 'VERIFIED_FAILURE')),
  created_at     TIMESTAMPTZ NOT NULL,
  settled_at     TIMESTAMPTZ,
  released_at    TIMESTAMPTZ,
  UNIQUE (reservation_id, intent_id),
  FOREIGN KEY (request_id, cluster) REFERENCES v2_payment_requests (request_id, cluster),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  FOREIGN KEY (intent_id, request_id, single_use)
    REFERENCES v2_payment_intents (intent_id, payment_request_id, request_single_use),
  CHECK ((state = 'SETTLED') = (settled_at IS NOT NULL)),
  CHECK ((state = 'RELEASED') = (released_at IS NOT NULL)),
  CHECK ((state = 'RELEASED') = (release_reason IS NOT NULL))
);

-- The merchant-concurrency guard: one active or settled payment per single-use request.
CREATE UNIQUE INDEX v2_one_reservation_per_single_use_request
  ON v2_request_reservations (request_id) WHERE state IN ('ACTIVE', 'SETTLED');
CREATE UNIQUE INDEX v2_one_active_reservation_per_intent
  ON v2_request_reservations (intent_id) WHERE state = 'ACTIVE';
CREATE INDEX v2_request_reservations_request ON v2_request_reservations (request_id, created_at DESC);

-- Reservations move only ACTIVE -> SETTLED or ACTIVE -> RELEASED, and their identity never changes.
CREATE FUNCTION v2_guard_reservation_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reservation_id <> OLD.reservation_id OR NEW.request_id <> OLD.request_id OR NEW.intent_id <> OLD.intent_id
     OR NEW.cluster <> OLD.cluster OR NEW.payer_wallet <> OLD.payer_wallet OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'v2 reservation identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> NEW.state AND NOT (OLD.state = 'ACTIVE' AND NEW.state IN ('SETTLED', 'RELEASED')) THEN
    RAISE EXCEPTION 'v2 reservation % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'ACTIVE' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'v2 reservation % is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_reservation_update BEFORE UPDATE ON v2_request_reservations
  FOR EACH ROW EXECUTE FUNCTION v2_guard_reservation_update();

-- ---------------------------------------------------------------------------
-- Funding quotes and recommendations
-- ---------------------------------------------------------------------------

CREATE TABLE v2_funding_quotes (
  quote_id                   UUID        PRIMARY KEY,
  intent_id                  UUID        NOT NULL,
  cluster                    v2_cluster  NOT NULL,
  route                      TEXT        NOT NULL CHECK (route IN ('DIRECT', 'JUPITER_V2_EXACT_IN')),
  availability               TEXT        NOT NULL CHECK (availability IN ('AVAILABLE', 'UNAVAILABLE')),
  unavailable_reason         TEXT,
  -- Structured shortfalls for INSUFFICIENT_BALANCE.
  shortfalls                 JSONB,
  debit_mint                 v2_address  NOT NULL,
  debit_decimals             SMALLINT    NOT NULL CHECK (debit_decimals BETWEEN 0 AND 18),
  -- Exact customer debit (the funding principal). Every supported route debits an exact amount.
  debit_atomic               v2_u64      CHECK (debit_atomic > 0),
  settlement_mint            v2_address  NOT NULL,
  settlement_atomic          v2_u64      NOT NULL CHECK (settlement_atomic > 0),
  -- Fee and lamport terms. All NULL for an unavailable option, all set for an available one.
  fee_payer                  TEXT        CHECK (fee_payer IN ('PAYBLO', 'CUSTOMER')),
  signature_fee_lamports     v2_u64,
  priority_fee_lamports      v2_u64,
  rent_nonrecoverable_lamports v2_u64,
  rent_recoverable_lamports  v2_u64,
  -- SOL principal for SOL funding (the swap input). Separate from fees and rent.
  funding_lamports           v2_u64,
  customer_lamports_required v2_u64,
  payblo_max_fee_lamports    v2_u64,
  -- No service fee is approved.
  service_fee_atomic         v2_u64      NOT NULL DEFAULT 0 CHECK (service_fee_atomic = 0),
  compute_unit_limit         INTEGER     CHECK (compute_unit_limit > 0),
  compute_unit_price_micro_lamports v2_u64,
  -- Conversion terms: the swap's guaranteed minimum output covers the payment.
  swap_expected_output_atomic v2_u64,
  swap_minimum_output_atomic  v2_u64,
  min_output_enforcement     TEXT        CHECK (min_output_enforcement IN ('NOT_QUALIFIED', 'VERIFIED_IN_TRANSACTION')),
  slippage_bps               INTEGER     CHECK (slippage_bps BETWEEN 0 AND 300),
  price_impact_pct           TEXT        CHECK (price_impact_pct ~ '^[0-9]+(\.[0-9]+)?$'),
  provider                   TEXT        CHECK (provider IN ('jupiter')),
  provider_api               TEXT        CHECK (provider_api IN ('swap/v2/build')),
  provider_context_slot      v2_u64,
  -- Raw provider response, minus anything user-identifying. Evidence for review.
  provider_response          JSONB,
  -- Backend-calculated comparable cost (FundingEconomics) and the reference prices it used.
  economics                  JSONB,
  market_evidence            JSONB       NOT NULL DEFAULT '[]',
  created_at                 TIMESTAMPTZ NOT NULL,
  -- Latest time the option may be prepared. NULL for an unavailable option.
  expires_at                 TIMESTAMPTZ,
  UNIQUE (quote_id, cluster),
  UNIQUE (quote_id, intent_id),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  CHECK ((availability = 'UNAVAILABLE') = (unavailable_reason IS NOT NULL)),
  CHECK ((unavailable_reason IS NOT DISTINCT FROM 'INSUFFICIENT_BALANCE') = (shortfalls IS NOT NULL)),
  -- An available option has every term; an unavailable one carries no price, fee, economics or deadline.
  CHECK (availability = 'UNAVAILABLE' OR (debit_atomic IS NOT NULL AND fee_payer IS NOT NULL
         AND signature_fee_lamports IS NOT NULL AND priority_fee_lamports IS NOT NULL
         AND rent_nonrecoverable_lamports IS NOT NULL AND rent_recoverable_lamports IS NOT NULL
         AND funding_lamports IS NOT NULL AND customer_lamports_required IS NOT NULL
         AND payblo_max_fee_lamports IS NOT NULL AND compute_unit_limit IS NOT NULL
         AND compute_unit_price_micro_lamports IS NOT NULL AND economics IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (availability = 'AVAILABLE' OR (debit_atomic IS NULL AND fee_payer IS NULL
         AND signature_fee_lamports IS NULL AND priority_fee_lamports IS NULL
         AND rent_nonrecoverable_lamports IS NULL AND rent_recoverable_lamports IS NULL
         AND funding_lamports IS NULL AND customer_lamports_required IS NULL AND payblo_max_fee_lamports IS NULL
         AND economics IS NULL AND expires_at IS NULL AND swap_minimum_output_atomic IS NULL)),
  -- The SOL balance a wallet needs is the SOL principal plus every lamport liability.
  CHECK (customer_lamports_required IS NULL OR customer_lamports_required = funding_lamports
         + signature_fee_lamports + priority_fee_lamports + rent_nonrecoverable_lamports + rent_recoverable_lamports),
  CHECK (route <> 'DIRECT' OR (debit_mint = settlement_mint AND swap_minimum_output_atomic IS NULL AND
         (availability = 'UNAVAILABLE' OR (debit_atomic = settlement_atomic AND funding_lamports = 0)))),
  CHECK (route <> 'JUPITER_V2_EXACT_IN' OR (debit_mint <> settlement_mint AND
         (availability = 'UNAVAILABLE' OR (provider IS NOT NULL AND provider_api IS NOT NULL AND slippage_bps IS NOT NULL
           AND swap_minimum_output_atomic IS NOT NULL AND swap_expected_output_atomic IS NOT NULL
           AND swap_minimum_output_atomic >= settlement_atomic
           AND swap_expected_output_atomic >= swap_minimum_output_atomic
           AND min_output_enforcement = 'VERIFIED_IN_TRANSACTION')))),
  -- Payblo's fee payer: direct transfers only, into existing accounts, needing no customer SOL.
  CHECK (fee_payer IS DISTINCT FROM 'PAYBLO' OR (route = 'DIRECT' AND signature_fee_lamports = 0 AND priority_fee_lamports = 0
         AND rent_nonrecoverable_lamports = 0 AND rent_recoverable_lamports = 0 AND customer_lamports_required = 0)),
  CHECK (fee_payer IS DISTINCT FROM 'CUSTOMER' OR payblo_max_fee_lamports = 0),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE INDEX v2_funding_quotes_intent ON v2_funding_quotes (intent_id, created_at DESC);

ALTER TABLE v2_payment_intents
  ADD FOREIGN KEY (selected_quote_id, intent_id) REFERENCES v2_funding_quotes (quote_id, intent_id);

CREATE TABLE v2_quote_recommendations (
  recommendation_id   UUID        PRIMARY KEY,
  intent_id           UUID        NOT NULL,
  cluster             v2_cluster  NOT NULL,
  recommended_quote_id UUID,
  mode                TEXT        NOT NULL CHECK (mode IN ('DETERMINISTIC', 'MODEL_ASSISTED', 'NONE')),
  reasons             TEXT[]      NOT NULL,
  explanation         TEXT        NOT NULL CHECK (char_length(explanation) <= 280),
  evidence            JSONB       NOT NULL,
  -- CostComparison of the available options, exactly as returned.
  comparison          JSONB       NOT NULL,
  -- Model name and version when mode is MODEL_ASSISTED. Never a prompt with personal data.
  model               TEXT,
  created_at          TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  FOREIGN KEY (recommended_quote_id, intent_id) REFERENCES v2_funding_quotes (quote_id, intent_id),
  CHECK ((mode = 'NONE') = (recommended_quote_id IS NULL)),
  CHECK ((mode = 'MODEL_ASSISTED') = (model IS NOT NULL))
);

CREATE INDEX v2_quote_recommendations_intent ON v2_quote_recommendations (intent_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Transaction attempts
-- ---------------------------------------------------------------------------
-- One row per prepared transaction (an "attempt"). The message bytes and
-- terms are immutable once written; signing and outcome columns fill in
-- once each as the state advances; rows are never deleted.

CREATE TABLE v2_transactions (
  prepared_transaction_id UUID        PRIMARY KEY,
  intent_id               UUID        NOT NULL,
  attempt_number          INTEGER     NOT NULL CHECK (attempt_number > 0),
  quote_id                UUID        NOT NULL,
  cluster                 v2_cluster  NOT NULL,
  -- The single-use request reservation this attempt was issued under, if any.
  reservation_id          UUID,
  payer_wallet            v2_address  NOT NULL,
  fee_payer               v2_address  NOT NULL,
  fee_payer_role          TEXT        NOT NULL CHECK (fee_payer_role IN ('PAYBLO', 'CUSTOMER')),
  -- A customer-paid attempt is valid with the customer's signature alone, so
  -- the wallet could broadcast it without Payblo. It stays open until proven unable to land.
  independently_broadcastable BOOLEAN GENERATED ALWAYS AS (fee_payer_role = 'CUSTOMER') STORED,
  message_bytes           BYTEA       NOT NULL CHECK (octet_length(message_bytes) BETWEEN 1 AND 1232),
  message_sha256          v2_sha256   NOT NULL UNIQUE,
  recent_blockhash        v2_address  NOT NULL,
  last_valid_block_height v2_u64      NOT NULL,
  compute_unit_limit      INTEGER     NOT NULL DEFAULT 200000 CHECK (compute_unit_limit > 0),
  compute_unit_price_micro_lamports v2_u64 NOT NULL DEFAULT 0,
  -- Lookup tables and the addresses they resolved to when prepared.
  lookup_tables           JSONB       NOT NULL DEFAULT '[]',
  debit_mint              v2_address  NOT NULL,
  debit_atomic            v2_u64      NOT NULL CHECK (debit_atomic > 0),
  settlement_atomic       v2_u64      NOT NULL DEFAULT 1 CHECK (settlement_atomic > 0),
  -- Pre-authorisation simulation of the unsigned message.
  simulation              JSONB       NOT NULL,
  -- Simulation of the fully signed bytes, made before they were recorded.
  signed_simulation       JSONB,
  state                   TEXT        NOT NULL CHECK (state IN (
                            'PREPARED', 'SIGNED', 'SUBMITTED', 'CONFIRMED', 'FINALIZED', 'FAILED',
                            'ABANDONED', 'DROPPED', 'UNKNOWN', 'REQUIRES_REVIEW')),
  -- Transaction id: the first (fee payer's) signature. Written with the
  -- signed bytes, or, for a customer-paid attempt the wallet broadcast
  -- itself, when it is found on chain.
  signature               v2_signature UNIQUE,
  signed_bytes            BYTEA       CHECK (octet_length(signed_bytes) BETWEEN 1 AND 1232),
  signed_at               TIMESTAMPTZ,
  submit_attempts         INTEGER     NOT NULL DEFAULT 0 CHECK (submit_attempts >= 0),
  first_submitted_at      TIMESTAMPTZ,
  last_submitted_at       TIMESTAMPTZ,
  landed_slot             v2_u64,
  chain_error             TEXT,
  confirmed_at            TIMESTAMPTZ,
  finalized_at            TIMESTAMPTZ,
  -- Evidence that the attempt can never land: NEVER_COSIGNED for a
  -- Payblo-paid attempt Payblo never signed, or the block-height and RPC
  -- reads of the non-inclusion proof. Required for ABANDONED and DROPPED.
  non_inclusion_proof     JSONB,
  created_at              TIMESTAMPTZ NOT NULL,
  updated_at              TIMESTAMPTZ NOT NULL,
  UNIQUE (prepared_transaction_id, cluster),
  UNIQUE (signature, cluster),
  UNIQUE (intent_id, attempt_number),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  FOREIGN KEY (quote_id, cluster) REFERENCES v2_funding_quotes (quote_id, cluster),
  FOREIGN KEY (quote_id, intent_id) REFERENCES v2_funding_quotes (quote_id, intent_id),
  FOREIGN KEY (reservation_id, intent_id) REFERENCES v2_request_reservations (reservation_id, intent_id),
  -- No signature until signed or seen on chain; never for an attempt that could not land.
  CHECK ((state IN ('PREPARED', 'ABANDONED')) = (signature IS NULL)),
  -- Signed bytes and signing time exist together, and only with a signature.
  CHECK ((signed_bytes IS NULL) = (signed_at IS NULL)),
  CHECK (signed_bytes IS NULL OR signature IS NOT NULL),
  CHECK (state NOT IN ('SIGNED', 'SUBMITTED') OR signed_bytes IS NOT NULL),
  -- A Payblo-paid attempt can only have a signature Payblo recorded with its bytes.
  CHECK (fee_payer_role = 'CUSTOMER' OR signature IS NULL OR signed_bytes IS NOT NULL),
  CHECK (fee_payer_role <> 'PAYBLO' OR signed_bytes IS NULL OR signed_simulation IS NOT NULL),
  CHECK ((state IN ('ABANDONED', 'DROPPED')) = (non_inclusion_proof IS NOT NULL)),
  CHECK (fee_payer_role <> 'CUSTOMER' OR fee_payer = payer_wallet),
  CHECK (fee_payer_role <> 'PAYBLO' OR fee_payer <> payer_wallet),
  CHECK (state NOT IN ('CONFIRMED', 'FINALIZED') OR confirmed_at IS NOT NULL),
  CHECK (state NOT IN ('CONFIRMED', 'FINALIZED', 'FAILED') OR landed_slot IS NOT NULL),
  CHECK (state <> 'FINALIZED' OR finalized_at IS NOT NULL)
);

-- The duplicate-payment guard: one attempt per intent that is prepared,
-- may still land, or has landed. A replacement is possible only after the
-- earlier attempt is ABANDONED or DROPPED, with proof.
CREATE UNIQUE INDEX v2_one_open_attempt_per_intent
  ON v2_transactions (intent_id)
  WHERE state IN ('PREPARED', 'SIGNED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED', 'FINALIZED', 'REQUIRES_REVIEW');

CREATE INDEX v2_transactions_intent ON v2_transactions (intent_id, created_at DESC);
-- Reconciliation scans unresolved attempts by expiry height, including
-- customer-paid prepared attempts the wallet might have broadcast.
CREATE INDEX v2_transactions_unresolved ON v2_transactions (cluster, last_valid_block_height)
  WHERE state IN ('SIGNED', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED', 'REQUIRES_REVIEW')
     OR (state = 'PREPARED');

-- Attempt history is immutable: recorded facts never change, signing facts
-- are written once, and the state follows the shared transition table.
CREATE FUNCTION v2_guard_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF NEW.prepared_transaction_id <> OLD.prepared_transaction_id OR NEW.intent_id <> OLD.intent_id
     OR NEW.attempt_number <> OLD.attempt_number OR NEW.quote_id <> OLD.quote_id OR NEW.cluster <> OLD.cluster
     OR NEW.reservation_id IS DISTINCT FROM OLD.reservation_id OR NEW.payer_wallet <> OLD.payer_wallet
     OR NEW.fee_payer <> OLD.fee_payer OR NEW.fee_payer_role <> OLD.fee_payer_role
     OR NEW.message_bytes <> OLD.message_bytes OR NEW.message_sha256 <> OLD.message_sha256
     OR NEW.recent_blockhash <> OLD.recent_blockhash OR NEW.last_valid_block_height <> OLD.last_valid_block_height
     OR NEW.compute_unit_limit <> OLD.compute_unit_limit
     OR NEW.compute_unit_price_micro_lamports <> OLD.compute_unit_price_micro_lamports
     OR NEW.lookup_tables <> OLD.lookup_tables OR NEW.debit_mint <> OLD.debit_mint OR NEW.debit_atomic <> OLD.debit_atomic
     OR NEW.settlement_atomic <> OLD.settlement_atomic OR NEW.simulation <> OLD.simulation OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'v2 transaction attempt facts are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.signature IS NOT NULL AND NEW.signature IS DISTINCT FROM OLD.signature)
     OR (OLD.signed_bytes IS NOT NULL AND NEW.signed_bytes IS DISTINCT FROM OLD.signed_bytes)
     OR (OLD.signed_at IS NOT NULL AND NEW.signed_at IS DISTINCT FROM OLD.signed_at)
     OR (OLD.signed_simulation IS NOT NULL AND NEW.signed_simulation IS DISTINCT FROM OLD.signed_simulation)
     -- A transaction under review may be found again in another slot after a fork.
     OR (OLD.landed_slot IS NOT NULL AND NEW.landed_slot IS DISTINCT FROM OLD.landed_slot AND OLD.state <> 'REQUIRES_REVIEW')
     OR (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at AND OLD.state <> 'REQUIRES_REVIEW')
     OR (OLD.finalized_at IS NOT NULL AND NEW.finalized_at IS DISTINCT FROM OLD.finalized_at)
     OR (OLD.non_inclusion_proof IS NOT NULL AND NEW.non_inclusion_proof IS DISTINCT FROM OLD.non_inclusion_proof) THEN
    RAISE EXCEPTION 'v2 transaction signing and outcome facts are written once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'PREPARED' THEN CASE WHEN OLD.fee_payer_role = 'CUSTOMER'
                                THEN ARRAY['SIGNED', 'ABANDONED', 'CONFIRMED', 'FINALIZED', 'FAILED', 'REQUIRES_REVIEW']
                                ELSE ARRAY['SIGNED', 'ABANDONED'] END
      WHEN 'SIGNED' THEN ARRAY['SUBMITTED', 'CONFIRMED', 'FINALIZED', 'FAILED', 'UNKNOWN', 'DROPPED']
      WHEN 'SUBMITTED' THEN ARRAY['CONFIRMED', 'FINALIZED', 'FAILED', 'UNKNOWN', 'DROPPED']
      WHEN 'UNKNOWN' THEN ARRAY['CONFIRMED', 'FINALIZED', 'FAILED', 'DROPPED', 'REQUIRES_REVIEW']
      WHEN 'CONFIRMED' THEN ARRAY['FINALIZED', 'REQUIRES_REVIEW']
      WHEN 'REQUIRES_REVIEW' THEN ARRAY['CONFIRMED', 'FINALIZED', 'FAILED', 'DROPPED']
      ELSE ARRAY[]::TEXT[]
    END;
    IF NOT (NEW.state = ANY (allowed)) THEN
      RAISE EXCEPTION 'v2 transaction % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_transaction_update BEFORE UPDATE ON v2_transactions
  FOR EACH ROW EXECUTE FUNCTION v2_guard_transaction_update();

CREATE FUNCTION v2_forbid_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only history', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER v2_transaction_no_delete BEFORE DELETE ON v2_transactions
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Verified receipts
-- ---------------------------------------------------------------------------
-- One row per verification of one attempt at one commitment. Finality adds
-- a FINALIZED receipt that supersedes the confirmed one; a confirmation that
-- disappears invalidates its receipt. At most one receipt per intent is ACTIVE.

CREATE TABLE v2_receipts (
  receipt_id               UUID         PRIMARY KEY,
  intent_id                UUID         NOT NULL,
  prepared_transaction_id  UUID         NOT NULL,
  cluster                  v2_cluster   NOT NULL,
  signature                v2_signature NOT NULL,
  status                   TEXT         NOT NULL CHECK (status IN ('ACTIVE', 'SUPERSEDED', 'INVALIDATED')),
  -- Deferred so finality can mark the confirmed receipt superseded and insert its successor in one transaction.
  superseded_by            UUID         REFERENCES v2_receipts (receipt_id) DEFERRABLE INITIALLY DEFERRED,
  invalidated_at           TIMESTAMPTZ,
  invalidation_reason      TEXT         CHECK (invalidation_reason IN (
                             'NOT_FOUND_AT_FINALIZED', 'RPC_DISAGREEMENT', 'CHECK_FAILED_AT_FINALIZED')),
  slot                     v2_u64       NOT NULL,
  block_time               TIMESTAMPTZ,
  -- Commitment at which every check passed for this receipt. Complete only at finalized.
  commitment               TEXT         NOT NULL CHECK (commitment IN ('confirmed', 'finalized')),
  fee_payer                v2_address   NOT NULL,
  fee_payer_role           TEXT         NOT NULL CHECK (fee_payer_role IN ('PAYBLO', 'CUSTOMER')),
  -- meta.fee actually charged.
  fee_lamports             v2_u64       NOT NULL,
  recipient_wallet         v2_address   NOT NULL,
  recipient_token_account  v2_address   NOT NULL,
  mint                     v2_address   NOT NULL,
  amount_received_atomic   v2_u64       NOT NULL CHECK (amount_received_atomic > 0),
  customer_debit_mint      v2_address   NOT NULL,
  customer_debit_atomic    v2_u64       NOT NULL,
  -- Conversion only: actual swap output and the surplus left with the customer.
  swap_output_atomic       v2_u64,
  surplus_to_customer_atomic v2_u64,
  references_found         TEXT[]       NOT NULL CHECK (cardinality(references_found) >= 1),
  checks                   JSONB        NOT NULL,
  confirmed_at             TIMESTAMPTZ  NOT NULL,
  finalized_at             TIMESTAMPTZ,
  created_at               TIMESTAMPTZ  NOT NULL,
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  FOREIGN KEY (prepared_transaction_id, cluster) REFERENCES v2_transactions (prepared_transaction_id, cluster),
  FOREIGN KEY (signature, cluster) REFERENCES v2_transactions (signature, cluster),
  CHECK ((commitment = 'finalized') = (finalized_at IS NOT NULL)),
  CHECK (finalized_at IS NULL OR finalized_at >= confirmed_at),
  CHECK ((status = 'SUPERSEDED') = (superseded_by IS NOT NULL)),
  CHECK ((status = 'INVALIDATED') = (invalidated_at IS NOT NULL)),
  CHECK ((status = 'INVALIDATED') = (invalidation_reason IS NOT NULL)),
  CHECK (superseded_by IS DISTINCT FROM receipt_id),
  CHECK ((swap_output_atomic IS NULL) = (surplus_to_customer_atomic IS NULL)),
  CHECK (swap_output_atomic IS NULL OR swap_output_atomic = amount_received_atomic + surplus_to_customer_atomic)
);

CREATE UNIQUE INDEX v2_one_active_receipt_per_intent ON v2_receipts (intent_id) WHERE status = 'ACTIVE';
CREATE INDEX v2_receipts_attempt ON v2_receipts (prepared_transaction_id, created_at DESC);

-- Receipt facts never change. Only ACTIVE -> SUPERSEDED (with superseded_by)
-- or ACTIVE -> INVALIDATED (with the reason and time) is allowed.
CREATE FUNCTION v2_guard_receipt_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'ACTIVE' OR NEW.status NOT IN ('SUPERSEDED', 'INVALIDATED')
     OR (ROW(NEW.receipt_id, NEW.intent_id, NEW.prepared_transaction_id, NEW.cluster, NEW.signature, NEW.slot,
             NEW.block_time, NEW.commitment, NEW.fee_payer, NEW.fee_payer_role, NEW.fee_lamports, NEW.recipient_wallet,
             NEW.recipient_token_account, NEW.mint, NEW.amount_received_atomic, NEW.customer_debit_mint,
             NEW.customer_debit_atomic, NEW.swap_output_atomic, NEW.surplus_to_customer_atomic, NEW.references_found,
             NEW.checks, NEW.confirmed_at, NEW.finalized_at, NEW.created_at)
         IS DISTINCT FROM
         ROW(OLD.receipt_id, OLD.intent_id, OLD.prepared_transaction_id, OLD.cluster, OLD.signature, OLD.slot,
             OLD.block_time, OLD.commitment, OLD.fee_payer, OLD.fee_payer_role, OLD.fee_lamports, OLD.recipient_wallet,
             OLD.recipient_token_account, OLD.mint, OLD.amount_received_atomic, OLD.customer_debit_mint,
             OLD.customer_debit_atomic, OLD.swap_output_atomic, OLD.surplus_to_customer_atomic, OLD.references_found,
             OLD.checks, OLD.confirmed_at, OLD.finalized_at, OLD.created_at)) THEN
    RAISE EXCEPTION 'v2 receipts are immutable except ACTIVE -> SUPERSEDED or INVALIDATED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_receipt_update BEFORE UPDATE ON v2_receipts
  FOR EACH ROW EXECUTE FUNCTION v2_guard_receipt_update();
CREATE TRIGGER v2_receipt_no_delete BEFORE DELETE ON v2_receipts
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- ---------------------------------------------------------------------------
-- Transfers observed on chain that Payblo did not build
-- ---------------------------------------------------------------------------
-- Payblo cannot stop anyone sending tokens to a merchant with a request's
-- reference. Such transfers are recorded and classified for the merchant;
-- they never mark a request paid on their own.

CREATE TABLE v2_observed_transfers (
  signature        v2_signature NOT NULL,
  request_id       UUID         NOT NULL,
  cluster          v2_cluster   NOT NULL,
  classification   TEXT         NOT NULL CHECK (classification IN ('AMOUNT_MISMATCH', 'DUPLICATE', 'LATE', 'EXTERNAL_MATCH', 'NEEDS_REVIEW')),
  mint             v2_address   NOT NULL,
  -- Amount credited to the merchant's settlement account; 0 for NEEDS_REVIEW.
  amount_atomic    v2_u64       NOT NULL,
  -- Wallet whose settlement-asset balance fell, when identifiable. Owner-only, for refunds.
  sender_wallet    v2_address,
  block_time       TIMESTAMPTZ,
  commitment       TEXT         NOT NULL CHECK (commitment IN ('confirmed', 'finalized')),
  slot             v2_u64       NOT NULL,
  observed_at      TIMESTAMPTZ  NOT NULL,
  resolved_at      TIMESTAMPTZ,
  PRIMARY KEY (signature, request_id),
  FOREIGN KEY (request_id, cluster) REFERENCES v2_payment_requests (request_id, cluster)
);

CREATE INDEX v2_observed_transfers_unresolved ON v2_observed_transfers (request_id) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------------------
-- Status events
-- ---------------------------------------------------------------------------
-- One row per published version of an intent or request, so an event
-- stream resumed with Last-Event-ID can replay what it missed. Versions per
-- subject are unique and only increase.

CREATE TABLE v2_status_events (
  stream      TEXT        NOT NULL CHECK (stream IN ('intent', 'request')),
  subject_id  UUID        NOT NULL,
  version     BIGINT      NOT NULL CHECK (version > 0),
  cluster     v2_cluster  NOT NULL,
  payload     JSONB       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (stream, subject_id, version)
);

-- ---------------------------------------------------------------------------
-- Fee sponsor budgets and usage
-- ---------------------------------------------------------------------------

CREATE TABLE v2_sponsor_budgets (
  cluster           v2_cluster  NOT NULL,
  sponsor_address   v2_address  NOT NULL,
  period_start      DATE        NOT NULL,
  limit_lamports    v2_u64      NOT NULL,
  reserved_lamports v2_u64      NOT NULL DEFAULT 0,
  spent_lamports    v2_u64      NOT NULL DEFAULT 0,
  transaction_count INTEGER     NOT NULL DEFAULT 0 CHECK (transaction_count >= 0),
  -- Emergency stop. Checked in the same transaction as every reservation.
  disabled          BOOLEAN     NOT NULL DEFAULT false,
  updated_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (cluster, sponsor_address, period_start),
  CHECK (reserved_lamports + spent_lamports <= limit_lamports)
);

CREATE TABLE v2_sponsor_usage (
  usage_id                UUID         PRIMARY KEY,
  cluster                 v2_cluster   NOT NULL,
  sponsor_address         v2_address   NOT NULL,
  period_start            DATE         NOT NULL,
  prepared_transaction_id UUID         NOT NULL UNIQUE,
  signature               v2_signature NOT NULL UNIQUE,
  payer_wallet            v2_address   NOT NULL,
  reserved_lamports       v2_u64       NOT NULL CHECK (reserved_lamports > 0),
  -- Payblo pays no rent: recipients must already have a token account.
  -- Allowing rent is a reviewed migration, not a configuration change.
  rent_lamports           v2_u64       NOT NULL DEFAULT 0 CHECK (rent_lamports = 0),
  charged_lamports        v2_u64,
  state                   TEXT         NOT NULL CHECK (state IN ('RESERVED', 'CHARGED', 'RELEASED')),
  created_at              TIMESTAMPTZ  NOT NULL,
  settled_at              TIMESTAMPTZ,
  FOREIGN KEY (cluster, sponsor_address, period_start)
    REFERENCES v2_sponsor_budgets (cluster, sponsor_address, period_start),
  FOREIGN KEY (prepared_transaction_id, cluster) REFERENCES v2_transactions (prepared_transaction_id, cluster),
  CHECK ((state = 'CHARGED') = (charged_lamports IS NOT NULL)),
  CHECK ((state = 'RESERVED') = (settled_at IS NULL)),
  CHECK (charged_lamports IS NULL OR charged_lamports <= reserved_lamports)
);

-- Per-wallet sponsorship rate limits count recent rows. The submit handler
-- takes a per-(cluster, wallet) transaction-scoped advisory lock before
-- counting, so concurrent submissions from one wallet serialise and cannot
-- both pass the cap; the budget row lock does the same for the budget.
CREATE INDEX v2_sponsor_usage_payer ON v2_sponsor_usage (cluster, payer_wallet, created_at DESC);

-- ---------------------------------------------------------------------------
-- Fiat payouts
-- ---------------------------------------------------------------------------

CREATE TABLE v2_payouts (
  payout_id            UUID        PRIMARY KEY,
  intent_id            UUID        NOT NULL UNIQUE,
  cluster              v2_cluster  NOT NULL,
  provider             TEXT        NOT NULL CHECK (provider IN ('rapyd')),
  -- LIVE needs approved provider access, recovery terms and delivery evidence.
  -- Lifting this constraint is a reviewed migration, not a configuration flag.
  mode                 TEXT        NOT NULL CHECK (mode = 'SANDBOX'),
  state                TEXT        NOT NULL CHECK (state IN (
                         'PAYOUT_PENDING', 'PROVIDER_SUBMITTED', 'PROVIDER_ACCEPTED', 'PAYOUT_CONFIRMED',
                         'PAYOUT_FAILED', 'PROVIDER_UNKNOWN', 'REQUIRES_REVIEW')),
  currency             TEXT        NOT NULL CHECK (currency IN ('INR')),
  amount_minor         v2_u64      NOT NULL CHECK (amount_minor > 0),
  -- Our idempotency key at the provider.
  merchant_reference   TEXT        NOT NULL UNIQUE,
  provider_payout_id   TEXT,
  beneficiary_ciphertext BYTEA     NOT NULL,
  failure_code         TEXT,
  created_at           TIMESTAMPTZ NOT NULL,
  updated_at           TIMESTAMPTZ NOT NULL,
  last_reconciled_at   TIMESTAMPTZ,
  UNIQUE (provider, provider_payout_id),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  -- Once the provider has acknowledged the payout, its id is known.
  CHECK (provider_payout_id IS NOT NULL OR state IN ('PAYOUT_PENDING', 'PROVIDER_UNKNOWN', 'PAYOUT_FAILED', 'REQUIRES_REVIEW'))
);

CREATE INDEX v2_payouts_unresolved ON v2_payouts (updated_at)
  WHERE state IN ('PAYOUT_PENDING', 'PROVIDER_SUBMITTED', 'PROVIDER_ACCEPTED', 'PROVIDER_UNKNOWN');

CREATE TABLE v2_payout_events (
  event_id          BIGSERIAL   PRIMARY KEY,
  provider          TEXT        NOT NULL CHECK (provider IN ('rapyd')),
  provider_event_id TEXT        NOT NULL,
  payout_id         UUID        REFERENCES v2_payouts (payout_id),
  provider_status   TEXT        NOT NULL,
  payload_sha256    v2_sha256   NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL,
  UNIQUE (provider, provider_event_id)
);

-- ---------------------------------------------------------------------------
-- Contacts, preferences and verified outcomes
-- ---------------------------------------------------------------------------

CREATE TABLE v2_contacts (
  contact_id     UUID        PRIMARY KEY,
  owner_wallet   v2_address  NOT NULL,
  cluster        v2_cluster  NOT NULL,
  display_name   TEXT        NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
  wallet_address v2_address  NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  deleted_at     TIMESTAMPTZ,
  CHECK (owner_wallet <> wallet_address)
);

CREATE UNIQUE INDEX v2_contacts_owner_address ON v2_contacts (owner_wallet, cluster, wallet_address)
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX v2_contacts_owner_name ON v2_contacts (owner_wallet, cluster, lower(display_name))
  WHERE deleted_at IS NULL;

CREATE TABLE v2_preferences (
  owner_wallet           v2_address  NOT NULL,
  cluster                v2_cluster  NOT NULL,
  preferred_funding_mint v2_address,
  allow_conversion       BOOLEAN     NOT NULL DEFAULT false,
  max_slippage_bps       INTEGER     NOT NULL DEFAULT 50 CHECK (max_slippage_bps BETWEEN 0 AND 300),
  hide_balances          BOOLEAN     NOT NULL DEFAULT false,
  version                INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at             TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (owner_wallet, cluster)
);

-- Written only from a verified receipt; feeds future recommendations.
CREATE TABLE v2_execution_outcomes (
  intent_id            UUID        PRIMARY KEY,
  cluster              v2_cluster  NOT NULL,
  receipt_id           UUID        NOT NULL UNIQUE REFERENCES v2_receipts (receipt_id),
  route                TEXT        NOT NULL CHECK (route IN ('DIRECT', 'JUPITER_V2_EXACT_IN')),
  funding_mint         v2_address  NOT NULL,
  quoted_debit_atomic  v2_u64      NOT NULL,
  actual_debit_atomic  v2_u64      NOT NULL,
  fee_lamports         v2_u64      NOT NULL,
  signed_to_submitted_ms INTEGER   CHECK (signed_to_submitted_ms >= 0),
  signed_to_confirmed_ms INTEGER   CHECK (signed_to_confirmed_ms >= 0),
  signed_to_finalized_ms INTEGER   CHECK (signed_to_finalized_ms >= 0),
  recorded_at          TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster),
  -- Every supported route debits exactly what was quoted.
  CHECK (actual_debit_atomic = quoted_debit_atomic)
);

-- ---------------------------------------------------------------------------
-- Latency instrumentation
-- ---------------------------------------------------------------------------

CREATE TABLE v2_latency_marks (
  intent_id   UUID        NOT NULL,
  cluster     v2_cluster  NOT NULL,
  stage       TEXT        NOT NULL CHECK (stage IN (
                'QUOTE_REQUESTED', 'QUOTE_RETURNED', 'PREPARE_REQUESTED', 'PREPARE_RETURNED',
                'SUBMIT_RECEIVED', 'SIGNED_RECORDED', 'RPC_ACCEPTED', 'CONFIRMED_OBSERVED',
                'RECEIPT_VERIFIED', 'MERCHANT_NOTIFIED', 'FINALIZED_OBSERVED')),
  -- Server clock. Repeated stages keep the first mark.
  at          TIMESTAMPTZ NOT NULL,
  -- RPC endpoint label and route, so measurements can be split honestly.
  rpc_label   TEXT,
  PRIMARY KEY (intent_id, stage),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster)
);

CREATE TABLE v2_client_timings (
  intent_id    UUID        NOT NULL,
  cluster      v2_cluster  NOT NULL,
  metric       TEXT        NOT NULL CHECK (metric IN (
                 'SCAN_TO_REVIEW_MS', 'REVIEW_TO_PAY_TAP_MS', 'WALLET_SIGNING_MS',
                 'SIGNED_TO_SUBMIT_RESPONSE_MS', 'PAY_TAP_TO_RECEIPT_MS', 'MERCHANT_STATUS_RECEIVED_MS')),
  duration_ms  INTEGER     NOT NULL CHECK (duration_ms BETWEEN 0 AND 600000),
  reported_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (intent_id, metric),
  FOREIGN KEY (intent_id, cluster) REFERENCES v2_payment_intents (intent_id, cluster)
);
