-- 020_v2_remittance_recipients (M6.3). Gated: needs DATABASE_MIGRATIONS_APPROVED; applies after 019.
--
-- Sender-owned remittance recipients, persistent across devices and owned by the authenticated wallet on one cluster.
-- Qualifies (and narrows) the P0 PROPOSED-019 draft:
--   * Data minimisation: Payblo never stores bank account or routing numbers. They are sent once to the payout
--     provider, which returns its own beneficiary reference; Payblo keeps that reference, the last four digits and the
--     holder's display name. No encryption key is needed because no raw banking detail is retained.
--   * The payout engine stays pinned to the operator-verified merchant beneficiary (015). Paying a sender-owned
--     recipient needs its own approved design; this migration does not touch obligations, requests or payouts, so
--     no existing payment history or invariant changes.
--   * Sandbox and devnet only, as 015: a mainnet session can never hold a recipient here.
--
-- Retention and deletion: a recipient is never physically deleted (remittance history may name it). Revoking it stops
-- every new use at once; erasing it also replaces the display name and last four digits with fixed placeholders.
-- The provider-side beneficiary is removed by the operator at the provider (not automated here).
--
-- Upgrade safety: one new table, its indexes and triggers; nothing existing is altered.
-- Rollback: DROP TABLE v2_remittance_recipients (no other table references it).

CREATE TABLE v2_remittance_recipients (
  recipient_id            UUID        PRIMARY KEY,
  cluster                 v2_cluster  NOT NULL CHECK (cluster = 'solana-devnet'),
  owner_wallet            v2_address  NOT NULL,
  country                 TEXT        NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  currency                TEXT        NOT NULL CHECK (currency IN ('USD', 'INR')),
  delivery_method         TEXT        NOT NULL CHECK (delivery_method IN ('us_standard_ach_bank')),
  provider                TEXT        NOT NULL CHECK (provider = 'rapyd'),
  environment             TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  provider_beneficiary_id TEXT        NULL CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  display_name            TEXT        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  account_last4           TEXT        NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$' OR account_last4 = '----'),
  verification_state      TEXT        NOT NULL CHECK (verification_state IN ('VERIFIED', 'REJECTED')),
  verified_at             TIMESTAMPTZ NULL,
  revoked_at              TIMESTAMPTZ NULL,
  erased_at               TIMESTAMPTZ NULL,
  version                 INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at              TIMESTAMPTZ NOT NULL,
  updated_at              TIMESTAMPTZ NOT NULL,
  CHECK ((verification_state = 'VERIFIED') = (provider_beneficiary_id IS NOT NULL AND verified_at IS NOT NULL)),
  CHECK (erased_at IS NULL OR (revoked_at IS NOT NULL AND display_name = 'Removed recipient' AND account_last4 = '----')),
  CHECK (country = 'US' AND currency = 'USD' AND delivery_method = 'us_standard_ach_bank')
);

-- One live saved recipient per provider beneficiary per owner; any number of revoked ones.
CREATE UNIQUE INDEX v2_remittance_recipients_live ON v2_remittance_recipients (owner_wallet, cluster, provider_beneficiary_id)
  WHERE revoked_at IS NULL AND provider_beneficiary_id IS NOT NULL;
CREATE INDEX v2_remittance_recipients_owner ON v2_remittance_recipients (owner_wallet, cluster, created_at DESC);

CREATE TRIGGER v2_remittance_recipient_no_delete BEFORE DELETE ON v2_remittance_recipients
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- Identity, owner, corridor and provider reference never change after creation (a different bank account is a new
-- recipient), and a revoked recipient is never restored.
CREATE FUNCTION v2_remittance_recipient_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.recipient_id <> OLD.recipient_id OR NEW.cluster <> OLD.cluster OR NEW.owner_wallet <> OLD.owner_wallet
     OR NEW.country <> OLD.country OR NEW.currency <> OLD.currency OR NEW.delivery_method <> OLD.delivery_method
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.environment IS DISTINCT FROM OLD.environment
     OR NEW.provider_beneficiary_id IS DISTINCT FROM OLD.provider_beneficiary_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'v2_remittance_recipients identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'a revoked recipient cannot be restored' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER v2_remittance_recipient_guard BEFORE UPDATE ON v2_remittance_recipients
  FOR EACH ROW EXECUTE FUNCTION v2_remittance_recipient_guard();
