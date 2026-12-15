import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COLLECTION_MOUNT_DIR, FEE_PAYER_MOUNT_DIR, checkCollectionBinding, checkRuntimeEnv, parseEnv } from "../src/v2/deploy/secret-group.ts";

/**
 * Rules for the hosted v2 secret group: the deployed devnet runtime, the
 * optional USD bank sandbox settlement, and everything they refuse.
 */
const base = (): Map<string, string> => new Map([
  ["NODE_ENV", "production"], ["PORT", "3001"],
  ["DATABASE_URL", "postgresql://payblo_v2:pw@db.example:5432/payblo_v2?sslmode=verify-full"], ["V2_DATABASE_NAME", "payblo_v2"],
  ["DATABASE_MIGRATIONS_APPROVED", "014_v2_payments.sql"], ["V2_CLUSTER", "solana-devnet"], ["V2_RPC_URLS", "https://a.example,https://b.example"],
  ["V2_WEB_ORIGIN", "https://payblo-demo.vercel.app"], ["V2_PROXY_TOKEN", "a".repeat(64)], ["V2_FEE_PAYER_MOUNT_DIR", FEE_PAYER_MOUNT_DIR],
  ["V2_SIGNING_ENVIRONMENT", "hosted"], ["JEV_ENABLED", "false"],
]);
const settlement = (): Map<string, string> => {
  const vars = base();
  vars.set("DATABASE_MIGRATIONS_APPROVED", "014_v2_payments.sql,015_v2_usd_settlement.sql");
  for (const [k, v] of [["V2_USD_SETTLEMENT", "sandbox"], ["V2_RAPYD_ENVIRONMENT", "sandbox"], ["V2_USD_COLLECTION_MOUNT_DIR", COLLECTION_MOUNT_DIR],
    ["RAPYD_ACCESS_KEY", "rak_x"], ["RAPYD_SECRET_KEY", "rsk_x"], ["V2_RAPYD_USD_SENDER_ID", `sender_${"1".repeat(32)}`],
    ["V2_RAPYD_USD_BENEFICIARY_ID", `beneficiary_${"2".repeat(32)}`], ["V2_RAPYD_USD_WALLET_ID", `ewallet_${"3".repeat(32)}`],
    ["V2_RAPYD_WEBHOOK_URL", "https://api.example.test/v2/webhooks/rapyd"]] as const) vars.set(k, v);
  return vars;
};
const binding = { cluster: "solana-devnet", address: "9UBWPrZYVCqdsKY41bcd3bi87gcGyLipVYQxLPkJi1DV", purpose: "payblo-v2-usd-settlement-collection",
  settlementEnvironment: "SANDBOX", createdAt: "2026-12-13T02:00:53.837Z" };
const opts = (o: Partial<Parameters<typeof checkRuntimeEnv>[1]> = {}) => ({ collectionBinding: binding as unknown, apiOrigin: "https://api.example.test",
  allowPayoutExecution: false, allowSandboxCompletion: false, ...o });
const without = (vars: Map<string, string>, key: string) => { const copy = new Map(vars); copy.delete(key); return copy; };
const withVar = (vars: Map<string, string>, key: string, value: string) => new Map(vars).set(key, value);

describe("hosted v2 secret group", () => {
  it("accepts the deployed devnet runtime unchanged and refuses settlement leftovers in it", () => {
    const summary = checkRuntimeEnv(base(), opts({ collectionBinding: null }));
    assert.deepEqual([summary.settlement, summary.approvals], [false, ["014_v2_payments.sql"]]);
    assert.throws(() => checkRuntimeEnv(withVar(base(), "RAPYD_ACCESS_KEY", "x"), opts({ collectionBinding: null })), /without V2_USD_SETTLEMENT/);
    assert.throws(() => checkRuntimeEnv(base(), opts()), /needs V2_USD_SETTLEMENT/);
    assert.throws(() => checkRuntimeEnv(withVar(base(), "DATABASE_MIGRATIONS_APPROVED", "014_v2_payments.sql,015_v2_usd_settlement.sql"), opts({ collectionBinding: null })), /only together with settlement/);
  });

  it("accepts USD bank sandbox settlement with both payout switches off", () => {
    const summary = checkRuntimeEnv(settlement(), opts());
    assert.equal(summary.settlement, true);
    assert.equal(summary.collectionAddress, binding.address);
    assert.deepEqual([summary.payoutExecution, summary.sandboxCompletion], [false, false]);
    assert.equal(checkRuntimeEnv(without(settlement(), "V2_RAPYD_WEBHOOK_URL"), opts()).webhookUrl, null);
  });

  it("keeps conversion, lending, mainnet and later migrations out of the hosted group", () => {
    for (const key of ["V2_CONVERSION", "V2_LENDING", "V2_JUPITER_API_KEY", "V2_MAINNET_ENABLED", "V2_USD_COLLECTION_BINDING_PATH", "RAPYD_BENEFICIARY_ID"]) {
      assert.throws(() => checkRuntimeEnv(withVar(settlement(), key, "enabled"), opts()), /not in the v2 allowlist/, key);
    }
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", "014_v2_payments.sql,015_v2_usd_settlement.sql,016_v2_lending.sql"), opts()), /may not approve: 016/);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "V2_CLUSTER", "solana-mainnet"), opts()), /solana-devnet/);
  });

  it("approves the checkout additions 017 and 018, only with 014, and still never 016 or an unlisted file", () => {
    const all = "014_v2_payments.sql,015_v2_usd_settlement.sql,017_v2_payment_codes.sql,018_v2_latency_instrumentation.sql";
    assert.deepEqual(checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", all), opts()).approvals,
      ["014_v2_payments.sql", "015_v2_usd_settlement.sql", "017_v2_payment_codes.sql", "018_v2_latency_instrumentation.sql"]);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${all},016_v2_lending.sql`), opts()), /may not approve: 016/);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${all},019_v2_future.sql`), opts()), /may not approve: 019/);
    assert.throws(() => checkRuntimeEnv(withVar(base(), "DATABASE_MIGRATIONS_APPROVED", "017_v2_payment_codes.sql"), opts({ collectionBinding: null })), /need 014_v2_payments.sql/);
  });

  it("refuses incomplete or unsafe settlement configuration", () => {
    const bad: Record<string, [Map<string, string>, ReturnType<typeof opts>]> = {
      noBinding: [settlement(), opts({ collectionBinding: null })],
      only014: [withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", "014_v2_payments.sql"), opts()],
      production: [withVar(settlement(), "V2_RAPYD_ENVIRONMENT", "production"), opts()],
      otherMode: [withVar(settlement(), "V2_USD_SETTLEMENT", "live"), opts()],
      wrongMount: [withVar(settlement(), "V2_USD_COLLECTION_MOUNT_DIR", "/tmp/x"), opts()],
      badSender: [withVar(settlement(), "V2_RAPYD_USD_SENDER_ID", "sender_x"), opts()],
      walletAsBeneficiary: [withVar(settlement(), "V2_RAPYD_USD_BENEFICIARY_ID", `ewallet_${"3".repeat(32)}`), opts()],
      noKeys: [without(settlement(), "RAPYD_SECRET_KEY"), opts()],
      webhookElsewhere: [withVar(settlement(), "V2_RAPYD_WEBHOOK_URL", "https://payblo-demo.vercel.app/v2/webhooks/rapyd"), opts()],
      webhookQuery: [withVar(settlement(), "V2_RAPYD_WEBHOOK_URL", "https://api.example.test/v2/webhooks/rapyd?x=1"), opts()],
      webhookHttp: [withVar(settlement(), "V2_RAPYD_WEBHOOK_URL", "http://api.example.test/v2/webhooks/rapyd"), opts()],
      webhookSlash: [withVar(settlement(), "V2_RAPYD_WEBHOOK_URL", "https://api.example.test/v2/webhooks/rapyd/"), opts()],
      limitAboveCap: [withVar(settlement(), "V2_USD_MAX_OUTSTANDING_CENTS", "4501"), opts()],
      cumulativeAboveCap: [withVar(settlement(), "V2_USD_MAX_CUMULATIVE_CENTS", "10001"), opts()],
      switchTypo: [withVar(settlement(), "V2_USD_PAYOUT_EXECUTION", "true"), opts()],
    };
    for (const [name, [vars, o]] of Object.entries(bad)) assert.throws(() => checkRuntimeEnv(vars, o), Error, name);
  });

  it("enables a payout switch only with its explicit permission", () => {
    const execution = withVar(settlement(), "V2_USD_PAYOUT_EXECUTION", "enabled");
    assert.throws(() => checkRuntimeEnv(execution, opts()), /--allow-payout-execution/);
    assert.equal(checkRuntimeEnv(execution, opts({ allowPayoutExecution: true })).payoutExecution, true);
    const completion = withVar(settlement(), "V2_USD_SANDBOX_COMPLETION", "enabled");
    assert.throws(() => checkRuntimeEnv(completion, opts({ allowPayoutExecution: true })), /--allow-sandbox-completion/);
  });

  it("accepts only a devnet SANDBOX collection binding without key material", () => {
    assert.equal(checkCollectionBinding(binding), binding.address);
    assert.throws(() => checkCollectionBinding({ ...binding, secretKey: [1, 2] }), /key material/);
    assert.throws(() => checkCollectionBinding({ ...binding, cluster: "solana-mainnet" }), /devnet/);
    assert.throws(() => checkCollectionBinding({ ...binding, settlementEnvironment: "PRODUCTION" }), /SANDBOX/);
    assert.throws(() => checkCollectionBinding({ ...binding, address: "0OIl" }), /address/);
  });

  it("parses KEY=VALUE files without echoing values", () => {
    assert.deepEqual([...parseEnv("# c\nA=1\n\nB=x=y\n")], [["A", "1"], ["B", "x=y"]]);
    assert.throws(() => parseEnv("A=1\nsecret value\n"), (e: Error) => e.message === "line 2 is not KEY=VALUE");
  });
  it("approves the M6 schema chain only with --allow-m6-schema, whole and on top of 014/015/017/018, and still enables no feature", () => {
    const prior = "014_v2_payments.sql,015_v2_usd_settlement.sql,017_v2_payment_codes.sql,018_v2_latency_instrumentation.sql";
    const chain = "016_v2_lending.sql,019_v2_operation_integrity.sql,020_v2_remittance_recipients.sql,021_v2_remittance_settlement.sql";
    const vars = withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${chain}`);
    assert.throws(() => checkRuntimeEnv(vars, opts()), /may not approve: 016/, "never without the flag");
    assert.equal(checkRuntimeEnv(vars, opts({ allowM6Schema: true })).approvals.length, 8);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},016_v2_lending.sql,019_v2_operation_integrity.sql`), opts({ allowM6Schema: true })),
      /approved whole/);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `014_v2_payments.sql,015_v2_usd_settlement.sql,${chain}`), opts({ allowM6Schema: true })),
      /only on top of 014, 015, 017 and 018/);
    for (const key of ["V2_LENDING", "V2_REMITTANCE_PAYOUTS", "V2_REMITTANCE_RECIPIENTS"]) {
      assert.throws(() => checkRuntimeEnv(withVar(vars, key, key === "V2_LENDING" ? "enabled" : "sandbox"), opts({ allowM6Schema: true })), /not in the v2 allowlist/, key);
    }
  });
  it("approves the M6.2 schema (022, 023, 024) only with --allow-m6-2-schema, whole, and only with the whole M6 schema", () => {
    const prior = "014_v2_payments.sql,015_v2_usd_settlement.sql,017_v2_payment_codes.sql,018_v2_latency_instrumentation.sql";
    const m6 = "016_v2_lending.sql,019_v2_operation_integrity.sql,020_v2_remittance_recipients.sql,021_v2_remittance_settlement.sql";
    const m62 = "022_v2_payout_authorizations.sql,023_v2_beneficiary_registrations.sql,024_v2_price_protection.sql";
    const vars = withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${m6},${m62}`);
    assert.throws(() => checkRuntimeEnv(vars, opts({ allowM6Schema: true })), /may not approve: 022/, "never without its own flag");
    assert.equal(checkRuntimeEnv(vars, opts({ allowM6Schema: true, allowM62Schema: true })).approvals.length, 11);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${m6},022_v2_payout_authorizations.sql`),
      opts({ allowM6Schema: true, allowM62Schema: true })), /approved whole/);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${m62}`), opts({ allowM62Schema: true })), /may not approve: 0|approved whole/);
    for (const key of ["V2_BENEFICIARY_ADAPTER", "V2_REMITTANCE_RECIPIENTS"]) {
      assert.throws(() => checkRuntimeEnv(withVar(vars, key, key === "V2_BENEFICIARY_ADAPTER" ? "rapyd-sandbox-qualified" : "sandbox"), opts({ allowM6Schema: true, allowM62Schema: true })),
        /not in the v2 allowlist/, key);
    }
  });
  it("M6.7: approves 025 only with --allow-m6-7-schema and the whole M6.2 schema; a held-collection test needs its own flag", () => {
    const prior = "014_v2_payments.sql,015_v2_usd_settlement.sql,017_v2_payment_codes.sql,018_v2_latency_instrumentation.sql";
    const m6 = "016_v2_lending.sql,019_v2_operation_integrity.sql,020_v2_remittance_recipients.sql,021_v2_remittance_settlement.sql";
    const m62 = "022_v2_payout_authorizations.sql,023_v2_beneficiary_registrations.sql,024_v2_price_protection.sql";
    const all = withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${m6},${m62},025_v2_merchant_wallet_access.sql`);
    assert.throws(() => checkRuntimeEnv(all, opts({ allowM6Schema: true, allowM62Schema: true })), /may not approve: 025/, "never without its own flag");
    assert.equal(checkRuntimeEnv(all, opts({ allowM6Schema: true, allowM62Schema: true, allowM67Schema: true })).approvals.length, 12);
    assert.throws(() => checkRuntimeEnv(withVar(settlement(), "DATABASE_MIGRATIONS_APPROVED", `${prior},${m6},025_v2_merchant_wallet_access.sql`),
      opts({ allowM6Schema: true, allowM67Schema: true })), /only with the whole M6.2 schema/);
    const flags = opts({ allowM6Schema: true, allowM62Schema: true, allowM67Schema: true });
    assert.doesNotThrow(() => checkRuntimeEnv(withVar(all, "V2_FIAT_HELD_COLLECTION", "refuse"), flags));
    assert.throws(() => checkRuntimeEnv(withVar(all, "V2_FIAT_HELD_COLLECTION", "authorized-test"), flags), /--allow-held-collection-test/);
    assert.doesNotThrow(() => checkRuntimeEnv(withVar(all, "V2_FIAT_HELD_COLLECTION", "authorized-test"), { ...flags, allowHeldCollectionTest: true }));
    assert.throws(() => checkRuntimeEnv(withVar(all, "V2_FIAT_HELD_COLLECTION", "on"), { ...flags, allowHeldCollectionTest: true }), /refuse or authorized-test/);
  });
});
