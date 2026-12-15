import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import {
  type Base64EncodedWireTransaction,
  type Blockhash,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairFromBytes,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, getCreateAssociatedTokenIdempotentInstruction, getMintToCheckedInstruction } from "@solana-program/token";
import { parsePaymentIntentView, parsePreparedTransactionView, parsePublicRequestStatus, parseSubmitResponse, parseVerifiedReceipt } from "@payblo/shared/v2";
import { createPool, runMigrations } from "../src/db.ts";
import { associatedTokenAccount } from "../src/v2/intents.ts";
import { reconcileOnce } from "../src/v2/reconcile.ts";
import { createKitRpc } from "../src/v2/solana/rpc.ts";
import { USDC, World } from "./v2/world.ts";

/**
 * The direct-USDC flow against a real Solana runtime: a local, offline
 * solana-test-validator started by the developer, with a test mint loaded
 * at the devnet USDC address. Tokens and SOL here have no value and exist
 * only on the local ledger. The suite runs only when both are set:
 *
 *   V2_LOCAL_VALIDATOR_URL      loopback RPC URL, e.g. http://127.0.0.1:8899
 *   V2_LOCAL_MINT_AUTHORITY     path to the test mint authority key file
 *   TEST_DATABASE_URL           scratch PostgreSQL
 *
 * A non-loopback URL is refused, so the suite can never touch a public cluster.
 */
const URL_TEXT = (process.env.V2_LOCAL_VALIDATOR_URL ?? "").trim();
const AUTHORITY_PATH = (process.env.V2_LOCAL_MINT_AUTHORITY ?? "").trim();
const DATABASE = (process.env.TEST_DATABASE_URL ?? "").trim();
const loopback = URL_TEXT.length > 0 && ["127.0.0.1", "localhost"].includes(new URL(URL_TEXT).hostname);
const skip = !loopback || AUTHORITY_PATH.length === 0 || DATABASE.length === 0
  ? "set V2_LOCAL_VALIDATOR_URL (loopback only), V2_LOCAL_MINT_AUTHORITY and TEST_DATABASE_URL to run against a local validator"
  : false;

let pool: Pool;
let schema: string;

/**
 * Sends a setup transaction on the local validator and waits for confirmation.
 *
 * Inputs:
 *   rpc - Local RPC.
 *   signers - Fee payer first.
 *   instructions - Instructions.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If it does not confirm within 30 s.
 */
async function sendLocal(rpc: ReturnType<typeof createSolanaRpc>, signers: Awaited<ReturnType<typeof generateKeyPair>>[], instructions: never[]): Promise<void> {
  const feePayer = await getAddressFromPublicKey(signers[0]!.publicKey);
  const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: value.blockhash as Blockhash, lastValidBlockHeight: value.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await signTransaction(signers, compileTransaction(message));
  const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(signed) as Base64EncodedWireTransaction, { encoding: "base64" }).send();
  for (let i = 0; i < 60; i += 1) {
    const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
    if (status?.err) throw new Error(`setup transaction failed: ${JSON.stringify(status.err, (_k, v) => typeof v === "bigint" ? v.toString() : v)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("setup transaction did not confirm");
}

/**
 * Airdrops local-validator SOL and waits for it.
 *
 * Inputs:
 *   rpc - Local RPC.
 *   to - Recipient.
 *   amount - Lamports.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - On timeout.
 */
async function airdrop(rpc: ReturnType<typeof createSolanaRpc>, to: string, amount: bigint): Promise<void> {
  // requestAirdrop exists only on test clusters; this suite runs only against a loopback validator.
  const testRpc = rpc as unknown as { requestAirdrop: (to: ReturnType<typeof address>, value: ReturnType<typeof lamports>) => { send: () => Promise<Parameters<typeof rpc.getSignatureStatuses>[0][number]> } };
  const signature = await testRpc.requestAirdrop(address(to), lamports(amount)).send();
  for (let i = 0; i < 60; i += 1) {
    const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("airdrop did not confirm");
}

describe("v2 direct USDC payment on a local Solana validator", { skip }, () => {
  before(async () => {
    schema = `payblo_v2_local_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(DATABASE, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(DATABASE, 10, schema);
    await runMigrations(pool, { mode: "local-scratch" });
  });

  after(async () => {
    await pool?.end();
    const teardown = createPool(DATABASE, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("pays a merchant invoice with a Payblo-sponsored TransferChecked and verifies finality from two endpoints", { timeout: 120_000 }, async () => {
    const rpc = createSolanaRpc(URL_TEXT);
    const authorityBytes = Uint8Array.from(JSON.parse(await readFile(AUTHORITY_PATH, "utf8")) as number[]);
    const authority = await createKeyPairFromBytes(authorityBytes);
    const authoritySigner = await createKeyPairSignerFromBytes(authorityBytes);
    const authorityAddress = String(await getAddressFromPublicKey(authority.publicKey));
    const merchantKeys = await generateKeyPair();
    const customerKeys = await generateKeyPair();
    const merchant = String(await getAddressFromPublicKey(merchantKeys.publicKey));
    const customer = String(await getAddressFromPublicKey(customerKeys.publicKey));

    const primary = createKitRpc(URL_TEXT, "local-1");
    const second = createKitRpc(URL_TEXT, "local-2");
    const world = await new World(pool).init({ rpc: [primary, second], genesisOverride: await primary.getGenesisHash(), realClock: true });
    const feePayer = world.ctx.feePayer!.address;
    await airdrop(rpc, authorityAddress, 2_000_000_000n);
    await airdrop(rpc, feePayer, 1_000_000_000n);

    const customerAta = await associatedTokenAccount(customer, USDC);
    const merchantAta = await associatedTokenAccount(merchant, USDC);
    await sendLocal(rpc, [authority], [
      getCreateAssociatedTokenIdempotentInstruction({ payer: authoritySigner, ata: address(merchantAta), owner: address(merchant), mint: address(USDC), tokenProgram: TOKEN_PROGRAM_ADDRESS }),
      getCreateAssociatedTokenIdempotentInstruction({ payer: authoritySigner, ata: address(customerAta), owner: address(customer), mint: address(USDC), tokenProgram: TOKEN_PROGRAM_ADDRESS }),
      getMintToCheckedInstruction({ mint: address(USDC), token: address(customerAta), mintAuthority: authoritySigner, amount: 10_000_000n, decimals: 6 }),
    ] as never[]);

    const merchantWallet = await world.wallet(0n, 0n, merchantKeys);
    const customerWallet = await world.wallet(0n, 0n, customerKeys);
    const invoice = await world.invoice(merchantWallet);
    const { intentId, quoteId, set } = await world.checkout(customerWallet, invoice.reference);
    assert.equal(set.quotes[0]!.fees?.feePayer, "PAYBLO", "a customer with no SOL is offered Payblo's fee payer");
    const preparedResponse = await world.prepare(customerWallet, intentId, quoteId);
    assert.equal(preparedResponse.status, 201, JSON.stringify(preparedResponse.json));
    const prepared = parsePreparedTransactionView(preparedResponse.json, customer as never);
    const submitted = await world.submit(customerWallet, intentId, prepared.preparedTransactionId, await world.sign(customerWallet, prepared.transaction));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.json));
    const signature = parseSubmitResponse(submitted.json).signature;

    let state = "";
    for (let i = 0; i < 120 && state !== "FINALIZED"; i += 1) {
      await reconcileOnce(world.ctx);
      state = parsePaymentIntentView((await world.call("GET", `/v2/payment-intents/${intentId}`, customerWallet, undefined, null)).json).state;
      if (state !== "FINALIZED") await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(state, "FINALIZED");
    const receipt = parseVerifiedReceipt((await world.call("GET", `/v2/payment-intents/${intentId}/receipt`, customerWallet, undefined, null)).json);
    assert.equal(receipt.signature, signature);
    assert.equal(receipt.complete, true);
    assert.equal(receipt.feePayer.address, feePayer);
    const status = parsePublicRequestStatus((await world.call("GET", `/v2/payment-requests/by-reference/${invoice.reference}/status`, null, undefined, null)).json);
    assert.equal(status.state, "PAID");
    assert.equal((await primary.getTokenAccount(merchantAta)).amount, 4_500_000n);
    assert.equal((await primary.getTokenAccount(customerAta)).amount, 5_500_000n);
    assert.equal((await primary.getLamports(customer)).lamports, 0n, "the customer paid no network fee");
    const onChain = await primary.getTransaction(signature, "finalized");
    assert.ok(onChain !== null && onChain.fee > 0n);
  });
});
