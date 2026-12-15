# CoinGecko market data

Payblo uses CoinGecko to connect token units to a currency people recognize and to compare routes that deliver the same merchant amount. The [market client](../apps/api/src/v2/market/coingecko.ts) sends requests from the server.

| Endpoint | How Payblo uses it |
| --- | --- |
| [GET /simple/price](https://docs.coingecko.com/reference/simple-price) | Requests USD observations by CoinGecko ID, including `solana` and `usd-coin`. SOL and USDC references support eligible balance values, costs and conversion checks. |
| [GET /simple/token_price/solana](https://docs.coingecko.com/reference/simple-token-price) | Looks up supported token references by mint when the configured asset list calls for it. A token price does not make that asset eligible at checkout. |

Both requests ask for `last_updated_at`. Payblo stores the observation and fetch times. Funding comparisons reject observations more than 120 seconds old. New USD-priced invoices have a separate default 10-minute observation limit and require USDC/USD to be within the configured band around $1.00.

## Funding cost and price protection

Payblo compares eligible quotes based on what a customer gives up for the same recipient credit. It uses reference values for the funding principal, applicable customer-paid costs and any conversion surplus the customer keeps. An eligible preference can take precedence. With complete market data, the default policy uses conservative cost and favors direct funding on cost ties.

A Jupiter conversion supplies an exact input, estimated output and protected minimum output. Payblo uses fresh CoinGecko SOL and USDC references to check whether the implied price is within policy before offering the route. The Solana transaction enforces the conversion bound.

## When a price is unavailable

Direct USDC can still be quoted if settlement and sponsorship or fee requirements allow it. The balance's indicative USD value and incomplete comparison can be omitted. New dollar-priced invoices and protected conversion options are refused if their required price evidence fails the applicable checks.

With `V2_SMART_FUNDING` unset, the deterministic policy, reference-price display, eligible quote comparison and price protection remain active in their supported flows. The optional JEV advisor is disabled in this configuration.

Price data by [CoinGecko](https://www.coingecko.com/).
