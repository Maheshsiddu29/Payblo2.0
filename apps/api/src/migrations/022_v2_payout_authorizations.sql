-- 022_v2_payout_authorizations (M6.2.3). Gated: needs DATABASE_MIGRATIONS_APPROVED; applies after 015.
--
-- Operation-level payout authorization. An aggregate cap (V2_USD_MAX_CUMULATIVE_CENTS) cannot say WHICH payout may move;
-- this does. A payout can leave PAYOUT_PENDING for SUBMITTED (the single-send fence, the only step before the one
-- provider create call) only in the same transaction that consumes an ACTIVE authorization bound to exactly that payout:
--   payout id, obligation, environment, provider, provider beneficiary, currency, maximum amount, the payout's own ACTIVE
--   liquidity reservation, pool, expiry, the authorizing identity and the permitted execution state (PAYOUT_PENDING).
-- An authorization names one payout and is consumed once: it cannot be reused for another operation, and a consumed
-- authorization cannot authorize a second send of the same payout (015 already limits submit_count to 1).
--
-- Enforcement is in the database, not only in code: the BEFORE UPDATE trigger below refuses the PAYOUT_PENDING ->
-- SUBMITTED transition unless a CONSUMED authorization for that payout exists whose binding equals the payout row. Every
-- path that can send (event dispatch, periodic worker, recovery worker, a manual retry, any number of instances) must win
-- that fence first, so none can submit without an authorization.
--
-- Unaffected on purpose: read-only reconciliation (SUBMITTED, PAYOUT_ACCEPTED and RECONCILIATION_REQUIRED are resolved by
-- provider reads, never by a send), webhooks, and reservation handling (nothing here releases a reservation).
--
-- Upgrade safety: one new table, its indexes and triggers, and one extra trigger on v2_usd_payouts that fires only on the
-- PAYOUT_PENDING -> SUBMITTED transition. No existing row changes. Existing PAYOUT_PENDING payouts (hosted: PAY-04, PAY-05,
-- PAY-06) become unsendable until each is individually authorized, which is the point.
-- Rollback (only while no authorization row exists, or after exporting them): DROP TRIGGER v2_usd_payout_needs_authorization
-- ON v2_usd_payouts; DROP FUNCTION v2_require_payout_authorization(); DROP TABLE v2_payout_authorizations;
-- DROP FUNCTION v2_guard_payout_authorization_update().

CREATE TABLE v2_payout_authorizations (
  authorization_id         UUID        PRIMARY KEY,
  payout_id                UUID        NOT NULL REFERENCES v2_usd_payouts (payout_id),
  obligation_id            UUID        NOT NULL REFERENCES v2_settlement_obligations (obligation_id),
  environment              TEXT        NOT NULL CHECK (environment = 'SANDBOX'),
  provider                 TEXT        NOT NULL CHECK (provider = 'rapyd'),
  provider_beneficiary_id  TEXT        NOT NULL CHECK (provider_beneficiary_id ~ '^beneficiary_[0-9a-f]{32}$'),
  currency                 TEXT        NOT NULL CHECK (currency = 'USD'),
  max_amount_cents         v2_u64      NOT NULL CHECK (max_amount_cents > 0 AND max_amount_cents <= 450),
  liquidity_reservation_id UUID        NOT NULL REFERENCES v2_usd_liquidity_reservations (reservation_id),
  pool_id                  TEXT        NOT NULL REFERENCES v2_usd_liquidity_pools (pool_id),
  permitted_state          TEXT        NOT NULL CHECK (permitted_state = 'PAYOUT_PENDING'),
  -- Who authorized it and under which approval (for example "owner" and "M6.2-SANDBOX-APPROVAL B"). Never a secret.
  authorized_by            TEXT        NOT NULL CHECK (authorized_by ~ '^[a-z][a-z0-9:._-]{1,63}$'),
  approval_reference       TEXT        NOT NULL CHECK (length(approval_reference) BETWEEN 1 AND 200),
  state                    TEXT        NOT NULL CHECK (state IN ('ACTIVE', 'CONSUMED', 'REVOKED')),
  created_at               TIMESTAMPTZ NOT NULL,
  expires_at               TIMESTAMPTZ NOT NULL,
  consumed_at              TIMESTAMPTZ NULL,
  revoked_at               TIMESTAMPTZ NULL,
  revoke_reason            TEXT        NULL CHECK (revoke_reason IS NULL OR length(revoke_reason) BETWEEN 1 AND 64),
  -- Short-lived by construction: an authorization is for one supervised operation, not a standing permission.
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours'),
  CHECK ((state = 'CONSUMED') = (consumed_at IS NOT NULL)),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)),
  CHECK (consumed_at IS NULL OR consumed_at < expires_at)
);

-- At most one live (ACTIVE or CONSUMED) authorization per payout: a second one is never needed and never accepted.
CREATE UNIQUE INDEX v2_payout_authorizations_one_live ON v2_payout_authorizations (payout_id) WHERE state IN ('ACTIVE', 'CONSUMED');
CREATE INDEX v2_payout_authorizations_active ON v2_payout_authorizations (expires_at) WHERE state = 'ACTIVE';

CREATE TRIGGER v2_payout_authorization_no_delete BEFORE DELETE ON v2_payout_authorizations
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();

-- The binding never changes; the state moves only ACTIVE -> CONSUMED or ACTIVE -> REVOKED, once.
CREATE FUNCTION v2_guard_payout_authorization_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.authorization_id, NEW.payout_id, NEW.obligation_id, NEW.environment, NEW.provider, NEW.provider_beneficiary_id, NEW.currency,
         NEW.max_amount_cents, NEW.liquidity_reservation_id, NEW.pool_id, NEW.permitted_state, NEW.authorized_by, NEW.approval_reference,
         NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     ROW(OLD.authorization_id, OLD.payout_id, OLD.obligation_id, OLD.environment, OLD.provider, OLD.provider_beneficiary_id, OLD.currency,
         OLD.max_amount_cents, OLD.liquidity_reservation_id, OLD.pool_id, OLD.permitted_state, OLD.authorized_by, OLD.approval_reference,
         OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'v2 payout authorization binding is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'ACTIVE' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'v2 payout authorization % is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_payout_authorization_update BEFORE UPDATE ON v2_payout_authorizations
  FOR EACH ROW EXECUTE FUNCTION v2_guard_payout_authorization_update();

-- The fence: PAYOUT_PENDING -> SUBMITTED needs a CONSUMED authorization whose binding equals this payout, consumed before
-- its expiry, while the payout's own reservation is still ACTIVE. Any other transition is untouched.
CREATE FUNCTION v2_require_payout_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'PAYOUT_PENDING' AND NEW.state = 'SUBMITTED' THEN
    IF NOT EXISTS (
      SELECT 1 FROM v2_payout_authorizations a
        JOIN v2_usd_liquidity_reservations r ON r.reservation_id = a.liquidity_reservation_id
       WHERE a.payout_id = NEW.payout_id AND a.state = 'CONSUMED' AND a.consumed_at < a.expires_at
         AND a.obligation_id = NEW.obligation_id AND a.environment = NEW.environment AND a.provider = NEW.provider
         AND a.provider_beneficiary_id = NEW.provider_beneficiary_id AND a.currency = NEW.currency
         AND NEW.amount_cents <= a.max_amount_cents AND a.liquidity_reservation_id = NEW.liquidity_reservation_id
         AND a.pool_id = NEW.pool_id AND a.permitted_state = OLD.state
         AND r.state = 'ACTIVE' AND r.obligation_id = NEW.obligation_id AND r.amount_cents = NEW.amount_cents) THEN
      RAISE EXCEPTION 'v2 USD payout % has no valid operation-level authorization', NEW.payout_id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER v2_usd_payout_needs_authorization BEFORE UPDATE ON v2_usd_payouts
  FOR EACH ROW EXECUTE FUNCTION v2_require_payout_authorization();
