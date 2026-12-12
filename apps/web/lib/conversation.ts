import {
  compilePaymentDraft, formatRupees, formatUsdc, normalizePaymentCurrency, readPaymentQuantity, redactForModel, resolveContact,
  type CompileInput, type CompileResult, type ConversationIntent, type DraftIssue, type PaymentDraft,
  type SessionContact, type VoiceSession,
} from "@payblo/shared";
import { incompleteSpeech, voiceAction, withoutGreeting } from "./voice-turn.ts";

type Topic = "receive" | "fees" | "recap" | "greeting" | "capabilities" | "thanks";
type Update = "amount" | "recipient" | "currency" | "receiving" | "preference" | "purpose";

export type ConversationTurn = {
  intent: ConversationIntent | "FRAGMENT";
  text: string;
  topic?: Topic;
  update?: Update;
  value?: string;
  purpose?: string;
};

type Currency = "USDC" | "INR";
type Missing = "recipient" | "amount" | "currency" | "receivingCurrency";

/** The editable fields and their single validated payment projection. */
export type ConversationDraft = {
  intent: "SEND" | "REQUEST";
  payment: PaymentDraft;
  recipient: string | null;
  amount: Pick<PaymentDraft, "amountUsdc" | "amountInrPaise">;
  pendingAmount: string | null;
  pendingAsset: string | null;
  sendingCurrency: "USDC" | null;
  receivingCurrency: Currency | null;
  purpose: string | null;
  missing: readonly Missing[];
  lastQuestion: Missing | null;
};

export type ConversationState = {
  intent: "SEND" | "REQUEST" | "QUESTION" | "UNKNOWN";
  draft: ConversationDraft | null;
  confirmation: VoiceSession;
};

/**
 * Builds safe conversation diagnostics with no names, identifiers, or amounts.
 *
 * Inputs:
 *   state - Conversation snapshot.
 *
 * Returns: Field-presence flags, confirmation state, and missing slot names.
 *
 * Errors: None.
 */
export function traceDraft(state: ConversationState) {
  const draft = state.draft;
  return {
    intent: state.intent, confirmation: state.confirmation.state, active: draft?.intent ?? null,
    hasRecipient: Boolean(draft?.payment.contactId), hasAmount: draft !== null && (draftAmount(draft.payment) !== null || draft.pendingAmount !== null),
    hasSendingCurrency: Boolean(draft?.sendingCurrency), hasReceivingCurrency: Boolean(draft?.receivingCurrency),
    unresolvedAsset: Boolean(draft?.pendingAsset), missing: draft?.missing ?? [], lastQuestion: draft?.lastQuestion ?? null,
  };
}

const PAYMENT_HEAD = /^(?:(?:um+|uh+|please)[,\s]+)*(?:(?:can|could|would) you\s+|i (?:want|need|would like) to\s+|(?:i(?:'m| am)|we(?:'re| are))\s+)?(?:send(?:ing)?|pay(?:ing)?|transfer(?:ring)?|mov(?:e|ing)|remit(?:ting)?)\b/i;
const AMOUNT_EDIT = /^(?:(?:actually|sorry|no)[,\s]+)*(?:make it|change (?:it|the amount) to)[,\s]+/i;
const SLOT_ISSUES = new Set(["How much should Payblo send, in USDC or INR?", "Who should receive this payment?",
  "Specify the amount and currency.", "Specify the payment currency.", "Specify the receiving currency.",
  "Only INR payouts are available here."]);
const RECIPIENT_CHANGE = /^(?:(?:send|pay)\s+(?:it\s+)?to|(?:change|switch)\s+(?:the\s+)?recipient\s+to|(?:actually[,:]?\s+)?to)\s+(.+?)(?:\s+instead)?[.!]*$/i;
const CURRENCY_CHANGE = /^(?:(?:actually|no)[,:]?\s+)*(?:(?:use|i meant|make it|in|change (?:the )?currency to)\s+)?(USDC|INR|rupees?|UST|USDT|USD|dollars?)(?:\s+instead)?[.!]*$/i;
const PURPOSE = /\s+for\s+(?:(?:my|her|his|their|the)\s+)?((?:tuition|rent|school fees|medical bills|bills|a gift|groceries|family support|salary|payroll)\b[^.!?]{0,70})[.!?]*$/i;
const PURPOSE_UPDATE = /^(?:(?:no|nope|actually|sorry)[,.!\s]+)*(?:(?:that's|that is|it's|it is|it was|this is|the payment is)\s+for|(?:the\s+)?purpose is)\s+([^.!?]{1,80})[.!?]*$/i;

/**
 * Classifies finalized speech and reads only explicit conversational updates.
 *
 * Inputs:
 *   raw - Final transcript from the active microphone session.
 *   active - The current conversation draft, if present.
 *   contacts - Local contacts used to match a short recipient answer.
 *
 * Returns: A typed conversational turn without executing any action.
 *
 * Errors: None.
 */
export function conversationTurn(raw: string, active: ConversationDraft | null, contacts: readonly SessionContact[]): ConversationTurn {
  const text = normalizePaymentCurrency(withoutGreeting(raw)).replace(/−/g, "-");
  const action = voiceAction(text);
  if (action === "cancel") return { intent: "CANCELLATION", text };
  if (incompleteSpeech(raw)) return { intent: "FRAGMENT", text };
  if (action === "confirm" && /^(?:yes[,\s]+)?confirm\b/i.test(text)) return { intent: "CONFIRMATION", text };
  if (action === "receive") return { intent: "CLARIFICATION", topic: "receive", text };
  if (/\bpayment history\b|\b(?:last|previous|past)\b.*\b(?:payments?|transfers?|sent|send)\b|\b(?:what|how much)\s+did i (?:send|pay)\b/i.test(text) &&
      !/\bsame\s+amount\s+as\b/i.test(text)) return { intent: "PAYMENT_HISTORY_QUESTION", text };
  if (/\b(?:what|which|why|recommend|who)\b.*\b(?:agent|settler)\b|\b(?:agent|settler)\b.*\b(?:recommend|suggest)\b/i.test(text)) {
    return { intent: "AGENT_QUESTION", text };
  }
  if (/\b(?:what|how much|tell me|show me)\b.*\b(?:fee|fees|exchange rate|rate|cost|charges?|conversion)\b/i.test(text)) {
    return { intent: "CLARIFICATION", topic: "fees", text };
  }
  if (/\b(?:what (?:did|do) you (?:understand|hear)|what have you got|read (?:it|that) back|summarize)\b/i.test(text)) {
    return { intent: "CLARIFICATION", topic: "recap", text };
  }
  if (/^(?:request|ask)\b|^(?:(?:can|could|would) you|i (?:want|need) to)\s+(?:request|ask)\b|\b(?:request money|[a-z]+ owes me|send me (?:money|some|\d+))\b/i.test(text)) {
    const purpose = /\s+for\s+([\p{L}][\p{L} '’-]{0,69})[.!?]*$/iu.exec(text);
    return purpose?.[1] === undefined ? { intent: "REQUEST_INTENT", text }
      : { intent: "REQUEST_INTENT", text: text.slice(0, purpose.index), purpose: purpose[1] };
  }
  const purpose = PURPOSE_UPDATE.exec(text)?.[1];
  if (purpose !== undefined) return { intent: "UPDATE_DRAFT", update: "purpose", value: purpose, text };
  if (/^(?:she|he|they|the recipient|my (?:mom|dad|brother|sister))\s+(?:needs?|wants?|should receive)\s+(USDC|rupees?|INR)[.!]*$/i.test(text)) {
    return { intent: "UPDATE_DRAFT", update: "receiving", value: /\busdc\b/i.test(text) ? "USDC" : "INR", text };
  }
  if (/^(?:use|pick|choose|go with|give me)\s+(?:the\s+)?(?:cheaper|cheapest|best rate|best price|most reliable|safest|balanced)(?:\s+(?:one|option))?[.!]*$/i.test(text)) {
    const value = /balanced/i.test(text) ? "balanced" : /reliable|safest/i.test(text) ? "most reliable" : "best rate";
    return { intent: "UPDATE_DRAFT", update: "preference", value, text };
  }
  const recipient = RECIPIENT_CHANGE.exec(text)?.[1];
  if (recipient !== undefined && (active !== null || /\bit\b|\binstead\b|^to\b|^change\b|^switch\b/i.test(text)) &&
      /^[\p{L}][\p{L} .'-]{0,39}$/u.test(recipient)) {
    return { intent: "UPDATE_DRAFT", update: "recipient", value: recipient.trim(), text };
  }
  const currency = CURRENCY_CHANGE.exec(text)?.[1];
  if (currency !== undefined) {
    return { intent: "UPDATE_DRAFT", update: "currency", value: /^rupees?$/i.test(currency) ? "INR" : currency.toUpperCase(), text };
  }
  const amountText = text.replace(AMOUNT_EDIT, "");
  if (action === "revise" || amountText !== text || (active !== null && amountAnswer(amountText) !== null)) {
    return { intent: "UPDATE_DRAFT", update: "amount", value: amountText, text };
  }
  const paymentHead = PAYMENT_HEAD.exec(text);
  const paymentText = paymentHead === null ? text
    : (/\bpay(?:ing)?$/i.test(paymentHead[0]) ? "Pay" : "Send") + text.slice(paymentHead[0].length);
  if (action === "payment" || paymentHead !== null) {
    const statedPurpose = PURPOSE.exec(paymentText);
    return statedPurpose?.[1] === undefined
      ? { intent: "PAYMENT_INTENT", text: paymentText }
      : { intent: "PAYMENT_INTENT", text: paymentText.slice(0, statedPurpose.index), purpose: statedPurpose[1] };
  }
  if (/^(?:thanks?|thank you)[.!\s]*$/i.test(text)) return { intent: "GENERAL_CONVERSATION", topic: "thanks", text };
  if (/^(?:what can you do|how can you help|help me|what do you do)[.!?\s]*$/i.test(text)) {
    return { intent: "GENERAL_CONVERSATION", topic: "capabilities", text };
  }
  if (text === "" || /^(?:hi|hey|hello|good (?:morning|afternoon|evening)|how are you)[.!?\s]*$/i.test(text)) {
    return { intent: "GENERAL_CONVERSATION", topic: "greeting", text };
  }
  const contactAnswer = text.replace(/[.!]+$/, "").replace(/^my\s+/i, "");
  if (active !== null && (active.payment.contactId === null || active.lastQuestion === "recipient") &&
      /^[\p{L}][\p{L} .'-]{0,39}$/u.test(contactAnswer) &&
      (resolveContact(contactAnswer, contacts).ok || active.lastQuestion === "recipient" && (/^my\s+/i.test(text) || /^[\p{Lu}][\p{L}'-]+$/u.test(contactAnswer)))) {
    return { intent: "UPDATE_DRAFT", update: "recipient", value: contactAnswer, text };
  }
  return { intent: "UNKNOWN", text };
}

/**
 * Converts explicitly stated request fields into input for the read-only draft compiler.
 *
 * Inputs:
 *   text - An utterance routed to the incoming-money flow.
 *
 * Returns: Compiler text. The caller retains the separate request intent type.
 *
 * Errors: None. Missing fields stay missing.
 */
export function requestInstruction(text: string): string {
  const stated = /\b(?:request|ask for|send me)\s+(.+?)(?:\s+from\s+([\p{L}][\p{L} '-]{0,39}))?[.!?]*$/iu.exec(text);
  const payer = stated?.[2] ?? /\bask\s+([\p{L}][\p{L} '-]{0,39}?)\s+to send\b/iu.exec(text)?.[1];
  return `Send ${stated?.[1] ?? "money"}${payer === undefined ? "" : ` to ${payer.replace(/^my\s+/i, "")}`}`;
}

/**
 * Reads one amount response and keeps an unsupported unit separate from a missing unit.
 *
 * Inputs:
 *   text - A standalone amount or an explicit amount correction.
 *
 * Returns: A validated quantity with its stated unit, or null.
 *
 * Errors: None. Invalid quantities carry a compiler issue.
 */
function amountAnswer(raw: string) {
  const value = raw.replace(/[.!?]+$/, "").trim();
  const bare = readPaymentQuantity(value, "USDC");
  if (bare !== null) return { reading: bare, currency: null, asset: null };
  const unit = /\s+(usdc|inr|rupees?|usd|dollars?|bucks|ust|usdt|tether|btc|bitcoin|eth|ether|eur|euros?|gbp|pounds?|sgd|cad|aud|jpy)$/i.exec(value) ??
    /\s+([A-Z]{2,8})$/.exec(value);
  const asset = unit?.[1]?.toUpperCase() ?? (/^\$/.test(value) ? "USD" : null);
  const currency: Currency | null = asset === "USDC" ? "USDC" : /^(?:INR|RUPEES?)$/.test(asset ?? "") ? "INR" : null;
  const token = value.slice(0, unit?.index ?? value.length).replace(/^\$\s*/, "");
  const reading = readPaymentQuantity(token, currency ?? "USDC");
  return reading === null ? null : { reading, currency, asset };
}

/**
 * Lists only the absent or unsupported fields on an editable draft.
 *
 * Inputs:
 *   draft - Current extracted fields.
 *
 * Returns: Missing fields in the order the assistant should ask about them.
 *
 * Errors: None.
 */
function missingFields(draft: ConversationDraft): Missing[] {
  const missing: Missing[] = [];
  if (draft.payment.contactId === null) missing.push("recipient");
  if (draft.pendingAsset !== null || draft.pendingAmount !== null && draft.payment.amountUsdc === null && draft.payment.amountInrPaise === null) {
    missing.push("currency");
  } else if (draft.payment.amountUsdc === null && draft.payment.amountInrPaise === null) missing.push("amount");
  if (draft.intent === "SEND" && draft.receivingCurrency !== "INR") missing.push("receivingCurrency");
  return missing;
}

/**
 * Formats the known amount without guessing a rate or re-reading prior text.
 *
 * Inputs:
 *   payment - The current deterministic payment projection.
 *
 * Returns: Amount and denomination, or null.
 *
 * Errors: None. Compiler amounts are canonical integers.
 */
export function draftAmount(payment: PaymentDraft): string | null {
  if (payment.amountUsdc !== null) return `${formatUsdc(BigInt(payment.amountUsdc))} USDC`;
  if (payment.amountInrPaise !== null) return `${formatRupees(BigInt(payment.amountInrPaise))} rupees`;
  return null;
}

/**
 * Selects one question from the structured draft.
 *
 * Inputs:
 *   draft - Updated draft with its explicit blockers.
 *
 * Returns: Local response and the field that response asks for.
 *
 * Errors: None.
 */
export function draftReply(draft: ConversationDraft): { text: string; question: Missing | null } {
  const blocking = draft.payment.issues.find((issue) => !SLOT_ISSUES.has(issue.text));
  if (blocking !== undefined) {
    if (blocking.field === "recipient") return {
      text: blocking.kind === "AMBIGUOUS" ? "Which saved contact did you mean?"
        : blocking.text.startsWith("Save ") ? "I couldn’t find that contact. Save them or choose another recipient." : blocking.text,
      question: "recipient",
    };
    return { text: blocking.text, question: blocking.field === "currency" ? "currency" : blocking.field === "amount" ? "amount" : null };
  }
  const question = draft.missing[0] ?? null;
  if (question === "recipient") return { text: draft.intent === "REQUEST" ? "Who would you like to request money from?" : "Sure. Who would you like to send money to?", question };
  if (question === "amount") return { text: draft.intent === "REQUEST" ? "How much would you like to request?" : "How much would you like to send?", question };
  if (question === "currency") return { text: draft.pendingAmount === null ? "Which currency did you mean, USDC or INR?"
    : `Which currency did you mean for ${draft.pendingAmount}, USDC or INR?`, question };
  if (question === "receivingCurrency") {
    if (draft.receivingCurrency === "USDC") return { text: "This checkout supports payouts in Indian rupees. Should the recipient receive INR?", question };
    const recipient = draft.recipient?.toLowerCase() === "mom" ? "your mom" : "the recipient";
    return { text: `Should ${recipient} receive USDC or Indian rupees?`, question };
  }
  const amount = draftAmount(draft.payment);
  return { text: draft.intent === "REQUEST" ? `I drafted a request for ${amount}. Review it before sending.`
    : `I have a draft for ${amount}. I don’t have a verified quote yet.`, question: null };
}

/**
 * Merges compiler-validated fields and explicit slot answers without replaying earlier text.
 *
 * Inputs:
 *   previous - Active editable draft, or null for a new conversation.
 *   turn - Classified and normalized input.
 *   input - Compiler contacts, selection, form, and authorized payment history.
 *   compile - Deterministic compilation for the exact finalized input.
 *
 * Returns: One merged draft, its financial projection, and compiler evidence.
 *
 * Errors: None. Unknown or unsupported fields stay blocked.
 */
export function mergeDraft(previous: ConversationDraft | null, turn: ConversationTurn, input: CompileInput,
  compile: typeof compilePaymentDraft = compilePaymentDraft): {
  draft: ConversationDraft; compiled: CompileResult; reply: string;
} {
  const intent = turn.intent === "REQUEST_INTENT" ? "REQUEST" : turn.intent === "PAYMENT_INTENT" ? "SEND" : previous?.intent ?? "SEND";
  const prior = previous?.intent === intent ? previous : null;
  const full = turn.intent === "PAYMENT_INTENT" || turn.intent === "REQUEST_INTENT" || input.form !== null;
  const prompt = turn.intent === "REQUEST_INTENT" ? requestInstruction(turn.text) : full ? turn.text : "";
  const compiled = compile({ ...input, prompt, selectedContactId: full ? input.selectedContactId : null });
  const found = compiled.draft;
  const payment = { ...(prior?.payment ?? found), ...prior?.amount };
  const incoming = found.issues.filter((issue) => !SLOT_ISSUES.has(issue.text));
  const priorIssues = prior?.payment.issues.filter((issue) => !SLOT_ISSUES.has(issue.text)) ?? [];
  const replaced = new Set<DraftIssue["field"]>();
  let recipient = prior?.recipient ?? null;
  let pendingAmount = prior?.pendingAmount ?? null;
  let pendingAsset = prior?.pendingAsset ?? null;
  let sendingCurrency = prior?.sendingCurrency ?? null;
  let receivingCurrency = input.form !== null ? "INR" as const : prior?.receivingCurrency ?? null;
  let purpose = turn.purpose ?? prior?.purpose ?? null;
  let acknowledgement = "";

  if (full && (found.contactId !== null || compiled.recipient !== null || incoming.some((issue) => issue.field === "recipient"))) {
    replaced.add("recipient");
    payment.contactId = found.contactId;
    payment.contactName = found.contactName;
    recipient = found.contactName ?? compiled.recipient;
  }
  if (full && found.preferenceSource !== "DEFAULT") {
    replaced.add("preference");
    payment.preference = found.preference;
    payment.preferenceSource = found.preferenceSource;
    payment.notes = found.notes;
  }
  if (found.maxFeeUsdc !== null) { payment.maxFeeUsdc = found.maxFeeUsdc; replaced.add("fee"); }
  if (found.maxDebitUsdc !== null) { payment.maxDebitUsdc = found.maxDebitUsdc; replaced.add("debit"); }
  if (found.expirySource !== "DEFAULT" || found.expirySeconds === null) {
    payment.expirySeconds = found.expirySeconds;
    payment.expirySource = found.expirySource;
    replaced.add("expiry");
  }
  if (found.amountUsdc !== null || found.amountInrPaise !== null) {
    replaced.add("amount");
    replaced.add("currency");
    payment.amountUsdc = found.amountUsdc;
    payment.amountInrPaise = found.amountInrPaise;
    pendingAmount = pendingAsset = null;
    if (found.amountUsdc !== null) sendingCurrency = "USDC";
    if (found.amountInrPaise !== null) receivingCurrency = "INR";
  }

  const head = prompt.replace(PAYMENT_HEAD, "").trim();
  const leading = head.split(/\s+(?:to|from|with|using|for)\s+/i)[0]?.trim() ?? "";
  const declared = /^(?:money\s+in\s+|in\s+)?(USDC|INR|rupees?)[.!?]*$/i.exec(leading)?.[1] ??
    /\b(?:in|using|with)\s+(USDC|INR|rupees?)\b/i.exec(head)?.[1];
  if (declared !== undefined && /^usdc$/i.test(declared)) sendingCurrency = "USDC";
  const amount = turn.update === "amount" ? amountAnswer(turn.value ?? "") :
    full && found.amountUsdc === null && found.amountInrPaise === null && !incoming.some((issue) => issue.field === "amount") ? amountAnswer(leading) : null;

  if (amount !== null) {
    replaced.add("amount");
    if ("kind" in amount.reading) incoming.push(amount.reading);
    else {
      const unit = amount.currency ?? (amount.asset === null && pendingAsset === null
        ? payment.amountInrPaise !== null ? "INR" : sendingCurrency : null);
      const quantity = amount.reading.quantity;
      if (unit !== null) {
        const checked = readPaymentQuantity(quantity, unit);
        if (checked !== null && "minorUnits" in checked) {
          payment.amountUsdc = unit === "USDC" ? checked.minorUnits : null;
          payment.amountInrPaise = unit === "INR" ? checked.minorUnits : null;
          if (unit === "USDC") sendingCurrency = unit;
          else receivingCurrency = unit;
          pendingAmount = pendingAsset = null;
          replaced.add("currency");
          if (turn.update === "amount" && prior !== null && draftAmount(prior.payment) !== null) {
            acknowledgement = `Okay, I changed it to ${draftAmount(payment)}.`;
          }
        } else if (checked !== null) incoming.push(checked);
      } else {
        pendingAmount = quantity;
        pendingAsset = amount.asset ?? pendingAsset;
        if (pendingAsset !== null) replaced.add("currency");
      }
    }
  } else if (turn.update === "amount") {
    replaced.add("amount");
    incoming.push({ kind: "NEEDS_CLARIFICATION", field: "amount", text: "Which amount should Payblo use? Name one." });
  } else if (full && incoming.some((issue) => issue.field === "currency")) {
    // Preserve known fields while keeping the new unresolved amount out of review.
    pendingAmount = null;
    pendingAsset = "UNKNOWN";
    replaced.add("currency");
  }

  if (turn.update === "recipient" && turn.value !== undefined) {
    replaced.add("recipient");
    recipient = turn.value.replace(/^my\s+/i, "");
    const resolved = resolveContact(recipient, input.contacts);
    payment.contactId = resolved.ok ? resolved.contact.id : null;
    payment.contactName = resolved.ok ? resolved.contact.name : null;
    if (!resolved.ok) incoming.push({ kind: resolved.reason === "AMBIGUOUS" ? "AMBIGUOUS" : "NEEDS_CLARIFICATION",
      field: "recipient", text: resolved.reason === "AMBIGUOUS" ? "Choose one saved contact." : "Save the recipient as a contact first." });
  }
  const declaredUnit = declared === undefined ? null : /^usdc$/i.test(declared) ? "USDC" : "INR";
  const unit = turn.value === "INR" || turn.value === "USDC" ? turn.value : declaredUnit;
  if (turn.update === "currency" && unit === null && prior?.lastQuestion === "receivingCurrency" &&
      /^(?:UST|USDT|USD|dollars?)[.!]*$/i.test(turn.text)) {
    return { draft: prior, compiled, reply: "I couldn’t verify that receiving currency. Should the recipient receive USDC or Indian rupees?" };
  }
  if (turn.update === "currency" && unit === null && turn.value !== undefined) {
    pendingAsset = turn.value;
    replaced.add("currency");
  }
  if (unit !== null && (turn.update === "receiving" || turn.update === "currency" || declaredUnit !== null)) {
    if (turn.update === "receiving" || prior?.lastQuestion === "receivingCurrency" && /^(?:USDC|INR|rupees?)[.!]*$/i.test(turn.text)) {
      receivingCurrency = unit;
      if (unit === "INR") acknowledgement = "Got it. I’ll compare settlement agents when verified quotes are available.";
    } else {
      const quantity = pendingAmount;
      const checked = quantity === null ? null : readPaymentQuantity(quantity, unit);
      replaced.add("currency");
      pendingAsset = null;
      if (unit === "USDC") sendingCurrency = unit;
      else receivingCurrency = unit;
      if (checked !== null && "minorUnits" in checked) {
        payment.amountUsdc = unit === "USDC" ? checked.minorUnits : null;
        payment.amountInrPaise = unit === "INR" ? checked.minorUnits : null;
        pendingAmount = null;
        // Currency clarification must not clear a separate amount conflict.
      } else if (checked !== null) incoming.push(checked);
    }
  }
  if (turn.update === "preference") {
    replaced.add("preference");
    payment.preference = turn.value === "balanced" ? "BALANCED" : turn.value === "best rate" ? "AGGRESSIVE" : "CONSERVATIVE";
    payment.preferenceSource = "EXPLICIT_PROMPT";
    payment.notes = found.notes.filter((note) => !note.startsWith("Preference defaults"));
    acknowledgement = turn.value === "balanced" ? "I’ll balance cost and reliability."
      : turn.value === "best rate" ? "I’ll prioritize the best rate." : "I’ll prioritize reliability.";
  }
  if (turn.update === "purpose") {
    purpose = turn.value ?? purpose;
    acknowledgement = "I’ve added the purpose to your draft.";
  }

  const issues = [...priorIssues.filter((issue) => issue.field === undefined || !replaced.has(issue.field)), ...incoming];
  if ((pendingAmount !== null || pendingAsset !== null) && !issues.some((issue) => issue.field === "currency") && pendingAsset !== null) {
    const text = pendingAsset === "UST" && pendingAmount !== null ? `Did you mean ${pendingAmount} USDC?`
      : /^(?:USD|DOLLARS?|BUCKS)$/.test(pendingAsset) && pendingAmount !== null ? `${pendingAmount} dollars is not a settlement asset. Say USDC or INR.`
      : "I couldn’t verify that currency. Did you mean USDC or INR?";
    issues.push({ kind: "NEEDS_CLARIFICATION", field: "currency", text });
  }
  const knownAmount = { amountUsdc: payment.amountUsdc, amountInrPaise: payment.amountInrPaise };
  const draft: ConversationDraft = { intent, payment, recipient, amount: knownAmount, pendingAmount, pendingAsset, sendingCurrency, receivingCurrency,
    purpose, missing: [], lastQuestion: prior?.lastQuestion ?? null };
  draft.missing = missingFields(draft);
  if (!issues.some((issue) => issue.field === "amount" || issue.field === "currency") && pendingAmount !== null && pendingAsset === null) {
    issues.push({ kind: "NEEDS_CLARIFICATION", text: "Specify the payment currency." });
  }
  if (draft.missing.includes("amount")) issues.push({ kind: "NEEDS_CLARIFICATION", text: "Specify the amount and currency." });
  if (draft.missing.includes("recipient")) issues.push({ kind: "NEEDS_CLARIFICATION", text: "Who should receive this payment?" });
  if (intent === "SEND" && receivingCurrency !== "INR") issues.push({ kind: receivingCurrency === "USDC" ? "UNSUPPORTED" : "NEEDS_CLARIFICATION",
    text: receivingCurrency === "USDC" ? "Only INR payouts are available here." : "Specify the receiving currency." });
  // An unresolved amount never becomes the numeric amount in the payment review.
  const blockedMoney = pendingAmount !== null || pendingAsset !== null || issues.some((issue) => issue.field === "amount" || issue.field === "currency");
  const validated = { ...payment, amountUsdc: blockedMoney ? null : payment.amountUsdc,
    amountInrPaise: blockedMoney ? null : payment.amountInrPaise, issues, authority: false as const };
  draft.payment = validated;
  draft.missing = missingFields(draft);
  const reply = draftReply(draft);
  draft.lastQuestion = reply.question;
  return { draft, compiled, reply: acknowledgement === "" ? reply.text : reply.question === null ? acknowledgement : `${acknowledgement} ${reply.text}` };
}

/**
 * Builds the minimum redacted text and shape sent for advisory classification.
 *
 * Inputs:
 *   utterance - Finalized recognition text.
 *   active - Local conversation draft.
 *   contacts - Saved names and private contact details, used to redact text locally.
 *
 * Returns: A bounded utterance and field-presence flags.
 *
 * Errors: None.
 */
export function interpretationInput(utterance: string, active: ConversationDraft | null, contacts: readonly SessionContact[]) {
  let text = redactForModel(utterance, contacts);
  for (const contact of contacts) {
    const escaped = contact.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (escaped !== "") text = text.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "giu"), "$1[contact]");
  }
  return {
    utterance: text.slice(0, 480),
    hasDraft: active !== null,
    missingRecipient: active !== null && active.payment.contactId === null,
    missingAmount: active !== null && active.amount.amountUsdc === null && active.amount.amountInrPaise === null && active.pendingAmount === null,
  };
}
