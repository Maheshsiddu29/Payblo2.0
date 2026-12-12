CREATE TABLE treasury_actions (
  action_id bytes32_hex PRIMARY KEY,
  decision_id bytes32_hex NOT NULL,
  agent_id bytes32_hex NOT NULL,
  chain_id uint256 NOT NULL CHECK (chain_id IN (296, 11155111)),
  venue TEXT NOT NULL,
  wallet address_hex NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('HOLD','SUSPEND_NEW_ORDERS','TOP_UP_SETTLEMENT_TOKEN','REDUCE_EXCESS_INVENTORY','ABSTAIN')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('NO_SWAP','RESERVED','SUBMITTED','CONFIRMED','REVERTED','RECONCILIATION_REQUIRED','RELEASED')),
  token_in address_hex,
  token_out address_hex,
  amount_in uint256,
  plan JSONB,
  audit JSONB,
  tx_hash bytes32_hex,
  evidence JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_until TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  CHECK ((plan IS NULL) = (status = 'NO_SWAP')),
  CHECK ((tx_hash IS NOT NULL) = (status IN ('SUBMITTED','CONFIRMED','REVERTED','RECONCILIATION_REQUIRED'))),
  CHECK ((evidence IS NOT NULL) = (status IN ('CONFIRMED','REVERTED'))),
  CHECK ((confirmed_at IS NOT NULL) = (status = 'CONFIRMED')),
  UNIQUE (chain_id, tx_hash)
);
CREATE UNIQUE INDEX treasury_one_open_per_wallet
  ON treasury_actions (chain_id, wallet)
  WHERE status IN ('RESERVED','SUBMITTED','RECONCILIATION_REQUIRED');
CREATE UNIQUE INDEX treasury_one_open_per_agent_chain
  ON treasury_actions (agent_id, chain_id)
  WHERE status IN ('RESERVED','SUBMITTED','RECONCILIATION_REQUIRED');
CREATE INDEX treasury_agent_spend ON treasury_actions (agent_id, chain_id, token_in, status, confirmed_at);
CREATE INDEX treasury_agent_latest ON treasury_actions (agent_id, chain_id, created_at DESC);
