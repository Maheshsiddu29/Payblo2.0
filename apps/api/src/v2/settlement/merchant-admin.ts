import { open } from "node:fs/promises";
import { createPool } from "../../db.ts";
import { assertExpectedDatabase } from "../server.ts";
import {
  ACCESS_TOKEN_DEFAULT_DAYS, createMerchant, issueMerchantAccessToken, linkMerchantWallet, registerBeneficiary, revokeMerchantAccessToken,
  revokeMerchantWalletLink,
} from "./merchant-auth.ts";
import { createRapydUsdPort } from "./rapyd-usd.ts";

/**
 * Operator tool for USD bank sandbox merchants. It is the only way to bind a
 * bank beneficiary to a merchant; no API route can.
 *
 *   node src/v2/settlement/merchant-admin.ts create-merchant --name "Corner Coffee"
 *   node src/v2/settlement/merchant-admin.ts register-beneficiary --merchant <uuid> --beneficiary beneficiary_...
 *   node src/v2/settlement/merchant-admin.ts issue-token --merchant <uuid> --out <new file> [--days 7]
 *   node src/v2/settlement/merchant-admin.ts revoke-token --token <uuid> [--reason OPERATOR|SECURITY|ROTATED]
 *   node src/v2/settlement/merchant-admin.ts link-wallet --merchant <uuid> --wallet <address> --by operator --approval "<reference>" --confirm
 *   node src/v2/settlement/merchant-admin.ts revoke-wallet-link --link <uuid> [--reason OPERATOR|SECURITY|WALLET_LOST|MERCHANT_REQUEST] --confirm
 *
 * link-wallet (M6.7) is the only way a wallet gains merchant access: the merchant then signs in with that wallet and
 * never handles an access token. Connecting a wallet in the app never creates a link.
 *
 * Environment: DATABASE_URL, V2_DATABASE_NAME; RAPYD_ACCESS_KEY and RAPYD_SECRET_KEY for register-beneficiary.
 *
 * issue-token writes the token to a new file of mode 600 and prints only its
 * id, expiry and path. The token is never printed, logged or put in a URL.
 */
async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const arg = (name: string): string | null => {
    const at = rest.indexOf(`--${name}`);
    return at === -1 ? null : rest[at + 1] ?? null;
  };
  const required = (name: string): string => {
    const value = arg(name);
    if (value === null || value.trim() === "") throw new Error(`--${name} is required`);
    return value.trim();
  };
  const pool = createPool(process.env.DATABASE_URL ?? "", 2);
  try {
    await assertExpectedDatabase(pool, (process.env.V2_DATABASE_NAME ?? "").trim());
    const now = new Date();
    switch (command) {
      case "create-merchant": {
        const id = await createMerchant(pool, required("name"), now);
        process.stdout.write(`merchant: ${id}\n`);
        break;
      }
      case "register-beneficiary": {
        const provider = createRapydUsdPort({ accessKey: (process.env.RAPYD_ACCESS_KEY ?? "").trim(), secretKey: (process.env.RAPYD_SECRET_KEY ?? "").trim() });
        const id = await registerBeneficiary(pool, provider, required("merchant"), required("beneficiary"), now);
        process.stdout.write(`beneficiary: ${id} (verified by a provider read; previous active beneficiary retired)\n`);
        break;
      }
      case "issue-token": {
        const out = required("out");
        const days = Number(arg("days") ?? ACCESS_TOKEN_DEFAULT_DAYS);
        const handle = await open(out, "wx", 0o600);
        try {
          const issued = await issueMerchantAccessToken(pool, required("merchant"), days, now);
          await handle.writeFile(`${issued.token}\n`, "utf8");
          await handle.chmod(0o600);
          process.stdout.write(`token id: ${issued.tokenId}\nexpires:  ${issued.expiresAt.toISOString()}\nwritten:  ${out} (mode 600; share it privately and delete it after use)\n`);
        } finally {
          await handle.close();
        }
        break;
      }
      case "revoke-token": {
        const reason = (arg("reason") ?? "OPERATOR") as "OPERATOR" | "SECURITY" | "ROTATED";
        if (!["OPERATOR", "SECURITY", "ROTATED"].includes(reason)) throw new Error("--reason must be OPERATOR, SECURITY or ROTATED");
        const sessions = await revokeMerchantAccessToken(pool, required("token"), reason, now);
        process.stdout.write(`revoked; sessions ended: ${sessions}\n`);
        break;
      }
      case "link-wallet": {
        if (!rest.includes("--confirm")) throw new Error("link-wallet changes who can open this merchant; add --confirm");
        const by = required("by");
        if (!/^[a-z][a-z0-9:._-]{1,63}$/.test(by)) throw new Error("--by must be a short lowercase identity such as operator");
        const id = await linkMerchantWallet(pool, required("merchant"), required("wallet"), by, required("approval"), now);
        process.stdout.write(`wallet link: ${id} (ACTIVE; the wallet can now open this merchant by signing in)\n`);
        break;
      }
      case "revoke-wallet-link": {
        if (!rest.includes("--confirm")) throw new Error("revoke-wallet-link ends merchant sessions; add --confirm");
        const reason = (arg("reason") ?? "OPERATOR") as "OPERATOR" | "SECURITY" | "WALLET_LOST" | "MERCHANT_REQUEST";
        if (!["OPERATOR", "SECURITY", "WALLET_LOST", "MERCHANT_REQUEST"].includes(reason)) throw new Error("--reason must be OPERATOR, SECURITY, WALLET_LOST or MERCHANT_REQUEST");
        const sessions = await revokeMerchantWalletLink(pool, required("link"), reason, now);
        process.stdout.write(`revoked; sessions ended: ${sessions}\n`);
        break;
      }
      default:
        throw new Error("command must be create-merchant, register-beneficiary, issue-token, revoke-token, link-wallet or revoke-wallet-link");
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`merchant admin failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
