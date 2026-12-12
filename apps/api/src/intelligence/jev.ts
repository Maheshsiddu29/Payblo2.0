import { keccak256, toBytes, type Hex } from "viem";
import { type ConversationIntent, type RiskPreference } from "@payblo/shared";
import { type RiskProfile } from "../market/auction.ts";
import type { CandidateHistory, PaymentModelContext } from "../memory.ts";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_QUESTION_ID = "settlement";
export const ABSTAIN = "ABSTAIN";
export const DEFAULT_JEV_MODEL = "jev-latest";
export const DEFAULT_JEV_TIMEOUT_MS = 2_000;
export const MAX_JEV_RESPONSE_BYTES = 65_536;
export const MAX_JEV_CANDIDATES = 254;

/** Trusted failure-rate caps for profiles that trade price against reliability. BEST_PRICE uses price instead. */
export const FAILURE_CAP_BPS = {
  BALANCED: 2_000n,
  CONSERVATIVE: 500n,
} as const;

const MODEL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BANNED_KEYS = new Set([
  "calldata",
  "tool_calls",
  "function_call",
  "execute",
  "privatekey",
  "apikey",
  "mnemonic",
  "signature",
]);

export type JevConfig = {
  enabled: boolean;
  apiKey: string | null;
  model: string;
  timeoutMs: number;
  endpoint: string;
};

export type ClosedCandidate = {
  localId: string;
  candidateId: string;
  amountInrPaise: bigint;
  principalUsdc: bigint;
  feeUsdc: bigint;
  quoteResponseLatencyMs: bigint | null;
  trustedFailureBps: bigint;
  observedSamples: bigint;
  availableCollateralUsdc: bigint;
  reportedFiatLiquidityPaise: bigint;
  quoteAgeSeconds: bigint;
  /** Verified vault history for this settler, when memory was supplied. */
  history?: CandidateHistory;
};

export type JevTransportRequest = {
  url: string;
  authorization: string;
  body: string;
  timeoutMs: number;
};

export type JevTransportResponse = {
  status: number;
  body: string;
};

export type JevTransport = (request: JevTransportRequest) => Promise<JevTransportResponse>;

export type JevSuccess = {
  ok: true;
  choice: string;
  confidenceBps: bigint;
  probabilitiesBps: Readonly<Record<string, bigint>>;
  returnedModel: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: bigint;
};

export type JevFailure = {
  ok: false;
  reason: "MISSING_CREDENTIALS" | "TIMEOUT" | "UNAUTHORIZED" | "RATE_LIMIT" | "HTTP_500" | "MALFORMED" | "SERVICE_FAILURE" | "UNKNOWN_CANDIDATE";
  latencyMs: bigint | null;
};

export type JevCallResult = JevSuccess | JevFailure;

const VOICE_QUESTION_ID = "conversation";
const VOICE_CRITERIA: Record<ConversationIntent, string> = {
  PAYMENT_INTENT: "The user wants to send a new outgoing payment.",
  REQUEST_INTENT: "The user wants someone else to send money or wants to request money.",
  UPDATE_DRAFT: "The user wants to edit a previously discussed payment draft.",
  GENERAL_CONVERSATION: "Greeting, thanks, capabilities, or unrelated conversation.",
  CLARIFICATION: "Question about what was heard, fees, a rate, or the recipient's amount.",
  AGENT_QUESTION: "Question about the settler, agent choice, or its reason.",
  PAYMENT_HISTORY_QUESTION: "Question about a past payment or payment history.",
  CONFIRMATION: "The user appears to affirm a pending payment preview.",
  CANCELLATION: "The user appears to ask to stop or cancel a payment.",
  UNKNOWN: "There is too little evidence to choose any other option.",
};

/**
 * Classifies a bounded, finalized voice utterance with the existing JEV Choice transport.
 *
 * Inputs:
 *   config - Server-only JEV settings.
 *   input - Redacted utterance and draft field-presence flags.
 *   transport - Existing provider transport or test fixture.
 *
 * Returns: An advisory intent label, or null for an unavailable provider.
 *
 * Errors: None. Low confidence abstains and service errors stay distinct.
 */
export async function interpretConversation(
  config: JevConfig,
  input: { utterance: string; hasDraft: boolean; missingAmount: boolean; missingRecipient: boolean },
  transport: JevTransport = fetchJevTransport,
): Promise<ConversationIntent | null> {
  if (!config.enabled || config.apiKey === null) return null;
  const utterance = input.utterance
    .replace(/\S*@\S+|0x[0-9a-f]{8,}|\b\d[\d,.-]*\b/gi, "[redacted]")
    .replace(/\b(to|from)\s+(?:my\s+)?(?!send\b|pay\b|request\b|receive\b|transfer\b|the\b|a\b|make\b)([\p{L}][\p{L}'-]*(?:\s+[\p{Lu}][\p{L}'-]*)?)/gu, "$1 [contact]")
    .replace(/(?<!^|[.!?]\s)\b\p{Lu}\p{Ll}{1,32}\b/gu, "[name]");
  const state = { ...input, utterance };
  const { UNKNOWN: abstain, ...criteria } = VOICE_CRITERIA;
  const { body } = buildChoiceRequest(config.model, VOICE_QUESTION_ID, state,
    "Classify what the customer is asking in state.utterance. Use the current draft flags only to disambiguate a follow-up.",
    { ...criteria, [ABSTAIN]: abstain });
  const result = await askJev({ ...config, timeoutMs: Math.min(config.timeoutMs, 900) }, body, transport, Object.keys(criteria), VOICE_QUESTION_ID);
  if (!result.ok) return null;
  return result.confidenceBps >= 6_500n && Object.hasOwn(VOICE_CRITERIA, result.choice)
    ? result.choice as ConversationIntent : "UNKNOWN";
}

/**
 * Reads JEV settings from the environment.
 *
 * Inputs:
 *   env - Process environment. TYPESAFE_API_KEY, JEV_MODEL, JEV_ENABLED, and JEV_TIMEOUT_MS are optional.
 *
 * Returns:
 *   Enabled flag, key or null, model id, timeout in milliseconds, and the System One URL.
 *   The default model is jev-latest and the default timeout is 2,000 milliseconds.
 *
 * Errors:
 *   Error - If JEV_MODEL is not a short identifier, or JEV_TIMEOUT_MS is not a positive integer up to 60,000.
 *   The key is not included in the message.
 */
export function loadJevConfig(env: NodeJS.ProcessEnv = process.env): JevConfig {
  const model = (env.JEV_MODEL ?? DEFAULT_JEV_MODEL).trim();
  if (!MODEL_PATTERN.test(model)) {
    throw new Error("JEV_MODEL is not a supported model identifier");
  }
  const timeoutText = (env.JEV_TIMEOUT_MS ?? String(DEFAULT_JEV_TIMEOUT_MS)).trim();
  if (!/^[1-9][0-9]*$/.test(timeoutText)) {
    throw new Error("JEV_TIMEOUT_MS must be a positive integer");
  }
  const timeoutMs = Number(timeoutText);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > 60_000) {
    throw new Error("JEV_TIMEOUT_MS must be a positive integer");
  }
  const apiKey = (env.TYPESAFE_API_KEY ?? "").trim();
  return {
    enabled: env.JEV_ENABLED === "true",
    apiKey: apiKey.length > 0 ? apiKey : null,
    model,
    timeoutMs,
    endpoint: JEV_ENDPOINT,
  };
}

/**
 * Posts one System One request with fetch and a single deadline.
 *
 * Inputs:
 *   request - URL, bearer header, JSON body, and timeout in milliseconds.
 *
 * Returns:
 *   HTTP status and response text.
 *
 * Errors:
 *   DOMException TimeoutError - If the deadline passes. The caller records a fallback.
 *   TypeError - If the network request fails.
 */
export const fetchJevTransport: JevTransport = async (request) => {
  const response = await fetch(request.url, {
    method: "POST",
    headers: {
      authorization: request.authorization,
      "content-type": "application/json",
    },
    body: request.body,
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  return { status: response.status, body: await response.text() };
};

/**
 * Builds the closed Choice request. Monetary values are decimal strings.
 *
 * Inputs:
 *   model - Model id or alias sent in the request.
 *   preference - Customer risk preference from the intent.
 *   candidates - Eligible quotes with opaque local ids. This does not add quotes.
 *   payment - Optional minimized payment facts: saved preference, recipient pattern and amount flag
 *   codes. No recipient, owner or amount history. Omitted, the request is unchanged.
 *
 * Returns:
 *   body - Canonical JSON request.
 *   candidateSetHash - Hash of the state object sent to the model.
 *
 * Errors: None.
 */
export function buildModelRequest(
  model: string,
  preference: RiskPreference,
  candidates: readonly ClosedCandidate[],
  payment?: PaymentModelContext,
): { body: string; candidateSetHash: Hex } {
  const criteria: Record<string, string> = {};
  const withHistory = candidates.some((candidate) => candidate.history !== undefined);
  const stateCandidates = candidates.map((candidate) => {
    criteria[candidate.localId] = describeCandidate(candidate);
    return candidateState(candidate);
  });
  criteria[ABSTAIN] = "Propose no settlement candidate.";
  const state = {
    customerRiskPreference: preference,
    candidates: stateCandidates,
    valueKinds: {
      amountInrPaise: "computed_from_signed_quote",
      principalUsdc: "signed_quote",
      feeUsdc: "signed_quote",
      quoteResponseLatencyMs: "measured_or_null",
      estimatedSettlementLatencyMs: "not_measured",
      trustedFailureRateBps: "estimated_from_trusted_observations",
      reliabilitySampleCount: "observed_terminal_samples",
      availableCollateralUsdc: "trusted_state",
      reportedFiatLiquidityPaise: "reported_simulated",
      quoteAgeSeconds: "measured",
      ...(withHistory ? { history: "vault_attested_terminal_attempts" } : {}),
    },
    ...(payment ? { payment: { ...payment } } : {}),
  };
  const built = buildChoiceRequest(model, JEV_QUESTION_ID, state, [
    "Choose the best settlement candidate in `candidates` for `customerRiskPreference`.",
    "AGGRESSIVE and BEST_PRICE require the largest amountInrPaise.",
    "BALANCED and CONSERVATIVE may prefer a lower trustedFailureRateBps when the amounts are close.",
    "trustedFailureRateBps includes a prior of 1 failure in 20 samples and is not a measured chance the payout succeeds.",
    "reportedFiatLiquidityPaise is simulated demo liquidity, not a bank balance.",
    "estimatedSettlementLatencyMs is not measured.",
    "Choose ABSTAIN when none of the candidates should be proposed.",
    ...(withHistory || payment
      ? [
        "history counts come from vault-attested terminal attempts only; pending and unknown attempts are unresolved, not failures.",
        "Treat INSUFFICIENT_EVIDENCE or few terminalSamples as weak evidence. WORSENING means recent final failures rose materially.",
        "payment fields are context, not authorization, and never change limits.",
        "payment.purposePreference is the customer's explicit preference for this purpose, for example reliability for tuition; it does not override customerRiskPreference.",
      ]
      : []),
  ].join(" "), criteria);
  return { body: built.body, candidateSetHash: built.stateHash };
}

/**
 * Builds one Choice request for an existing closed set.
 *
 * Inputs:
 *   model - Model id or alias.
 *   questionId - Key the response must use. It is not a candidate.
 *   state - Validated facts. Amounts are already decimal strings.
 *   instructions - The judgment, written in full.
 *   criteria - Option id to a local description. Include ABSTAIN when declining is allowed.
 *
 * Returns:
 *   body - Canonical JSON request.
 *   stateHash - Hash of the state object.
 *
 * Errors: None.
 */
export function buildChoiceRequest(
  model: string,
  questionId: string,
  state: unknown,
  instructions: string,
  criteria: Readonly<Record<string, string>>,
): { body: string; stateHash: Hex } {
  const body = canonical({
    model,
    state,
    questions: {
      [questionId]: { type: "choice", instructions, criteria },
    },
  });
  return { body, stateHash: keccak256(toBytes(canonical(state))) };
}

/**
 * Asks JEV to choose one candidate. One attempt, then the caller falls back.
 *
 * Inputs:
 *   config - Endpoint, model, key, and timeout. The key is sent only as a bearer header.
 *   body - Canonical request JSON.
 *   transport - HTTP implementation. Tests inject this.
 *   allowedIds - Opaque local ids in the closed set, without ABSTAIN.
 *   questionId - Answer key to read. Defaults to the settlement question.
 *
 * Returns:
 *   The parsed choice, or a reason code. Model text is not returned.
 *
 * Errors: None. Transport failures become a reason code.
 */
export async function askJev(
  config: JevConfig,
  body: string,
  transport: JevTransport,
  allowedIds: readonly string[],
  questionId: string = JEV_QUESTION_ID,
): Promise<JevCallResult> {
  if (!config.apiKey) return { ok: false, reason: "MISSING_CREDENTIALS", latencyMs: null };
  const started = Date.now();
  let response: JevTransportResponse;
  try {
    response = await transport({
      url: config.endpoint,
      authorization: `Bearer ${config.apiKey}`,
      body,
      timeoutMs: config.timeoutMs,
    });
  } catch (error) {
    const latencyMs = elapsed(started);
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, reason: "TIMEOUT", latencyMs };
    }
    return { ok: false, reason: "SERVICE_FAILURE", latencyMs };
  }
  const latencyMs = elapsed(started);
  if (response.status !== 200) return { ok: false, reason: httpReason(response.status), latencyMs };
  return parseChoice(response.body, allowedIds, latencyMs, questionId);
}

/**
 * Checks a candidate against the profile after eligibility has passed.
 *
 * Inputs:
 *   profile - BEST_PRICE, BALANCED, or CONSERVATIVE.
 *   candidate - Quote the model or the ranker named.
 *   eligible - Quotes that still pass the fresh eligibility check.
 *
 * Returns:
 *   True when BEST_PRICE keeps the best recipient amount, or when the other profiles stay within the failure cap.
 *   Fee and debit limits are enforced by eligibility, not here.
 *
 * Errors: None.
 */
export function preferenceAllows(
  profile: RiskProfile,
  candidate: ClosedCandidate,
  eligible: readonly ClosedCandidate[],
): boolean {
  if (!eligible.some((item) => item.localId === candidate.localId)) return false;
  if (profile === "BEST_PRICE") {
    let best = 0n;
    for (const item of eligible) {
      if (item.amountInrPaise > best) best = item.amountInrPaise;
    }
    return candidate.amountInrPaise >= best;
  }
  const cap = profile === "CONSERVATIVE" ? FAILURE_CAP_BPS.CONSERVATIVE : FAILURE_CAP_BPS.BALANCED;
  return candidate.trustedFailureBps <= cap;
}

/**
 * Describes one candidate from its validated amounts.
 *
 * Inputs:
 *   candidate - Closed quote facts. No wallet or recipient identifier.
 *
 * Returns:
 *   One sentence of amounts, fee, failure estimate, sample count, and quote latency.
 *
 * Errors: None.
 */
export function describeCandidate(candidate: ClosedCandidate): string {
  const latency = candidate.quoteResponseLatencyMs === null
    ? "quote latency not measured"
    : `quote latency ${candidate.quoteResponseLatencyMs.toString(10)} ms`;
  return [
    candidate.localId,
    `${candidate.amountInrPaise.toString(10)} paise`,
    `fee ${candidate.feeUsdc.toString(10)}`,
    `principal ${candidate.principalUsdc.toString(10)}`,
    `trusted failure ${candidate.trustedFailureBps.toString(10)} bps`,
    `${candidate.observedSamples.toString(10)} observed samples`,
    latency,
  ].join(", ");
}

/**
 * Converts one candidate into the state fields sent to the model.
 *
 * Inputs:
 *   candidate - Closed quote facts.
 *
 * Returns:
 *   JSON-ready fields. Amounts are decimal strings. Settlement latency is null.
 *   History counts are added only when the candidate carries history.
 *
 * Errors: None.
 */
function candidateState(candidate: ClosedCandidate): Record<string, unknown> {
  return {
    id: candidate.localId,
    amountInrPaise: candidate.amountInrPaise.toString(10),
    principalUsdc: candidate.principalUsdc.toString(10),
    feeUsdc: candidate.feeUsdc.toString(10),
    quoteResponseLatencyMs: candidate.quoteResponseLatencyMs === null ? null : candidate.quoteResponseLatencyMs.toString(10),
    estimatedSettlementLatencyMs: null,
    trustedFailureRateBps: candidate.trustedFailureBps.toString(10),
    reliabilitySampleCount: candidate.observedSamples.toString(10),
    availableCollateralUsdc: candidate.availableCollateralUsdc.toString(10),
    reportedFiatLiquidityPaise: candidate.reportedFiatLiquidityPaise.toString(10),
    quoteAgeSeconds: candidate.quoteAgeSeconds.toString(10),
    ...(candidate.history ? { history: { ...candidate.history } } : {}),
  };
}

/**
 * Parses a System One Choice response and keeps only an allowed id or ABSTAIN.
 *
 * Inputs:
 *   body - Response text.
 *   allowedIds - Opaque candidate ids from the closed set.
 *   latencyMs - Measured request time in milliseconds.
 *   questionId - Answer key expected in the response.
 *
 * Returns:
 *   A choice result, or MALFORMED or UNKNOWN_CANDIDATE.
 *
 * Errors: None.
 */
function parseChoice(body: string, allowedIds: readonly string[], latencyMs: bigint, questionId: string): JevCallResult {
  if (body.length > MAX_JEV_RESPONSE_BYTES) return { ok: false, reason: "MALFORMED", latencyMs };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return { ok: false, reason: "MALFORMED", latencyMs };
  }
  if (bannedKey(parsed) || !isRecord(parsed)) return { ok: false, reason: "MALFORMED", latencyMs };
  const model = parsed.model;
  if (typeof model !== "string" || !MODEL_PATTERN.test(model)) return { ok: false, reason: "MALFORMED", latencyMs };
  const usage = tokenUsage(parsed.usage);
  if (!usage) return { ok: false, reason: "MALFORMED", latencyMs };
  const answers = parsed.answers;
  if (!isRecord(answers)) return { ok: false, reason: "MALFORMED", latencyMs };
  const answer = answers[questionId];
  if (!isRecord(answer)) return { ok: false, reason: "MALFORMED", latencyMs };
  if (answer.type !== "choice" || typeof answer.choice !== "string") return { ok: false, reason: "MALFORMED", latencyMs };
  const confidenceBps = unitToBps(answer.confidence);
  if (confidenceBps === null) return { ok: false, reason: "MALFORMED", latencyMs };
  const allowed = new Set([...allowedIds, ABSTAIN]);
  const probabilitiesBps = probabilityMap(answer.probabilities, allowed);
  if (!probabilitiesBps) return { ok: false, reason: "MALFORMED", latencyMs };
  if (!allowed.has(answer.choice) || answer.choice.includes("0x")) {
    return { ok: false, reason: "UNKNOWN_CANDIDATE", latencyMs };
  }
  return {
    ok: true,
    choice: answer.choice,
    confidenceBps,
    probabilitiesBps,
    returnedModel: model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    latencyMs,
  };
}

/**
 * Reads billable token counts when both fields are safe integers.
 *
 * Inputs:
 *   value - The usage object from a response.
 *
 * Returns:
 *   Input and output token counts, or null when the fields are missing or not integers.
 *
 * Errors: None.
 */
function tokenUsage(value: unknown): { inputTokens: number; outputTokens: number } | null {
  if (!isRecord(value)) return null;
  const inputTokens = value.input_tokens;
  const outputTokens = value.output_tokens;
  if (!isCount(inputTokens) || !isCount(outputTokens)) return null;
  return { inputTokens, outputTokens };
}

/**
 * Converts a probability map into basis points for the allowed ids only.
 *
 * Inputs:
 *   value - The probabilities object.
 *   allowed - Candidate ids plus ABSTAIN.
 *
 * Returns:
 *   Basis points keyed by choice id, or null when a value, key, or the total is outside the Choice schema.
 *   The documented distribution sums to about 1.
 *
 * Errors: None.
 */
function probabilityMap(value: unknown, allowed: ReadonlySet<string>): Record<string, bigint> | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== allowed.size || keys.some((key) => !allowed.has(key))) return null;
  const probabilities: Record<string, bigint> = {};
  let sum = 0;
  for (const key of allowed) {
    const raw = value[key];
    const bps = unitToBps(raw);
    if (bps === null || typeof raw !== "number") return null;
    probabilities[key] = bps;
    sum += raw;
  }
  if (Math.abs(sum - 1) > 0.02) return null;
  return probabilities;
}

/**
 * Converts a unit interval into basis points.
 *
 * Inputs:
 *   value - A confidence or probability from the response.
 *
 * Returns:
 *   Basis points from 0 to 10_000, or null when the value is missing, nonfinite, or out of range.
 *
 * Errors: None.
 */
function unitToBps(value: unknown): bigint | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return null;
  const bps = Math.round(value * 10_000);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10_000) return null;
  return BigInt(bps);
}

/**
 * Rejects objects that carry an executable or secret field name.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   True when a banned key appears anywhere in the tree.
 *
 * Errors: None.
 */
function bannedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => bannedKey(item));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) => BANNED_KEYS.has(key.toLowerCase()) || bannedKey(child));
}

/**
 * Maps an HTTP status onto a fallback reason.
 *
 * Inputs:
 *   status - Response status. 200 is handled by the caller.
 *
 * Returns:
 *   UNAUTHORIZED, RATE_LIMIT, HTTP_500, or SERVICE_FAILURE.
 *
 * Errors: None.
 */
function httpReason(status: number): JevFailure["reason"] {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 429) return "RATE_LIMIT";
  if (status === 500) return "HTTP_500";
  return "SERVICE_FAILURE";
}

/**
 * Measures the time since a request started.
 *
 * Inputs:
 *   started - Date.now() value from before the request.
 *
 * Returns:
 *   Elapsed milliseconds, never negative.
 *
 * Errors: None.
 */
function elapsed(started: number): bigint {
  return BigInt(Math.max(0, Date.now() - started));
}

/**
 * Checks that a token count is a non-negative safe integer.
 *
 * Inputs:
 *   value - One usage field.
 *
 * Returns:
 *   True when the field can be stored as a count.
 *
 * Errors: None.
 */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Narrows a JSON value to a plain object.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   True when the value is a non-null object and not an array.
 *
 * Errors: None.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Serializes JSON with sorted object keys and no extra whitespace.
 *
 * Inputs:
 *   value - JSON data. Amounts are already strings.
 *
 * Returns:
 *   Canonical JSON text.
 *
 * Errors: None.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (!isRecord(value)) return "null";
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}
