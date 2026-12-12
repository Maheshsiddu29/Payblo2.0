# Payblo

> **Payblo 2.0 (in development).** This repository is the starting point for Payblo 2.0: fast,
> fee-sponsored Solana payments that use live CoinGecko market data. The Solana work is not
> implemented yet. Plans, the development boundary and the delivery checklist are in
> [docs/v2](docs/v2/ARCHITECTURE.md).
>
> Everything below describes the **legacy** Payblo settlement marketplace on Hedera testnet.
> It is kept as history and as a reference, and it is not being extended.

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

## Verified payment memory (MEM foundation)

The observer writes one terminal outcome per initiated settlement attempt, in
the same transaction as its unique chain receipt. It reads the terminal
block's timestamp from the configured Hedera RPC; it does not use insertion
time as the settlement time. Pending, unknown, simulated, and legacy
unverified attempt rows are excluded from performance samples.

Authenticated endpoints:

- `GET /memory`: versioned context snapshot for the authenticated wallet and
  owner, restricted to the configured chain and vault.
- `POST /memory/recipient` with `{"recipient":"<exact recipient identifier>"}`:
  same snapshot filtered to that recipient. The lookup is keyed and
  owner-scoped; the identifier and lookup key are never returned in the response.
- `PUT /memory/preference` with `{"riskPreference":"BALANCED"}`: store an explicit
  preference (BEST_PRICE, BALANCED or CONSERVATIVE); null forgets it.
  This is not a spending permission.

`analyzeRememberedSettler(context, eligibleAddresses)` is advisory. Supply
only the current auction's deterministically eligible settler addresses.
It compares the last five terminal attempts with the preceding five,
within 30 days, requiring all recent samples within seven days and a
recently advanced observer. It reports a material increase when the
smoothed failure estimate rises by at least 500 basis points. A proposed
alternative must also have five fresh terminal observations and a lower
estimate. Sample counts are exposed; this heuristic is not a statistically
proven probability or a guarantee. It must not override auction policy.
`assessPaymentAmount` checks unusually large amounts against at least three
successful exact-recipient debits in the last 30 days, as an additional confirmation flag only.
Use `memoryAdviceText` for a deterministic spoken summary, and supply ENS names
only after the identity gate verifies them.

The evidence is **vault-attested**, not independent confirmation of fiat
delivery. The current vault event gives actual token debit but not the
INR amount. Memory leaves INR unspecified until provider-verified evidence
is integrated. A recent cursor update alone does not prove the observer has
caught up to the network head. In live execution the coordinator must
also verify fresh chain state before using this advice.

Migration 005 does not manufacture historical outcomes. Existing
un-timestamped attempt rows and intents without a recipient history key are
excluded from the respective memory queries. Do not reset an existing
financial database; backfill only from verified canonical evidence after a
separate review. Rotating the recipient key requires a separately
authorized, integrity-checked history-key migration. No demo rows are
seeded and no payment is authorized by any memory endpoint.

To use memory in an auction, call `readSettlerEvidence(pool, scope,
settlers, now)` and pass each settler's `observations` as `runAuction`'s
`reliability`. Terminal outcomes then carry their block time, and the
failure estimate halves an outcome's weight every 14 days (integer
halving, so it stays deterministic). Rows without a time keep full weight,
so earlier callers see the same estimate as before. Pass the same evidence,
the `agents` from `readPaymentContext` and
`paymentModelContext(recipientContext, debit)` as `runAuction`'s `memory`.
JEV then receives counts and codes only: terminal and unresolved samples,
the recent/earlier trend, the saved preference, the recipient pattern and
the amount flag. It never receives an address, a recipient or an amount
history. Memory never adds a candidate or changes eligibility, the profile
or the deterministic fallback.

`explainRecommendation(decision, profile, memory)` explains a finished
auction from its own scores. For every other quote it gives the difference
in recipient paise, fee and debit, and the failure-estimate difference. It
lists ineligible quotes with their policy codes and reports worsening
reliability. It re-ranks with the prior alone to say whether verified
history changed the winner. It marks the comparison `INSUFFICIENT` unless
the top two settlers each have 10 terminal attempts. `explanationText`
turns this into deterministic text for the conversational interface.
Settlement duration is reported as not measured, because no start block
time is stored. `assessRecipient` reports a recipient as `RECURRING` only
after three verified successes at a regular interval of at least a day.

## Payment purpose

Purposes form a closed set: `EDUCATION`, `FAMILY_SUPPORT`, `BUSINESS`,
`PAYROLL`, `RENT_AND_BILLS`, `PERSONAL_TRANSFER`, `OTHER` and `UNKNOWN`.
`classifyPurpose` runs only on a final, uncancelled request. It reuses
`prepareUtterance` for cancellation and `redactForModel` before any model
call.

- **Stated purposes:** words such as tuition, salary, invoice or rent are
  matched by fixed lists. These are `EXPLICIT` and never call JEV.
- **Ambiguous wording:** family or personal hints, or more than one stated
  purpose, ask JEV once over the closed set, with ABSTAIN allowed. The text
  sent has numbers and identifiers removed and is capped at 240 characters.
  A JEV choice is `INFERRED` and keeps its confidence.
- **UNKNOWN:** abstention, confidence below 7,000 bps, any JEV failure or a
  disabled client leave the purpose `UNKNOWN`, with a clarifying question.
  So does text with no purpose words, without a model call.
- **Not inferred:** the classifier is instructed not to infer age,
  occupation, income or financial status.

Classification is a separate request, so the voice acknowledgement never
waits for it.

Authenticated endpoints:

- `POST /intelligence/purpose` with `{"text":"...","final":true}`
  classifies without storing anything.
- `PUT /intents/:id/purpose` accepts one of:
  - `{"purpose":"RENT_AND_BILLS"}`, stored as `USER_CONFIRMED`;
  - `{"correction":"no, it's for rent"}`, a conversational correction,
    also `USER_CONFIRMED`;
  - `{"text":"...","final":true}`, classified and stored as `EXPLICIT` or
    `INFERRED`.

  A system value never replaces a `USER_CONFIRMED` one. The first system
  value is kept in `inferred_purpose`, so corrections stay visible. Another
  owner's intent answers 404. The purpose is not part of the request
  digest and never changes amounts, limits or state.
- `PUT /memory/preference` accepts an optional `purpose`, so an owner can
  prefer `CONSERVATIVE` for education and `BEST_PRICE` for personal
  transfers. `GET /memory` returns `purposePreferences`, plus `purposes`:
  verified successful and failed outcomes per purpose, from
  `attempt_outcomes` only. An unsettled intent or a cancelled draft never
  counts.

`purposeAdvice` re-ranks a finished auction's eligible quotes under the
preference saved for the purpose, using the auction's own failure
estimates. It reports which quote that preference would favor, but never
changes the selection or the intent's authorized profile. It also reports
recipient pattern, amount flag and deadline urgency.

`recommendationText` speaks from that advice and `explainRecommendation`
only. It says "Based on verified history" only when history changed the
ranking and both top agents have enough evidence. Otherwise it states the
limitation. It also asks the owner to correct an inferred purpose.
Settlement duration is still not measured, so urgency is reported, not
compared. Migration 006 adds the purpose columns and the per-purpose
preference key; existing preferences become the `ANY` preference.

## Voice and typed requests with intelligence

After a voice turn is finalized, or a typed instruction is read, the
assistant first replies from the local draft as before. It then calls
`POST /intelligence/payment` with the finalized text, the draft's
preference and its source, the selected recipient and the reviewed debit
ceiling. It never sends a partial transcript or a cancelled request, and it
needs the customer session token. The recipient is used only for the keyed,
owner-scoped history lookup and is not returned.

The response gives:

- the purpose and how it was set (stated, inferred with confidence, or
  confirmed by the customer);
- the preference saved for that purpose, as a suggestion;
- verified purpose history, recipient pattern, the large-amount flag and
  worsening agents;
- display lines.

Material findings are spoken by the voice hook's `announce`, after the
current reply finishes. A new customer turn discards a waiting
announcement. An UNKNOWN purpose never blocks a valid draft. The assistant
asks about purpose only when the customer's saved preferences differ by
purpose, so the answer would change the suggestion.

A suggested preference is applied only when the customer says "make it the
most reliable" (or "best rate", or "balanced"), or presses the button. The
change goes through the payment compiler, before authorization. Nothing
changes a submitted or authorized intent.

Conversational commands that `voiceAction` ignores:

- "no, it's for rent" corrects the purpose;
- "why" or "which agent" repeats the reasoning;
- "always use the most reliable for tuition" saves a preference for that
  purpose (without "for ...", it saves the account-wide preference).

Amount, recipient and preference corrections still use the existing
"make it ..." revise flow. After the intent is accepted, its purpose is
stored with `PUT /intents/:id/purpose`.

No agent or quoted recipient amount is shown before authorization. Quotes
need the locked on-chain order, and no live quote or auction service runs in
this API yet. The panel says so. Live payout execution stays off. The
EX04 provider, relay and attestation work in PR #5 is not merged, and this
integration adds no transaction sender.

## Reference rate, indicative quotes and the signed auction

`market/fx.ts` reads two Chainlink feeds: USDC / USD values the settlement
token, and INR / USD converts dollars to rupees. They are combined exactly
into paise per native token unit:

`units × usdcUsd × 10^inrDecimals × 100 / (inrUsd × 10^usdcDecimals × 10^tokenDecimals)`

A feed is rejected when it:

- has the wrong description;
- reports a non-positive answer;
- has an incomplete round;
- is timestamped in the future;
- is older than `FX_MAX_AGE_SECONDS`.

USDC valued more than 3% from one dollar is also rejected, and so is a
feed read from an endpoint that does not report the configured chain id.
Nothing is estimated or carried over.

Chainlink's FX feeds keep a daily heartbeat while the forex market is
closed, so a fresh `updatedAt` does not mean a live rate. Outside
Chainlink's standard forex window, Sunday 18:00 to Friday 17:00 New York
time (daylight saving applied), the rate is marked `CLOSED`. Holidays and
any INR-specific session are not modelled; a stale feed still blocks. The intelligence response shows it with its source chains and its
exact INR/USD update time, but sends no `trustedFx` or fee ceiling, so the
draft cannot be authorized. The signed auction is skipped and retried every
ten minutes, and admission refuses execution. A stale or unavailable rate
reports its last update time and is never used to price.

Beta's failure limit is 500 bps, equal to the shared cold-start prior, so
Beta quotes before any history exists. No history is created to get there.

`market/live.ts` verifies each agent through the identity gate:
`resolveIdentity` must report no problem, and its `payblo.registry` record
must be `REGISTRY_ADDRESS`. The bound account must also be registered and
active there. Bonds come from `readSettlerBond`. Only a verified agent is
shown by its ENS name; no strategy name is used as a substitute.

Indicative quotes run each verified agent's own `calculateFee` at one common
debit: the principal plus a fee ceiling covering every eligible agent, or
the customer's cap. They are ranked with the auction's `scoreQuote` and
`compareRanked` under the draft's preference. The quote the saved purpose
preference would favor is reported separately. They are non-binding:

- nothing is signed;
- provider cost is not included;
- fiat liquidity is not verified, so that check is skipped and disclosed.

`POST /intelligence/payment` returns them under `market`, with:

- both feed rounds and the `trustedFx` value;
- the fee ceiling;
- every quote, with sample counts and trends;
- spoken and display text.

The assistant passes `trustedFx` and the fee ceiling to `reviewPayment`. A
voice preview that was waiting only for a rate then speaks the usual
confirmation summary, behind the same SPOKEN confirmation gate.

After authorization, the observer queues one `RUN_AUCTION` job per locked
order attempt. `runLiveAuction`:

- requires the vault order to be LOCKED and to match its stored intent;
- uses only verified agents whose configured key signs as the verified
  account;
- runs the existing `runAuction` with fresh chain, rate and bond reads and
  the identity gate;
- re-checks the selection with `assertWithinAuthorization` (debit, fee,
  recipient minimum, deadline, commitment, asset and the authorized
  profile's failure cap).

The selected quote is recorded with PR #5's `recordQuote`, which stores
only the assigned quote. The decision is stored as `NOT_EXECUTED`, with the
selected quote digest, its live admission and the fields the HCS audit
needs. A VERIFIED selection queues one `ASSIGN_QUOTE` job; the EX04 section
below describes the assignment and payout path.

## Payout recipient gate (EX04 handoff)

Before any external payout, the EX04 worker must call
`readVerifiedPayoutRecipient` with the job-bound intent, order, attempt,
settler and provider reference under the configured chain/vault/token.
It verifies the observed attempt, re-reads the on-chain order, requires
the PAYING/INITIATED state, authenticates the encrypted recipient and
recomputes its salted intent commitment against the live order.

A valid ciphertext copied from another intent cannot pass that check.
The returned recipient is only for the payout provider, never the model,
browser, HCS or logs. This gate is not a payout handler: the worker must
also verify its signed quote/attestation policy and durably fence the
external effect before submission. Unknown submissions go to
reconciliation, never an automatic second payout. No provider call is
made by the gate.

## Live demo runbook

Nothing below runs by itself. Every step marked **(broadcast)** sends a
Hedera testnet transaction, a Cashfree sandbox request or an HCS message.
Each one is run only by the person who authorized the payment, after they
approve it.

1. **Window.** Start between Sunday 18:00 and Friday 17:00 New York time,
   which is Chainlink's forex window. Outside it, quotes are labelled
   closed and nothing can be authorized.
2. **Preflight (read-only).** Run `pnpm --filter @payblo/api preflight`
   with the deployment environment. Every item must be `VERIFIED` except
   `PAYOUT_EXECUTION_ENABLED` and `HCS_PUBLISH_ENABLED`, which stay off
   until step 6. The preflight only reads:
   - view calls and the schema check;
   - the testnet mirror node;
   - Cashfree authorize, balance and status `GET` requests;
   - one JEV request.

   It prints Cashfree's authorize response as field names and types only.
   If `data.token` is absent, the balance stays unverified and the code
   must be corrected before relying on it.
3. **Start.** Run `pnpm dev:api` and `pnpm dev:web` with payouts and HCS
   still off. Agree on one small amount, for example 1 USDC.
4. **Customer funding (broadcast, customer wallet).** The customer account
   and the vault must be associated with the HTS token first. Then:
   - `cast send $SETTLEMENT_TOKEN "approve(address,uint256)" $VAULT_ADDRESS <amount> --rpc-url $CHAIN_RPC_URL`
   - `cast send $VAULT_ADDRESS "deposit(uint256)" <amount> --rpc-url $CHAIN_RPC_URL`
5. **Intent and lock.** Draft the payment in the web app and review the
   purpose, quotes, rate time and fee ceiling, then authorize. The API
   returns `intentId`, `recipientCommitment` and the limits. The customer
   then **(broadcast)** locks the order with exactly those values:

   `cast send $VAULT_ADDRESS "createAndLockOrder((bytes32,address,bytes32,address,uint256,uint256,uint256,uint8,uint256))" "(<intentId>,<owner>,<recipientCommitment>,$SETTLEMENT_TOKEN,<maxDebitUsdc>,<maxFeeUsdc>,<minInrPaise>,<0|1|2>,<deadlineSeconds>)" --rpc-url $CHAIN_RPC_URL`

   The risk preference is 0, 1 or 2 for CONSERVATIVE, BALANCED and
   AGGRESSIVE. The observer then applies `OrderCreated` with its matching
   `IntentConsumed`.
6. **Approve execution.** Restart the API with
   `PAYOUT_EXECUTION_ENABLED=true` and `HCS_PUBLISH_ENABLED=true`, then
   follow the pipeline:
   - `RUN_AUCTION` signs quotes and stores the decision. Check that
     `decisions.live_admission` is `VERIFIED` and that `selected_ens_name`
     is set.
   - `ASSIGN_QUOTE` **(broadcast, coordinator)** sends `assignQuote`. Its
     status goes CLAIMED, then SUBMITTED, then EXECUTED when the observer
     sees `QuoteAssigned`.
   - `START_PAYOUT` **(broadcast, coordinator, then one Cashfree sandbox
     POST)** checks funding, sends `markPaymentInitiated` and makes the
     transfer.
   - `RECONCILE_ATTEMPT` reads the same transfer id, then **(broadcast)**
     attests and sends `releaseAfterSuccess` or `recordTerminalFailure`.
   - The observer writes `attempt_outcomes`, which agent memory reads, and
     queues the HCS event. `PUBLISH_RECEIPT` **(broadcast, HCS)** submits
     it.

   Any job in `NEEDS_RECONCILIATION`, or any decision in `RECONCILING`, is
   resolved by reading the chain and Cashfree, never by sending again.
7. **Evidence.** Run `pnpm --filter @payblo/api preflight evidence <orderId>`.
   It labels:
   - the network (Hedera testnet 296, test tokens) and the payout (Cashfree sandbox);
   - each assignment as CONFIRMED (observed) or PENDING (claimed,
     submitted or reconciling);
   - provider events as TERMINAL or PENDING;
   - settlement as CONFIRMED by vault event, with its block time;
   - HCS as PUBLISHED or PENDING;
   - costs: the agent fee from the signed quote, Cashfree charge and tax
     only when reported (otherwise UNVERIFIED), and relay gas in testnet
     HBAR from receipts. Other operating costs are UNVERIFIED.

**Treasury.** The autonomous worker uses the existing SaucerSwap adapter on
Hedera testnet and the Uniswap adapter on Sepolia. Dedicated wallets, policy
and preflight instructions are in [Deployment](docs/DEPLOYMENT.md#autonomous-testnet-treasury).
The worker is disabled by default. Use
`pnpm --filter @payblo/api preflight treasury-evidence` to inspect recorded
actions and confirmed costs.

## Agent market

The API can price a payout, sign a quote, and rank settlers without sending a transaction. Alpha uses a 10 bps base fee and a 5 bps liquidity premium. Beta uses 100 and 40. Gamma adds `utilizationBps * 100 / 10_000` to its liquidity premium. Every strategy also adds a risk term and the estimated provider and operating costs. The requested total debit is the same for every quote in one auction. INR paise are `principalUsdc * paiseNumerator / usdcDenominator`, rounded down.

Eligibility rejects a bad signature, the wrong order, attempt, commitment, or asset, an expired quote, a stale FX rate, a fee or debit above the customer limits, and an agent that is inactive or short of bond or simulated fiat. The signed live auction resolves ENS and verifies the account binding and registry bond at runtime. Alpha, Beta, and Gamma store the ENS namehash of `alpha.payblo.eth`, `beta.payblo.eth`, and `gamma.payblo.eth`. The vault remains the on-chain authority.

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

`decideTreasury` does not broadcast. It can attach an `ExecutionProposal` for the EX-05 adapter. `claimExecution` rechecks the quote, reserves the source-token cap, and simulates. It requires a durable ledger for that chain and token. It refuses a process-local ledger, a local snapshot, simulated balances, a test adapter, a reused action id, and a cap breach. An ambiguous broadcast keeps the reservation. A definitive failure releases it. The adapter interface is `readInventory`, `readGas`, `quoteExactInput`, `simulate`, `execute`, `readReceipt`, and `reconcile`. The PostgreSQL ledger fences the signed transaction before a raw submission. Each chain has an independent inventory and spending cap.

## HCS audit

Decision and settlement receipts can be copied into one Hedera Consensus Service message. The schema is `payblo.hcs.v1`. A decision message stays `NOT_EXECUTED` and has no transaction hash. `SETTLEMENT_CONFIRMED` is produced only from execution evidence whose status is `SUCCESS` and whose hash came with that evidence. An `UNKNOWN` execution becomes `RECONCILIATION_REQUIRED`. The publisher does not invent a hash or create a topic.

The message is canonical JSON. Uint256 values are decimal strings. The event id is keccak256 of the body before `eventId` is added. Keys, raw recipient data, credentials, and model reasoning are not fields. One message must fit in 1024 bytes. `HCS_TOPIC_ID` must already exist. `HEDERA_NETWORK` is `testnet` or `previewnet`.

A definitive node rejection is `FAILED`. A submit that may have reached the network without a consensus sequence is `AMBIGUOUS` and is not sent again. `SUBMITTED` requires the transaction id and the sequence from the receipt. The transaction id is kept whenever the transport returned one. Publication does not run the payout again. The in-process journal is not durable. EX-03 stores the publication record. The operator account and key belong to the Hedera deployment. The smoke command reads `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` and sends nothing when they are absent.

`pnpm --filter @payblo/api smoke:hcs` does not broadcast unless `HCS_SMOKE=1`. The test message is labelled `PAYBLO_HCS_SMOKE_TEST`. No HCS message has been broadcast from this repository.

## Payment assistant

The payment page reads typed or spoken instructions and shows a draft. Voice mode is opt-in and recognizes “Hey Payblo” and “Hey Pablo.” With `ELEVENLABS_ENABLED=true`, the API uses its server-side credential to mint short-lived Scribe v3 Live tokens. The browser sends 16 kHz mono PCM and uses turn prediction with a silence backstop. Payblo shows the provider's transcript as heard, assembles committed segments into one turn, and mutes microphone capture while playing replies. Replies use Flash v2.5 with `ELEVENLABS_VOICE_ID` and begin playing as PCM chunks arrive. Speculative parsing stays local and can be reused only when the finalized transcript and payment context match. The voice UI identifies the current microphone and reply providers and reports the reason for any fallback. To approve a spoken preview, confirm after Payblo finishes reading it, then use **Authorize payment** with the customer credential. A trusted exchange rate and fee are required for a complete review.

Once voice mode is started, a wake phrase is optional. Payblo keeps an unconfirmed draft in this tab and can clarify its missing fields, edit it, or explain what it has heard. Unclear assets stay unresolved until the user states the currency. When JEV is configured, unfamiliar finalized turns may get a bounded advisory classification using redacted text and field-presence flags. The first local reply does not wait for that call. Classification cannot create or authorize a draft.

In development, the browser Performance API exposes the latest `payblo.voice.*` measurements in milliseconds. They cover microphone onset, WebSocket readiness, first partial, estimated speech end to commit, turn completion, wake handling and routing, compilation, response generation, TTS dispatch and first bytes, playback, and listening resumption. Speech timing uses microphone energy as an approximation. The voice UI shows development p50 and p95 for the last 100 measured replies. Timing entries contain no transcript, recipient, or credential.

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

Implemented here, with tests: the vault and registry accounting, the off-chain auction, advisory JEV selection, ENSv2 admission checks, treasury execution with durable reservations, and HCS audit publishing.

Simulated: agent snapshots used when no live reader is injected, treasury books marked `SIMULATED`, and the HCS test transport. Those paths cannot authorize live execution.

Live-verified: on December 5, 2026 the ENS names were read from Ethereum Sepolia and no record was written. The same day one JEV request used synthetic candidates and did not execute a payout. The model was `jev-1.14.0`. Latency was 190 ms. Confidence was 74%. Usage was 1,130 input tokens and 44 output tokens. The baseline was `c1` and the selection was `c2`. That call does not show economic improvement.

Pending live verification: configured ENS account bindings, funded DEX wallets and routes, Cashfree sandbox settlement, and HCS publication to an approved topic.

## Limitations

- The contracts are tested, not audited.
- Payroll and a verified end-to-end Cashfree sandbox payout are pending.
- Both DEX execution routes require operator policy and live testnet verification.
- Hedera testnet deployment configuration is in the repo. This integration has not broadcast a deployment.
- Fee-on-transfer tokens are rejected. The attestor and coordinator are trusted roles.

## EX04 safety integration

Cashfree uses the documented domestic sandbox Payouts v2 endpoint only;
payout configuration is restricted to Hedera testnet (296). Assignment
requires a server-side `authorizeQuote` function. It is `admitQuote` in
`market/live.ts`, and it admits a quote only when:

- the quote is the exact selection of a stored decision whose live
  admission was VERIFIED;
- its settler passes the ENS identity gate again;
- it fits a freshly built execution policy (authorized debit, fee and
  recipient minimum, the owner's daily cap including other assignments
  executed today, asset, chain and deadline);
- it is unexpired;
- its settler's current failure estimate is inside the authorized
  profile's cap.

Without `REGISTRY_ADDRESS` and `SEPOLIA_RPC_URL` there is no guard, so
assignment returns 503 and payout starts fail closed. No always-true
predicate exists.

Payout handlers are registered only when `PAYOUT_EXECUTION_ENABLED=true`
and the payout settings are set. Even with keys configured, nothing is
relayed and no Cashfree transfer starts otherwise.

`ASSIGN_QUOTE` relays the auction's selection, and `POST /quotes/assign`
accepts only that same quote. Both use `assignSelectedQuote`, which works in
two steps:

1. In one transaction, it re-checks the live vault order, claims the
   decision (`execution_status` becomes CLAIMED) and starts the job's
   effect fence.
2. It sends `assignQuote` once. A mined receipt makes the decision
   SUBMITTED; a failed or unknown send makes it RECONCILING.

Only the observer marks it EXECUTED, when it applies QuoteAssigned for the
selected quote's settler. It records that transaction hash. A second caller
sees any claim and sends nothing, and nothing in RECONCILING is resent. The route
reports `startPayoutJobId: null`. The observer/scheduler creates the canonical
START_PAYOUT job when it sees QuoteAssigned. The worker verifies the
successful assignment's calldata, matched intent and recipient commitment,
fences the effect, confirms PAYING, then submits exactly one sandbox request.
Reconciliation polls the same merchant transfer ID. It requires matching
amount, mode, recipient and terminal status evidence before attesting.
A timeout or ambiguous assignment is not an automatic retry; recover by
reading the chain and provider, not sending again.

START_PAYOUT reads Cashfree's available balance where the API exposes it
(`/payout/v1/authorize`, then `/payout/v1/getBalance` on
`payout-gamma.cashfree.com`). A verified shortfall stops the payout before
any effect. An unreadable balance is reported as unverified, not as zero.
The authorize response does not document its token field, so any other
shape stays unverified. Indicative quotes and the auction use the verified
balance as fiat liquidity when it is available. Transfer charge and tax are
stored on the terminal provider event when Cashfree reports
`transfer_service_charge` and `transfer_service_tax`; otherwise they stay
null (unverified). Quotes never include them.

A Settled or FinalFailureRecorded event writes the attempt's verified
outcome to `attempt_outcomes`, which agent memory reads. The selected
agent's verified ENS name and namehash are stored on the decision. The same
transaction queues one HCS settlement audit event in the outbox, built from
the stored decision and the terminal transaction, plus a `PUBLISH_RECEIPT`
job, but only when the decision's assignment is EXECUTED (observed). Publication runs only with `HCS_PUBLISH_ENABLED=true` and an existing
topic and operator. An unknown HCS result is not resubmitted.

Still required: validate the deployed coordinator and attestor roles,
verify actual Cashfree sandbox responses, and collect one real
sandbox/testnet end-to-end receipt. No payout has been sent from this code.
