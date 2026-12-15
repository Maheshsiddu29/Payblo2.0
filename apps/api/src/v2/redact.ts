/**
 * Secret redaction at every log and error boundary (M6.1).
 *
 * RPC endpoints carry their API key in the URL (Helius: `?api-key=`), and a transport failure's message or cause
 * can repeat that URL. Model and provider credentials travel in headers, which a library error may echo. Everything
 * that leaves the process as text (request logs, startup failures, warnings) passes through here first.
 *
 * Two layers: shape-based rules (sensitive query parameters, URL userinfo, bearer and basic tokens, JSON fields named
 * like secrets) and the exact values of secrets this process loaded (registered at start), so a secret is redacted
 * even where no rule would recognise it.
 */

const CENSOR = "[redacted]";
const SENSITIVE_PARAM = /([?&;](?:api[-_]?key|apikey|key|token|access[-_]?token|auth|secret|signature|password|sig)=)[^&#\s"'<>]+/gi;
const USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s"'<>]+@/gi;
const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JSON_FIELD = /("(?:api[-_]?key|apikey|access[-_]?key|secret[-_]?key|secret|token|password|authorization|private[-_]?key)"\s*:\s*")[^"]*(")/gi;
const HEADER_LINE = /\b((?:x-api-key|authorization|access_key|secret_key|x-payblo-proxy-token|x-payblo-wallet-session)\s*[:=]\s*)[^\s,;"']+/gi;

/** Exact secret values to redact wherever they appear (only values long enough not to collide with ordinary text). */
const known = new Set<string>();

/**
 * Registers secret values loaded by this process (API keys, RPC URLs with keys). Never logs them.
 *
 * Inputs:
 *   values - Candidate secrets; values shorter than 12 characters are ignored.
 *
 * Returns: Nothing.
 *
 * Errors: None.
 */
export function registerSecrets(values: Iterable<string | undefined | null>): void {
  for (const value of values) {
    const v = (value ?? "").trim();
    if (v.length < 12) continue;
    known.add(v);
    // A URL secret is also its query values (the key alone may appear in another URL).
    try {
      const url = new URL(v);
      for (const param of url.searchParams.values()) if (param.length >= 12) known.add(param);
      if (url.password.length >= 8) known.add(url.password);
    } catch {
      // Not a URL.
    }
  }
}

/** Secret values from the environment this process reads: RPC URLs and every *KEY / *SECRET / *TOKEN variable. */
export function registerEnvironmentSecrets(env: NodeJS.ProcessEnv): void {
  const values: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/(?:KEY|SECRET|TOKEN|PASSWORD)$/i.test(name) || /RPC_URLS?$|WS_URLS?$|RPCURL$|WEBSOCKETURL$|DATABASE_URL$/i.test(name)) {
      for (const part of value.split(/[,\s]+/)) values.push(part);
    }
  }
  registerSecrets(values);
}

/**
 * Removes credentials from text.
 *
 * Inputs:
 *   text - Any text (error message, stack, URL, JSON).
 *
 * Returns:
 *   The text with every recognised or registered secret replaced by "[redacted]".
 *
 * Errors: None.
 */
export function redactSecrets(text: string): string {
  let out = text;
  // Longest first, so a URL is replaced before the key inside it.
  for (const value of [...known].sort((a, b) => b.length - a.length)) out = out.split(value).join(CENSOR);
  return out
    .replace(SENSITIVE_PARAM, `$1${CENSOR}`)
    .replace(USERINFO, `$1${CENSOR}@`)
    .replace(BEARER, `$1 ${CENSOR}`)
    .replace(JSON_FIELD, `$1${CENSOR}$2`)
    .replace(HEADER_LINE, `$1${CENSOR}`);
}

/**
 * A URL safe to show: scheme, host and path only (no userinfo, query or fragment).
 *
 * Inputs:
 *   url - A URL, possibly with credentials.
 *
 * Returns:
 *   The safe form, or "[unparseable url]".
 *
 * Errors: None.
 */
export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return redactSecrets(`${parsed.protocol}//${parsed.host}${parsed.pathname}`);
  } catch {
    return "[unparseable url]";
  }
}

/**
 * A log-safe serialisation of an error and its cause chain (bounded depth), every text field redacted.
 *
 * Inputs:
 *   error - Anything thrown.
 *
 * Returns:
 *   { type, message, code?, stack?, cause? }.
 *
 * Errors: None.
 */
export function serializeError(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error, message: redactSecrets(String(error)) };
  const out: Record<string, unknown> = { type: error.name, message: redactSecrets(error.message) };
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") out.code = code;
  if (typeof error.stack === "string") out.stack = redactSecrets(error.stack);
  if (error.cause !== undefined && depth < 4) out.cause = serializeError(error.cause, depth + 1);
  return out;
}

/**
 * The v2 server's logger options: header paths censored, and every logged error serialised through serializeError.
 *
 * Inputs:
 *   stream - Optional destination (tests).
 *
 * Returns:
 *   Fastify logger options.
 *
 * Errors: None.
 */
export function v2LoggerOptions(stream?: { write(line: string): void }) {
  return {
    // Request logs carry method, URL and peer only; these paths are redacted in case headers are ever logged.
    redact: { paths: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-payblo-proxy-token"]', 'req.headers["x-payblo-wallet-session"]'], censor: CENSOR },
    serializers: { err: (error: Error) => ({ type: error.name, message: "", stack: "", ...serializeError(error) }) },
    ...(stream === undefined ? {} : { stream }),
  };
}
