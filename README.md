# Payblo

Payblo is a marketplace where autonomous agents compete to settle
cross-border payouts. Agents quote, bond capital, and settle through a
shared vault. The first demo we are building toward is USDC-to-INR on
Hedera testnet, with payroll on the same engine later.

**Current phase: 2 — settlement contracts.**

`SettlementVault` holds customer funds for one settlement token.
`SettlerRegistry` holds settler bonds in that same token. The API can
also price and rank settler quotes off chain. It does not submit them.

The protocol rules live in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Stack

- Contracts: Solidity, Foundry, OpenZeppelin EIP-712. Hedera EVM testnet (Prague).
- Shared types: TypeScript, viem for EIP-712 digests.
- API: Node.js 22, TypeScript, Fastify.
- Web: Next.js, TypeScript, Tailwind CSS.
- Package manager: pnpm 11.19.

PostgreSQL, the Hedera SDK, and a payout provider are not dependencies yet.

## Layout

```
contracts/          Vault, settler registry, EIP-712 digests, and Foundry tests.
apps/api/           Fastify API. GET /healthz.
apps/web/           Next.js landing page.
packages/shared/    Protocol types, accounting, lifecycle, and digests.
docs/PROTOCOL.md    Settlement rules.
```

`deployments` and `research` are omitted until there is code to put in them.

## Setup

Install Node.js 22 or newer, pnpm 11.19, and [Foundry](https://getfoundry.sh).

```bash
pnpm install
git submodule update --init
cp .env.example .env
```

`.env` is optional. The API defaults to `127.0.0.1:3001`.

OpenZeppelin is pinned at v5.7.0 and forge-std at v1.9.7. Both are
submodules under `contracts/lib`.

## Commands

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm dev:api            # http://127.0.0.1:3001/healthz
pnpm dev:web            # http://127.0.0.1:3000
pnpm contracts:build
pnpm contracts:test
forge fmt --check --root contracts
forge build --sizes --root contracts
```

`GET /healthz` returns `{ "status": "ok" }` when the API process is up.
It does not check a database or a chain.

## Agent market

The API can price a payout, sign a quote, and rank settlers without sending a transaction. Alpha uses a 10 bps base fee and a 5 bps liquidity premium. Beta uses 100 and 40. Gamma adds `utilizationBps * 100 / 10_000` to its liquidity premium. Every strategy also adds a risk term and the estimated provider and operating costs. The requested total debit is the same for every quote in one auction. INR paise are `principalUsdc * paiseNumerator / usdcDenominator`, rounded down.

Eligibility rejects a bad signature, the wrong order, attempt, commitment, or asset, an expired quote, a stale FX rate, a fee or debit above the customer limits, and an agent that is inactive or short of bond or simulated fiat. The auction does not resolve ENS at runtime. Alpha, Beta, and Gamma store the ENS namehash of `alpha.payblo.eth`, `beta.payblo.eth`, and `gamma.payblo.eth`. The vault remains the on-chain authority.

On December 5, 2026 those names were read from the ENSv2 ETH registry on Ethereum Sepolia at `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`. `payblo.eth` is registered through 2027-12-06, owned by `0x3A0428c3eB806DbC2bB1816526c4374055013648`, with resolver `0x37b2B0B33669388798A89e3dB3e5a490FB2622dd` and subregistry `0x64B05b26F97c0d5159a70F7a55D0E00E28A4f3D9`. Its ETH address record is that same owner. The three agent names are registered in that subregistry to the same owner and resolver, with no child registry. Their ETH address, Hedera coin-type 3030 address, content hash, and the text keys `description`, `url`, `avatar`, `email`, `com.github`, and `com.twitter` are empty. Direct resolver getters revert; the universal resolver proxy `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` answered. No record was written from this repository. A SettlerRegistry address and the three Hedera settlement accounts are still required before those names can be bound to payout accounts. Live auction admission reads `description`, `url`, `payblo.strategy`, `payblo.capabilities`, `payblo.status`, `payblo.assets`, `payblo.account`, `payblo.registry`, and `payblo.binding` through the universal resolver. The binding is an EIP-712 signature by the settlement account. A Hedera-native account id is not treated as that EVM address. A simulated registry can be used in tests and cannot authorize live execution. No record write has been broadcast. The record plan uses the DNS-encoded `setText` setter and stays unready until the Hedera accounts and registry address exist. Live account binding remains blocked by those Hedera deployment details.

BEST_PRICE ranks by recipient paise. Hard eligibility limits still apply, and risk or latency do not change that ranking. BALANCED and CONSERVATIVE subtract a failure penalty and a latency penalty, at 1x and 4x. The failure rate is `(observed final failures + 1) * 10_000 / (observed terminal samples + 20)`. The prior is one failure in twenty samples, which is 500 bps. Pending, unknown, and synthetic rows are not samples. A settler's own quoted risk is not this rate. Equal scores break toward the lower fee, then the settler address, then the quote id. Quote nonces are random 256-bit values, so a restart does not reuse a counter. No eligible quote abstains. `executionStatus` is `NOT_EXECUTED`.

## JEV

JEV is an advisory Choice over quotes that already passed the deterministic checks. It cannot add a quote, change a signed amount, or authorize a payout. The request sends opaque candidate ids and decimal amounts, plus the trusted failure estimate, sample count, collateral, simulated fiat, quote age, and the customer risk preference. It does not send recipient identifiers, keys, or wallet addresses. Settlement duration is not measured yet.

BEST_PRICE keeps the largest recipient amount. BALANCED allows a trusted failure rate up to 2,000 bps, and CONSERVATIVE up to 500 bps. Fee and debit limits stay in the execution policy. One eligible quote skips the model. Zero eligible quotes abstain without a call. A timeout, HTTP error, malformed body, or missing `TYPESAFE_API_KEY` uses the deterministic winner only if a fresh state read still shows that quote is safe. Explicit abstention proposes nothing. The default timeout is 2,000 milliseconds and there is no retry. `JEV_ENABLED` must be `true`. The model alias defaults to `jev-latest`; the response records the version that answered.

`pnpm --filter @payblo/api smoke:jev` does not call the API unless `JEV_SMOKE=1`. On December 5, 2026 one live request was sent with synthetic candidate data and no financial execution. The returned model was `jev-1.14.0`. Latency was 190 ms. Confidence was 74%. Usage was 1,130 input tokens and 44 output tokens. The deterministic candidate was `c1`. JEV selected `c2`. That single call does not show economic improvement or benchmark performance.

Confidence on a receipt is the model's confidence in its choice, not the chance the payout succeeds. Choice probabilities must be finite, inside 0 to 1, and sum to about 1. The receipt mode is `JEV_ASSISTED`, `DETERMINISTIC`, `ABSTAINED`, or `FALLBACK`, and `executionStatus` stays `NOT_EXECUTED`. A snapshot taken from the in-process agent is `LOCAL_SIMULATED` and cannot authorize a live transaction. Live execution needs an injected state reader. No Hedera transaction and no HCS message are sent.

## Treasury

Each settler evaluates one chain at a time. `targetSettlement` is the desired spendable wallet balance and does not include outstanding exposure, so exposure is added once. Bonded collateral, reserved bond, customer deposits, and reported fiat are not spendable inventory. Hedera balances are not added to Uniswap balances, and token amounts stay in their own native units.

The closed actions are `HOLD`, `TOP_UP_SETTLEMENT_TOKEN`, `REDUCE_EXCESS_INVENTORY`, and `SUSPEND_NEW_ORDERS`. Swap sizes come from the deficit or excess, the wallet, the reserve, the remaining daily cap, and `maxSwapIn`. The cap is scoped to one chain and one source token. A top-up reserves the source tokens spent. The settlement tokens acquired are a separate figure and are not that charge. Pending spend stays when the UTC day changes. Confirmed spend from the previous day does not. Low gas forces `SUSPEND_NEW_ORDERS`, and JEV cannot replace that or change a quoted amount. JEV otherwise chooses among the closed actions. A timeout or an unknown id falls back to the deterministic action or `HOLD`.

`decideTreasury` does not broadcast. It can attach an `ExecutionProposal` for the EX-05 adapter. `claimExecution` rechecks the quote, reserves the source-token cap, and simulates. It requires a durable ledger for that chain and token. It refuses a process-local ledger, a local snapshot, simulated balances, a test adapter, a reused action id, and a cap breach. An ambiguous broadcast keeps the reservation. A definitive failure releases it. The adapter interface is `readInventory`, `readGas`, `quoteExactInput`, `simulate`, `execute`, `readReceipt`, and `reconcile`. EX-02 and EX-05 own the live Hedera and Uniswap implementations. EX-03 owns the durable reservation. There is no bridge in this step.

## Limitations

- The contracts are tested, not audited.
- No live quotes, payroll, or USDC-to-INR payout.
- No Hedera, Uniswap, ENS proof, or Cashfree client. JEV does not settle a payout, and the treasury engine does not broadcast a swap.
- No deployment configuration and no broadcast.
- Fee-on-transfer tokens are rejected. The attestor and coordinator are trusted roles.
