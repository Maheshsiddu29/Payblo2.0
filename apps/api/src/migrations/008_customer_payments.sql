CREATE TABLE contacts (
  id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_address address_hex NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  payer_address address_hex,
  recipient_ciphertext BYTEA,
  recipient_iv BYTEA,
  recipient_tag BYTEA,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((recipient_ciphertext IS NOT NULL AND octet_length(recipient_iv) = 12 AND octet_length(recipient_tag) = 16
          AND recipient_iv IS NOT NULL AND recipient_tag IS NOT NULL)
      OR (recipient_ciphertext IS NULL AND recipient_iv IS NULL AND recipient_tag IS NULL)),
  CHECK (payer_address IS NOT NULL OR recipient_ciphertext IS NOT NULL)
);

CREATE UNIQUE INDEX contacts_owner_name ON contacts (owner_id, owner_address, lower(name));

CREATE TABLE payment_requests (
  id UUID PRIMARY KEY,
  requester_id TEXT NOT NULL,
  requester_address address_hex NOT NULL,
  payer_id TEXT NOT NULL,
  payer_address address_hex NOT NULL,
  recipient_ciphertext BYTEA NOT NULL,
  recipient_iv BYTEA NOT NULL CHECK (octet_length(recipient_iv) = 12),
  recipient_tag BYTEA NOT NULL CHECK (octet_length(recipient_tag) = 16),
  amount_minor uint256 NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency IN ('USDC', 'INR')),
  purpose TEXT NOT NULL CHECK (char_length(purpose) <= 100),
  idempotency_key TEXT NOT NULL,
  request_digest bytes32_hex NOT NULL,
  intent_id bytes32_hex UNIQUE REFERENCES intents (intent_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at > created_at),
  declined_at TIMESTAMPTZ,
  CHECK (requester_address <> payer_address),
  CHECK (declined_at IS NULL OR intent_id IS NULL),
  UNIQUE (requester_id, requester_address, idempotency_key)
);

CREATE INDEX payment_requests_incoming ON payment_requests (payer_id, payer_address, created_at DESC);
CREATE INDEX payment_requests_outgoing ON payment_requests (requester_id, requester_address, created_at DESC);
