import assert from "node:assert/strict";
import { test } from "node:test";
import { type JevTransportRequest } from "../src/intelligence/jev.ts";
import { classifyPurpose, parsePurposeCorrection, paymentInsight } from "../src/intelligence/purpose.ts";
import type { PaymentContext } from "../src/memory.ts";

const CONFIG = { enabled: true, apiKey: "test-key", model: "jev-latest", timeoutMs: 1_000, endpoint: "https://example.invalid" };

/**
 * Builds a recording JEV transport that answers with one Choice result.
 *
 * Inputs:
 *   answer - Choice id, confidence, and an HTTP status. Status other than 200 sends no body.
 *
 * Returns:
 *   The transport and the request bodies it received.
 *
 * Errors: None.
 */
function fakeJev(answer: { choice?: string; confidence?: number; status?: number }) {
  const bodies: string[] = [];
  const transport = async (request: JevTransportRequest) => {
    bodies.push(request.body);
    if ((answer.status ?? 200) !== 200) return { status: answer.status ?? 500, body: "" };
    const ids = ["EDUCATION", "FAMILY_SUPPORT", "BUSINESS", "PAYROLL", "RENT_AND_BILLS", "PERSONAL_TRANSFER", "OTHER", "ABSTAIN"];
    const probabilities = Object.fromEntries(ids.map((id) => [id, id === answer.choice ? 0.93 : 0.01]));
    return {
      status: 200,
      body: JSON.stringify({
        model: "jev-latest",
        usage: { input_tokens: 10, output_tokens: 1 },
        answers: { purpose: { type: "choice", choice: answer.choice, confidence: answer.confidence ?? 0.93, probabilities } },
      }),
    };
  };
  return { jev: { config: CONFIG, transport }, bodies };
}

test("explicit education, business and payroll purposes are classified without JEV", async () => {
  const { jev, bodies } = fakeJev({ choice: "OTHER" });
  for (const [text, purpose] of [
    ["send 500 USDC to Ravi for university fees", "EDUCATION"],
    ["pay the supplier invoice for March", "BUSINESS"],
    ["send Priya her salary for this month", "PAYROLL"],
    ["tuition for my daughter", "EDUCATION"],
  ] as const) {
    const result = await classifyPurpose(text, { final: true, jev });
    assert.equal(result.purpose, purpose, text);
    assert.equal(result.source, "EXPLICIT");
    assert.equal(result.model, "NOT_CALLED");
    assert.equal(result.authorizes, false);
  }
  assert.equal(bodies.length, 0);
});

test("ambiguous family and personal payments ask JEV once over the closed set", async () => {
  const family = fakeJev({ choice: "FAMILY_SUPPORT" });
  const result = await classifyPurpose("send 200 to my mom ravi@upi 9876543210", { final: true, jev: family.jev });
  assert.equal(result.purpose, "FAMILY_SUPPORT");
  assert.equal(result.source, "INFERRED");
  assert.equal(result.confidenceBps, 9_300n);
  assert.equal(family.bodies.length, 1);
  const body = family.bodies[0] ?? "";
  assert.doesNotMatch(body, /ravi@upi|9876543210|200/);
  assert.match(body, /Do not infer the age, occupation, income or financial status/);
  assert.match(body, /ABSTAIN/);

  const personal = fakeJev({ choice: "PERSONAL_TRANSFER" });
  assert.equal((await classifyPurpose("a birthday gift for my friend", { final: true, jev: personal.jev })).purpose, "PERSONAL_TRANSFER");

  const both = fakeJev({ choice: "RENT_AND_BILLS" });
  const mixed = await classifyPurpose("rent and tuition", { final: true, jev: both.jev });
  assert.equal(mixed.source, "INFERRED");
  assert.equal(both.bodies.length, 1);
});

test("JEV failure, abstention, low confidence and an unknown id leave the purpose UNKNOWN", async () => {
  for (const [answer, model] of [
    [{ status: 500 }, "HTTP_500"],
    [{ status: 429 }, "RATE_LIMIT"],
    [{ choice: "ABSTAIN" }, "ABSTAINED"],
    [{ choice: "FAMILY_SUPPORT", confidence: 0.55 }, "LOW_CONFIDENCE"],
    [{ choice: "UNKNOWN" }, "MALFORMED"],
  ] as const) {
    const { jev } = fakeJev(answer);
    const result = await classifyPurpose("money for my brother", { final: true, jev });
    assert.equal(result.purpose, "UNKNOWN", model);
    assert.equal(result.model, model);
    assert.equal(result.clarify, true);
    assert.ok(result.question);
  }
  const disabled = await classifyPurpose("money for my brother", { final: true, jev: { config: { ...CONFIG, enabled: false } } });
  assert.equal(disabled.model, "DISABLED");
  const missingKey = await classifyPurpose("money for my brother", { final: true, jev: { config: { ...CONFIG, apiKey: null } } });
  assert.equal(missingKey.model, "MISSING_CREDENTIALS");
});

test("text without purpose words is UNKNOWN without a model call", async () => {
  const { jev, bodies } = fakeJev({ choice: "OTHER" });
  const result = await classifyPurpose("send 50 USDC to Ravi", { final: true, jev });
  assert.equal(result.purpose, "UNKNOWN");
  assert.equal(result.model, "NOT_CALLED");
  assert.equal(bodies.length, 0);
});

test("partial transcripts and cancelled requests are never classified", async () => {
  const { jev, bodies } = fakeJev({ choice: "FAMILY_SUPPORT" });
  assert.equal((await classifyPurpose("send tuition to", { final: false, jev })).skipReason, "PARTIAL");
  assert.equal((await classifyPurpose("send 100 to my mom, actually don't send it", { final: true, jev })).skipReason, "CANCELLED");
  assert.equal((await classifyPurpose("never mind", { final: true, jev })).skipReason, "CANCELLED");
  assert.equal((await classifyPurpose("money for my mom", { final: true, cancelled: true, jev })).skipReason, "CANCELLED");
  assert.equal(bodies.length, 0);
});

test("conversational corrections name exactly one purpose", () => {
  assert.equal(parsePurposeCorrection("no, it's for rent"), "RENT_AND_BILLS");
  assert.equal(parsePurposeCorrection("actually that's family support"), "FAMILY_SUPPORT");
  assert.equal(parsePurposeCorrection("it's personal"), "PERSONAL_TRANSFER");
  assert.equal(parsePurposeCorrection("that's business"), "BUSINESS");
  assert.equal(parsePurposeCorrection("it is for university fees"), "EDUCATION");
  assert.equal(parsePurposeCorrection("rent or business"), null);
  assert.equal(parsePurposeCorrection("hmm"), null);
  assert.equal(parsePurposeCorrection("cancel"), null);
});

/**
 * Builds a minimal account context. Synthetic test data only.
 *
 * Inputs:
 *   purposePreferences - Saved preferences by purpose.
 *   agents - Agent trend rows.
 *
 * Returns:
 *   A PaymentContext with a fresh observer.
 *
 * Errors: None.
 */
function context(purposePreferences: Record<string, string>, agents: unknown[] = []): PaymentContext {
  return {
    purposePreferences,
    purposes: { EDUCATION: { successful: 3, failed: 1, lastTerminalSeconds: "1" } },
    agents,
    observer: { recentlyAdvanced: true },
  } as unknown as PaymentContext;
}

const UNKNOWN = { purpose: "UNKNOWN" as const, source: null, confidenceBps: null, model: "NOT_CALLED" };
const EDUCATION = { purpose: "EDUCATION" as const, source: "EXPLICIT" as const, confidenceBps: null, model: "NOT_CALLED" };

test("an unknown purpose asks only when the saved preference depends on it", () => {
  const none = paymentInsight({ purpose: UNKNOWN, context: context({ ANY: "BALANCED" }), recipient: null, amount: null, draftPreference: "BALANCED", draftPreferenceSource: "DEFAULT" });
  assert.equal(none.clarify, null);
  assert.equal(none.announce, null);
  assert.ok(none.lines.includes("Purpose not identified. That does not block the payment."));
  const same = paymentInsight({ purpose: UNKNOWN, context: context({ ANY: "CONSERVATIVE", EDUCATION: "CONSERVATIVE" }), recipient: null, amount: null, draftPreference: "CONSERVATIVE", draftPreferenceSource: "DEFAULT" });
  assert.equal(same.clarify, null);
  const material = paymentInsight({ purpose: UNKNOWN, context: context({ ANY: "BALANCED", EDUCATION: "CONSERVATIVE", RENT_AND_BILLS: "BALANCED" }), recipient: null, amount: null, draftPreference: "BALANCED", draftPreferenceSource: "DEFAULT" });
  assert.equal(material.clarify, "Is this payment for education? Your saved preference depends on it.");
  assert.match(material.announce ?? "", /education/);
  const noHistory = paymentInsight({ purpose: UNKNOWN, context: null, recipient: null, amount: null, draftPreference: "BALANCED", draftPreferenceSource: "DEFAULT" });
  assert.equal(noHistory.clarify, null);
  assert.ok(noHistory.lines.includes("Payment history is unavailable on this server."));
});

test("purpose preferences are suggested before authorization and never applied", () => {
  const prefs = context({ ANY: "BALANCED", EDUCATION: "CONSERVATIVE", PERSONAL_TRANSFER: "BEST_PRICE" });
  const tuition = paymentInsight({ purpose: EDUCATION, context: prefs, recipient: null, amount: null, draftPreference: "BALANCED", draftPreferenceSource: "DEFAULT" });
  assert.deepEqual(tuition.riskSuggestion, { suggested: "CONSERVATIVE", savedPreference: "CONSERVATIVE", scope: "PURPOSE", current: "BALANCED", phrase: "most reliable" });
  assert.match(tuition.announce ?? "", /You saved reliable settlement over price for education payments\. Say "make it the most reliable"/);
  assert.ok(tuition.lines.includes("3 verified education payments settled and 1 failed."));
  assert.equal(tuition.authorizes, false);
  assert.equal(tuition.quotes, "UNAVAILABLE");

  const explicit = paymentInsight({ purpose: EDUCATION, context: prefs, recipient: null, amount: null, draftPreference: "AGGRESSIVE", draftPreferenceSource: "EXPLICIT_PROMPT" });
  assert.equal(explicit.riskSuggestion?.current, "AGGRESSIVE");
  assert.match(explicit.announce ?? "", /so I kept yours/);

  const personal = paymentInsight({ purpose: { purpose: "PERSONAL_TRANSFER", source: "INFERRED", confidenceBps: 9_000n, model: "ACCEPTED" }, context: prefs, recipient: null, amount: null, draftPreference: "BALANCED", draftPreferenceSource: "DEFAULT" });
  assert.equal(personal.riskSuggestion?.suggested, "AGGRESSIVE");
  assert.equal(personal.riskSuggestion?.phrase, "best rate");
  assert.match(personal.announce ?? "", /This looks like a personal transfer payment\. Tell me if that's wrong\./);
  assert.ok(personal.lines.includes("No verified personal transfer payments yet."));

  const matching = paymentInsight({ purpose: EDUCATION, context: prefs, recipient: null, amount: null, draftPreference: "CONSERVATIVE", draftPreferenceSource: "DEFAULT" });
  assert.equal(matching.riskSuggestion, null);
  assert.equal(matching.announce, null);
});

test("worsening reliability and unusual amounts are announced; no agent is named before quotes", () => {
  const agents = [{ settlerAddress: "0x1111111111111111111111111111111111111111", trend: "WORSENING", recent: { samples: 5, failures: 3, failureBps: 1600 }, earlier: { samples: 5, failures: 0, failureBps: 400 }, recentFresh: true }];
  const insight = paymentInsight({
    purpose: EDUCATION,
    context: context({}, agents),
    recipient: { disposition: "RECURRING", successfulPayments: 4, medianIntervalDays: 30 },
    amount: { disposition: "UNUSUALLY_LARGE", samples: 3, typicalDebitUsdc: "1", proposedDebitUsdc: "10" },
    draftPreference: "BALANCED",
    draftPreferenceSource: "DEFAULT",
  });
  assert.match(insight.announce ?? "", /Agent 0x1111…1111 had 3 final failures in its latest 5 verified settlements, up from 0/);
  assert.match(insight.announce ?? "", /much larger than your recent payments/);
  assert.ok(insight.lines.includes("You have paid this recipient regularly before."));
  assert.ok(insight.lines.some((line) => /can.t name an agent or estimate the recipient amount yet/.test(line)));
  assert.doesNotMatch(insight.lines.join(" "), /I recommend/);
});
