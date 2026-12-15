import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PAYMENT_INTENT_LIST_DEFAULT,
  V2ValidationError,
  parseIntentStatusHistory,
  parseListPaymentIntentsQuery,
  parsePaymentIntentPage,
  parseRepaymentList,
  parseRepaymentView,
} from "../src/v2/index.ts";

/** M6.4 recovery contracts: activity query and page, intent history, repayment view. */
describe("v2 recovery contracts", () => {
  it("parses the activity query and refuses unknown or malformed parameters", () => {
    assert.deepEqual(parseListPaymentIntentsQuery({}), { kind: null, state: null, cursor: null, limit: PAYMENT_INTENT_LIST_DEFAULT });
    assert.deepEqual(parseListPaymentIntentsQuery({ kind: "P2P", state: "PROCESSING", limit: "5", cursor: "AAAAAAAAAAAAAAAAAAAAAA" }),
      { kind: "P2P", state: "PROCESSING", cursor: "AAAAAAAAAAAAAAAAAAAAAA", limit: 5 });
    for (const bad of [{ kind: "LOAN" }, { state: "PAID" }, { limit: "0" }, { limit: "51" }, { cursor: "short" }, { other: "1" }]) {
      assert.throws(() => parseListPaymentIntentsQuery(bad), V2ValidationError, JSON.stringify(bad));
    }
  });

  it("accepts an empty page and refuses a malformed cursor", () => {
    assert.deepEqual(parsePaymentIntentPage({ items: [], nextCursor: null }), { items: [], nextCursor: null });
    assert.throws(() => parsePaymentIntentPage({ items: [], nextCursor: 7 }), V2ValidationError);
  });

  it("requires strictly increasing versions in an intent history", () => {
    const at = "2026-12-14T10:00:00.000Z";
    const ok = parseIntentStatusHistory({ intentId: "i", events: [
      { version: 1, at, state: "CREATED", status: { state: "CREATED" } }, { version: 2, at, state: "QUOTED", status: {} }] });
    assert.equal(ok.events.length, 2);
    assert.throws(() => parseIntentStatusHistory({ intentId: "i", events: [
      { version: 2, at, state: "CREATED", status: {} }, { version: 2, at, state: "QUOTED", status: {} }] }), V2ValidationError);
    assert.throws(() => parseIntentStatusHistory({ intentId: "i", events: [{ version: 1, at, state: "PAID", status: {} }] }), V2ValidationError);
  });

  it("offers a transaction only while PREPARED and an expiry reason exactly when EXPIRED", () => {
    const base = { operationId: "op", vaultId: 1, positionId: 2, statusVersion: 1, signature: null, signatureSource: null, lastValidBlockHeight: "1150",
      terms: null, createdAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z" };
    assert.equal(parseRepaymentView({ ...base, state: "PREPARED", expiredReason: null, transaction: "AQID" }).transaction, "AQID");
    assert.equal(parseRepaymentView({ ...base, state: "EXPIRED", expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED", transaction: null }).state, "EXPIRED");
    assert.throws(() => parseRepaymentView({ ...base, state: "SUBMITTED", expiredReason: null, transaction: "AQID" }), V2ValidationError);
    assert.throws(() => parseRepaymentView({ ...base, state: "EXPIRED", expiredReason: null, transaction: null }), V2ValidationError);
    assert.throws(() => parseRepaymentView({ ...base, state: "FINALIZED", expiredReason: "BLOCKHASH_EXPIRED_UNSIGNED", transaction: null }), V2ValidationError);
    assert.equal(parseRepaymentList({ items: [{ ...base, state: "FINALIZED", expiredReason: null, transaction: null, signature: "s", signatureSource: "FOUND_ON_CHAIN" }] }).items.length, 1);
  });
});
