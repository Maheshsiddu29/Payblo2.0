-- Keep the historical FX phase and proposal ID readable. Only new, authenticated creation
-- acknowledgements can provide frozen proposal evidence when the payout is not yet retrievable.
ALTER TABLE rapyd_payouts ADD COLUMN create_evidence JSONB
  CHECK (create_evidence IS NULL OR jsonb_typeof(create_evidence) = 'object');

-- Existing payload_digest and received_at remain the audit fields for raw evidence and write time.
ALTER TABLE provider_events ADD COLUMN evidence JSONB
  CHECK (evidence IS NULL OR jsonb_typeof(evidence) = 'object');

-- Characterization has its own reference namespace and no order or vault dependency.
CREATE TABLE rapyd_fx_experiments (
  merchant_reference TEXT PRIMARY KEY CHECK (merchant_reference ~ '^d06d2_[0-9a-f]{32}$'),
  request_digest bytes32_hex NOT NULL,
  payout_id TEXT UNIQUE CHECK (payout_id ~ '^payout_[0-9a-f]{32}$'),
  evidence JSONB CHECK (evidence IS NULL OR jsonb_typeof(evidence) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((payout_id IS NULL) = (evidence IS NULL))
);
