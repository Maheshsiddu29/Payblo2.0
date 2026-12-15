-- Payblo 2.0 borrow-to-spend through Jupiter Lend (route JUPITER_LEND_BORROW).
--
-- Additive and gated: deployed environments apply it only when
-- DATABASE_MIGRATIONS_APPROVED names it. Lending also stays off at runtime
-- unless V2_LENDING=enabled, which must not be set before an authorised
-- mainnet qualification.
--
--   * Quotes may carry the borrow route, priced through Jupiter Lend's
--     operate-instructions API. A borrow option is customer-paid (014 already
--     limits Payblo's fee payer to direct payments).
--   * v2_lend_positions records a position Payblo opened or reused, with the
--     collateral and debt read back from the protocol after finality.
--   * v2_lend_operations records repayment-and-withdrawal transactions, append-only.
--   * Idempotency records accept the two repayment operations.

ALTER TABLE v2_funding_quotes DROP CONSTRAINT v2_funding_quotes_route_check;
ALTER TABLE v2_funding_quotes ADD CONSTRAINT v2_funding_quotes_route_check
  CHECK (route IN ('DIRECT', 'JUPITER_V2_EXACT_IN', 'JUPITER_LEND_BORROW'));
ALTER TABLE v2_funding_quotes DROP CONSTRAINT v2_funding_quotes_provider_api_check;
ALTER TABLE v2_funding_quotes ADD CONSTRAINT v2_funding_quotes_provider_api_check
  CHECK (provider_api IN ('swap/v2/build', 'lend/v1/borrow/operate-instructions'));
-- A borrow option names its provider, its API and its terms, and is never Payblo-paid.
ALTER TABLE v2_funding_quotes ADD CONSTRAINT v2_funding_quotes_borrow_terms
  CHECK (route <> 'JUPITER_LEND_BORROW' OR availability = 'UNAVAILABLE' OR
         (provider = 'jupiter' AND provider_api = 'lend/v1/borrow/operate-instructions' AND fee_payer = 'CUSTOMER'
          AND provider_response ? 'terms' AND debit_mint <> settlement_mint));

ALTER TABLE v2_execution_outcomes DROP CONSTRAINT v2_execution_outcomes_route_check;
ALTER TABLE v2_execution_outcomes ADD CONSTRAINT v2_execution_outcomes_route_check
  CHECK (route IN ('DIRECT', 'JUPITER_V2_EXACT_IN', 'JUPITER_LEND_BORROW'));

ALTER TABLE v2_idempotency_records DROP CONSTRAINT v2_idempotency_records_operation_check;
ALTER TABLE v2_idempotency_records ADD CONSTRAINT v2_idempotency_records_operation_check CHECK (operation IN (
  'CREATE_REQUEST', 'CANCEL_REQUEST', 'CREATE_INTENT', 'PREPARE', 'SUBMIT', 'CANCEL_INTENT',
  'CREATE_CONTACT', 'RESOLVE_OBSERVED_TRANSFER', 'LEND_REPAY_PREPARE', 'LEND_REPAY_SUBMIT'));

CREATE TABLE v2_lend_positions (
  position_id              INTEGER     NOT NULL CHECK (position_id > 0),
  vault_id                 INTEGER     NOT NULL CHECK (vault_id > 0),
  cluster                  v2_cluster  NOT NULL,
  owner_wallet             v2_address  NOT NULL,
  -- The attempt that opened the position, or the first one that reused it.
  first_attempt_id         UUID        NOT NULL,
  state                    TEXT        NOT NULL CHECK (state IN ('OPEN', 'REPAID')),
  verified_collateral_atomic v2_u64,
  verified_debt_atomic     v2_u64,
  verified_at              TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL,
  updated_at               TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (vault_id, position_id, cluster),
  FOREIGN KEY (first_attempt_id, cluster) REFERENCES v2_transactions (prepared_transaction_id, cluster),
  CHECK ((verified_at IS NULL) = (verified_collateral_atomic IS NULL)),
  CHECK ((verified_at IS NULL) = (verified_debt_atomic IS NULL))
);

CREATE INDEX v2_lend_positions_owner ON v2_lend_positions (owner_wallet, cluster);

CREATE TABLE v2_lend_operations (
  operation_id     UUID         PRIMARY KEY,
  vault_id         INTEGER      NOT NULL,
  position_id      INTEGER      NOT NULL,
  cluster          v2_cluster   NOT NULL,
  owner_wallet     v2_address   NOT NULL,
  kind             TEXT         NOT NULL CHECK (kind IN ('REPAY_AND_WITHDRAW')),
  message_bytes    BYTEA        NOT NULL CHECK (octet_length(message_bytes) BETWEEN 1 AND 1232),
  message_sha256   v2_sha256    NOT NULL UNIQUE,
  lookup_tables    JSONB        NOT NULL DEFAULT '{}',
  last_valid_block_height v2_u64 NOT NULL,
  -- Exact amounts the message encodes: debt repaid (USDC atomic, or the protocol's repay-all sentinel) and collateral withdrawn.
  repay_atomic     TEXT         NOT NULL,
  withdraw_atomic  TEXT         NOT NULL,
  state            TEXT         NOT NULL CHECK (state IN ('PREPARED', 'SUBMITTED', 'CONFIRMED', 'FINALIZED', 'FAILED', 'EXPIRED')),
  signature        v2_signature UNIQUE,
  signed_bytes     BYTEA,
  created_at       TIMESTAMPTZ  NOT NULL,
  updated_at       TIMESTAMPTZ  NOT NULL,
  FOREIGN KEY (vault_id, position_id, cluster) REFERENCES v2_lend_positions (vault_id, position_id, cluster),
  CHECK ((signature IS NULL) = (signed_bytes IS NULL)),
  CHECK (state = 'PREPARED' OR state = 'EXPIRED' OR signature IS NOT NULL)
);

CREATE TRIGGER v2_lend_operation_no_delete BEFORE DELETE ON v2_lend_operations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();
