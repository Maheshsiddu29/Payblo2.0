-- A separate durable fence for the FX confirmation POST. Prior records remain readable.
ALTER TABLE rapyd_payouts
  ADD COLUMN fx_phase TEXT,
  ADD COLUMN fx_baseline JSONB,
  ADD COLUMN fx_terms JSONB,
  ADD CONSTRAINT rapyd_fx_attempt_state CHECK (
    (fx_phase IS NULL AND fx_baseline IS NULL AND fx_terms IS NULL)
    OR (
      fx_phase IS NOT NULL AND fx_baseline IS NOT NULL AND jsonb_typeof(fx_baseline) = 'object'
      AND (fx_terms IS NULL OR jsonb_typeof(fx_terms) = 'object')
      AND (
        (fx_phase = 'CREATING' AND payout_id IS NULL AND fx_terms IS NULL)
        OR (fx_phase = 'AWAITING_CONFIRMATION' AND payout_id IS NOT NULL)
        OR (fx_phase IN ('CONFIRMING', 'ACKNOWLEDGED') AND payout_id IS NOT NULL AND fx_terms IS NOT NULL)
      )
    )
  );
