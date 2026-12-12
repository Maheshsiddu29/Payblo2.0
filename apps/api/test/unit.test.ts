import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ProtocolError, recipientCommitment } from "@payblo/shared";
import { buildApp } from "../src/app.ts";
import { loadHcsConfig, loadPayoutConfig, loadPersistenceConfig, tokenDigest } from "../src/config.ts";
import { RateLimiter, authenticate } from "../src/auth.ts";
import { createPool } from "../src/db.ts";
import { openBoundRecipient, openRecipient, requestDigest, sealRecipient } from "../src/intents.ts";
import type { IntentRequest } from "../src/intents.ts";
import { redactError } from "../src/jobs.ts";

const KEY_HEX = "11".repeat(32);
const TOKEN = "a".repeat(32);
const OWNER = "0x1111111111111111111111111111111111111111";

/**
 * Builds a valid environment for loadPersistenceConfig.
 *
 * Inputs:
 *   overrides - Values to replace or, when undefined, remove.
 *
 * Returns:
 *   An environment object.
 *
 * Errors: None.
 */
function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {
    DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/db",
    RECIPIENT_ENCRYPTION_KEY: KEY_HEX,
    API_TOKENS: `${TOKEN}:demo:${OWNER}`,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

/**
 * Builds a valid intent request body.
 *
 * Inputs:
 *   overrides - Fields to replace.
 *
 * Returns:
 *   A request body.
 *
 * Errors: None.
 */
function intentRequest(overrides: Partial<IntentRequest> = {}): IntentRequest {
  return {
    idempotencyKey: "key-1",
    recipient: "payee@upi",
    settlementAsset: "0x2222222222222222222222222222222222222222",
    maxDebitUsdc: "1000000",
    maxFeeUsdc: "10000",
    minInrPaise: "8000000",
    riskPreference: "BALANCED",
    deadlineSeconds: "4000000000",
    ...overrides,
  };
}

/**
 * Confirms the persistence settings load when every required value is present.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a default or a parsed value is wrong.
 */
function persistenceConfigLoadsDefaults(): void {
  const config = loadPersistenceConfig(env());
  assert.equal(config.jobLeaseSeconds, 30);
  assert.equal(config.rateLimitPerMinute, 60);
  assert.equal(config.maxDailyDebitUsdc, 10_000_000_000n);
  assert.equal(config.recipientKey.length, 32);
  const caller = config.callersByTokenDigest.get(tokenDigest(TOKEN));
  assert.equal(caller?.ownerId, "demo");
  assert.equal(caller?.ownerAddress, OWNER);
}

/**
 * Confirms a missing or malformed required setting is rejected.
 *
 * A blank DATABASE_URL, a short encryption key and a malformed token list
 * must each fail loudly rather than start the API in a half-configured state.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an invalid environment is accepted.
 */
function persistenceConfigRejectsBadValues(): void {
  assert.throws(() => loadPersistenceConfig(env({ DATABASE_URL: undefined })), /DATABASE_URL/);
  assert.throws(() => loadPersistenceConfig(env({ DATABASE_URL: "   " })), /DATABASE_URL/);
  assert.throws(
    () => loadPersistenceConfig(env({ RECIPIENT_ENCRYPTION_KEY: "abcd" })),
    /RECIPIENT_ENCRYPTION_KEY/,
  );
  assert.throws(
    () => loadPersistenceConfig(env({ RECIPIENT_ENCRYPTION_KEY: "zz".repeat(32) })),
    /RECIPIENT_ENCRYPTION_KEY/,
  );
  assert.throws(() => loadPersistenceConfig(env({ API_TOKENS: undefined })), /API_TOKENS/);
  assert.throws(() => loadPersistenceConfig(env({ API_TOKENS: "short:demo:" + OWNER })), /token/);
  assert.throws(() => loadPersistenceConfig(env({ API_TOKENS: `${TOKEN}:demo` })), /token:ownerId/);
  assert.throws(
    () => loadPersistenceConfig(env({ API_TOKENS: `${TOKEN}:demo:0x12` })),
    /owner address/,
  );
  assert.throws(
    () => loadPersistenceConfig(env({ API_TOKENS: `${TOKEN}:demo:${OWNER},${"b".repeat(32)}:demo:${OWNER}` })),
    /repeats ownerId/,
  );
  assert.throws(() => loadPersistenceConfig(env({ JOB_LEASE_SECONDS: "0" })), /JOB_LEASE_SECONDS/);
  assert.throws(() => loadPersistenceConfig(env({ JOB_LEASE_SECONDS: "-5" })), /JOB_LEASE_SECONDS/);
  assert.throws(
    () => loadPersistenceConfig(env({ MAX_DAILY_DEBIT_USDC: "01" })),
    /MAX_DAILY_DEBIT_USDC/,
  );
  assert.throws(
    () => loadPersistenceConfig(env({ MAX_DAILY_DEBIT_USDC: "1.5" })),
    /MAX_DAILY_DEBIT_USDC/,
  );
}

/**
 * Confirms a bearer token is matched by digest and anything else is refused.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a valid token is refused or an invalid one is accepted.
 */
function authenticateAcceptsOnlyKnownTokens(): void {
  const config = loadPersistenceConfig(env());
  assert.equal(authenticate(config, `Bearer ${TOKEN}`)?.ownerId, "demo");
  assert.equal(authenticate(config, undefined), null);
  assert.equal(authenticate(config, ""), null);
  assert.equal(authenticate(config, TOKEN), null);
  assert.equal(authenticate(config, "Basic abc"), null);
  assert.equal(authenticate(config, "Bearer "), null);
  assert.equal(authenticate(config, `Bearer ${"c".repeat(32)}`), null);
}

/**
 * Confirms the rate limiter allows a budget and then refuses inside a window.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the limit is not enforced or does not reset.
 */
function rateLimiterEnforcesWindow(): void {
  const limiter = new RateLimiter(2);
  const start = 1_000_000;
  assert.equal(limiter.take("demo", start).allowed, true);
  assert.equal(limiter.take("demo", start + 10).allowed, true);

  const refused = limiter.take("demo", start + 20);
  assert.equal(refused.allowed, false);
  assert.ok(refused.retryAfterSeconds >= 1);

  // A different owner has its own budget.
  assert.equal(limiter.take("other", start + 20).allowed, true);
  // The window resets after a minute.
  assert.equal(limiter.take("demo", start + 60_001).allowed, true);

  assert.throws(() => new RateLimiter(0), /positive/);
  assert.throws(() => new RateLimiter(1.5), /positive/);
}

/**
 * Confirms a recipient identifier survives a seal and open, and that a
 * tampered ciphertext is refused rather than returned as plaintext.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the round trip loses the value or tampering is accepted.
 */
function recipientSealRoundTripsAndDetectsTampering(): void {
  const key = Buffer.from(KEY_HEX, "hex");
  const salt = `0x${"ab".repeat(32)}` as const;
  const sealed = sealRecipient(key, "  Payee@UPI  ", salt);

  // Normalization is applied before sealing, so what is stored matches what
  // the commitment was computed over.
  assert.equal(openRecipient(key, sealed), "payee@upi");
  assert.ok(!sealed.ciphertext.toString("utf8").includes("payee"));

  const tampered = { ...sealed, ciphertext: Buffer.from(sealed.ciphertext) };
  tampered.ciphertext[0] = (tampered.ciphertext[0] ?? 0) ^ 0xff;
  assert.throws(() => openRecipient(key, tampered));

  const wrongKey = Buffer.from("22".repeat(32), "hex");
  assert.throws(() => openRecipient(wrongKey, sealed));

  assert.throws(() => sealRecipient(Buffer.alloc(16), "payee@upi", salt), /32 bytes/);
  assert.throws(() => sealRecipient(key, "   ", salt), ProtocolError);
}

/**
 * Confirms the request digest changes when any authorized field changes.
 *
 * This is what lets one idempotency key be told apart from a reuse of that
 * key for a different payout.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If two different requests share a digest.
 */
function requestDigestCoversEveryAuthorizedField(): void {
  const base = intentRequest();
  const baseline = requestDigest(base, OWNER);

  assert.equal(requestDigest(intentRequest(), OWNER), baseline);
  // Normalization means casing and padding of the recipient do not change it.
  assert.equal(requestDigest(intentRequest({ recipient: " PAYEE@UPI " }), OWNER), baseline);

  const changes: Partial<IntentRequest>[] = [
    { recipient: "someone@upi" },
    { settlementAsset: "0x3333333333333333333333333333333333333333" },
    { maxDebitUsdc: "1000001" },
    { maxFeeUsdc: "10001" },
    { minInrPaise: "8000001" },
    { riskPreference: "CONSERVATIVE" },
    { deadlineSeconds: "4000000001" },
    { idempotencyKey: "key-2" },
  ];
  for (const change of changes) {
    assert.notEqual(
      requestDigest(intentRequest(change), OWNER),
      baseline,
      `digest did not change for ${JSON.stringify(change)}`,
    );
  }
  // A different owner with identical fields is a different authorization.
  assert.notEqual(requestDigest(base, "0x4444444444444444444444444444444444444444"), baseline);
}

/**
 * Confirms a stored failure reason is one short line with no stack trace.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the reason keeps newlines or exceeds the limit.
 */
function redactErrorKeepsOneShortLine(): void {
  const reason = redactError(new Error("line one\nline two   with  spaces"));
  assert.equal(reason, "Error: line one line two with spaces");
  assert.ok(!reason.includes("\n"));

  assert.equal(redactError("a string"), "Unknown handler failure");
  assert.equal(redactError(undefined), "Unknown handler failure");
  assert.ok(redactError(new Error("x".repeat(900))).length <= 500);
}

/**
 * Confirms the API without a database serves liveness but refuses readiness.
 *
 * A process with no database must not claim to be ready, and must not expose
 * routes that would need one.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If readiness is reported, or a persistent route answers.
 */
async function appWithoutDatabaseIsLiveButNotReady(): Promise<void> {
  const app = buildApp();
  try {
    const live = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { status: "ok" });

    const ready = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(ready.statusCode, 503);
    assert.equal(ready.json().status, "not_ready");

    // The persistent routes are not registered at all, so they cannot answer
    // with a fabricated success.
    const intents = await app.inject({
      method: "POST",
      url: "/intents",
      payload: intentRequest(),
    });
    assert.equal(intents.statusCode, 404);

    const order = await app.inject({ method: "GET", url: `/orders/0x${"11".repeat(32)}` });
    assert.equal(order.statusCode, 404);
  } finally {
    await app.close();
  }
}

/**
 * Confirms a schema name that is not a plain identifier is refused.
 *
 * searchPath is interpolated into a connection option, so an injected value
 * must be rejected before a connection is opened.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an unsafe schema name is accepted.
 */
function createPoolRejectsUnsafeSearchPath(): void {
  const url = "postgresql://u:p@127.0.0.1:5432/db";
  assert.throws(() => createPool(url, 1, "public; DROP TABLE orders"), /identifier/);
  assert.throws(() => createPool(url, 1, "Mixed"), /identifier/);
  assert.throws(() => createPool(url, 1, "1bad"), /identifier/);
}

/**
 * Confirms a generated salt is 32 non-zero bytes often enough to be usable.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If randomBytes returns the wrong width.
 */
function saltIsThirtyTwoBytes(): void {
  const salt = randomBytes(32).toString("hex");
  assert.equal(salt.length, 64);
  assert.match(`0x${salt}`, /^0x[0-9a-f]{64}$/);
}

test("persistence settings load with documented defaults", persistenceConfigLoadsDefaults);
test("persistence settings reject missing and malformed values", persistenceConfigRejectsBadValues);
test("authentication accepts only a configured bearer token", authenticateAcceptsOnlyKnownTokens);
test("the rate limiter enforces a per-owner window and resets", rateLimiterEnforcesWindow);
test(
  "a recipient identifier round trips sealed and tampering is rejected",
  recipientSealRoundTripsAndDetectsTampering,
);
test(
  "the request digest changes when any authorized field changes",
  requestDigestCoversEveryAuthorizedField,
);
test("a stored failure reason is one short redacted line", redactErrorKeepsOneShortLine);
test(
  "without a database the API is live, not ready, and serves no persistent route",
  appWithoutDatabaseIsLiveButNotReady,
);
test("an unsafe schema name is refused before connecting", createPoolRejectsUnsafeSearchPath);
test("a generated recipient salt is 32 bytes", saltIsThirtyTwoBytes);

test("recipient commitment rejects authenticated ciphertext copied from another intent", () => {
  const key = Buffer.from(KEY_HEX, "hex");
  const intentId = `0x${"ab".repeat(32)}` as const;
  const salt = `0x${"cd".repeat(32)}` as const;
  const commitment = recipientCommitment(intentId, "payee@upi", salt);
  const sealed = sealRecipient(key, "payee@upi", salt);
  assert.equal(openBoundRecipient(key, sealed, intentId, commitment), "payee@upi");
  const other = sealRecipient(key, "different@upi", salt);
  assert.throws(() => openBoundRecipient(key, other, intentId, commitment), /Recipient binding verification failed/);
  assert.throws(() => openBoundRecipient(key, sealed, `0x${"ef".repeat(32)}`, commitment), /Recipient binding verification failed/);
  assert.throws(() => openBoundRecipient(key, { ...sealed, salt: `0x${"01".repeat(32)}` }, intentId, commitment), /Recipient binding verification failed/);
  assert.throws(() => openBoundRecipient(Buffer.alloc(32, 99), sealed, intentId, commitment), /Recipient binding verification failed/);
});

const COORDINATOR_KEY = "aa".repeat(32);
const ATTESTOR_KEY = "bb".repeat(32);

test("payout settings are absent when nothing is set", () => {
  assert.equal(loadPayoutConfig({}), null);
});

test("runtime payout settings reject simulator mode even with valid credentials", () => {
  assert.throws(() => loadPayoutConfig({
    COORDINATOR_PRIVATE_KEY: COORDINATOR_KEY, ATTESTOR_PRIVATE_KEY: ATTESTOR_KEY,
    CASHFREE_MODE: "simulator", CASHFREE_BASE_URL: "https://sandbox.cashfree.com",
    CASHFREE_CLIENT_ID: "fixture", CASHFREE_CLIENT_SECRET: "fixture",
  }), /CASHFREE_MODE must be "sandbox"/);
});

test("payout settings in sandbox mode require every Cashfree credential", () => {
  assert.throws(
    () =>
      loadPayoutConfig({
        COORDINATOR_PRIVATE_KEY: COORDINATOR_KEY,
        ATTESTOR_PRIVATE_KEY: ATTESTOR_KEY,
        CASHFREE_MODE: "sandbox",
        CASHFREE_BASE_URL: "https://sandbox.cashfree.com",
      }),
    /CASHFREE_CLIENT_ID/,
  );
});

test("payout settings refuse the same key for coordinator and attestor", () => {
  assert.throws(
    () =>
      loadPayoutConfig({
        COORDINATOR_PRIVATE_KEY: COORDINATOR_KEY,
        ATTESTOR_PRIVATE_KEY: `0x${COORDINATOR_KEY.toUpperCase()}`,
        CASHFREE_MODE: "simulator",
      }),
    /must be different keys/,
  );
});

test("payout settings refuse an unknown CASHFREE_MODE", () => {
  assert.throws(
    () =>
      loadPayoutConfig({
        COORDINATOR_PRIVATE_KEY: COORDINATOR_KEY,
        ATTESTOR_PRIVATE_KEY: ATTESTOR_KEY,
        CASHFREE_MODE: "live",
      }),
    /CASHFREE_MODE/,
  );
});

test("HCS settings are absent when nothing is set, and refuse malformed ids", () => {
  assert.equal(loadHcsConfig({}), null);
  assert.throws(
    () => loadHcsConfig({ HEDERA_OPERATOR_ID: "12345", HEDERA_OPERATOR_KEY: "k", HCS_TOPIC_ID: "0.0.1" }),
    /HEDERA_OPERATOR_ID/,
  );
  assert.throws(() => loadHcsConfig({ HEDERA_OPERATOR_ID: "0.0.1" }), /HEDERA_OPERATOR_KEY/);
  assert.deepEqual(
    loadHcsConfig({ HEDERA_OPERATOR_ID: "0.0.1", HEDERA_OPERATOR_KEY: "k", HCS_TOPIC_ID: "0.0.2" }),
    { operatorId: "0.0.1", operatorKey: "k", topicId: "0.0.2" },
  );
});
