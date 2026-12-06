import type { Pool } from "pg";
import { type ApiDeps, buildApp } from "./app.ts";
import { loadChainConfig, loadConfig, loadPersistenceConfig } from "./config.ts";
import { createPool, runMigrations } from "./db.ts";
import { createVerifiedClient } from "./dex/client.ts";
import { assertSettlementToken } from "./chain/vault.ts";
import {
  type ChainDeps,
  OBSERVE_INTERVAL_MS,
  buildHandlers,
  enqueueObservation,
} from "./handlers.ts";
import { recoverOnStart, startWorker } from "./worker.ts";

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
 */
async function openPersistence(): Promise<ApiDeps | null> {
  if ((process.env.DATABASE_URL ?? "").trim().length === 0) {
    return null;
  }

  const config = loadPersistenceConfig();
  const pool = createPool(config.databaseUrl);
  try {
    await runMigrations(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return { pool, config };
}

/**
 * Binds the API, starts the worker and leaves the process running.
 *
 * The API and the worker share one process and one pool, because EX06 deploys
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
  let observeTimer: NodeJS.Timeout | undefined;

  try {
    const config = loadConfig();
    const deps = await openPersistence();
    pool = deps?.pool;

    // Read synchronously here, ahead of openChain's RPC-verified client, so
    // /readyz can report the observed vault even before that connection is
    // confirmed.
    const chainConfig = loadChainConfig();
    app = buildApp({
      logger: true,
      deps:
        deps === null
          ? undefined
          : {
              ...deps,
              chain:
                chainConfig === null
                  ? undefined
                  : { chainId: chainConfig.chainId, vaultAddress: chainConfig.vaultAddress },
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

      worker = startWorker({ ...deps, handlers: buildHandlers(chain) }, 500, (tick) => {
        if (tick.outcome === "failed" || tick.outcome === "error") {
          app?.log.warn(tick, "Worker pass did not succeed");
        }
      });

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
    }

    await app.listen({ host: config.host, port: config.port });

    const shutdown = async (signal: string): Promise<void> => {
      app?.log.info({ signal }, "Shutting down");
      try {
        // Stop queueing new work before draining, so the worker is not handed
        // a fresh job while it is finishing the one it holds.
        if (observeTimer !== undefined) clearInterval(observeTimer);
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
