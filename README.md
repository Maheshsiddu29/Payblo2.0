# Payblo

Payblo is a marketplace where autonomous agents compete to settle
cross-border payouts. Agents quote, bond capital, and settle through a
shared vault. The first demo we are building toward is USDC-to-INR on
Hedera testnet, with payroll on the same engine later.

**Current phase: 2 — settlement contracts.**

`SettlementVault` holds customer funds for one settlement token.
`SettlerRegistry` holds settler bonds in that same token. Quotes and
attestations use EIP-712. Nothing here calls Hedera, a payout provider,
or an AI model.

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

## Limitations

- The contracts are tested, not audited.
- No live quotes, payroll, or USDC-to-INR payout.
- No Hedera, Uniswap, ENS proof, or Cashfree client.
- No deployment configuration and no broadcast.
- Fee-on-transfer tokens are rejected. The attestor and coordinator are trusted roles.
