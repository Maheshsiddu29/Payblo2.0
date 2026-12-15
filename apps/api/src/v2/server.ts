import Fastify from "fastify";
import { recoverRegistrations } from "./beneficiary-registration.ts";
import { createRapydBeneficiaryAdapter } from "./settlement/rapyd-beneficiaries.ts";
import { rateLimitedTransport } from "./settlement/rate-limit.ts";
import { CLUSTER_PROFILES, type Cluster, parseCheckoutOrigin, parseCluster } from "@payblo/shared/v2";
import { createPool, parseMigrationApprovals, runMigrations } from "../db.ts";
import type { Pool } from "pg";
import type { V2Config, V2Context } from "./context.ts";
import { DEFAULT_RATE_LIMITS } from "./edge.ts";
import { type SigningEnvironment, loadFeePayer, parseSigningEnvironment } from "./fee-payer-key.ts";
import { createCoinGeckoSource, loadCoinGeckoConfig } from "./market/coingecko.ts";
import { SCAN_PASS_MS, createObservedScanner } from "./observed.ts";
import { reconcileOnce } from "./reconcile.ts";
import { reconcileRepayments } from "./lending-positions.ts";
import { expireRequests } from "./requests.ts";
import { loadSettlement } from "./settlement/config.ts";
import { settleOnce } from "./settlement/payouts.ts";
import { createPayoutDispatcher } from "./settlement/dispatcher.ts";
import { PgSharedBudget } from "./settlement/rate-limit.ts";
import { hostname } from "node:os";
import { redactSecrets, registerEnvironmentSecrets, v2LoggerOptions } from "./redact.ts";
import { DEFAULT_CONVERSION_CONFIG, createJupiterPort } from "./conversion.ts";
import { DEFAULT_LENDING_CONFIG, createJupiterLendPort } from "./lending.ts";
import { registerV2Routes } from "./routes.ts";
import { createKitRpc } from "./solana/rpc.ts";
import { createFailoverRpc } from "./solana/failover-rpc.ts";
import { loadSmartFundingConfig } from "./smart-funding.ts";
import { sponsorScanSince, warmSponsorHistory } from "./sponsor-ledger.ts";
import { refreshLiquidityInBackground } from "./settlement/liquidity.ts";
import { createFinalityWatch, createKitSignatureSubscriber, webSocketUrlOf } from "./finality-watch.ts";
import { endpointGenesis } from "./finality-evidence.ts";
import { StatusNotifier, listenForStatusEvents } from "./long-poll.ts";
import pg from "pg";

const PgClient = pg.Client;
import { periodStart } from "./quotes.ts";
import { instrumentPool, instrumentRpc } from "./trace.ts";

/**
 * Standalone entry point of the v2 payment API. It runs beside the earlier
 * API and shares nothing with it but the database and its migration runner.
 *
 * Environment:
 *   DATABASE_URL, DATABASE_MIGRATIONS_APPROVED - as for the earlier API.
 *   V2_DATABASE_NAME - required: the database DATABASE_URL must open. The server refuses to
 *     migrate or serve any other database, so a misrouted URL cannot touch another application's data.
 *   V2_PROXY_TOKEN - shared secret the web app's proxy sends; required when NODE_ENV=production.
 *   V2_SIGNING_ENVIRONMENT - local or hosted; required when NODE_ENV=production. The fee-payer
 *     key's binding must designate the same environment, so only one kind of runtime signs with it.
 *   V2_CLUSTER - solana-devnet or solana-mainnet. Mainnet also needs V2_MAINNET_ENABLED=true.
 *   V2_RPC_URLS - comma-separated RPC URLs; the first is primary, all verify finality.
 *   V2_WEB_ORIGIN - https origin of the web app.
 *   V2_FEE_PAYER_KEYPAIR_PATH - optional 64-byte JSON key file, bound to this cluster by its
 *     .binding.json file (see fee-payer-key.ts). Without it every fee is customer-paid.
 *   V2_DAILY_BUDGET_LAMPORTS, V2_MAX_FEE_LAMPORTS - fee-payer limits.
 *   COINGECKO_API_KEY, COINGECKO_API_PLAN (pro|demo) - optional; the public API is used without a key.
 *   PORT - listen port (default 8790).
 *   V2_LISTEN_HOST - listen address. Default 127.0.0.1 for a local-signing mainnet engine (never exposed to the network
 *     unless set explicitly), 0.0.0.0 otherwise (hosted, behind the web proxy).
 *   V2_SIGNATURE_SUBSCRIPTIONS - "disabled" turns off WebSocket finality subscriptions (polling alone); on by default.
 *   V2_RPC_WS_URLS - optional comma-separated WebSocket URLs, in the order of V2_RPC_URLS, for providers whose
 *     WebSocket host differs from the HTTP host; default: each HTTP URL with ws(s)://.
 *   V2_USD_SETTLEMENT and related - optional USD bank sandbox settlement; see settlement/config.ts. Off unless set.
 *   V2_CONVERSION=enabled - SOL funding through Jupiter (off unless set; set only after an authorised mainnet qualification).
 *   V2_JUPITER_API_KEY - optional free-tier Jupiter key; keyless (0.5 requests per second) otherwise.
 *   V2_LENDING=enabled - borrow-to-spend through Jupiter Lend, explicit selection only (off unless set; needs migration 016 and an
 *     authorised mainnet qualification first).
 */

/**
 * Reads the v2 configuration from the environment.
 *
 * Inputs:
 *   env - Environment.
 *
 * Returns:
 *   Cluster, RPC URLs, fee-payer key path and service config.
 *
 * Errors:
 *   Error - If a required value is missing or malformed.
 */
export function loadV2Config(env: NodeJS.ProcessEnv): {
  cluster: Cluster; rpcUrls: string[]; feePayerPath: string | null; databaseName: string; signingEnvironment: SigningEnvironment; config: V2Config;
} {
  const cluster = parseCluster(env.V2_CLUSTER ?? "solana-devnet", "V2_CLUSTER");
  if (cluster === "solana-mainnet" && env.V2_MAINNET_ENABLED !== "true") {
    throw new Error("Mainnet is disabled. Set V2_MAINNET_ENABLED=true only with owner approval.");
  }
  const rpcUrls = (env.V2_RPC_URLS ?? "").split(",").map((url) => url.trim()).filter((url) => url.length > 0);
  if (rpcUrls.length === 0) throw new Error("V2_RPC_URLS is required");
  // Finality needs every configured endpoint to agree; listing one endpoint twice would count it twice.
  if (new Set(rpcUrls.map((url) => url.replace(/\/+$/u, "").toLowerCase())).size !== rpcUrls.length) {
    throw new Error("V2_RPC_URLS lists the same endpoint more than once");
  }
  if (cluster === "solana-mainnet" && rpcUrls.length < 2) {
    throw new Error("Mainnet needs at least two independently operated RPC endpoints in V2_RPC_URLS");
  }
  const databaseName = (env.V2_DATABASE_NAME ?? "").trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(databaseName)) throw new Error("V2_DATABASE_NAME must name the v2 database, e.g. payblo_v2");
  const proxyToken = (env.V2_PROXY_TOKEN ?? "").trim() || null;
  if (proxyToken === null && env.NODE_ENV === "production") throw new Error("V2_PROXY_TOKEN is required in production");
  if (proxyToken !== null && proxyToken.length < 32) throw new Error("V2_PROXY_TOKEN must be at least 32 characters");
  const signingRaw = (env.V2_SIGNING_ENVIRONMENT ?? "").trim();
  if (signingRaw === "" && env.NODE_ENV === "production") throw new Error("V2_SIGNING_ENVIRONMENT is required in production");
  const signingEnvironment = signingRaw === "" ? "local" : parseSigningEnvironment(signingRaw);
  const webOrigin = parseCheckoutOrigin(env.V2_WEB_ORIGIN ?? "");
  const maxFee = BigInt(env.V2_MAX_FEE_LAMPORTS ?? "25000");
  return {
    cluster,
    rpcUrls,
    feePayerPath: (env.V2_FEE_PAYER_KEYPAIR_PATH ?? "").trim() || null,
    databaseName,
    signingEnvironment,
    config: {
      proxyToken,
      rateLimits: DEFAULT_RATE_LIMITS,
      webOrigin,
      domain: new URL(webOrigin).host,
      sponsorLimits: {
        maxFeeLamportsPerTransaction: maxFee, maxComputeUnitLimit: 40_000, maxComputeUnitPriceMicroLamports: 500_000n,
        maxSponsoredPerWalletPerHour: Number(env.V2_MAX_SPONSORED_PER_HOUR ?? "5"), maxSponsoredPerWalletPerDay: Number(env.V2_MAX_SPONSORED_PER_DAY ?? "20"),
      },
      dailyBudgetLamports: BigInt(env.V2_DAILY_BUDGET_LAMPORTS ?? "500000"),
      computeUnitLimit: 20_000,
      computeUnitPriceMicroLamports: BigInt(env.V2_COMPUTE_UNIT_PRICE ?? "100000"),
      usdPricing: { maxDeviationBps: Number(env.V2_USD_MAX_DEVIATION_BPS ?? "100"), maxObservationAgeSeconds: 600 },
      finalityGraceMs: 60_000,
    },
  };
}

/**
 * The address the API listens on.
 *
 * Inputs:
 *   env - Environment (V2_LISTEN_HOST).
 *   cluster - Configured cluster.
 *   signingEnvironment - local or hosted.
 *
 * Returns:
 *   V2_LISTEN_HOST when set; 127.0.0.1 for a local-signing mainnet engine; otherwise 0.0.0.0.
 *
 * Errors: None.
 */
export function listenHost(env: NodeJS.ProcessEnv, cluster: Cluster, signingEnvironment: SigningEnvironment): string {
  const explicit = (env.V2_LISTEN_HOST ?? "").trim();
  if (explicit !== "") return explicit;
  return cluster === "solana-mainnet" && signingEnvironment === "local" ? "127.0.0.1" : "0.0.0.0";
}

/**
 * Refuses a database other than the configured v2 database.
 *
 * Inputs:
 *   pool - Pool opened from DATABASE_URL.
 *   expected - V2_DATABASE_NAME.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If the connection opened another database. Nothing has been migrated or written.
 */
export async function assertExpectedDatabase(pool: Pool, expected: string): Promise<void> {
  const actual = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
  if (actual !== expected) {
    throw new Error(`DATABASE_URL opens database "${actual}", not "${expected}". Refusing to migrate or serve it.`);
  }
}

/**
 * Starts the v2 API and its reconciliation loop.
 *
 * Inputs: none (environment).
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - On misconfiguration, a genesis mismatch, or an unapproved migration.
 */
async function main(): Promise<void> {
  // Before anything can fail and print: every credential this process reads is redacted wherever it appears.
  registerEnvironmentSecrets(process.env);
  const { cluster, rpcUrls, feePayerPath, databaseName, signingEnvironment, config } = loadV2Config(process.env);
  const pool = createPool(process.env.DATABASE_URL ?? "");
  instrumentPool(pool);
  await assertExpectedDatabase(pool, databaseName);
  await runMigrations(pool, { mode: "gated", approved: parseMigrationApprovals(process.env.DATABASE_MIGRATIONS_APPROVED) });
  // Every call and query is timed into the active critical-path trace (trace.ts); nothing else changes.
  const rpcs = rpcUrls.map((url, index) => instrumentRpc(createKitRpc(url, `rpc-${index + 1}`)));
  for (const rpc of rpcs) {
    // Read through the per-endpoint cache, so receipt checks reuse this reading instead of asking again.
    if ((await endpointGenesis(rpc)) !== CLUSTER_PROFILES[cluster].genesisHash) {
      throw new Error(`${rpc.label} is not ${cluster}: genesis hash mismatch`);
    }
  }
  const ctx: V2Context = {
    // Reads and simulation go through bounded read-only failover; simulations only ever carry non-executable bytes,
    // and a broadcast never fails over. Finality verification reads each endpoint's own port, so endpoints stay independent.
    pool, cluster, rpc: createFailoverRpc(rpcs), verifierRpcs: rpcs,
    prices: createCoinGeckoSource(loadCoinGeckoConfig(process.env), {
      log: (event) => process.stdout.write(`${JSON.stringify({ ...event, service: "v2-coingecko" })}\n`),
    }),
    feePayer: feePayerPath === null ? null : await loadFeePayer(feePayerPath, cluster, signingEnvironment),
    config,
    now: () => new Date(),
    settlement: await loadSettlement(process.env, cluster),
    conversion: { ...DEFAULT_CONVERSION_CONFIG, enabled: (process.env.V2_CONVERSION ?? "").trim() === "enabled" },
    jupiter: (process.env.V2_CONVERSION ?? "").trim() === "enabled" ? createJupiterPort((process.env.V2_JUPITER_API_KEY ?? "").trim() || null) : null,
    lending: { ...DEFAULT_LENDING_CONFIG, enabled: (process.env.V2_LENDING ?? "").trim() === "enabled" },
    // Smart Funding (JEV advisor) only when V2_SMART_FUNDING=jev with JEV_ENABLED and a key; quoting only.
    ...(loadSmartFundingConfig(process.env).enabled ? { smartFunding: loadSmartFundingConfig(process.env) } : {}),
    lend: (process.env.V2_LENDING ?? "").trim() === "enabled" ? createJupiterLendPort((process.env.V2_JUPITER_API_KEY ?? "").trim() || null, rpcUrls[0]!) : null,
  };
  const app = Fastify({
    // Request logs carry method, URL and peer only; these paths are redacted in case headers are ever logged.
    // Errors (and their causes, which can repeat an RPC URL with its key) are serialised through redactSecrets (M6.1).
    logger: v2LoggerOptions(),
    bodyLimit: 16_384,
  });
  // Settlement observer: from the durable record of the signed bytes, each verifier is observed on its own (WebSocket
  // signatureSubscribe at finalized plus batched status polling, racing), and every report only triggers the
  // authoritative check. The 2 s loop below stays the fallback. Unresolved attempts are watched again after a restart.
  const wsUrls = (process.env.V2_RPC_WS_URLS ?? "").split(",").map((url) => url.trim()).filter((url) => url.length > 0);
  if (wsUrls.length > 0 && wsUrls.length !== rpcUrls.length) throw new Error("V2_RPC_WS_URLS must list one WebSocket URL per V2_RPC_URLS entry");
  const subscribers = (process.env.V2_SIGNATURE_SUBSCRIPTIONS ?? "").trim() === "disabled"
    ? []
    : rpcUrls.map((url, index) => createKitSignatureSubscriber(wsUrls[index] ?? webSocketUrlOf(url), `rpc-${index + 1}`));
  ctx.settlementLog = (event) => process.stdout.write(`${JSON.stringify({ level: event.event === "REQUIRES_REVIEW" ? 40 : 30, ...event })}\n`);
  ctx.finalityWatch = createFinalityWatch(ctx, { subscribers });
  void ctx.finalityWatch.recover?.().catch(() => undefined);
  // Long-polled status reads wake on committed status events (one dedicated LISTEN connection, reconnecting).
  ctx.statusNotifier = new StatusNotifier();
  listenForStatusEvents(async () => {
    const client = new PgClient({ connectionString: process.env.DATABASE_URL ?? "", connectionTimeoutMillis: 5_000 });
    await client.connect();
    return client;
  }, ctx.statusNotifier);
  // Saved remittance recipients (M6.3, M6.2.2): need V2_REMITTANCE_RECIPIENTS=sandbox, USD settlement (its Sandbox keys
  // and shared provider budget) AND V2_BENEFICIARY_ADAPTER=rapyd-sandbox-qualified, which the operator sets only after the
  // separately approved Sandbox registration qualification (evidence/m6/M6.2-SANDBOX-APPROVAL.md) has passed.
  const recipientsOn = (process.env.V2_REMITTANCE_RECIPIENTS ?? "").trim() === "sandbox" && cluster === "solana-devnet";
  const adapterQualified = (process.env.V2_BENEFICIARY_ADAPTER ?? "").trim() === "rapyd-sandbox-qualified";
  const settlementPort = ctx.settlement ?? null;
  ctx.recipients = {
    enabled: recipientsOn,
    provider: recipientsOn && adapterQualified && settlementPort !== null && settlementPort.webhookCredentials !== null
      ? createRapydBeneficiaryAdapter(settlementPort.webhookCredentials,
          settlementPort.limiter === undefined ? fetch : rateLimitedTransport(settlementPort.limiter, fetch))
      : null,
  };
  if (ctx.recipients.provider !== null) {
    // Expire sessions, surface lost submissions and send unresolved ones to review. Database only; no provider call.
    const registrations = setInterval(() => void recoverRegistrations(ctx).catch(() => undefined), 30_000);
    registrations.unref();
  }
  registerV2Routes(app, ctx);
  let reconciling = false;
  const timer = setInterval(() => {
    // Overlap guard: a slow pass is not joined by the next one.
    if (!reconciling) {
      reconciling = true;
      void reconcileOnce(ctx).catch(() => undefined).finally(() => { reconciling = false; });
    }
    void expireRequests(ctx).catch(() => undefined);
  }, 2_000);
  timer.unref();
  // Outside-transfer scanner (M6.7-C Phase 1): OPEN invoices every pass, closed ones tiered, paced, backs off on 429.
  const observedScanner = createObservedScanner(ctx);
  const scanner = setInterval(() => void observedScanner.pass().catch(() => undefined), SCAN_PASS_MS);
  scanner.unref();
  if (ctx.lending?.enabled === true) {
    // Open repayments are followed (and their recorded bytes rebroadcast while valid) even with no client polling (M6.4).
    let repaying = false;
    const repayer = setInterval(() => {
      if (repaying) return;
      repaying = true;
      void reconcileRepayments(ctx).catch(() => undefined).finally(() => { repaying = false; });
    }, 5_000);
    repayer.unref();
  }
  if (ctx.feePayer !== null) {
    // Sponsor history: read once now, then kept current (one incremental list call) so payments rarely scan.
    const warm = () => warmSponsorHistory(ctx, sponsorScanSince(ctx, periodStart(ctx.now())));
    void warm();
    setInterval(() => void warm(), 30_000).unref();
  }
  if (ctx.settlement != null) {
    // One Rapyd request budget across every instance (M6.5); V2_RAPYD_SHARED_BUDGET=off keeps the in-process window only.
    if ((process.env.V2_RAPYD_SHARED_BUDGET ?? "").trim() !== "off" && ctx.settlement.limiter !== undefined) {
      ctx.settlement.limiter.useShared(new PgSharedBudget(ctx.pool, "rapyd", "SANDBOX", `${hostname()}:${process.pid}`));
    }
    // Event-driven payout dispatch: the committed PAID status event of a finalized collection wakes the dispatcher at
    // once (P0-3). The periodic pass below is the recovery path for a lost wake-up, a restart or a refused budget, and
    // the poller for provider states; it runs in the background budget class, which leaves room for dispatch.
    const dispatcher = createPayoutDispatcher(ctx);
    ctx.payoutDispatcher = dispatcher;
    ctx.statusNotifier.onSignal((key) => dispatcher.onStatusKey(key));
    const limiter = ctx.settlement.limiter;
    const background = <T>(fn: () => Promise<T>) => (limiter === undefined ? fn() : limiter.withPriority("background", fn));
    let settling = false;
    const settler = setInterval(() => {
      if (settling) return;
      settling = true;
      // Keep the provider observation fresh while an invoice is open, then advance payouts.
      void background(() => refreshLiquidityInBackground(ctx)).catch(() => undefined)
        .then(() => background(() => settleOnce(ctx))).catch(() => undefined).finally(() => { settling = false; });
    }, 5_000);
    settler.unref();
  }
  await app.listen({ port: Number(process.env.PORT ?? "8790"), host: listenHost(process.env, cluster, signingEnvironment) });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    process.stderr.write(`v2 server failed to start: ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    process.exit(1);
  });
}
