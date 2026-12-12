-- Links the signed auction to assignment, payout and the HCS audit trail.
--
-- decisions previously recorded only the selection mode and state hashes, so
-- nothing durable said which signed quote won. authorizeQuote must check the
-- exact quote the auction selected, so the selected quote digest is stored,
-- together with the live admission result (VERIFIED only when the injected
-- registry and the ENS identity gate both passed) and the fields the HCS
-- settlement audit event carries.
--
-- One decision per order attempt. An assignment moves through distinct states:
--   CLAIMED     claimed in the same transaction as the effect fence, before send
--   SUBMITTED   the relay returned a mined receipt; not yet observed
--   RECONCILING the send failed or its outcome is unknown; never resent
--   EXECUTED    the observer applied QuoteAssigned for the selected settler
-- Only EXECUTED is confirmed execution. Any claim blocks a second send.
--
-- provider_events gains Cashfree's reported transfer charge and tax, in paise,
-- when the provider returns them. Null means unverified, never zero.

ALTER TABLE decisions
  ADD COLUMN selected_quote_digest      bytes32_hex REFERENCES quotes (quote_digest),
  ADD COLUMN live_admission             TEXT
    CHECK (live_admission IN ('UNVERIFIED', 'VERIFIED', 'SIMULATED', 'REJECTED')),
  ADD COLUMN candidate_set_hash         bytes32_hex,
  ADD COLUMN deterministic_candidate_id bytes32_hex,
  ADD COLUMN selected_ens_namehash      bytes32_hex,
  ADD COLUMN model_id                   TEXT,
  ADD COLUMN selected_ens_name          TEXT,
  ADD COLUMN assignment_tx_hash         bytes32_hex,
  ADD CONSTRAINT decisions_abstention_selects_nothing
    CHECK (selection_mode <> 'ABSTAINED' OR selected_quote_digest IS NULL),
  DROP CONSTRAINT decisions_execution_status_check,
  ADD CONSTRAINT decisions_execution_status_check
    CHECK (execution_status IN ('NOT_EXECUTED', 'CLAIMED', 'SUBMITTED', 'RECONCILING', 'EXECUTED')),
  ADD CONSTRAINT decisions_executed_has_transaction
    CHECK (execution_status <> 'EXECUTED' OR assignment_tx_hash IS NOT NULL);

ALTER TABLE provider_events
  ADD COLUMN service_charge_paise uint256,
  ADD COLUMN service_tax_paise    uint256;

CREATE UNIQUE INDEX decisions_one_per_attempt
  ON decisions (order_id, attempt_number)
  WHERE order_id IS NOT NULL AND attempt_number IS NOT NULL;
