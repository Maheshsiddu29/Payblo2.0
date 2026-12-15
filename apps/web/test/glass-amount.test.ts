import assert from "node:assert/strict";
import { test } from "node:test";
import { readAmountDraft } from "../app/(glass)/v2/amount-input.ts";

test("merchant amount entry accepts editable USD cents and a decimal comma", () => {
  assert.equal(readAmountDraft("", 2), "");
  assert.equal(readAmountDraft(".", 2), "0.");
  assert.equal(readAmountDraft("4,50", 2), "4.50");
  assert.equal(readAmountDraft("4.5", 2), "4.5");
});

test("USDC draft entry accepts six decimal places without rounding", () => {
  assert.equal(readAmountDraft("0.100001", 6), "0.100001");
  assert.equal(readAmountDraft("0.1000001", 6), null);
});

test("amount entry rejects extra precision, unsupported syntax and excessive digits", () => {
  for (const value of ["4.505", "1.2.3", "1,2.3", "-4.50", "4e2", " 4.50", "$4.50", "1234567890123"]) {
    assert.equal(readAmountDraft(value, 2), null, value);
  }
});
