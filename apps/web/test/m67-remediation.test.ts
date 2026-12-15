import assert from "node:assert/strict";
import test from "node:test";
import { CLUSTER_PROFILES, MERCHANT_SIGN_IN_STATEMENT } from "@payblo/shared/v2";
import { balanceStateOf, type Balances } from "../app/(glass)/v2/wallet-balance.ts";
import { fiatChoiceText, fiatOptionOf } from "../app/(glass)/v2/merchant-options.ts";
import { readCoreFeatures } from "../app/(glass)/v2/features.ts";
import { register } from "node:module";

// The route imports "next/server" the way Next.js bundles it; plain Node ESM needs the file name.
register("data:text/javascript,export async function resolve(s,c,n){return n(s==='next/server'?'next/server.js':s,c)}", import.meta.url);
const { POST, GET, DELETE } = await import("../app/api/payblo-v2/[...path]/route.ts");

const WALLET = "CyMZ8qfqZDFSSJyZKjFgsBMySuyDJgDAxUaRfb31gqvb";
const OTHER = "FrdvdW5YFWUkuoPNPcAB8ghuRY8D28RU9bcsqwuXuhQt";
const USDC = CLUSTER_PROFILES["solana-devnet"].settlementAssets[0]!;
const session = { cluster: "solana-devnet" as const, walletAddress: WALLET };

/** Inputs: amount - Atomic USDC. Returns: A balances answer for WALLET. Errors: None. */
function answer(amount: string, overrides: Partial<Balances> = {}): Balances {
  return { cluster: "solana-devnet", walletAddress: WALLET as never, solLamports: "5000000000" as never,
    tokens: [{ mint: USDC.mint, symbol: "USDC", decimals: 6, amountAtomic: amount as never }], ...overrides } as Balances;
}

test("M6.7 §B: balance states are available, zero or unavailable; a failure or a mismatch is never a number", () => {
  const funded = balanceStateOf(answer("29500000"), session, 1);
  assert.equal(funded.kind, "available");
  assert.equal(funded.kind === "available" && funded.amountAtomic, "29500000");
  assert.equal(balanceStateOf(answer("0"), session, 1).kind, "zero", "an authoritative zero (no token account) is a zero");
  assert.deepEqual(balanceStateOf(answer("1", { walletAddress: OTHER as never }), session, 1), { kind: "unavailable", reason: "BINDING", retrying: false });
  assert.deepEqual(balanceStateOf(answer("1", { cluster: "solana-mainnet" }), session, 1), { kind: "unavailable", reason: "BINDING", retrying: false });
  assert.deepEqual(balanceStateOf(answer("1", { tokens: [] }), session, 1), { kind: "unavailable", reason: "MISSING_ASSET", retrying: false },
    "an answer without the settlement asset is not shown as zero");
  const wrongDecimals = answer("1");
  wrongDecimals.tokens = [{ ...wrongDecimals.tokens[0]!, decimals: 9 }];
  assert.equal(balanceStateOf(wrongDecimals, session, 1).kind, "unavailable");
});

const merchant = (collections?: { accepting: boolean; reason: string }) => ({
  sessionId: "11111111-1111-4111-8111-111111111111", merchantId: "22222222-2222-4222-8222-222222222222", displayName: "Payblo Sandbox Merchant",
  settlementMode: "USD_BANK_SANDBOX", cluster: "solana-devnet", createdAt: "2026-12-15T07:00:00.000Z", expiresAt: "2026-12-15T15:00:00.000Z",
  access: "WALLET", walletAddress: WALLET,
  settlementDestination: { kind: "US_BANK_ACH", environment: "SANDBOX", displayName: "Payblo Sandbox Merchant", accountLast4: "6789" },
  ...(collections ? { collections } : {}),
}) as never;

const features = (settlement: Record<string, unknown>) => readCoreFeatures({
  cluster: "solana-devnet", remittance: { liveDelivery: false, savedRecipients: false }, recovery: { repayments: false },
  usdBankSettlement: { available: true, environment: "SANDBOX", sandboxCompletion: false, ...settlement },
});

test("M6.7 §C: fiat is offered only when Core accepts a new collection; paused payouts and unlinked wallets are labelled, not offered", () => {
  const base = { walletLoading: false, walletAddress: WALLET, notLinked: false, error: "" };
  const paused = features({ payoutExecution: false, acceptingCollections: false, heldCollectionTest: false });
  assert.equal(fiatOptionOf({ ...base, features: paused, merchant: merchant({ accepting: false, reason: "PAYOUTS_PAUSED" }) }).state, "PAUSED");
  assert.equal(fiatChoiceText(fiatOptionOf({ ...base, features: paused, merchant: merchant({ accepting: false, reason: "PAYOUTS_PAUSED" }) })).enabled, false);
  const held = fiatOptionOf({ ...base, features: paused, merchant: merchant({ accepting: true, reason: "PAYOUTS_PAUSED_HELD_TEST" }) });
  assert.equal(held.state, "HELD_TEST");
  assert.match(fiatChoiceText(held).detail, /payout stays held/);
  const ready = fiatOptionOf({ ...base, features: features({ payoutExecution: true, acceptingCollections: true }), merchant: merchant({ accepting: true, reason: "AVAILABLE" }) });
  assert.equal(ready.state, "READY");
  assert.match(fiatChoiceText(ready).detail, /•••• 6789/);

  // An earlier Core (no acceptingCollections, no collections in the session): paused payouts still mean no new fiat collection.
  const legacy = features({ payoutExecution: false });
  assert.equal(legacy.fiat.acceptingCollections, false);
  assert.equal(fiatOptionOf({ ...base, features: legacy, merchant: merchant() }).state, "PAUSED");

  // No business session: sign in with the wallet; after Core refused the wallet, it is labelled "not set up" and not offered.
  // Paused payouts are known before any business sign-in: no signature is asked for.
  assert.equal(fiatOptionOf({ ...base, features: paused, merchant: null }).state, "PAUSED");
  assert.equal(fiatChoiceText(fiatOptionOf({ ...base, features: paused, merchant: null })).enabled, false);
  const open = features({ payoutExecution: true, acceptingCollections: true });
  assert.equal(fiatOptionOf({ ...base, features: open, merchant: null }).state, "SIGN_IN");
  const notLinked = fiatOptionOf({ ...base, features: open, merchant: null, notLinked: true });
  assert.equal(notLinked.state, "NOT_LINKED");
  assert.equal(fiatChoiceText(notLinked).enabled, false);
  assert.equal(fiatOptionOf({ ...base, walletAddress: null, features: null, merchant: null }).state, "CONNECT_WALLET");
  assert.equal(fiatOptionOf({ ...base, features: "unavailable", merchant: null }).state, "UNAVAILABLE");
  assert.equal(fiatOptionOf({ ...base, features: open, merchant: "checking" }).state, "CHECKING");
});

test("M6.7 §D: the proxy relays wallet business sign-in, keeps the session token in an HttpOnly cookie, and never sends a bearer on the challenge", async (t) => {
  process.env.PAYBLO_V2_WEB_ORIGIN = "https://pay.example";
  process.env.PAYBLO_V2_API_ORIGIN = "https://api.example";
  process.env.PAYBLO_V2_PROXY_TOKEN = "p".repeat(40);
  const token = "T".repeat(43);
  const seen: { url: string; authorization: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (url.endsWith("/v2/merchant/wallet-challenges")) {
      return Response.json({ challengeId: "33333333-3333-4333-8333-333333333333", message: `pay.example wants you to sign in with your Solana account:\n${WALLET}\n\n${MERCHANT_SIGN_IN_STATEMENT}`, expiresAt: "2026-12-15T07:05:00.000Z" }, { status: 201 });
    }
    if (url.endsWith("/v2/merchant/wallet-sessions")) return Response.json({ session: merchant({ accepting: false, reason: "PAYOUTS_PAUSED" }), sessionToken: token }, { status: 201 });
    if (url.endsWith("/v2/merchant/session")) return Response.json(merchant({ accepting: false, reason: "PAYOUTS_PAUSED" }));
    return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  });
  const call = (method: "GET" | "POST", path: string, body?: unknown, cookie?: string) => {
    const headers = new Headers({ origin: "https://pay.example", accept: "application/json" });
    if (body !== undefined) headers.set("content-type", "application/json");
    if (cookie) headers.set("cookie", cookie);
    const request = new Request(`https://pay.example/api/payblo-v2/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return (method === "GET" ? GET : POST)(request, { params: Promise.resolve({ path: path.split("/") }) });
  };
  const challenge = await call("POST", "merchant/wallet-challenges", { cluster: "solana-devnet", walletAddress: WALLET }, `payblo_v2_merchant_session=${"X".repeat(43)}`);
  assert.equal(challenge.status, 201);
  assert.equal(seen.at(-1)!.authorization, null, "the challenge is public: no bearer is attached even with a cookie present");
  const signedIn = await call("POST", "merchant/wallet-sessions", { challengeId: "33333333-3333-4333-8333-333333333333", cluster: "solana-devnet",
    walletAddress: WALLET, signature: "1".repeat(88) });
  assert.equal(signedIn.status, 201);
  const body = await signedIn.text();
  assert.equal(body.includes(token), false, "the session token never reaches the page");
  const cookie = signedIn.headers.getSetCookie().find((value) => value.startsWith("payblo_v2_merchant_session=")) ?? "";
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /Path=\/api\/payblo-v2/i);
  assert.equal(JSON.parse(body).walletAddress, WALLET);
  const read = await call("GET", "merchant/session", undefined, cookie.split(";")[0]);
  assert.equal(read.status, 200);
  assert.equal(seen.at(-1)!.authorization, `Bearer ${token}`, "later business reads carry the cookie's session as the bearer");
  // A route outside the allowlist is refused locally.
  assert.equal((await call("POST", "merchant/wallet-links", {})).status, 404);
});

test("M6.7-C §A: business requests carry the personal session from the proxy's own cookie only; challenges, sign-in and personal routes never do", async (t) => {
  process.env.PAYBLO_V2_WEB_ORIGIN = "https://pay.example";
  process.env.PAYBLO_V2_API_ORIGIN = "https://api.example";
  process.env.PAYBLO_V2_PROXY_TOKEN = "p".repeat(40);
  const business = "B".repeat(43);
  const personal = "P".repeat(43);
  const seen: { url: string; authorization: string | null; wallet: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    seen.push({ url: String(input), authorization: headers.get("authorization"), wallet: headers.get("x-payblo-wallet-session") });
    if (String(input).endsWith("/v2/merchant/session")) return Response.json(merchant({ accepting: false, reason: "PAYOUTS_PAUSED" }));
    if (String(input).endsWith("/v2/merchant/wallet-challenges")) {
      return Response.json({ challengeId: "33333333-3333-4333-8333-333333333333", message: "m", expiresAt: "2026-12-15T07:05:00.000Z" }, { status: 201 });
    }
    return Response.json({}, { status: 200 });
  });
  const call = (method: "GET" | "POST" | "DELETE", path: string, cookie: string, extra: Record<string, string> = {}) => {
    const headers = new Headers({ origin: "https://pay.example", accept: "application/json", cookie, ...extra });
    if (method === "POST") headers.set("content-type", "application/json");
    const request = new Request(`https://pay.example/api/payblo-v2/${path}`, { method, headers, body: method === "POST" ? JSON.stringify({ cluster: "solana-devnet", walletAddress: WALLET }) : undefined });
    return (method === "GET" ? GET : method === "POST" ? POST : DELETE)(request, { params: Promise.resolve({ path: path.split("/") }) });
  };
  const both = `payblo_v2_session=${personal}; payblo_v2_merchant_session=${business}`;

  await call("GET", "merchant/session", both);
  assert.deepEqual(seen.at(-1), { url: "https://api.example/v2/merchant/session", authorization: `Bearer ${business}`, wallet: personal });
  await call("GET", "merchant/invoices", both);
  assert.equal(seen.at(-1)!.wallet, personal);
  // A client-supplied header is never relayed: only the cookie's value is used, and without the cookie nothing is sent.
  await call("GET", "merchant/invoices", `payblo_v2_merchant_session=${business}`, { "x-payblo-wallet-session": "Z".repeat(43) });
  assert.equal(seen.at(-1)!.wallet, null);
  await call("GET", "merchant/invoices", both, { "x-payblo-wallet-session": "Z".repeat(43) });
  assert.equal(seen.at(-1)!.wallet, personal);
  // Public merchant routes (challenge) carry neither credential; personal routes never carry the header.
  await call("POST", "merchant/wallet-challenges", both);
  assert.deepEqual({ a: seen.at(-1)!.authorization, w: seen.at(-1)!.wallet }, { a: null, w: null });
  await call("GET", "auth/session", both);
  assert.deepEqual({ a: seen.at(-1)!.authorization, w: seen.at(-1)!.wallet }, { a: `Bearer ${personal}`, w: null });
  // Business sign-out still relays (Core does not need the binding to end a session).
  await call("DELETE", "merchant/session", both);
  assert.equal(seen.at(-1)!.authorization, `Bearer ${business}`);
});
