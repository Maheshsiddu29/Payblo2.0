import assert from "node:assert/strict";
import test from "node:test";
import { LONG_POLL, longPollOf } from "../app/api/payblo-v2/proxy-policy.ts";

test("forwards only the two bounded long-poll parameters, and only on status reads", () => {
  assert.deepEqual(longPollOf(new URLSearchParams("afterVersion=4&waitMs=20000&other=x")), { afterVersion: 4, waitMs: 20_000 });
  assert.deepEqual(longPollOf(new URLSearchParams("afterVersion=4&waitMs=99999")), { afterVersion: 4, waitMs: 20_000 }, "clamped");
  for (const query of ["afterVersion=-1&waitMs=5", "afterVersion=1", "waitMs=5", "afterVersion=1e3&waitMs=5", ""]) {
    assert.equal(longPollOf(new URLSearchParams(query)), null, query);
  }
  assert.ok(LONG_POLL.test("payment-intents/11111111-1111-4111-8111-111111111111"));
  assert.ok(LONG_POLL.test("payment-requests/by-reference/8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC/status"));
  assert.ok(LONG_POLL.test("merchant/invoices/11111111-1111-4111-8111-111111111111"));
  for (const path of ["balances", "auth/session", "merchant/invoices", "payment-intents/11111111-1111-4111-8111-111111111111/receipt"]) {
    assert.equal(LONG_POLL.test(path), false, path);
  }
});
