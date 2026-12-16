# Payblo

<img src="apps/web/public/payblo/logo.svg" alt="Payblo logo" width="132">

**Spend what you hold. Pay anyone.**

[Open the Payblo Devnet demo](https://payblo-demo.vercel.app) · **Demo video pending**

Payblo lets people send USDC, pay a merchant and accept a payment from a Solana wallet. You see the recipient, the exact amount and who covers the network fee before you approve. After paying, you can follow the status and reopen the receipt in Activity.

## The problem

A customer may hold one asset while a merchant wants a predictable amount in another. Today that can mean checking prices, switching apps to convert assets, re-entering the amount and trying to prove the payment arrived. A recipient who needs local currency has a separate settlement step to track.

## What you can do

| Experience | Availability |
| --- | --- |
| Send money to a Solana wallet address | USDC on Devnet. The integrated personal flow reaches a finalized receipt in local tests. |
| Pay or accept a merchant invoice | USDC on Devnet, with a recorded 4 USDC ordinary-wallet payment. Open an invoice by link, six-digit code or QR. Physical iPhone QR acceptance for the submitted checkout still needs a retest. |
| Review a funding option and recover a receipt | See the exact USDC debit, recipient amount, network-fee coverage and available CoinGecko price context. Activity preserves submitted payments and receipts. |
| Accept a USD bank payment | Recorded Rapyd Sandbox workflow. A 2 USDC collection led to a completed $2.00 simulated payout with a reconciled $2.00 debit. Authorized merchants can start held Sandbox test collections. Payouts are paused on the public demo. |
| Send an INR bank remittance | Local integrated qualification for quote, collection, settlement tracking and refund behavior. A separate ₹100 Rapyd Sandbox payout completed with a $1.18 debit. INR execution is disabled on the public demo. |
| Pay with SOL while a merchant receives USDC | A historical script-signed mainnet transaction settled 1 USDC. The submitted app keeps conversion off by default and the hosted Devnet flow has no Jupiter route. |

## See Payblo in action

| Wallet overview · Devnet | Accept a payment · Devnet |
| --- | --- |
| <img src="docs/demo-evidence/screenshots/home.png" width="240" alt="Payblo home showing the Devnet wallet balance"> | <img src="docs/demo-evidence/screenshots/merchant-checkout.png" width="240" alt="Merchant chooses between crypto and paused fiat payments"> |

| Customer review · local test | Finalized receipt · local test |
| --- | --- |
| <img src="docs/demo-evidence/screenshots/payment-review.png" width="240" alt="Review of a 4.5 USDC test payment showing exact debit and fee coverage"> | <img src="docs/demo-evidence/screenshots/payment-receipt.png" width="240" alt="Finalized local test receipt listing amount received, amount paid and network fee"> |

The test review and receipt show checkout behavior in an earlier local browser capture. See the [evidence gallery](docs/demo-evidence/README.md) for the recorded network transactions and separate Sandbox receipts.

## How CoinGecko API is used

Payblo uses CoinGecko data to give supported holdings a USD value, check whether USDC is close enough to a dollar for new USD invoices, and compare eligible ways to fund the same payment. It calls `/simple/price` for SOL and USDC and supports `/simple/token_price/solana` for configured token mint references. Each observation carries a source timestamp so stale prices can be left out of the comparison. On the gated mainnet conversion path, Payblo checks Jupiter's implied price against fresh CoinGecko references before offering it. Jupiter supplies the transaction terms and on-chain minimum output. [CoinGecko integration](docs/COINGECKO.md)

## How Solana is used

The customer connects a Solana wallet, signs a one-time sign-in message and approves each prepared payment separately. The app checks the exact customer debit and recipient credit on Solana before issuing a finalized receipt. When sponsorship is available, Payblo covers the network fee on eligible USDC transfers. [Solana integration](docs/SOLANA.md)

## What was built during the hackathon

Payblo started as a Hedera settlement prototype with a vault and payout integrations. Those contracts and backend modules are included as project background. The separate hackathon feature is the Solana consumer payment application. Git records the earlier Hedera foundation on December 5 and the first sponsored Solana payment path and CoinGecko client on December 12, 2026. The subsequent work added merchant invoices and recovery, short codes, payment receipts, Sandbox settlement workflows and funding comparison with live market references. [Source provenance](docs/PROVENANCE.md)

## Try Payblo

1. Use a separate Phantom wallet set to **Solana Devnet**. Open **Home** in Payblo and connect it.
2. Get test USDC from the [Circle Testnet Faucet](https://faucet.circle.com/). Select **USDC** and **Solana Devnet**, paste the payer's public address and complete the challenge. A sponsored checkout can run with zero SOL.
3. With a second Devnet wallet, choose **Accept → Crypto payment** and make a small invoice. In the payer session, open its link or enter the code. Review the payment, approve in the wallet and open the receipt in **Activity**.

The judge demo runs the qualified Solana Devnet release. Use Devnet test assets. See the [user guide](docs/USER-GUIDE.md) for alternative checkout paths and Sandbox access.

## Run locally

Use Git, Node.js 22.21 or newer, pnpm 11.19.0 and PostgreSQL 16. Start with a new, disposable database named `payblo_v2`. Use a PostgreSQL role that owns it. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @payblo/shared build
createdb payblo_v2
```

Run the API in one terminal. Replace the database URL with your local connection string. The migration allowlist below is for that fresh local database. Review the [SQL files](apps/api/src/migrations) before startup.

```sh
export DATABASE_URL='postgresql://YOUR_LOCAL_ROLE@localhost:5432/payblo_v2'
export V2_DATABASE_NAME=payblo_v2
export V2_CLUSTER=solana-devnet
export V2_RPC_URLS=https://api.devnet.solana.com
export V2_WEB_ORIGIN=http://localhost:3000
export DATABASE_MIGRATIONS_APPROVED="$(find apps/api/src/migrations -name '*_v2_*.sql' -exec basename {} \; | LC_ALL=C sort | paste -sd ',' -)"
pnpm --filter @payblo/api dev:v2
```

Run the web app in a second terminal:

```sh
export PAYBLO_V2_CLUSTER=solana-devnet
export PAYBLO_V2_WEB_ORIGIN=http://localhost:3000
export PAYBLO_V2_API_ORIGIN=http://127.0.0.1:8790
pnpm dev:web
```

Open [localhost:3000](http://localhost:3000). The default local setup connects to Devnet, leaves payout and conversion switches off and starts without a sponsorship key. Bring Devnet SOL for customer-paid fees. To test sponsorship in your own environment, generate a dedicated bound Devnet fee payer with `pnpm --filter @payblo/api keygen:v2-devnet`, fund its public address with test SOL and point `V2_FEE_PAYER_KEYPAIR_PATH` at the generated local key file before restarting Core. Configuration is documented in [`.env.example`](.env.example). The API reads shell environment variables. Next.js also reads `apps/web/.env.local`.

Run `pnpm typecheck` and `pnpm test` for the TypeScript workspace. Database-backed financial checks use a separate disposable test database and `pnpm verify:financial`. See [validation](docs/VALIDATION.md) for the environments and counts. The historical Solidity tests additionally require Foundry and the pinned submodules described in [source provenance](docs/PROVENANCE.md).

## Current limitations

- Devnet tokens have no cash value. Sponsorship depends on available capacity and a valid setup.
- Rapyd Sandbox simulates bank settlement. The demo displays earlier receipts. USD collection is limited to authorized merchant Sandbox tests that keep settlement on hold. Payouts and INR execution are disabled. INR personal remittance and refunds have local integrated coverage, plus a separate INR provider demonstration.
- Jupiter conversion is implemented for gated mainnet use. Hosted conversion and lending are disabled. INR merchant settlement and tokenized stock funding are outside the available demo.
- The video link and physical iPhone acceptance evidence are pending.

## Documentation and acknowledgments

[Product](docs/PRODUCT.md) · [User guide](docs/USER-GUIDE.md) · [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Validation](docs/VALIDATION.md) · [Demo](docs/DEMO.md)

Price data by [CoinGecko](https://www.coingecko.com/). Devnet payments use Solana and Circle test USDC. Jupiter supplies conversion routes, and Rapyd Sandbox provides the simulated payout lifecycle. Payblo uses [Apache 2.0](LICENSE) for original material that has no separate license notice. [Existing file-level and third-party terms](docs/licenses/README.md) are preserved. Payblo is a [Long Tail Consumer Apps](https://superteam.fun/earn/listing/long-tail-consumer-apps-with-coingecko-data/) entry.
