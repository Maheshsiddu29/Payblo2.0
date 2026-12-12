import { checkTreasury, loadTreasuryAccounts } from "./dex/treasury.ts";
import { pathToFileURL } from "node:url";
import { createPublicClient, formatUnits, http, parseAbi, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, parseAddress, parseBytes32 } from "@payblo/shared";
import { loadChainConfig, loadPersistenceConfig } from "./config.ts";
import { checkSchemaCurrent, createPool } from "./db.ts";
import { createVerifiedClient, readTokenFacts } from "./dex/client.ts";
import { UNISWAP_SEPOLIA } from "./dex/uniswap.ts";
import { SAUCERSWAP_TESTNET } from "./dex/saucerswap.ts";
import { readSettlerBond } from "./chain/vault.ts";
import { loadFxConfig, readReferenceRate, FxUnavailableError } from "./market/fx.ts";
import { STRATEGIES, discoverAgents, loadSettlerKeys, sepoliaCall } from "./market/live.ts";
import { CASHFREE_SANDBOX_BALANCE_HOST, createCashfreeClient } from "./providers/cashfree.ts";
import { discoverRapydMethods, loadRapydConfig } from "./providers/rapyd.ts";
import { askJev, buildModelRequest, fetchJevTransport, loadJevConfig } from "./intelligence/jev.ts";
import { HcsError, loadHcsConfig, operatorFromEnv } from "./integrations/hcs.ts";
import { checkCredentials, loadElevenLabsConfig } from "./voice/elevenlabs.ts";

/** Hedera testnet mirror node, for read-only topic and account checks. */
const MIRROR = "https://testnet.mirrornode.hedera.com";
const VAULT_VIEWS = parseAbi([
  "function settlementToken() view returns (address)",
  "function registry() view returns (address)",
  "function coordinator() view returns (address)",
  "function attestor() view returns (address)",
]);
const REGISTRY_VIEWS = parseAbi(["function vault() view returns (address)", "function bondToken() view returns (address)"]);

export type Status = "VERIFIED" | "MISSING" | "INVALID" | "BLOCKED";
export type Check = { area: string; item: string; status: Status; detail: string };

/**
 * Runs every read-only deployment check and reports each item.
 *
 * Nothing here signs, sends a transaction, runs a migration, starts a transfer or publishes to HCS.
 * External reads are view calls, the mirror node, Cashfree authorize, balance and status GETs, and
 * one JEV classification request and one ElevenLabs account read. No secret value is included in any detail.
 *
 * Inputs:
 *   env - Process environment.
 *
 * Returns:
 *   One entry per configuration item, VERIFIED, MISSING, INVALID or BLOCKED.
 *
 * Errors: None. Every failure becomes a status.
 */
export async function runPreflight(env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (area: string, item: string, status: Status, detail: string) => checks.push({ area, item, status, detail });
  const missing = (...names: string[]) => names.filter((name) => (env[name] ?? "").trim() === "");

  // PostgreSQL and migrations: the schema check reads schema_migrations only.
  if (missing("DATABASE_URL").length > 0) {
    add("database", "DATABASE_URL", "MISSING", "not set");
  } else {
    try {
      loadPersistenceConfig(env);
      add("database", "API settings", "VERIFIED", "RECIPIENT_ENCRYPTION_KEY, API_TOKENS and limits parse");
    } catch (error) {
      add("database", "API settings", "INVALID", safe(error));
    }
    const pool = createPool(env.DATABASE_URL ?? "", 1);
    try {
      const schema = await checkSchemaCurrent(pool);
      add("database", "migrations", schema.ready ? "VERIFIED" : "INVALID",
        schema.ready ? "all migrations applied" : `pending: ${schema.pendingMigrations.join(", ")}`);
    } catch (error) {
      add("database", "connection", "BLOCKED", safe(error));
    } finally {
      await pool.end();
    }
  }

  // Hedera testnet, vault, registry, token and roles.
  let chain: PublicClient | null = null;
  let vault: Address | null = null;
  let registry: Address | null = null;
  const chainMissing = missing("CHAIN_RPC_URL", "CHAIN_ID", "VAULT_ADDRESS", "VAULT_START_BLOCK", "SETTLEMENT_TOKEN");
  if (chainMissing.length > 0) {
    add("hedera", "vault settings", "MISSING", chainMissing.join(", "));
  } else if (!/^0*296$/.test(env.CHAIN_ID?.trim() ?? "")) {
    add("hedera", "CHAIN_ID", "INVALID", "must be 296 for Hedera testnet");
  } else {
    try {
      const config = loadChainConfig(env);
      if (config === null) throw new Error("vault settings are empty");
      chain = await createVerifiedClient(config.rpcUrl, config.chainId);
      add("hedera", "RPC", "VERIFIED", `chain ${config.chainId}, block ${(await chain.getBlockNumber()).toString(10)}`);
      vault = config.vaultAddress;
      const code = await chain.getCode({ address: vault });
      if (code === undefined || code === "0x") {
        add("hedera", "VAULT_ADDRESS", "INVALID", "no contract code");
      } else {
        const [token, vaultRegistry] = await Promise.all([
          chain.readContract({ address: vault, abi: VAULT_VIEWS, functionName: "settlementToken" }),
          chain.readContract({ address: vault, abi: VAULT_VIEWS, functionName: "registry" }),
        ]);
        add("hedera", "VAULT_ADDRESS", "VERIFIED", `contract present, registry ${parseAddress(vaultRegistry)}`);
        add("hedera", "SETTLEMENT_TOKEN", parseAddress(token) === config.settlementToken ? "VERIFIED" : "INVALID",
          `vault reports ${parseAddress(token)}`);
        registry = parseAddress(vaultRegistry);
      }
    } catch (error) {
      add("hedera", "RPC", "BLOCKED", safe(error));
    }
  }

  if (chain !== null && vault !== null) {
    const configured = (env.REGISTRY_ADDRESS ?? "").trim();
    if (configured === "") add("hedera", "REGISTRY_ADDRESS", "MISSING", registry === null ? "not set" : `vault uses ${registry}`);
    else if (registry !== null && parseAddress(configured) !== registry) add("hedera", "REGISTRY_ADDRESS", "INVALID", `vault uses ${registry}`);
    else if (registry !== null) {
      try {
        const [registryVault, bondToken] = await Promise.all([
          chain.readContract({ address: registry, abi: REGISTRY_VIEWS, functionName: "vault" }),
          chain.readContract({ address: registry, abi: REGISTRY_VIEWS, functionName: "bondToken" }),
        ]);
        add("hedera", "REGISTRY_ADDRESS", parseAddress(registryVault) === vault ? "VERIFIED" : "INVALID",
          `registry vault ${parseAddress(registryVault)}, bond token ${parseAddress(bondToken)}`);
      } catch (error) {
        add("hedera", "REGISTRY_ADDRESS", "BLOCKED", safe(error));
      }
    }

    const decimalsText = (env.SETTLEMENT_TOKEN_DECIMALS ?? "").trim();
    try {
      const facts = await readTokenFacts(chain, parseAddress(env.SETTLEMENT_TOKEN ?? ""));
      add("hedera", "SETTLEMENT_TOKEN_DECIMALS", decimalsText === "" ? "MISSING" : Number(decimalsText) === facts.decimals ? "VERIFIED" : "INVALID",
        `token ${facts.symbol} reports ${facts.decimals} decimals`);
    } catch (error) {
      add("hedera", "SETTLEMENT_TOKEN_DECIMALS", "BLOCKED", `token decimals could not be read: ${safe(error)}`);
    }

    for (const [role, keyName] of [["coordinator", "COORDINATOR_PRIVATE_KEY"], ["attestor", "ATTESTOR_PRIVATE_KEY"]] as const) {
      const key = (env[keyName] ?? "").trim();
      if (key === "") {
        add("roles", keyName, "MISSING", "not set");
        continue;
      }
      try {
        const account = parseAddress(privateKeyToAccount(key as `0x${string}`).address);
        const onChain = parseAddress(await chain.readContract({ address: vault, abi: VAULT_VIEWS, functionName: role }));
        const balance = await chain.getBalance({ address: account });
        add("roles", keyName, account === onChain ? "VERIFIED" : "INVALID",
          `key address ${account}, vault ${role} ${onChain}, testnet HBAR balance ${formatUnits(balance, 18)}`);
        if (role === "coordinator" && balance === 0n) add("roles", "coordinator gas", "INVALID", "the coordinator has no testnet HBAR for relays");
      } catch (error) {
        add("roles", keyName, "INVALID", safe(error));
      }
    }
    if ((env.COORDINATOR_PRIVATE_KEY ?? "").trim() !== "" &&
        (env.COORDINATOR_PRIVATE_KEY ?? "").trim().toLowerCase() === (env.ATTESTOR_PRIVATE_KEY ?? "").trim().toLowerCase()) {
      add("roles", "distinct roles", "INVALID", "coordinator and attestor keys are the same");
    }
  }

  if (chain === null || vault === null) {
    for (const keyName of ["COORDINATOR_PRIVATE_KEY", "ATTESTOR_PRIVATE_KEY"]) {
      add("roles", keyName, (env[keyName] ?? "").trim() === "" ? "MISSING" : "BLOCKED",
        (env[keyName] ?? "").trim() === "" ? "not set" : "vault not readable, so the role cannot be compared");
    }
  }

  // Settler accounts, bonds and registration.
  let keys = new Map<string, `0x${string}`>();
  try {
    keys = loadSettlerKeys(env);
  } catch (error) {
    add("settlers", "SETTLER_*_PRIVATE_KEY", "INVALID", safe(error));
  }
  for (const strategy of STRATEGIES) {
    const key = keys.get(strategy.id);
    if (key === undefined) {
      add("settlers", `SETTLER_${strategy.id}_PRIVATE_KEY`, "MISSING", "not set; this agent cannot sign quotes");
      continue;
    }
    const account = parseAddress(privateKeyToAccount(key).address);
    if (chain === null || registry === null) {
      add("settlers", strategy.id, "BLOCKED", `account ${account}; registry not readable`);
      continue;
    }
    try {
      const bond = await readSettlerBond(chain, registry, account);
      const ok = bond.registered && bond.active && bond.availableBondUsdc > 0n;
      add("settlers", strategy.id, ok ? "VERIFIED" : "INVALID",
        `account ${account}, registered ${bond.registered}, active ${bond.active}, total bond ${bond.totalBondUsdc}, available ${bond.availableBondUsdc} native units`);
    } catch (error) {
      add("settlers", strategy.id, "BLOCKED", safe(error));
    }
  }

  // ENS identity bindings through the existing gate.
  const sepolia = (env.SEPOLIA_RPC_URL ?? "").trim();
  if (sepolia === "") {
    add("ens", "SEPOLIA_RPC_URL", "MISSING", "identity gate cannot run");
  } else if (chain === null || registry === null) {
    add("ens", "identity bindings", "BLOCKED", "registry not readable");
  } else {
    try {
      const agents = await discoverAgents({ call: sepoliaCall(sepolia), client: chain, registry, now: nowSeconds() });
      for (const agent of agents) {
        const key = keys.get(agent.strategy.id);
        const keyAccount = key === undefined ? null : parseAddress(privateKeyToAccount(key).address);
        const matches = keyAccount === null || keyAccount === agent.account;
        add("ens", agent.strategy.ensName, agent.reasons.length === 0 && matches ? "VERIFIED" : "INVALID",
          agent.reasons.length > 0 ? agent.reasons.join(", ")
            : matches ? `bound to ${agent.account}` : `bound to ${agent.account}, but the configured key signs as ${keyAccount}`);
      }
    } catch (error) {
      add("ens", "identity bindings", "BLOCKED", safe(error));
    }
  }

  // Chainlink feeds, freshness and the forex window.
  try {
    const fx = loadFxConfig(env);
    if (fx === null) {
      add("fx", "FX feeds", "MISSING", "FX_* and SETTLEMENT_TOKEN_DECIMALS not set");
    } else {
      const now = nowSeconds();
      const rate = await readReferenceRate(fx, now, undefined, { allowClosed: true });
      for (const value of [rate.usdcUsd, rate.inrUsd]) {
        add("fx", value.description, "VERIFIED",
          `chain ${value.chainId}, ${value.feed}, answer ${value.answer} (${value.decimals} decimals), updated ${iso(value.updatedAt)}, ${now - value.updatedAt}s old`);
      }
      add("fx", "forex window", rate.market === "OPEN" ? "VERIFIED" : "BLOCKED",
        rate.market === "OPEN" ? "open; payments can be authorized" : "closed until Sunday 18:00 New York time; payments cannot be authorized");
    }
  } catch (error) {
    add("fx", error instanceof FxUnavailableError ? error.reason : "FX feeds",
      error instanceof FxUnavailableError && error.reason === "STALE" ? "BLOCKED" : "INVALID",
      error instanceof FxUnavailableError && error.lastUpdatedAt !== null ? `${safe(error)}; last update ${iso(error.lastUpdatedAt)}` : safe(error));
  }

  if (env.PAYOUT_PROVIDER?.trim() === "rapyd") {
    try {
      const rapyd = loadRapydConfig(env);
      const methods = await discoverRapydMethods(env, fetch);
      add("rapyd", "INR bank corridor", methods.includes(rapyd.method) ? "VERIFIED" : "BLOCKED",
        methods.includes(rapyd.method) ? "configured bank method is available" : "configured bank method was not discovered");
      add("rapyd", "single-payout FX approval", rapyd.fxApproval === null ? "BLOCKED" : "VERIFIED",
        rapyd.fxApproval === null ? "exact merchant reference, spend limits and corridor validity are required"
          : "an exact reference and limits are configured; pre-confirmation economics require provider verification");
    } catch (error) {
      add("rapyd", "sandbox configuration and discovery", "BLOCKED", safe(error));
    }
  } else {
    // Cashfree sandbox: credentials, authorize response shape and available balance.
    const cashfreeMissing = missing("CASHFREE_MODE", "CASHFREE_BASE_URL", "CASHFREE_CLIENT_ID", "CASHFREE_CLIENT_SECRET");
    const cashfreeUrl = env.CASHFREE_BASE_URL?.trim();
    const cashfreeMode = env.CASHFREE_MODE?.trim();
    if (cashfreeUrl && cashfreeUrl !== "https://sandbox.cashfree.com") {
      add("cashfree", "CASHFREE_BASE_URL", "INVALID", "must be https://sandbox.cashfree.com");
    } else if (cashfreeMode && cashfreeMode !== "sandbox") {
      add("cashfree", "CASHFREE_MODE", "INVALID", "must be sandbox");
    } else if (cashfreeMissing.length > 0) {
      add("cashfree", "credentials", "MISSING", cashfreeMissing.join(", "));
    } else {
      const id = (env.CASHFREE_CLIENT_ID ?? "").trim();
      const secret = (env.CASHFREE_CLIENT_SECRET ?? "").trim();
      try {
        const authorized = await fetch(`${CASHFREE_SANDBOX_BALANCE_HOST}/payout/v1/authorize`, {
          method: "POST", headers: { "X-Client-Id": id, "X-Client-Secret": secret }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        const body = await authorized.json() as unknown;
        const shape = schemaOf(body);
        const hasToken = typeof (body as { data?: { token?: unknown } })?.data?.token === "string";
        add("cashfree", "authorize response", authorized.status === 200 && hasToken ? "VERIFIED" : authorized.status === 200 ? "INVALID" : "BLOCKED",
          `HTTP ${authorized.status}, shape ${shape}${hasToken ? "" : "; data.token is absent, so balance stays unverified"}`);
      } catch (error) {
        add("cashfree", "authorize response", "BLOCKED", safe(error));
      }
      const client = createCashfreeClient({ baseUrl: "https://sandbox.cashfree.com", clientId: id, clientSecret: secret },
        (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }));
      const funding = await client.getBalance?.();
      add("cashfree", "available balance", funding?.status === "VERIFIED" ? "VERIFIED" : "BLOCKED",
        funding?.status === "VERIFIED"
          ? `sandbox available ₹${formatUnits(funding.availablePaise, 2)}, ledger ₹${formatUnits(funding.ledgerPaise, 2)}`
          : `unverified: ${funding?.status === "UNVERIFIED" ? funding.reason : "no balance reader"}`);
      try {
        // A status read for a transfer id that was never created proves the v2 credentials without moving money.
        const probe = await fetch("https://sandbox.cashfree.com/payout/transfers?transfer_id=pb_preflight_never_created", {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { "x-api-version": "2024-01-01", "X-Client-Id": id, "X-Client-Secret": secret },
        });
        add("cashfree", "v2 transfer credentials", probe.status === 401 || probe.status === 403 ? "INVALID" : probe.status === 404 || probe.status === 400 ? "VERIFIED" : "BLOCKED",
          `status read for an unused transfer id returned HTTP ${probe.status}`);
      } catch (error) {
        add("cashfree", "v2 transfer credentials", "BLOCKED", safe(error));
      }
    }
  }
  add("payout", "PAYOUT_EXECUTION_ENABLED", env.PAYOUT_EXECUTION_ENABLED === "true" ? "VERIFIED" : "BLOCKED",
    env.PAYOUT_EXECUTION_ENABLED === "true" ? "payout handlers will register" : "off; set to true only for the approved run");

  // JEV: one classification request over two synthetic candidates. No payment data is sent.
  try {
    const jev = loadJevConfig(env);
    if (!jev.apiKey) add("jev", "TYPESAFE_API_KEY", "MISSING", "JEV falls back to deterministic selection");
    else {
      const candidate = { amountInrPaise: 1n, principalUsdc: 1n, feeUsdc: 0n, quoteResponseLatencyMs: null, trustedFailureBps: 500n, observedSamples: 0n, availableCollateralUsdc: 1n, reportedFiatLiquidityPaise: 1n, quoteAgeSeconds: 0n };
      const request = buildModelRequest(jev.model, "BALANCED", [{ ...candidate, localId: "c1", candidateId: "preflight-1" }, { ...candidate, localId: "c2", candidateId: "preflight-2" }]);
      const result = await askJev(jev, request.body, fetchJevTransport, ["c1", "c2"]);
      add("jev", "TYPESAFE_API_KEY", result.ok ? "VERIFIED" : result.reason === "UNAUTHORIZED" ? "INVALID" : "BLOCKED",
        result.ok ? `model ${result.returnedModel}, ${result.latencyMs} ms` : result.reason);
      add("jev", "JEV_ENABLED", jev.enabled ? "VERIFIED" : "BLOCKED", jev.enabled ? "enabled" : "set JEV_ENABLED=true to use JEV");
    }
  } catch (error) {
    add("jev", "settings", "INVALID", safe(error));
  }

  // Check the voice credential with a GET. No Scribe token or speech is created.
  try {
    const voice = loadElevenLabsConfig(env);
    add("elevenlabs", "ELEVENLABS_VOICE_ID", voice.voiceId === null ? "MISSING" : "VERIFIED",
      voice.voiceId === null ? "required for speech" : "format accepted");
    if (voice.apiKey === null) {
      add("elevenlabs", "ELEVENLABS_API_KEY", "MISSING", "not set");
    } else {
      const result = await checkCredentials(voice, fetch);
      add("elevenlabs", "ELEVENLABS_API_KEY", result.accepted ? "VERIFIED" : result.code === "INVALID_CREDENTIALS" ? "INVALID" : "BLOCKED",
        result.code);
    }
  } catch (error) {
    add("elevenlabs", "ELEVENLABS_VOICE_ID", "INVALID", safe(error));
  }

  // HCS topic and operator, read through the mirror node.
  if (missing("HCS_TOPIC_ID", "HEDERA_NETWORK").length > 0) {
    add("hcs", "topic", "MISSING", missing("HCS_TOPIC_ID", "HEDERA_NETWORK").join(", "));
  } else {
    try {
      const config = loadHcsConfig(env);
      if (config.network !== "testnet") throw new Error("HEDERA_NETWORK must be testnet for deployment preflight");
      const topic = await mirror(`/api/v1/topics/${config.topicId}`) as { deleted?: boolean; submit_key?: unknown } | null;
      add("hcs", "HCS_TOPIC_ID", topic !== null && topic.deleted !== true ? "VERIFIED" : "INVALID",
        topic === null ? "topic not found on testnet mirror node" : `topic exists on ${config.network}${topic.submit_key ? ", submit key set" : ""}`);
      const operator = operatorFromEnv(env);
      if (operator === null) add("hcs", "HEDERA_OPERATOR_ID/KEY", "MISSING", "not set");
      else {
        const account = await mirror(`/api/v1/accounts/${operator.accountId}`) as { balance?: { balance?: number } } | null;
        add("hcs", "HEDERA_OPERATOR_ID", account === null ? "INVALID" : "VERIFIED",
          account === null ? "account not found" : `testnet balance ${((account.balance?.balance ?? 0) / 1e8).toString()} HBAR`);
      }
    } catch (error) {
      add("hcs", "topic", "INVALID", error instanceof HcsError ? error.message : safe(error));
    }
  }
  add("hcs", "HCS_PUBLISH_ENABLED", env.HCS_PUBLISH_ENABLED === "true" ? "VERIFIED" : "BLOCKED",
    env.HCS_PUBLISH_ENABLED === "true" ? "publication will run" : "off; audit events stay queued");

  // Treasury venue contracts and the exact directions approved by the operator.
  for (const [venue, urlName, chainId, contracts] of [
    ["uniswap (Sepolia)", "SEPOLIA_RPC_URL", 11_155_111n, [UNISWAP_SEPOLIA.quoterV2, UNISWAP_SEPOLIA.swapRouter02, UNISWAP_SEPOLIA.factory]],
    ["saucerswap (Hedera testnet)", "HEDERA_TESTNET_RPC_URL", 296n, [SAUCERSWAP_TESTNET.quoterV2, SAUCERSWAP_TESTNET.swapRouter]],
  ] as const) {
    const url = (env[urlName] ?? "").trim();
    if (url === "") add("treasury", `${venue} ${urlName}`, "MISSING", "not set");
    else try {
      const client = await createVerifiedClient(url, chainId);
      const codes = await Promise.all(contracts.map((address) => client.getCode({ address })));
      add("treasury", `${venue} contracts`, codes.every((code) => code !== undefined && code !== "0x") ? "VERIFIED" : "INVALID",
        `quoter and router code ${codes.every((code) => code !== undefined && code !== "0x") ? "present" : "missing"}`);
    } catch (error) {
      add("treasury", `${venue} ${urlName}`, "BLOCKED", safe(error));
    }
  }
  const enabled = env.TREASURY_EXECUTION_ENABLED?.trim() === "true";
  add("treasury", "execution switch", enabled ? "VERIFIED" : "BLOCKED", enabled ? "enabled" : "disabled");
  try {
    const accounts = loadTreasuryAccounts(env);
    if (!accounts.length) add("treasury", "operator policy", "MISSING", "TREASURY_ACCOUNTS is empty");
    for (const config of accounts) {
      const item = `${config.strategy} ${config.network}`;
      const policy = config.policy;
      add("treasury", `${item} signer and policy`, "VERIFIED",
        `${config.scope.wallet}; per swap ${policy.maxSwapIn}; per UTC day ${policy.maxDailySpend}; slippage ${policy.maxSlippageBps} bps; impact ${policy.maxPriceImpactBps} bps; gas reserve ${policy.minimumGas}`);
      try {
        const result = await checkTreasury(config);
        for (const route of result.routes) add("treasury", `${item} route`, route.funded ? "VERIFIED" : "BLOCKED",
          `${route.tokenIn} -> ${route.tokenOut}; input ${route.amountIn}; quote ${route.expectedOut ?? "unavailable"}; balance ${route.balance}; allowance ${route.allowance}; native gas balance ${result.gas}; impact ${route.priceImpactBps === null ? "unavailable" : `${route.priceImpactBps} bps`}`);
      } catch {
        add("treasury", `${item} routes`, "BLOCKED", "RPC, route, gas estimate, or token reads failed");
      }
    }
  } catch {
    add("treasury", "operator policy", "INVALID", "Signer configuration or policy bounds did not validate");
  }
  return checks;
}

/**
 * Collects the evidence for one order and labels each item by network, provider and confirmation.
 *
 * Inputs:
 *   env - Process environment with DATABASE_URL and, for gas costs, CHAIN_RPC_URL and CHAIN_ID.
 *   orderId - Order to report.
 *
 * Returns:
 *   A plain object. Amounts are decimal strings in the stated unit; unknown costs are UNVERIFIED.
 *
 * Errors:
 *   Error - If DATABASE_URL is not set or the order id is malformed.
 */
export async function collectEvidence(env: NodeJS.ProcessEnv, orderId: string): Promise<Record<string, unknown>> {
  const id = parseBytes32(orderId);
  if ((env.DATABASE_URL ?? "").trim() === "") throw new Error("DATABASE_URL is not set");
  const pool = createPool(env.DATABASE_URL ?? "", 1);
  try {
    const one = async (sql: string) => (await pool.query(sql, [id])).rows;
    const order = (await one(`SELECT chain_id::text AS chain_id, vault_address, state, attempt::text AS attempt, settler_address, provider_status FROM orders WHERE order_id = $1`))[0];
    const decisions = await one(`SELECT attempt_number::text AS attempt, selection_mode, live_admission, execution_status, assignment_tx_hash, selected_ens_name, selected_quote_digest FROM decisions WHERE order_id = $1 ORDER BY attempt_number`);
    const quotes = await one(`SELECT attempt_number::text AS attempt, settler_address, principal_usdc::text AS principal, fee_usdc::text AS fee, amount_inr_paise::text AS inr_paise FROM quotes WHERE order_id = $1`);
    const providerEvents = await one(`SELECT e.provider, e.provider_status, e.service_charge_paise::text AS charge_paise, e.service_tax_paise::text AS tax_paise, e.received_at
      FROM provider_events e JOIN attempts a ON a.provider_ref_hash = e.provider_ref_hash WHERE a.order_id = $1 ORDER BY e.received_at`);
    const outcomes = await one(`SELECT attempt_number::text AS attempt, status, tx_hash, terminal_seconds::text AS terminal_seconds, debit_usdc::text AS debit FROM attempt_outcomes WHERE order_id = $1`);
    const hcs = await one(`SELECT receipt_id, state, published_ref, payload->>'eventType' AS event_type FROM outbox WHERE payload->>'orderId' = $1`);
    let client: PublicClient | null = null;
    if ((env.CHAIN_RPC_URL ?? "").trim() !== "") client = createPublicClient({ transport: http(env.CHAIN_RPC_URL) });
    const gas = async (hash: string | null) => {
      if (hash === null || client === null) return "UNVERIFIED";
      try {
        const receipt = await client.getTransactionReceipt({ hash: hash as `0x${string}` });
        return `${formatUnits(receipt.gasUsed * receipt.effectiveGasPrice, 18)} testnet HBAR (${receipt.status})`;
      } catch {
        return "UNVERIFIED";
      }
    };
    return {
      network: order?.chain_id === "296" ? "HEDERA_TESTNET (296): test tokens, no real money" : order ? `chain ${order.chain_id}` : "NO_ORDER",
      order: order ?? null,
      assignments: await Promise.all(decisions.map(async (row) => ({
        ...row,
        confirmation: row.execution_status === "EXECUTED" ? "CONFIRMED (observed QuoteAssigned)" : row.execution_status === "NOT_EXECUTED" ? "NOT_STARTED" : `PENDING (${row.execution_status})`,
        assignmentGas: await gas(row.assignment_tx_hash),
      }))),
      quotes: quotes.map((row) => ({ ...row, agentFee: `${row.fee} native settlement-token units (signed quote)` })),
      payout: providerEvents.map((row) => ({
        ...row,
        environment: row.provider === "cashfree" ? "CASHFREE_SANDBOX: simulated payout, no real money"
          : row.provider === "rapyd" ? "RAPYD_SANDBOX: simulated payout, no real money" : row.provider,
        providerCost: row.charge_paise === null ? "UNVERIFIED (not reported)" : `charge ${row.charge_paise} paise, tax ${row.tax_paise ?? "UNVERIFIED"} paise (sandbox-reported)`,
        confirmation: row.provider_status === "SUCCESS" || row.provider_status === "FINAL_FAILURE" ? "TERMINAL" : "PENDING",
      })),
      settlement: await Promise.all(outcomes.map(async (row) => ({
        ...row,
        confirmation: "CONFIRMED (observed vault event, block time)",
        terminalAt: iso(BigInt(row.terminal_seconds)),
        settlementGas: await gas(row.tx_hash),
      }))),
      hcs: hcs.map((row) => ({ ...row, confirmation: row.state === "PUBLISHED" ? "PUBLISHED (HCS consensus)" : `PENDING (${row.state})` })),
      operatingCosts: "Relay gas above is testnet HBAR. HCS fees, Cashfree account fees and infrastructure costs are not recorded here and are UNVERIFIED.",
    };
  } finally {
    await pool.end();
  }
}

/**
 * Describes a JSON value's shape with field names and types only, never values.
 *
 * Inputs:
 *   value - Parsed JSON.
 *
 * Returns:
 *   A compact shape such as {status:string,data:{token:string}}.
 *
 * Errors: None.
 */
function schemaOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null || typeof value !== "object") return value === null ? "null" : typeof value;
  return `{${Object.entries(value).map(([key, child]) => `${key}:${schemaOf(child)}`).join(",")}}`;
}

/**
 * Reads one Hedera testnet mirror node resource.
 *
 * Inputs:
 *   path - API path.
 *
 * Returns:
 *   Parsed JSON, or null for 404.
 *
 * Errors:
 *   Error - For other HTTP failures.
 */
async function mirror(path: string): Promise<unknown> {
  const response = await fetch(`${MIRROR}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`mirror node returned HTTP ${response.status}`);
  return response.json();
}

/**
 * Reduces an error to a message without URLs, which may carry API keys.
 *
 * Inputs:
 *   error - Anything thrown.
 *
 * Returns:
 *   A short message.
 *
 * Errors: None.
 */
function safe(error: unknown): string {
  const text = error instanceof Error ? (error as { shortMessage?: string }).shortMessage ?? error.message : String(error);
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").split("\n")[0]?.slice(0, 200) ?? "error";
}

/**
 * Current Unix time in seconds.
 *
 * Inputs: none.
 *
 * Returns:
 *   Seconds.
 *
 * Errors: None.
 */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/**
 * Formats Unix seconds as an ISO time.
 *
 * Inputs:
 *   seconds - Unix seconds.
 *
 * Returns:
 *   ISO-8601 UTC string.
 *
 * Errors: None.
 */
function iso(seconds: bigint): string {
  return new Date(Number(seconds) * 1000).toISOString();
}

/**
 * Lists the treasury ledger and its recorded evidence without contacting a signer.
 * Inputs: env - DATABASE_URL of the treasury worker.
 * Returns: The 30 most recent action records, including unresolved transaction hashes.
 * Errors: DatabaseError - The ledger could not be read.
 */
async function collectTreasuryEvidence(env: NodeJS.ProcessEnv) {
  const pool = createPool(env.DATABASE_URL ?? "", 1);
  try {
    return (await pool.query(
      `SELECT action_id, decision_id, agent_id, chain_id::text, venue, wallet, action, reason, status,
              tx_hash, token_in, token_out, amount_in::text, evidence, created_at, confirmed_at
         FROM treasury_actions ORDER BY created_at DESC, action_id LIMIT 30`,
    )).rows;
  } finally {
    await pool.end();
  }
}

/**
 * Prints the preflight table, or the evidence for one order.
 *
 * Inputs: none. Reads argv for preflight, order evidence, or treasury evidence.
 *
 * Returns: nothing. Exit code 1 when any item is not VERIFIED.
 *
 * Errors: None. Failures are printed.
 */
async function main(): Promise<void> {
  if (process.argv[2] === "rapyd-methods") {
    try {
      const methods = await discoverRapydMethods(process.env);
      console.log(JSON.stringify({ country: "IN", currency: "INR", category: "bank", methods }, null, 2));
      if (methods.length === 0) process.exitCode = 1;
    } catch (error) {
      console.error(safe(error));
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === "evidence") {
    console.log(JSON.stringify(await collectEvidence(process.env, process.argv[3] ?? ""), null, 2));
    return;
  }
  if (process.argv[2] === "treasury-evidence") {
    console.log(JSON.stringify(await collectTreasuryEvidence(process.env), null, 2));
    return;
  }
  const checks = await runPreflight();
  for (const check of checks) console.log(`${check.status.padEnd(8)} ${check.area.padEnd(9)} ${check.item}: ${check.detail}`);
  const counts = checks.reduce<Record<string, number>>((all, check) => ({ ...all, [check.status]: (all[check.status] ?? 0) + 1 }), {});
  console.log(JSON.stringify(counts));
  if (checks.some((check) => check.status !== "VERIFIED")) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
