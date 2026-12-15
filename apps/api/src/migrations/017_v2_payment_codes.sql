-- Payblo 2.0 six-digit payment codes. docs/v2/PAYMENT_CODES.md explains the design.
--
-- Numbered 017 because 016 belongs to the lending feature (016_v2_lending.sql,
-- unreleased). The two are independent: this file references only 014
-- objects, never redefines a CHECK constraint that 016 rewrites
-- (v2_execution_outcomes.route, v2_idempotency_records.operation), and the
-- migration runner applies whichever is present and approved in name order.
--
-- Additive: one new table. No 014 or 015 table, row, trigger or constraint
-- changes. Requests created before this migration simply have no code.
--
-- Rules enforced here rather than trusted to application code:
--   * A code is six ASCII digits.
--   * One code per request, ever.
--   * At most one holder per code until that holder is retired, and a holder
--     can be retired only after its quarantine (24 hours past its request's
--     expiry). So a code is never held by two requests at once, and a stale
--     code typed by a customer cannot reach a newer request for a day.
--   * Rows are never deleted and their facts never change; only retired_at is
--     set, once.
--
-- Deployed environments apply this file only when DATABASE_MIGRATIONS_APPROVED
-- names it. Scratch test databases apply it automatically.

CREATE TABLE v2_payment_codes (
  code_id        UUID        PRIMARY KEY,
  code           TEXT        NOT NULL CHECK (code ~ '^[0-9]{6}$'),
  request_id     UUID        NOT NULL UNIQUE,
  cluster        v2_cluster  NOT NULL,
  issued_at      TIMESTAMPTZ NOT NULL,
  -- Equal to the request's expires_at: the code lives exactly as long as the invoice.
  expires_at     TIMESTAMPTZ NOT NULL,
  -- Earliest time this code may be retired and given to another request.
  reusable_after TIMESTAMPTZ NOT NULL,
  -- Set once, when the code is reallocated after its quarantine.
  retired_at     TIMESTAMPTZ,
  FOREIGN KEY (request_id, cluster) REFERENCES v2_payment_requests (request_id, cluster),
  CHECK (expires_at > issued_at),
  CHECK (reusable_after >= expires_at + interval '24 hours'),
  CHECK (retired_at IS NULL OR retired_at >= reusable_after)
);

-- The collision guard: one unretired holder per code.
CREATE UNIQUE INDEX v2_one_holder_per_payment_code ON v2_payment_codes (code) WHERE retired_at IS NULL;
-- Counting live codes for the capacity cap.
CREATE INDEX v2_payment_codes_live ON v2_payment_codes (expires_at) WHERE retired_at IS NULL;

-- Only retired_at may change, and only from NULL.
CREATE FUNCTION v2_guard_payment_code_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL
     OR ROW(NEW.code_id, NEW.code, NEW.request_id, NEW.cluster, NEW.issued_at, NEW.expires_at, NEW.reusable_after)
        IS DISTINCT FROM ROW(OLD.code_id, OLD.code, OLD.request_id, OLD.cluster, OLD.issued_at, OLD.expires_at, OLD.reusable_after) THEN
    RAISE EXCEPTION 'v2 payment codes are immutable except for retirement' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER v2_payment_code_update BEFORE UPDATE ON v2_payment_codes
  FOR EACH ROW EXECUTE FUNCTION v2_guard_payment_code_update();
CREATE TRIGGER v2_payment_code_no_delete BEFORE DELETE ON v2_payment_codes
  FOR EACH ROW EXECUTE FUNCTION v2_forbid_delete();
