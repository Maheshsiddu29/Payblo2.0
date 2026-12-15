import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FIAT_SETTLEMENT_STATUS_TEXT,
  PAYOUT_HELD_TEXT,
  PAYOUT_SUBMITTING_TEXT,
  SANDBOX_PAYOUT_COMPLETED_TEXT,
  deriveFiatSettlementStatus,
} from "../src/v2/index.ts";

/** UX-PERF-01 D: a held payout never reads as being created, and nothing implies a bank transfer before completion. */
describe("USD settlement wording", () => {
  const paid = { requestState: "PAID" as const, liquidity: "RESERVED" as const, collection: "VERIFIED_FINALIZED" as const };

  it("words a recorded payout as held while execution is off", () => {
    const held = deriveFiatSettlementStatus({ ...paid, payout: "PAYOUT_PENDING", payoutExecution: false });
    assert.equal(held.status, "PAYOUT_PENDING");
    assert.equal(held.statusText, PAYOUT_HELD_TEXT);
    assert.match(held.statusText, /held/);
    assert.match(held.statusText, /No bank transfer has started/);
    assert.doesNotMatch(held.statusText, /being created/);
  });

  it("keeps 'being created' only while execution is on and nothing has been sent", () => {
    const queued = deriveFiatSettlementStatus({ ...paid, payout: "PAYOUT_PENDING", payoutExecution: true });
    assert.equal(queued.statusText, FIAT_SETTLEMENT_STATUS_TEXT.PAYOUT_PENDING);
    // Callers that do not know the switch keep the previous text.
    assert.equal(deriveFiatSettlementStatus({ ...paid, payout: "PAYOUT_PENDING" }).statusText, FIAT_SETTLEMENT_STATUS_TEXT.PAYOUT_PENDING);
  });

  it("distinguishes a payout actually sent to the provider, whatever the switch", () => {
    for (const payoutExecution of [true, false, undefined]) {
      const sent = deriveFiatSettlementStatus({ ...paid, payout: "SUBMITTED", ...(payoutExecution === undefined ? {} : { payoutExecution }) });
      assert.equal(sent.status, "PAYOUT_PENDING");
      assert.equal(sent.statusText, PAYOUT_SUBMITTING_TEXT);
      assert.match(sent.statusText, /no bank transfer is confirmed/);
    }
  });

  it("claims delivery in no state before the provider's completion", () => {
    for (const payout of ["NOT_CREATED", "PAYOUT_PENDING", "SUBMITTED", "PAYOUT_ACCEPTED", "PAYOUT_FAILED", "RECONCILIATION_REQUIRED"] as const) {
      for (const payoutExecution of [true, false]) {
        const { statusText } = deriveFiatSettlementStatus({ ...paid, payout, payoutExecution });
        assert.doesNotMatch(statusText, /delivered|deposited|credited|arrived|sent to your bank/i, `${payout}: ${statusText}`);
      }
    }
    assert.equal(deriveFiatSettlementStatus({ ...paid, payout: "SANDBOX_COMPLETED", payoutExecution: false }).statusText, SANDBOX_PAYOUT_COMPLETED_TEXT);
  });
});
