-- 024_v2_price_protection (M6.2.5). Gated: needs DATABASE_MIGRATIONS_APPROVED; applies after 014.
--
-- Execution price protection stored with each conversion quote: the evaluation the customer saw (references with their
-- observation times, expected and guaranteed-minimum outputs, adverse deviations, fees, policy version and decision),
-- its digest, and, when the decision required it, the customer's explicit acceptance recorded once at prepare.
-- Prepare refuses a conversion quote without a stored ELIGIBLE decision, or an ACCEPTANCE_REQUIRED one without the
-- matching acceptance, so what is executed is exactly what was evaluated and authorized (prepare already binds the
-- input amount and minimum output to the stored provider build).
--
-- Upgrade safety: nullable columns on v2_funding_quotes (existing rows: no protection, i.e. pre-M6.2.5 quotes; quotes
-- expire within seconds, so none is preparable after the upgrade) and a guard trigger. No row changes.
-- Rollback: DROP TRIGGER v2_funding_quote_price_protection ON v2_funding_quotes; DROP FUNCTION
-- v2_guard_funding_quote_price_protection(); ALTER TABLE v2_funding_quotes DROP COLUMN price_protection, DROP COLUMN
-- price_protection_decision, DROP COLUMN price_protection_sha256, DROP COLUMN price_deviation_accepted_at,
-- DROP COLUMN price_deviation_accepted_bps.

ALTER TABLE v2_funding_quotes
  ADD COLUMN price_protection JSONB NULL,
  ADD COLUMN price_protection_decision TEXT NULL
    CHECK (price_protection_decision IN ('ELIGIBLE', 'ACCEPTANCE_REQUIRED', 'REJECTED', 'REQUOTE_REQUIRED')),
  ADD COLUMN price_protection_sha256 v2_sha256 NULL,
  ADD COLUMN price_deviation_accepted_at TIMESTAMPTZ NULL,
  ADD COLUMN price_deviation_accepted_bps INTEGER NULL,
  ADD CONSTRAINT v2_funding_quotes_price_protection_complete CHECK (
    (price_protection IS NULL) = (price_protection_decision IS NULL) AND (price_protection IS NULL) = (price_protection_sha256 IS NULL)),
  ADD CONSTRAINT v2_funding_quotes_price_acceptance CHECK (
    (price_deviation_accepted_at IS NULL) = (price_deviation_accepted_bps IS NULL)
    AND (price_deviation_accepted_at IS NULL OR price_protection_decision = 'ACCEPTANCE_REQUIRED'));

-- The evaluation is written with the quote and never changed; an acceptance is written once.
CREATE FUNCTION v2_guard_funding_quote_price_protection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.price_protection IS DISTINCT FROM OLD.price_protection OR NEW.price_protection_decision IS DISTINCT FROM OLD.price_protection_decision
     OR NEW.price_protection_sha256 IS DISTINCT FROM OLD.price_protection_sha256 THEN
    RAISE EXCEPTION 'v2 funding quote price protection is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.price_deviation_accepted_at IS NOT NULL AND (NEW.price_deviation_accepted_at IS DISTINCT FROM OLD.price_deviation_accepted_at
     OR NEW.price_deviation_accepted_bps IS DISTINCT FROM OLD.price_deviation_accepted_bps) THEN
    RAISE EXCEPTION 'a price deviation acceptance is written once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER v2_funding_quote_price_protection BEFORE UPDATE ON v2_funding_quotes
  FOR EACH ROW EXECUTE FUNCTION v2_guard_funding_quote_price_protection();
