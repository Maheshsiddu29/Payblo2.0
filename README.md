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

PostgreSQL stores intents, orders, and the durable job queue. The API uses `@hiero-ledger/sdk` 2.91.0 to publish HCS audit messages. A payout provider is not integrated yet.

## Layout

```
contracts/          Vault, settler registry, EIP-712 digests, and Foundry tests.
apps/api/           Fastify API, PostgreSQL persistence, and the chain observer.
apps/web/           Next.js payment page.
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

## Chain observation safety (EX02)

When the observer is enabled, set `SETTLEMENT_TOKEN` to the exact token
returned by the deployed vault's `settlementToken()` getter. The server
rejects a mismatch before starting the observer. Logs are sorted by
block, transaction and log index. Malformed known events or incomplete
historical positions roll back the range and leave the cursor unchanged.
A new order must have its matching `IntentConsumed` event in the same
transaction and agree with the stored authorization, including the token.

Migration 004 is for a fresh pre-deployment projection only. It refuses
existing order or receipt rows because older heuristic links cannot be
trusted. Preserve existing data and reconcile it separately; do not
delete financial history to make the migration pass. A database that
already ran the earlier, unguarded migration needs separate review.

The observer records unresolved authorizations without executing payouts.
RPC completeness and historical chain reorganization recovery remain
outside the guarantees of this projection.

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

## HCS audit

Decision and settlement receipts can be copied into one Hedera Consensus Service message. The schema is `payblo.hcs.v1`. A decision message stays `NOT_EXECUTED` and has no transaction hash. `SETTLEMENT_CONFIRMED` is produced only from execution evidence whose status is `SUCCESS` and whose hash came with that evidence. An `UNKNOWN` execution becomes `RECONCILIATION_REQUIRED`. The publisher does not invent a hash or create a topic.

The message is canonical JSON. Uint256 values are decimal strings. The event id is keccak256 of the body before `eventId` is added. Keys, raw recipient data, credentials, and model reasoning are not fields. One message must fit in 1024 bytes. `HCS_TOPIC_ID` must already exist. `HEDERA_NETWORK` is `testnet` or `previewnet`.

A definitive node rejection is `FAILED`. A submit that may have reached the network without a consensus sequence is `AMBIGUOUS` and is not sent again. `SUBMITTED` requires the transaction id and the sequence from the receipt. The transaction id is kept whenever the transport returned one. Publication does not run the payout again. The in-process journal is not durable. EX-03 stores the publication record. The operator account and key belong to the Hedera deployment. The smoke command reads `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` and sends nothing when they are absent.

`pnpm --filter @payblo/api smoke:hcs` does not broadcast unless `HCS_SMOKE=1`. The test message is labelled `PAYBLO_HCS_SMOKE_TEST`. No HCS message has been broadcast from this repository.

## Payment assistant

The payment page reads a typed or spoken instruction and shows a draft. Voice mode is opt-in. "Hey Payblo" and "Hey Pablo" are wake phrases, and the browser's speech service does the recognition. Payblo does not store the audio and does not claim a local speech model. A spoken "confirm" is matched literally, only after the preview has been shown and spoken, and it is not a wallet signature. Dollars are not treated as USDC. The draft is not a signature. Authorization, when the review is complete, is `POST /intents` on the execution API. This page does not add another settlement route, and it does not start the payout worker.

The compiler is adapted from Mandate (`https://github.com/Maheshsiddu29/Mandate`, Apache License 2.0, Copyright 2026 Mandate contributors). The reused files and the commits they were taken from:

| Mandate path | Commit |
| --- | --- |
| `packages/live-agents/src/authoring/prompt-to-draft.ts` | `29d875b` |
| `packages/live-agents/src/authoring/money-language.ts` | `29d875b` |
| `packages/live-agents/src/authoring/compiler.ts` | `29d875b` |
| `packages/live-agents/src/authoring/draft-validator.ts` | `13adbb8` |
| `packages/live-agents/src/authoring/draft-types.ts` | `6fe811e` |
| `packages/live-agents/src/runtime/strict-json.ts` | `9e2605f` |
| `packages/live-agents/src/runtime/provider.ts` | `e6cafe5` |
| `packages/live-agents/test/prompt-to-draft.test.ts` | `6fe811e` |
| `packages/live-agents/test/c2-prompt-corpus.test.ts` | `29d875b` |
| `apps/web/components/react-bits/prompt-bar.tsx` | `80da946` |
| `apps/web/components/react-bits/prompt-bar.css` | `80da946` |
| `apps/web/components/demo/live/stage-compose.tsx` | `64d6646` |
| `apps/web/components/demo/live/room-chat.tsx` | `e29d0d1` |

Payblo keeps the closed JSON check, integer money words, explicit-amount precedence, and the prompt field. It does not copy Mandate's portfolio mandate, catalog, or room negotiation. The prompt icon does not animate, because that animation depended on the `motion` package.

Customer risk preference stays `CONSERVATIVE`, `BALANCED`, or `AGGRESSIVE` on both this intelligence checkout and the execution branch. "Best rate" is stored as `AGGRESSIVE`. The auction already maps that to its best-price score. `BEST_PRICE` is not a new preference value. The page defaults to Balanced.

Contacts are kept in the browser tab. The UPI is not sent to a model. This checkout does not have the execution API's encrypted recipient store wired to a contact book, so contacts are not durable. `POST /intents` on the execution branch still seals the recipient when that API is the one receiving the authorization.

There is no trusted exchange rate or fee quote on this page. The review says so and does not fill one in. A configured `NEXT_PUBLIC_SETTLEMENT_ASSET` is required before authorization, and this repository does not invent that address. Speech recognition uses the same compiler and cannot authorize a payment. The activity list stays empty until a caller supplies a real quote, ENS result, JEV decision, settler, payout status, settlement hash, or HCS result.

Autonomous payout execution stays off. Order creation consumes an intent on chain, and a worker can start an external effect only with the claim token it holds.

## Status

Implemented here, with tests: the vault and registry accounting, the off-chain auction, advisory JEV selection, ENSv2 admission checks, treasury decisions and swap proposals, and HCS audit encoding. None of these broadcast a payout.

Simulated: agent snapshots used when no live reader is injected, treasury books marked `SIMULATED`, and the HCS test transport. Those paths cannot authorize live execution.

Live-verified: on December 5, 2026 the ENS names were read from Ethereum Sepolia and no record was written. The same day one JEV request used synthetic candidates and did not execute a payout. The model was `jev-1.14.0`. Latency was 190 ms. Confidence was 74%. Usage was 1,130 input tokens and 44 output tokens. The baseline was `c1` and the selection was `c2`. That call does not show economic improvement.

Pending: an existing HCS topic and operator; ENS account bindings; a live treasury adapter; durable execution reservations; durable HCS publication; and Cashfree sandbox payouts.

## Limitations

- The contracts are tested, not audited.
- No live quotes, payroll, or USDC-to-INR payout.
- Uniswap and SaucerSwap adapters are present and do not broadcast. Cashfree is not integrated.
- Hedera testnet deployment configuration is in the repo. This integration has not broadcast a deployment.
- JEV does not settle a payout, and the treasury engine does not broadcast a swap. The HCS journal is still in-process. Durable treasury reservations and durable HCS publication are not wired.
- Fee-on-transfer tokens are rejected. The attestor and coordinator are trusted roles.
