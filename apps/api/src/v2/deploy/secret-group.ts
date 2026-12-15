/**
 * Validation for the hosted v2 runtime's secret group (used by
 * scripts/northflank-v2-secrets.ts). Pure: it reads nothing and sends nothing,
 * and its errors name variables, never values.
 *
 * The group carries the devnet payment runtime and, optionally, USD bank
 * sandbox settlement. It refuses anything else: earlier-API secrets, mainnet,
 * Jupiter conversion or lending switches, unapproved migrations, and payout
 * switches the operator did not explicitly allow.
 */

export const FEE_PAYER_MOUNT_DIR = "/run/secrets/payblo-fee-payer";
export const COLLECTION_MOUNT_DIR = "/run/secrets/payblo-collection";
export const COLLECTION_BINDING_FILE = "collection-wallet.binding.json";

const BASE_ALLOWED = [
  "NODE_ENV", "PORT", "DATABASE_URL", "V2_DATABASE_NAME", "DATABASE_MIGRATIONS_APPROVED", "V2_CLUSTER", "V2_RPC_URLS",
  "V2_WEB_ORIGIN", "V2_PROXY_TOKEN", "V2_FEE_PAYER_MOUNT_DIR", "V2_DAILY_BUDGET_LAMPORTS", "V2_MAX_FEE_LAMPORTS",
  "V2_MAX_SPONSORED_PER_HOUR", "V2_MAX_SPONSORED_PER_DAY", "V2_COMPUTE_UNIT_PRICE", "V2_USD_MAX_DEVIATION_BPS",
  "COINGECKO_API_KEY", "COINGECKO_API_PLAN", "COINGECKO_REQUESTS_PER_MINUTE", "COINGECKO_DAILY_BUDGET", "JEV_ENABLED",
  "V2_SIGNING_ENVIRONMENT",
] as const;

/** USD bank sandbox settlement. Present only together with V2_USD_SETTLEMENT=sandbox. */
export const SETTLEMENT_VARIABLES = [
  "V2_USD_SETTLEMENT", "V2_RAPYD_ENVIRONMENT", "V2_USD_COLLECTION_MOUNT_DIR", "RAPYD_ACCESS_KEY", "RAPYD_SECRET_KEY",
  "V2_RAPYD_USD_SENDER_ID", "V2_RAPYD_USD_BENEFICIARY_ID", "V2_RAPYD_USD_WALLET_ID", "V2_RAPYD_WEBHOOK_URL",
  "V2_USD_MAX_OUTSTANDING_CENTS", "V2_USD_MAX_CUMULATIVE_CENTS", "V2_USD_PAYOUT_EXECUTION", "V2_USD_SANDBOX_COMPLETION",
  "V2_FIAT_HELD_COLLECTION",
] as const;

const REQUIRED = ["NODE_ENV", "DATABASE_URL", "V2_DATABASE_NAME", "V2_CLUSTER", "V2_RPC_URLS", "V2_WEB_ORIGIN", "V2_PROXY_TOKEN",
  "V2_FEE_PAYER_MOUNT_DIR", "V2_SIGNING_ENVIRONMENT"] as const;
const SETTLEMENT_REQUIRED = ["V2_RAPYD_ENVIRONMENT", "V2_USD_COLLECTION_MOUNT_DIR", "RAPYD_ACCESS_KEY", "RAPYD_SECRET_KEY",
  "V2_RAPYD_USD_SENDER_ID", "V2_RAPYD_USD_BENEFICIARY_ID", "V2_RAPYD_USD_WALLET_ID"] as const;
const ALLOWED = new Set<string>([...BASE_ALLOWED, ...SETTLEMENT_VARIABLES]);
/**
 * Migrations a hosted group may approve: the payment schema, with settlement its schema, and the checkout
 * additions (payment codes 017, latency instrumentation 018). Never lending (016), and never an unlisted file.
 */
const APPROVABLE = new Set(["014_v2_payments.sql", "015_v2_usd_settlement.sql", "017_v2_payment_codes.sql", "018_v2_latency_instrumentation.sql"]);
/** Approvals that extend the payment schema and so require 014 alongside them. */
const NEEDS_PAYMENT_SCHEMA = ["017_v2_payment_codes.sql", "018_v2_latency_instrumentation.sql"];
/**
 * The M6 schema chain (evidence/m6/MIGRATION-APPROVAL-PACKAGE.md): approvable only with --allow-m6-schema (a separate
 * owner approval), and only whole and in order, because each file builds on the one before (019 alters 016's tables).
 * Approving the schema enables nothing: V2_LENDING and the remittance switches remain outside the allowlist.
 */
export const M6_SCHEMA_CHAIN = ["016_v2_lending.sql", "019_v2_operation_integrity.sql", "020_v2_remittance_recipients.sql", "021_v2_remittance_settlement.sql"];
/**
 * The M6.2 schema chain (evidence/m6/M6.2-MIGRATION-ROLLBACK.md): operation-level payout authorization (022), beneficiary
 * registration (023), price protection (024). Approvable only with --allow-m6-2-schema, whole, and only together with the
 * whole M6 chain (023 alters 020's table; 022 guards every payout the M6 code could send). It enables no feature.
 */
export const M6_2_SCHEMA_CHAIN = ["022_v2_payout_authorizations.sql", "023_v2_beneficiary_registrations.sql", "024_v2_price_protection.sql"];
/**
 * The M6.7 schema (evidence/m6.7): wallet-based merchant sign-in (025). Approvable only with --allow-m6-7-schema and only
 * with the whole M6.2 chain (it builds on the 015 merchant tables and ships with the M6.7 image). It enables no payout.
 */
export const M6_7_SCHEMA_CHAIN = ["025_v2_merchant_wallet_access.sql"];

export type GroupOptions = {
  /** Parsed collection-wallet.binding.json, or null when none is mounted. */
  collectionBinding: unknown | null;
  /** The API's public origin, e.g. https://api.example.test; pins the webhook URL. */
  apiOrigin: string | null;
  allowPayoutExecution: boolean;
  allowSandboxCompletion: boolean;
  /** --allow-m6-schema: the owner approved migrations 016, 019, 020 and 021 together. */
  allowM6Schema?: boolean;
  /** --allow-m6-2-schema: the owner approved migrations 022, 023 and 024 together (on top of the M6 chain). */
  allowM62Schema?: boolean;
  /** --allow-m6-7-schema: the owner approved migration 025 (on top of the M6.2 chain). */
  allowM67Schema?: boolean;
  /** --allow-held-collection-test: the owner authorized V2_FIAT_HELD_COLLECTION=authorized-test (collections while payouts are paused). */
  allowHeldCollectionTest?: boolean;
};

export type GroupSummary = {
  settlement: boolean;
  approvals: string[];
  rpcCount: number;
  collectionAddress: string | null;
  webhookUrl: string | null;
  payoutExecution: boolean;
  sandboxCompletion: boolean;
};

/**
 * Parses KEY=VALUE lines.
 *
 * Inputs:
 *   text - File contents.
 *
 * Returns:
 *   The variables.
 *
 * Errors:
 *   Error - On a malformed line (its number only, never its text).
 */
export function parseEnv(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (match === null) throw new Error(`line ${index + 1} is not KEY=VALUE`);
    vars.set(match[1]!, match[2]!);
  }
  return vars;
}

/**
 * Checks a collection binding: devnet, sandbox purpose, a plausible address,
 * and no key material.
 *
 * Inputs:
 *   raw - Parsed JSON.
 *
 * Returns:
 *   The collection wallet address.
 *
 * Errors:
 *   Error - Anything else.
 */
export function checkCollectionBinding(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("collection binding must be a JSON object");
  const b = raw as Record<string, unknown>;
  if (Object.keys(b).some((key) => /secret|private|key/i.test(key))) throw new Error("collection binding must not contain key material");
  if (b.cluster !== "solana-devnet") throw new Error("collection binding must be for solana-devnet");
  if (b.purpose !== "payblo-v2-usd-settlement-collection" || b.settlementEnvironment !== "SANDBOX") {
    throw new Error("collection binding must be a SANDBOX settlement collection binding");
  }
  if (typeof b.address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.address)) throw new Error("collection binding needs a base58 address");
  return b.address;
}

/**
 * Checks the runtime variables of the hosted v2 secret group.
 *
 * Inputs:
 *   vars - Variables.
 *   options - Collection binding, API origin and the explicit payout permissions.
 *
 * Returns:
 *   A value-free summary.
 *
 * Errors:
 *   Error - Naming the first violated rule.
 */
export function checkRuntimeEnv(vars: Map<string, string>, options: GroupOptions): GroupSummary {
  const unknown = [...vars.keys()].filter((key) => !ALLOWED.has(key));
  if (unknown.length > 0) throw new Error(`not in the v2 allowlist: ${unknown.join(", ")}`);
  const missing = REQUIRED.filter((key) => (vars.get(key) ?? "") === "");
  if (missing.length > 0) throw new Error(`missing: ${missing.join(", ")}`);
  if (vars.get("V2_CLUSTER") !== "solana-devnet") throw new Error("V2_CLUSTER must be solana-devnet");
  if ((vars.get("JEV_ENABLED") ?? "false") !== "false") throw new Error("JEV_ENABLED must be false");
  if (vars.get("NODE_ENV") !== "production") throw new Error("NODE_ENV must be production");
  if (vars.get("V2_SIGNING_ENVIRONMENT") !== "hosted") throw new Error("V2_SIGNING_ENVIRONMENT must be hosted");
  if (vars.get("V2_FEE_PAYER_MOUNT_DIR") !== FEE_PAYER_MOUNT_DIR) throw new Error(`V2_FEE_PAYER_MOUNT_DIR must be ${FEE_PAYER_MOUNT_DIR}`);
  if ((vars.get("V2_PROXY_TOKEN") ?? "").length < 32) throw new Error("V2_PROXY_TOKEN must be at least 32 characters");
  let database: URL;
  try {
    database = new URL(vars.get("DATABASE_URL")!);
  } catch {
    throw new Error("DATABASE_URL is not a URL");
  }
  if (database.pathname.slice(1) !== vars.get("V2_DATABASE_NAME")) throw new Error("DATABASE_URL must open V2_DATABASE_NAME");
  if (database.searchParams.get("sslmode") !== "verify-full") throw new Error("DATABASE_URL must use sslmode=verify-full");
  if (decodeURIComponent(database.username) !== "payblo_v2") throw new Error("DATABASE_URL must log in as payblo_v2");
  const rpcCount = vars.get("V2_RPC_URLS")!.split(",").filter((url) => url.trim() !== "").length;
  if (rpcCount < 2) throw new Error("V2_RPC_URLS must list two independent endpoints");
  const approvals = (vars.get("DATABASE_MIGRATIONS_APPROVED") ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");
  const unapprovable = approvals.filter((name) => !APPROVABLE.has(name) && !(options.allowM6Schema === true && M6_SCHEMA_CHAIN.includes(name)) &&
    !(options.allowM62Schema === true && M6_2_SCHEMA_CHAIN.includes(name)) && !(options.allowM67Schema === true && M6_7_SCHEMA_CHAIN.includes(name)));
  if (unapprovable.length > 0) throw new Error(`a hosted group may not approve: ${unapprovable.join(", ")}`);
  const m6 = M6_SCHEMA_CHAIN.filter((name) => approvals.includes(name));
  if (m6.length > 0 && (m6.length !== M6_SCHEMA_CHAIN.length || !["014_v2_payments.sql", "015_v2_usd_settlement.sql", "017_v2_payment_codes.sql",
    "018_v2_latency_instrumentation.sql"].every((name) => approvals.includes(name)))) {
    throw new Error(`the M6 schema is approved whole (${M6_SCHEMA_CHAIN.join(", ")}) and only on top of 014, 015, 017 and 018`);
  }
  const m62 = M6_2_SCHEMA_CHAIN.filter((name) => approvals.includes(name));
  if (m62.length > 0 && (m62.length !== M6_2_SCHEMA_CHAIN.length || m6.length !== M6_SCHEMA_CHAIN.length)) {
    throw new Error(`the M6.2 schema is approved whole (${M6_2_SCHEMA_CHAIN.join(", ")}) and only with the whole M6 schema`);
  }
  const m67 = M6_7_SCHEMA_CHAIN.filter((name) => approvals.includes(name));
  if (m67.length > 0 && m62.length !== M6_2_SCHEMA_CHAIN.length) {
    throw new Error(`the M6.7 schema (${M6_7_SCHEMA_CHAIN.join(", ")}) is approved only with the whole M6.2 schema`);
  }
  const orphaned = NEEDS_PAYMENT_SCHEMA.filter((name) => approvals.includes(name));
  if (orphaned.length > 0 && !approvals.includes("014_v2_payments.sql")) throw new Error(`${orphaned.join(", ")} need 014_v2_payments.sql approved too`);

  const settlement = vars.has("V2_USD_SETTLEMENT");
  if (!settlement) {
    const stray = SETTLEMENT_VARIABLES.filter((key) => vars.has(key));
    if (stray.length > 0) throw new Error(`settlement variables without V2_USD_SETTLEMENT: ${stray.join(", ")}`);
    if (options.collectionBinding !== null) throw new Error("a collection binding needs V2_USD_SETTLEMENT=sandbox");
    if (approvals.includes("015_v2_usd_settlement.sql")) throw new Error("015 is approved only together with settlement");
    return { settlement, approvals, rpcCount, collectionAddress: null, webhookUrl: null, payoutExecution: false, sandboxCompletion: false };
  }

  if (vars.get("V2_USD_SETTLEMENT") !== "sandbox") throw new Error("V2_USD_SETTLEMENT may only be sandbox");
  const settlementMissing = SETTLEMENT_REQUIRED.filter((key) => (vars.get(key) ?? "") === "");
  if (settlementMissing.length > 0) throw new Error(`settlement needs: ${settlementMissing.join(", ")}`);
  if (vars.get("V2_RAPYD_ENVIRONMENT") !== "sandbox") throw new Error("V2_RAPYD_ENVIRONMENT must be sandbox");
  if (vars.get("V2_USD_COLLECTION_MOUNT_DIR") !== COLLECTION_MOUNT_DIR) throw new Error(`V2_USD_COLLECTION_MOUNT_DIR must be ${COLLECTION_MOUNT_DIR}`);
  for (const [key, prefix] of [["V2_RAPYD_USD_SENDER_ID", "sender_"], ["V2_RAPYD_USD_BENEFICIARY_ID", "beneficiary_"], ["V2_RAPYD_USD_WALLET_ID", "ewallet_"]] as const) {
    if (!new RegExp(`^${prefix}[0-9a-f]{32}$`).test(vars.get(key)!)) throw new Error(`${key} must be a Rapyd ${prefix.slice(0, -1)} id`);
  }
  if (!approvals.includes("014_v2_payments.sql") || !approvals.includes("015_v2_usd_settlement.sql")) {
    throw new Error("settlement needs DATABASE_MIGRATIONS_APPROVED to list 014 and 015");
  }
  if (options.collectionBinding === null) throw new Error("settlement needs the collection binding (--collection)");
  const collectionAddress = checkCollectionBinding(options.collectionBinding);

  const webhookUrl = (vars.get("V2_RAPYD_WEBHOOK_URL") ?? "") || null;
  if (webhookUrl !== null) {
    let url: URL;
    try {
      url = new URL(webhookUrl);
    } catch {
      throw new Error("V2_RAPYD_WEBHOOK_URL is not a URL");
    }
    if (url.protocol !== "https:" || url.pathname !== "/v2/webhooks/rapyd" || url.search !== "" || url.hash !== "" || url.username !== "" || url.port !== "") {
      throw new Error("V2_RAPYD_WEBHOOK_URL must be https://<API host>/v2/webhooks/rapyd with nothing else");
    }
    if (options.apiOrigin !== null && url.origin !== new URL(options.apiOrigin).origin) throw new Error("V2_RAPYD_WEBHOOK_URL must be on the API origin");
    if (url.href !== webhookUrl) throw new Error("V2_RAPYD_WEBHOOK_URL must be written in canonical form");
  }
  for (const [key, cap] of [["V2_USD_MAX_OUTSTANDING_CENTS", 4_500], ["V2_USD_MAX_CUMULATIVE_CENTS", 10_000]] as const) {
    const raw = vars.get(key);
    if (raw !== undefined && (!/^[1-9][0-9]{0,5}$/.test(raw) || Number(raw) > cap)) throw new Error(`${key} must be 1 to ${cap} cents`);
  }
  const payoutExecution = vars.get("V2_USD_PAYOUT_EXECUTION") === "enabled";
  const sandboxCompletion = vars.get("V2_USD_SANDBOX_COMPLETION") === "enabled";
  for (const key of ["V2_USD_PAYOUT_EXECUTION", "V2_USD_SANDBOX_COMPLETION"] as const) {
    const raw = vars.get(key);
    if (raw !== undefined && raw !== "enabled" && raw !== "") throw new Error(`${key} may only be enabled or absent`);
  }
  if (payoutExecution && !options.allowPayoutExecution) throw new Error("V2_USD_PAYOUT_EXECUTION=enabled needs --allow-payout-execution (separate owner approval)");
  if (sandboxCompletion && !options.allowSandboxCompletion) throw new Error("V2_USD_SANDBOX_COMPLETION=enabled needs --allow-sandbox-completion (separate owner approval)");
  const held = vars.get("V2_FIAT_HELD_COLLECTION");
  if (held !== undefined && held !== "" && held !== "refuse" && held !== "authorized-test") throw new Error("V2_FIAT_HELD_COLLECTION may only be refuse or authorized-test");
  if (held === "authorized-test" && !options.allowHeldCollectionTest) {
    throw new Error("V2_FIAT_HELD_COLLECTION=authorized-test needs --allow-held-collection-test (separate owner approval)");
  }
  return { settlement, approvals, rpcCount, collectionAddress, webhookUrl, payoutExecution, sandboxCompletion };
}
