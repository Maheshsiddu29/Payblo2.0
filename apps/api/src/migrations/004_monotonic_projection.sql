-- Payblo persistence: monotonic chain projection, for EX02.
--
-- chain_receipts previously stored no block position, so once a log was
-- recorded nothing distinguished it from a later log for the same order:
-- applyChainObservation always overwrote the projection with whatever
-- observation it was given, in whatever order it arrived. orders now carries
-- a high-water mark of the last applied log's position, so an update only
-- ever moves forward during normal scanning and replay. A historical chain
-- reorganization still requires separate reconciliation.
--
-- Old projections used heuristic intent links. They cannot be made trusted
-- by clearing receipts and replaying over the old order rows. This pre-deploy
-- migration refuses a populated projection instead of deleting financial history.
LOCK TABLE orders, chain_receipts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM orders) OR EXISTS (SELECT 1 FROM chain_receipts) THEN
    RAISE EXCEPTION 'Migration 004 requires a fresh pre-deployment projection; existing orders require verified reconciliation';
  END IF;
END $$;

ALTER TABLE chain_receipts
  ADD COLUMN block_number uint256,
  ADD COLUMN block_hash   bytes32_hex,
  ADD COLUMN tx_index     INTEGER;

ALTER TABLE chain_receipts
  ALTER COLUMN block_number SET NOT NULL,
  ALTER COLUMN block_hash SET NOT NULL,
  ALTER COLUMN tx_index SET NOT NULL,
  ADD CONSTRAINT chain_receipts_tx_index_range CHECK (tx_index >= 0);

-- Defaults are a sentinel strictly before any real log position, so the
-- first observation applied for a brand-new order is never rejected as
-- stale against its own insert.
ALTER TABLE orders
  ADD COLUMN last_block_number uint256 NOT NULL DEFAULT 0,
  ADD COLUMN last_tx_index     INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN last_log_index    INTEGER NOT NULL DEFAULT -1,
  ADD CONSTRAINT orders_last_tx_index_range CHECK (last_tx_index >= 0),
  ADD CONSTRAINT orders_last_log_index_range CHECK (last_log_index >= -1);

-- ---------------------------------------------------------------------------
-- unresolved_observations
-- ---------------------------------------------------------------------------
-- A decoded vault log the observer could not safely apply: no exact intent
-- link, or an on-chain order whose fields do not match the stored intent.
-- The cursor still advances past these, because the log is already in chain
-- history and will not change; but previously nothing durable remembered
-- that it happened, so this is the reconciliation surface operators read.

CREATE TABLE unresolved_observations (
  chain_id    uint256     NOT NULL,
  tx_hash     bytes32_hex NOT NULL,
  log_index   INTEGER     NOT NULL CHECK (log_index >= 0),
  kind        TEXT        NOT NULL,
  order_id    bytes32_hex,
  reason      TEXT        NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, tx_hash, log_index)
);

-- Cursors are deleted, not rewound in place, so readCursor's own
-- ON CONFLICT DO NOTHING re-initializes each one at its configured start
-- block on the next observation pass.
DELETE FROM chain_cursors;
