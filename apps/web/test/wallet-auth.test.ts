import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import test from "node:test";
import { decodeBase58, encodeBase58 } from "@payblo/shared/v2";
import { authenticateWallet, type RegisteredWallet } from "../app/(glass)/v2/wallet-auth.ts";

const ORIGIN = "https://payblo-demo.vercel.app";
const CHAIN = "solana:devnet";
const CLUSTER = "solana-devnet";
const TRACE = "af3062e1-dc3e-430f-94c8-62e2a8e892c2";
const CHALLENGE_ID = "10d45a14-36b1-43a4-af35-de5c9e8c47cb";
const SESSION_ID = "2148307d-79cb-4cdc-b40a-85c8ed77b8f4";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const walletBytes = Uint8Array.from(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
const address = encodeBase58(walletBytes);
const account = { address, publicKey: walletBytes, chains: [CHAIN], features: ["solana:signMessage", "solana:signTransaction"] } as const;
const times = { createdAt: "2026-12-13T08:00:00.000Z", expiresAt: "2026-12-13T08:05:00.000Z" };
const session = { ...times, sessionId: SESSION_ID, walletAddress: address, cluster: CLUSTER, scope: "READ_AND_PREPARE" };
const message = `${new URL(ORIGIN).host} wants you to sign in with your Solana account:\n${address}\n\nSign in to Payblo.\n\nURI: ${ORIGIN}\nVersion: 1\nChain ID: solana:devnet\nNonce: a1b2c3d4e5f60718293a4b5c6d7e8f90\nIssued At: ${times.createdAt}\nExpiration Time: ${times.expiresAt}\nRequest ID: ${CHALLENGE_ID}`;

/**
 * Validates the SIWS field order and the origin, account and network checks for Payblo's challenge profile.
 * https://github.com/phantom/sign-in-with-solana#message-format
 * Inputs: bytes - Challenge from the app. connectedAddress - Authorized account.
 * Returns: Whether the fixture would display wallet approval. Errors: None.
 */
function acceptsPaybloSiws(bytes: Uint8Array, connectedAddress: string): boolean {
  const [domain, accountLine, beforeStatement, statement, beforeFields, uri, version, chain,
    nonce, issued, expires, request, ...unexpected] = new TextDecoder().decode(bytes).split("\n");
  return domain === `${new URL(ORIGIN).host} wants you to sign in with your Solana account:` &&
    accountLine === connectedAddress && beforeStatement === "" && !!statement && beforeFields === "" &&
    uri === `URI: ${ORIGIN}` && version === "Version: 1" &&
    (chain === "Chain ID: devnet" || chain === "Chain ID: solana:devnet") &&
    /^Nonce: [A-Za-z0-9]{8,}$/.test(nonce ?? "") &&
    issued === `Issued At: ${times.createdAt}` && expires === `Expiration Time: ${times.expiresAt}` &&
    request === `Request ID: ${CHALLENGE_ID}` && unexpected.length === 0;
}

/** Inputs: behaviour - Optional wallet failures. Returns: Wallet Standard fixture that starts disconnected. Errors: None. */
function wallet(behaviour: { connectError?: unknown; wrongChain?: boolean; changeMessage?: boolean } = {}): RegisteredWallet {
  let accounts: RegisteredWallet["accounts"] = [];
  return {
    name: "Phantom-shaped fixture", version: "1.0.0", icon: "data:image/svg+xml;base64,PHN2Zy8+",
    chains: [CHAIN],
    get accounts() { return accounts; },
    features: {
      "standard:connect": {
        version: "1.0.0",
        /** Inputs: input - Connect options. Returns: Authorized accounts. Errors: Test provider failure. */
        async connect(input: { silent?: boolean }) {
          assert.equal(input.silent, false);
          assert.equal(accounts.length, 0);
          if (behaviour.connectError) throw behaviour.connectError;
          accounts = [behaviour.wrongChain ? { ...account, chains: ["solana:mainnet"] } : account];
          return { accounts };
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        /** Inputs: input - Authorized account and bytes. Returns: Signature over exact supplied bytes. Errors: Rejected fixture SIWS message. */
        async signMessage(input: { account: typeof account; message: Uint8Array }) {
          assert.equal(input.account, account);
          if (!acceptsPaybloSiws(input.message, input.account.address)) {
            throw { code: -32000, message: "private provider details" };
          }
          if (behaviour.changeMessage) input.message[0] = input.message[0]! ^ 1;
          return [{ signature: Uint8Array.from(sign(null, input.message, privateKey)), signedMessage: input.message }];
        },
      },
      "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0] },
    },
  };
}

/** Inputs: body - JSON data, status - HTTP status. Returns: API-shaped response. Errors: None. */
function result(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "X-Trace-Id": TRACE } });
}

test("a rejected interactive connect shows the exact operation and safe code without requesting a challenge", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network call"); });
  await assert.rejects(authenticateWallet(wallet({ connectError: { code: 4001, message: "private provider details" } }), CLUSTER, CHAIN, null),
    (error: Error) => /Connect wallet failed \(4001\)/.test(error.message) && !error.message.includes("private"));
  assert.equal(fetch.mock.callCount(), 0);
});

test("an incompatible connected account is rejected before requesting the challenge", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network call"); });
  await assert.rejects(authenticateWallet(wallet({ wrongChain: true }), CLUSTER, CHAIN, null),
    /Check wallet account and network failed \(WALLET_UNSUPPORTED\)/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a challenge request error shows the API code and reference without sending a signing prompt", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => result({
    error: { code: "ORIGIN_NOT_ALLOWED", message: "private service details", retryable: false, traceId: TRACE },
  }, 403));
  await assert.rejects(authenticateWallet(wallet(), CLUSTER, CHAIN, null), (error: Error) =>
    /Get sign-in challenge failed \(ORIGIN_NOT_ALLOWED\)/.test(error.message) && error.message.includes(TRACE) &&
    !error.message.includes("private"));
  assert.equal(fetch.mock.callCount(), 1);
});

test("the deployed CAIP-2 challenge can fail before a signature prompt in a SIWS-validating wallet", async (t) => {
  const caipMessage = message.replace("Chain ID: solana:devnet", "Chain ID: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
  const fetch = t.mock.method(globalThis, "fetch", async () => result({ ...times, challengeId: CHALLENGE_ID, message: caipMessage }, 201));
  await assert.rejects(authenticateWallet(wallet(), CLUSTER, CHAIN, null), (error: Error) =>
    /Request wallet message signature failed \(-32000\)/.test(error.message) && error.message.includes(TRACE) && !error.message.includes("private"));
  assert.equal(fetch.mock.callCount(), 1);
});

test("the SIWS fixture rejects a wrong host, URI, wallet, network, nonce or field order before signature exchange", async (t) => {
  const invalidMessages = [
    ["header host", message.replace(new URL(ORIGIN).host, "wrong.example")],
    ["URI origin", message.replace(`URI: ${ORIGIN}`, "URI: https://wrong.example")],
    ["wallet address", message.replace(address, "11111111111111111111111111111111")],
    ["network", message.replace("Chain ID: solana:devnet", "Chain ID: solana:mainnet")],
    ["short nonce", message.replace(/^Nonce: .+$/m, "Nonce: abc")],
    ["field order", message.replace("Version: 1\nChain ID: solana:devnet", "Chain ID: solana:devnet\nVersion: 1")],
  ] as const;
  for (const [name, invalidMessage] of invalidMessages) {
    await t.test(name, async (subtest) => {
      const fetch = subtest.mock.method(globalThis, "fetch", async () => result({
        ...times, challengeId: CHALLENGE_ID, message: invalidMessage,
      }, 201));
      await assert.rejects(authenticateWallet(wallet(), CLUSTER, CHAIN, null),
        /Request wallet message signature failed \(-32000\)/);
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});

test("a wallet result that mutates the supplied challenge bytes never reaches session verification", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => result({ ...times, challengeId: CHALLENGE_ID, message }, 201));
  await assert.rejects(authenticateWallet(wallet({ changeMessage: true }), CLUSTER, CHAIN, null), /WALLET_MESSAGE/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("interactive wallet sign-in sends the exact base58 signature and confirms the cookie session", async (t) => {
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, request: RequestInit) => {
    paths.push(path);
    if (path.endsWith("/challenges")) {
      assert.deepEqual(JSON.parse(request.body as string), { cluster: CLUSTER, walletAddress: address });
      return result({ ...times, challengeId: CHALLENGE_ID, message }, 201);
    }
    if (path.endsWith("/sessions")) {
      const { signature, ...fields } = JSON.parse(request.body as string);
      assert.deepEqual(fields, { challengeId: CHALLENGE_ID, cluster: CLUSTER, walletAddress: address });
      assert.ok(verify(null, new TextEncoder().encode(message), publicKey, decodeBase58(signature)));
      return result(session, 201);
    }
    assert.ok(path.endsWith("/session"));
    return result(session);
  });
  const signedIn = await authenticateWallet(wallet(), CLUSTER, CHAIN, null);
  assert.equal(signedIn.account, account);
  assert.deepEqual(signedIn.session, session);
  assert.deepEqual(paths, ["/api/payblo-v2/auth/challenges", "/api/payblo-v2/auth/sessions", "/api/payblo-v2/auth/session"]);
});

test("a blocked session cookie gets its own diagnostic after signature verification succeeds", async (t) => {
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path.endsWith("/challenges")) return result({ ...times, challengeId: CHALLENGE_ID, message }, 201);
    if (path.endsWith("/sessions")) return result(session, 201);
    return result({ error: { code: "UNAUTHENTICATED", message: "Missing session", retryable: false, traceId: TRACE } }, 401);
  });
  await assert.rejects(authenticateWallet(wallet(), CLUSTER, CHAIN, null),
    /Check browser session failed \(UNAUTHENTICATED\)/);
});
