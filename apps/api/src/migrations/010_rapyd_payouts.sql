-- One Rapyd POST per authorized merchant reference, even across worker restarts.
-- A NULL payout ID is an unresolved submission and is checked by reference.
CREATE TABLE rapyd_payouts (
  merchant_reference TEXT PRIMARY KEY CHECK (merchant_reference ~ '^pb_[0-9a-f]{37}$'),
  request_digest bytes32_hex NOT NULL,
  provider_ref_hash bytes32_hex NOT NULL UNIQUE,
  payout_id TEXT UNIQUE CHECK (payout_id ~ '^payout_[0-9a-f]{32}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
