import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { parseApiErrorBody, parsePreparedTransactionView, parseQuoteSet } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { DEFAULT_CONVERSION_CONFIG } from "../src/v2/conversion.ts";
import type { JevTransport } from "../src/intelligence/jev.ts";
import type { SmartFundingConfig } from "../src/v2/smart-funding.ts";
import { WSOL_MINT as WRAPPED_SOL_MINT } from "../src/v2/solana/conversion-tx.ts";
import { FakeJupiter } from "./v2/fake-jupiter.ts";
import { USDC, type Wallet, World } from "./v2/world.ts";

/**
 * Smart Funding: JEV advises among qualified options while quoting; deterministic constraints stay authoritative,
 * and the advisor never runs in prepare, submit or after a signature.
 */

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set" : false;
const BOTH = { eligibleFundingMints: [USDC, WRAPPED_SOL_MINT], allowConversion: true, maxSlippageBps: 50 };

/** A TypeSafe stand-in that can advance the fixture state while advice is pending. */
function fakeJev(pick: (ids: string[], deterministic: string) => string | "TIMEOUT", beforeAnswer?: () => Promise<void>) {
  const calls: { body: unknown }[] = [];
  const transport: JevTransport = async (request) => {
    const body = JSON.parse(request.body);
    calls.push({ body });
    const ids = Object.keys(body.questions.funding.criteria).filter((k: string) => k !== "ABSTAIN");
    await beforeAnswer?.();
    const choice = pick(ids, body.state.deterministicChoice);
    if (choice === "TIMEOUT") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return { status: 200, body: JSON.stringify({ model: "jev-test", usage: { input_tokens: 10, output_tokens: 2 },
      answers: { funding: { type: "choice", choice, confidence: 0.9, probabilities: Object.fromEntries([...ids, "ABSTAIN"].map((id) => [id, id === choice ? 0.9 : 0.1 / ids.length])) } } }) };
  };
  return { transport, calls };
}

let pool: Pool;
let schema: string;

describe("Smart Funding (JEV advisor)", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_smart_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  async function setUp(advisor: ReturnType<typeof fakeJev>, premiumBps = 50n) {
    const world = await new World(pool).init();
    world.ctx.conversion = { ...DEFAULT_CONVERSION_CONFIG, enabled: true };
    world.ctx.jupiter = new FakeJupiter(world.ledger);
    const config: SmartFundingConfig = {
      enabled: true, maxCostPremiumBps: premiumBps, transport: advisor.transport,
      jev: { enabled: true, apiKey: "test-key", model: "jev-test", timeoutMs: 2_000, endpoint: "https://jev.invalid/v1/systemone" },
    };
    (world.ctx as { smartFunding?: SmartFundingConfig }).smartFunding = config;
    const merchant = await world.wallet(0n);
    const create = async (payer: Wallet, preferences: Record<string, unknown> = BOTH) => {
      const invoice = await world.invoice(merchant);
      const intent = await world.call("POST", "/v2/payment-intents", payer, {
        cluster: "solana-devnet", kind: "MERCHANT", recipient: { type: "PAYMENT_REQUEST", reference: invoice.reference }, fundingPreferences: preferences,
      });
      assert.equal(intent.status, 201, JSON.stringify(intent.json));
      return intent.json.intentId as string;
    };
    const requestQuote = (payer: Wallet, intentId: string) => world.call("POST", "/v2/payment-intents/" + intentId + "/quotes", payer, {});
    const quote = async (payer: Wallet, preferences: Record<string, unknown> = BOTH) => {
      const intentId = await create(payer, preferences);
      const response = await requestQuote(payer, intentId);
      assert.equal(response.status, 200, JSON.stringify(response.json));
      const set = parseQuoteSet(response.json);
      const stored = (await pool.query(`SELECT mode, model, evidence FROM v2_quote_recommendations WHERE intent_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [intentId])).rows[0];
      return { intentId, set, stored };
    };
    return { world, quote, create, requestQuote };
  }

    /** Expected outcome of an advised choice from the costs actually quoted. */
  const expectFor = (set: ReturnType<typeof parseQuoteSet>, chosenQuoteId: string, premiumBps: bigint) => {
    assert.equal(set.comparison.status, "AVAILABLE");
    const costs = new Map(set.comparison.status === "AVAILABLE" ? set.comparison.entries.map((e) => [e.quoteId as string, BigInt(e.conservativeCostUsdMicros)]) : []);
    const best = [...costs.values()].reduce((m, c) => (c < m ? c : m));
    return costs.get(chosenQuoteId)! * 10_000n <= best * (10_000n + premiumBps) ? "ADOPTED" : "OVERRULED";
  };

  it("records the advisor's agreement as MODEL_ASSISTED without changing the choice or any figure", async () => {
    const advisor = fakeJev((_ids, deterministic) => deterministic);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set, stored } = await quote(payer);
    assert.deepEqual(set.quotes.filter((q) => q.availability === "AVAILABLE").map((q) => q.route).sort(), ["DIRECT", "JUPITER_V2_EXACT_IN"]);
    assert.equal(advisor.calls.length, 1);
    assert.equal(set.recommendation.mode, "MODEL_ASSISTED");
    assert.equal(stored.evidence.advisory.status, "AGREED");
    assert.equal(stored.evidence.advisory.chosenQuoteId, set.recommendation.quoteId);
    assert.equal(stored.model, "jev-test");
    assert.match(set.recommendation.explanation, /advisor agreed/);
    assert.equal(set.intelligence?.source, "ADVISOR_AGREED");
    assert.equal(set.intelligence?.advisor, "CONSULTED");
    assert.equal(set.intelligence?.fallbackReason, null);
    assert.equal(set.intelligence?.borrowingExcluded, true);
    // The request carried only qualified, live-quoted options: borrowing and unavailable options are never offered to it.
    const sent = advisor.calls[0]!.body as { state: { options: { route: string }[] } };
    assert.deepEqual(sent.state.options.map((o) => o.route).sort(), ["DIRECT", "JUPITER_V2_EXACT_IN"]);
  });

  for (const premiumBps of [0n, 500n]) {
    it(`applies the ${premiumBps} bps cost limit to a different choice: adopted within it, overruled above it`, async () => {
      const advisor = fakeJev((ids, deterministic) => ids.find((id) => id !== deterministic)!);
      const { world, quote } = await setUp(advisor, premiumBps);
      const payer = await world.wallet(10_000_000n, 2_000_000_000n);
      const { set, stored } = await quote(payer);
      const advisory = stored.evidence.advisory;
      const expected = expectFor(set, advisory.chosenQuoteId, premiumBps);
      assert.equal(advisory.status, expected);
      if (expected === "ADOPTED") {
        assert.equal(set.recommendation.quoteId, advisory.chosenQuoteId);
        assert.equal(set.recommendation.mode, "MODEL_ASSISTED");
        assert.ok(stored.evidence.deterministicQuoteId);
      } else {
        assert.equal(set.recommendation.mode, "DETERMINISTIC");
        assert.notEqual(set.recommendation.quoteId, advisory.chosenQuoteId);
        assert.equal(set.intelligence?.fallbackReason, "COST_PREMIUM_ABOVE_LIMIT");
        assert.equal(stored.model, null);
      }
    });
  }

  it("falls back to the rule-based recommendation when the advisor times out", async () => {
    const advisor = fakeJev(() => "TIMEOUT");
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set, stored } = await quote(payer);
    assert.equal(set.recommendation.mode, "DETERMINISTIC");
    assert.equal(stored.evidence.advisory.status, "FAILED");
    assert.equal(stored.evidence.advisory.reason, "TIMEOUT");
    assert.deepEqual([set.intelligence?.source, set.intelligence?.advisor, set.intelligence?.fallbackReason], ["RULES", "UNAVAILABLE", "ADVISOR_TIMEOUT"]);
  });

  it("reports a single genuinely available route as such, without consulting the advisor", async () => {
    const advisor = fakeJev((_ids, deterministic) => deterministic);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(0n, 2_000_000_000n);
    const { set, stored } = await quote(payer);
    assert.deepEqual(set.quotes.filter((q) => q.availability === "AVAILABLE").map((q) => q.route), ["JUPITER_V2_EXACT_IN"]);
    assert.deepEqual(set.recommendation.reasons.slice(0, 1), ["ONLY_AVAILABLE_OPTION"]);
    assert.equal(stored.evidence.advisory.status, "SINGLE_OPTION");
    assert.equal(advisor.calls.length, 0);
    assert.deepEqual([set.intelligence?.source, set.intelligence?.advisor], ["ONLY_OPTION", "NOT_NEEDED"]);
  });

  it("leaves the customer's preferred funding asset authoritative even with conflicting advice", async () => {
    const advisor = fakeJev((ids) => ids[0]!);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set, stored } = await quote(payer, { ...BOTH, preferredFundingMint: WRAPPED_SOL_MINT });
    assert.equal(set.quotes.find((option) => option.quoteId === set.recommendation.quoteId)?.route, "JUPITER_V2_EXACT_IN");
    assert.deepEqual(set.recommendation.reasons, ["USER_PREFERRED_ASSET"]);
    assert.equal(stored.evidence.advisory.status, "PREFERENCE_AUTHORITATIVE");
    assert.equal(advisor.calls.length, 0);
    assert.deepEqual([set.intelligence?.source, set.intelligence?.preferenceApplied], ["PREFERENCE", true]);
  });

  it("never runs in prepare or submit", async () => {
    const advisor = fakeJev((_ids, deterministic) => deterministic);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { intentId, set } = await quote(payer);
    const callsAfterQuote = advisor.calls.length;
    const prepared = await world.call("POST", `/v2/payment-intents/${intentId}/prepare`, payer, { quoteId: set.recommendation.quoteId, payerWallet: payer.address });
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, payer.address as never);
    const submitted = await world.submit(payer, intentId, view.preparedTransactionId, await world.sign(payer, view.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    assert.equal(advisor.calls.length, callsAfterQuote);
  });
  it("exposes the validated decision: eligible options, exclusions, premium, freshness, shown history and disclosures (M6.6)", async () => {
    const advisor = fakeJev((_ids, deterministic) => deterministic);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set } = await quote(payer);
    const decision = set.decision!;
    assert.ok(decision !== undefined, "decision is present");
    assert.equal(decision.recommendedQuoteId, set.recommendation.quoteId);
    assert.ok(decision.eligibleQuoteIds.includes(set.recommendation.quoteId!));
    for (const q of set.quotes) {
      const listed = decision.eligibleQuoteIds.includes(q.quoteId) || decision.excluded.some((e) => e.quoteId === q.quoteId);
      assert.ok(listed, `every quote is either eligible or excluded with a reason (${q.route})`);
      if (q.route === "JUPITER_LEND_BORROW") assert.ok(!decision.eligibleQuoteIds.includes(q.quoteId));
    }
    assert.equal(decision.costPremiumBps, 0, "the agreed recommendation is the cheapest worst case");
    assert.deepEqual(decision.marketFreshness.map((m) => m.assetKey).sort(), set.market.map((m) => m.assetKey).sort());
    assert.ok(decision.verifiedHistory !== null, "the advisor was consulted, so the history it was shown is exposed");
    const conversion = set.quotes.find((q) => q.route === "JUPITER_V2_EXACT_IN" && q.availability === "AVAILABLE");
    if (conversion !== undefined) {
      const codes = decision.disclosures.find((d) => d.quoteId === conversion.quoteId)!.codes;
      assert.ok(codes.includes("CONVERSION_MINIMUM_OUTPUT_ENFORCED") && codes.includes("CUSTOMER_PAYS_NETWORK_FEES"));
    }
    assert.ok(!JSON.stringify(decision).includes("jev-test"), "no model text or identity in the decision data");
  });

  it("never offers the advisor an expired quote (M6.6)", async () => {
    const { adviseFunding } = await import("../src/v2/smart-funding.ts");
    const advisor = fakeJev((ids) => ids.at(-1)!);
    const { world, quote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set } = await quote(payer);
    const available = set.quotes.filter((q) => q.availability === "AVAILABLE" && q.route !== "JUPITER_LEND_BORROW");
    assert.ok(available.length >= 2, "two eligible options to start with");
    const later = new Date(Date.parse(available[0]!.expiresAt!) + 1);
    const before = advisor.calls.length;
    const advised = await adviseFunding(world.ctx, { quotes: set.quotes, comparison: set.comparison,
      preferences: BOTH as never, market: set.market, now: later }, world.ctx.smartFunding!);
    assert.equal(advisor.calls.length, before, "nothing was asked about expired options");
    assert.ok(["NO_OPTIONS", "SINGLE_OPTION"].includes(advised.advisory.status));
  });
  /**
   * Counts committed artifacts for one intent in the disposable schema.
   *
   * Inputs: intentId - The payment under test.
   *
   * Returns: Counts of quotes, advice, attempts, reservations and settlement obligations.
   *
   * Errors: Database errors propagate.
   */
  async function artifacts(intentId: string) {
    return (await pool.query(
      "SELECT " +
      "(SELECT count(*)::int FROM v2_funding_quotes WHERE intent_id = $1) AS quotes, " +
      "(SELECT count(*)::int FROM v2_quote_recommendations WHERE intent_id = $1) AS recommendations, " +
      "(SELECT count(*)::int FROM v2_transactions WHERE intent_id = $1) AS attempts, " +
      "(SELECT count(*)::int FROM v2_request_reservations WHERE intent_id = $1) AS reservations, " +
      "(SELECT count(*)::int FROM v2_settlement_obligations o JOIN v2_payment_intents i ON i.payment_request_id = o.request_id " +
      "WHERE i.intent_id = $1) AS obligations", [intentId],
    )).rows[0];
  }

  const empty = { quotes: 0, recommendations: 0, attempts: 0, reservations: 0, obligations: 0 };

  it("rolls back when the owned intent version changes on a separate connection while JEV is pending", async () => {
    let intentId: string;
    const advisor = fakeJev((ids) => ids.at(-1)!, async () => {
      await pool.query("UPDATE v2_payment_intents SET version = version + 1 WHERE intent_id = $1", [intentId]);
    });
    const { world, create, requestQuote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    intentId = await create(payer);
    const response = await requestQuote(payer, intentId);
    assert.equal(advisor.calls.length, 1);
    assert.equal(parseApiErrorBody(response.json).code, "REQUOTE_REQUIRED");
    assert.deepEqual(await artifacts(intentId), empty);
    const row = (await pool.query("SELECT state, selected_quote_id, customer_debit_atomic FROM v2_payment_intents WHERE intent_id = $1", [intentId])).rows[0];
    assert.deepEqual(row, { state: "CREATED", selected_quote_id: null, customer_debit_atomic: null });
  });

  it("rechecks the owned intent under lock when the version changes during pricing without advice", async () => {
    const advisor = fakeJev((ids) => ids[0]!);
    const { world, create, requestQuote } = await setUp(advisor);
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const intentId = await create(payer, { ...BOTH, allowConversion: false });
    const prices = world.ctx.prices;
    world.ctx.prices = { read: async (keys, now) => {
      await pool.query("UPDATE v2_payment_intents SET version = version + 1 WHERE intent_id = $1", [intentId]);
      return prices.read(keys, now);
    } };
    const response = await requestQuote(payer, intentId);
    assert.equal(parseApiErrorBody(response.json).code, "REQUOTE_REQUIRED");
    assert.equal(advisor.calls.length, 0);
    assert.deepEqual(await artifacts(intentId), empty);
  });

  it("persists a fresh direct fallback when advisory inference crosses the conversion deadline", async () => {
    let world: World;
    const advisor = fakeJev((ids) => ids.at(-1)!, async () => { world.tick(30_000); });
    const setup = await setUp(advisor);
    world = setup.world;
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const { set, intentId, stored } = await setup.quote(payer);
    const direct = set.quotes.find((option) => option.route === "DIRECT")!;
    const conversion = set.quotes.find((option) => option.route === "JUPITER_V2_EXACT_IN")!;
    assert.equal(stored.mode, "DETERMINISTIC");
    assert.equal(stored.model, null);
    assert.equal(stored.evidence.advisory.reason, "STALE_QUOTE_SET");
    assert.equal(set.recommendation.quoteId, direct.quoteId);
    assert.deepEqual(set.decision!.excluded, [{ quoteId: conversion.quoteId, reason: "EXPIRED" }]);
    const blocked = await world.call("POST", "/v2/payment-intents/" + intentId + "/prepare", payer,
      { quoteId: conversion.quoteId, payerWallet: payer.address });
    assert.equal(parseApiErrorBody(blocked.json).code, "QUOTE_EXPIRED");
    assert.deepEqual(await artifacts(intentId), { ...empty, quotes: 2, recommendations: 1 });
  });

  it("rolls back inserted quotes when the recommendation insert is rejected", async () => {
    const { world, create, requestQuote } = await setUp(fakeJev((ids) => ids[0]!));
    const payer = await world.wallet(10_000_000n, 2_000_000_000n);
    const intentId = await create(payer);
    await pool.query("ALTER TABLE v2_quote_recommendations ADD CONSTRAINT c1_fail_recommendation CHECK (false) NOT VALID");
    try {
      const failed = await requestQuote(payer, intentId);
      assert.equal(failed.status, 500);
      assert.deepEqual(await artifacts(intentId), empty);
      const row = (await pool.query("SELECT state, version FROM v2_payment_intents WHERE intent_id = $1", [intentId])).rows[0];
      assert.deepEqual(row, { state: "CREATED", version: 1 });
    } finally {
      await pool.query("ALTER TABLE v2_quote_recommendations DROP CONSTRAINT c1_fail_recommendation");
    }
    const retry = await requestQuote(payer, intentId);
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    const set = parseQuoteSet(retry.json);
    assert.equal(set.intentVersion, 2);
    assert.deepEqual(await artifacts(intentId), { ...empty, quotes: 2, recommendations: 1 });
  });

});
