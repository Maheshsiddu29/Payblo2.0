-- Stage D economics review and stage E manual approval for Rapyd FX confirmation.
--
-- rapyd_cost_configs   approved operating cost inputs, keyed by their content hash.
--                      A NULL cost is unknown and blocks every review that uses it.
-- quote_fee_splits     the signed fee split into allowances, compensation and premiums.
-- rapyd_economics_reviews  one immutable review of one retrieved payout against the
--                      persisted signed quote. COVERED or REFUSED, never amended.
-- rapyd_confirmation_approvals  the single manual approval of one COVERED review.
--
-- rapyd_payouts.economics_review records which review the CONFIRMING fence consumed.
-- Every row in these tables and the signed quotes are append-only: an UPDATE or DELETE
-- raises. A new review is a new row with a new digest.

CREATE FUNCTION payblo_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TABLE rapyd_cost_configs (
  config_hash         bytes32_hex PRIMARY KEY,
  approval_reference  TEXT        NOT NULL CHECK (approval_reference ~ '^[A-Za-z0-9._:-]{1,100}$'),
  network_usdc        uint256,
  treasury_usdc       uint256,
  expected_loss_bps   uint256     CHECK (expected_loss_bps <= 10000),
  usdc_usd_haircut_bps uint256    CHECK (usdc_usd_haircut_bps < 10000),
  margin_floor_usdc   uint256     CHECK (margin_floor_usdc > 0),
  valid_until         BIGINT      NOT NULL CHECK (valid_until > 0),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE quote_fee_splits (
  quote_digest            bytes32_hex PRIMARY KEY REFERENCES quotes (quote_digest),
  network_allowance_usdc  uint256     NOT NULL,
  treasury_allowance_usdc uint256     NOT NULL,
  base_compensation_usdc  uint256     NOT NULL,
  liquidity_premium_usdc  uint256     NOT NULL,
  risk_premium_usdc       uint256     NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE rapyd_economics_reviews (
  review_digest        bytes32_hex PRIMARY KEY,
  merchant_reference   TEXT        NOT NULL REFERENCES rapyd_payouts (merchant_reference),
  payout_id            TEXT        NOT NULL CHECK (payout_id ~ '^payout_[0-9a-f]{32}$'),
  order_id             bytes32_hex NOT NULL REFERENCES orders (order_id),
  quote_digest         bytes32_hex NOT NULL REFERENCES quotes (quote_digest),
  settler_address      address_hex NOT NULL,
  authorization_digest bytes32_hex NOT NULL,
  terms_digest         bytes32_hex NOT NULL,
  cost_config_hash     bytes32_hex NOT NULL REFERENCES rapyd_cost_configs (config_hash),
  status               TEXT        NOT NULL CHECK (status IN ('COVERED', 'REFUSED')),
  reason               TEXT,
  record               JSONB       NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  reviewed_at          BIGINT      NOT NULL,
  expires_at           BIGINT      NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rapyd_review_outcome CHECK ((status = 'COVERED') = (reason IS NULL)),
  CONSTRAINT rapyd_review_covered_window CHECK (status <> 'COVERED' OR expires_at > reviewed_at)
);

CREATE INDEX rapyd_economics_reviews_payout ON rapyd_economics_reviews (merchant_reference, payout_id);

CREATE TABLE rapyd_confirmation_approvals (
  review_digest   bytes32_hex PRIMARY KEY REFERENCES rapyd_economics_reviews (review_digest),
  approval_digest bytes32_hex NOT NULL UNIQUE,
  approver        address_hex NOT NULL,
  approval_expiry BIGINT      NOT NULL,
  signature       TEXT        NOT NULL CHECK (signature ~ '^0x[0-9a-f]{130}$'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Earlier rows predate the review. NOT VALID applies the rule to every new or changed row only.
ALTER TABLE rapyd_payouts
  ADD COLUMN economics_review bytes32_hex REFERENCES rapyd_economics_reviews (review_digest),
  ADD CONSTRAINT rapyd_confirmation_reviewed
    CHECK (fx_phase IS NULL OR fx_phase NOT IN ('CONFIRMING', 'ACKNOWLEDGED') OR economics_review IS NOT NULL) NOT VALID;

CREATE TRIGGER rapyd_cost_configs_immutable BEFORE UPDATE OR DELETE ON rapyd_cost_configs
  FOR EACH ROW EXECUTE FUNCTION payblo_reject_mutation();
CREATE TRIGGER quote_fee_splits_immutable BEFORE UPDATE OR DELETE ON quote_fee_splits
  FOR EACH ROW EXECUTE FUNCTION payblo_reject_mutation();
CREATE TRIGGER rapyd_economics_reviews_immutable BEFORE UPDATE OR DELETE ON rapyd_economics_reviews
  FOR EACH ROW EXECUTE FUNCTION payblo_reject_mutation();
CREATE TRIGGER rapyd_confirmation_approvals_immutable BEFORE UPDATE OR DELETE ON rapyd_confirmation_approvals
  FOR EACH ROW EXECUTE FUNCTION payblo_reject_mutation();
CREATE TRIGGER quotes_immutable BEFORE UPDATE ON quotes
  FOR EACH ROW EXECUTE FUNCTION payblo_reject_mutation();
