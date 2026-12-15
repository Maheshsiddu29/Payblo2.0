import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { parseApiErrorBody, parsePreparedTransactionView, parseSubmitResponse } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { analysePaymentMessage, decodeWireTransaction } from "../src/v2/solana/payment-tx.ts";
import { type RpcFailureCategory, type SolanaRpcPort, RpcUnavailableError } from "../src/v2/solana/rpc.ts";
import { FakeLedger } from "./v2/fake-ledger.ts";
import { type Wallet, World } from "./v2/world.ts";

/**
 * D1 final resolution: pre-sponsorship simulation and durable-persistence-first broadcast.
 *
 * The invariants under fault injection:
 * - no executable transaction reaches any endpoint before it is durably recorded (checked at the instant of exposure);
 * - every broadcast, first or retried, sends the identical recorded bytes;
 * - no replacement while the original outcome is uncertain;
 * - the recorded simulation provenance is the genuine result that admitted the bytes.
 */

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip = TEST_DATABASE_URL.length === 0 ? "TEST_DATABASE_URL is not set, so the D1 suite cannot run" : false;

type Degradable = { port: SolanaRpcPort; calls: Map<string, number>; down: Map<string, RpcFailureCategory> };

/**
 * Wraps a port so chosen methods fail with a classified error, and counts every call per method.
 *
 * Inputs:
 *   inner - The port.
 *
 * Returns:
 *   The wrapper, its call counts and the failing methods.
 *
 * Errors: None.
 */
function degradable(inner: SolanaRpcPort): Degradable {
  const calls = new Map<string, number>();
  const down = new Map<string, RpcFailureCategory>();
  const port = new Proxy(inner, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (typeof value !== "function" || typeof key !== "string") return value;
      return async (...args: unknown[]) => {
        calls.set(key, (calls.get(key) ?? 0) + 1);
        const category = down.get(key) ?? down.get("*");
        if (category !== undefined) throw new RpcUnavailableError(`RPC ${key} failed (${category})`, { category, method: key, endpoint: target.label });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { port, calls, down };
}

/** Database faults: where a query fails, relative to running it. */
type DbFaults = {
  /** Fail the COMMIT of the transaction that records signed bytes: "before" it runs, or "after" it ran (a lost answer). */
  recordCommit: "before" | "after" | null;
  /** Fail the next read-back of the record. */
  readBackFailures: number;
};

const READ_BACK = "SELECT * FROM v2_transactions WHERE prepared_transaction_id = $1";

/**
 * A pool whose queries fail as the faults say, otherwise the real pool.
 *
 * Inputs:
 *   pool - Real pool.
 *   faults - Mutable fault plan.
 *
 * Returns:
 *   The wrapped pool.
 *
 * Errors: None.
 */
function faultyPool(pool: Pool, faults: DbFaults): Pool {
  const lost = () => new Error("Connection terminated unexpectedly");
  return new Proxy(pool, {
    get(target, key, receiver) {
      if (key === "connect") {
        return async () => {
          const client = await target.connect();
          let recordsSigned = false;
          return new Proxy(client, {
            get(c, k, r) {
              if (k === "query") {
                return async (text: unknown, params?: unknown[]) => {
                  if (typeof text === "string" && text.includes("SET state = 'SIGNED', signature = $2, signed_bytes = $3")) recordsSigned = true;
                  const mode = text === "COMMIT" && recordsSigned ? faults.recordCommit : null;
                  if (mode !== null) faults.recordCommit = null;
                  if (mode === "before") throw lost();
                  const result = await c.query(text as string, params);
                  if (mode === "after") throw lost();
                  return result;
                };
              }
              const value = Reflect.get(c, k, r) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
            },
          }) as PoolClient;
        };
      }
      if (key === "query") {
        return async (text: unknown, params?: unknown[]) => {
          if (text === READ_BACK && faults.readBackFailures > 0) {
            faults.readBackFailures -= 1;
            throw lost();
          }
          return target.query(text as string, params);
        };
      }
      const value = Reflect.get(target, key, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe("D1: pre-sponsorship simulation and persistence-first broadcast", { skip }, () => {
  let pool: Pool;
  let schema: string;
  before(async () => {
    schema = `payblo_v2_d1_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 20, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });
  after(async () => {
    await pool?.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  let world: World;
  let primary: Degradable;
  let secondary: Degradable;
  let faults: DbFaults;
  /** Violations of the persistence-first invariant, found at the instant executable bytes reached an endpoint. */
  let violations: string[];

  /**
   * A world with two endpoints behind the server's failover port and a fault-injecting pool, watching every exposure.
   *
   * Inputs:
   *   sponsored - Whether Payblo pays the fee.
   *
   * Returns: Nothing.
   *
   * Errors: None.
   */
  async function setUp(sponsored = true): Promise<void> {
    const ledger = new FakeLedger("rpc-1");
    primary = degradable(ledger);
    secondary = degradable(ledger.endpoint("rpc-2"));
    world = new World(pool);
    world.ledger = ledger;
    await world.init({ rpc: [primary.port, secondary.port], failover: true, sponsored });
    if (sponsored) world.ledger.setLamports(world.feePayer!, 1_000_000_000n);
    faults = { recordCommit: null, readBackFailures: 0 };
    (world.ctx as { pool: Pool }).pool = faultyPool(pool, faults);
    violations = [];
    mine.clear();
    world.ledger.onExecutableExposure = async (wire) => {
      // A separate connection sees only committed data.
      const signature = decodeWireTransaction(wire);
      const row = (await pool.query<{ signed_bytes: Buffer | null; state: string }>(
        `SELECT signed_bytes, state FROM v2_transactions WHERE message_sha256 = $1`,
        [createHash("sha256").update(signature.messageBytes).digest()])).rows[0];
      if (row === undefined || row.signed_bytes === null || !row.signed_bytes.equals(Buffer.from(wire))) {
        violations.push(`executable bytes reached an endpoint before they were recorded (state ${row?.state ?? "none"})`);
      }
    };
  }

  beforeEach(async () => setUp());

  /**
   * Invoice, checkout, prepare and wallet signature.
   *
   * Inputs:
   *   customerUsdc - Customer's USDC balance.
   *
   * Returns:
   *   The customer, intent id, prepared view and signed bytes.
   *
   * Errors: AssertionError if any step fails.
   */
  async function readyToSubmit(customerUsdc = 10_000_000n, customerLamports = 0n) {
    const merchant = await world.wallet(0n);
    const customer: Wallet = await world.wallet(customerUsdc, customerLamports);
    const invoice = await world.invoice(merchant);
    const { intentId, quoteId } = await world.checkout(customer, invoice.reference);
    const prepared = await world.prepare(customer, intentId, quoteId);
    assert.equal(prepared.status, 201, JSON.stringify(prepared.json));
    const view = parsePreparedTransactionView(prepared.json, customer.address as never);
    mine.add(view.messageSha256);
    return { merchant, customer, invoice, intentId, quoteId, view, signed: await world.sign(customer, view.transaction) };
  }

  const attemptRow = async (attemptId: string) => (await pool.query(
    `SELECT state, signature, signed_bytes, signed_simulation, non_inclusion_proof, message_sha256, submit_attempts FROM v2_transactions WHERE prepared_transaction_id = $1`,
    [attemptId])).rows[0];
  const mine = new Set<string>();
  const executableExposures = () => world.ledger.exposures.filter((e) => e.executable);
  /** Broadcasts of this test's attempts only (a reconciliation pass also visits attempts other tests left in the schema). */
  const sendExposures = () => world.ledger.exposures.filter((e) => e.method === "sendTransaction" && mine.has(messageHash(e.wire)));
  const messageHash = (wire: Uint8Array) => createHash("sha256").update(decodeWireTransaction(wire).messageBytes).digest("hex");

  it("simulates the identical message with Payblo's signature withheld, records genuine provenance, then broadcasts the recorded bytes", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 202, JSON.stringify(response.json));
    assert.equal(parseSubmitResponse(response.json).state, "SUBMITTED");
    assert.deepEqual(violations, []);
    const row = await attemptRow(view.preparedTransactionId);

    // The only executable exposure is the broadcast of the recorded bytes.
    assert.deepEqual(executableExposures().map((e) => `${e.method}@${e.endpoint}`), ["sendTransaction@rpc-1"]);
    assert.ok(Buffer.from(executableExposures()[0]!.wire).equals(row.signed_bytes));

    // The submit's simulation: the identical message, the customer's signature present, Payblo's slot empty.
    const simulations = world.ledger.exposures.filter((e) => e.method === "simulateTransaction");
    const submitSimulation = simulations[simulations.length - 1]!;
    const simulated = decodeWireTransaction(submitSimulation.wire);
    const recorded = decodeWireTransaction(row.signed_bytes);
    assert.ok(Buffer.from(simulated.messageBytes).equals(Buffer.from(recorded.messageBytes)), "identical message");
    assert.equal(simulated.signatures.get(world.feePayer!), null, "fee payer signature withheld");
    assert.ok(Buffer.from(simulated.signatures.get(customer.address)!).equals(Buffer.from(recorded.signatures.get(customer.address)!)));

    // Provenance is the genuine result that admitted the bytes.
    const p = row.signed_simulation;
    assert.equal(p.stage, "PRE_SPONSORSHIP");
    assert.equal(p.messageSha256, Buffer.from(row.message_sha256).toString("hex"));
    assert.equal(p.simulatedBytesSha256, createHash("sha256").update(submitSimulation.wire).digest("hex"));
    assert.equal(p.feePayerSignature, "WITHHELD");
    assert.equal(p.sigVerify, false);
    assert.equal(p.replaceRecentBlockhash, false);
    assert.equal(p.signaturesVerified, false, "the RPC did not verify signatures");
    assert.deepEqual(p.localSignatureVerification, { algorithm: "ed25519", signers: [world.feePayer, customer.address], result: "ALL_VALID" });
    assert.equal(p.endpoint, "rpc-1");
    assert.equal(p.contextSlot, p.slot);
    assert.equal(p.err, null);
    assert.equal(p.recipientDeltaAtomic, "4500000");
    assert.equal(p.customerDeltaAtomic, "-4500000");
    assert.ok(BigInt(p.feePayerLamportDelta) < 0n);

    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
  });

  for (const category of ["TIMEOUT", "RATE_LIMITED", "TRANSPORT"] as const) {
    it(`fails the pre-sponsorship simulation over to the second endpoint on ${category}`, async () => {
      const { customer, intentId, view, signed } = await readyToSubmit();
      primary.down.set("snapshotSimulation", category);
      const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
      assert.equal(response.status, 202, JSON.stringify(response.json));
      assert.equal(secondary.calls.get("snapshotSimulation"), 1);
      assert.equal((await attemptRow(view.preparedTransactionId)).signed_simulation.endpoint, "rpc-2");
      assert.deepEqual(violations, []);
      assert.deepEqual(executableExposures().map((e) => e.method), ["sendTransaction"]);
    });
  }

  it("refuses a genuine execution failure at once, without failing over, recording or exposing anything", async () => {
    const { customer, intentId, quoteId, view, signed } = await readyToSubmit();
    const customerAta = analysePaymentMessage(decodeWireTransaction(Buffer.from(signed, "base64")).messageBytes).transfer.source;
    world.ledger.beforeSignedSimulation = async () => { world.ledger.tokens.get(customerAta)!.amount = 1n; };
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseApiErrorBody(response.json).code, "SIMULATION_FAILED");
    assert.equal(secondary.calls.get("snapshotSimulation") ?? 0, 0, "an execution error is an answer, not a failure");
    assert.equal((await attemptRow(view.preparedTransactionId)).state, "PREPARED");
    assert.deepEqual(executableExposures(), []);
    // Nothing executable ever left, so the immediate replacement's NEVER_COSIGNED record is true.
    world.ledger.tokens.get(customerAta)!.amount = 10_000_000n;
    assert.equal((await world.prepare(customer, intentId, quoteId)).status, 201);
    const old = await attemptRow(view.preparedTransactionId);
    assert.equal(old.state, "ABANDONED");
    assert.equal(old.non_inclusion_proof.kind, "NEVER_COSIGNED");
  });

  it("with both endpoints down, refuses retryably with nothing recorded or exposed, and the same signature succeeds later", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    primary.down.set("snapshotSimulation", "TIMEOUT");
    secondary.down.set("snapshotSimulation", "RATE_LIMITED");
    const exposedBefore = world.ledger.exposures.length;
    const refused = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(refused.status, 503, JSON.stringify(refused.json));
    assert.equal(parseApiErrorBody(refused.json).code, "RPC_UNAVAILABLE");
    assert.equal((await attemptRow(view.preparedTransactionId)).state, "PREPARED");
    assert.equal(world.ledger.exposures.length, exposedBefore, "no endpoint received anything");
    primary.down.clear();
    secondary.down.clear();
    const accepted = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
    assert.deepEqual(violations, []);
  });

  it("confirms a commit whose answer was lost by reading the record, and broadcasts once from it", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    faults.recordCommit = "after";
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 202, JSON.stringify(response.json));
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(row.state, "SUBMITTED");
    assert.equal(parseSubmitResponse(response.json).signature, row.signature);
    assert.equal(sendExposures().length, 1);
    assert.ok(Buffer.from(sendExposures()[0]!.wire).equals(row.signed_bytes));
    assert.deepEqual(violations, []);
  });

  it("sends nothing when neither the commit nor the record can be confirmed; recovery broadcasts the identical recorded bytes", async () => {
    const { customer, intentId, quoteId, view, signed } = await readyToSubmit();
    faults.recordCommit = "after";
    faults.readBackFailures = 1;
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 500, JSON.stringify(response.json));
    assert.equal(parseApiErrorBody(response.json).code, "INTERNAL_ERROR");
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(row.state, "SIGNED", "the commit did happen");
    assert.equal(world.ledger.exposures.filter((e) => e.executable).length, 0, "nothing executable was sent");
    // No replacement while the recorded attempt may still land (the intent is PROCESSING).
    assert.equal(parseApiErrorBody((await world.prepare(customer, intentId, quoteId)).json).code, "INVALID_STATE");
    // A retry of the same signed bytes returns the recorded signature without sending anything.
    const retried = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(retried.status, 202, JSON.stringify(retried.json));
    assert.equal(parseSubmitResponse(retried.json).signature, row.signature);
    assert.equal(sendExposures().length, 0);
    // Recovery broadcasts the recorded bytes.
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    assert.equal(sendExposures().length, 1);
    assert.ok(Buffer.from(sendExposures()[0]!.wire).equals(row.signed_bytes));
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    assert.deepEqual(violations, []);
  });

  it("leaves nothing recorded and nothing sent when the commit itself fails, and the same signature succeeds on retry", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    faults.recordCommit = "before";
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 500, JSON.stringify(response.json));
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(row.state, "PREPARED");
    assert.equal(row.signed_bytes, null);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].n, 0);
    assert.deepEqual(executableExposures(), []);
    const retried = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(retried.status, 202, JSON.stringify(retried.json));
    assert.deepEqual(violations, []);
  });

  it("after a crash between the record and the broadcast, a restarted process broadcasts the recorded bytes", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    // The process dies before its broadcast leaves: the bytes are recorded and never sent.
    world.ledger.sendMode = "throw";
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseSubmitResponse(response.json).state, "SIGNED");
    assert.equal(sendExposures().length, 0);
    world.ledger.sendMode = "land";
    const restarted = await new World(pool).init({ restartOf: world, rpc: [primary.port, secondary.port], failover: true });
    assert.equal((await reconcileOnce(restarted.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(sendExposures().length, 1);
    assert.ok(Buffer.from(sendExposures()[0]!.wire).equals(row.signed_bytes));
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(restarted.ctx)).get(view.preparedTransactionId), "FINALIZED");
    assert.deepEqual(violations, []);
  });

  it("records and broadcasts concurrent submissions of one attempt exactly once, under failover", async () => {
    const { customer, intentId, view, signed } = await readyToSubmit();
    primary.down.set("snapshotSimulation", "TIMEOUT");
    const results = await Promise.all([1, 2, 3, 4].map(() => world.submit(customer, intentId, view.preparedTransactionId, signed)));
    assert.deepEqual(results.map((r) => r.status), [202, 202, 202, 202], JSON.stringify(results.map((r) => r.json)));
    const signatures = new Set(results.map((r) => parseSubmitResponse(r.json).signature));
    assert.equal(signatures.size, 1);
    assert.equal(sendExposures().length, 1);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM v2_sponsor_usage WHERE prepared_transaction_id = $1`, [view.preparedTransactionId])).rows[0].n, 1);
    assert.deepEqual(violations, []);
  });

  it("when the blockhash expires between the record and the broadcast, refuses a replacement until two endpoints prove the attempt dropped", async () => {
    const { customer, intentId, quoteId, view, signed } = await readyToSubmit();
    // The broadcast reaches the node after the blockhash has expired; the node's preflight refuses it.
    const watch = world.ledger.onExecutableExposure!;
    world.ledger.onExecutableExposure = async (wire) => { await watch(wire); world.ledger.advance(200n); };
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(parseSubmitResponse(response.json).state, "SIGNED");
    world.ledger.onExecutableExposure = watch;
    assert.equal(parseApiErrorBody((await world.prepare(customer, intentId, quoteId)).json).code, "INVALID_STATE");
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "DROPPED");
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(row.state, "DROPPED");
    assert.deepEqual(row.non_inclusion_proof.reads.map((r: { endpoint: string }) => r.endpoint), ["rpc-1", "rpc-2"]);
    const quotes = await world.call("POST", `/v2/payment-intents/${intentId}/quotes`, customer, {});
    assert.equal(quotes.status, 200, JSON.stringify(quotes.json));
    assert.equal((await world.prepare(customer, intentId, quotes.json.recommendation.quoteId)).status, 201);
    assert.deepEqual(violations, []);
  });

  it("after an ambiguous broadcast, refuses replacement and cancellation, rebroadcasts the identical bytes, and debits once", async () => {
    const { customer, intentId, quoteId, view, signed } = await readyToSubmit();
    world.ledger.sendMode = "acceptThenTimeout";
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 202, JSON.stringify(response.json));
    assert.equal(parseSubmitResponse(response.json).state, "SIGNED");
    assert.equal(parseApiErrorBody((await world.prepare(customer, intentId, quoteId)).json).code, "INVALID_STATE");
    const cancel = await world.call("POST", `/v2/payment-intents/${intentId}/cancel`, customer, {});
    assert.equal(parseApiErrorBody(cancel.json).code, "INVALID_STATE");
    world.ledger.sendMode = "accept";
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "REBROADCAST");
    await world.ledger.landQueued();
    // A further rebroadcast of an executed transaction is refused by preflight; nothing changes.
    world.ledger.finalizeAll();
    assert.equal((await reconcileOnce(world.ctx)).get(view.preparedTransactionId), "FINALIZED");
    const row = await attemptRow(view.preparedTransactionId);
    assert.equal(sendExposures().length, 2);
    for (const exposure of sendExposures()) assert.ok(Buffer.from(exposure.wire).equals(row.signed_bytes), "every broadcast sent the recorded bytes");
    const customerAta = analysePaymentMessage(decodeWireTransaction(row.signed_bytes).messageBytes).transfer.source;
    assert.equal(world.ledger.tokens.get(customerAta)!.amount, 5_500_000n, "debited exactly once");
    assert.deepEqual(violations, []);
  });

  it("simulates a customer-paid submission with the customer's own (fee payer) signature withheld", async () => {
    await setUp(false);
    const { customer, intentId, view, signed } = await readyToSubmit(10_000_000n, 1_000_000n);
    const response = await world.submit(customer, intentId, view.preparedTransactionId, signed);
    assert.equal(response.status, 202, JSON.stringify(response.json));
    const simulations = world.ledger.exposures.filter((e) => e.method === "simulateTransaction");
    assert.ok(simulations.every((e) => !e.executable));
    assert.equal(decodeWireTransaction(simulations[simulations.length - 1]!.wire).signatures.get(customer.address), null);
    const p = (await attemptRow(view.preparedTransactionId)).signed_simulation;
    assert.equal(p.stage, "PRE_RECORD", "no sponsorship on a customer-paid attempt");
    assert.deepEqual(p.localSignatureVerification.signers, [customer.address]);
    assert.deepEqual(executableExposures().map((e) => e.method), ["sendTransaction"]);
    assert.deepEqual(violations, []);
  });
});
