# Payblo 2.0 development

## Baseline

- **Repository:** `Maheshsiddu29/Payblo2.0`.
- **Baseline commit:** `46b24f7044e2acf6a987a5a3b901e9a668eb93e4`.
  - It is a reviewed snapshot of the Payblo integration work.
  - Its ancestry is preserved from the original `Maheshsiddu29/Payblo` repository.
- **Excluded from the baseline:** internal demo approval packages, all ignored local files, and legacy raster images whose publication rights were not established.

## Branches and worktrees

| Branch | Purpose | Local worktree |
|---|---|---|
| `main` | Verified integration baseline. Changes arrive only through reviewed merges. | `Payblo2.0` |
| `feat/core` | Backend, shared v2 contract, Solana, sponsor, intelligence, database, security (Claude) | `Payblo2.0-core` |
| `feat/frontend` | Web app, mobile UX, design system, wallet UI, browser tests (Codex) | `Payblo2.0-frontend` |

The core and frontend worktrees are created only after the PB-02 API contract is agreed. From the `Payblo2.0` folder:

```sh
git worktree add ../Payblo2.0-core feat/core
git worktree add ../Payblo2.0-frontend feat/frontend
```

## File ownership

- **Core:**
  - `apps/api/**`;
  - `packages/shared/src/v2/**`, frozen after PB-02 and changed only through a reviewed change both owners acknowledge;
  - `apps/api/src/migrations/014+`, with a single schema owner;
  - the server section of `.env.example`.
- **Frontend:** `apps/web/**`, and the `NEXT_PUBLIC_*` section of `.env.example`. Codex implements the visual designs that Astra produces and the owner approves.
- **Coordinated:** root `package.json` and `pnpm-lock.yaml` (one dependency change at a time), and `docs/v2/Payblo_2_Notion_Checklist.md`.

## Setup

Requires Node 22 and pnpm 11.19.

```sh
pnpm install --frozen-lockfile
git submodule update --init        # Foundry libraries
pnpm --filter @payblo/shared build
```

## Tests

| Command | Needs |
|---|---|
| `pnpm --filter @payblo/shared test` | Nothing |
| `pnpm --filter @payblo/api test` | Nothing for the unit suites. The PostgreSQL suites skip unless `TEST_DATABASE_URL` points at a scratch database. The vault ABI checks need `forge build`. The live read suites need `SEPOLIA_RPC_URL` or `HEDERA_TESTNET_RPC_URL`. |
| `pnpm --filter @payblo/web test` | Nothing |
| `pnpm typecheck` | Nothing |
| `forge test --root contracts` | Foundry with solc 0.8.30 (legacy contracts) |
| `pnpm --filter @payblo/api test:e2e` | `TEST_DATABASE_URL` and `anvil` |

Report skipped suites as skipped. Never report them as passing.

## Project management

- Project management lives in a private workspace, which is the source of truth for task status and decisions. Never put its URLs, internal comments or private evidence in this repository.
- `docs/v2/Payblo_2_Notion_Checklist.md` is the public mirror of the task list and the acceptance criteria. Record only redacted, public evidence there.
- When a decision changes, update the affected files in `docs/v2/` in the same change that relies on it.

## Licence and assets

- **No open-source licence has been granted.** Until the owner confirms rights and permission from every contributor, the code is published as source-available with all rights reserved. Do not add a LICENSE file or `license` fields without that confirmation.
- **Third-party material:**
  - The Foundry libraries are git submodules under their own licences (MIT and Apache-2.0).
  - Bundled fonts ship with their SIL OFL licence texts.
- **New assets:** add only assets you created yourself or whose licence permits publication. Record the source of each new image or font in the change that adds it.

## Rules

- No push, merge, deployment, public transaction or spending without explicit owner approval.
- Never commit secrets, `.env` files, evidence, provider payloads or beneficiary data.
- Commit messages carry no co-author trailers.
- A task is Done only when its acceptance evidence exists. See the checklist.
