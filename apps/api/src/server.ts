import { loadTreasuryAccounts, runTreasury } from "./dex/treasury.ts";
import { readTreasurySuspensions } from "./dex/treasury-ledger.ts";
import type { Pool } from "pg";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type ApiDeps, buildApp } from "./app.ts";
import { type ChainConfig, loadChainConfig, loadConfig, loadPayoutConfig, loadPersistenceConfig, payoutExecutionHeld } from "./config.ts";
import { loadJevConfig } from "./intelligence/jev.ts";
import { hederaTopicTransport, loadHcsConfig, operatorFromEnv } from "./integrations/hcs.ts";
import { createPool, parseMigrationApprovals, runMigrations } from "./db.ts";
import { createVerifiedClient } from "./dex/client.ts";
import { assertSettlementToken } from "./chain/vault.ts";
import {
  type ChainDeps,
  type PayoutDeps,
  OBSERVE_INTERVAL_MS,
  PUBLISH_INTERVAL_MS,
  RECONCILE_INTERVAL_MS,
  buildHandlers,
  enqueueObservation,
  enqueuePublish,
  enqueueReconciliationTick,
} from "./handlers.ts";
import { createCashfreeClient } from "./providers/cashfree.ts";
import { createRapydClient, type RapydWebhookConfig } from "./providers/rapyd.ts";
import { recoverOnStart, startWorker } from "./worker.ts";
import { parseAddress, type Address } from "@payblo/shared";
import type { PublicClient } from "viem";
import { loadFxConfig, readReferenceRate, type FxConfig } from "./market/fx.ts";
import { discoverAgents, loadSettlerKeys, quoteAuthorizer, sepoliaCall, type LiveAuctionDeps } from "./market/live.ts";

/**
 * Builds the market inputs for indicative quotes and the post-lock auction.
 *
 * Inputs:
 *   chain - Vault settings, or null when no vault is configured.
 *   env - FX feed settings, REGISTRY_ADDRESS and SEPOLIA_RPC_URL.
 *
 * Returns:
 *   readRate and readAgents for the API, or null without a vault. A missing setting is reported
 *   when it is used (NOT_CONFIGURED or AGENTS_UNAVAILABLE), never filled in.
 *
 * Errors:
 *   Error - If an FX setting or REGISTRY_ADDRESS is malformed.
 */
function openMarket(chain: ChainConfig | null, env: NodeJS.ProcessEnv = process.env): {
  fx: FxConfig | null;
  registry: Address | null;
  sepoliaUrl: string;
  readAgents: (now: bigint) => ReturnType<typeof discoverAgents>;
  client: () => Promise<PublicClient>;
} | null {
  if (chain === null) return null;
  const fx = loadFxConfig(env);
  const registryText = (env.REGISTRY_ADDRESS ?? "").trim();
  const registry = registryText.length === 0 ? null : parseAddress(registryText);
  const sepoliaUrl = (env.SEPOLIA_RPC_URL ?? "").trim();
  let client: Promise<PublicClient> | null = null;
  const openClient = () => {
    client ??= createVerifiedClient(chain.rpcUrl, chain.chainId);
    return client;
  };
  const call = sepoliaUrl.length === 0 ? null : sepoliaCall(sepoliaUrl);
  return {
    fx,
    registry,
    sepoliaUrl,
    client: openClient,
    readAgents: async (now) => {
      if (registry === null || call === null) throw new Error("REGISTRY_ADDRESS and SEPOLIA_RPC_URL are required to verify agents");
      return discoverAgents({ call, client: await openClient(), registry, now });
    },
  };
}

/**
 * Opens a chain client for the configured vault, or reports there is none.
 *
 * The chain id is read from the endpoint rather than trusted from
 * configuration, so an RPC URL pointing at the wrong network is refused here
 * instead of producing an orders projection built from another chain's logs.
 *
 * Inputs: none. Reads CHAIN_RPC_URL, CHAIN_ID, VAULT_ADDRESS,
 * VAULT_START_BLOCK and CHAIN_CONFIRMATIONS from the environment.
 *
 * Returns:
 *   The chain dependencies, or null when no vault is configured.
 *
 * Errors:
 *   Error - If some chain settings are present but any is missing or invalid.
 *   ProtocolError INVALID_POLICY - If the endpoint serves another chain.
 */
async function openChain(): Promise<ChainDeps | null> {
  const config = loadChainConfig();
  if (config === null) return null;
  const client = await createVerifiedClient(config.rpcUrl, config.chainId);
  await assertSettlementToken(client, config.vaultAddress, config.settlementToken);
  return { client, config };
}

/**
 * Opens the selected sandbox payout client and webhook verification settings.
 * Inputs: chainConfig - Configured vault. pool - PostgreSQL for the Rapyd submission fence.
 * Returns: Payout dependencies, or null when payout configuration is absent.
 * Errors: Error - Invalid settings, missing persistence or an unsupported chain.
 */
function openPayout(
  chainConfig: ChainConfig | null, pool: Pool | undefined,
): { payout: PayoutDeps; webhookSecret: string | null; rapydWebhook?: RapydWebhookConfig; allowedRecipient?: string } | null {
  const payoutConfig = loadPayoutConfig();
  if (payoutConfig === null) return null;
  if (chainConfig === null) {
    throw new Error(
      "Sandbox payouts need a configured vault (CHAIN_RPC_URL, CHAIN_ID, VAULT_ADDRESS, VAULT_START_BLOCK)",
    );
  }
  if (chainConfig.chainId !== 296n) {
    throw new Error("Sandbox payouts require Hedera testnet");
  }
  const coordinatorAccount = privateKeyToAccount(payoutConfig.coordinatorPrivateKey);
  const transport = http(chainConfig.rpcUrl);
  let payoutClient: PayoutDeps["payoutClient"];
  let webhookSecret: string | null = null;
  let rapydWebhook: RapydWebhookConfig | undefined;
  let allowedRecipient: string | undefined;
  if (payoutConfig.provider === "rapyd") {
    if (pool === undefined) throw new Error("Rapyd payouts require PostgreSQL");
    const rapyd = payoutConfig.rapyd;
    payoutClient = createRapydClient(rapyd, pool);
    allowedRecipient = "rapyd:" + rapyd.beneficiaryId;
    if (rapyd.webhookUrl !== undefined) {
      rapydWebhook = { url: rapyd.webhookUrl, accessKey: rapyd.accessKey, secretKey: rapyd.secretKey };
    }
  } else {
    payoutClient = createCashfreeClient(payoutConfig.cashfree, (url, init) =>
      fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }));
    webhookSecret = payoutConfig.cashfree.clientSecret;
  }
  return {
    payout: {
      walletClient: createWalletClient({ account: coordinatorAccount, transport }),
      publicClient: createPublicClient({ transport }),
      attestorPrivateKey: payoutConfig.attestorPrivateKey,
      attestorAddress: privateKeyToAccount(payoutConfig.attestorPrivateKey).address,
      payoutClient,
      chainId: chainConfig.chainId,
      vaultAddress: chainConfig.vaultAddress,
    },
    webhookSecret, rapydWebhook, allowedRecipient,
  };
}

/**
 * Opens the database, applies migrations and reports what the API may serve.
 *
 * Inputs: none. Reads DATABASE_URL and the other persistence settings from
 * the environment.
 *
 * Returns:
 *   The dependencies for the persistent routes, or null when DATABASE_URL is
 *   not set. Null means the process serves liveness and readiness only.
 *
 * Errors:
 *   Error - If DATABASE_URL is set but another required setting is missing or
 *   invalid.
 *   DatabaseError - If the database is unreachable or a migration failed.
 *   MigrationNotApprovedError - If a pending gated migration is not approved.
 */
async function openPersistence(): Promise<ApiDeps | null> {
  if ((process.env.DATABASE_URL ?? "").trim().length === 0) {
    return null;
  }

  const config = loadPersistenceConfig();
  // A deployed process applies a gated migration only after it is approved
  // by exact file name. Scratch databases in tests use local-scratch instead.
  const approved = parseMigrationApprovals(process.env.DATABASE_MIGRATIONS_APPROVED);
  const pool = createPool(config.databaseUrl);
  try {
    await runMigrations(pool, { mode: "gated", approved });
  } catch (error) {
    await pool.end();
    throw error;
  }
  return { pool, config };
}

/**
 * Binds the API, starts the worker and leaves the process running.
 *
 * The API and the worker share one process and one pool, because the deployment runs
 * a single always-on service. SIGTERM stops the worker before the server, so
 * a claimed job is not abandoned mid-flight when the platform recycles the
 * container.
 *
 * Inputs: none. Reads HOST, PORT and the persistence settings from the
 * environment.
 *
 * Returns: nothing.
 *
 * Errors:
 *   Error - If configuration is invalid, a migration failed, or the address is
 *   already in use. The process exits with status 1 after the failure is
 *   logged. The connection string is never logged.
 */
async function start(): Promise<void> {
  let app: ReturnType<typeof buildApp> | undefined;
  let pool: Pool | undefined;
  let worker: { stop: () => Promise<void> } | undefined;
  let treasuryTimer: NodeJS.Timeout | undefined;
  let treasuryPass: Promise<void> | undefined;
  let observeTimer: NodeJS.Timeout | undefined;
  let reconcileTimer: NodeJS.Timeout | undefined;
  let publishTimer: NodeJS.Timeout | undefined;

  try {
    const config = loadConfig();
    const deps = await openPersistence();
    pool = deps?.pool;

    // Read synchronously here, ahead of openChain's RPC-verified client, so
    // /readyz can report the observed vault even before that connection is
    // confirmed. openPayout is synchronous too: it only builds accounts from
    // keys already in the environment, so it carries the same reasoning.
    const chainConfig = loadChainConfig();
    const market = openMarket(chainConfig);
    const treasuryEnabled = (process.env.TREASURY_EXECUTION_ENABLED ?? "").trim() === "true";
    const treasury = treasuryEnabled ? loadTreasuryAccounts(process.env, [...(deps?.config.callersByTokenDigest.values() ?? [])].map((caller) => caller.ownerAddress)) : [];
    if (treasuryEnabled && (!deps || chainConfig?.chainId !== 296n || !market?.registry || !market.sepoliaUrl || treasury.length === 0)) {
      throw new Error("Treasury execution requires PostgreSQL, verified agent discovery and TREASURY_ACCOUNTS");
    }
    /** Applies Hedera treasury suspension to verified agent discovery. Inputs: now - Unix seconds. Returns: agents. Errors: RPC or database error. */
    const discover = async (now: bigint) => {
      if (!market) throw new Error("Market discovery is unavailable");
      const agents = await market.readAgents(now);
      if (!deps || !treasuryEnabled) return agents;
      const suspended = await readTreasurySuspensions(deps.pool);
      return agents.map((agent) => suspended.has(agent.ensNamehash)
        ? { ...agent, reasons: [...agent.reasons, "TREASURY_SUSPENDED"] } : agent);
    };
    const payoutEnabled = (process.env.PAYOUT_EXECUTION_ENABLED ?? "").trim() === "true";
    // Rapyd's rate indication does not establish timestamped all-in cost or cover an approved
    // settlement expense budget. Keep its signed auction and financial handlers disconnected.
    const rapydHeld = payoutExecutionHeld(process.env);
    const opened = payoutEnabled && !rapydHeld ? openPayout(chainConfig, deps?.pool) : null;
    // authorizeQuote is the real admission guard: the stored auction selection, a fresh identity
    // check and a fresh execution policy. Without it, assignment and payout fail closed.
    const payout: PayoutDeps | null = opened === null || deps === null || chainConfig === null
      ? opened?.payout ?? null
      : {
        ...opened.payout,
        ...(market !== null && market.registry !== null && market.sepoliaUrl !== ""
          ? {
            authorizeQuote: quoteAuthorizer({
              readRate: (now: bigint) => readReferenceRate(market.fx, now),
              pool: deps.pool,
              chainId: chainConfig.chainId,
              vaultAddress: chainConfig.vaultAddress,
              settlementToken: chainConfig.settlementToken,
              maxDailyDebitUsdc: deps.config.maxDailyDebitUsdc,
              discover,
            }),
          }
          : {}),
      };
    // Verified Cashfree available balance, when payouts are configured and the balance can be read.
    const payoutFunding = payout === null || payout.payoutClient.getBalance === undefined ? null : async () => {
      const funding = await payout.payoutClient.getBalance?.();
      return funding?.status === "VERIFIED" ? funding.availablePaise : null;
    };
    app = buildApp({
      logger: true,
      deps:
        deps === null
          ? undefined
          : {
              ...deps,
              jev: { config: loadJevConfig() },
              ...(market === null || chainConfig === null
                ? {}
                : {
                  market: {
                    readRate: (now: bigint, options?: { allowClosed?: boolean }) => readReferenceRate(market.fx, now, undefined, options),
                    readAgents: discover,
                    settlementToken: chainConfig.settlementToken,
                    ...(payoutFunding === null ? {} : { readFunding: payoutFunding }),
                  },
                }),
              chain:
                chainConfig === null
                  ? undefined
                  : { chainId: chainConfig.chainId, vaultAddress: chainConfig.vaultAddress },
              payout:
                payout === null || opened === null
                  ? undefined
                  : {
                      ...payout,
                      provider: payout.payoutClient.provider,
                      webhookSecret: opened.webhookSecret,
                      rapydWebhook: opened.rapydWebhook,
                      allowedRecipient: opened.allowedRecipient,
                    },
            },
    });

    if (deps === null) {
      app.log.warn(
        "DATABASE_URL is not set. Serving /healthz and /readyz only; POST /intents and GET /orders/:id are not registered.",
      );
    } else {
      const recovered = await recoverOnStart(deps.pool);
      app.log.info(
        { returnedToPending: recovered.returnedToPending, quarantined: recovered.quarantined },
        "Recovered jobs stranded by a previous process",
      );
      const chain = await openChain();
      if (chain === null) {
        app.log.warn(
          "No vault configured. OBSERVE_ORDER has no handler, so observation jobs will fail rather than appear to succeed.",
        );
      } else {
        app.log.info(
          {
            chainId: chain.config.chainId.toString(),
            vaultAddress: chain.config.vaultAddress,
            startBlock: chain.config.startBlock.toString(),
          },
          "Observing vault logs",
        );
      }

      const keys = loadSettlerKeys();
      const auction: LiveAuctionDeps | null =
        rapydHeld || chain === null || market === null || market.fx === null || market.registry === null || market.sepoliaUrl === "" || keys.size === 0
          ? null
          : {
            pool: deps.pool,
            client: chain.client,
            chainId: chain.config.chainId,
            vaultAddress: chain.config.vaultAddress,
            settlementToken: chain.config.settlementToken,
            registry: market.registry,
            maxDailyDebitUsdc: deps.config.maxDailyDebitUsdc,
            fx: market.fx,
            discover,
            ensCall: sepoliaCall(market.sepoliaUrl),
            signers: keys,
            jev: { config: loadJevConfig() },
            ...(payoutFunding === null ? {} : { readFunding: payoutFunding }),
          };
      if (rapydHeld) {
        app.log.info("Rapyd signed auctions and financial execution are held pending verified costs and staged approval.");
      } else if (chain !== null && auction === null) {
        app.log.warn("Signed auctions are off: FX feeds, REGISTRY_ADDRESS, SEPOLIA_RPC_URL and at least one settler key are required.");
      }
      if (payout === null && !rapydHeld) {
        app.log.warn(
          payoutEnabled
            ? "No payout provider configured. START_PAYOUT and RECONCILE_ATTEMPT have no handler, so those jobs will fail rather than appear to succeed."
            : "Payout execution is off (PAYOUT_EXECUTION_ENABLED is not true). No assignment, transaction or payout is started.",
        );
      } else if (payout !== null && payout.authorizeQuote === undefined) {
        app.log.warn("No auction admission guard (REGISTRY_ADDRESS and SEPOLIA_RPC_URL are required). Assignment and payouts fail closed.");
      } else if (payout !== null) {
        app.log.info(
          {
            vaultAddress: payout.vaultAddress,
            attestorAddress: payout.attestorAddress,
            provider: payout.payoutClient.provider,
          },
          "Relaying payouts through the configured sandbox provider",
        );
      }

      // HCS submits are Hedera transactions, so publication needs its own explicit switch.
      const hcsOperator = (process.env.HCS_PUBLISH_ENABLED ?? "").trim() === "true" ? operatorFromEnv() : null;
      const hcs = hcsOperator === null ? null : { config: loadHcsConfig(), transport: hederaTopicTransport(hcsOperator) };
      if (hcs === null) app.log.info("HCS publication is off; settlement audit events stay queued in the outbox.");
      worker = startWorker({ ...deps, handlers: buildHandlers(chain, payout, auction, hcs) }, 500, (tick) => {
        if (tick.outcome === "failed" || tick.outcome === "error") {
          app?.log.warn(tick, "Worker pass did not succeed");
        }
      });

      if (treasuryEnabled) {
        const jev = { config: loadJevConfig() };
        const liveMarket = market;
        /** Runs configured wallets without overlapping ticks. Inputs: none. Returns: nothing. Errors: reported by wallet identity. */
        const tickTreasury = () => {
          if (treasuryPass || !liveMarket) return;
          treasuryPass = Promise.all(treasury.map(async (wallet) => {
            try {
              await runTreasury(deps.pool, wallet, liveMarket.readAgents, jev);
            } catch {
              app?.log.warn({ strategy: wallet.strategy, network: wallet.network }, "Treasury pass failed; check preflight and reconciliation evidence");
            }
          })).then(() => undefined).finally(() => { treasuryPass = undefined; });
        };
        treasuryTimer = setInterval(tickTreasury, 30_000);
        treasuryTimer.unref();
        app.log.info({ wallets: treasury.length }, "Autonomous testnet treasury execution enabled");
      }

      if (chain !== null) {
        // Observation is polling: an order reaches the vault's logs after the
        // intent was created, and its later events arrive later still, so
        // nothing per-order can trigger it. The ticker only queues a job; the
        // worker runs it, and the dedupe key keeps repeats to one job per
        // interval even across a restart or a second process.
        const chainDeps = chain;
        const pollPool = deps.pool;
        observeTimer = setInterval(() => {
          void enqueueObservation(pollPool, chainDeps.config, Date.now()).catch(
            (error: unknown) => {
              app?.log.warn({ error: String(error) }, "Could not queue an observation job");
            },
          );
        }, OBSERVE_INTERVAL_MS);
        // Do not hold the process open on this timer alone.
        observeTimer.unref();
      }

      if (payout !== null) {
        // Same reasoning as the observer's ticker: nothing pushes a Cashfree
        // status change here, so a scheduler has to ask.
        const pollPool = deps.pool;
        reconcileTimer = setInterval(() => {
          void enqueueReconciliationTick(pollPool, Date.now()).catch((error: unknown) => {
            app?.log.warn({ error: String(error) }, "Could not queue a reconciliation job");
          });
        }, RECONCILE_INTERVAL_MS);
        reconcileTimer.unref();
      }

      if (hcs !== null) {
        const pollPool = deps.pool;
        publishTimer = setInterval(() => {
          void enqueuePublish(pollPool).catch((error: unknown) => {
            app?.log.warn({ error: String(error) }, "Could not queue a publish job");
          });
        }, PUBLISH_INTERVAL_MS);
        publishTimer.unref();
      }
    }

    await app.listen({ host: config.host, port: config.port });

    const shutdown = async (signal: string): Promise<void> => {
      app?.log.info({ signal }, "Shutting down");
      try {
        // Stop queueing new work before draining, so the worker is not handed
        // a fresh job while it is finishing the one it holds.
        if (treasuryTimer !== undefined) clearInterval(treasuryTimer);
        await treasuryPass;
        if (observeTimer !== undefined) clearInterval(observeTimer);
        if (reconcileTimer !== undefined) clearInterval(reconcileTimer);
        if (publishTimer !== undefined) clearInterval(publishTimer);
        await worker?.stop();
        await app?.close();
        await pool?.end();
      } catch (error) {
        app?.log.error(error);
      }
      process.exit(0);
    };

    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.once("SIGINT", () => void shutdown("SIGINT"));
  } catch (error) {
    if (app) {
      app.log.error(error);
    } else {
      console.error(error);
    }
    try {
      await worker?.stop();
      await pool?.end();
    } catch {
      // Already failing. Nothing further to recover.
    }
    process.exit(1);
  }
}

void start();
