import type { RiskPreference, TrustedFee, TrustedFx } from "@payblo/shared";

export type MemoryPreference = "BEST_PRICE" | "BALANCED" | "CONSERVATIVE";

/** One read-only candidate from the payment intelligence response. */
type TreasuryEvidence = {
  venue: string;
  chain_id: string;
  action: string;
  reason: string;
  tx_hash: string;
  token_in: string;
  token_out: string;
  amount_in: string;
  amount_out: string;
  gas_cost: string;
};

export type MarketQuote = {
  treasury?: TreasuryEvidence[];
  strategy: string;
  ensName: string | null;
  settlerAddress: string | null;
  eligible: boolean;
  reasons: string[];
  feeUsdc: string | null;
  recipientPaise: string | null;
  failureBps: string;
  terminalSamples: number;
  availableBondUsdc?: string | null;
  unresolved: number;
  trend: "WORSENING" | "NO_MATERIAL_INCREASE" | "INSUFFICIENT_EVIDENCE";
};

/** What POST /intelligence/payment returns. Amounts and confidence are decimal strings. */
export type PaymentInsight = {
  purpose: string;
  purposeSource: "EXPLICIT" | "INFERRED" | "USER_CONFIRMED" | null;
  confidenceBps: string | null;
  classification: string;
  riskSuggestion: {
    suggested: RiskPreference;
    savedPreference: MemoryPreference;
    scope: "PURPOSE" | "ACCOUNT";
    current: RiskPreference;
    phrase: string;
  } | null;
  clarify: string | null;
  quotes: "INDICATIVE" | "MARKET_CLOSED" | "UNAVAILABLE";
  market: { status: "UNAVAILABLE"; reason: string; lastUpdatedAt?: string | null } | {
    /** MARKET_CLOSED carries the last published rate for display only, with no trustedFx. */
    status: "INDICATIVE" | "MARKET_CLOSED";
    binding: false;
    trustedFx: { paiseNumerator: string; usdcDenominator: string; observedAt: string; maxAgeSeconds: string } | null;
    recommended: string | null;
    recommendedName: string | null;
    feeCeilingUsdc: string | null;
    rate?: { source: string; market: string; inrUsdUpdatedAt: string; paisePerToken: string; observedAt: string };
    quotes?: MarketQuote[];
    profile?: MemoryPreference;
    debitUsdc?: string;
    purposeChoice?: { preference: MemoryPreference; strategy: string } | null;
  } | null;
  lines: string[];
  announce: string | null;
  authorizes: false;
};

export type InsightRequest = {
  text: string;
  final: true;
  riskPreference: RiskPreference;
  preferenceSource: string;
  recipient?: string;
  contactId?: string;
  contactVersion?: number;
  paymentRequestId?: string;
  debitUsdc?: string;
  purpose?: string;
  purposeCorrection?: string;
  amountUsdc?: string;
  amountInrPaise?: string;
  maxFeeUsdc?: string;
  maxDebitUsdc?: string;
  expirySeconds?: string;
};

export type InsightResult =
  | { ok: true; insight: PaymentInsight }
  | { ok: false; reason: "SKIPPED" | "PURPOSE_UNCLEAR" | "UNAUTHORIZED" | "UNAVAILABLE" };

export type IntelligenceAction =
  | { kind: "purpose" }
  | { kind: "why" }
  | { kind: "remember"; preference: MemoryPreference };

/**
 * Recognizes the conversational commands that intelligence handles, which voiceAction ignores.
 *
 * Inputs:
 *   text - One finalized customer turn.
 *
 * Returns:
 *   purpose for a purpose correction such as "no, it's for rent"; why for a question about the
 *   recommendation; remember with a preference for "always use the most reliable for tuition";
 *   or null. A turn with digits is never a purpose correction, so amounts stay with the compiler.
 *
 * Errors: None.
 */
export function intelligenceAction(text: string): IntelligenceAction | null {
  const words = text.replace(/[‘’]/g, "'").replace(/^\s*hey\s+(?:payblo|pablo)\b[,.:!?\s]*/i, "").trim();
  if (/^(?:always|remember|from now on|save)\b/i.test(words)) {
    const preference = preferenceWord(words);
    return preference === null ? null : { kind: "remember", preference };
  }
  if (/^(?:why|which agent|who (?:do|would) you recommend|what do you (?:recommend|suggest)|what(?:'s| is) (?:my|the) history)\b/i.test(words)) {
    return { kind: "why" };
  }
  if (!/\d/.test(words) &&
      /^(?:(?:no|nope|actually|sorry|wait)[,.!\s]+)*(?:it'?s|it is|it was|that'?s|that is|this is|(?:the )?purpose is)\b/i.test(words)) {
    return { kind: "purpose" };
  }
  return null;
}

/**
 * Reads the preference words the payment compiler also understands.
 *
 * Inputs:
 *   text - Customer words.
 *
 * Returns:
 *   CONSERVATIVE, BEST_PRICE or BALANCED, or null for none or more than one.
 *
 * Errors: None.
 */
export function preferenceWord(text: string): MemoryPreference | null {
  const lower = text.toLowerCase();
  const found = [
    /\b(?:most reliable|safest|conservative|reliability)\b/.test(lower) ? "CONSERVATIVE" as const : null,
    /\b(?:best rate|best price|cheapest|lowest fee|lowest cost)\b/.test(lower) ? "BEST_PRICE" as const : null,
    /\bbalanced\b/.test(lower) ? "BALANCED" as const : null,
  ].filter((item) => item !== null);
  return found.length === 1 ? found[0] ?? null : null;
}

/**
 * Asks the API for pre-authorization intelligence about a finalized request.
 *
 * Inputs:
 *   fetchFn - fetch, injected for tests.
 *   api - API base URL.
 *   sessionId - Tab session selector. The browser attaches the HttpOnly session cookie.
 *   body - Finalized text, draft preference, and optional recipient, debit and purpose.
 *   signal - Aborts a superseded request.
 *
 * Returns:
 *   The insight, or a reason it is unavailable. The insight never authorizes anything.
 *
 * Errors: None. Network and server failures become UNAVAILABLE.
 */
export async function fetchInsight(
  fetchFn: typeof fetch,
  api: string,
  sessionId: string,
  body: InsightRequest,
  signal?: AbortSignal,
): Promise<InsightResult> {
  try {
    const response = await fetchFn(`${api}/intelligence/payment`, {
      method: "POST",
      headers: { "x-payblo-session": sessionId, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (response.status === 401) return { ok: false, reason: "UNAUTHORIZED" };
    if (response.status === 409) return { ok: false, reason: "PURPOSE_UNCLEAR" };
    if (!response.ok) return { ok: false, reason: "UNAVAILABLE" };
    const parsed = await response.json() as Partial<PaymentInsight> & { skipped?: boolean };
    if (parsed.skipped === true) return { ok: false, reason: "SKIPPED" };
    if (typeof parsed.purpose !== "string" || !Array.isArray(parsed.lines) || parsed.authorizes !== false) {
      return { ok: false, reason: "UNAVAILABLE" };
    }
    return { ok: true, insight: parsed as PaymentInsight };
  } catch {
    return { ok: false, reason: "UNAVAILABLE" };
  }
}

/**
 * Stores the purpose of an accepted intent: the owner's confirmed purpose, or the finalized text
 * for the server to classify. It never changes the authorization.
 *
 * Inputs:
 *   fetchFn - fetch, injected for tests.
 *   api - API base URL.
 *   sessionId - Tab session selector.
 *   intentId - Accepted intent.
 *   body - { purpose } when confirmed, { correction } for spoken text, or { text, final: true }.
 *
 * Returns:
 *   True when the API stored or kept a purpose.
 *
 * Errors: None.
 */
export async function savePurpose(
  fetchFn: typeof fetch,
  api: string,
  sessionId: string,
  intentId: string,
  body: { purpose: string } | { correction: string } | { text: string; final: true },
): Promise<boolean> {
  try {
    const response = await fetchFn(`${api}/intents/${encodeURIComponent(intentId)}/purpose`, {
      method: "PUT",
      headers: { "x-payblo-session": sessionId, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Saves an explicit preference, for one purpose when the words name one.
 *
 * Inputs:
 *   fetchFn - fetch, injected for tests.
 *   api - API base URL.
 *   sessionId - Tab session selector.
 *   preference - Preference to save.
 *   purposeText - Customer words. When they say "for" something, the API reads one purpose from
 *   them; otherwise the account-wide preference is saved.
 *
 * Returns:
 *   SAVED, PURPOSE_UNCLEAR when the words name no single purpose, or FAILED.
 *
 * Errors: None.
 */
export async function savePreference(
  fetchFn: typeof fetch,
  api: string,
  sessionId: string,
  preference: MemoryPreference,
  purposeText: string,
): Promise<"SAVED" | "PURPOSE_UNCLEAR" | "FAILED"> {
  try {
    const response = await fetchFn(`${api}/memory/preference`, {
      method: "PUT",
      headers: { "x-payblo-session": sessionId, "content-type": "application/json" },
      body: JSON.stringify(/\bfor\b/i.test(purposeText) ? { riskPreference: preference, purposeText } : { riskPreference: preference }),
    });
    if (response.status === 409) return "PURPOSE_UNCLEAR";
    return response.ok ? "SAVED" : "FAILED";
  } catch {
    return "FAILED";
  }
}

/**
 * Reads the reference rate and recommended indicative fee for the draft review.
 *
 * Inputs:
 *   insight - Insight from the API.
 *
 * Returns:
 *   TrustedFx and TrustedFee for reviewPayment, or null when no indicative quote was priced or a
 *   value is not a positive integer. The fee is the ceiling the customer will see and authorize.
 *
 * Errors: None.
 */
export function marketPricing(insight: PaymentInsight): { fx: TrustedFx; fee: TrustedFee } | null {
  const market = insight.market;
  if (market === null || market.status !== "INDICATIVE" || market.feeCeilingUsdc === null || market.trustedFx === null) return null;
  const parse = (value: string, allowZero = false) => (/^(?:0|[1-9][0-9]*)$/.test(value) && (allowZero || value !== "0") ? BigInt(value) : null);
  const fx = {
    paiseNumerator: parse(market.trustedFx.paiseNumerator),
    usdcDenominator: parse(market.trustedFx.usdcDenominator),
    observedAt: parse(market.trustedFx.observedAt),
    maxAgeSeconds: parse(market.trustedFx.maxAgeSeconds),
  };
  const fee = parse(market.feeCeilingUsdc, true);
  if (fx.paiseNumerator === null || fx.usdcDenominator === null || fx.observedAt === null || fx.maxAgeSeconds === null || fee === null) return null;
  return { fx: { paiseNumerator: fx.paiseNumerator, usdcDenominator: fx.usdcDenominator, observedAt: fx.observedAt, maxAgeSeconds: fx.maxAgeSeconds }, fee: { feeUsdc: fee } };
}

export type ObservedPayment = {
  orderId: string;
  attempt: string;
  settlerAddress: string;
  status: "SUCCESS" | "FINAL_FAILURE";
  terminalSeconds: string;
  transactionHash: string;
  settledDebitUsdc: string | null;
  amountInrPaise: string | null;
  evidence: "VAULT_ATTESTED";
  purpose: string | null;
  purposeSource: string | null;
};

export type PaymentContext = {
  version: 1;
  chainId: string;
  purposePreferences: Record<string, MemoryPreference>;
  recentOutcomes: ObservedPayment[];
  successfulPayments30Days: string;
  unresolvedPayments: string;
};

/**
 * Reads the current customer’s verified payment history and explicit preferences.
 * Inputs: api - API origin. sessionId - Tab session selector. signal - Cancels abandoned views.
 * Returns: Customer snapshot. Errors: Error - Access, connection or response failure.
 */
export async function fetchMemory(api: string, sessionId: string, signal: AbortSignal): Promise<PaymentContext> {
  const response = await fetch(`${api}/memory`, { headers: { "x-payblo-session": sessionId }, signal, cache: "no-store" });
  if (response.status === 401 || response.status === 403) throw new Error("The customer session was not accepted.");
  if (!response.ok) throw new Error("Payment history is unavailable. Check that the API and vault are configured.");
  const data = await response.json() as Partial<PaymentContext>;
  if (data.version !== 1 || !Array.isArray(data.recentOutcomes) || !data.purposePreferences) throw new Error("The API returned an unavailable history snapshot.");
  return data as PaymentContext;
}

/**
 * Saves or forgets the explicit preference for exactly one scope.
 * Inputs: api - API origin. sessionId - Tab session selector. purpose - Scope.
 *   preference - Explicit choice, or null to forget. Returns: API acknowledgment.
 * Errors: Network errors propagate to the editing view.
 */
export async function updateMemory(api: string, sessionId: string, purpose: string, preference: MemoryPreference | null): Promise<boolean> {
  const response = await fetch(`${api}/memory/preference`, {
    method: "PUT", headers: { "x-payblo-session": sessionId, "content-type": "application/json" },
    body: JSON.stringify({ purpose, riskPreference: preference }),
  });
  return response.ok;
}
