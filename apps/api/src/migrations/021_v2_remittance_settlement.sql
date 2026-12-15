-- 021_v2_remittance_settlement (M6.1-B). Gated; applies after 019 and 020.
--
-- A second, explicitly authorized destination type on the ONE existing settlement path: a sender-owned, provider-verified
-- remittance recipient (020). Nothing after the obligation is new: the same request, intent, quote, D1 submit, finalized
-- receipt, USD reservation, payout row, single-send fence, webhooks, reconciliation and settlement receipt.
--
--   * v2_remittance_quotes: an executable sandbox quote bound to one owned, verified recipient, with a snapshot of the
--     recipient's provider identity, an expiry and single use.
--   * Requests gain purpose REMITTANCE; obligations gain a payee kind. A REMITTANCE_RECIPIENT obligation names the sender,
--     the recipient and the consumed quote, and its immutable terms (015's no-update trigger) freeze the provider
--     beneficiary snapshot at authorization: renaming or revoking the recipient later never changes what was authorized.
--   * Merchant invoices are unchanged: payee kind MERCHANT_BENEFICIARY with merchant and beneficiary, as before.
--
-- Isolation: obligations keep cluster = 'solana-devnet' and environment = 'SANDBOX'; recipients and quotes are devnet-only.
-- Upgrade safety: new table; nullable columns; one CHECK widened; existing obligations default to MERCHANT_BENEFICIARY and
-- already satisfy the payee CHECK. The insert trigger is replaced to accept both payee kinds, each with its own request purpose.
-- Rollback (only while no REMITTANCE obligation exists): restore the trigger function from 015, drop the payee CHECK and
-- columns, SET NOT NULL on merchant_id and beneficiary_id, restore the purpose and operation CHECKs, drop the quotes table.

CREATE TABLE v2_remittance_quotes (
  quote_id                UUID        PRIMARY KEY,
  cluster                 v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  owner_wallet            v2_address  NOT NULL,
  recipient_id            UUID        NOT NULL REFERENCES v2_remittance_recipients (recipient_id),
  -- Snapshot of the recipient's provider identity when quoted: creation refuses if it no longer matches.
  provider_beneficiary_id TEXT        NOT NULL CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  recipient_version       INTEGER     NOT NULL CHECK (recipient_version > 0),
  country                 TEXT        NOT NULL CHECK (country = 'US'),
  currency                TEXT        NOT NULL CHECK (currency = 'USD'),
  delivery_method         TEXT        NOT NULL CHECK (delivery_method = 'us_standard_ach_bank'),
  environment             TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  recipient_minor         v2_u64      NOT NULL CHECK (recipient_minor > 0 AND recipient_minor <= 450),
  collection_atomic       v2_u64      NOT NULL,
  kind                    TEXT        NOT NULL CHECK (kind = 'NOMINAL_USD_1_TO_1_USDC'),
  created_at              TIMESTAMPTZ NOT NULL,
  expires_at              TIMESTAMPTZ NOT NULL,
  consumed_at             TIMESTAMPTZ NULL,
  consumed_request_id     UUID        NULL UNIQUE,
  CHECK (collection_atomic = recipient_minor * 10000),
  CHECK (expires_at > created_at),
  CHECK ((consumed_at IS NULL) = (consumed_request_id IS NULL))
);
CREATE INDEX v2_remittance_quotes_owner ON v2_remittance_quotes (owner_wallet, cluster, created_at DESC);
CREATE TRIGGER v2_remittance_quote_no_delete BEFORE DELETE ON v2_remittance_quotes FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

ALTER TABLE v2_payment_requests DROP CONSTRAINT v2_payment_requests_purpose_check;
ALTER TABLE v2_payment_requests ADD CONSTRAINT v2_payment_requests_purpose_check CHECK (purpose IN ('MERCHANT', 'PERSONAL', 'REMITTANCE'));

ALTER TABLE v2_settlement_obligations ALTER COLUMN merchant_id DROP NOT NULL;
ALTER TABLE v2_settlement_obligations ALTER COLUMN beneficiary_id DROP NOT NULL;
ALTER TABLE v2_settlement_obligations ADD COLUMN payee_kind TEXT NOT NULL DEFAULT 'MERCHANT_BENEFICIARY'
  CHECK (payee_kind IN ('MERCHANT_BENEFICIARY', 'REMITTANCE_RECIPIENT'));
ALTER TABLE v2_settlement_obligations ADD COLUMN sender_wallet v2_address NULL;
ALTER TABLE v2_settlement_obligations ADD COLUMN remittance_recipient_id UUID NULL REFERENCES v2_remittance_recipients (recipient_id);
ALTER TABLE v2_settlement_obligations ADD COLUMN remittance_quote_id UUID NULL UNIQUE REFERENCES v2_remittance_quotes (quote_id);
ALTER TABLE v2_settlement_obligations ADD CONSTRAINT v2_settlement_obligations_one_payee CHECK (
  (payee_kind = 'MERCHANT_BENEFICIARY' AND merchant_id IS NOT NULL AND beneficiary_id IS NOT NULL
     AND sender_wallet IS NULL AND remittance_recipient_id IS NULL AND remittance_quote_id IS NULL) OR
  (payee_kind = 'REMITTANCE_RECIPIENT' AND merchant_id IS NULL AND beneficiary_id IS NULL
     AND sender_wallet IS NOT NULL AND remittance_recipient_id IS NOT NULL AND remittance_quote_id IS NOT NULL));
CREATE INDEX v2_settlement_obligations_sender ON v2_settlement_obligations (sender_wallet, created_at DESC) WHERE sender_wallet IS NOT NULL;

-- The obligation still matches its request exactly; the request's purpose must match the payee kind.
CREATE OR REPLACE FUNCTION v2_check_obligation_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r v2_payment_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM v2_payment_requests WHERE request_id = NEW.request_id;
  IF r.recipient_wallet <> NEW.collection_wallet OR r.mint <> NEW.mint OR r.amount_atomic IS DISTINCT FROM NEW.settlement_atomic
     OR r.price_currency IS DISTINCT FROM 'USD' OR r.price_amount_minor IS DISTINCT FROM NEW.usd_amount_cents
     OR r.purpose <> (CASE NEW.payee_kind WHEN 'REMITTANCE_RECIPIENT' THEN 'REMITTANCE' ELSE 'MERCHANT' END)
     OR r.usage <> 'SINGLE_USE' OR r.amount_mode <> 'FIXED' OR r.state <> 'OPEN' OR r.cluster <> NEW.cluster THEN
    RAISE EXCEPTION 'v2 settlement obligation does not match its payment request' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE v2_idempotency_records DROP CONSTRAINT v2_idempotency_records_operation_check;
ALTER TABLE v2_idempotency_records ADD CONSTRAINT v2_idempotency_records_operation_check CHECK (operation IN (
  'CREATE_REQUEST', 'CANCEL_REQUEST', 'CREATE_INTENT', 'PREPARE', 'SUBMIT', 'CANCEL_INTENT',
  'CREATE_CONTACT', 'RESOLVE_OBSERVED_TRANSFER', 'LEND_REPAY_PREPARE', 'LEND_REPAY_SUBMIT',
  'CREATE_RECIPIENT', 'UPDATE_RECIPIENT', 'REVOKE_RECIPIENT', 'CREATE_REMITTANCE'));
