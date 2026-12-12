# Payblo agent instructions

Payblo is a two-person hackathon project. Agents compete to settle
cross-border payouts through a shared on-chain vault. The first demo is
USDC-to-INR on Hedera testnet with Cashfree sandbox payouts. Payroll uses
the same settlement engine later.

Read this file before changing the repo. Implement only the phase you were
asked for. Do not start the next phase on your own.

## Git

- Origin is `https://github.com/Maheshsiddu29/Payblo.git`. Do not point it
  somewhere else.
- Do not push, force-push, merge, open pull requests, or publish releases
  unless the user explicitly asks.
- Do not rewrite history or use destructive checkout, reset, or clean.
- Do not change global Git configuration.
- Do not commit unless the user explicitly asks. Never commit secrets,
  private keys, or real `.env` files.
- If the user asks for a commit, do not add a co-author trailer.

## Payblo 2.0 boundary

Payblo 2.0 development (Solana payments) follows `docs/v2/`. Where those
documents conflict with the legacy rules below, they win. In short:

- New code goes in `packages/shared/src/v2/`, `apps/api/src/v2/`,
  `apps/api/src/solana/`, `apps/api/src/market/coingecko.ts`, migrations 014
  and later (tables prefixed `v2_`), and web routes chosen by the frontend
  owner.
- Legacy Hedera modules (vault, settler agents, HCS, treasury, Cashfree) are
  frozen. Do not delete them, extend them, or import them from v2 code. The
  modules v2 may import are listed in `docs/v2/ARCHITECTURE.md`.
- Solana, Jupiter and CoinGecko dependencies may be added for v2, with pinned
  versions and one lockfile change at a time.
- Ownership: Claude owns core (`feat/core`); Codex owns frontend
  (`feat/frontend`). See `docs/v2/DEVELOPMENT.md`.
- Astra produces the visual design; Codex implements approved designs. Do
  not hold back backend work waiting for visual design.
- UI follows the tokens in `docs/v2/UX.md`:
  - indigo, midnight navy and lavender palette; Inter with tabular numbers;
  - neutral status text, with status colour only in icons and restrained
    animations;
  - a mobile-first PWA served over HTTPS.
- Project management is private. Never commit its URLs or private evidence.
- Do not add a licence file, or images and fonts of unknown origin, without
  owner approval.

## Stack

Stay inside this stack unless the user approves a change.

- Contracts: Solidity, Foundry, OpenZeppelin only when a contract needs it.
  Target the Hedera EVM testnet (Prague).
- API: Node.js, TypeScript (strict), Fastify, PostgreSQL when persistence
  starts. Hedera SDK and viem when chain integration starts.
- Web: Next.js, TypeScript, Tailwind CSS.
- Research: Python, added when there is research code to run.
- One JavaScript package manager: pnpm, with one lockfile.
- Pin dependency versions.

Do not add Redis, Kafka, Kubernetes, LangChain, LangGraph, or another
service. Do not split the API into microservices. Do not add a wrapper,
interface, factory, or util file that has no concrete job. Do not add a
file for every small function. Do not leave empty directories or
`.gitkeep` files. Do not add sample contracts, fake addresses, or fake
ABIs.

`packages/shared`, `deployments`, and `research` appear when they hold
real code or evidence.

## Names

Use short names that say what the thing is.

- Solidity types, events, and errors: PascalCase. Functions and variables:
  camelCase. Constants: UPPER_SNAKE_CASE.
- TypeScript types and React components: PascalCase. Functions and
  variables: camelCase. Constants: UPPER_SNAKE_CASE.
- Python modules, functions, and variables: snake_case. Classes:
  PascalCase. Constants: UPPER_SNAKE_CASE.

Money is an integer. Put the unit in the name when it would otherwise be
ambiguous: `amountUsdc`, `amountInrPaise`, `feeBps`, `expirySeconds`.

## Document every function

Write the comment immediately above the function.

TypeScript and JavaScript, including route handlers and React components:

```ts
/**
 * What it does, in one or two sentences.
 *
 * Inputs:
 *   name - Meaning and units.
 *
 * Returns:
 *   Meaning and units.
 *
 * Errors:
 *   ErrorType - When it is raised. Use "None" if it does not fail.
 */
```

Python uses the same four points as a `#` comment, with type hints on
every parameter and return value.

Solidity uses NatSpec on the contract, state, structs, events, errors,
constructor, and every function, including internal and private:

- `@notice` what it does
- `@dev` invariants, access, state changes, external calls, rounding,
  and revert conditions
- `@param` and `@return` with meaning and units

Prefer custom errors. Do not invent NatSpec tags. Do not write comments
that only repeat the next line.

## Errors, security, tests

- Handle failures you expect. Do not use an empty catch or return a fake
  success. Do not retry a financial operation blindly.
- Validation errors and infrastructure errors stay distinct.
- Logs must not include secrets, private keys, or raw UPI identifiers.
- Secrets come from the environment. `.env.example` contains placeholders
  only.
- Signing keys never go to the frontend or to an LLM.
- Do not invent transaction hashes or deployed addresses.
- Do not send mainnet transactions. Do not broadcast a deployment unless
  the user explicitly asks, and never during a foundation-only task.
- Do not pretend a mock integration is live.

Tests check behavior. Name the condition in the test name. Cover invalid
input. Use Foundry for contracts and `node:test` for the API. Do not
delete or weaken a test to make a suite pass. Report the real result,
including failures.

## Phase 0 boundary

Phase 0 is the workspace, Foundry config, `GET /healthz`, the landing
page, env example, and these docs. It does not include settlement logic,
agent strategies, payment providers, or a deployment.

## Phase 1 boundary

Phase 1 is the shared protocol in `packages/shared`, the Solidity
interfaces, and `docs/PROTOCOL.md`.

## Phase 2 boundary

Phase 2 is `SettlementVault` and `SettlerRegistry`, plus their tests.
Do not add JEV, ENS proof, Uniswap, Cashfree, or a deployment unless asked.
