-- One terminal outcome per actual chain-observed settlement attempt.
-- Old projections lack the exact event/attempt association and consensus time;
-- do not backfill them from created_at or observation time.
CREATE TABLE attempt_outcomes (
  order_id bytes32_hex NOT NULL,
  attempt_number uint256 NOT NULL,
  chain_id uint256 NOT NULL,
  tx_hash bytes32_hex NOT NULL,
  log_index INTEGER NOT NULL CHECK (log_index >= 0),
  settler_address address_hex NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'FINAL_FAILURE')),
  terminal_seconds uint256 NOT NULL CHECK (terminal_seconds > 0),
  debit_usdc uint256,
  PRIMARY KEY (order_id, attempt_number),
  UNIQUE (chain_id, tx_hash, log_index),
  FOREIGN KEY (order_id, attempt_number) REFERENCES attempts (order_id, attempt_number),
  FOREIGN KEY (chain_id, tx_hash, log_index) REFERENCES chain_receipts (chain_id, tx_hash, log_index),
  CHECK ((status = 'SUCCESS' AND debit_usdc IS NOT NULL) OR
         (status = 'FINAL_FAILURE' AND debit_usdc IS NULL))
);

CREATE INDEX attempt_outcomes_agent_time
  ON attempt_outcomes (chain_id, settler_address, terminal_seconds DESC);

-- Recipient linkage is private, keyed and scoped to the authenticated owner.
-- Existing intents stay NULL: never guess linkage from unrelated commitments.
ALTER TABLE intents ADD COLUMN recipient_history_key bytes32_hex;
CREATE INDEX intents_recipient_history ON intents (owner_id, owner_address, recipient_history_key)
  WHERE recipient_history_key IS NOT NULL;

-- Explicit preferences only. Outcome history never changes authorization.
CREATE TABLE payment_preferences (
  owner_id TEXT NOT NULL,
  owner_address address_hex NOT NULL,
  risk_preference TEXT NOT NULL CHECK (risk_preference IN ('BEST_PRICE', 'BALANCED', 'CONSERVATIVE')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, owner_address)
);
