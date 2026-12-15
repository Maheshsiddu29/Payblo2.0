import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLUSTER_PROFILES,
  Cluster,
  type IsoTimestamp,
  SIGN_IN_STATEMENT,
  type SolanaAddress,
  type Uuid,
  buildSignInMessage,
} from "../src/v2/index.ts";

/**
 * Checks the sign-in challenge against the Sign In With Solana message
 * format that Phantom parses strictly before it shows an approval prompt
 * (github.com/phantom/sign-in-with-solana, "ABNF Message Format"). A message
 * the parser rejects never reaches the user: Phantom returns -32000 Invalid
 * Input instead.
 */

const ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" as SolanaAddress;
const UUID = "0b5f6b0e-6d1c-4c43-9a3b-1f2d3c4b5a69" as Uuid;
const NONCE = "0123456789abcdef0123456789abcdef";
const FIELDS = {
  domain: "payblo-demo.vercel.app", uri: "https://payblo-demo.vercel.app", walletAddress: ADDRESS,
  cluster: Cluster.DEVNET, nonce: NONCE, issuedAt: "2026-12-13T08:40:16.123Z" as IsoTimestamp,
  expiresAt: "2026-12-13T08:45:16.123Z" as IsoTimestamp, challengeId: UUID,
};

/** `message-chain-id` exactly as the grammar enumerates it. */
const CHAIN_IDS = ["mainnet", "testnet", "devnet", "localnet", "solana:mainnet", "solana:testnet", "solana:devnet"];
/** `message-address`: 32 to 44 base58 characters. */
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** `message-statement`: RFC 3986 reserved / unreserved characters and space. */
const STATEMENT_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;= ]+$/;
/** RFC 3339 `date-time`. */
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** `message-nonce`: at least eight ALPHA / DIGIT. */
const NONCE_RE = /^[A-Za-z0-9]{8,}$/;
/** `message-request-id`: RFC 3986 pchar (percent-encoding aside). */
const PCHAR_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]*$/;
/** Advanced fields, in the only order the grammar allows. */
const FIELD_ORDER = ["URI", "Version", "Chain ID", "Nonce", "Issued At", "Expiration Time", "Not Before", "Request ID"];
/** Phantom's issuedAt threshold. */
const ISSUED_AT_THRESHOLD_MS = 10 * 60 * 1000;

type ParsedSignIn = { domain: string; address: string; statement: string | null; fields: Map<string, string> };

/**
 * Parses a message under the SIWS grammar, failing the test on any deviation.
 *
 * Inputs:
 *   message - Message text.
 *
 * Returns:
 *   The parsed domain, address, statement and advanced fields.
 *
 * Errors:
 *   AssertionError - If any line breaks the grammar.
 */
function parseStrictSignIn(message: string): ParsedSignIn {
  assert.ok(!message.includes("\r"), "lines end with LF only");
  const lines = message.split("\n");
  const header = /^(.+) wants you to sign in with your Solana account:$/.exec(lines[0] ?? "");
  assert.ok(header, "header line");
  const domain = header[1]!;
  assert.match(domain, /^[a-z0-9.-]+(:[0-9]{1,5})?$/, "message-domain is an authority");
  const address = lines[1] ?? "";
  assert.match(address, ADDRESS_RE, "message-address");
  let index = 2;
  let statement: string | null = null;
  if (lines[index] === "" && lines[index + 1] !== undefined && !/^[A-Za-z ]+: /.test(lines[index + 1]!)) {
    statement = lines[index + 1]!;
    assert.match(statement, STATEMENT_RE, "message-statement characters");
    index += 2;
  }
  const fields = new Map<string, string>();
  if (index < lines.length) {
    assert.equal(lines[index], "", "a blank line precedes the advanced fields");
    index += 1;
    let lastOrder = -1;
    for (; index < lines.length; index += 1) {
      const field = /^([A-Za-z ]+): (.+)$/.exec(lines[index]!);
      assert.ok(field, `advanced field line ${JSON.stringify(lines[index])}`);
      const order = FIELD_ORDER.indexOf(field[1]!);
      assert.ok(order > lastOrder, `field ${field[1]} is known and in grammar order`);
      lastOrder = order;
      fields.set(field[1]!, field[2]!);
    }
  }
  const uri = fields.get("URI");
  if (uri !== undefined) {
    assert.match(uri, /^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/, "message-uri");
  }
  const version = fields.get("Version");
  if (version !== undefined) assert.equal(version, "1", "message-version");
  const chainId = fields.get("Chain ID");
  if (chainId !== undefined) assert.ok(CHAIN_IDS.includes(chainId), `message-chain-id ${chainId}`);
  const nonce = fields.get("Nonce");
  if (nonce !== undefined) assert.match(nonce, NONCE_RE, "message-nonce");
  for (const name of ["Issued At", "Expiration Time", "Not Before"]) {
    const value = fields.get(name);
    if (value !== undefined) {
      assert.match(value, DATE_TIME_RE, name);
      assert.ok(Number.isFinite(Date.parse(value)), `${name} is a real time`);
    }
  }
  const requestId = fields.get("Request ID");
  if (requestId !== undefined) assert.match(requestId, PCHAR_RE, "message-request-id");
  return { domain, address, statement, fields };
}

/**
 * Applies the checks Phantom runs on a parsed message against the page that
 * asked for it: exact host, origin, account and the issuedAt window.
 */
function assertPhantomAccepts(parsed: ParsedSignIn, page: { origin: string; account: string; now: Date }): void {
  const origin = new URL(page.origin);
  assert.equal(parsed.domain, origin.host, "domain is the page's exact host");
  assert.equal(new URL(parsed.fields.get("URI")!).origin, origin.origin, "URI origin is the page's origin");
  assert.equal(parsed.address, page.account, "address is the signing account");
  const issuedAt = Date.parse(parsed.fields.get("Issued At")!);
  const expiresAt = Date.parse(parsed.fields.get("Expiration Time")!);
  assert.ok(Math.abs(page.now.getTime() - issuedAt) <= ISSUED_AT_THRESHOLD_MS, "issued within Phantom's window");
  assert.ok(expiresAt > issuedAt, "expires after issuance");
  assert.ok(expiresAt > page.now.getTime(), "not yet expired");
}

describe("Sign In With Solana compatibility", () => {
  it("issues exactly the devnet challenge Phantom parses, byte for byte", () => {
    assert.equal(buildSignInMessage(FIELDS), [
      "payblo-demo.vercel.app wants you to sign in with your Solana account:",
      ADDRESS,
      "",
      SIGN_IN_STATEMENT,
      "",
      "URI: https://payblo-demo.vercel.app",
      "Version: 1",
      "Chain ID: solana:devnet",
      `Nonce: ${NONCE}`,
      "Issued At: 2026-12-13T08:40:16.123Z",
      "Expiration Time: 2026-12-13T08:45:16.123Z",
      `Request ID: ${UUID}`,
    ].join("\n"));
  });

  it("uses the SIWS chain alias for each cluster, never the CAIP-2 genesis reference", () => {
    const expected: Record<Cluster, string> = { [Cluster.DEVNET]: "solana:devnet", [Cluster.MAINNET]: "solana:mainnet" };
    for (const cluster of [Cluster.DEVNET, Cluster.MAINNET]) {
      const lines = buildSignInMessage({ ...FIELDS, cluster }).split("\n");
      assert.deepEqual(lines.filter((line) => line.startsWith("Chain ID: ")), [`Chain ID: ${expected[cluster]}`]);
      assert.ok(!lines.some((line) => line.includes(CLUSTER_PROFILES[cluster].caip2)), "no CAIP-2 chain id in the message");
      assert.ok(!lines.some((line) => line.includes(CLUSTER_PROFILES[cluster].genesisHash)), "no genesis hash in the message");
    }
  });

  it("changes only the Chain ID line between clusters", () => {
    const devnet = buildSignInMessage(FIELDS).split("\n");
    const mainnet = buildSignInMessage({ ...FIELDS, cluster: Cluster.MAINNET }).split("\n");
    assert.equal(devnet.length, mainnet.length);
    assert.deepEqual(devnet.flatMap((line, i) => (line === mainnet[i] ? [] : [i])), [7]);
  });

  it("passes the strict SIWS grammar and Phantom's page checks on both clusters", () => {
    for (const cluster of [Cluster.DEVNET, Cluster.MAINNET]) {
      const parsed = parseStrictSignIn(buildSignInMessage({ ...FIELDS, cluster }));
      assert.equal(parsed.statement, SIGN_IN_STATEMENT);
      assert.deepEqual([...parsed.fields.keys()], ["URI", "Version", "Chain ID", "Nonce", "Issued At", "Expiration Time", "Request ID"]);
      assertPhantomAccepts(parsed, { origin: "https://payblo-demo.vercel.app", account: ADDRESS, now: new Date("2026-12-13T08:40:20Z") });
    }
  });

  it("keeps the statement inside the grammar's character set and on one line", () => {
    assert.match(SIGN_IN_STATEMENT, STATEMENT_RE);
  });

  it("would be refused by the page checks on another host or origin", () => {
    const parsed = parseStrictSignIn(buildSignInMessage(FIELDS));
    assert.throws(() => assertPhantomAccepts(parsed, { origin: "https://evil.example.com", account: ADDRESS, now: new Date("2026-12-13T08:40:20Z") }));
    assert.throws(() => assertPhantomAccepts(parsed, { origin: "https://payblo-demo.vercel.app", account: ADDRESS, now: new Date("2026-12-13T08:46:00Z") }));
  });

  it("keeps the CAIP-2 ids and genesis hashes that identify the RPC network", () => {
    assert.equal(CLUSTER_PROFILES[Cluster.DEVNET].caip2, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    assert.equal(CLUSTER_PROFILES[Cluster.DEVNET].genesisHash, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    assert.equal(CLUSTER_PROFILES[Cluster.MAINNET].caip2, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.equal(CLUSTER_PROFILES[Cluster.MAINNET].genesisHash, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
  });
});
