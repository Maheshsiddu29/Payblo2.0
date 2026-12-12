import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewPayment } from "@payblo/shared";
import { conversationTurn, interpretationInput, mergeDraft, type ConversationDraft } from "../lib/conversation.ts";
import { createTurnBuffer } from "../lib/voice-turn.ts";

const CONTACTS = [{ id: "mom", name: "Mom", upi: "mom@fixture" }, { id: "dad", name: "Dad", upi: "dad@fixture" }];

/**
 * Compiles one explicit local turn against the same draft used for the preceding turn.
 *
 * Inputs:
 *   text - Finalized test transcript.
 *   previous - Current draft, if any.
 *
 * Returns: Context and immediate reply for the next turn.
 *
 * Errors:
 *   AssertionError - A fixture is routed away from deterministic draft handling.
 */
function draftTurn(text: string, previous: ConversationDraft | null = null): { context: ConversationDraft; reply: string } {
  const turn = conversationTurn(text, previous, CONTACTS);
  assert.ok(turn.intent === "PAYMENT_INTENT" || turn.intent === "UPDATE_DRAFT" || turn.intent === "REQUEST_INTENT");
  const result = mergeDraft(previous, turn, {
    prompt: turn.text, contacts: CONTACTS, lastPayment: null, form: null, selectedContactId: null,
  });
  return { context: result.draft, reply: result.reply };
}

/**
 * Exercises filling only missing fields and keeping explicit edits in the same draft.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - The conversation lost context or inferred a currency.
 */
function draftConversation(): void {
  const first = draftTurn("I want to transfer money.");
  assert.equal(first.reply, "Sure. Who would you like to send money to?");
  const recipient = draftTurn("Mom.", first.context);
  assert.equal(recipient.context.payment.contactId, "mom");
  assert.match(recipient.reply, /How much/);
  const unresolved = draftTurn("100.", recipient.context);
  assert.match(unresolved.reply, /Which currency did you mean for 100/);
  assert.equal(unresolved.context.payment.amountUsdc, null);
  const usdc = draftTurn("USDC.", unresolved.context);
  assert.equal(usdc.context.payment.amountUsdc, "100000000");
  const revised = draftTurn("Make it 200.", usdc.context);
  assert.equal(revised.context.payment.amountUsdc, "200000000");
  const dad = draftTurn("Send it to Dad instead.", revised.context);
  assert.equal(dad.context.payment.contactId, "dad");
  const rupees = draftTurn("She needs rupees.", dad.context);
  assert.equal(rupees.context.receivingCurrency, "INR");
  assert.equal(rupees.context.payment.amountUsdc, "200000000");
  const cheaper = draftTurn("Use the cheaper one.", rupees.context);
  assert.equal(cheaper.context.payment.preference, "AGGRESSIVE");
  const tuition = draftTurn("That's for my tuition.", cheaper.context);
  assert.equal(tuition.context.purpose, "my tuition");
  assert.equal(tuition.context.payment.contactId, "dad");
  assert.equal(tuition.context.payment.authority, false);
  const rent = draftTurn("No, it's for rent.", tuition.context);
  assert.equal(rent.context.purpose, "rent");
  const balanced = draftTurn("Use the balanced option.", rent.context);
  assert.equal(balanced.context.payment.preference, "BALANCED");
  assert.equal(balanced.context.payment.amountUsdc, "200000000");
  assert.equal(balanced.context.receivingCurrency, "INR");
  assert.equal(balanced.context.payment.contactId, "dad");
  assert.equal(balanced.context.purpose, "rent");
  assert.equal(conversationTurn("Actually, forget it.", tuition.context, CONTACTS).intent, "CANCELLATION");
  const fee = draftTurn("Send USDC to Mom with a maximum fee of 1 USDC.");
  assert.equal(fee.reply, "How much would you like to send?");
  assert.equal(fee.context.sendingCurrency, "USDC");
  const principal = draftTurn("100.", fee.context);
  assert.equal(principal.context.payment.amountUsdc, "100000000");
  assert.equal(principal.context.payment.maxFeeUsdc, "1000000");
  const edited = draftTurn("Make it 200.", principal.context);
  assert.equal(edited.context.payment.amountUsdc, "200000000");
  assert.equal(edited.context.payment.maxFeeUsdc, "1000000");
}

/**
 * Checks the exact voice regression and explicit currency correction.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - An ambiguous asset was silently swapped or a useful reply was lost.
 */
function currencyConversation(): void {
  for (const text of ["Hey. Can you send 100 UST to Mom?", "Can you send 100 UST to Mom?"]) {
    const { context, reply } = draftTurn(text);
    assert.equal(reply, "Did you mean 100 USDC?");
    assert.equal(context.payment.amountUsdc, null);
    assert.equal(reviewPayment(context.payment, null, null, BigInt(0), null).readyToAuthorize, false);
    const update = draftTurn("Actually, make it 200.", context);
    assert.equal(update.reply, "Did you mean 200 USDC?");
    assert.equal(update.context.payment.amountUsdc, null);
    const confirmedCurrency = draftTurn("I meant USDC.", update.context);
    assert.equal(confirmedCurrency.context.payment.amountUsdc, "200000000");
  }
  const dollars = draftTurn("Send 100 dollars to Mom.");
  assert.match(dollars.reply, /100 dollars.*USDC or INR/);
  assert.equal(dollars.context.payment.amountUsdc, null);
  const multiple = draftTurn("Send 100 UST and 50 USDC to Mom.");
  assert.ok(multiple.context.payment.issues.length > 0);
  assert.equal(multiple.context.payment.amountUsdc, null);
  assert.equal(reviewPayment(multiple.context.payment, null, null, BigInt(0), null).readyToAuthorize, false);
  assert.match(draftTurn("Send 100 or 200 USDC to Mom.").reply, /Which amount/);
  assert.match(draftTurn("Send money to someone.").reply, /Who would you like/);
  assert.match(draftTurn("Send 100 USDC to Rahul.").reply, /couldn’t find that contact/);
}

/**
 * Checks conversational topics and that model context omits saved recipient identities.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A question was classified as a payment or private context was included.
 */
function conversationTopics(): void {
  const known = draftTurn("Hey Payblo, send 100 USDC to Mom.").context;
  for (const [text, intent] of [
    ["Hi", "GENERAL_CONVERSATION"],
    ["What can you do?", "GENERAL_CONVERSATION"],
    ["Request 5 USDC from Dad.", "REQUEST_INTENT"],
    ["What did you understand?", "CLARIFICATION"],
    ["What’s the exchange rate?", "CLARIFICATION"],
    ["Which agent do you recommend?", "AGENT_QUESTION"],
    ["Why that agent?", "AGENT_QUESTION"],
    ["What was my last payment?", "PAYMENT_HISTORY_QUESTION"],
    ["Cancel it.", "CANCELLATION"],
    ["Confirm.", "CONFIRMATION"],
    ["Can you tell me about sending a postcard?", "UNKNOWN"],
  ]) assert.equal(conversationTurn(text!, known, CONTACTS).intent, intent);
  const body = interpretationInput("Need help with Mom at dad@fixture.", known, CONTACTS);
  assert.equal(body.hasDraft, true);
  assert.doesNotMatch(JSON.stringify(body), /Mom|Dad|@fixture|100000000/i);
}

test("a conversation collects the missing fields then keeps explicit draft corrections", draftConversation);
test("the reported transcript and bare follow-up clarify UST and require a stated currency", currencyConversation);
test("questions, requests, and greetings stay distinct and AI context is redacted", conversationTopics);

/**
 * Checks that an incoming request remains local and asks for only its missing fields.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A request was phrased as an outgoing payment or falsely marked sent.
 */
function incomingRequest(): void {
  const turn = conversationTurn("Could you request 100 USDC from Mom?", null, CONTACTS);
  assert.equal(turn.intent, "REQUEST_INTENT");
  const { context, reply } = draftTurn(turn.text);
  assert.equal(context.intent, "REQUEST");
  assert.equal(context.payment.contactId, "mom");
  assert.equal(reply, "I drafted a request for 100 USDC. Review it before sending.");
  assert.equal(draftTurn("Request money.").reply, "Who would you like to request money from?");
}

test("requests for money use local draft details and never imply delivery", incomingRequest);

/**
 * Replays the reported sequence with each supported spoken currency alias.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A fragment or clarification discarded a previously captured field.
 */
function reportedConversation(): void {
  for (const alias of ["USDC", "U S D C", "USD Coin"]) {
    const opened = draftTurn("I'm sending money.");
    assert.equal(opened.reply, "Sure. Who would you like to send money to?");
    const recipient = draftTurn("My mom.", opened.context);
    assert.equal(recipient.reply, "How much would you like to send?");
    const amount = draftTurn(`100 ${alias}.`, recipient.context);
    assert.equal(amount.context.payment.contactId, "mom");
    assert.equal(amount.context.payment.amountUsdc, "100000000");
    assert.equal(amount.context.sendingCurrency, "USDC");
    assert.equal(amount.reply, "Should your mom receive USDC or Indian rupees?");
    for (const fragment of ["Um, actually...", "My...", "I'm sending", "U S D."]) {
      assert.equal(conversationTurn(fragment, amount.context, CONTACTS).intent, "FRAGMENT");
    }
    assert.equal(conversationTurn("Which agent is better?", amount.context, CONTACTS).intent, "AGENT_QUESTION");
    const unclearPayout = draftTurn("UST.", amount.context);
    assert.match(unclearPayout.reply, /receiving currency/);
    assert.equal(unclearPayout.context.payment.amountUsdc, "100000000");
    const receiving = draftTurn("Indian rupees.", unclearPayout.context);
    assert.equal(receiving.context.receivingCurrency, "INR");
    assert.equal(receiving.context.payment.amountInrPaise, null);
    const corrected = draftTurn("Actually make it 200.", receiving.context);
    assert.equal(corrected.context.payment.amountUsdc, "200000000");
    assert.equal(corrected.context.payment.contactId, "mom");
    assert.equal(corrected.context.receivingCurrency, "INR");
    assert.equal(conversationTurn("Never mind.", corrected.context, CONTACTS).intent, "CANCELLATION");
    const repeated = draftTurn("Send five thousand five thousand USDC to Mom.", corrected.context);
    assert.equal(repeated.context.payment.amountUsdc, "5000000000");
    const unsupported = draftTurn("Actually make it 200 UST.", repeated.context);
    assert.equal(unsupported.context.sendingCurrency, "USDC");
    assert.equal(unsupported.context.payment.amountUsdc, null);
    assert.equal(unsupported.reply, "Did you mean 200 USDC?");
    const explicitlyNamed = draftTurn("I'm sending money with USDC.", unsupported.context);
    assert.equal(explicitlyNamed.context.payment.amountUsdc, "200000000");
    assert.equal(explicitlyNamed.context.sendingCurrency, "USDC");
  }
}
test("typed and finalized speech wording share recipient, USDC and receiving currency across turns", reportedConversation);

/**
 * Replaces the transport buffer halfway through an active payment conversation.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - A reconnect loses a field or dispatches a duplicate transcript.
 */
function reconnectDraft(): void {
  const first = draftTurn("I'm sending money.");
  const contact = draftTurn("My mom.", first.context);
  const prior = draftTurn("100 USDC.", contact.context);
  const reconnected = createTurnBuffer();
  reconnected.activity(100);
  reconnected.revise("Indian", 0.2, 130);
  assert.equal(reconnected.boundary(200), null);
  reconnected.revise("Indian rupees.", 0.95, 200);
  assert.equal(reconnected.commit("Indian rupees.", 240), true);
  assert.equal(reconnected.commit("Indian rupees.", 250), false);
  const boundary = reconnected.boundary(450);
  assert.ok(boundary && typeof boundary === "object");
  const next = draftTurn(boundary.text, prior.context);
  assert.equal(next.context.payment.contactId, "mom");
  assert.equal(next.context.payment.amountUsdc, "100000000");
  assert.equal(next.context.sendingCurrency, "USDC");
  assert.equal(next.context.receivingCurrency, "INR");
  assert.equal(reconnected.boundary(600), null);
}

test("a reconnect replaces transcript buffers while retaining the active draft", reconnectDraft);

/**
 * Covers a request with a relationship nickname and purpose without producing an outgoing payment.
 * Inputs: None. Returns: Nothing. Errors: AssertionError on a missing field or changed intent.
 */
function requestPreviewWithPurpose(): void {
  const { context } = draftTurn("Request 5,000 rupees from my mom for rent.");
  assert.equal(context.intent, "REQUEST");
  assert.equal(context.payment.contactId, "mom");
  assert.equal(context.amount.amountInrPaise, "500000");
  assert.equal(context.purpose, "rent");
  assert.equal(context.payment.authority, false);
}

test("a request preview retains the payer, INR amount, and purpose without payment authority", requestPreviewWithPurpose);

/** Exercises the salary and alternative-payee transcripts with no wallet or provider side effects. */
test("a pay-first salary draft keeps its payee and alternative payees require clarification", () => {
  const contacts = [{ id: "asha", name: "Asha", upi: "asha@fixture" }, { id: "meera", name: "Meera", upi: "meera@fixture" }];
  const salaryText = "Pay Asha 100 rupees for salary.";
  const salaryTurn = conversationTurn(salaryText, null, contacts);
  const salary = mergeDraft(null, salaryTurn, {
    prompt: salaryTurn.text, contacts, lastPayment: null, form: null, selectedContactId: null,
  }).draft;
  assert.equal(salary.payment.contactId, "asha");
  assert.equal(salary.payment.amountInrPaise, "10000");
  assert.equal(salary.purpose, "salary");
  assert.equal(salary.payment.authority, false);

  const choiceText = "Send 100 rupees to Asha or Meera.";
  const choiceTurn = conversationTurn(choiceText, null, contacts);
  const choice = mergeDraft(null, choiceTurn, {
    prompt: choiceTurn.text, contacts, lastPayment: null, form: null, selectedContactId: null,
  }).draft;
  assert.equal(choice.payment.contactId, null);
  assert(choice.payment.issues.some((issue) => issue.field === "recipient"));
  assert.equal(reviewPayment(choice.payment, null, null, BigInt(0), null).readyToAuthorize, false);
});
