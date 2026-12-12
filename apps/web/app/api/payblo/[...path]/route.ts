import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { apiSettings } from "../../../lib/api.ts";

const SESSION_HEADER = "x-payblo-session";
const COOKIE_PREFIX = "payblo_session_";
const COOKIE_AGE_SECONDS = 8 * 60 * 60;
const SESSION_ID = /^[a-f0-9]{32}$/;
const CUSTOMER_ROUTES = new Map([
  ["GET", /^\/(?:contacts|payment-requests(?:\/[\w-]+)?|memory|orders\/[\w-]+)$/],
  ["POST", /^\/(?:contacts|payment-requests(?:\/[\w-]+\/decline)?|intents|intelligence\/(?:payment|purpose))$/],
  ["PUT", /^\/(?:contacts\/[\w-]+|intents\/[\w-]+\/purpose|memory\/preference)$/],
  ["DELETE", /^\/contacts\/[\w-]+$/],
]);

/**
 * Exchanges customer credentials and relays only the assistant and voice routes.
 * Inputs: request - Same-origin browser request. params - App Router path segments.
 * Returns: No-store response, with audio streamed as it arrives.
 * Errors: None. Origin, session and transport failures return HTTP errors.
 */
async function handle(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const protocol = new URL(request.url).protocol;
  if (request.headers.get("sec-fetch-site") === "cross-site" ||
      (origin === null ? request.method !== "GET" : origin !== `${protocol}//${host}`)) {
    return failure(403, "FORBIDDEN");
  }

  const path = "/" + (await params).path.join("/");
  const method = request.method;
  const exchange = path === "/session" && method === "POST";
  const voice = method === "POST" && /^\/voice\/(?:interpret|scribe-token|speak)$/.test(path);
  if (!exchange && !voice && !CUSTOMER_ROUTES.get(method)?.test(path)) return failure(404, "NOT_FOUND");

  try {
    const settings = apiSettings();
    const key = createHmac("sha256", settings.token).update("payblo assistant session v1").digest();
    const selection = request.headers.get(SESSION_HEADER) ?? "";
    const id = SESSION_ID.test(selection) ? selection : "";
    if (exchange) return await exchangeSession(request, settings.baseUrl, key, id);

    const token = id ? readSession(request, key, id) : voice ? settings.token : null;
    if (token === null) return failure(401, "UNAUTHORIZED");
    const headers = new Headers({ authorization: `Bearer ${token}` });
    for (const name of ["content-type", "accept"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const body = request.body;
    const options: RequestInit & { duplex?: "half" } = {
      method, headers, signal: request.signal, redirect: "error", cache: "no-store",
      ...(body === null ? {} : { body, duplex: "half" }),
    };
    const upstream = await fetch(`${settings.baseUrl}${path}`, options);
    const responseHeaders = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const contentType = upstream.headers.get("content-type") ?? "";
    if (upstream.body && !/^application\/(?:json|octet-stream)(?:;|$)/i.test(contentType)) {
      await upstream.body.cancel();
      return failure(502, "UPSTREAM");
    }
    for (const name of ["content-type", "retry-after", "server-timing"]) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return failure(503, "UPSTREAM");
  }
}

/**
 * Validates a submitted credential using the existing contact endpoint and seals it for this tab.
 * Inputs: request - Session form payload. baseUrl - API URL. key - Cookie sealing key. previous - Current tab selector.
 * Returns: Tab selector, initial contact book, and a scoped HttpOnly cookie, or an HTTP error.
 * Errors: Fetch and runtime failures propagate to the route's safe error handler.
 */
async function exchangeSession(request: Request, baseUrl: string, key: Buffer, previous: string): Promise<Response> {
  const payload = await request.json().catch(() => null) as { token?: unknown } | null;
  if (typeof payload?.token !== "string" || payload.token.length > 1024 || /[\r\n]/.test(payload.token)) {
    return failure(400, "INVALID_BODY");
  }
  const token = payload.token.trim();
  const headers = new Headers({ "cache-control": "no-store" });
  const secure = request.url.startsWith("https:") || process.env.NODE_ENV === "production";
  const attributes = `Path=/api/payblo; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  if (previous) headers.append("set-cookie", `${COOKIE_PREFIX}${previous}=; ${attributes}; Max-Age=0`);
  if (!token) return Response.json({ sessionId: "", book: null }, { headers });

  const upstream = await fetch(`${baseUrl}/contacts`, {
    headers: { authorization: `Bearer ${token}` }, signal: request.signal, redirect: "error", cache: "no-store",
  });
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return failure(upstream.status, upstream.status === 401 ? "UNAUTHORIZED" : "UPSTREAM", upstream.headers.get("retry-after"));
  }

  const book: unknown = await upstream.json();
  const id = randomBytes(16).toString("hex");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(`${Date.now() + COOKIE_AGE_SECONDS * 1000}:${token}`), cipher.final()]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  headers.append("set-cookie", `${COOKIE_PREFIX}${id}=${sealed}; ${attributes}; Max-Age=${COOKIE_AGE_SECONDS}`);
  return Response.json({ sessionId: id, book }, { headers });
}

/**
 * Recovers the unexpired credential from the cookie selected by this tab.
 * Inputs: request - Cookie headers. key - Cookie sealing key. id - Validated tab selector.
 * Returns: Customer credential or null for a missing, expired or invalid cookie.
 * Errors: None. Failed authentication does not produce a credential.
 */
function readSession(request: Request, key: Buffer, id: string): string | null {
  const name = `${COOKIE_PREFIX}${id}=`;
  const cookie = request.headers.get("cookie")?.split(/;\s*/).find((part) => part.startsWith(name));
  if (!cookie) return null;
  try {
    const sealed = Buffer.from(cookie.slice(name.length), "base64url");
    if (sealed.length < 29 || sealed.length > 1080) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12)).setAAD(Buffer.from(id));
    decipher.setAuthTag(sealed.subarray(12, 28));
    const value = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
    const separator = value.indexOf(":");
    return Number(value.slice(0, separator)) > Date.now() ? value.slice(separator + 1) : null;
  } catch {
    return null;
  }
}

/**
 * Returns a safe, uncached proxy error.
 * Inputs: status - HTTP status. error - Stable error code. retryAfter - Optional upstream retry delay.
 * Returns: JSON error response. Errors: None.
 */
function failure(status: number, error: string, retryAfter: string | null = null): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (retryAfter !== null) headers.set("retry-after", retryAfter);
  return Response.json({ error, message: status === 401 ? "The customer credential was not accepted." : "The request could not be completed." }, { status, headers });
}

export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
