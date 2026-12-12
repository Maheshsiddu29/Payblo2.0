# Payblo protocol

This is the settlement spec. The TypeScript checks live in
`packages/shared`. `SettlementVault` and `SettlerRegistry` implement the
accounting below. They are not audited.

## Architecture

A customer locks an authorization in the settlement vault. Settlers quote
an attempt. The chosen settler starts an off-chain INR payout. An
authorized verifier, who is not that settler, attests the provider result.
The vault then releases reimbursement and the service fee, or records a
verified failure.

JEV may rank candidates. It does not create them, sign them, or settle them.
The candidate set is built and checked by deterministic code before the
model sees it, and the selection is checked again against fresh state
before anything is executed.

Bonds live in the settler registry. Customer deposits live in the vault.
One balance cannot be used as the other.

## Units

- Settlement-asset amounts are integers in that token's native units.
  The field suffix `Usdc` means the configured USDC-compatible asset. Do
  not assume 6 decimals until the token's `decimals()` value is read.
- INR amounts are integers in paise.
- Fees expressed as rates use basis points. 10_000 bps is 100 percent.
  `feeFromBps` rounds down.
- JSON serializes these integers as canonical decimal strings: no sign,
  fraction, exponent, or leading zeros.
- Solidity uses `uint256`. TypeScript uses `bigint`. Authorization,
  accounting, and settlement do not use floating point.

## Accounting

For one payout:

```
totalDebitUsdc = principalUsdc + feeUsdc
```

`totalDebitUsdc` must be less than or equal to the intent's `maxDebitUsdc`.
`feeUsdc` must be less than or equal to `maxFeeUsdc`. `amountInrPaise` must
be at least `minInrPaise`. Principal and the INR amount must be positive.

The vault has one settlement token, set at deployment. Settler bonds use
that same token. Creating an order locks `maxDebitUsdc` from the customer's
available balance. Assignment reserves exactly `principalUsdc` as bond.
There is no bond slashing. Starting payment adds `principalUsdc` to the
settler's outstanding exposure and stores a provider-scoped reference hash.

On verified success:

- Locked funds decrease by the whole authorization.
- Unused authorization (`maxDebitUsdc - totalDebitUsdc`) returns to available.
- `principalUsdc` is reimbursement to the settler. It is not earned fees.
- `feeUsdc` is the only amount added to earned fees.
- Reserved bond and exposure for that order are released.

On cancel from `LOCKED` or verified `FINAL_FAILED`, the locked
authorization returns to available balance. It is not a second refund.
Earned fees do not change. Cancellation is rejected while `PAYING` or
`RECONCILING`.

Pending and unknown provider status copy the ledgers through unchanged.
A timeout is not a failure and does not release the lock.

`reportedFiatLiquidity` on a settler is simulated demo paise. It is not
part of bond accounting and is not checked against an on-chain balance.

## Data

`PayoutIntent`: `intentId`, `owner`, `recipientCommitment`,
`settlementAsset`, `maxDebitUsdc`, `maxFeeUsdc`, `minInrPaise`,
`riskPreference`, `deadline`.

The recipient commitment is

```
keccak256(abi.encode(
  keccak256("Payblo.Recipient.v1"),
  intentId,
  keccak256(bytes(normalizedRecipient)),
  salt
))
```

It is bound to `intentId`, not an order id: `SettlementVault.createAndLockOrder`
derives the order id from a private nonce and returns it only once the order
already exists, so no order id is available when the customer has to supply
this value. `intentId` is one-to-one with the order it is consumed into, so
the binding is still unique.

Normalization is Unicode NFC, trim, then lowercase. `salt` is 32 non-zero
random bytes. The raw recipient and the salt stay off chain. No protocol
function accepts either one.

A provider reference is

```
keccak256(abi.encode(
  keccak256("Payblo.ProviderRef.v1"),
  providerId,
  keccak256(bytes(trimmedReference))
))
```

The hash is bound to the order and attempt before the external payout.
The terminal attestation must carry that same hash. A reference is unique
across orders and attempts. The provider id keeps two providers from
colliding when their own reference strings match.

EX04 Cashfree sandbox uses merchant `transfer_id`, not the provider-generated
`cf_transfer_id`. The ID is `pb_` followed by the first 37 hex digits of
keccak256 of the UTF-8 string
`payblo:cashfree:v1:<chainId>:<lowercaseVault>:<orderId>:<attempt>`.
The provider id is keccak256 of UTF-8 `cashfree:sandbox:v2`; use the
existing shared `hashProviderReference` helper. The signed quote is recorded
before assignment; the worker verifies its digest against the successful
observed assignment transaction. A stable reference is bound and PAYING
is confirmed before the first provider POST. Unknown outcomes remain locked
and are reconciled by GET of the same merchant transfer ID, never a blind POST.
Existing attempts that were bound using the previous cf_transfer_id format
must be reconciled separately, not migrated or resent automatically.

Daily policy spend resets at 00:00:00 UTC. `utcDayStart` is the timestamp
divided by 86400, then multiplied by 86400. `ensNamehash` is the settler's
canonical identity. The registry does not store a display name.

`Quote`: `orderId`, `attempt`, `settler`, `recipientCommitment`,
`settlementAsset`, `principalUsdc`, `feeUsdc`, `amountInrPaise`, `expiry`,
`nonce`. `SignedQuote` adds a 65-byte signature. Phase 1 checks the width
only. Phase 2 must recover the settler.

`SettlementAttempt`: `orderId`, `attempt`, `settler`, `providerRef`,
`providerStatus`.

`PayoutAttestation`: the quote's economic fields plus `providerRefHash`,
`status`, and `timestamp`. Status is `SUCCESS` or `FINAL_FAILURE`. Pending
and unknown are not attestations.

`SettlerState`: `agentId`, `ensNamehash`, `account`, `totalBond`,
`reservedBond`, `availableBond`, `reportedFiatLiquidity`,
`outstandingExposure`, `availability`. Available bond must equal total bond
minus reserved bond.

`ExecutionPolicy`: `maxOrderAmount`, `maxDailySpend`, `maxFee`,
`maxSlippageBps`, `allowedAssets`, `allowedChains`, `expiry`. The caller
supplies `spentTodayUsdc`. The day boundary is owned by that caller.

`DecisionReceipt` stores an `AgentDecision` and the fresh state hash.
The decision has the candidate set, the selected id or null, a selection
mode, optional confidence in basis points, a summary, the input state hash,
and optional model latency.

## State machine

States: `LOCKED`, `ASSIGNED`, `PAYING`, `RECONCILING`, `FINAL_FAILED`,
`SETTLED`, `CANCELLED`.

```
LOCKED -> ASSIGNED
LOCKED -> CANCELLED
ASSIGNED -> PAYING
ASSIGNED -> LOCKED          only if initiation is prevented
PAYING -> RECONCILING
PAYING -> SETTLED
PAYING -> FINAL_FAILED
RECONCILING -> SETTLED
RECONCILING -> FINAL_FAILED
FINAL_FAILED -> LOCKED      only after verified terminal non-payment
FINAL_FAILED -> CANCELLED
```

`SETTLED` and `CANCELLED` have no exits.

Attempt 0 means no quote has been assigned. Each assignment uses exactly
the current attempt plus one. Invalidating an assignment does not reuse
that attempt. Every provider transfer uses a new 32-byte reference.
Only a verified terminal failure authorizes another attempt. A successful
order cannot settle again. A cancelled order cannot be executed.

The same enum order is in `PaybloTypes.OrderState`.

## Contracts

`ISettlementVault`: deposit, create and lock an order, assign a signed
quote, mark payment initiated, release after success, record terminal
failure, cancel. The verifier calls the two attestation functions and
cannot be the settler named in the attestation.

`ISettlerRegistry`: register, deposit bond, reserve bond, release bond,
withdraw unreserved bond, activate or deactivate. Deactivation does not
cancel a payment that already started.

`PaybloEIP712` computes the digests below. It holds no tokens. Phase 2
contracts use these type hashes rather than a second encoding.

## EIP-712

Domain name `Payblo`, version `1`, plus chain id and verifying contract.

Quote type, in order:

```
Quote(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,uint256 expiry,uint256 nonce)
```

Attestation type, in order. `status` is `uint8`: `SUCCESS` is 0 and
`FINAL_FAILURE` is 1.

```
PayoutAttestation(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,bytes32 providerRefHash,uint8 status,uint256 timestamp)
```

`packages/shared/test/fixtures/digests.json` is synthetic. Solidity and
TypeScript both assert those digests. Changing any signed field changes
the digest. The fixture is not a deployment or a signature.

## AI boundary

Selection modes are `JEV_ASSISTED`, `DETERMINISTIC`, `ABSTAINED`, and
`FALLBACK`.

The model cannot add an executable action, authorize spending, sign a
transaction, override a limit, declare a payout successful, or skip
reconciliation. `ABSTAINED` selects nothing. Any other mode must name an
id in the candidate set. The fresh state hash must equal the hash the
decision was made against. A receipt that passes these checks is still
not permission to move funds.

The API asks TypeSafe JEV to choose among quotes that already passed eligibility. The call is advisory. It does not sign, settle, or replace customer authorization, collateral checks, or the settlement lifecycle. A model response is not an authorization. If the call is missing, late, or malformed, the deterministic winner is used only when a fresh state read still accepts it. Explicit abstention selects nothing. The client does not publish an HCS message or submit a transaction.

The same client can choose a treasury action for one settler on one chain: hold, top up the settlement token, reduce excess inventory, or suspend new orders. The target balance does not include outstanding exposure. Bond, reserved collateral, customer deposits, and reported fiat are not wallet inventory. The daily cap is one chain and one source token. Settlement tokens acquired are not the source-token spend. A treasury decision is not a transaction. Live reservation requires a durable ledger for that chain and token. An ambiguous broadcast keeps the reservation. A local or simulated snapshot cannot authorize it. Hedera and Uniswap inventories are separate until a bridge exists.

## HCS audit

An HCS message is a copy of a decision or of execution evidence. It is not an authorization. The vault and the verifier remain the authorities for settlement.

Schema `payblo.hcs.v1` allows `AUCTION_DECISION`, `TREASURY_DECISION`, `POLICY_REJECTION`, `SETTLEMENT_CONFIRMED`, `SETTLEMENT_FAILED`, and `RECONCILIATION_REQUIRED`. Decision events stay `NOT_EXECUTED` and omit the transaction hash. `SETTLEMENT_CONFIRMED` requires execution evidence whose status is `SUCCESS` and a transaction hash that arrived with that evidence. `FAILED` evidence becomes `SETTLEMENT_FAILED`. `UNKNOWN` evidence becomes `RECONCILIATION_REQUIRED` and is not a confirmation. The publisher does not invent a hash.

JSON keys are sorted. Uint256 values are canonical decimal strings. The event id is keccak256 of the canonical body with `eventId` excluded. A `SUBMITTED` id is not sent again. That skip is only as durable as the journal EX-03 stores. This process does not implement that store.

A node rejection is `FAILED`. A submit that returned a transaction id without a consensus sequence is `AMBIGUOUS`. `AMBIGUOUS` is not resubmitted. `SUBMITTED` requires both the transaction id and the sequence from the consensus receipt. The transaction id is retained whenever the transport provided one. A failed or ambiguous publication does not change the financial result and does not run the payout again.

The operator key can submit any bytes the topic accepts. Consensus orders those bytes. It does not check them against the vault. Messages are limited to 1024 bytes. The topic is `HCS_TOPIC_ID`. This code does not create one. `HEDERA_NETWORK` is `testnet` or `previewnet`. Mainnet is rejected. The smoke path reads `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` and does not send when either is missing. No HCS message has been broadcast from this repository.

## Trust

- The vault's token is trusted to report its own decimals and to transfer
  the amount requested. That address is configuration, not a constant in
  this spec.
- The verifier key is trusted to attest provider evidence. The settler is
  not.
- Quote signatures must recover the settler. Attestation signatures must
  recover the verifier. Phase 1 checks digest bytes, not recovery.
- ENS names are stored for discovery. The settler names are
  `alpha.payblo.eth`, `beta.payblo.eth`, and `gamma.payblo.eth`. The stored
  value is the ENS namehash. Registration does not prove control of the name,
  and this API does not resolve the name before a quote is accepted.
  Live account binding remains blocked until the Hedera deployment supplies
  the registry address and the settlement accounts. Text records cannot
  change a fee, a debit, or an execution policy.
- Simulated fiat liquidity can be wrong. Bond and exposure cannot be
  replaced by it.

## Roles

The vault owner sets the coordinator and the attestor. Those two accounts
must be different. The owner can pause. The owner cannot withdraw customer
funds.

The coordinator assigns quotes, clears an assignment that never started
payment, binds the provider reference, and opens reconciliation. The
customer deposits, creates an order, reopens a verified failure, cancels,
and withdraws available funds. The attestor signs success and final-failure
attestations. Anyone may submit that signature. The recovered signer must
be the attestor and must not be the settler on the attestation.

The registry owner sets the vault once. Only that vault reserves or
releases bond. A settler registers its own account, deposits, withdraws
unreserved bond, and activates itself.

Pause blocks new deposits, orders, assignments, payment starts, bond
deposits, and new reservations. It does not block reconciliation,
settlement, verified failure, cancellation, release, or withdrawal of
funds that are already free.

## Invariants

- Vault token balance is at least customer available plus locked funds.
  `customerLiability` tracks that sum.
- Registry token balance is at least `totalRecordedBond`.
- Reserved bond is never greater than total bond.
- An order releases settlement funds once, through `SETTLED`.
- An order returns locked funds once, through `CANCELLED`.
- `PAYING` and `RECONCILING` cannot start another attempt.
- A bad signature, the wrong role, or a stale quote does not move funds.
- An attestation for a different attempt does not settle the current one.
- A provider reference hash cannot be reused.

There is no bond slashing.

## Known limitations

- One settlement token per vault. Fee-on-transfer tokens are rejected.
- The attestor is trusted. A bad attestation can settle or fail an order.
- The coordinator is trusted to bind the provider reference it actually uses.
- Daily spend and slippage limits are off chain. The vault enforces the
  locked authorization, not the execution policy.
- ENS namehash is stored and not proven.
- No proxy and no payout-provider client. JEV is advisory and is off unless `JEV_ENABLED=true`. The treasury engine does not broadcast a swap.
- HCS stores an audit copy. A publication failure does not settle or unsettle an order. The in-process journal is not exactly-once. EX-03 owns durable publication.
- These contracts have tests, not an audit.

## Unresolved

- The Hedera testnet token address and its decimals.
- The reference rate used to enforce `maxSlippageBps`. The field is
  checked only for the range 0 to 10_000.
- Live sandbox evidence and verifier configuration. Confirm exact response
  fields/status codes with the provider before enabling payout execution.
Unused authorization returns to available balance at settlement or at a
safe cancellation, not at assignment.
