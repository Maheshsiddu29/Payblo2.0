import type { Pool } from "pg";
import { type Address, type Bytes32, type RiskPreference, parseAddress, parseBytes32, prepareUtterance, redactForModel } from "@payblo/shared";
import type { ApiCaller } from "../config.ts";
import { withTransaction } from "../db.ts";
import type { AuctionDecision } from "../agents/coordinator.ts";
import { type RiskProfile, compareRanked, scoreQuote } from "../market/auction.ts";
import { ABSTAIN, askJev, buildChoiceRequest, fetchJevTransport, type JevConfig, type JevTransport } from "./jev.ts";
import {
  type MemoryPreference,
  type PaymentContext,
  type Purpose,
  type PurposeSource,
  type RecipientPattern,
  type RecommendationExplanation,
  type assessPaymentAmount,
  type AgentHistory,
  isPurpose,
} from "../memory.ts";

export const PURPOSE_QUESTION_ID = "purpose";
/** A JEV choice below this confidence is treated as UNKNOWN. */
export const MIN_PURPOSE_CONFIDENCE_BPS = 7_000n;
/** At most this many characters of redacted text are sent to JEV. */
export const MAX_PURPOSE_TEXT = 240;
/** A deadline closer than this is reported as urgent. */
export const URGENT_DEADLINE_SECONDS = 3_600n;

type Known = Exclude<Purpose, "UNKNOWN">;

/** Words that state a purpose outright. One category alone is an explicit purpose. */
const STATED: Readonly<Record<Exclude<Known, "OTHER">, readonly string[]>> = {
  EDUCATION: ["tuition", "school fees?", "college fees?", "university fees?", "semester fees?", "exam fees?", "course fees?", "education"],
  PAYROLL: ["salary", "salaries", "payroll", "wages?"],
  BUSINESS: ["invoice", "supplier", "vendor", "business expenses?", "purchase order"],
  RENT_AND_BILLS: ["rent", "electricity bill", "water bill", "phone bill", "internet bill", "utility bills?", "utilities"],
  FAMILY_SUPPORT: ["family support", "household expenses", "monthly support"],
  PERSONAL_TRANSFER: ["personal transfer", "to myself", "my own account"],
};

/** Words that hint at family or personal payments without stating which. They need JEV. */
const HINTS = [
  "mom", "mother", "dad", "father", "parents?", "brother", "sister", "wife", "husband", "son", "daughter",
  "family", "aunt", "uncle", "grandma", "grandmother", "grandpa", "grandfather", "friend", "gift", "help",
  "support", "loan", "pay(?:ing)? back", "birthday", "wedding",
];

/** Short names accepted when the customer corrects a purpose. */
const NAMES: Readonly<Record<string, Known>> = {
  education: "EDUCATION",
  "family support": "FAMILY_SUPPORT",
  family: "FAMILY_SUPPORT",
  business: "BUSINESS",
  payroll: "PAYROLL",
  rent: "RENT_AND_BILLS",
  bills: "RENT_AND_BILLS",
  "rent and bills": "RENT_AND_BILLS",
  personal: "PERSONAL_TRANSFER",
  "personal transfer": "PERSONAL_TRANSFER",
  other: "OTHER",
};

const LABELS: Readonly<Record<Purpose, string>> = {
  EDUCATION: "education",
  FAMILY_SUPPORT: "family support",
  BUSINESS: "business",
  PAYROLL: "payroll",
  RENT_AND_BILLS: "rent and bills",
  PERSONAL_TRANSFER: "personal transfer",
  OTHER: "other",
  UNKNOWN: "unknown",
};

const CRITERIA: Readonly<Record<Known, string>> = {
  EDUCATION: "Tuition, school, college or course fees.",
  FAMILY_SUPPORT: "Regular or one-off support for household or family living costs.",
  BUSINESS: "Paying a supplier, vendor or business invoice.",
  PAYROLL: "Salary or wages for work.",
  RENT_AND_BILLS: "Rent or utility and household bills.",
  PERSONAL_TRANSFER: "A personal transfer or gift that is not regular family support.",
  OTHER: "A stated purpose that fits none of the other categories.",
};

export type PurposeClassification = {
  status: "CLASSIFIED" | "SKIPPED";
  skipReason: "PARTIAL" | "CANCELLED" | null;
  purpose: Purpose;
  source: Exclude<PurposeSource, "USER_CONFIRMED"> | null;
  confidenceBps: bigint | null;
  model: "NOT_CALLED" | "ACCEPTED" | "ABSTAINED" | "LOW_CONFIDENCE" | "DISABLED" | string;
  clarify: boolean;
  question: string | null;
  authorizes: false;
};

export type PurposeRecord = {
  intentId: Bytes32;
  purpose: Purpose;
  source: PurposeSource;
  confidenceBps: number | null;
  inferredPurpose: Purpose | null;
  changed: boolean;
};

export type PurposeAdvice = {
  purpose: Purpose;
  purposeSource: PurposeSource | null;
  savedPreference: MemoryPreference | null;
  preferenceScope: "PURPOSE" | "ACCOUNT" | null;
  intentProfile: RiskProfile;
  preferenceMatchesIntent: boolean | null;
  advisoryCandidateId: string | null;
  advisorySettler: Address | null;
  differsFromSelection: boolean;
  purposeHistory: { successful: number; failed: number } | null;
  deadlineInSeconds: bigint | null;
  urgent: boolean;
  recipient: RecipientPattern["disposition"] | null;
  amount: ReturnType<typeof assessPaymentAmount>["disposition"] | null;
  authorizes: false;
};

/**
 * Classifies the purpose of a final, uncancelled payment request.
 *
 * Stated purposes are matched by fixed word lists and never call JEV. Only words that hint at family
 * or personal payments, or that state more than one purpose, ask JEV once over the closed category
 * set with ABSTAIN allowed. Text with no purpose words is UNKNOWN without a model call.
 *
 * Inputs:
 *   raw - The customer's words.
 *   options.final - True only for a finished transcript or submitted text. Partial text is skipped.
 *   options.cancelled - True when the caller already knows the request was cancelled.
 *   options.jev - JEV settings and an optional transport. Omitted or disabled, ambiguity stays UNKNOWN.
 *
 * Returns:
 *   The purpose, its source (EXPLICIT or INFERRED), JEV confidence when used, the model outcome, and a
 *   clarifying question when the purpose is UNKNOWN. It does not infer age, occupation or financial
 *   status, and it authorizes nothing.
 *
 * Errors: None. JEV failures become UNKNOWN with the failure code in model.
 */
export async function classifyPurpose(
  raw: string,
  options: { final: boolean; cancelled?: boolean; jev?: { config: JevConfig; transport?: JevTransport } },
): Promise<PurposeClassification> {
  if (!options.final) return skipped("PARTIAL");
  const prep = prepareUtterance(raw);
  if (options.cancelled === true || prep.cancelled) return skipped("CANCELLED");
  const text = prep.text.toLowerCase();
  const stated = statedPurposes(text);
  if (stated.length === 1 && stated[0] !== undefined) {
    return { ...base(stated[0]), source: "EXPLICIT", model: "NOT_CALLED" };
  }
  const hinted = HINTS.some((word) => new RegExp(String.raw`\b${word}\b`).test(text));
  if (stated.length === 0 && !hinted) return unknown("NOT_CALLED");
  const jev = options.jev;
  if (!jev?.config.enabled) return unknown("DISABLED");
  const allowed = Object.keys(CRITERIA) as Known[];
  const request = buildChoiceRequest(
    jev.config.model,
    PURPOSE_QUESTION_ID,
    { utterance: modelText(prep.text), categories: allowed },
    [
      "Classify the purpose of this payment from the customer's words only.",
      "Choose a category only when the words state it or clearly imply it.",
      "Do not infer the age, occupation, income or financial status of the customer or the recipient.",
      "A relative being the recipient does not by itself make a payment family support.",
      "Choose ABSTAIN when the purpose is unclear.",
    ].join(" "),
    { ...CRITERIA, [ABSTAIN]: "The purpose is unclear." },
  );
  const call = await askJev(jev.config, request.body, jev.transport ?? fetchJevTransport, allowed, PURPOSE_QUESTION_ID);
  if (!call.ok) return unknown(call.reason);
  if (call.choice === ABSTAIN || !isPurpose(call.choice)) return { ...unknown("ABSTAINED"), confidenceBps: call.confidenceBps };
  if (call.confidenceBps < MIN_PURPOSE_CONFIDENCE_BPS) return { ...unknown("LOW_CONFIDENCE"), confidenceBps: call.confidenceBps };
  return { ...base(call.choice), source: "INFERRED", confidenceBps: call.confidenceBps, model: "ACCEPTED" };
}

/**
 * Reads a purpose from a conversational correction such as "no, it's for rent".
 *
 * Inputs:
 *   raw - The customer's words.
 *
 * Returns:
 *   The one purpose stated, or null when none or several were stated. A cancelled reply is null.
 *
 * Errors: None.
 */
export function parsePurposeCorrection(raw: string): Exclude<Purpose, "UNKNOWN"> | null {
  const prep = prepareUtterance(raw);
  if (prep.cancelled) return null;
  const text = prep.text.toLowerCase();
  const found = new Set<Known>(statedPurposes(text));
  const longest = Object.keys(NAMES).sort((left, right) => right.length - left.length);
  let rest = text;
  for (const name of longest) {
    const pattern = new RegExp(String.raw`\b${name}\b`);
    if (!pattern.test(rest)) continue;
    const purpose = NAMES[name];
    if (purpose !== undefined) found.add(purpose);
    rest = rest.replace(pattern, " ");
  }
  return found.size === 1 ? [...found][0] ?? null : null;
}

/**
 * Stores a purpose on the owner's intent. It never touches amounts, limits or the request digest.
 *
 * A USER_CONFIRMED value replaces any system value and keeps the first system value in
 * inferredPurpose. A system value (EXPLICIT or INFERRED) never replaces a USER_CONFIRMED one.
 * Repeating the stored value changes nothing.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   caller - Authenticated owner. Another owner's intent is not found.
 *   intentId - Intent to label.
 *   update - Purpose, source and JEV confidence (INFERRED only).
 *
 * Returns:
 *   The stored record, with changed false when nothing was written. Null when the owner has no
 *   such intent.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the intent id is not 32 bytes.
 *   DatabaseError - If the database is unavailable.
 */
export async function setIntentPurpose(
  pool: Pool,
  caller: ApiCaller,
  intentId: string,
  update: { purpose: Purpose; source: PurposeSource; confidenceBps?: bigint | null },
): Promise<PurposeRecord | null> {
  const id = parseBytes32(intentId);
  const owner = parseAddress(caller.ownerAddress);
  const confidence = update.source === "INFERRED" && update.confidenceBps != null ? Number(update.confidenceBps) : null;
  return withTransaction(pool, async (tx) => {
    const found = await tx.query<{ purpose: Purpose | null; purpose_source: PurposeSource | null; purpose_confidence_bps: number | null; inferred_purpose: Purpose | null }>(
      `SELECT purpose, purpose_source, purpose_confidence_bps, inferred_purpose FROM intents
        WHERE intent_id = $1 AND owner_id = $2 AND owner_address = $3 FOR UPDATE`,
      [id, caller.ownerId, owner],
    );
    const row = found.rows[0];
    if (row === undefined) return null;
    const keep = (row.purpose_source === "USER_CONFIRMED" && update.source !== "USER_CONFIRMED") ||
      (row.purpose === update.purpose && row.purpose_source === update.source && row.purpose_confidence_bps === confidence);
    if (keep && row.purpose !== null && row.purpose_source !== null) {
      return { intentId: id, purpose: row.purpose, source: row.purpose_source, confidenceBps: row.purpose_confidence_bps, inferredPurpose: row.inferred_purpose, changed: false };
    }
    const inferred = update.source === "USER_CONFIRMED" && row.purpose_source !== null && row.purpose_source !== "USER_CONFIRMED"
      ? row.inferred_purpose ?? row.purpose
      : row.inferred_purpose;
    await tx.query(
      `UPDATE intents SET purpose = $2, purpose_source = $3, purpose_confidence_bps = $4,
              inferred_purpose = $5, purpose_updated_at = now()
        WHERE intent_id = $1`,
      [id, update.purpose, update.source, confidence, inferred],
    );
    return { intentId: id, purpose: update.purpose, source: update.source, confidenceBps: confidence, inferredPurpose: inferred, changed: true };
  });
}

/**
 * Relates a finished auction to the payment's purpose and the owner's explicit preferences.
 *
 * It re-ranks the eligible quotes under the preference saved for this purpose (or the account
 * preference) using the auction's own trusted failure estimates, to show what that preference
 * would favor. It never changes the selection, the intent's profile or any limit.
 *
 * Inputs:
 *   input.decision - Verified auction result.
 *   input.intentProfile - Profile the intent authorized.
 *   input.purpose - Purpose, UNKNOWN when not established, and its source.
 *   input.context - Account payment context, or null.
 *   input.recipient - Recipient pattern, or null.
 *   input.amount - Amount assessment, or null.
 *   input.deadlineSeconds - Intent deadline in Unix seconds, or null.
 *   input.nowSeconds - Current Unix time.
 *
 * Returns:
 *   The saved preference and its scope, whether it matches the intent, the candidate it would favor,
 *   verified outcomes for this purpose, urgency, recipient and amount codes. authorizes is false.
 *
 * Errors: None.
 */
export function purposeAdvice(input: {
  decision: AuctionDecision;
  intentProfile: RiskProfile;
  purpose: Purpose;
  purposeSource: PurposeSource | null;
  context: PaymentContext | null;
  recipient?: RecipientPattern | null;
  amount?: ReturnType<typeof assessPaymentAmount> | null;
  deadlineSeconds?: bigint | null;
  nowSeconds: bigint;
}): PurposeAdvice {
  const forPurpose = input.purpose === "UNKNOWN" ? undefined : input.context?.purposePreferences[input.purpose];
  const account = input.context?.explicitRiskPreference ?? null;
  const saved = forPurpose ?? account;
  let advisory: AuctionDecision["rank"]["eligible"][number] | null = null;
  if (saved !== null) {
    advisory = input.decision.rank.eligible.map((item) => {
      const scored = scoreQuote(item.offer, saved, null, 0n, item.score.trustedFailureBps);
      const latency = saved === "BEST_PRICE" ? 0n : item.score.latencyPenaltyPaise;
      return { offer: item.offer, score: { ...scored, score: scored.score - latency, latencyPenaltyPaise: latency } };
    }).sort(compareRanked)[0] ?? null;
  }
  const history = input.purpose === "UNKNOWN" ? undefined : input.context?.purposes[input.purpose];
  const deadlineIn = input.deadlineSeconds == null ? null : input.deadlineSeconds - input.nowSeconds;
  return {
    purpose: input.purpose,
    purposeSource: input.purposeSource,
    savedPreference: saved,
    preferenceScope: forPurpose !== undefined ? "PURPOSE" : account !== null ? "ACCOUNT" : null,
    intentProfile: input.intentProfile,
    preferenceMatchesIntent: saved === null ? null : saved === input.intentProfile,
    advisoryCandidateId: advisory?.offer.candidateId ?? null,
    advisorySettler: advisory ? parseAddress(advisory.offer.signed.quote.settler) : null,
    differsFromSelection: advisory !== null && input.decision.selectedCandidateId !== null && advisory.offer.candidateId !== input.decision.selectedCandidateId,
    purposeHistory: history ? { successful: history.successful, failed: history.failed } : null,
    deadlineInSeconds: deadlineIn,
    urgent: deadlineIn !== null && deadlineIn <= URGENT_DEADLINE_SECONDS,
    recipient: input.recipient?.disposition ?? null,
    amount: input.amount?.disposition ?? null,
    authorizes: false,
  };
}

/**
 * Speaks a recommendation using only facts present in the explanation and the purpose advice.
 *
 * Inputs:
 *   explanation - Result of explainRecommendation.
 *   advice - Result of purposeAdvice.
 *   verifiedNames - ENS names by lowercase settler, supplied only after the identity gate verified them.
 *
 * Returns:
 *   Plain sentences. "Based on verified history" appears only when history changed the ranking and
 *   the evidence is sufficient; otherwise the limitation is stated. No recipient is named.
 *
 * Errors: None.
 */
export function recommendationText(
  explanation: RecommendationExplanation,
  advice: PurposeAdvice,
  verifiedNames: ReadonlyMap<Address, string> = new Map(),
): string {
  const name = (address: Address) => verifiedNames.get(address) ?? address;
  const label = LABELS[advice.purpose];
  const lines: string[] = [];
  if (advice.purpose === "UNKNOWN") lines.push("I could not tell what this payment is for. What is it for?");
  else if (advice.purposeSource === "INFERRED") lines.push(`I took this as a ${label} payment. Tell me if that is wrong.`);
  if (advice.savedPreference !== null) {
    const scope = advice.preferenceScope === "PURPOSE" ? ` for ${label} payments` : "";
    lines.push(`You chose ${preferencePhrase(advice.savedPreference)}${scope}.`);
  }
  for (const item of explanation.alternatives) {
    if (!item.eligible || item.recipientDeltaPaise <= 0n) continue;
    const trend = explanation.reliabilityChanges.find((change) => change.settlerAddress === item.settlerAddress)?.trend;
    if (trend === "WORSENING") lines.push(`${name(item.settlerAddress)} offers a better rate, but its recent reliability has declined.`);
    else if (item.failureDeltaBps > 0n) lines.push(`${name(item.settlerAddress)} offers a better rate, but has a higher estimated failure rate.`);
    else lines.push(`${name(item.settlerAddress)} offers a better rate.`);
  }
  if (explanation.selectedSettler === null) {
    lines.push("I am not recommending any quote.");
  } else if (explanation.history === "CHANGED_RECOMMENDATION" && explanation.evidence === "SUFFICIENT") {
    lines.push(`Based on verified history, I recommend ${name(explanation.selectedSettler)}.`);
  } else {
    lines.push(`I recommend ${name(explanation.selectedSettler)}.`);
    if (explanation.evidence === "INSUFFICIENT") {
      lines.push("There is not enough verified history to compare reliability, so this rests mainly on price and the default estimate.");
    }
  }
  if (advice.differsFromSelection && advice.advisorySettler !== null && advice.savedPreference !== null) {
    lines.push(`Your saved preference would favor ${name(advice.advisorySettler)}. This payment was authorized as ${advice.intentProfile}, so I did not change it.`);
  }
  if (advice.purposeHistory === null && advice.purpose !== "UNKNOWN") lines.push(`I have no verified ${label} payments for you yet.`);
  if (advice.recipient === "RECURRING") lines.push("You have paid this recipient regularly before.");
  if (advice.amount === "UNUSUALLY_LARGE") lines.push("This amount is much larger than your recent payments to this recipient. Please confirm it.");
  if (advice.urgent) lines.push("Your deadline is close. Settlement time is not measured yet, so I cannot compare speed.");
  lines.push("Purpose and preferences are advice only. Your authorized limits still apply.");
  return lines.join(" ");
}

/**
 * Lists the purposes stated outright in lowercase text.
 *
 * Inputs:
 *   text - Lowercase customer words.
 *
 * Returns:
 *   Each category whose stated words appear, in a fixed order.
 *
 * Errors: None.
 */
function statedPurposes(text: string): Known[] {
  return (Object.keys(STATED) as (keyof typeof STATED)[])
    .filter((key) => STATED[key].some((word) => new RegExp(String.raw`\b${word}\b`).test(text)));
}

/**
 * Prepares text for JEV: identifiers and numbers removed, length bounded.
 *
 * Inputs:
 *   text - Cleaned customer words.
 *
 * Returns:
 *   Redacted text of at most MAX_PURPOSE_TEXT characters.
 *
 * Errors: None.
 */
function modelText(text: string): string {
  return redactForModel(text, []).replace(/\d[\d,.]*/g, "#").slice(0, MAX_PURPOSE_TEXT);
}

/**
 * Builds a classified result for one purpose.
 *
 * Inputs:
 *   purpose - Category.
 *
 * Returns:
 *   A CLASSIFIED result with no source yet.
 *
 * Errors: None.
 */
function base(purpose: Purpose): PurposeClassification {
  return { status: "CLASSIFIED", skipReason: null, purpose, source: null, confidenceBps: null, model: "NOT_CALLED", clarify: false, question: null, authorizes: false };
}

/**
 * Builds an UNKNOWN result with a clarifying question.
 *
 * Inputs:
 *   model - Model outcome code.
 *
 * Returns:
 *   UNKNOWN with clarify true.
 *
 * Errors: None.
 */
function unknown(model: string): PurposeClassification {
  return { ...base("UNKNOWN"), model, clarify: true, question: "What is this payment for? For example education, family support, business, payroll, rent and bills, or a personal transfer." };
}

/**
 * Builds a skipped result.
 *
 * Inputs:
 *   reason - PARTIAL or CANCELLED.
 *
 * Returns:
 *   SKIPPED with UNKNOWN purpose and no question.
 *
 * Errors: None.
 */
function skipped(reason: "PARTIAL" | "CANCELLED"): PurposeClassification {
  return { ...base("UNKNOWN"), status: "SKIPPED", skipReason: reason };
}

/**
 * Words a preference in plain language.
 *
 * Inputs:
 *   preference - Saved preference.
 *
 * Returns:
 *   A short phrase.
 *
 * Errors: None.
 */
function preferencePhrase(preference: MemoryPreference): string {
  if (preference === "CONSERVATIVE") return "reliable settlement over price";
  if (preference === "BEST_PRICE") return "the lowest cost";
  return "a balance of cost and reliability";
}

/** Phrases the payment compiler already reads as each preference. */
export const PREFERENCE_PHRASE: Readonly<Record<RiskPreference, string>> = {
  CONSERVATIVE: "most reliable",
  BALANCED: "balanced",
  AGGRESSIVE: "best rate",
};

export type PaymentInsight = {
  purpose: Purpose;
  purposeSource: PurposeSource | null;
  confidenceBps: bigint | null;
  classification: PurposeClassification["model"] | "USER_CONFIRMED";
  riskSuggestion: {
    suggested: RiskPreference;
    savedPreference: MemoryPreference;
    scope: "PURPOSE" | "ACCOUNT";
    current: RiskPreference;
    phrase: string;
  } | null;
  clarify: string | null;
  evidence: {
    purposeHistory: { successful: number; failed: number } | null;
    recipient: RecipientPattern["disposition"] | null;
    amount: ReturnType<typeof assessPaymentAmount>["disposition"] | null;
    observerFresh: boolean | null;
    agents: { settlerAddress: Address; trend: AgentHistory["trend"]; recent: AgentHistory["recent"]; earlier: AgentHistory["earlier"] }[];
  };
  quotes: "INDICATIVE" | "MARKET_CLOSED" | "UNAVAILABLE";
  lines: string[];
  announce: string | null;
  authorizes: false;
};

/**
 * Combines purpose, customer memory and the draft's own preference into pre-authorization advice.
 *
 * It suggests the preference saved for this purpose but never applies it. It asks about purpose
 * only when the answer would change that suggestion, so an UNKNOWN purpose never blocks a valid
 * payment. Agent quotes exist only after the order is locked, so no agent or quoted amount is named.
 *
 * Inputs:
 *   input.purpose - Purpose, source, confidence and model outcome to report.
 *   input.context - Account payment context, or null without a database or vault.
 *   input.recipient - Recipient pattern, or null.
 *   input.amount - Amount assessment, or null.
 *   input.draftPreference - Preference on the draft.
 *   input.draftPreferenceSource - Where it came from. DEFAULT means the customer did not choose.
 *   input.quoteText - Indicative quote lines and speech, or null when no quote could be priced.
 *   input.quoteStatus - INDICATIVE, MARKET_CLOSED or UNAVAILABLE; defaults from quoteText.
 *
 * Returns:
 *   The suggestion, any material clarifying question, the verified evidence, display lines, and a
 *   short announcement when something material was found. authorizes is always false.
 *
 * Errors: None.
 */
export function paymentInsight(input: {
  purpose: { purpose: Purpose; source: PurposeSource | null; confidenceBps: bigint | null; model: PaymentInsight["classification"] };
  context: PaymentContext | null;
  recipient: RecipientPattern | null;
  amount: ReturnType<typeof assessPaymentAmount> | null;
  draftPreference: RiskPreference;
  draftPreferenceSource: string;
  quoteText?: { lines: string[]; spoken: string } | null;
  quoteStatus?: PaymentInsight["quotes"];
}): PaymentInsight {
  const { purpose } = input.purpose;
  const label = LABELS[purpose];
  const preferences = input.context?.purposePreferences ?? {};
  const forPurpose = purpose === "UNKNOWN" ? undefined : preferences[purpose];
  const saved = forPurpose ?? preferences.ANY ?? null;
  const suggested: RiskPreference | null = saved === null ? null : saved === "BEST_PRICE" ? "AGGRESSIVE" : saved;
  const riskSuggestion = saved !== null && suggested !== null && suggested !== input.draftPreference
    ? { suggested, savedPreference: saved, scope: forPurpose !== undefined ? "PURPOSE" as const : "ACCOUNT" as const, current: input.draftPreference, phrase: PREFERENCE_PHRASE[suggested] }
    : null;

  let clarify: string | null = null;
  if (purpose === "UNKNOWN" && input.purpose.model !== "USER_CONFIRMED") {
    const baseline = preferences.ANY ?? null;
    const distinct = (Object.entries(preferences) as [string, MemoryPreference][])
      .filter(([key, value]) => key !== "ANY" && value !== baseline)
      .map(([key]) => LABELS[key as Purpose]);
    if (distinct.length > 0) clarify = `Is this payment for ${distinct.join(" or ")}? Your saved preference depends on it.`;
  }

  const history = purpose === "UNKNOWN" ? undefined : input.context?.purposes[purpose];
  const worsening = (input.context?.agents ?? []).filter((agent) => agent.trend === "WORSENING");
  const lines: string[] = [];
  const spoken: string[] = [];
  if (purpose !== "UNKNOWN") {
    if (input.purpose.source === "INFERRED") {
      lines.push(`This looks like a ${label} payment. Say "it's for" and the purpose to correct it.`);
      spoken.push(`This looks like a ${label} payment. Tell me if that's wrong.`);
    } else {
      lines.push(`Purpose: ${label}${input.purpose.source === "USER_CONFIRMED" ? " (you confirmed it)" : ""}.`);
    }
  } else if (clarify === null) {
    lines.push("Purpose not identified. That does not block the payment.");
  }
  if (clarify !== null) {
    lines.push(clarify);
    spoken.push(clarify);
  }
  if (riskSuggestion !== null) {
    const scope = riskSuggestion.scope === "PURPOSE" ? ` for ${label} payments` : "";
    const keep = input.draftPreferenceSource === "DEFAULT" ? "" : " You chose a different one for this payment, so I kept yours.";
    const text = `You saved ${preferencePhrase(riskSuggestion.savedPreference)}${scope}. Say "make it the ${riskSuggestion.phrase}" to use it before you authorize.${keep}`;
    lines.push(text);
    spoken.push(text);
  }
  if (input.context !== null) {
    lines.push(history === undefined
      ? purpose === "UNKNOWN" ? "No purpose history applies." : `No verified ${label} payments yet.`
      : `${history.successful} verified ${label} payments settled and ${history.failed} failed.`);
    for (const agent of worsening) {
      const text = `${shortAddress(agent.settlerAddress)} had ${agent.recent.failures} final failures in its latest ${agent.recent.samples} verified settlements, up from ${agent.earlier.failures} in the ${agent.earlier.samples} before.`;
      lines.push(text);
      spoken.push(text);
    }
    if (worsening.length === 0) lines.push("No verified change in agent reliability, or too little recent evidence to judge one.");
    if (!input.context.observer.recentlyAdvanced) lines.push("Settlement observations are not current, so reliability evidence may be stale.");
  } else {
    lines.push("Payment history is unavailable on this server.");
  }
  if (input.recipient?.disposition === "RECURRING") lines.push("You have paid this recipient regularly before.");
  else if (input.recipient?.disposition === "PREVIOUSLY_PAID") lines.push("You have paid this recipient before.");
  if (input.amount?.disposition === "UNUSUALLY_LARGE") {
    const text = "This amount is much larger than your recent payments to this recipient. Please check it.";
    lines.push(text);
    spoken.push(text);
  }
  if (input.quoteText) {
    lines.push(...input.quoteText.lines);
    spoken.push(input.quoteText.spoken);
  } else {
    lines.push("No indicative quote is available, so I can't name an agent or estimate the recipient amount yet. The signed quote comes after you authorize.");
  }
  return {
    purpose,
    purposeSource: input.purpose.source,
    confidenceBps: input.purpose.confidenceBps,
    classification: input.purpose.model,
    riskSuggestion,
    clarify,
    evidence: {
      purposeHistory: history ? { successful: history.successful, failed: history.failed } : null,
      recipient: input.recipient?.disposition ?? null,
      amount: input.amount?.disposition ?? null,
      observerFresh: input.context?.observer.recentlyAdvanced ?? null,
      agents: (input.context?.agents ?? []).map((agent) => ({ settlerAddress: agent.settlerAddress, trend: agent.trend, recent: agent.recent, earlier: agent.earlier })),
    },
    quotes: input.quoteStatus ?? (input.quoteText ? "INDICATIVE" : "UNAVAILABLE"),
    lines,
    announce: spoken.length === 0 ? null : spoken.join(" "),
    authorizes: false,
  };
}

/**
 * Shortens a settler address for display and speech. ENS names are not claimed here.
 *
 * Inputs:
 *   address - Settler account.
 *
 * Returns:
 *   The first six and last four characters.
 *
 * Errors: None.
 */
function shortAddress(address: Address): string {
  return `Agent ${address.slice(0, 6)}…${address.slice(-4)}`;
}
