# Payblo 2.0 architecture

**Status:** Baseline only. Nothing in this document is implemented on Solana yet.
**Source of decisions:** the [handbook](Payblo_2_Architecture_and_Roadmap.md), revision "Proposed lock v1.0, 12 December 2026", together with the owner decisions of 12 December 2026 recorded in this folder.

- Design decisions are in [UX.md](UX.md); they supersede handbook §4.
- Project management is kept in a private workspace that this repository does not link to.
- Where the handbook and a later reviewed decision disagree, the later decision wins and these files are updated.

## Product

Payblo 2.0 makes eligible crypto assets spendable through everyday merchant payments and remittances.
The flow is: connect wallet → Scan, Send or Request → review the exact payment → one signature → verified receipt.

Priorities, in order:

1. Secure and reliable payment execution.
2. Verified on-chain confirmation, targeting 1–2 seconds. This is a target to measure, not a guarantee.
3. Minimal interaction and sponsored network fees.
4. Live CoinGecko market intelligence.
5. A consumer-grade mobile UI.
6. A demo that judges can run on their own.

The client is a mobile-first PWA served over HTTPS. Acceptance is shown on a real phone paying a real merchant view. The visual system is defined in [UX.md](UX.md).

## Repository layout

The repository holds two systems. They share infrastructure but not payment logic.

| Area | Status | Location |
|---|---|---|
| Legacy settlement marketplace (Hedera EVM vault, settler agents, HCS receipts, Uniswap/SaucerSwap treasury, Cashfree) | Frozen. Kept for history and reference. Do not extend it. | `contracts/`, `apps/api/src/{agents,chain,dex,integrations}/`, `apps/api/src/market/{live,auction,fx,policy}.ts`, `apps/api/src/{intents,orders,quotes,attestor}.ts`, migrations 001–013, `apps/web/app/{pay,lock,orders}/` |
| Payblo 2.0 Solana payments | New work | `packages/shared/src/v2/`, `apps/api/src/v2/`, `apps/api/src/solana/`, `apps/api/src/market/coingecko.ts`, migrations 014 and later (tables prefixed `v2_`), web routes chosen by the frontend owner |

v2 code may import only these legacy modules, all of which were reviewed in PB-00:

- `apps/api/src/db.ts`: transactions and owner locks.
- `apps/api/src/jobs.ts` and `apps/api/src/worker.ts`: durable jobs, leases and effect fencing.
- `apps/api/src/providers/payout.ts` and `apps/api/src/providers/rapyd.ts`: Rapyd, sandbox only (see Fiat payouts).
- `apps/api/src/intelligence/jev.ts`: the JEV client, behind a new v2 question shape.
- `apps/api/src/memory.ts` and `apps/api/src/customers.ts`: only after they are re-keyed to v2 wallets.
- `packages/shared/src/amounts.ts` and `packages/shared/src/errors.ts`.

v2 code must not import:

- the settler agents or the auction (`agents/`, `market/live.ts`);
- the vault, observer or HCS (`chain/`, `integrations/hcs.ts`);
- the treasury (`dex/`);
- the EIP-712 protocol (`packages/shared/src/protocol.ts`, `eip712.ts`).

The legacy agents are strategies that Payblo itself operates. They must not be presented as independent competing bidders.

## Payment engine (target)

- **Payment intent:** recipient, destination type, mint, integer amount, unpredictable reference, expiry, optional merchant request. Idempotent per owner key.
- **Quote:** executable bounds that bind wallet, network, recipient, amount, mint, maximum debit and expiry.
  - CoinGecko data is indicative only.
  - Jupiter quotes set the execution bounds for conversion routes.
  - A route that is not supported is refused. It is never silently degraded.
- **Prepare:** the server builds the unsigned transaction and simulates it before the user signs.
- **Submit:** the server checks the exact signed bytes against what it prepared, then adds the restricted fee-payer signature only if the policy allows.
  - The signed transaction's identity is stored before broadcast.
  - Retrying resends the same bytes. A payment is never re-signed or paid twice.
- **Finality:** a receipt needs the finalized signature, the expected mint, amount, recipient, unique reference and transfer effects. An RPC acknowledgement is not a receipt.
- **States:**
  - Payment: `CREATED → QUOTED → READY → SIGNING → SUBMITTED → CHAIN_FINALIZED`, plus explicit failed, cancelled, expired and unknown states.
  - Payout, separate from the payment: `NOT_REQUIRED | PAYOUT_PENDING → PROVIDER_ACCEPTED → PAYOUT_CONFIRMED | PAYOUT_FAILED | REQUIRES_REVIEW`.
- **Intelligence:** a fast path for direct USDC with no blocking LLM call.
  - JEV may rank or explain feasible alternatives, using real evidence only.
  - JEV cannot change amount, recipient, mint, fees or authorization.
  - No LLM call is made after the user authorizes.

## Proposed API (to be locked in PB-02)

| Endpoint | Purpose |
|---|---|
| `POST /v2/payment-intents` | Validate recipient and amount. Requires an idempotency key. |
| `POST /v2/payment-intents/:id/quotes` | Real, bounded funding and payout options. |
| `POST /v2/payment-intents/:id/prepare` | Unsigned transaction and its expiry. |
| `POST /v2/payment-intents/:id/submit` | Verify the signed bytes, sponsor if approved, send once. |
| `GET /v2/payment-intents/:id` | Durable chain and payout status. |
| `GET /v2/payment-intents/:id/receipt` | Verified amounts, reference, fees and evidence. |
| `GET /v2/merchant/requests/:reference` | Public, minimal order status. |
| `POST /v2/providers/rapyd/webhook` | Authenticated, deduplicated and reconciled. |

Errors carry a stable code, a user-safe message, a retryability flag and a trace ID.

## Fiat payouts

The Rapyd adapter in this repository is hard-wired to the Rapyd **sandbox** (`providers/payout.ts`).

- A sandbox response is not a bank credit.
- Fiat delivery may be claimed only with an approved live provider, an approved corridor, a funded account and evidence of actual delivery.
- Without those, Payblo 2.0 ships labelled USDC settlement.

## Known gaps (from PB-00)

None of these exist yet:

- Solana dependencies or transaction code.
- A Jupiter client.
- A CoinGecko client.
- A fee-payer policy.
- Wallet-signature sessions. Today the API uses static bearer tokens from `API_TOKENS`.
- `/v2` routes or tables.
- Latency instrumentation.
- A mobile PWA shell.
- A public merchant status endpoint. The status the API returns is neutral, machine-readable state; the UI renders the wording and the icon.
