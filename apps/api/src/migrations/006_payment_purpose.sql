-- Payment purpose, for advisory memory only.
--
-- A purpose never authorizes or limits a payment and is not part of the
-- request digest. purpose_source says where the current value came from:
-- EXPLICIT (stated in the customer's words), INFERRED (JEV over the closed
-- category set, with its confidence) or USER_CONFIRMED (the owner chose or
-- corrected it). inferred_purpose keeps the first system classification
-- when the owner corrects it, so corrections stay visible.
--
-- History per purpose is read only through attempt_outcomes, so an intent
-- that never settled, or a draft that was cancelled before it became an
-- intent, never counts as a completed payment.

ALTER TABLE intents
  ADD COLUMN purpose TEXT
    CHECK (purpose IN ('EDUCATION', 'FAMILY_SUPPORT', 'BUSINESS', 'PAYROLL',
                       'RENT_AND_BILLS', 'PERSONAL_TRANSFER', 'OTHER', 'UNKNOWN')),
  ADD COLUMN purpose_source TEXT
    CHECK (purpose_source IN ('EXPLICIT', 'INFERRED', 'USER_CONFIRMED')),
  ADD COLUMN purpose_confidence_bps INTEGER
    CHECK (purpose_confidence_bps BETWEEN 0 AND 10000),
  ADD COLUMN inferred_purpose TEXT
    CHECK (inferred_purpose IN ('EDUCATION', 'FAMILY_SUPPORT', 'BUSINESS', 'PAYROLL',
                                'RENT_AND_BILLS', 'PERSONAL_TRANSFER', 'OTHER', 'UNKNOWN')),
  ADD COLUMN purpose_updated_at TIMESTAMPTZ,
  ADD CONSTRAINT intents_purpose_has_source CHECK ((purpose IS NULL) = (purpose_source IS NULL)),
  ADD CONSTRAINT intents_purpose_confidence_inferred
    CHECK (purpose_confidence_bps IS NULL OR purpose_source = 'INFERRED');

-- Explicit preferences may now be set per purpose. ANY is the account-wide
-- preference that existed before this migration, so existing rows keep
-- their meaning.
ALTER TABLE payment_preferences
  ADD COLUMN purpose TEXT NOT NULL DEFAULT 'ANY'
    CHECK (purpose IN ('ANY', 'EDUCATION', 'FAMILY_SUPPORT', 'BUSINESS', 'PAYROLL',
                       'RENT_AND_BILLS', 'PERSONAL_TRANSFER', 'OTHER'));

ALTER TABLE payment_preferences
  DROP CONSTRAINT payment_preferences_pkey,
  ADD PRIMARY KEY (owner_id, owner_address, purpose);
