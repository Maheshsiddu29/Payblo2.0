import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256 } from "../src/v2/context.ts";
import { inrConfirmationTerms } from "../src/v2/settlement/inr.ts";
import { type PayoutRow, bindingMismatch, recordedUnconfirmedCreate } from "../src/v2/settlement/payouts.ts";
import { parseProviderPayout } from "../src/v2/settlement/rapyd-usd.ts";

/**
 * Provider contract: the genuine Rapyd Sandbox create response of INR-Q2 (2026-12-15 21:29:58Z, payout_7df3c1ba…; confirmed
 * 0.3 s later from this response, debit exactly USD 1.18). Party details were never stored; only ids are kept here.
 */
const Q2_CREATE = {
  id: "payout_7df3c1ba539776099c896195f2019203", amount: 100, payout_currency: "INR", payout_method_type: "in_ach_bank", payout_type: "bank",
  sender_amount: 1.18, sender_currency: "USD", sender_country: "US", beneficiary_country: "IN", fx_rate: 84.7241778352, payout_fees: null,
  ewallets: [{ ewallet_id: "ewallet_007f265d689110b8ea616348a0635de6", amount: 1.18, percent: 100 }], status: "Confirmation", created_at: 0,
  paid_at: null, paid_amount: 0, merchant_reference_id: "pbq_inr_9fd4ddefca5ca159292948fd", error: null, expiration: null,
  beneficiary: { id: "beneficiary_c3eddac472555d995e6b1e481a6f2603" }, sender: { id: "sender_fcbf14c0e8553c5c678004c013c0128e" },
};

/** A never-confirmed INR payout row holding `raw` as its recorded evidence, exactly as applyProviderRecord stores it. */
function rowWith(raw: unknown, overrides: Partial<PayoutRow> = {}): PayoutRow {
  const found = parseProviderPayout(raw)!;
  return {
    payout_id: "00000000-0000-4000-8000-000000000001", payout_currency: "INR", payout_minor: "10000", confirm_count: 0, provider_status: "Confirmation",
    provider_payout_id: found.id, merchant_reference: "pbq_inr_9fd4ddefca5ca159292948fd", provider_beneficiary_id: "beneficiary_c3eddac472555d995e6b1e481a6f2603",
    provider_sender_id: "sender_fcbf14c0e8553c5c678004c013c0128e", provider_wallet_id: "ewallet_007f265d689110b8ea616348a0635de6", fx_terms: null,
    last_evidence: { record: found.record, digest: found.digest, readAt: "2026-12-15T21:29:58.371Z" }, last_evidence_sha256: sha256(found.digest),
    ...overrides,
  } as unknown as PayoutRow;
}

const BOUNDS = { paise: 10000n, referenceRate: 84_724_177_835_200n, maxMoveBps: 150, providerFeeMaxCents: 25n, debitMaxCents: 145n };

describe("INR create-response lifecycle (provider contract)", () => {
  it("reconstructs the genuine Q2 create response exactly from durable evidence and binds it", () => {
    const original = parseProviderPayout(Q2_CREATE)!;
    const recorded = recordedUnconfirmedCreate(rowWith(Q2_CREATE));
    assert.ok(recorded !== null);
    assert.equal(recorded.payout.digest, original.digest);
    assert.equal(recorded.payout.walletDebitCents, 118n);
    assert.equal(recorded.payout.senderAmountCents, 118n);
    assert.equal(recorded.payout.fees, null);
    assert.equal(recorded.recordedAt.toISOString(), "2026-12-15T21:29:58.371Z");
    assert.equal(bindingMismatch(rowWith(Q2_CREATE), recorded.payout), null);
    const terms = inrConfirmationTerms(recorded.payout, BOUNDS);
    assert.ok(terms.ok);
    assert.equal(terms.terms.debitCents, "118");
    assert.equal(terms.terms.feeCents, "0");
  });

  it("refuses evidence that does not hash to its stored digest, or whose record was altered", () => {
    const row = rowWith(Q2_CREATE);
    assert.equal(recordedUnconfirmedCreate({ ...row, last_evidence_sha256: sha256("other") }), null);
    const ev = row.last_evidence as { record: Record<string, unknown>; digest: string; readAt: string };
    for (const [k, v] of [["sender_amount", 0.5], ["ewallet_amount", 1.0], ["amount", 1000], ["fx_rate", 80], ["merchant_reference_id", "pbq_inr_000000000000000000000000"]] as const) {
      assert.equal(recordedUnconfirmedCreate({ ...row, last_evidence: { ...ev, record: { ...ev.record, [k]: v } } }), null, k);
    }
  });

  it("is never used once confirmed, for another payout id, a non-INR payout, or a record no longer in Confirmation", () => {
    assert.equal(recordedUnconfirmedCreate(rowWith(Q2_CREATE, { confirm_count: 1 })), null);
    assert.equal(recordedUnconfirmedCreate(rowWith(Q2_CREATE, { provider_payout_id: "payout_00000000000000000000000000000000" })), null);
    assert.equal(recordedUnconfirmedCreate(rowWith(Q2_CREATE, { payout_currency: "USD" })), null);
    assert.equal(recordedUnconfirmedCreate(rowWith(Q2_CREATE, { provider_status: "Created" })), null);
    assert.equal(recordedUnconfirmedCreate(rowWith({ ...Q2_CREATE, status: "Created" }, { provider_status: "Confirmation" })), null);
  });

  it("bindingMismatch and the economics bounds still refuse a create response for another party, wallet or economics", () => {
    const other = (patch: Record<string, unknown>) => recordedUnconfirmedCreate(rowWith({ ...Q2_CREATE, ...patch }))!.payout;
    const row = rowWith(Q2_CREATE);
    assert.equal(bindingMismatch(row, other({ beneficiary: { id: "beneficiary_00000000000000000000000000000000" } })), "BENEFICIARY");
    assert.equal(bindingMismatch(row, other({ sender: { id: "sender_00000000000000000000000000000000" } })), "SENDER");
    assert.equal(bindingMismatch(row, other({ ewallets: [{ ewallet_id: "ewallet_56fe5de7cec9c888a66d4bd9690677e0", amount: 1.18, percent: 100 }] })), "WALLET");
    assert.equal(bindingMismatch(row, other({ amount: 200 })), "AMOUNT");
    const fee = inrConfirmationTerms(other({ payout_fees: { fee_currency: "USD", gross_fees: 0.3, net_fees: 0 }, ewallets: [{ ewallet_id: Q2_CREATE.ewallets[0]!.ewallet_id, amount: 1.48, percent: 100 }] }), BOUNDS);
    assert.equal(fee.ok, false);
    const debit = inrConfirmationTerms(other({ ewallets: [{ ewallet_id: Q2_CREATE.ewallets[0]!.ewallet_id, amount: 1.25, percent: 100 }] }), BOUNDS);
    assert.deepEqual(debit, { ok: false, reason: "FX_WALLET_DEBIT_INCONSISTENT" });
  });
});
