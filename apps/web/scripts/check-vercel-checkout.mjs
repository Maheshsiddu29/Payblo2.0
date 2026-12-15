const CHECKOUT_SETTINGS = ["PAYBLO_V2_WEB_ORIGIN", "PAYBLO_V2_API_ORIGIN", "PAYBLO_V2_PROXY_TOKEN", "PAYBLO_V2_CLUSTER"];
const BACKEND_SETTINGS = ["DATABASE_URL", "V2_PROXY_TOKEN", "V2_FEE_PAYER_KEYPAIR_PATH", "RAPYD_ACCESS_KEY", "RAPYD_SECRET_KEY"];

/**
 * Checks that hosted checkout is configured only in its intended Vercel environment.
 * Inputs:
 *   env - Build environment. Values are never printed.
 *
 * Returns:
 *   List of configuration errors.
 *
 * Errors:
 *   None.
 */
function checkoutErrors(env) {
  const errors = [];
  if (env.VERCEL !== "1" || !["production", "preview"].includes(env.VERCEL_ENV)) {
    return ["Expose Vercel system variables and select Production or Preview."];
  }
  if (Object.keys(env).some((name) => /^NEXT_PUBLIC_(?:PAYBLO_V2_|V2_)/.test(name))) {
    errors.push("Remove public v2 settings. Checkout configuration belongs on the server.");
  }
  for (const name of BACKEND_SETTINGS) {
    if (env[name]) errors.push(`Remove ${name} from the frontend environment.`);
  }
  if (env.PAYBLO_V2_CLIENT_IP_SOURCE !== undefined) {
    errors.push("Leave PAYBLO_V2_CLIENT_IP_SOURCE unset to use Vercel's ingress.");
  }
  if (env.VERCEL_ENV === "preview") {
    if (CHECKOUT_SETTINGS.some((name) => env[name])) {
      errors.push("Preview checkout is disabled. Remove all four PAYBLO_V2 checkout settings from Preview.");
    }
    return errors;
  }
  for (const name of ["PAYBLO_V2_WEB_ORIGIN", "PAYBLO_V2_API_ORIGIN"]) {
    const url = URL.parse(env[name] ?? "");
    if (!url || url.protocol !== "https:" || url.origin !== env[name]) {
      errors.push(`${name} must be a canonical HTTPS origin with no trailing slash.`);
    }
  }
  if (env.PAYBLO_V2_API_ORIGIN && env.PAYBLO_V2_WEB_ORIGIN === env.PAYBLO_V2_API_ORIGIN) {
    errors.push("The checkout and API must use distinct origins.");
  }
  if ((env.PAYBLO_V2_PROXY_TOKEN?.trim().length ?? 0) < 32) {
    errors.push("Set the server-only PAYBLO_V2_PROXY_TOKEN to match the API token.");
  }
  if (!["solana-devnet", "solana-mainnet"].includes(env.PAYBLO_V2_CLUSTER)) {
    errors.push("Set PAYBLO_V2_CLUSTER to the configured API cluster.");
  }
  return errors;
}

const errors = checkoutErrors(process.env);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
