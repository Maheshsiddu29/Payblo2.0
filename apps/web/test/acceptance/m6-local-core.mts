import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
const core = process.env.M6_CORE;
const lab = process.env.M6_LAB;
if (!core || !lab) throw new Error("Set M6_CORE and M6_LAB to the isolated Core snapshot and lab directory.");
const proxyToken = process.env.PAYBLO_V2_PROXY_TOKEN?.trim() || null;
if (proxyToken !== null && proxyToken.length < 32) throw new Error("The local proxy token must be at least 32 characters.");
const require = createRequire(path.join(core, "apps/api/package.json"));
const {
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
} = require("@solana/kit");
const { TOKEN_PROGRAM_ADDRESS, getCreateAssociatedTokenIdempotentInstruction, getMintToCheckedInstruction } = require("@solana-program/token");
const Fastify = require("fastify");
const coreImport = (file: string) => import(pathToFileURL(path.join(core, "apps/api/src", file)).href);
const { createPool, runMigrations } = await coreImport("db.ts");
const { associatedTokenAccount } = await coreImport("v2/intents.ts");
const { reconcileOnce } = await coreImport("v2/reconcile.ts");
const { expireRequests } = await coreImport("v2/requests.ts");
const { createKitRpc } = await coreImport("v2/solana/rpc.ts");
const { registerV2Routes } = await coreImport("v2/routes.ts");
const { StatusNotifier, listenForStatusEvents } = await coreImport("v2/long-poll.ts");
const { Client } = require("pg");
const { createMerchant, registerBeneficiary, issueMerchantAccessToken } = await coreImport("v2/settlement/merchant-auth.ts");
const { settleOnce } = await coreImport("v2/settlement/payouts.ts");
const { createPayoutDispatcher } = await coreImport("v2/settlement/dispatcher.ts");
const { FakeRapyd } = await import(pathToFileURL(path.join(core, "apps/api/test/v2/fake-rapyd.ts")).href);
const sandbox = process.env.M6_FIAT_FIXTURE === "1";
const registrationFixture = process.env.M6_REGISTRATION_FIXTURE === "1";
const recipientFixture = process.env.M6_RECIPIENT_FIXTURE === "1";
const remittanceFixture = process.env.M6_REMITTANCE_FIXTURE === "1";
if (registrationFixture && (sandbox || recipientFixture || remittanceFixture || process.env.M6_LENDING_FIXTURE === "1")) {
  throw new Error("Run the beneficiary fixture independently, with money movement disabled.");
}
if (remittanceFixture && (!sandbox || !recipientFixture)) throw new Error("The remittance fixture requires the isolated fiat and recipient fixtures.");

// The only outbound addresses reachable through Core's fetch in this lab are the local validator
// and the in-process FX fixture. The Rapyd payout port is also in-process.
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === "http://127.0.0.1:18896") return transport(input, init);
  if (sandbox && url.hostname === "sandboxapi.rapyd.net" && url.pathname === "/v1/fx_rates") {
    return Response.json({ status: { status: "SUCCESS" }, data: {
      buy_currency: "INR", sell_currency: "USD", sell_amount: 1.79, rate: 83.9631,
    } });
  }
  throw new Error("External fetch refused by the M6 lab.");
};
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
const URL_TEXT = "http://127.0.0.1:18896";
const AUTHORITY_PATH = path.join(lab, "authority.json");
const DATABASE = "postgres://m6_local@127.0.0.1:55546/" + (process.env.M6_DATABASE ?? (registrationFixture ? "payblo_m6_registration" : "payblo_m6"));
const lendingFixture = process.env.M6_LENDING_FIXTURE === "1";
const WEB = process.env.M6_WEB_ORIGIN ?? (lendingFixture ? "http://localhost:3198" : registrationFixture ? "http://localhost:3200" : "http://localhost:3196");
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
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
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await signTransaction(signers, compileTransaction(message));
  const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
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

const rpc = createSolanaRpc(URL_TEXT);
const chain = createKitRpc(URL_TEXT, "local-validator");
const schema = "glass_" + randomBytes(6).toString("hex");
const admin = createPool(DATABASE, 2);
await admin.query(`CREATE SCHEMA ${schema}`);
await admin.end();
const pool = createPool(DATABASE, 10, schema);
await runMigrations(pool, { mode: "local-scratch" });
if (lendingFixture) {
  const { createLendingWorld } = await import(pathToFileURL(path.join(core, "apps/api/test/v2/lending-world.ts")).href);
  const { reconcileRepayments } = await coreImport("v2/lending-positions.ts");
  const { world, pay } = await createLendingWorld(pool);
  for (const identity of ["customer", "other"]) {
    const key = await createKeyPairFromBytes(Uint8Array.from(JSON.parse(await readFile(path.join(lab, identity + ".json"), "utf8"))));
    const walletAddress = await getAddressFromPublicKey(key.publicKey);
    const token = await associatedTokenAccount(walletAddress, USDC);
    world.ledger.setLamports(walletAddress, 2_000_000_000n);
    world.ledger.setToken(token, walletAddress, USDC, 0n);
    const payer = await world.wallet(0n, 0n, key);
    await pay(payer);
    world.ledger.setToken(token, walletAddress, USDC, 6_000_000n);
  }
  world.ctx.config.webOrigin = WEB;
  world.ctx.config.domain = new URL(WEB).host;
  world.ctx.now = () => new Date();
  const browserApi = Fastify();
  registerV2Routes(browserApi, world.ctx);
  browserApi.addHook("onResponse", async (request, reply) => {
    if (request.method === "POST" && request.url.endsWith("/submit") && reply.statusCode === 202) {
      setTimeout(() => { world.ledger.finalizeAll(); void reconcileRepayments(world.ctx); }, 15_000);
    }
  });
  await browserApi.listen({ host: "127.0.0.1", port: Number(process.env.M6_CORE_PORT ?? 18798) });
  console.log(`M6 lending fixture ready on http://127.0.0.1:${process.env.M6_CORE_PORT ?? 18798} (in-memory ledger and Jupiter fixture)`);
} else {
const authorityKey = Uint8Array.from(JSON.parse(await readFile(AUTHORITY_PATH, "utf8")));
const authority = await createKeyPairFromBytes(authorityKey);
const authoritySigner = await createKeyPairSignerFromBytes(authorityKey);
const identities = ["sponsor", "merchant", "customer", "other"];
const keys = await Promise.all(identities.map(async (name) => createKeyPairFromBytes(Uint8Array.from(JSON.parse(
  await readFile(path.join(lab, name + ".json"), "utf8"),
)))));
const [sponsor, merchant, customer, other] = keys;
const addresses = await Promise.all([sponsor, merchant, customer, other].map(k => getAddressFromPublicKey(k.publicKey)));
const [sponsorAddress, merchantAddress, customerAddress, otherAddress] = addresses;
const atAs = await Promise.all(addresses.slice(1).map(w => associatedTokenAccount(w, USDC)));
const [merchantAta, customerAta, otherAta] = atAs;
await airdrop(rpc, authoritySigner.address, 2_000_000_000n);
await airdrop(rpc, sponsorAddress, 1_000_000_000n);
await airdrop(rpc, customerAddress, 1_000_000_000n);
await writeFile(path.join(lab, "public-wallets.json"), JSON.stringify(Object.fromEntries(identities.map((name, i) => [name, addresses[i]]))));
await sendLocal(rpc, [authority], [
  ...addresses.slice(1).map((owner,index)=>getCreateAssociatedTokenIdempotentInstruction({
    payer: authoritySigner, ata: address(atAs[index]!), owner, mint: address(USDC), tokenProgram: TOKEN_PROGRAM_ADDRESS,
  })),
  ...[customerAta,otherAta].map(ata => getMintToCheckedInstruction({ mint: address(USDC), token: address(ata),
    mintAuthority: authoritySigner, amount: 20_000_000n, decimals: 6 })),
] as never[]);
// Explicit local test price fixture. No CoinGecko, JEV, Jupiter or Rapyd traffic leaves this lab.
const prices = { read: async (keys: string[], now: Date) => new Map(keys.filter((key) => key === "usd-coin")
  .map((key) => [key, { assetKey: key, mint: USDC, usdPrice: "1", observedAt: now.toISOString(), fetchedAt: now.toISOString(),
    source: "coingecko", stale: false }])) };
const ctx = {
  pool, cluster: "solana-devnet", rpc: chain, verifierRpcs: [chain],
  expectedGenesisOverride: await chain.getGenesisHash(), prices, feePayer: { address: sponsorAddress, keyPair: sponsor },
  statusNotifier: new StatusNotifier(),
  config: { webOrigin: WEB, domain: new URL(WEB).host, proxyToken,
    sponsorLimits: { maxFeeLamportsPerTransaction: 25000n, maxComputeUnitLimit: 40000, maxComputeUnitPriceMicroLamports: 500000n,
      maxSponsoredPerWalletPerHour: 20, maxSponsoredPerWalletPerDay: 50 },
    dailyBudgetLamports: 500000n, computeUnitLimit: 20000, computeUnitPriceMicroLamports: 100000n,
    usdPricing: { maxDeviationBps: 100, maxObservationAgeSeconds: 600 }, finalityGraceMs: 60000 },
  now: () => new Date(),
};
if (sandbox) {
  const provider = new FakeRapyd(() => Math.floor(Date.now() / 1000));
  const create = provider.createPayout.bind(provider);
  provider.createPayout = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 1800));
    return create(...args);
  };
  // The local merchant owns the test collection account. Only local mint and SOL are used.
  ctx.settlement = { provider, config: {
    collectionWallet: merchantAddress, poolId: "rapyd-sandbox:" + provider.walletId,
    pinned: { senderId: provider.senderId, beneficiaryId: provider.beneficiaryId, walletId: provider.walletId },
    webhookUrl: null,
    limits: { maxPayoutCents: 450n, maxOutstandingCents: 900n, maxCumulativeCents: 2250n },
    // M6.7: M6_FIAT_EXECUTION=0 pauses payouts (hosted's state); M6_FIAT_HELD=authorized-test then still accepts held test collections.
    payoutExecution: process.env.M6_FIAT_EXECUTION !== "0", sandboxCompletion: process.env.M6_FIAT_EXECUTION !== "0",
    heldCollection: process.env.M6_FIAT_HELD === "authorized-test" ? "AUTHORIZED_HELD_TEST" : "REFUSE",
    remittancePayouts: remittanceFixture, observationMaxAgeMs: 60000, unresolvedAfterMs: 900000,
    // Phase I INR (Core 026): M6_INR_FIXTURE=1 enables INR remittance through the in-process Rapyd fixture (its INR sender
    // has purpose inward_remittance; the fixture's unconfirmed-FX flow stands in for the unqualified provider behaviour).
    ...(process.env.M6_INR_FIXTURE === "1" ? { inr: { enabled: true, maxMoveBps: 150, providerFeeCapCents: 25n, senderId: provider.inrSenderId, confirmationQualified: true } } : {}),
  }, webhookCredentials: { accessKey: provider.accessKey, secretKey: provider.secretKey } };
  const id = await createMerchant(pool, process.env.M6_MERCHANT_NAME ?? "M6 sandbox merchant", new Date());
  // M6.7 §D: the operator links one lab wallet to the business (the only way a wallet gains business access).
  if (process.env.M6_LINK_WALLET) {
    const { linkMerchantWallet } = await coreImport("v2/settlement/merchant-auth.ts");
    const wallets = JSON.parse(await readFile(path.join(lab, "public-wallets.json"), "utf8"));
    await linkMerchantWallet(pool, id, wallets[process.env.M6_LINK_WALLET] ?? process.env.M6_LINK_WALLET, "operator", "M6.7 lab", new Date());
  }
  await registerBeneficiary(pool, provider, id, provider.beneficiaryId, new Date());
  const issued = await issueMerchantAccessToken(pool, id, 7, new Date());
  await writeFile(path.join(lab, "merchant-access.txt"), issued.token, { mode: 0o600 });
  ctx.payoutDispatcher = createPayoutDispatcher(ctx);
  ctx.statusNotifier.onSignal((key) => ctx.payoutDispatcher.onStatusKey(key));
}
if (registrationFixture) {
  const { createRapydBeneficiaryAdapter } = await coreImport("v2/settlement/rapyd-beneficiaries.ts");
  const { FakeRapydBeneficiaries } = await import(pathToFileURL(path.join(core, "apps/api/test/v2/fake-rapyd-beneficiaries.ts")).href);
  const provider = new FakeRapydBeneficiaries();
  ctx.recipients = { enabled: true, provider: createRapydBeneficiaryAdapter(
    { accessKey: "local-test-access", secretKey: "local-test-secret" }, provider.transport) };
} else if (recipientFixture && ctx.settlement?.provider.beneficiaryAdapter !== undefined) {
  // Core 08ee9a7+ (M6.2.2): recipients are registered through the provider-independent adapter. With the sandbox
  // fixture, use the in-process Rapyd's own adapter so a remittance payout's preflight reads the same beneficiary.
  ctx.recipients = { enabled: true, provider: ctx.settlement.provider.beneficiaryAdapter };
} else if (recipientFixture) {
  const { createRapydBeneficiaryAdapter } = await coreImport("v2/settlement/rapyd-beneficiaries.ts");
  const { FakeRapydBeneficiaries } = await import(pathToFileURL(path.join(core, "apps/api/test/v2/fake-rapyd-beneficiaries.ts")).href);
  ctx.recipients = { enabled: true, provider: createRapydBeneficiaryAdapter(
    { accessKey: "local-test-access", secretKey: "local-test-secret" }, new FakeRapydBeneficiaries().transport) };
}
// Core 08ee9a7+ (M6.2.3, migration 022): a payout is sent only under an operation-level authorization. By default the lab
// leaves every payout held, as hosted would. M6_PAYOUT_AUTHORIZATION=operator makes this runner act as the operator and
// authorize each recorded payout with exactly its own terms, through Core's real createPayoutAuthorization.
const payoutAuthorization = process.env.M6_PAYOUT_AUTHORIZATION === "operator" ? "operator" : "held";
let authorizeRecorded: () => Promise<void> = async () => undefined;
// Phase I refunds (Core 027): M6_REFUND_OPERATOR=1 makes this runner act as the operator for owed refunds: it authorizes
// each one with exactly its own terms and sends it from the lab collection wallet (the local merchant key) through Core's
// real executeRefund / reconcileRefund on the local validator.
let refundOwed: () => Promise<void> = async () => undefined;
if (sandbox && process.env.M6_REFUND_OPERATOR === "1") {
  const { authorizeRefund, executeRefund, reconcileRefund } = await coreImport("v2/settlement/refunds.ts");
  await airdrop(rpc, merchantAddress, 100_000_000n);
  refundOwed = async () => {
    const due = (await pool.query(`SELECT refund_id, amount_atomic::text, destination_wallet, state FROM v2_customer_refunds WHERE state <> 'FINALIZED'`)).rows;
    for (const r of due) {
      if (r.state === "OWED") await authorizeRefund(ctx, r.refund_id, { by: "lab:operator", approval: "local acceptance lab", amountAtomic: r.amount_atomic,
        destinationWallet: r.destination_wallet, expiresInSeconds: 900 }).catch(() => undefined);
      if (r.state === "OWED" || r.state === "AUTHORIZED") await executeRefund(ctx, r.refund_id, { address: merchantAddress, keyPair: merchant }, chain).catch((e) => console.error("refund", e?.message));
      if (r.state === "SUBMITTED") await reconcileRefund(ctx, r.refund_id, chain).catch(() => undefined);
    }
  };
}
if (sandbox && payoutAuthorization === "operator") {
  const { createPayoutAuthorization } = await coreImport("v2/settlement/authorizations.ts");
  authorizeRecorded = async () => {
    const due = await pool.query(`SELECT p.payout_id, p.provider_beneficiary_id, p.amount_cents, p.liquidity_reservation_id FROM v2_usd_payouts p
      WHERE p.state = 'PAYOUT_PENDING' AND p.submit_count = 0 AND NOT EXISTS (SELECT 1 FROM v2_payout_authorizations a WHERE a.payout_id = p.payout_id AND a.state IN ('ACTIVE', 'CONSUMED'))`);
    for (const row of due.rows) {
      await createPayoutAuthorization(ctx, { payoutId: row.payout_id, environment: "SANDBOX", provider: "rapyd", providerBeneficiaryId: row.provider_beneficiary_id,
        currency: "USD", maxAmountCents: BigInt(row.amount_cents), liquidityReservationId: row.liquidity_reservation_id, expiresInSeconds: 900,
        authorizedBy: "lab:operator", approvalReference: "local acceptance lab (fixture provider)" }).catch(() => undefined);
    }
  };
}
const app = Fastify();
registerV2Routes(app, ctx);
listenForStatusEvents(async () => {
  const client = new Client({ connectionString: DATABASE });
  await client.connect();
  return client;
}, ctx.statusNotifier);
const corePort = Number(process.env.M6_CORE_PORT ?? (registrationFixture ? 18800 : 18796));
await app.listen({ host: "127.0.0.1", port: corePort });
let reconciling = false;
setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    await reconcileOnce(ctx);
    await expireRequests(ctx);
    if (sandbox) {
      await settleOnce(ctx);
      await authorizeRecorded();
      await settleOnce(ctx);
      await refundOwed();
    }
  }
  catch (error) { console.error(error); }
  finally { reconciling = false; }
}, 1200);
console.log(`M6 Core lab ready on http://127.0.0.1:${corePort} (local ledger, fixture USDC reference price${sandbox ? `, payouts ${payoutAuthorization}` : ""})`);
}
