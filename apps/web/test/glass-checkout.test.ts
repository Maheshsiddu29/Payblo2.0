import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { CLUSTER_PROFILES, encodeBase58, parseMerchantReconciliation } from "@payblo/shared/v2";
import { ServiceError, signPreparedWire, wireMessage } from "../app/(glass)/v2/service.ts";

test("payment authorization compares message bytes independently of the two signature slots", () => {
  const prepared = Uint8Array.of(2, ...new Uint8Array(128), 128, 9, 10);
  const signed = prepared.slice();
  signed[65] = 1;
  assert.deepEqual(wireMessage(signed, 2), wireMessage(prepared, 2));
  signed[130] = 15;
  assert.notDeepEqual(wireMessage(signed, 2), wireMessage(prepared, 2));
});

test("payment authorization rejects signature count and envelope bounds", () => {
  assert.throws(() => wireMessage(Uint8Array.of(1, ...new Uint8Array(64)), 1));
  assert.throws(() => wireMessage(Uint8Array.of(2, ...new Uint8Array(65)), 1));
  assert.throws(() => wireMessage(Uint8Array.of(1, ...new Uint8Array(1232)), 1));
});

test("sign-only authorization accepts the customer's slot and preserves the sponsored fee-payer slot", async () => {
  const prepared = Buffer.from(Uint8Array.of(2, ...new Uint8Array(128), 128, 9, 10));
  const digest = createHash("sha256").update(prepared.subarray(129)).digest("hex");
  const embedded = prepared.toString("base64");
  const signed = await signPreparedWire(embedded, digest, 2, async (wire) => {
    wire[65] = 13;
    return wire;
  });
  assert.equal(signed[1], 0);
  assert.equal(signed[65], 13);
  await assert.rejects(signPreparedWire(embedded, digest, 2, async (wire) => {
    wire[1] = 13;
    return wire;
  }), (error) => error instanceof ServiceError && error.code === "TRANSACTION_MISMATCH");
  await assert.rejects(signPreparedWire(embedded, digest, 2, async (wire) => {
    wire[65] = 13;
    wire[130] = 7;
    return wire;
  }), (error) => error instanceof ServiceError && error.code === "TRANSACTION_MISMATCH");
  await assert.rejects(signPreparedWire(embedded, "0".repeat(64), 2, async () => {
    assert.fail("The wallet must not be called if the digest does not match");
  }));
});

test("merchant review preserves a validated zero-credit external observation", () => {
  const mint = CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!.mint;
  const stamp = new Date(0).toISOString();
  const transfer = {
    signature: encodeBase58(randomBytes(64)), classification: "NEEDS_REVIEW", mint, amountAtomic: "0",
    commitment: "finalized", slot: "1", observedAt: stamp, resolvedAt: null,
  };
  const reply = {
    request: { reference: encodeBase58(randomBytes(32)), cluster: "solana-devnet", purpose: "MERCHANT",
      usage: "SINGLE_USE", state: "OPEN", payment: "VERIFICATION_PENDING", statusVersion: 2,
      amountAtomic: "1000000", asset: { decimals: 6, symbol: "USDC" }, pricing: null, label: "Local contract test",
      expiresAt: stamp, updatedAt: stamp, collection: { safeToCollectAnother: false, reason: "EXTERNAL_TRANSFER_UNRESOLVED" } },
    authoritativeAttempt: null, attempts: [], observedTransfers: [transfer],
  };
  const result = parseMerchantReconciliation(reply);
  assert.deepEqual(result.observedTransfers, [transfer]);
  assert.equal(result.collection.safeToCollectAnother, false);
  assert.throws(() => parseMerchantReconciliation({ ...reply, observedTransfers: [{ ...transfer, signature: "invalid" }] }));
  assert.throws(() => parseMerchantReconciliation({ ...reply, observedTransfers: [{ ...transfer, classification: "EXTERNAL_MATCH" }] }));
});
