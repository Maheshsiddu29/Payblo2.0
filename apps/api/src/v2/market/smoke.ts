import { CLUSTER_PROFILES } from "@payblo/shared/v2";
import { createCoinGeckoSource, loadCoinGeckoConfig } from "./coingecko.ts";

/**
 * Read-only CoinGecko smoke check: reads USDC and SOL reference prices and
 * the mainnet USDC token price through the production client, then prints
 * them with the client's health. Uses COINGECKO_API_KEY/COINGECKO_API_PLAN
 * when set (the key is never printed), else the public API.
 *
 * Run: node src/v2/market/smoke.ts
 */
const client = createCoinGeckoSource(loadCoinGeckoConfig(process.env));
const now = new Date();
const prices = await client.read(["usd-coin", "solana"], now);
const tokens = await client.readTokenPrices([CLUSTER_PROFILES["solana-mainnet"].settlementAssets[0]!.mint], now);
process.stdout.write(`${JSON.stringify({ prices: [...prices.values()], tokens: [...tokens.values()], health: client.health() }, null, 2)}\n`);
