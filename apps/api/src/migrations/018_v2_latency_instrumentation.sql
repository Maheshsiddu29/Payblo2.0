-- Payblo 2.0 latency instrumentation: makes v2_latency_marks able to say how
-- trustworthy each mark is. docs/v2/PERFORMANCE.md explains the measurements.
--
-- Numbered 018: 016 is the unreleased lending migration and 017 the payment
-- codes. This file is independent of both. It touches only v2_latency_marks,
-- which neither of them changes, and never redefines the CHECK constraints
-- that 016 rewrites (v2_execution_outcomes.route, v2_idempotency_records.operation).
--
-- Additive: new nullable or defaulted columns and a wider stage list. The
-- table was never written before this migration, but the defaults keep the
-- ALTER valid on a table that has rows.
--
-- What a mark now records:
--   quality      OBSERVED     the server saw the event at `at`;
--                UPPER_BOUND  the event happened no later than `at`, but was not
--                             seen on its own (for example, confirmation first
--                             seen together with finality);
--                ESTIMATED    `at` comes from the chain, not from Payblo
--                             (block time: whole seconds, validator-estimated).
--   source       SERVER (Payblo's clock) or CHAIN.
--   process_id   the API process that took the reading, and monotonic_ns its
--                monotonic clock (process.hrtime). A duration between two marks
--                is monotonic only when both carry the same process_id;
--                otherwise it is a wall-clock difference and is labelled so.
--   detail       non-sensitive facts only: commitment first seen, RPC endpoint
--                labels, poll interval, slot, status version. Never wallet
--                addresses, signatures, tokens or keys.
--
-- Deployed environments apply this file only when DATABASE_MIGRATIONS_APPROVED
-- names it. Scratch test databases apply it automatically.

ALTER TABLE v2_latency_marks
  ADD COLUMN quality TEXT NOT NULL DEFAULT 'OBSERVED' CHECK (quality IN ('OBSERVED', 'UPPER_BOUND', 'ESTIMATED')),
  ADD COLUMN source TEXT NOT NULL DEFAULT 'SERVER' CHECK (source IN ('SERVER', 'CHAIN')),
  ADD COLUMN process_id UUID,
  ADD COLUMN monotonic_ns BIGINT CHECK (monotonic_ns >= 0),
  ADD COLUMN prepared_transaction_id UUID,
  ADD COLUMN detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object');

-- Writers must state quality and source explicitly from now on.
ALTER TABLE v2_latency_marks ALTER COLUMN quality DROP DEFAULT, ALTER COLUMN source DROP DEFAULT;

ALTER TABLE v2_latency_marks
  -- A monotonic reading is meaningless without the process that took it.
  ADD CONSTRAINT v2_latency_marks_monotonic_pair CHECK ((process_id IS NULL) = (monotonic_ns IS NULL)),
  -- Chain-sourced marks are estimates and carry no Payblo clock reading; server marks always do.
  ADD CONSTRAINT v2_latency_marks_source_rules CHECK (
    (source = 'CHAIN' AND quality = 'ESTIMATED' AND process_id IS NULL)
    OR (source = 'SERVER' AND quality IN ('OBSERVED', 'UPPER_BOUND') AND process_id IS NOT NULL)),
  ADD CONSTRAINT v2_latency_marks_attempt_fk FOREIGN KEY (prepared_transaction_id, cluster)
    REFERENCES v2_transactions (prepared_transaction_id, cluster);

ALTER TABLE v2_latency_marks DROP CONSTRAINT v2_latency_marks_stage_check;
ALTER TABLE v2_latency_marks ADD CONSTRAINT v2_latency_marks_stage_check CHECK (stage IN (
  'QUOTE_REQUESTED', 'QUOTE_RETURNED', 'PREPARE_REQUESTED', 'PREPARE_RETURNED',
  'SUBMIT_RECEIVED', 'SIGNED_RECORDED', 'BROADCAST_STARTED', 'RPC_ACCEPTED', 'LANDED_ESTIMATED',
  'CONFIRMED_OBSERVED', 'RECEIPT_VERIFIED', 'MERCHANT_NOTIFIED', 'FINALIZED_OBSERVED'));

-- Marks are evidence: never changed or deleted once written (the first mark per stage wins).
CREATE FUNCTION v2_forbid_latency_mark_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'v2 latency marks are append-only' USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER v2_latency_mark_no_update BEFORE UPDATE ON v2_latency_marks
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_latency_mark_update();
CREATE TRIGGER v2_latency_mark_no_delete BEFORE DELETE ON v2_latency_marks
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();
