-- 025_v2_merchant_wallet_access (M6.7 §D). Gated: needs DATABASE_MIGRATIONS_APPROVED; applies after 015.
--
-- Wallet-based merchant sign-in, replacing manual entry of the operator-issued access token in the user-facing workflow.
--
--   v2_merchant_wallet_links        an explicit, operator-created association of one Solana wallet with one merchant.
--                                   Connecting a wallet never creates one: without an ACTIVE link a wallet gets no merchant
--                                   access, whatever it signs. One ACTIVE merchant per (cluster, wallet); a merchant may
--                                   have several wallets. ACTIVE -> REVOKED is the only change allowed.
--   v2_merchant_wallet_challenges   single-use, expiring sign-in challenges for merchant access only. Separate from
--                                   v2_wallet_challenges (personal sign-in) and carrying a different statement, so a
--                                   personal sign-in signature can never be presented as merchant access, nor the reverse.
--   v2_merchant_sessions            gains the wallet path: a session is opened EITHER by an access token (unchanged) OR by
--                                   a consumed merchant challenge under an ACTIVE link (exactly one, enforced by CHECK).
--                                   Revoking a link ends its sessions (merchant-auth.ts, in one transaction) and
--                                   authentication re-checks the link on every request.
--
-- Upgrade safety: two new tables; v2_merchant_sessions.token_id becomes nullable and three nullable columns are added.
-- No existing row changes: every existing session keeps its token_id and satisfies the new CHECK as an access-token
-- session. Existing merchants, tokens, beneficiaries, invoices, obligations and payouts are not touched.
-- An earlier binary on this schema still works: it inserts token sessions with token_id set (valid under the CHECK) and
-- reads only columns that still exist.
-- Rollback (only after exporting wallet sessions and links; rehearsed: evidence/m6.7/migration/rehearsal-025.json):
--   DELETE FROM v2_merchant_sessions WHERE wallet_link_id IS NOT NULL;
--   ALTER TABLE v2_merchant_sessions DROP CONSTRAINT v2_merchant_sessions_one_access_path, DROP CONSTRAINT v2_merchant_sessions_wallet_link_fk,
--     DROP COLUMN wallet_challenge_id, DROP COLUMN wallet_link_id, DROP COLUMN wallet_address,
--     ALTER COLUMN token_id SET NOT NULL, DROP CONSTRAINT v2_merchant_sessions_revoke_reason_check,
--     ADD CONSTRAINT v2_merchant_sessions_revoke_reason_check CHECK (revoke_reason IN ('SIGN_OUT', 'TOKEN_REVOKED', 'OPERATOR'));
--   DROP TABLE v2_merchant_wallet_challenges; DROP TABLE v2_merchant_wallet_links;
--   DROP FUNCTION v2_guard_merchant_wallet_link_update();  -- v2_forbid_delete (015) stays

CREATE TABLE v2_merchant_wallet_links (
  link_id         UUID        PRIMARY KEY,
  merchant_id     UUID        NOT NULL,
  cluster         v2_cluster  NOT NULL,
  wallet_address  TEXT        NOT NULL CHECK (wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  state           TEXT        NOT NULL CHECK (state IN ('ACTIVE', 'REVOKED')),
  -- Who created the association and under which approval (for example "operator" and "M6.7 owner approval"). Never a secret.
  linked_by       TEXT        NOT NULL CHECK (linked_by ~ '^[a-z][a-z0-9:._-]{1,63}$'),
  approval_reference TEXT     NOT NULL CHECK (length(approval_reference) BETWEEN 1 AND 200),
  created_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  revoke_reason   TEXT CHECK (revoke_reason IN ('OPERATOR', 'SECURITY', 'WALLET_LOST', 'MERCHANT_REQUEST')),
  UNIQUE (link_id, merchant_id),
  FOREIGN KEY (merchant_id, cluster) REFERENCES v2_merchants (merchant_id, cluster),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

-- A wallet opens at most one merchant at a time.
CREATE UNIQUE INDEX v2_merchant_wallet_links_one_active ON v2_merchant_wallet_links (cluster, wallet_address) WHERE state = 'ACTIVE';
CREATE INDEX v2_merchant_wallet_links_merchant ON v2_merchant_wallet_links (merchant_id);

-- Links are append-only apart from revocation: identity, wallet and provenance never change; REVOKED is final.
CREATE FUNCTION v2_guard_merchant_wallet_link_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.link_id, NEW.merchant_id, NEW.cluster, NEW.wallet_address, NEW.linked_by, NEW.approval_reference, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.link_id, OLD.merchant_id, OLD.cluster, OLD.wallet_address, OLD.linked_by, OLD.approval_reference, OLD.created_at) THEN
    RAISE EXCEPTION 'merchant wallet link identity is immutable';
  END IF;
  IF OLD.state = 'REVOKED' THEN
    RAISE EXCEPTION 'a revoked merchant wallet link cannot change';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER v2_merchant_wallet_link_immutable BEFORE UPDATE ON v2_merchant_wallet_links
  FOR EACH ROW EXECUTE FUNCTION v2_guard_merchant_wallet_link_update();
CREATE TRIGGER v2_merchant_wallet_link_no_delete BEFORE DELETE ON v2_merchant_wallet_links
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

CREATE TABLE v2_merchant_wallet_challenges (
  challenge_id    UUID        PRIMARY KEY,
  cluster         v2_cluster  NOT NULL,
  wallet_address  TEXT        NOT NULL CHECK (wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  nonce           TEXT        NOT NULL UNIQUE CHECK (nonce ~ '^[0-9a-f]{32,64}$'),
  domain          TEXT        NOT NULL,
  -- The exact text issued; the signature is verified against these stored bytes, never against client text.
  message         TEXT        NOT NULL CHECK (length(message) BETWEEN 1 AND 2048),
  issued_at       TIMESTAMPTZ NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  consumed_at     TIMESTAMPTZ,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + INTERVAL '10 minutes')
);

CREATE INDEX v2_merchant_wallet_challenges_expiry ON v2_merchant_wallet_challenges (expires_at) WHERE consumed_at IS NULL;

ALTER TABLE v2_merchant_sessions
  ALTER COLUMN token_id DROP NOT NULL,
  ADD COLUMN wallet_link_id      UUID,
  ADD COLUMN wallet_address      TEXT CHECK (wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  -- One session per consumed challenge: a signature opens at most one session, ever.
  ADD COLUMN wallet_challenge_id UUID UNIQUE REFERENCES v2_merchant_wallet_challenges (challenge_id),
  ADD CONSTRAINT v2_merchant_sessions_wallet_link_fk FOREIGN KEY (wallet_link_id, merchant_id)
    REFERENCES v2_merchant_wallet_links (link_id, merchant_id),
  ADD CONSTRAINT v2_merchant_sessions_one_access_path CHECK (
    (token_id IS NOT NULL AND wallet_link_id IS NULL AND wallet_address IS NULL AND wallet_challenge_id IS NULL) OR
    (token_id IS NULL AND wallet_link_id IS NOT NULL AND wallet_address IS NOT NULL AND wallet_challenge_id IS NOT NULL));

ALTER TABLE v2_merchant_sessions DROP CONSTRAINT v2_merchant_sessions_revoke_reason_check,
  ADD CONSTRAINT v2_merchant_sessions_revoke_reason_check
    CHECK (revoke_reason IN ('SIGN_OUT', 'TOKEN_REVOKED', 'OPERATOR', 'LINK_REVOKED'));

CREATE INDEX v2_merchant_sessions_wallet_link ON v2_merchant_sessions (wallet_link_id) WHERE revoked_at IS NULL;
