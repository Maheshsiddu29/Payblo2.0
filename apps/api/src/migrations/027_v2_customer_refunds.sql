-- 027_v2_customer_refunds (Phase I). Gated; applies after 026. LOCAL ONLY until separately approved.
--
-- Customer refund obligations for fiat settlement and remittance, and their on-chain execution attempts.
--
--   * An obligation is created only from an authoritative, terminal settlement outcome: SANDBOX_COMPLETED (unused INR
--     rate-protection / fee allowance: the provider's reconciled debit was below what the customer authorized) or
--     PAYOUT_FAILED with no provider debit (the whole collection). Never while the provider outcome is uncertain.
--   * It is bound to the original finalized collection receipt, its mint, cluster and collection wallet, and to the
--     original payer (the wallet that signed the paying intent). The amount is exact atomic USDC in the convention the
--     customer accepted (basis records it); the sum of a collection's live refunds can never exceed what it received.
--   * Execution is individually authorized (who, under which approval, until when) and leaves one attempt row per
--     signed transaction, recorded before it is sent. A failed or expired attempt returns the obligation to its
--     unresolved state; a refund is FINALIZED only with a finalized attempt whose balance changes were verified.
--   * One obligation per (settlement obligation, reason). No update can change who is paid, from where, or how much.
-- Rollback (only while the table is empty): drop both tables and the functions below.

CREATE TABLE v2_customer_refunds (
  refund_id                  UUID        PRIMARY KEY,
  obligation_id              UUID        NOT NULL REFERENCES v2_settlement_obligations (obligation_id),
  request_id                 UUID        NOT NULL REFERENCES v2_payment_requests (request_id),
  collection_receipt_id      UUID        NOT NULL REFERENCES v2_receipts (receipt_id),
  payout_id                  UUID        NOT NULL REFERENCES v2_usd_payouts (payout_id),
  cluster                    v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  mint                       v2_address  NOT NULL,
  source_wallet              v2_address  NOT NULL,
  source_token_account       v2_address  NOT NULL,
  destination_wallet         v2_address  NOT NULL,
  destination_token_account  v2_address  NOT NULL,
  amount_atomic              v2_u64      NOT NULL CHECK (amount_atomic > 0),
  reason                     TEXT        NOT NULL CHECK (reason IN ('UNUSED_FX_ALLOWANCE', 'PAYOUT_FAILED')),
  -- How the amount was determined (collected atomic, authorized and reconciled cents, convention); never changes.
  basis                      JSONB       NOT NULL,
  basis_sha256               v2_sha256   NOT NULL,
  -- On-chain reference key carried by the refund transfer (a read-only account), so the refund is findable by address.
  reference                  v2_address  NOT NULL UNIQUE,
  state                      TEXT        NOT NULL CHECK (state IN ('OWED', 'AUTHORIZED', 'SUBMITTED', 'FINALIZED')),
  authorized_by              TEXT        NULL CHECK (authorized_by IS NULL OR authorized_by ~ '^[a-z][a-z0-9:._-]{1,63}$'),
  approval_reference         TEXT        NULL CHECK (approval_reference IS NULL OR length(approval_reference) BETWEEN 1 AND 200),
  authorized_at              TIMESTAMPTZ NULL,
  authorization_expires_at   TIMESTAMPTZ NULL,
  finalized_attempt_id       UUID        NULL,
  signature                  v2_signature NULL UNIQUE,
  slot                       v2_u64      NULL,
  finalized_at               TIMESTAMPTZ NULL,
  created_at                 TIMESTAMPTZ NOT NULL,
  updated_at                 TIMESTAMPTZ NOT NULL,
  UNIQUE (obligation_id, reason),
  CHECK (destination_wallet <> source_wallet),
  -- Anything past OWED was individually authorized (an expired authorization may remain on an OWED refund).
  CHECK (state = 'OWED' OR authorized_at IS NOT NULL),
  CHECK (authorized_at IS NULL OR (authorized_by IS NOT NULL AND approval_reference IS NOT NULL AND authorization_expires_at > authorized_at
     AND authorization_expires_at <= authorized_at + INTERVAL '24 hours')),
  CHECK ((state = 'FINALIZED') = (finalized_attempt_id IS NOT NULL AND signature IS NOT NULL AND slot IS NOT NULL AND finalized_at IS NOT NULL))
);
CREATE INDEX v2_customer_refunds_destination ON v2_customer_refunds (destination_wallet, created_at DESC);
CREATE TRIGGER v2_customer_refund_no_delete BEFORE DELETE ON v2_customer_refunds FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

CREATE TABLE v2_customer_refund_attempts (
  attempt_id              UUID         PRIMARY KEY,
  refund_id               UUID         NOT NULL REFERENCES v2_customer_refunds (refund_id),
  signature               v2_signature NOT NULL UNIQUE,
  message_sha256          v2_sha256    NOT NULL,
  last_valid_block_height v2_u64       NOT NULL,
  outcome                 TEXT         NOT NULL CHECK (outcome IN ('PENDING', 'FINALIZED', 'EXPIRED', 'FAILED')),
  slot                    v2_u64       NULL,
  failure_code            TEXT         NULL CHECK (failure_code IS NULL OR length(failure_code) <= 64),
  evidence                JSONB        NULL,
  created_at              TIMESTAMPTZ  NOT NULL,
  resolved_at             TIMESTAMPTZ  NULL,
  CHECK ((outcome = 'PENDING') = (resolved_at IS NULL)),
  CHECK (outcome <> 'FINALIZED' OR (slot IS NOT NULL AND evidence IS NOT NULL))
);
-- At most one transaction in flight per refund: a second is never signed while the first could still land.
CREATE UNIQUE INDEX v2_customer_refund_attempts_one_pending ON v2_customer_refund_attempts (refund_id) WHERE outcome = 'PENDING';
CREATE UNIQUE INDEX v2_customer_refund_attempts_one_final ON v2_customer_refund_attempts (refund_id) WHERE outcome = 'FINALIZED';
CREATE TRIGGER v2_customer_refund_attempt_no_delete BEFORE DELETE ON v2_customer_refund_attempts FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();
ALTER TABLE v2_customer_refunds ADD CONSTRAINT v2_customer_refunds_finalized_attempt
  FOREIGN KEY (finalized_attempt_id) REFERENCES v2_customer_refund_attempts (attempt_id);

-- Insert: bound to the original finalized collection and a terminal payout; never above what the collection received.
CREATE FUNCTION v2_check_customer_refund_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o v2_settlement_obligations%ROWTYPE;
  r v2_receipts%ROWTYPE;
  p v2_usd_payouts%ROWTYPE;
  q v2_payment_requests%ROWTYPE;
  payer TEXT;
  total NUMERIC;
BEGIN
  SELECT * INTO o FROM v2_settlement_obligations WHERE obligation_id = NEW.obligation_id;
  SELECT * INTO r FROM v2_receipts WHERE receipt_id = NEW.collection_receipt_id;
  SELECT * INTO p FROM v2_usd_payouts WHERE payout_id = NEW.payout_id;
  SELECT * INTO q FROM v2_payment_requests WHERE request_id = NEW.request_id;
  SELECT payer_wallet INTO payer FROM v2_payment_intents WHERE intent_id = r.intent_id;
  IF o.request_id <> NEW.request_id OR p.obligation_id <> NEW.obligation_id OR p.collection_receipt_id <> NEW.collection_receipt_id
     OR r.status <> 'ACTIVE' OR r.commitment <> 'finalized' OR q.paid_intent_id IS DISTINCT FROM r.intent_id
     OR r.mint <> NEW.mint OR o.mint <> NEW.mint OR r.cluster <> NEW.cluster OR r.recipient_wallet <> NEW.source_wallet
     OR o.collection_wallet <> NEW.source_wallet OR r.recipient_token_account <> NEW.source_token_account
     OR payer IS DISTINCT FROM NEW.destination_wallet THEN
    RAISE EXCEPTION 'v2 customer refund does not match its collection and payer' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((NEW.reason = 'UNUSED_FX_ALLOWANCE' AND p.state = 'SANDBOX_COMPLETED' AND p.payout_currency = 'INR' AND p.confirmed_debit_cents IS NOT NULL)
       OR (NEW.reason = 'PAYOUT_FAILED' AND p.state = 'PAYOUT_FAILED')) THEN
    RAISE EXCEPTION 'v2 customer refund needs a terminal, reconciled payout' USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(SUM(amount_atomic), 0) INTO total FROM v2_customer_refunds WHERE collection_receipt_id = NEW.collection_receipt_id;
  IF total + NEW.amount_atomic > r.amount_received_atomic THEN
    RAISE EXCEPTION 'v2 customer refunds would exceed the collection' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_customer_refund_insert BEFORE INSERT ON v2_customer_refunds FOR EACH ROW EXECUTE FUNCTION v2_check_customer_refund_insert();

-- Update: identity, amount and basis are immutable; states move OWED -> AUTHORIZED -> SUBMITTED -> FINALIZED, and an
-- unresolved attempt returns SUBMITTED to AUTHORIZED or OWED; FINALIZED is final.
CREATE FUNCTION v2_guard_customer_refund_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF ROW(NEW.refund_id, NEW.obligation_id, NEW.request_id, NEW.collection_receipt_id, NEW.payout_id, NEW.cluster, NEW.mint, NEW.source_wallet,
         NEW.source_token_account, NEW.destination_wallet, NEW.destination_token_account, NEW.amount_atomic, NEW.reason, NEW.basis,
         NEW.basis_sha256, NEW.reference, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.refund_id, OLD.obligation_id, OLD.request_id, OLD.collection_receipt_id, OLD.payout_id, OLD.cluster, OLD.mint, OLD.source_wallet,
         OLD.source_token_account, OLD.destination_wallet, OLD.destination_token_account, OLD.amount_atomic, OLD.reason, OLD.basis,
         OLD.basis_sha256, OLD.reference, OLD.created_at) THEN
    RAISE EXCEPTION 'v2 customer refund terms are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'FINALIZED' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'v2 customer refund is final' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'OWED' THEN ARRAY['AUTHORIZED']
      WHEN 'AUTHORIZED' THEN ARRAY['SUBMITTED', 'OWED']
      WHEN 'SUBMITTED' THEN ARRAY['FINALIZED', 'AUTHORIZED', 'OWED']
      ELSE ARRAY[]::TEXT[]
    END;
    IF NOT (NEW.state = ANY (allowed)) THEN
      RAISE EXCEPTION 'v2 customer refund % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.state = 'FINALIZED' AND NOT EXISTS (SELECT 1 FROM v2_customer_refund_attempts a WHERE a.attempt_id = NEW.finalized_attempt_id
       AND a.refund_id = NEW.refund_id AND a.outcome = 'FINALIZED' AND a.signature = NEW.signature AND a.slot = NEW.slot) THEN
    RAISE EXCEPTION 'v2 customer refund is finalized only by its finalized attempt' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_customer_refund_update BEFORE UPDATE ON v2_customer_refunds FOR EACH ROW EXECUTE FUNCTION v2_guard_customer_refund_update();

-- Attempts: the transaction identity is immutable; an outcome is written once.
CREATE FUNCTION v2_guard_customer_refund_attempt_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.attempt_id, NEW.refund_id, NEW.signature, NEW.message_sha256, NEW.last_valid_block_height, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.attempt_id, OLD.refund_id, OLD.signature, OLD.message_sha256, OLD.last_valid_block_height, OLD.created_at)
     OR (OLD.outcome <> 'PENDING' AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'v2 customer refund attempt is immutable once resolved' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_customer_refund_attempt_update BEFORE UPDATE ON v2_customer_refund_attempts
  FOR EACH ROW EXECUTE FUNCTION v2_guard_customer_refund_attempt_update();
