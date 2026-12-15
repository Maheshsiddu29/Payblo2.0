import assert from "node:assert/strict";
import test from "node:test";
import { api, resetSharedReads } from "../app/(glass)/v2/service.ts";
import { clearFundingSnapshot, fundingKey, handOffStatus, readFundingSnapshot, takeHandedOffStatus, writeFundingSnapshot } from "../app/(glass)/v2/checkout-handoff.ts";

type Call = { url: string; method: string };

/** Inputs: respond - Builds each response. Returns: The recorded calls. Errors: None. Replaces global fetch for one test. */
function fakeFetch(respond: (call: Call) => unknown, delayMs = 20) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const call = { url: String(url), method: init.method ?? "GET" };
    calls.push(call);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return new Response(JSON.stringify(respond(call)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}
const identity = (value: unknown) => value;

test("identical reads in flight become one request; each caller still gets its own parse", async () => {
  resetSharedReads();
  const calls = fakeFetch(() => ({ version: 3 }));
  const results = await Promise.all([
    api("payment-intents/11111111-1111-4111-8111-111111111111", identity),
    api("payment-intents/11111111-1111-4111-8111-111111111111", (v) => ({ ...(v as object), parsed: true })),
    api("payment-intents/11111111-1111-4111-8111-111111111111", identity),
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(results[1], { version: 3, parsed: true });
  // Not reused once settled (intent reads are not on the reuse list): the next read asks again.
  await api("payment-intents/11111111-1111-4111-8111-111111111111", identity);
  assert.equal(calls.length, 2);
});

test("a status read answered a moment ago is reused, but never after a mutation", async () => {
  resetSharedReads();
  const status = "payment-requests/by-reference/8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC/status";
  let version = 1;
  const calls = fakeFetch((call) => call.method === "GET" ? { statusVersion: version } : { ok: true }, 1);
  assert.deepEqual(await api(status, identity), { statusVersion: 1 });
  version = 2;
  assert.deepEqual(await api(status, identity), { statusVersion: 1 }, "within 750 ms: reused");
  await api("payment-intents/11111111-1111-4111-8111-111111111111/prepare", identity, { method: "POST", body: {}, key: "k" });
  assert.deepEqual(await api(status, identity), { statusVersion: 2 }, "after a mutation: fresh");
  assert.equal(calls.filter((c) => c.method === "GET").length, 2);
});

test("one caller leaving does not cancel the shared read for the others; held reads are never shared", async () => {
  resetSharedReads();
  const calls = fakeFetch(() => ({ v: 1 }), 50);
  const leaving = new AbortController();
  const first = api("auth/session", identity, { signal: leaving.signal });
  const second = api("auth/session", identity);
  leaving.abort();
  await assert.rejects(first);
  assert.deepEqual(await second, { v: 1 });
  assert.equal(calls.length, 1);
  const held = "payment-intents/11111111-1111-4111-8111-111111111111?afterVersion=3&waitMs=20000";
  await Promise.all([api(held, identity), api(held, identity)]);
  assert.equal(calls.length, 3, "two held reads, two requests");
});

test("hands the code lookup's status to the checkout once, briefly, and keeps balance snapshots per wallet", () => {
  const status = { reference: "8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", cluster: "solana-devnet" } as never;
  handOffStatus(status);
  assert.equal(takeHandedOffStatus("8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", "solana-mainnet"), null, "other network");
  handOffStatus(status);
  assert.equal(takeHandedOffStatus("8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", "solana-devnet"), status);
  assert.equal(takeHandedOffStatus("8VAUcL491VQiu2P72RFq8FQW8rE9hb9aRKJMUt9nf7CC", "solana-devnet"), null, "used once");
  const a = fundingKey("solana-devnet", "walletA"), b = fundingKey("solana-devnet", "walletB");
  writeFundingSnapshot(a, { usdc: 1 });
  assert.deepEqual(readFundingSnapshot(a), { usdc: 1 });
  assert.equal(readFundingSnapshot(b), null, "never another wallet's");
  clearFundingSnapshot();
  assert.equal(readFundingSnapshot(a), null, "cleared on sign-out");
});

test("an already-aborted read starts nothing, and a shared read failing after every caller left is not unhandled", async () => {
  resetSharedReads();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let calls = 0;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      throw new TypeError("Load failed"); // WebKit: "Fetch API cannot load … due to access control checks."
    }) as typeof fetch;
    const aborted = AbortSignal.abort();
    await assert.rejects(api("merchant/invoices/11111111-1111-4111-8111-111111111111", identity, { signal: aborted }));
    assert.equal(calls, 0, "no request for a caller that already left");
    const controller = new AbortController();
    const leaving = api("merchant/invoices/11111111-1111-4111-8111-111111111111", identity, { signal: controller.signal });
    controller.abort();
    await assert.rejects(leaving);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the shared request fails after its only caller left
    assert.equal(calls, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a shared read is cancelled once every caller has left, and kept while any caller (or one without a signal) waits", async () => {
  resetSharedReads();
  const signals: AbortSignal[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 40);
      init.signal!.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
    });
    return new Response(JSON.stringify({ version: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const path = "merchant/invoices/11111111-1111-4111-8111-111111111111";
  const a = new AbortController(), b = new AbortController();
  const first = api(path, identity, { signal: a.signal });
  const second = api(path, identity, { signal: b.signal });
  a.abort();
  await assert.rejects(first);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false, "one caller left; the other still waits");
  assert.deepEqual(await second, { version: 1 });

  const c = new AbortController(), d = new AbortController();
  const third = api(path, identity, { signal: c.signal });
  const fourth = api(path, identity, { signal: d.signal });
  c.abort();
  d.abort();
  await assert.rejects(third);
  await assert.rejects(fourth);
  assert.equal(signals[1]!.aborted, true, "every caller left: the request is cancelled");
  const after = await api(path, identity);
  assert.deepEqual(after, { version: 1 });
  assert.equal(signals.length, 3, "a later read asks again");

  const e = new AbortController();
  const pinned = api(path, identity);
  const leaving = api(path, identity, { signal: e.signal });
  e.abort();
  await assert.rejects(leaving);
  assert.equal(signals[3]!.aborted, false, "a caller without a signal keeps it");
  assert.deepEqual(await pinned, { version: 1 });
});
