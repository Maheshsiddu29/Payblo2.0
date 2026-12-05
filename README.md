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

Eligibility rejects a bad signature, the wrong order, attempt, commitment, or asset, an expired quote, a stale FX rate, a fee or debit above the customer limits, and an agent that is inactive or short of bond or simulated fiat. ENS is not resolved. The vault remains the on-chain authority.

BEST_PRICE ranks by recipient paise. Hard eligibility limits still apply, and risk or latency do not change that ranking. BALANCED and CONSERVATIVE subtract a failure penalty and a latency penalty, at 1x and 4x. The failure rate is `(observed final failures + 1) * 10_000 / (observed terminal samples + 20)`. The prior is one failure in twenty samples, which is 500 bps. Pending, unknown, and synthetic rows are not samples. A settler's own quoted risk is not this rate. Equal scores break toward the lower fee, then the settler address, then the quote id. Quote nonces are random 256-bit values, so a restart does not reuse a counter. No eligible quote abstains. `executionStatus` is `NOT_EXECUTED`.

## Limitations

- The contracts are tested, not audited.
- No live quotes, payroll, or USDC-to-INR payout.
- No Hedera, Uniswap, ENS proof, or Cashfree client.
- No deployment configuration and no broadcast.
- Fee-on-transfer tokens are rejected. The attestor and coordinator are trusted roles.
