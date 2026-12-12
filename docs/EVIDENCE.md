# Evidence

## Integrated implementation

The treasury worker uses dedicated Hedera testnet and Sepolia wallets with
independent inventory. It persists the spending reservation and signed
transaction hash before one submission. It verifies the exact transaction,
receipt, ERC-20 transfers, block balances and gas before recording a
confirmation. The agent dashboard reads these confirmed rows and HCS links
to their evidence digests.

`pnpm --filter @payblo/api preflight treasury-evidence` reads the last
30 treasury actions from PostgreSQL. A submitted or ambiguous hash is an
execution fence. A confirmed row is backed by the stored receipt evidence.

## Local verification

- INT01 runs on an isolated Anvil chain with the actual vault and registry
  and a PostgreSQL schema per run. It verifies the signed auction and ENS
  binding against a scripted ENS RPC, uses deterministic FX rounds, and
  injects the Cashfree test fixture.
- INT01 covers settlement, observer lag at payout start, a verified failure
  and a second attempt, a crash after provider acceptance, and an unknown
  status that retains locked funds. It checks duplicate prevention,
  confirmed attempt observations for memory and the settlement HCS event.
- Treasury regressions use PostgreSQL to check concurrent reservations,
  duplicate fences, cross-day pending exposure, receipt-only completion,
  confirmed dashboard evidence and HCS queue deduplication. Simulated RPC
  tests exercise exact calldata, token flows, gas, and unknown receipts.

## Live verification

PR #7 reported read-only quotes from Sepolia and Hedera testnet and a local
Uniswap fork rehearsal. This integration tested the autonomous policy,
ledger and receipt checks locally. A signed treasury transaction to either
public venue, its actual gas and economic outcome, a full Cashfree sandbox
settlement, and HCS consensus publication are pending. Run the approved
procedure in [Deployment](DEPLOYMENT.md#autonomous-testnet-treasury).
