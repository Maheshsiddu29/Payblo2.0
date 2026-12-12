# Deployment (EX06)

How the hosted testnet demo is deployed. This file describes the plan. It
does not record that a deployment exists. Provision infrastructure separately. Chain writes are gated by the execution settings below.

## Shape

| Piece | Where | Notes |
| --- | --- | --- |
| API and worker | One always-on container from `apps/api/Dockerfile` | One process serves HTTP and runs the job worker. Do not scale it down to zero: the worker and its tickers stop with it. |
| Database | Managed PostgreSQL | Migrations run automatically when the container starts. |
| Web | Vercel, root directory `apps/web` | Next.js. It calls the API only from the server. |

`/pay` and `/orders/[id]` use the Next.js server to call the API with
`PAYBLO_API_TOKEN`. The home assistant and voice requests go through the
same-origin `/api/payblo` Next.js routes. The server exchanges the customer
credential entered in the session form for an encrypted HttpOnly cookie and
forwards that customer's bearer to the API. A tab selector binds the request
to the corresponding cookie. Guest voice uses the server's bearer. Guest
voice shares its rate limit while signed-in customers have their own limits.
Only the short-lived, single-use Scribe token goes to the browser for the
direct ElevenLabs WebSocket connection. Keep response buffering disabled at
any self-hosted ingress to deliver the speech stream as it arrives.

## Settings

Use the hosting platform's secret store for API runtime and Next.js server
credentials. Reuse the existing recipient encryption key with any database
that contains encrypted recipients. Reuse the keys for the already deployed
wallets and contract roles. Copy `.env.example` only when starting a new local
configuration. Keep environment files, SQL dumps, databases, and generated
fixture evidence outside the release.

| API component | Settings |
| --- | --- |
| PostgreSQL and API auth | `DATABASE_URL`, `RECIPIENT_ENCRYPTION_KEY`, `API_TOKENS`. The key is 64 hex characters. Each `API_TOKENS` entry has the form `token:ownerId:ownerAddress`, with a token of at least 16 characters. Supply the managed database connection string with the TLS settings required by the provider. The startup role needs migration permissions. |
| JEV | `TYPESAFE_API_KEY`, `JEV_ENABLED`, `JEV_MODEL` (default `jev-latest`), `JEV_TIMEOUT_MS` (default 2000). |
| ElevenLabs | `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_ENABLED`. Set `ELEVENLABS_ENABLED=true` on the API to use hosted voice. Preflight reads the account and validates the voice ID format. |
| Ethereum mainnet FX | `FX_USDC_USD_RPC_URL`, `FX_USDC_USD_CHAIN_ID=1`, `FX_USDC_USD_FEED` for the USDC/USD aggregator. |
| BNB Chain FX | `FX_INR_USD_RPC_URL`, `FX_INR_USD_CHAIN_ID=56`, `FX_INR_USD_FEED` for the INR/USD aggregator. Supply both FX feeds with `SETTLEMENT_TOKEN_DECIMALS`. The feed references are in `.env.example`. |
| Hedera testnet observer | `CHAIN_RPC_URL`, `CHAIN_ID=296`, `VAULT_ADDRESS`, `VAULT_START_BLOCK`, `SETTLEMENT_TOKEN`, `CHAIN_CONFIRMATIONS=0`. Use `HEDERA_TESTNET_RPC_URL` for the separate Hedera treasury client. |
| Sepolia and ENS | `SEPOLIA_RPC_URL` must return chain ID 11155111. `REGISTRY_ADDRESS` must match the deployed Hedera vault. Existing Sepolia ENS agent records must bind the registered Hedera settler accounts to that registry. Supply each participating agent's `SETTLER_ALPHA_PRIVATE_KEY`, `SETTLER_BETA_PRIVATE_KEY` or `SETTLER_GAMMA_PRIVATE_KEY` for signed quotes. |
| Cashfree sandbox | `CASHFREE_MODE=sandbox`, `CASHFREE_BASE_URL=https://sandbox.cashfree.com`, `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`. A future payout run needs the existing, distinct `COORDINATOR_PRIVATE_KEY` and `ATTESTOR_PRIVATE_KEY` bound to the vault. |
| HCS testnet | `HEDERA_NETWORK=testnet`, `HCS_TOPIC_ID`, `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`. The account and topic must already exist. |
| Treasury readiness | `TREASURY_ACCOUNTS`, the two testnet RPCs above, and `TREASURY_<AGENT>_<NETWORK>_PRIVATE_KEY` for each configured policy entry. See the policy fields below. |

Set `PAYOUT_EXECUTION_ENABLED=false`, `TREASURY_EXECUTION_ENABLED=false` and
`HCS_PUBLISH_ENABLED=false` on the API host. The Docker image defaults to
those settings. Set `HOST=0.0.0.0` and the platform's `PORT` for a managed
container. The image defaults to port 3001.

Configure Vercel for Next.js with root directory `apps/web`, source files
outside the root included, Node.js 24, and
`ENABLE_EXPERIMENTAL_COREPACK=1` so the default install uses the repository's
pinned `pnpm@11.19.0`. Use `pnpm run build` and the Next.js output default.

- Server settings are `PAYBLO_API_URL` (the API's HTTPS URL),
  `PAYBLO_API_TOKEN` (one exact token from `API_TOKENS` for the intended
  customer wallet), and `PAYBLO_SETTLEMENT_ASSET` (the settlement token).
  Rotating `PAYBLO_API_TOKEN` also invalidates encrypted assistant sessions.
- Public build settings are `NEXT_PUBLIC_VAULT_ADDRESS`,
  `NEXT_PUBLIC_CHAIN_ID=296`, `NEXT_PUBLIC_CHAIN_RPC_URL` (a credential-free
  endpoint), and `NEXT_PUBLIC_EXPLORER_TX_URL` (a transaction URL prefix).
  The assistant additionally reads `NEXT_PUBLIC_SETTLEMENT_ASSET` and
  `NEXT_PUBLIC_SETTLEMENT_NETWORK`.
  Changes to public values require a new web build.

## Disclosures

- **Attestor in the same process.** For this demo the attestor key is held
  by the same API process that relays as coordinator. It is a different key
  and role, and startup refuses the same key for both, but anyone holding
  this container's secrets controls both roles. A production deployment
  moves the attestor to a separate service and key.
- **Local settlement tests.** INT01 uses one isolated Anvil chain and a
  labeled test fixture for the provider. A live payout worker requires Cashfree sandbox credentials.
- **Webhooks.** `POST /webhooks/payout` verifies Cashfree's signature and
  then only queues an independent status read. A webhook never settles an
  order by itself. The signature scheme has not been checked against the
  live sandbox yet.
- **Testnet only.** The HCS client is fixed to Hedera testnet. No mainnet
  transaction is sent.

## Release commands

Build from the workspace root after the integration and all migrations are
present in the release source.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @payblo/web build
docker build -f apps/api/Dockerfile -t payblo-api:release .
```

The following preflight takes `.env.api` from a local operator-controlled
file. In hosted execution, inject the same settings through the platform's
secret store. It reads migration status and uses external read probes (the
JEV request uses synthetic candidate data). Disabled execution switches are
expected to report `BLOCKED`, which makes the command exit 1. A newly
provisioned database can report pending migrations before API startup.

```sh
docker run --rm --env-file .env.api \
  -e PAYOUT_EXECUTION_ENABLED=false -e TREASURY_EXECUTION_ENABLED=false \
  -e HCS_PUBLISH_ENABLED=false payblo-api:release node apps/api/dist/preflight.js
```

After release approval, run the API on an always-on host with HTTPS at its
ingress and `/readyz` as the readiness probe. For a Docker host with a TLS
proxy on the same machine, run the following on that host. Startup applies
the migrations, so repeat preflight after readiness succeeds.

```sh
docker run -d --name payblo-api --restart unless-stopped --env-file .env.api \
  -e HOST=0.0.0.0 -e PORT=3001 \
  -e PAYOUT_EXECUTION_ENABLED=false -e TREASURY_EXECUTION_ENABLED=false \
  -e HCS_PUBLISH_ENABLED=false \
  -p 127.0.0.1:3001:3001 payblo-api:release
curl --fail --silent --show-error http://127.0.0.1:3001/healthz
curl --fail --silent --show-error http://127.0.0.1:3001/readyz
```

For an approved web release, link the existing Vercel project from the
workspace root with `vercel link`. Configure the settings above and use
`vercel deploy --prod`. Verify `/`, `/pay`, and `/orders/<id>` through the
published HTTPS origin.

## Rollback

- Web: promote the previous Vercel deployment.
- API: redeploy the previous image tag with the same settings. Migrations
  run forward only and there are no down migrations. Before rolling back
  across a release that added one, check that the older code still satisfies
  the newer constraints (for example, 003 and 004 tightened `jobs` and
  `chain_receipts`). If it does not, roll forward with a fix instead.
- Never drop or reset the database while an order is unsettled. The order
  projection can be rebuilt from the chain, but intents, encrypted
  recipients, quotes and provider events exist only in the database.
  Without them, a locked order cannot be paid out or reconciled and can only
  be cancelled. Use the managed database's backups.
- Keep the old vault's settings until every one of its orders is settled or
  cancelled. Funds locked there stay reconcilable only while a process still
  observes and reconciles that vault.


## Autonomous testnet treasury

Keep `TREASURY_EXECUTION_ENABLED=false` while configuring and running preflight.
The operator approves the wallet policy. The existing deterministic rules
and JEV, when enabled, select actions during each worker pass. HOLD,
SUSPEND_NEW_ORDERS and abstention create no swap. A Hedera suspension
excludes the agent from new payout assignments until a later Hedera
treasury outcome clears it.

| Network in policy | RPC setting and chain ID | Router | Signer example |
| --- | --- | --- | --- |
| `hedera` | `HEDERA_TESTNET_RPC_URL` · 296 | SaucerSwap v2 testnet | `TREASURY_ALPHA_HEDERA_PRIVATE_KEY` |
| `sepolia` | `SEPOLIA_RPC_URL` · 11155111 | Uniswap v3 Sepolia | `TREASURY_ALPHA_SEPOLIA_PRIVATE_KEY` |

1. Use a dedicated ECDSA wallet per agent and venue. Fund the wallet with
   test tokens and native gas. For Hedera, associate both HTS assets with
   its account before funding or approving allowances. For Sepolia, use
   the test ERC-20 addresses for a pool and fee tier on Sepolia. Use
   `SETTLEMENT_TOKEN` as the Hedera settlement asset. Configure the
   deployment vault, registry, Sepolia ENS bindings, and PostgreSQL.
2. Set `TREASURY_ACCOUNTS` to a JSON array. Each entry has `agent`
   (ALPHA, BETA or GAMMA), `network`, `wallet`, `settlementToken`,
   `counterToken`, plus the decimal-string fields `feeTier`,
   `targetSettlement`, `minimumReserve`, `minimumGas`, `maxSwapIn`,
   `maxDailySpend`, `maxSlippageBps`, `maxPriceImpactBps`,
   `maxMarketAgeSeconds`, and `minIntervalSeconds`.
   Token quantities are native base units. The two input sides use the same
   numeric ceilings in their respective base units. Check the economic
   size on both sides when approving the policy. Gas uses native RPC units.
   Configure a target and funding that would produce the intended candidate.
3. The wallet needs an allowance on the pinned router for the approved
   input side. Provision an allowance within the approved funding separately.
   Run `pnpm --filter @payblo/api preflight` with the worker disabled.
   Confirm both RPC chains and router code, the verified ENS identity,
   the exact route, input balance, allowance, impact bounds, and gas reserve.
   The disabled switch reports BLOCKED during this rehearsal.
4. Review the intended route without signing:

   ```sh
   pnpm --filter @payblo/api swap:testnet --venue saucerswap-hedera \
     --token-in "$HEDERA_TOKEN_IN" --token-out "$HEDERA_TOKEN_OUT" \
     --amount-in "$INPUT_UNITS" --max-amount-in "$MAX_INPUT_UNITS" \
     --fee-tier "$FEE_TIER" --max-slippage-bps "$SLIPPAGE_BPS" \
     --payer "$HEDERA_TREASURY_ADDRESS" --recipient "$HEDERA_TREASURY_ADDRESS"
   pnpm --filter @payblo/api swap:testnet --venue uniswap-sepolia \
     --token-in "$SEPOLIA_TOKEN_IN" --token-out "$SEPOLIA_TOKEN_OUT" \
     --amount-in "$INPUT_UNITS" --max-amount-in "$MAX_INPUT_UNITS" \
     --fee-tier "$FEE_TIER" --max-slippage-bps "$SLIPPAGE_BPS" \
     --payer "$SEPOLIA_TREASURY_ADDRESS" --recipient "$SEPOLIA_TREASURY_ADDRESS"
   ```

   Set each command's input, ceiling, fee tier and slippage from that chain's
   approved policy. The CLI is read-only. The production worker uses
   PostgreSQL spending limits and runs its own quote and simulation.
5. After approval, configure just the wallet policy for the venue being
   verified. Set `TREASURY_EXECUTION_ENABLED=true` and restart the API with
   its normal worker. Leave payout and HCS execution settings false for an
   isolated DEX run. The worker checks its accounts every 30 seconds.
6. Inspect `pnpm --filter @payblo/api preflight treasury-evidence` and the
   matching chain explorer. A CONFIRMED row contains verified amounts and
   actual gas. SUBMITTED and RECONCILIATION_REQUIRED keep the signed hash and
   block further sends from the wallet while receipt evidence is missing.
   Preserve the database and use the recorded hash for investigation. Set
   the switch back to false and restart after the run. Repeat with the
   independent wallet, tokens and policy on the other network.
7. Enable `HCS_PUBLISH_ENABLED` separately only after approving publication
   on the configured topic. The existing publisher reads the outbox and binds
   each confirmation to the evidence digest and chain transaction hash.

## DEMO-02 Rapyd sandbox

The API can run one sandbox payout provider at a time. An unset
`PAYOUT_PROVIDER` keeps the Cashfree path. Use `PAYOUT_PROVIDER=rapyd` only
on a dedicated sandbox or after reconciling all in-flight attempts on the
previous provider. Keep `PAYOUT_EXECUTION_ENABLED=false` during setup and
discovery. Rapyd signs requests to its fixed sandbox host with dedicated
sandbox keys. Keep those keys and the entity configuration on the server.

1. Set `RAPYD_ACCESS_KEY`, `RAPYD_SECRET_KEY`, `RAPYD_SENDER_COUNTRY` and
   `RAPYD_SENDER_CURRENCY` in the environment. Set the two entity types if the
   defaults of company sender and individual beneficiary differ. Run
   `pnpm --filter @payblo/api preflight rapyd-methods` to read the account's
   enabled bank methods for India and INR. The command uses GET only. UPI
   availability is unverified. Availability of any specific India method
   depends on the account, sender corridor and entity types.
2. Choose a returned method for `RAPYD_PAYOUT_METHOD`. Use Rapyd's required
   fields for that method, amount and corridor to create saved sandbox
   sender and beneficiary records. Set `RAPYD_SENDER_ID` and
   `RAPYD_BENEFICIARY_ID`. The API accepts
   `recipient: "rapyd:<configured beneficiary ID>"` on an authenticated
   direct intent when Rapyd execution is configured. The setting is an
   allowlist of one dedicated sandbox beneficiary. Treat saved bank details
   as immutable for that ID and register a new ID if routing details change.
   The existing UPI assistant still targets Cashfree. The Rapyd flow uses the
   API and the same commitment, signed quote and vault authorization.
3. Create a sandbox wallet with Rapyd Create Wallet, fund its configured
   sender currency with the sandbox Add Funds method, and set
   `RAPYD_WALLET_ID`. Supply any required `RAPYD_PURPOSE_CODE`,
   `RAPYD_BENEFICIARY_RELATIONSHIP` or `RAPYD_STATEMENT_DESCRIPTOR`. The
   worker rechecks current method availability, amount bounds and required
   sender and beneficiary fields before starting a payout.
4. To accept callbacks, register the exact public HTTPS /webhooks/payout URL
   in Rapyd and set `RAPYD_WEBHOOK_URL`. A valid callback signs the exact
   body and configured URL, uses its event ID for deduplication and queues a
   fresh GET. Callbacks arriving ahead of the observer are covered by the
   periodic reconciliation scan. The provider read remains authoritative.

The signed quote's INR amount is fixed in paise. Rapyd's authenticated FX
lookup supplies a sandbox spread-inclusive indication. Keep the independent
market reference for quote admission, the signed quote for the customer's
USDC and INR authorization, and the Rapyd quote for the USD provider debit.
Rapyd's prefunded USD wallet and the Hedera USDC vault carry separate
balances. The adapter checks the Rapyd USD balance independently.

Creation sets `confirm_automatically: false`. Before enabling financial
execution, approve a single merchant reference, the exact INR amount, and a
maximum USD debit, USD fee and FX move. Obtain the corridor-specific minimum
FX validity from Rapyd before setting `RAPYD_FX_PROVIDER_TTL_SECONDS`.
Cash payout expiration is a separate field. The approval also requires the
sandbox's creation and retrieval payloads to expose explicit gross and net
fees, the USD wallet debit and currency, and a usable creation timestamp.
Empty or ambiguous economics pause the attempt for reconciliation.

Migrations 010 and 011 keep the reference, request digest, payout ID,
USD terms and two side-effect fences. Recover a lost create response by exact
merchant reference followed by a GET by payout ID. Recover a lost confirm
response by that same payout ID. The worker does not repeat either POST.
Only an independently retrieved, completed payout with the complete INR
amount and the frozen USD terms authorizes release. An independently
retrieved cancellation, decline or expiry with zero paid and no payment
timestamp allows the failure path. Partial payments, unknown fees, returns
and unclear outcomes retain both reservations.

Keep deployment-owner credentials local. Any environment that enables the
separate HCS publisher must use a dedicated testnet operator account. All
`.env` files with actual values are excluded from both Docker build contexts.

- [Request signing](https://docs.rapyd.net/en/request-signatures.html) and [idempotency](https://docs.rapyd.net/en/idempotency.html)
- [Method discovery](https://docs.rapyd.net/en/list-payout-method-types.html), [required fields](https://docs.rapyd.net/en/get-payout-required-fields.html), [saved beneficiaries](https://docs.rapyd.net/en/retrieve-beneficiary.html) and [saved senders](https://docs.rapyd.net/en/retrieve-sender.html)
- [Create Wallet](https://docs.rapyd.net/en/create-wallet.html), [sandbox funding](https://docs.rapyd.net/en/add-funds-to-wallet-account.html) and [FX pricing](https://docs.rapyd.net/en/get-fx-rate.html)
- [Create Payout](https://docs.rapyd.net/en/create-payout.html), [confirm FX](https://docs.rapyd.net/en/confirm-payout-with-fx.html), [search by merchant reference](https://docs.rapyd.net/en/list-payouts.html), [Retrieve Payout](https://docs.rapyd.net/en/retrieve-payout.html) and [webhook signing](https://docs.rapyd.net/en/webhook-authentication.html)
