-- 026_v2_inr_remittance (Phase I INR personal remittance). Gated; applies after 025. LOCAL ONLY until separately approved.
--
-- A second payout currency on the ONE existing settlement path. Nothing after the obligation is new: the same REMITTANCE
-- request, intent, D1 submit, finalized receipt, USD liquidity reservation, payout row, authorization, single-send fence,
-- webhooks, reconciliation and settlement receipt.
--
-- Funding model (established, not assumed): Rapyd Sandbox pays INR from the SAME pinned USD ewallet (sender_currency USD;
-- Rapyd converts). The historical INR Sandbox payout payout_dbc58a3d… debited that ewallet 1.18 USD for INR 100.00. So
-- there is no INR liquidity pool: an INR payout reserves, authorizes and debits USD cents from the existing USD pool.
--
--   * Treasury side stays USD everywhere it already is. amount_cents / usd_amount_cents / reservation cents of an INR
--     payout are the MAXIMUM USD debit the sender authorized (bounded provider debit), never the INR amount.
--   * Payout side: payout_currency ('USD' | 'INR') and payout_minor (INR paise, exact). A USD payout keeps payout_minor NULL.
--   * Executable INR FX is two-phase at the provider: create with confirm_automatically = false (status Confirmation,
--     no debit), compare the provider's rate, sender amount, fee and wallet debit with the frozen bounds, and only then
--     send ONE confirmation (confirm_count <= 1). The debit actually confirmed is written once and the database refuses
--     a debit above the authorized maximum.
--
-- Upgrade safety: new columns are nullable or default to the USD values every existing row already has; CHECKs are
-- widened only by an OR-branch that requires payout_currency = 'INR'; existing USD rows satisfy every new CHECK unchanged.
-- Rollback (only while no INR row exists): drop the added columns and CHECKs, restore 015's guard function, 020/021/023's
-- corridor CHECKs.

-- Recipients and registrations: one more supported corridor (IN / INR / in_ach_bank, individual).
ALTER TABLE v2_remittance_recipients DROP CONSTRAINT v2_remittance_recipients_delivery_method_check;
ALTER TABLE v2_remittance_recipients ADD CONSTRAINT v2_remittance_recipients_delivery_method_check
  CHECK (delivery_method IN ('us_standard_ach_bank', 'in_ach_bank'));
ALTER TABLE v2_remittance_recipients DROP CONSTRAINT v2_remittance_recipients_check2;
ALTER TABLE v2_remittance_recipients ADD CONSTRAINT v2_remittance_recipients_corridor CHECK (
  (country = 'US' AND currency = 'USD' AND delivery_method = 'us_standard_ach_bank') OR
  (country = 'IN' AND currency = 'INR' AND delivery_method = 'in_ach_bank'));

ALTER TABLE v2_beneficiary_registrations DROP CONSTRAINT v2_beneficiary_registrations_country_check;
ALTER TABLE v2_beneficiary_registrations DROP CONSTRAINT v2_beneficiary_registrations_currency_check;
ALTER TABLE v2_beneficiary_registrations DROP CONSTRAINT v2_beneficiary_registrations_delivery_method_check;
ALTER TABLE v2_beneficiary_registrations ADD CONSTRAINT v2_beneficiary_registrations_corridor CHECK (
  (country = 'US' AND currency = 'USD' AND delivery_method = 'us_standard_ach_bank') OR
  (country = 'IN' AND currency = 'INR' AND delivery_method = 'in_ach_bank'));

-- Quotes: an INR quote freezes the provider indication and the debit bounds the sender authorizes.
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_country_check;
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_currency_check;
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_delivery_method_check;
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_recipient_minor_check;
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_kind_check;
ALTER TABLE v2_remittance_quotes DROP CONSTRAINT v2_remittance_quotes_check;
ALTER TABLE v2_remittance_quotes ADD COLUMN usd_debit_max_cents   v2_u64 NULL;
ALTER TABLE v2_remittance_quotes ADD COLUMN usd_conversion_cents  v2_u64 NULL;
ALTER TABLE v2_remittance_quotes ADD COLUMN rate_protection_cents v2_u64 NULL;
ALTER TABLE v2_remittance_quotes ADD COLUMN provider_fee_max_cents v2_u64 NULL;
ALTER TABLE v2_remittance_quotes ADD COLUMN fx_reference_rate     TEXT   NULL CHECK (fx_reference_rate ~ '^[1-9][0-9]{0,19}$');
ALTER TABLE v2_remittance_quotes ADD COLUMN fx_max_move_bps       INTEGER NULL CHECK (fx_max_move_bps BETWEEN 1 AND 500);
ALTER TABLE v2_remittance_quotes ADD COLUMN fx_observed_at        TIMESTAMPTZ NULL;
ALTER TABLE v2_remittance_quotes ADD CONSTRAINT v2_remittance_quotes_shape CHECK (
  (kind = 'NOMINAL_USD_1_TO_1_USDC' AND country = 'US' AND currency = 'USD' AND delivery_method = 'us_standard_ach_bank'
     AND recipient_minor > 0 AND recipient_minor <= 450 AND collection_atomic = recipient_minor * 10000
     AND usd_debit_max_cents IS NULL AND usd_conversion_cents IS NULL AND rate_protection_cents IS NULL AND provider_fee_max_cents IS NULL
     AND fx_reference_rate IS NULL AND fx_max_move_bps IS NULL AND fx_observed_at IS NULL) OR
  (kind = 'INR_FX_BOUNDED_USD_DEBIT' AND country = 'IN' AND currency = 'INR' AND delivery_method = 'in_ach_bank'
     AND recipient_minor >= 100 AND recipient_minor <= 50000
     AND usd_debit_max_cents > 0 AND usd_debit_max_cents <= 450
     AND usd_debit_max_cents = usd_conversion_cents + rate_protection_cents + provider_fee_max_cents
     AND collection_atomic = usd_debit_max_cents * 10000
     AND fx_reference_rate IS NOT NULL AND fx_max_move_bps IS NOT NULL AND fx_observed_at IS NOT NULL));

-- Obligations: the payout currency and exact INR amount are part of what was authorized (015's no-update trigger keeps
-- them immutable). usd_amount_cents stays the USD the sender pays = the maximum treasury debit.
ALTER TABLE v2_settlement_obligations ADD COLUMN payout_currency TEXT NOT NULL DEFAULT 'USD' CHECK (payout_currency IN ('USD', 'INR'));
ALTER TABLE v2_settlement_obligations ADD COLUMN payout_minor v2_u64 NULL;
ALTER TABLE v2_settlement_obligations ADD CONSTRAINT v2_settlement_obligations_payout_currency CHECK (
  (payout_currency = 'USD' AND payout_minor IS NULL) OR
  (payout_currency = 'INR' AND payee_kind = 'REMITTANCE_RECIPIENT' AND payout_minor >= 100 AND payout_minor <= 50000));

-- Payouts.
ALTER TABLE v2_usd_payouts DROP CONSTRAINT v2_usd_payouts_payout_method_check;
ALTER TABLE v2_usd_payouts ADD CONSTRAINT v2_usd_payouts_payout_method_check CHECK (payout_method IN ('us_standard_ach_bank', 'in_ach_bank'));
ALTER TABLE v2_usd_payouts ADD COLUMN payout_currency        TEXT   NOT NULL DEFAULT 'USD' CHECK (payout_currency IN ('USD', 'INR'));
ALTER TABLE v2_usd_payouts ADD COLUMN payout_minor           v2_u64 NULL;
ALTER TABLE v2_usd_payouts ADD COLUMN provider_fee_max_cents v2_u64 NULL;
ALTER TABLE v2_usd_payouts ADD COLUMN fx_reference_rate      TEXT   NULL;
ALTER TABLE v2_usd_payouts ADD COLUMN fx_max_move_bps        INTEGER NULL;
-- Exactly one FX confirmation per payout, ever (as submit_count for the create).
ALTER TABLE v2_usd_payouts ADD COLUMN confirm_count          INTEGER NOT NULL DEFAULT 0 CHECK (confirm_count BETWEEN 0 AND 1);
ALTER TABLE v2_usd_payouts ADD COLUMN confirm_requested_at   TIMESTAMPTZ NULL;
-- The provider economics that were confirmed, and the USD debit they imply. Written once, in the confirmation fence.
ALTER TABLE v2_usd_payouts ADD COLUMN fx_terms               JSONB  NULL;
ALTER TABLE v2_usd_payouts ADD COLUMN confirmed_debit_cents  v2_u64 NULL;
ALTER TABLE v2_usd_payouts ADD CONSTRAINT v2_usd_payouts_currency_shape CHECK (
  (payout_currency = 'USD' AND payout_method = 'us_standard_ach_bank' AND payout_minor IS NULL AND provider_fee_max_cents IS NULL
     AND fx_reference_rate IS NULL AND fx_max_move_bps IS NULL AND confirm_count = 0 AND confirm_requested_at IS NULL
     AND fx_terms IS NULL AND confirmed_debit_cents IS NULL) OR
  (payout_currency = 'INR' AND payout_method = 'in_ach_bank' AND payout_minor >= 100 AND payout_minor <= 50000
     AND provider_fee_max_cents IS NOT NULL AND provider_fee_max_cents < amount_cents
     AND fx_reference_rate ~ '^[1-9][0-9]{0,19}$' AND fx_max_move_bps BETWEEN 1 AND 500));
-- Bounded provider debit, enforced by the database: never confirmed above what the sender authorized.
ALTER TABLE v2_usd_payouts ADD CONSTRAINT v2_usd_payouts_confirmed_debit CHECK (
  (confirm_count = 0 AND confirm_requested_at IS NULL AND fx_terms IS NULL AND confirmed_debit_cents IS NULL) OR
  (confirm_count = 1 AND confirm_requested_at IS NOT NULL AND fx_terms IS NOT NULL
     AND confirmed_debit_cents > 0 AND confirmed_debit_cents <= amount_cents));
-- An INR payout is complete only after its one bounded confirmation.
ALTER TABLE v2_usd_payouts ADD CONSTRAINT v2_usd_payouts_inr_completion CHECK (
  state <> 'SANDBOX_COMPLETED' OR payout_currency = 'USD' OR confirm_count = 1);

-- 015's guard, extended: the INR terms are identity (immutable); the confirmation facts are written once.
CREATE OR REPLACE FUNCTION v2_guard_usd_payout_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF ROW(NEW.payout_id, NEW.obligation_id, NEW.collection_receipt_id, NEW.liquidity_reservation_id, NEW.pool_id, NEW.provider,
         NEW.environment, NEW.payout_method, NEW.merchant_reference, NEW.provider_sender_id, NEW.provider_beneficiary_id,
         NEW.provider_wallet_id, NEW.amount_cents, NEW.currency, NEW.request_body, NEW.request_sha256, NEW.created_at,
         NEW.payout_currency, NEW.payout_minor, NEW.provider_fee_max_cents, NEW.fx_reference_rate, NEW.fx_max_move_bps)
     IS DISTINCT FROM
     ROW(OLD.payout_id, OLD.obligation_id, OLD.collection_receipt_id, OLD.liquidity_reservation_id, OLD.pool_id, OLD.provider,
         OLD.environment, OLD.payout_method, OLD.merchant_reference, OLD.provider_sender_id, OLD.provider_beneficiary_id,
         OLD.provider_wallet_id, OLD.amount_cents, OLD.currency, OLD.request_body, OLD.request_sha256, OLD.created_at,
         OLD.payout_currency, OLD.payout_minor, OLD.provider_fee_max_cents, OLD.fx_reference_rate, OLD.fx_max_move_bps) THEN
    RAISE EXCEPTION 'v2 USD payout identity and request are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.provider_payout_id IS NOT NULL AND NEW.provider_payout_id IS DISTINCT FROM OLD.provider_payout_id)
     OR NEW.submit_count < OLD.submit_count
     OR NEW.confirm_count < OLD.confirm_count
     OR (OLD.first_submitted_at IS NOT NULL AND NEW.first_submitted_at IS DISTINCT FROM OLD.first_submitted_at)
     OR (OLD.completion_requested_at IS NOT NULL AND NEW.completion_requested_at IS DISTINCT FROM OLD.completion_requested_at)
     OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at)
     OR (OLD.confirm_requested_at IS NOT NULL AND NEW.confirm_requested_at IS DISTINCT FROM OLD.confirm_requested_at)
     OR (OLD.fx_terms IS NOT NULL AND NEW.fx_terms IS DISTINCT FROM OLD.fx_terms)
     OR (OLD.confirmed_debit_cents IS NOT NULL AND NEW.confirmed_debit_cents IS DISTINCT FROM OLD.confirmed_debit_cents) THEN
    RAISE EXCEPTION 'v2 USD payout facts are written once' USING ERRCODE = 'check_violation';
  END IF;
  -- The FX confirmation is sent only for a payout the provider accepted and that is not already completed or failed.
  IF NEW.confirm_count > OLD.confirm_count AND OLD.state <> 'PAYOUT_ACCEPTED' THEN
    RAISE EXCEPTION 'v2 INR payout confirmation needs PAYOUT_ACCEPTED, not %', OLD.state USING ERRCODE = 'check_violation';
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

-- Settlement receipts: an INR receipt also states the exact INR delivered and the USD actually debited.
ALTER TABLE v2_settlement_receipts ADD COLUMN payout_currency TEXT NOT NULL DEFAULT 'USD' CHECK (payout_currency IN ('USD', 'INR'));
ALTER TABLE v2_settlement_receipts ADD COLUMN payout_minor v2_u64 NULL;
ALTER TABLE v2_settlement_receipts ADD COLUMN usd_debit_cents v2_u64 NULL;
ALTER TABLE v2_settlement_receipts ADD CONSTRAINT v2_settlement_receipts_currency_shape CHECK (
  (payout_currency = 'USD' AND payout_minor IS NULL AND usd_debit_cents IS NULL) OR
  (payout_currency = 'INR' AND payout_minor > 0 AND usd_debit_cents > 0 AND usd_debit_cents <= amount_cents));

-- The INR confirmation is a recorded settlement stage, written in the same transaction as its fence.
ALTER TABLE v2_settlement_marks DROP CONSTRAINT v2_settlement_marks_stage_check;
ALTER TABLE v2_settlement_marks ADD CONSTRAINT v2_settlement_marks_stage_check CHECK (stage IN (
  'COLLECTION_FINALIZED_OBSERVED', 'PAYOUT_RECORDED', 'PAYOUT_CREATE_SENT', 'PAYOUT_ACCEPTED_OBSERVED', 'SANDBOX_COMPLETION_REQUESTED',
  'SANDBOX_COMPLETION_OBSERVED', 'PAYOUT_FAILED_OBSERVED', 'MERCHANT_PAYOUT_NOTIFIED', 'INR_FX_CONFIRMATION_SENT'));
