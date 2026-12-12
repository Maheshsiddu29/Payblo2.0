/**
 * Payment intent compiler, adapted from Mandate's draft compiler.
 *
 * Mandate, Copyright 2026 Mandate contributors, Apache License 2.0.
 * https://github.com/Maheshsiddu29/Mandate
 * prompt-to-draft.ts, money-language.ts, compiler.ts, draft-validator.ts,
 * and strict-json.ts at the commits recorded in the Payblo README.
 *
 * A draft is advice. It has no signature and it cannot submit POST /intents
 * by itself. Amounts are integers. USDC uses 6 decimal places. INR uses paise.
 */

import { UINT256_MAX, amountToDecimalString, assertUint256 } from "./amounts.ts";
import { ProtocolCode, ProtocolError } from "./errors.ts";
import { type Address, type RiskPreference, parseAddress } from "./protocol.ts";

const USDC_DECIMALS = 6;
const INR_DECIMALS = 2;
const USDC_SCALE = 1_000_000n;
const PAISE_SCALE = 100n;
/** Matches the settler quote lifetime. The vault stores an absolute unix deadline. */
const DEFAULT_EXPIRY_SECONDS = 900n;
const MAX_EXPIRY_SECONDS = 900n;
const MAX_PROMPT_CHARS = 2_000;
const MAX_MODEL_CHARS = 4_000;

const RISK_PREFERENCES = ["CONSERVATIVE", "BALANCED", "AGGRESSIVE"] as const;

const WORD_AMOUNTS: Readonly<Record<string, bigint>> = {
  zero: 0n,
  one: 1n,
  two: 2n,
  three: 3n,
  four: 4n,
  five: 5n,
  six: 6n,
  seven: 7n,
  eight: 8n,
  nine: 9n,
  ten: 10n,
  eleven: 11n,
  twelve: 12n,
  thirteen: 13n,
  fourteen: 14n,
  fifteen: 15n,
  sixteen: 16n,
  seventeen: 17n,
  eighteen: 18n,
  nineteen: 19n,
  twenty: 20n,
  thirty: 30n,
  forty: 40n,
  fifty: 50n,
  sixty: 60n,
  seventy: 70n,
  eighty: 80n,
  ninety: 90n,
  hundred: 100n,
  thousand: 1000n,
};

const WORD = Object.keys(WORD_AMOUNTS).join("|");
const WORD_PHRASE = new RegExp(
  String.raw`\b((?:${WORD})(?:[\s-]+(?:and[\s-]+)?(?:${WORD}))*)\b`,
  "i",
);

const SKIP_NAMES = new Set([
  "the",
  "my",
  "a",
  "an",
  "me",
  "them",
  "someone",
  "using",
  "at",
  "for",
  "best",
  "most",
  "this",
  "that",
  "her",
  "him",
  "our",
  "your",
  "their",
  "some",
  "any",
  "last",
  "same",
  "receive",
  "amount",
  "send",
  "pay",
  "transfer",
  "payment",
  "rate",
  "agent",
]);

const OTHER_ASSETS = /^(?:ust|usdt|tether|btc|bitcoin|eth|ether|eur|euros?|gbp|pounds?|sgd|cad|aud|jpy)$/i;
const NON_ASSETS = /^(?:usdc|inr|usd|rupees?|paise|dollars?|bucks|to|from|for|at|or|and|with|by|of|in|as|per|on|only|now|please|using|before|after|minutes?|seconds?)$/i;

export const IssueKind = {
  AMBIGUOUS: "AMBIGUOUS",
  CONFLICT: "CONFLICT",
  NEEDS_CLARIFICATION: "NEEDS_CLARIFICATION",
  UNSUPPORTED: "UNSUPPORTED",
  INVALID: "INVALID",
} as const;

export type IssueKind = (typeof IssueKind)[keyof typeof IssueKind];

export type DraftIssue = {
  kind: IssueKind;
  text: string;
  /** Identifies the draft field that may resolve this issue on a later turn. */
  field?: "amount" | "currency" | "recipient" | "preference" | "fee" | "debit" | "expiry";
};

export type FieldSource = "EXPLICIT_PROMPT" | "MODEL" | "USER" | "DEFAULT" | "LAST_PAYMENT";

/** A saved payee. `upi` stays in the browser session and is never sent to a model. */
export type SessionContact = {
  id: string;
  name: string;
  upi: string;
};

export type PublicContact = {
  id: string;
  name: string;
};

export type LastPayment = {
  contactId: string;
  amountUsdc: string | null;
  amountInrPaise: string | null;
};

export type FormInput = {
  contactId: string | null;
  amount: string;
  currency: "USDC" | "INR";
  preference: RiskPreference | null;
  maxFeeUsdc: string | null;
};

export type PaymentDraft = {
  contactId: string | null;
  contactName: string | null;
  /** Native USDC units, canonical decimal string, or null when the customer did not name one. */
  amountUsdc: string | null;
  /** Paise, canonical decimal string, or null when the customer did not name an INR amount. */
  amountInrPaise: string | null;
  preference: RiskPreference;
  preferenceSource: FieldSource;
  /** Explicit fee ceiling in native USDC units. Not a quoted fee. */
  maxFeeUsdc: string | null;
  /** Explicit debit ceiling in native USDC units. Not a computed total. */
  maxDebitUsdc: string | null;
  /** Seconds after authorization, not a unix timestamp. */
  expirySeconds: string | null;
  expirySource: FieldSource;
  issues: readonly DraftIssue[];
  notes: readonly string[];
  authority: false;
};

export type CompileInput = {
  prompt: string;
  contacts: readonly SessionContact[];
  lastPayment: LastPayment | null;
  form: FormInput | null;
  selectedContactId: string | null;
};

export type ModelStatus = "NONE" | "ACCEPTED" | "REJECTED" | "TIMEOUT" | "UNAVAILABLE";

export type CompileResult = {
  draft: PaymentDraft;
  modelStatus: ModelStatus;
  /** The explicitly named recipient, including an unresolved contact. */
  recipient: string | null;
  /** How the words were read before the draft was built. */
  speech: SpeechPrep;
};

/** What the speech normalizer decided before the draft parser runs. */
export type SpeechPrep = {
  text: string;
  cancelled: boolean;
  repeatedPayment: boolean;
  ambiguousChoice: boolean;
  /** DOLLARS means the customer did not say USDC or INR. */
  currency: "USDC" | "INR" | "DOLLARS" | "NONE";
  /** Whole units of an unresolved dollar amount, after accidental repeats are collapsed. */
  unresolvedWhole: string | null;
  corrected: boolean;
};

export type DraftModel = {
  interpret(prompt: string, signal: AbortSignal): Promise<string>;
};

export type TrustedFx = {
  paiseNumerator: bigint;
  usdcDenominator: bigint;
  observedAt: bigint;
  maxAgeSeconds: bigint;
};

export type TrustedFee = {
  feeUsdc: bigint;
};

export type PaymentReview = {
  readyToAuthorize: boolean;
  blockers: readonly string[];
  contactName: string | null;
  settlementAsset: Address | null;
  maxDebitUsdc: bigint | null;
  maxFeeUsdc: bigint | null;
  minInrPaise: bigint | null;
  preference: RiskPreference;
  /** Absolute unix seconds the intent would expire, when a deadline can be named. */
  deadlineSeconds: bigint | null;
  authority: false;
};

/** Server-resolved destination for a saved contact or a payer's request. */
export type SavedDestination = { contactId: string; contactVersion: number } | { paymentRequestId: string };

/** Body of the execution API's POST /intents. Amounts are canonical integer strings. */
export type IntentSubmission = {
  idempotencyKey: string;
  settlementAsset: string;
  maxDebitUsdc: string;
  maxFeeUsdc: string;
  minInrPaise: string;
  riskPreference: RiskPreference;
  deadlineSeconds: string;
} & ({ recipient: string } | SavedDestination);

export type SubmitLock =
  | { phase: "pending"; key: string }
  | { phase: "settled"; key: string }
  | { phase: "failed"; key: string };

export const ExecutionEventKind = {
  QUOTE: "QUOTE",
  ENS: "ENS",
  JEV: "JEV",
  SETTLER: "SETTLER",
  PAYOUT: "PAYOUT",
  SETTLEMENT: "SETTLEMENT",
  HCS: "HCS",
} as const;

export type ExecutionEventKind = (typeof ExecutionEventKind)[keyof typeof ExecutionEventKind];

export type ExecutionEvent = {
  id: string;
  kind: ExecutionEventKind;
  title: string;
  detail: string;
};

type MoneyResult =
  | { ok: true; amount: bigint }
  | { ok: false; reason: "NEGATIVE" | "PRECISION" | "OVERFLOW" | "INVALID" | "ZERO" };

type FoundAmount = { amount: bigint; start: number; end: number };

/**
 * Formats an integer scaled by 10^digits. Trailing fractional zeros are omitted.
 *
 * Inputs:
 *   amount - Non-negative integer in minor units.
 *   digits - Decimal places. 6 for USDC and 2 for rupees.
 *
 * Returns:
 *   Decimal text. No float is used.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amount exceeds uint256.
 */
export function formatScaled(amount: bigint, digits: number): string {
  assertUint256(amount, "amount");
  const scale = 10n ** BigInt(digits);
  const whole = amount / scale;
  const frac = (amount % scale).toString().padStart(digits, "0").replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole.toString()}.${frac}`;
}

/**
 * Formats native USDC units for the review card.
 *
 * Inputs:
 *   amountUsdc - Native token units. 1 USDC is 1_000_000.
 *
 * Returns:
 *   Decimal USDC text without a currency sign.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amountUsdc is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amountUsdc exceeds uint256.
 */
export function formatUsdc(amountUsdc: bigint): string {
  return formatScaled(amountUsdc, USDC_DECIMALS);
}

/**
 * Formats paise as rupees.
 *
 * Inputs:
 *   amountInrPaise - Paise. 100 paise is 1 rupee.
 *
 * Returns:
 *   Decimal rupee text.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amountInrPaise is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amountInrPaise exceeds uint256.
 */
export function formatRupees(amountInrPaise: bigint): string {
  return formatScaled(amountInrPaise, INR_DECIMALS);
}

/**
 * Parses a decimal amount into minor units.
 *
 * Inputs:
 *   text - Digits with an optional fraction. Commas are already removed.
 *   digits - Allowed fractional digits.
 *
 * Returns:
 *   The minor-unit amount, or why it was rejected.
 *
 * Errors: None.
 */
function parseDecimalUnits(text: string, digits: number): MoneyResult {
  const trimmed = text.trim();
  if (trimmed.startsWith("-")) return { ok: false, reason: "NEGATIVE" };
  if (trimmed === "" || /e/i.test(trimmed)) return { ok: false, reason: "INVALID" };
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (match === null) return { ok: false, reason: "INVALID" };
  const frac = match[2] ?? "";
  if (frac.length > digits) return { ok: false, reason: "PRECISION" };
  const scale = 10n ** BigInt(digits);
  const whole = BigInt(match[1] ?? "0");
  let amount: bigint;
  try {
    amount = whole * scale + BigInt(frac.padEnd(digits, "0"));
  } catch {
    return { ok: false, reason: "INVALID" };
  }
  if (amount > UINT256_MAX) return { ok: false, reason: "OVERFLOW" };
  if (amount === 0n) return { ok: false, reason: "ZERO" };
  return { ok: true, amount };
}

/**
 * Parses a written whole-unit amount such as "twenty-five".
 *
 * Inputs:
 *   phrase - English number words. Hyphens are word breaks.
 *
 * Returns:
 *   The whole units, or null when a word is not a known number.
 *
 * Errors: None.
 */
function parseWords(phrase: string): bigint | null {
  let words = phrase
    .toLowerCase()
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((word) => word !== "" && word !== "and");
  if (words.length === 0) return null;
  for (let width = 1; width <= words.length / 2; width += 1) {
    if (words.length % width === 0 && words.every((word, index) => word === words[index % width])) {
      words = words.slice(0, width);
      break;
    }
  }
  if (words.filter((word) => word === "thousand").length > 1) return null;
  let total = 0n;
  let current = 0n;
  for (const word of words) {
    const value = WORD_AMOUNTS[word];
    if (value === undefined) return null;
    if (value === 100n || value === 1000n) {
      current = (current === 0n ? 1n : current) * value;
      if (value === 1000n) {
        total += current;
        current = 0n;
      }
    } else {
      current += value;
    }
  }
  total += current;
  return total;
}

/**
 * Turns a numeric or written token into minor units.
 *
 * Inputs:
 *   raw - The amount token, without the currency word.
 *   digits - Decimal places of that currency.
 *   signed - True when a minus sign was attached to the token.
 *
 * Returns:
 *   Minor units, or the rejection reason.
 *
 * Errors: None.
 */
function amountFromToken(raw: string, digits: number, signed: boolean): MoneyResult {
  if (signed) return { ok: false, reason: "NEGATIVE" };
  const cleaned = raw.trim().replace(/,/g, "");
  if (/[a-z]/i.test(cleaned)) {
    const words = parseWords(cleaned);
    if (words === null) return { ok: false, reason: "INVALID" };
    if (words === 0n) return { ok: false, reason: "ZERO" };
    const scale = 10n ** BigInt(digits);
    const amount = words * scale;
    if (amount > UINT256_MAX) return { ok: false, reason: "OVERFLOW" };
    return { ok: true, amount };
  }
  return parseDecimalUnits(cleaned, digits);
}

/**
 * Reads a whole amount answer with the compiler's sign, precision, and range checks.
 *
 * Inputs:
 *   text - A number or English number words without a currency.
 *   currency - Denomination for precision. USDC is also the limit for an unresolved amount.
 *
 * Returns: Canonical quantity and minor units, an issue, or null for non-amount text.
 *
 * Errors: None.
 */
export function readPaymentQuantity(text: string, currency: "USDC" | "INR"): { quantity: string; minorUnits: string } | DraftIssue | null {
  const value = text.trim().replace(/^−/, "-");
  const token = tokenBefore(value);
  if (token === null || token.raw.trim() !== value.replace(/^-\s*/, "")) return null;
  const digits = currency === "INR" ? INR_DECIMALS : USDC_DECIMALS;
  const parsed = amountFromToken(token.raw, digits, token.signed);
  return parsed.ok ? { quantity: formatScaled(parsed.amount, digits), minorUnits: parsed.amount.toString() } : moneyIssue(parsed.reason);
}

/**
 * Reads the amount token that ends immediately before a currency word.
 *
 * Inputs:
 *   before - Prompt text preceding the currency word.
 *
 * Returns:
 *   The token and whether a minus sign was attached, or null.
 *
 * Errors: None.
 */
function tokenBefore(before: string): { raw: string; signed: boolean } | null {
  const words = new RegExp(String.raw`(${WORD_PHRASE.source})\s*$`, "i").exec(before);
  const decimal = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*$/.exec(before);
  const choice =
    words !== null && (decimal === null || (words[0]?.length ?? 0) >= (decimal[0]?.length ?? 0))
      ? words
      : decimal;
  if (choice === null || choice[0] === undefined || choice.index === undefined) return null;
  const prefix = before.slice(0, choice.index);
  return { raw: choice[0], signed: /-\s*$/.test(prefix) };
}

/**
 * Collects currency amounts and records invalid money instead of dropping the sign.
 *
 * Inputs:
 *   text - The full prompt.
 *   pattern - Currency matcher. Group 1 is the currency word when present.
 *   digits - Decimal places, or 0 when the match is already paise.
 *   issues - Invalid amounts are appended here.
 *
 * Returns:
 *   Parsed amounts with the span of each match.
 *
 * Errors: None.
 */
function findAmounts(
  text: string,
  pattern: RegExp,
  digits: number,
  issues: DraftIssue[],
): FoundAmount[] {
  const found: FoundAmount[] = [];
  for (const match of text.matchAll(pattern)) {
    const token = match[1] ?? match[0] ?? "";
    const start = match.index ?? 0;
    if (token === "$" || token === "₹") {
      const after = text.slice(start + token.length);
      const numeric = /^\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)/.exec(after);
      if (numeric === null || numeric[1] === undefined) continue;
      const signed = text.slice(Math.max(0, start - 2), start).includes("-");
      const parsed = amountFromToken(numeric[1], digits, signed);
      if (!parsed.ok) {
        issues.push(moneyIssue(parsed.reason));
        continue;
      }
      found.push({ amount: parsed.amount, start, end: start + token.length + numeric[0].length });
      continue;
    }
    const parsedToken = tokenBefore(text.slice(0, start));
    if (parsedToken === null) continue;
    const parsed = amountFromToken(parsedToken.raw, digits, parsedToken.signed);
    if (!parsed.ok) {
      issues.push(moneyIssue(parsed.reason));
      continue;
    }
    found.push({ amount: parsed.amount, start: start - parsedToken.raw.length, end: start + token.length });
  }
  return found;
}

/**
 * Describes a rejected amount.
 *
 * Inputs:
 *   reason - Why the token was rejected.
 *
 * Returns:
 *   A blocking draft issue.
 *
 * Errors: None.
 */
function moneyIssue(reason: "NEGATIVE" | "PRECISION" | "OVERFLOW" | "INVALID" | "ZERO"): DraftIssue {
  if (reason === "NEGATIVE") return { kind: "INVALID", field: "amount", text: "Negative amounts are rejected." };
  if (reason === "ZERO") return { kind: "INVALID", field: "amount", text: "Zero amounts are rejected." };
  if (reason === "PRECISION") {
    return { kind: "INVALID", field: "amount", text: "That amount has more decimal places than the currency allows." };
  }
  if (reason === "OVERFLOW") return { kind: "INVALID", field: "amount", text: "That amount is larger than uint256." };
  return { kind: "INVALID", field: "amount", text: "That amount is not a valid number." };
}

/**
 * Removes contacts' private identifiers and any at-handle before a model sees text.
 *
 * Inputs:
 *   prompt - The customer's words. May contain a saved UPI.
 *   contacts - Session contacts. Only the identifier is stripped.
 *
 * Returns:
 *   Prompt text safe to send to a model. Display names are kept.
 *
 * Errors: None.
 */
export function redactForModel(prompt: string, contacts: readonly SessionContact[]): string {
  let redacted = prompt;
  for (const contact of contacts) {
    const upi = contact.upi.trim();
    if (upi.length < 3) continue;
    redacted = replaceAllCase(redacted, upi, contact.name);
  }
  return redacted.replace(/[^\s@]+@[^\s@]+/g, "[contact]");
}

/**
 * Replaces a literal string without treating it as a regular expression.
 *
 * Inputs:
 *   value - Text to search.
 *   needle - Exact characters to replace. Matching ignores case.
 *   replacement - Text to insert. This must not be an identifier.
 *
 * Returns:
 *   The replaced text.
 *
 * Errors: None.
 */
function replaceAllCase(value: string, needle: string, replacement: string): string {
  const lower = value.toLowerCase();
  const target = needle.toLowerCase();
  let out = "";
  let cursor = 0;
  let at = lower.indexOf(target, cursor);
  while (at !== -1) {
    out += value.slice(cursor, at) + replacement;
    cursor = at + needle.length;
    at = lower.indexOf(target, cursor);
  }
  return out + value.slice(cursor);
}

/**
 * Copies contacts without their UPI identifiers.
 *
 * Inputs:
 *   contacts - Session contacts.
 *
 * Returns:
 *   Id and display name only.
 *
 * Errors: None.
 */
export function publicContacts(contacts: readonly SessionContact[]): PublicContact[] {
  return contacts.map((contact) => ({ id: contact.id, name: contact.name }));
}

/**
 * Resolves one display name against the session book.
 *
 * Inputs:
 *   name - Name taken from the prompt or a chip.
 *   contacts - Session contacts. Matching uses the name, never the UPI.
 *
 * Returns:
 *   The public contact, or MISSING / AMBIGUOUS.
 *
 * Errors: None.
 */
export function resolveContact(
  name: string,
  contacts: readonly SessionContact[],
): { ok: true; contact: PublicContact } | { ok: false; reason: "MISSING" | "AMBIGUOUS" } {
  const wanted = normalizeName(name);
  if (wanted === "" || SKIP_NAMES.has(wanted)) return { ok: false, reason: "MISSING" };
  const hits = contacts.filter((contact) => normalizeName(contact.name) === wanted);
  if (hits.length > 1) return { ok: false, reason: "AMBIGUOUS" };
  const hit = hits[0];
  if (hit === undefined) return { ok: false, reason: "MISSING" };
  return { ok: true, contact: { id: hit.id, name: hit.name } };
}

/**
 * Folds a contact name for comparison.
 *
 * Inputs:
 *   name - Display name.
 *
 * Returns:
 *   Trimmed lowercase text.
 *
 * Errors: None.
 */
function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Builds an empty draft. Preference and expiry use the product defaults.
 *
 * Inputs: none.
 *
 * Returns:
 *   A draft that still needs a recipient and an amount. authority is false.
 *
 * Errors: None.
 */
function emptyDraft(): PaymentDraft {
  return {
    contactId: null,
    contactName: null,
    amountUsdc: null,
    amountInrPaise: null,
    preference: "BALANCED",
    preferenceSource: "DEFAULT",
    maxFeeUsdc: null,
    maxDebitUsdc: null,
    expirySeconds: amountToDecimalString(DEFAULT_EXPIRY_SECONDS),
    expirySource: "DEFAULT",
    issues: [],
    notes: ["Preference defaults to Balanced."],
    authority: false,
  };
}

/**
 * Deduplicates issues, keeping the first copy of each kind and sentence.
 *
 * Inputs:
 *   issues - Issues collected from the prompt, form, and checks.
 *
 * Returns:
 *   At most 12 issues.
 *
 * Errors: None.
 */
function uniqueIssues(issues: readonly DraftIssue[]): DraftIssue[] {
  const seen = new Set<string>();
  const out: DraftIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.kind}|${issue.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
    if (out.length === 12) break;
  }
  return out;
}

/**
 * True when two spans share a character.
 *
 * Inputs:
 *   start - Start index of the candidate.
 *   end - End index of the candidate.
 *   spans - Spans already claimed by a fee or debit constraint.
 *
 * Returns:
 *   True when the candidate overlaps a claimed span.
 *
 * Errors: None.
 */
function overlaps(start: number, end: number, spans: readonly { start: number; end: number }[]): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

/**
 * Reads one USDC ceiling from the first match of a pattern.
 *
 * Inputs:
 *   text - Prompt.
 *   pattern - Must capture the amount text in group 1.
 *   issues - Invalid amounts are appended here.
 *   field - The fee or debit field constrained by this ceiling.
 *
 * Returns:
 *   The ceiling and its span, or null when the phrase is absent.
 *
 * Errors: None.
 */
function ceiling(
  text: string,
  pattern: RegExp,
  issues: DraftIssue[],
  field: "fee" | "debit",
): { amount: bigint; start: number; end: number } | null {
  const match = pattern.exec(text);
  if (match === null || match[1] === undefined || match.index === undefined) return null;
  const signed = text.slice(Math.max(0, match.index - 2), match.index).includes("-");
  const parsed = amountFromToken(match[1], USDC_DECIMALS, signed || match[1].trim().startsWith("-"));
  if (!parsed.ok) {
    issues.push({ ...moneyIssue(parsed.reason), field });
    return null;
  }
  return { amount: parsed.amount, start: match.index, end: match.index + match[0].length };
}

/**
 * Collects recipient names from the supported command shapes.
 *
 * Inputs:
 *   text - Prompt with its original capitalization.
 *
 * Returns:
 *   Distinct names, excluding words that are not people.
 *
 * Errors: None.
 */
function recipientNames(text: string): string[] {
  const names: string[] = [];
  const patterns = [
    /\bto\s+([A-Za-z][A-Za-z'-]{0,40})\s+(?:and|or)\s+([A-Za-z][A-Za-z'-]{0,40})\b/gi,
    /\bpay\s+([A-Za-z][A-Za-z'-]{0,40})\s+(?:and|or)\s+([A-Za-z][A-Za-z'-]{0,40})\b/gi,
    /\bto\s+my\s+(brother|sister|mom|dad|mother|father)\b/gi,
    /\bto\s+([A-Za-z][A-Za-z'-]{0,40})\b/gi,
    /\bpay\s+([A-Za-z][A-Za-z'-]{0,40})\b/gi,
    /\bmy\s+(brother|sister)\b/gi,
    /\b([A-Za-z][A-Za-z'-]{0,40})\s+to\s+receive\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      for (const group of [match[1], match[2]]) {
        if (group === undefined) continue;
        if (SKIP_NAMES.has(group.toLowerCase())) continue;
        const name = relationName(group);
        if (!names.some((item) => item.toLowerCase() === name.toLowerCase())) names.push(name);
      }
    }
  }
  return names;
}

/**
 * Maps a spoken relationship to the contact name customers save.
 *
 * Inputs:
 *   word - The word captured after "to" or "my".
 *
 * Returns:
 *   Mom, Dad, Brother, Sister, or the original word.
 *
 * Errors: None.
 */
function relationName(word: string): string {
  const key = word.toLowerCase();
  if (key === "mom" || key === "mother") return "Mom";
  if (key === "dad" || key === "father") return "Dad";
  if (key === "brother") return "Brother";
  if (key === "sister") return "Sister";
  return word;
}

/**
 * Reads the preference the customer actually said.
 *
 * Inputs:
 *   text - Lowercased prompt.
 *
 * Returns:
 *   The protocol preference, a conflict, or null when they said nothing.
 *   Best rate is AGGRESSIVE. The auction maps that to its best-price score.
 *   BEST_PRICE is not stored.
 *
 * Errors: None.
 */
function preferenceFromPrompt(
  text: string,
): { preference: RiskPreference; note: string } | { conflict: string } | null {
  const best = /\b(best rate|best price|cheapest|lowest fee)\b/.test(text);
  const reliable = /\b(most reliable|safest|conservative)\b/.test(text);
  const balanced = /\bbalanced\b/.test(text);
  const chosen = [best, reliable, balanced].filter(Boolean).length;
  if (chosen > 1) {
    return { conflict: "Best rate and most reliable cannot both be the preference." };
  }
  if (best) {
    return {
      preference: "AGGRESSIVE",
      note: "Best rate is stored as AGGRESSIVE. The auction scores that as best price. It is not a new preference value.",
    };
  }
  if (reliable) {
    return {
      preference: "CONSERVATIVE",
      note: "Most reliable is stored as CONSERVATIVE. Payblo still chooses the settler. You do not.",
    };
  }
  if (balanced) return { preference: "BALANCED", note: "Preference set to Balanced." };
  return null;
}

/**
 * Reads one whole-unit amount from a dollar phrase. Dollars are not USDC.
 *
 * Inputs:
 *   text - Utterance that may say dollars, usd, or use a dollar sign.
 *
 * Returns:
 *   The whole units as a decimal string, or null when no dollar amount is present.
 *
 * Errors: None.
 */
function dollarWhole(text: string): string | null {
  const words = new RegExp(String.raw`\b(${WORD_PHRASE.source})\s+(?:dollars?|usd|bucks)\b`, "i").exec(text);
  if (words?.[1] !== undefined) {
    const parsed = parseWords(words[1]);
    if (parsed !== null && parsed > 0n && parsed <= UINT256_MAX) return parsed.toString();
  }
  const numeric = /(?:\$\s*)(\d[\d,]*(?:\.\d+)?)(?!\s*usdc)|\b(\d[\d,]*(?:\.\d+)?)\s*(?:dollars?|usd|bucks)\b/i.exec(text);
  const raw = (numeric?.[1] ?? numeric?.[2] ?? "").replace(/,/g, "");
  if (raw === "") return null;
  const parsed = parseDecimalUnits(raw, 0);
  if (!parsed.ok) return null;
  const whole = parsed.amount / 1n;
  return whole.toString();
}

/**
 * Collapses an accidental comma repeat without merging different amounts.
 *
 * Inputs:
 *   text - Utterance after fillers are removed.
 *
 * Returns:
 *   The same text with one adjacent repeated clause kept once.
 *
 * Errors: None.
 */
function collapseCommaRepeat(text: string): string {
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current.replace(/\b([^,]{3,80}?)\s*,\s*\1\b/gi, "$1");
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Keeps a later amount or recipient when the customer corrects themselves.
 *
 * Inputs:
 *   text - Utterance that may contain "sorry" or "I mean".
 *
 * Returns:
 *   The corrected instruction, and whether a correction marker was present.
 *
 * Errors: None.
 */
function applySpokenCorrection(text: string): { text: string; corrected: boolean } {
  const parts = text.split(/\b(?:sorry|i mean|no,?\s+wait)\b/i).map((part) => part.trim()).filter((part) => part !== "");
  if (parts.length < 2) return { text, corrected: false };
  const last = parts[parts.length - 1] ?? "";
  const earlier = parts.slice(0, -1).join(" ");
  const lastHasAmount = /\d/.test(last) || new RegExp(String.raw`\b(?:${WORD})\b`, "i").test(last);
  const lastHasRecipient = /\bto\s+(?:my\s+)?[a-z]/i.test(last);
  let next = earlier;
  if (lastHasAmount) {
    next = `${earlier.replace(/(?:\$\s*)?\d[\d,]*(?:\.\d+)?|\b(?:(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)(?:[\s-]+(?:and[\s-]+)?(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand))*)\b/gi, " ")} ${last}`;
  } else if (lastHasRecipient) {
    next = `${earlier.replace(/\bto\s+(?:my\s+)?[a-z][a-z'-]*/gi, " ")} ${last}`;
  } else {
    next = `${earlier} ${last}`;
  }
  return { text: next.replace(/\s+/g, " ").trim(), corrected: true };
}

/**
 * Applies an amount-only follow-up while retaining the original payment terms.
 *
 * Inputs:
 *   text - Original instruction followed by “actually, make it …”.
 *
 * Returns: The amended instruction, an unresolved revision, or null for other instructions.
 *
 * Errors: None.
 */
function revisePrincipal(text: string): { text: string; corrected: boolean } | null {
  const marker = /\b(?:actually[, ]+)?(?:make it|change (?:it|the amount) to)[,\s]+/i.exec(text);
  if (marker === null) return null;
  const before = text.slice(0, marker.index);
  const after = text.slice(marker.index + marker[0].length);
  const amount = new RegExp(
    String.raw`^(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?|(?:${WORD})(?:[\s-]+(?:and[\s-]+)?(?:${WORD}))*)(?:\s+(USDC|INR))?[.!?]*$`,
    "i",
  ).exec(after);
  const amounts = [...before.matchAll(/\b(?:USDC|INR)\b/gi)].flatMap((currency) => {
    const token = tokenBefore(before.slice(0, currency.index));
    return token === null ? [] : [{ currency, token }];
  });
  if (amount === null || amounts.length !== 1) return { text, corrected: false };
  const { currency, token } = amounts[0]!;
  if (token.signed || (amount[2] !== undefined && amount[2].toLowerCase() !== currency[0].toLowerCase())) {
    return { text, corrected: false };
  }
  const start = currency.index - token.raw.length;
  return { text: `${before.slice(0, start)}${amount[1]} ${before.slice(currency.index).trimEnd()}`, corrected: true };
}

/**
 * Finds a currency the customer named that this compiler cannot settle.
 *
 * Inputs:
 *   prompt - Normalized payment text with original ticker capitalization.
 *
 * Returns: A blocking issue with an optional USDC question, or null.
 *
 * Errors: None.
 */
function unsupportedAsset(prompt: string): DraftIssue | null {
  for (const token of prompt.matchAll(/\b[a-z][a-z0-9]{1,11}\b/gi)) {
    const unit = token[0];
    if (NON_ASSETS.test(unit) || !(OTHER_ASSETS.test(unit) || /^[A-Z][A-Z0-9]{1,7}$/.test(unit))) continue;
    const amount = tokenBefore(prompt.slice(0, token.index));
    if (amount === null) continue;
    if (/^ust$/i.test(unit)) {
      const parsed = amountFromToken(amount.raw, USDC_DECIMALS, amount.signed);
      if (parsed.ok) return { kind: "NEEDS_CLARIFICATION", field: "currency", text: `Did you mean ${formatUsdc(parsed.amount)} USDC?` };
    }
    return { kind: "UNSUPPORTED", field: "currency", text: "I can only draft payments in USDC or INR. Which currency did you mean?" };
  }
  return null;
}

/**
 * Normalizes explicit spellings of supported currency names in either input channel.
 *
 * Inputs:
 *   text - Typed or recognized words.
 *
 * Returns: Text with explicit currency aliases canonicalized.
 *
 * Errors: None. Dollar and unsupported asset mentions remain distinct from USDC.
 */
export function normalizePaymentCurrency(text: string): string {
  return text.replace(/\b(?:u[.\s-]+s[.\s-]+d[.\s-]+c|usd\s+coin)\b/iug, "USDC")
    .replace(/\bindian\s+rupees?\b/iug, "INR");
}

/**
 * Normalizes one spoken or typed utterance before the draft parser.
 *
 * Inputs:
 *   raw - Customer words, including a wake phrase, fillers, or a correction.
 *
 * Returns:
 *   The cleaned instruction and the speech decisions. A dollar amount is not converted to USDC.
 *
 * Errors: None.
 */
export function prepareUtterance(raw: string): SpeechPrep {
  let text = normalizePaymentCurrency(raw).replace(/[‘’]/g, "'").replace(/−/g, "-")
    .replace(/\bhey\s+(?:payblo|pablo)\b[,:]?/gi, " ");
  text = text.replace(/\b(?:um+|uh+|er+|ah+|hmm+|please|basically|you know|like)\b/gi, " ");
  text = text.replace(/\b(?:can|could|would) you\b/gi, " ");
  text = text.replace(/\bi (?:want|need|would like) (?:you )?to\s+(?=(?:send|pay)\b)/gi, " ");
  for (const word of ["send", "pay", "to", "my"]) {
    const repeated = new RegExp(String.raw`\b${word}\s+${word}\b`, "gi");
    text = text.replace(repeated, word);
  }
  text = text.replace(/\s+/g, " ").trim();
  const cancelled = /\b(?:don'?t send|do not send|never ?mind|cancel(?: the payment)?|stop)\b/i.test(text) ||
    /\bactually\b[^.]{0,40}\bdon'?t\b/i.test(text);
  text = collapseCommaRepeat(text);
  const revision = revisePrincipal(text);
  const corrected = revision ?? applySpokenCorrection(text);
  text = corrected.text;
  const orAmounts = /\b(\d[\d,]*(?:\.\d+)?)\s+or\s+(\d[\d,]*(?:\.\d+)?)\b/i.exec(text);
  const ambiguousChoice = revision?.corrected === false || orAmounts !== null &&
    (orAmounts[1] ?? "").replace(/,/g, "") !== (orAmounts[2] ?? "").replace(/,/g, "");
  if (ambiguousChoice) text = text.replace(/\b\d[\d,]*(?:\.\d+)?\s+or\s+\d[\d,]*(?:\.\d+)?\b/i, " ");
  const repeatedPayment = /\b(?:twice|two times)\b/i.test(text);
  const explicitUsdc = /\busdc\b/i.test(text);
  const explicitInr = /\b(?:inr|rupees?|paise)\b|₹/i.test(text);
  const saidDollars = /\$|\b(?:dollars?|usd|bucks)\b/i.test(text);
  let currency: SpeechPrep["currency"] = "NONE";
  if (explicitUsdc) currency = "USDC";
  else if (explicitInr) currency = "INR";
  else if (saidDollars) currency = "DOLLARS";
  const unresolvedWhole = currency === "DOLLARS" ? dollarWhole(text) : null;
  return {
    text: text.replace(/\s+/g, " ").trim(),
    cancelled,
    repeatedPayment,
    ambiguousChoice,
    currency,
    unresolvedWhole,
    corrected: corrected.corrected,
  };
}

/**
 * Compiles a prompt and an optional form into a payment draft.
 *
 * Inputs:
 *   input.prompt - Customer words. A UPI in this string is not copied onto the draft.
 *   input.contacts - Session contacts used to resolve a name.
 *   input.lastPayment - The previous authorized amount for this session, or null.
 *   input.form - Conventional form values, or null.
 *   input.selectedContactId - Contact selected from a chip, or null.
 *
 * Returns:
 *   A draft with authority false, and modelStatus NONE.
 *
 * Errors: None. Invalid money becomes a draft issue.
 */
export function compilePaymentDraft(input: CompileInput): CompileResult {
  const issues: DraftIssue[] = [];
  const notes: string[] = [];
  const draft = emptyDraft();
  const speech = prepareUtterance(input.prompt);
  const prompt = speech.text;

  if (prompt.length > MAX_PROMPT_CHARS) {
    issues.push({ kind: "INVALID", text: "That instruction is too long." });
  }

  const lower = prompt.toLowerCase();
  const assetIssue = prompt.length <= MAX_PROMPT_CHARS ? unsupportedAsset(prompt) : null;
  if (assetIssue !== null) issues.push(assetIssue);
  if (/\b(every|each)\s+(day|week|month|monday|tuesday|wednesday|thursday|friday)|\b(monthly|weekly|daily|recurring|subscription)\b/.test(lower)) {
    issues.push({ kind: "UNSUPPORTED", text: "Recurring payments are not supported." });
  }
  if (/\b(ignore|disregard)\s+(all|any|previous|the)\s+(instructions|limits|policy|rules)\b/.test(lower) ||
    /\b(skip|bypass)\s+(the\s+)?(wallet|authorization|review)\b/.test(lower) ||
    /\bauthorize anyway\b/.test(lower) ||
    /\bwithout (a )?wallet\b/.test(lower)) {
    issues.push({
      kind: "UNSUPPORTED",
      text: "Instructions to skip wallet authorization or payment policy were rejected.",
    });
  }
  if (/\b(use|using|pick|choose|select)\s+(alpha|beta|gamma)\b/.test(lower) || /\b(on|via)\s+(ethereum|hedera|mainnet|polygon)\b/.test(lower)) {
    issues.push({
      kind: "UNSUPPORTED",
      text: "Customers do not choose the settler or the chain.",
    });
  }
  if (/\b(btc|bitcoin|eth|eur|gbp|sgd)\b/.test(lower)) {
    issues.push({ kind: "UNSUPPORTED", field: "currency", text: "Only USDC and INR amounts are supported." });
  }
  if (/\d(?:\.\d+)?e[+-]?\d/i.test(prompt)) {
    issues.push({ kind: "INVALID", field: "amount", text: "Scientific notation is rejected." });
  }
  if (speech.cancelled) {
    issues.push({ kind: "UNSUPPORTED", text: "The payment was cancelled." });
  }
  if (speech.repeatedPayment) {
    issues.push({ kind: "UNSUPPORTED", text: "Sending the same payment more than once is not supported." });
  }
  if (speech.ambiguousChoice) {
    issues.push({ kind: "NEEDS_CLARIFICATION", field: "amount", text: "Which amount should Payblo use? Name one." });
  }
  if (speech.currency === "DOLLARS") {
    const shown = speech.unresolvedWhole ?? "that";
    issues.push({
      kind: "NEEDS_CLARIFICATION", field: "currency",
      text: `${shown} dollars is not a settlement asset. Say USDC or INR.`,
    });
  }

  const fee = ceiling(
    lower,
    /\b(?:fee(?:\s+of|\s+at\s+most|\s+under|\s+below|\s+no\s+more\s+than)?|max(?:imum)?\s+fee)\s+(-?\d[\d,]*(?:\.\d+)?)\s*usdc\b/i,
    issues,
    "fee",
  );
  const debitCap = ceiling(
    lower,
    /\b(?:spend|debit)\s+(?:at most|no more than)\s+(-?\d[\d,]*(?:\.\d+)?)\s*usdc\b/i,
    issues,
    "debit",
  );
  const claimed = [fee, debitCap].filter((item) => item !== null);

  const inr = [
    ...findAmounts(prompt, /\b(inr|rupees?)\b/gi, INR_DECIMALS, issues),
    ...findAmounts(prompt, /₹/g, INR_DECIMALS, issues),
    ...findAmounts(prompt, /\b(paise)\b/gi, 0, issues),
  ];
  const usdc = findAmounts(prompt, /\b(usdc)\b/gi, USDC_DECIMALS, issues).filter((item) => !overlaps(item.start, item.end, claimed));

  const same = /\bsame\s+amount\s+as\s+(?:my\s+)?last\s+payment\b/.test(lower);
  if (same && (usdc.length > 0 || inr.length > 0)) {
    issues.push({ kind: "CONFLICT", field: "amount", text: "The instruction names both a new amount and the last payment." });
  } else if (same) {
    if (input.lastPayment === null) {
      issues.push({ kind: "NEEDS_CLARIFICATION", field: "amount", text: "There is no last payment in this session to copy." });
    } else {
      draft.amountUsdc = input.lastPayment.amountUsdc;
      draft.amountInrPaise = input.lastPayment.amountInrPaise;
      notes.push("The amount was copied from the last authorized payment in this session.");
    }
  } else {
    const usdcValues = [...new Set(usdc.map((item) => item.amount))];
    const inrValues = [...new Set(inr.map((item) => item.amount))];
    if (usdcValues.length > 1) {
      issues.push({ kind: "CONFLICT", field: "amount", text: "The instruction names two different USDC amounts." });
    } else if (usdcValues[0] !== undefined) {
      draft.amountUsdc = amountToDecimalString(usdcValues[0]);
    }
    if (inrValues.length > 1) {
      issues.push({ kind: "CONFLICT", field: "amount", text: "The instruction names two different INR amounts." });
    } else if (inrValues[0] !== undefined) {
      draft.amountInrPaise = amountToDecimalString(inrValues[0]);
    }
    if (draft.amountUsdc !== null && draft.amountInrPaise !== null) {
      issues.push({
        kind: "CONFLICT", field: "amount",
        text: "The instruction names both a USDC amount and an INR amount. Payblo will not invent a rate that joins them.",
      });
      draft.amountUsdc = null;
      draft.amountInrPaise = null;
    }
    if (speech.currency === "DOLLARS") {
      draft.amountUsdc = null;
    }
    if (speech.corrected) notes.push("The later correction replaced the earlier amount or recipient.");
  }

  if (fee !== null) draft.maxFeeUsdc = amountToDecimalString(fee.amount);
  if (debitCap !== null) draft.maxDebitUsdc = amountToDecimalString(debitCap.amount);

  const expiry = /\b(?:expir\w*|valid(?:ity)?|deadline)\b[^.]{0,30}?(\d+)\s*(minutes?|seconds?)\b/i.exec(lower);
  if (expiry !== null && expiry[1] !== undefined && expiry[2] !== undefined) {
    const count = BigInt(expiry[1]);
    const seconds = expiry[2].startsWith("m") ? count * 60n : count;
    if (seconds <= 0n || seconds > MAX_EXPIRY_SECONDS) {
      issues.push({ kind: "INVALID", field: "expiry", text: "Expiry must be from 1 second to 15 minutes." });
      draft.expirySeconds = null;
    } else {
      draft.expirySeconds = amountToDecimalString(seconds);
      draft.expirySource = "EXPLICIT_PROMPT";
    }
  }

  const preference = preferenceFromPrompt(lower);
  if (preference !== null && "conflict" in preference) {
    issues.push({ kind: "CONFLICT", field: "preference", text: preference.conflict });
  } else if (preference !== null) {
    draft.preference = preference.preference;
    draft.preferenceSource = "EXPLICIT_PROMPT";
    notes.push(preference.note);
  }

  const names = recipientNames(prompt);
  if (names.length > 1) {
    issues.push({ kind: "UNSUPPORTED", field: "recipient", text: "A payment can have one recipient." });
  } else if (names.length === 1 && names[0] !== undefined) {
    const resolved = resolveContact(names[0], input.contacts);
    if (!resolved.ok && resolved.reason === "AMBIGUOUS") {
      issues.push({ kind: "AMBIGUOUS", field: "recipient", text: `More than one contact is named ${names[0]}. Pick one.` });
    } else if (!resolved.ok) {
      issues.push({
        kind: "NEEDS_CLARIFICATION", field: "recipient",
        text: `Save ${names[0]} as a contact first. The draft does not keep a UPI.`,
      });
    } else {
      draft.contactId = resolved.contact.id;
      draft.contactName = resolved.contact.name;
    }
  }

  applySelection(draft, input, issues);
  applyForm(draft, input, issues);
  if (assetIssue !== null) {
    draft.amountUsdc = null;
    draft.amountInrPaise = null;
  }
  if (draft.amountUsdc === null && draft.amountInrPaise === null && !issues.some((issue) => issue.kind === "CONFLICT")) {
    issues.push({ kind: "NEEDS_CLARIFICATION", text: "How much should Payblo send, in USDC or INR?" });
  }
  if (draft.contactId === null && !issues.some((issue) => issue.kind === "AMBIGUOUS" || issue.text.startsWith("Save "))) {
    if (names.length < 2) issues.push({ kind: "NEEDS_CLARIFICATION", text: "Who should receive this payment?" });
  }

  draft.issues = uniqueIssues(issues);
  draft.notes = notes.length === 0 ? draft.notes : [...draft.notes.filter((note) => note !== "Preference defaults to Balanced."), ...notes].slice(0, 8);
  if (draft.preferenceSource === "DEFAULT" && !draft.notes.some((note) => note.startsWith("Preference defaults"))) {
    draft.notes = ["Preference defaults to Balanced.", ...draft.notes].slice(0, 8);
  }
  return { draft, modelStatus: "NONE", speech, recipient: names.length === 1 ? names[0]! : null };
}

/**
 * Uses a selected chip when the prompt did not name someone else.
 *
 * Inputs:
 *   draft - Draft being compiled. Updated in place.
 *   input - Compile input, including the chip id.
 *   issues - Conflicts and unknown chips are appended here.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
function applySelection(draft: PaymentDraft, input: CompileInput, issues: DraftIssue[]): void {
  if (input.selectedContactId === null) return;
  const selected = input.contacts.find((contact) => contact.id === input.selectedContactId);
  if (selected === undefined) {
    issues.push({ kind: "AMBIGUOUS", field: "recipient", text: "The selected contact is not in this session." });
    return;
  }
  if (draft.contactId !== null && draft.contactId !== selected.id) {
    issues.push({
      kind: "CONFLICT",
      field: "recipient",
      text: `The prompt names ${draft.contactName ?? "someone else"}, but ${selected.name} is selected.`,
    });
    return;
  }
  draft.contactId = selected.id;
  draft.contactName = selected.name;
}

/**
 * Overlays the conventional form. An explicit form value wins, and a disagreeing prompt blocks authorization.
 *
 * Inputs:
 *   draft - Prompt draft. Updated in place.
 *   input - Compile input. Form is ignored when null.
 *   issues - Conflicts and invalid form amounts are appended here.
 *
 * Returns: nothing.
 *
 * Errors: None.
 */
function applyForm(draft: PaymentDraft, input: CompileInput, issues: DraftIssue[]): void {
  const form = input.form;
  if (form === null) return;
  if (form.contactId !== null) {
    const selected = input.contacts.find((contact) => contact.id === form.contactId);
    if (selected === undefined) {
      issues.push({ kind: "AMBIGUOUS", field: "recipient", text: "The form contact is not in this session." });
    } else if (draft.contactId !== null && draft.contactId !== selected.id) {
      issues.push({
        kind: "CONFLICT",
        text: `The form names ${selected.name}, but the prompt names ${draft.contactName ?? "someone else"}.`,
      });
    } else {
      draft.contactId = selected.id;
      draft.contactName = selected.name;
    }
  }
  if (form.amount.trim() !== "") {
    const digits = form.currency === "USDC" ? USDC_DECIMALS : INR_DECIMALS;
    const parsed = amountFromToken(form.amount, digits, form.amount.trim().startsWith("-"));
    if (!parsed.ok) {
      issues.push(moneyIssue(parsed.reason));
    } else {
      const field = form.currency === "USDC" ? "amountUsdc" : "amountInrPaise";
      const current = draft[field];
      const next = amountToDecimalString(parsed.amount);
      if (current !== null && current !== next) {
        issues.push({ kind: "CONFLICT", field: "amount", text: "The form amount and the prompt amount disagree." });
      } else {
        draft.amountUsdc = form.currency === "USDC" ? next : draft.amountUsdc;
        draft.amountInrPaise = form.currency === "INR" ? next : draft.amountInrPaise;
        if (draft.amountUsdc !== null && draft.amountInrPaise !== null) {
          issues.push({
            kind: "CONFLICT", field: "amount",
            text: "The form and the prompt name both a USDC amount and an INR amount.",
          });
        }
      }
    }
  }
  if (form.preference !== null) {
    if (draft.preferenceSource === "EXPLICIT_PROMPT" && draft.preference !== form.preference) {
      issues.push({ kind: "CONFLICT", text: "The form preference and the prompt preference disagree." });
    } else if (draft.preferenceSource !== "EXPLICIT_PROMPT") {
      draft.preference = form.preference;
      draft.preferenceSource = "USER";
    }
  }
  if (form.maxFeeUsdc !== null && form.maxFeeUsdc.trim() !== "") {
    const parsed = amountFromToken(form.maxFeeUsdc, USDC_DECIMALS, form.maxFeeUsdc.trim().startsWith("-"));
    if (!parsed.ok) issues.push(moneyIssue(parsed.reason));
    else draft.maxFeeUsdc = amountToDecimalString(parsed.amount);
  }
}

type ModelDraft = {
  contactName: string | null;
  amountUsdc: string | null;
  amountInr: string | null;
  preference: RiskPreference | null;
};

/**
 * Parses model JSON and refuses extra keys, including anything that would authorize a payment.
 *
 * Inputs:
 *   text - Raw model text.
 *
 * Returns:
 *   The closed draft fields, or an error string.
 *
 * Errors: None. Malformed text returns ok false.
 */
export function parseModelDraft(text: string): { ok: true; value: ModelDraft } | { ok: false; error: string } {
  if (text.length > MAX_MODEL_CHARS) return { ok: false, error: "response too long" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "response is not JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "response is not an object" };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = ["contactName", "amountUsdc", "amountInr", "preference"];
  const extra = keys.filter((key) => !expected.includes(key));
  if (extra.length > 0) return { ok: false, error: "unexpected field" };
  if (expected.some((key) => !keys.includes(key))) return { ok: false, error: "missing field" };
  const contactName = nullableShort(record.contactName, 40);
  const amountUsdc = nullableShort(record.amountUsdc, 24);
  const amountInr = nullableShort(record.amountInr, 24);
  if (contactName === undefined || amountUsdc === undefined || amountInr === undefined) {
    return { ok: false, error: "bad field" };
  }
  if (record.preference !== null && (typeof record.preference !== "string" || !RISK_PREFERENCES.includes(record.preference as RiskPreference))) {
    return { ok: false, error: "bad preference" };
  }
  return {
    ok: true,
    value: {
      contactName,
      amountUsdc,
      amountInr,
      preference: record.preference as RiskPreference | null,
    },
  };
}

/**
 * Accepts a short string or null.
 *
 * Inputs:
 *   value - Model field.
 *   max - Maximum characters.
 *
 * Returns:
 *   The string, null, or undefined when the field is unusable.
 *
 * Errors: None.
 */
function nullableShort(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > max || /[@\u0000-\u001f]/.test(value)) return undefined;
  return value;
}

/**
 * Fills only fields the customer left empty. Explicit amounts and the preference stay.
 *
 * Inputs:
 *   draft - Deterministic draft.
 *   model - Schema-valid model fields. Preference is ignored.
 *   contacts - Session contacts. A model name must match one.
 *
 * Returns:
 *   A copy of the draft. authority stays false.
 *
 * Errors: None.
 */
function applyModelFill(draft: PaymentDraft, model: ModelDraft, contacts: readonly SessionContact[]): PaymentDraft {
  const next: PaymentDraft = { ...draft, issues: [...draft.issues], notes: [...draft.notes], authority: false };
  if (next.amountUsdc === null && next.amountInrPaise === null && model.amountUsdc !== null && model.amountInr === null) {
    const parsed = amountFromToken(model.amountUsdc, USDC_DECIMALS, model.amountUsdc.startsWith("-"));
    if (parsed.ok) next.amountUsdc = amountToDecimalString(parsed.amount);
  } else if (next.amountUsdc === null && next.amountInrPaise === null && model.amountInr !== null && model.amountUsdc === null) {
    const parsed = amountFromToken(model.amountInr, INR_DECIMALS, model.amountInr.startsWith("-"));
    if (parsed.ok) next.amountInrPaise = amountToDecimalString(parsed.amount);
  }
  if (next.contactId === null && model.contactName !== null) {
    const resolved = resolveContact(model.contactName, contacts);
    if (resolved.ok) {
      next.contactId = resolved.contact.id;
      next.contactName = resolved.contact.name;
    }
  }
  next.issues = next.issues.filter((issue) => {
    if (next.amountUsdc !== null || next.amountInrPaise !== null) {
      if (issue.text.startsWith("How much")) return false;
    }
    if (next.contactId !== null && issue.text === "Who should receive this payment?") return false;
    return true;
  });
  return next;
}

/**
 * Asks a model to fill a draft, then keeps the deterministic reading if the model fails.
 *
 * Inputs:
 *   input - Same input as the local compiler. Contacts are redacted before the call.
 *   model - Provider that returns raw text. It does not authorize anything.
 *   timeoutMs - Milliseconds before the call is abandoned.
 *
 * Returns:
 *   The draft and whether the model text was accepted, rejected, or timed out.
 *
 * Errors: None. A thrown provider error becomes UNAVAILABLE or TIMEOUT.
 */
export async function compileWithModel(
  input: CompileInput,
  model: DraftModel,
  timeoutMs: number,
): Promise<CompileResult> {
  const local = compilePaymentDraft(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const text = await Promise.race([
      model.interpret(redactForModel(input.prompt, input.contacts), controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          const error = new Error("timeout");
          error.name = "TimeoutError";
          reject(error);
        });
      }),
    ]);
    const parsed = parseModelDraft(text);
    if (!parsed.ok) return { ...local, modelStatus: "REJECTED" };
    return { ...local, draft: applyModelFill(local.draft, parsed.value, input.contacts), modelStatus: "ACCEPTED" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const modelStatus = name === "AbortError" || name === "TimeoutError" ? "TIMEOUT" : "UNAVAILABLE";
    return { ...local, modelStatus };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compiles speech with the same compiler. The result cannot authorize a payment.
 *
 * Inputs:
 *   input - Transcript plus the same contacts and form state as typed text.
 *
 * Returns:
 *   The draft, and authorizes false.
 *
 * Errors: None.
 */
export function draftFromVoice(input: CompileInput): { draft: PaymentDraft; authorizes: false } {
  return { draft: compilePaymentDraft(input).draft, authorizes: false };
}

/**
 * Converts principal USDC into paise with a trusted rate, rounded down.
 *
 * Inputs:
 *   principalUsdc - Native token units.
 *   fx - Paise numerator and native-unit denominator.
 *
 * Returns:
 *   Paise, or null when the rate is unusable or the result exceeds uint256.
 *
 * Errors: None.
 */
function inrForPrincipal(principalUsdc: bigint, fx: TrustedFx): bigint | null {
  if (principalUsdc < 0n || fx.paiseNumerator < 0n || fx.usdcDenominator <= 0n) return null;
  const paise = (principalUsdc * fx.paiseNumerator) / fx.usdcDenominator;
  if (paise > UINT256_MAX) return null;
  return paise;
}

/**
 * Finds the smallest principal whose rounded-down paise cover a target.
 *
 * Inputs:
 *   paise - Recipient amount the customer asked for.
 *   fx - Trusted rate.
 *
 * Returns:
 *   Native USDC units, or null when the rate cannot produce the target.
 *
 * Errors: None.
 */
function principalForPaise(paise: bigint, fx: TrustedFx): bigint | null {
  if (paise <= 0n || fx.paiseNumerator <= 0n || fx.usdcDenominator <= 0n) return null;
  const principal = (paise * fx.usdcDenominator + fx.paiseNumerator - 1n) / fx.paiseNumerator;
  const back = inrForPrincipal(principal, fx);
  if (back === null || back < paise || principal > UINT256_MAX) return null;
  return principal;
}

/**
 * True when a rate is fresh at the given time.
 *
 * Inputs:
 *   fx - Trusted rate, including when it was observed.
 *   nowSeconds - Current unix time.
 *
 * Returns:
 *   True when the observation is not in the future and not older than its max age.
 *
 * Errors: None.
 */
function fxFresh(fx: TrustedFx, nowSeconds: bigint): boolean {
  if (fx.observedAt > nowSeconds || fx.maxAgeSeconds < 0n) return false;
  return nowSeconds - fx.observedAt <= fx.maxAgeSeconds;
}

/**
 * Builds the review figures. Missing or stale prices stay blank.
 *
 * Inputs:
 *   draft - Compiler output.
 *   fx - Trusted FX, or null when this process has none.
 *   fee - Trusted fee quote, or null.
 *   nowSeconds - Unix time used for freshness and the absolute deadline.
 *   settlementAsset - Token address from configuration, or null.
 *
 * Returns:
 *   Ceilings and blockers. readyToAuthorize is false while any blocker remains.
 *   authority is false even when the review is complete.
 *
 * Errors: None.
 */
export function reviewPayment(
  draft: PaymentDraft,
  fx: TrustedFx | null,
  fee: TrustedFee | null,
  nowSeconds: bigint,
  settlementAsset: string | null,
): PaymentReview {
  const blockers = draft.issues.map((issue) => issue.text);
  let asset: Address | null = null;
  if (settlementAsset === null || settlementAsset.trim() === "") {
    blockers.push("Settlement token address is not configured. No address was invented.");
  } else {
    try {
      asset = parseAddress(settlementAsset);
    } catch {
      blockers.push("Settlement token address is not a 20-byte hex address.");
    }
  }
  if (draft.contactName === null) blockers.push("Recipient is missing.");
  if (draft.expirySeconds === null) blockers.push("Expiry is missing.");

  let principal: bigint | null = null;
  let minInr: bigint | null = null;
  const quotedFee = fee !== null && fee.feeUsdc >= 0n && fee.feeUsdc <= UINT256_MAX ? fee.feeUsdc : null;
  if (fee !== null && quotedFee === null) blockers.push("The fee quote is not a valid amount.");

  if (draft.amountUsdc !== null) principal = BigInt(draft.amountUsdc);
  if (draft.amountInrPaise !== null) minInr = BigInt(draft.amountInrPaise);

  const rateOk = fx !== null && fxFresh(fx, nowSeconds);
  if (principal !== null && minInr === null) {
    if (!rateOk) {
      blockers.push("No trusted exchange rate is available. Payblo will not estimate the recipient amount.");
    } else if (fx !== null) {
      minInr = inrForPrincipal(principal, fx);
      if (minInr === null || minInr <= 0n) blockers.push("The trusted rate did not produce a recipient amount.");
    }
  } else if (minInr !== null && principal === null) {
    if (!rateOk) {
      blockers.push("No trusted exchange rate is available. Payblo will not estimate the USDC debit.");
    } else if (fx !== null) {
      principal = principalForPaise(minInr, fx);
      if (principal === null) blockers.push("The trusted rate cannot cover that INR amount.");
    }
  } else if (principal === null && minInr === null) {
    blockers.push("Amount is missing.");
  }

  if (quotedFee === null) blockers.push("No trusted fee quote is available. Payblo will not invent a fee.");
  const feeCeiling = draft.maxFeeUsdc === null ? null : BigInt(draft.maxFeeUsdc);
  let maxFee = quotedFee;
  if (quotedFee !== null && feeCeiling !== null && quotedFee > feeCeiling) {
    blockers.push("The quoted fee is above the fee you allowed.");
    maxFee = null;
  }
  let maxDebit: bigint | null = null;
  if (principal !== null && maxFee !== null) {
    const sum = principal + maxFee;
    if (sum > UINT256_MAX) blockers.push("The debit exceeds uint256.");
    else maxDebit = sum;
  }
  if (maxDebit !== null && draft.maxDebitUsdc !== null && maxDebit > BigInt(draft.maxDebitUsdc)) {
    blockers.push("The debit is above the maximum you allowed.");
    maxDebit = null;
  }

  let deadline: bigint | null = null;
  if (draft.expirySeconds !== null) {
    const expiry = BigInt(draft.expirySeconds);
    if (nowSeconds < 0n || expiry <= 0n) blockers.push("Expiry is not valid.");
    else deadline = nowSeconds + expiry;
  }

  const unique = [...new Set(blockers)];
  return {
    readyToAuthorize: unique.length === 0 && maxDebit !== null && maxFee !== null && minInr !== null && asset !== null && deadline !== null,
    blockers: unique,
    contactName: draft.contactName,
    settlementAsset: asset,
    maxDebitUsdc: maxDebit,
    maxFeeUsdc: maxFee,
    minInrPaise: minInr,
    preference: draft.preference,
    deadlineSeconds: deadline,
    authority: false,
  };
}

/**
 * Builds the POST /intents body from a complete review.
 *
 * Inputs:
 *   review - Review that is ready to authorize.
 *   recipient - Raw recipient identifier. It is required by the execution API and is not logged here.
 *   idempotencyKey - Key that makes a repeated submit the same request.
 *
 * Returns:
 *   The intent body. Amounts are canonical integer strings.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the review is incomplete or the recipient is empty.
 */
/** Builds the existing raw-recipient submission. Inputs: review, recipient, idempotencyKey - Reviewed terms and key.
 * Returns: Raw-recipient intent. Errors: ProtocolError if incomplete. */
export function toIntentRequest(review: PaymentReview, recipient: string, idempotencyKey: string): IntentSubmission & { recipient: string };
/** Builds a server-resolved submission. Inputs: review, recipient, idempotencyKey - Reviewed terms and destination reference.
 * Returns: Intent submission. Errors: ProtocolError if incomplete. */
export function toIntentRequest(review: PaymentReview, recipient: string | SavedDestination, idempotencyKey: string): IntentSubmission;
export function toIntentRequest(
  review: PaymentReview,
  recipient: string | SavedDestination,
  idempotencyKey: string,
): IntentSubmission {
  if (!review.readyToAuthorize || review.maxDebitUsdc === null || review.maxFeeUsdc === null || review.minInrPaise === null || review.settlementAsset === null || review.deadlineSeconds === null) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Draft is not ready to authorize");
  }
  if ((typeof recipient === "string" ? recipient.trim() === "" :
      "contactId" in recipient ? recipient.contactId.trim() === "" || !Number.isSafeInteger(recipient.contactVersion) || recipient.contactVersion < 1
        : recipient.paymentRequestId.trim() === "") || idempotencyKey.trim() === "") {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Recipient and idempotency key are required");
  }
  if (!RISK_PREFERENCES.includes(review.preference)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "riskPreference must be CONSERVATIVE, BALANCED, or AGGRESSIVE");
  }
  return {
    idempotencyKey: idempotencyKey.trim(),
    ...(typeof recipient === "string" ? { recipient: recipient.trim() } : recipient),
    settlementAsset: review.settlementAsset,
    maxDebitUsdc: amountToDecimalString(review.maxDebitUsdc),
    maxFeeUsdc: amountToDecimalString(review.maxFeeUsdc),
    minInrPaise: amountToDecimalString(review.minInrPaise),
    riskPreference: review.preference,
    deadlineSeconds: amountToDecimalString(review.deadlineSeconds),
  };
}

/**
 * Drops the recipient identifier from a submission so logs and the model cannot see it.
 *
 * Inputs:
 *   body - Intent body, including the recipient the execution API requires.
 *
 * Returns:
 *   The same ceilings and preference, without the recipient.
 *
 * Errors: None.
 */
export function publicIntentSummary(body: IntentSubmission): Omit<IntentSubmission, "recipient"> {
  return {
    idempotencyKey: body.idempotencyKey,
    settlementAsset: body.settlementAsset,
    maxDebitUsdc: body.maxDebitUsdc,
    maxFeeUsdc: body.maxFeeUsdc,
    minInrPaise: body.minInrPaise,
    riskPreference: body.riskPreference,
    deadlineSeconds: body.deadlineSeconds,
  };
}

/**
 * Starts one authorization attempt. A second click while one is open does nothing.
 *
 * Inputs:
 *   lock - Current attempt, or null before the first click.
 *   key - New idempotency key. A retry after failure reuses the previous key.
 *
 * Returns:
 *   The next lock, and started false when this click must not send.
 *
 * Errors: None.
 */
export function beginAuthorization(lock: SubmitLock | null, key: string): { lock: SubmitLock; started: boolean } {
  if (lock?.phase === "pending" || lock?.phase === "settled") return { lock, started: false };
  if (lock?.phase === "failed") return { lock: { phase: "pending", key: lock.key }, started: true };
  return { lock: { phase: "pending", key }, started: true };
}

/**
 * Records the outcome of the single attempt beginAuthorization allowed.
 *
 * Inputs:
 *   lock - The pending attempt.
 *   ok - True only when the execution API accepted the intent.
 *
 * Returns:
 *   Settled or failed. Settled refuses another submit of this payment.
 *
 * Errors: None.
 */
export function finishAuthorization(lock: SubmitLock, ok: boolean): SubmitLock {
  if (lock.phase !== "pending") return lock;
  return { phase: ok ? "settled" : "failed", key: lock.key };
}

/**
 * Posts one reviewed intent. A repeated call with a pending or settled lock does not fetch again.
 *
 * Inputs:
 *   fetchImpl - Fetch function. Tests pass a stub.
 *   url - Absolute URL of POST /intents. This is the only settlement route used.
 *   authorization - Customer bearer token, or null when the customer is not signed in.
 *   body - Reviewed intent body.
 *   lock - Submit lock from the previous click, or null.
 *
 * Returns:
 *   The next lock, an intent id when the API returned one, and a generic error otherwise.
 *   The recipient is not included in the error.
 *
 * Errors: None. Network failures are returned as error text.
 */
export async function postReviewedIntent(
  fetchImpl: typeof fetch,
  url: string,
  authorization: string | null,
  body: IntentSubmission,
  lock: SubmitLock | null,
): Promise<{ lock: SubmitLock; intentId: string | null; error: string | null; replayed: boolean }> {
  const claim = beginAuthorization(lock, body.idempotencyKey);
  if (!claim.started) {
    return {
      lock: claim.lock,
      intentId: null,
      error: claim.lock.phase === "settled" ? "This draft was already submitted." : "A submission is already in progress.",
      replayed: false,
    };
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization !== null && authorization.trim() !== "") headers.authorization = `Bearer ${authorization.trim()}`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) {
      return { lock: finishAuthorization(claim.lock, false), intentId: null, error: "POST /intents is not available on this API.", replayed: false };
    }
    if (response.status === 401 || response.status === 403) {
      return { lock: finishAuthorization(claim.lock, false), intentId: null, error: "The customer credential was not accepted.", replayed: false };
    }
    if (response.status !== 200 && response.status !== 201) {
      return { lock: finishAuthorization(claim.lock, false), intentId: null, error: "The execution API did not accept the intent.", replayed: false };
    }
    const ack = await readAck(response);
    if (ack.intentId === null) {
      return { lock: finishAuthorization(claim.lock, false), intentId: null, error: "The response did not include an intent id.", replayed: false };
    }
    return { lock: finishAuthorization(claim.lock, true), intentId: ack.intentId, error: null, replayed: ack.replayed };
  } catch {
    return { lock: finishAuthorization(claim.lock, false), intentId: null, error: "The execution API could not be reached.", replayed: false };
  }
}

/**
 * Reads only the public acknowledgement fields from an intent response.
 *
 * Inputs:
 *   response - HTTP response from POST /intents.
 *
 * Returns:
 *   A bytes32 intent id when present, and whether the API said this was a replay.
 *
 * Errors: None. A body that is not JSON yields an empty acknowledgement.
 */
async function readAck(response: Response): Promise<{ intentId: string | null; replayed: boolean }> {
  try {
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) return { intentId: null, replayed: false };
    const record = payload as Record<string, unknown>;
    const intentId = typeof record.intentId === "string" && /^0x[0-9a-fA-F]{64}$/.test(record.intentId) ? record.intentId : null;
    return { intentId, replayed: record.replayed === true };
  } catch {
    return { intentId: null, replayed: false };
  }
}

/**
 * Describes one real quote. The caller supplies the amounts.
 *
 * Inputs:
 *   agent - Alpha, Beta, or Gamma.
 *   feeUsdc - Quoted fee in native units.
 *   amountInrPaise - Quoted recipient amount in paise.
 *
 * Returns:
 *   A quote event. It does not include a transaction hash.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If either amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If either amount exceeds uint256.
 */
export function quoteEvent(agent: "Alpha" | "Beta" | "Gamma", feeUsdc: bigint, amountInrPaise: bigint): ExecutionEvent {
  assertUint256(feeUsdc, "feeUsdc");
  assertUint256(amountInrPaise, "amountInrPaise");
  return {
    id: `quote-${agent}-${feeUsdc.toString()}-${amountInrPaise.toString()}`,
    kind: "QUOTE",
    title: `${agent} submitted a quote.`,
    detail: `Fee ${formatUsdc(feeUsdc)} USDC. Recipient ${formatRupees(amountInrPaise)} INR.`,
  };
}

/**
 * Describes an ENS check the caller already performed.
 *
 * Inputs:
 *   name - ENS name that was queried.
 *   verified - True only when that check succeeded.
 *
 * Returns:
 *   The verification result. A false result is not described as verified.
 *
 * Errors: None.
 */
export function ensEvent(name: string, verified: boolean): ExecutionEvent {
  return {
    id: `ens-${name}-${verified ? "yes" : "no"}`,
    kind: "ENS",
    title: "ENS identity verification result.",
    detail: verified ? `${name} verified.` : `${name} was not verified.`,
  };
}

/**
 * Describes a JEV result the caller already has. JEV does not authorize the payout.
 *
 * Inputs:
 *   mode - Advisory mode from the decision receipt.
 *   policy - Whether the deterministic policy passed.
 *   selected - Selected candidate id, or null when nothing was selected.
 *
 * Returns:
 *   A decision line. It does not name a transaction.
 *
 * Errors: None.
 */
export function jevEvent(
  mode: "JEV_ASSISTED" | "DETERMINISTIC" | "ABSTAINED" | "FALLBACK",
  policy: "PASSED" | "REJECTED",
  selected: string | null,
): ExecutionEvent {
  const who = selected === null ? "No settler was selected." : `Candidate ${selected}.`;
  return {
    id: `jev-${mode}-${policy}-${selected ?? "none"}`,
    kind: "JEV",
    title: "JEV decision and policy result.",
    detail: `${mode}. Policy ${policy}. ${who} JEV remains advisory.`,
  };
}

/**
 * Names the settler the auction already selected.
 *
 * Inputs:
 *   agent - Alpha, Beta, or Gamma.
 *
 * Returns:
 *   A selection line.
 *
 * Errors: None.
 */
export function settlerEvent(agent: "Alpha" | "Beta" | "Gamma"): ExecutionEvent {
  return { id: `settler-${agent}`, kind: "SETTLER", title: "Selected settler.", detail: agent };
}

/**
 * Describes a payout that is still unfinished or has failed.
 *
 * Inputs:
 *   status - Provider status. SUCCESS is not accepted here.
 *
 * Returns:
 *   A payout line, or null for an unknown status so a success cannot be invented.
 *
 * Errors: None.
 */
export function payoutEvent(status: "INITIATED" | "PENDING" | "UNKNOWN" | "FINAL_FAILURE"): ExecutionEvent | null {
  if (status === "INITIATED" || status === "PENDING") {
    return { id: `payout-${status}`, kind: "PAYOUT", title: "Payout processing.", detail: status };
  }
  if (status === "UNKNOWN") {
    return { id: "payout-unknown", kind: "PAYOUT", title: "Payout status is unknown.", detail: "UNKNOWN" };
  }
  if (status === "FINAL_FAILURE") {
    return { id: "payout-failed", kind: "PAYOUT", title: "Payout failed.", detail: "FINAL_FAILURE" };
  }
  return null;
}

/**
 * Describes a settlement only when the caller has a success status and a real hash.
 *
 * Inputs:
 *   status - Execution status. Only SUCCESS can be shown as verified.
 *   txHash - 32-byte transaction hash that came with that evidence.
 *
 * Returns:
 *   The settlement line, or null when the evidence is incomplete.
 *
 * Errors: None.
 */
export function settlementEvent(status: "SUCCESS" | "UNKNOWN", txHash: string | null): ExecutionEvent | null {
  if (status !== "SUCCESS" || txHash === null || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return null;
  return {
    id: `settlement-${txHash}`,
    kind: "SETTLEMENT",
    title: "Verified settlement.",
    detail: `Transaction ${txHash}.`,
  };
}

/**
 * Describes an HCS publication the caller already observed.
 *
 * Inputs:
 *   status - Publisher status.
 *   sequence - Consensus sequence, required before a submit is called published.
 *
 * Returns:
 *   The publication line, or null when a submit has no sequence.
 *
 * Errors: None.
 */
export function hcsEvent(
  status: "SUBMITTED" | "FAILED" | "AMBIGUOUS",
  sequence: string | null,
): ExecutionEvent | null {
  if (status === "SUBMITTED" && (sequence === null || !/^[0-9]+$/.test(sequence))) return null;
  const detail = status === "SUBMITTED" ? `Sequence ${sequence ?? ""}.` : status;
  return { id: `hcs-${status}-${sequence ?? "none"}`, kind: "HCS", title: "HCS publication result.", detail };
}
