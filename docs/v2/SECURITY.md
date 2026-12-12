# Payblo 2.0 security rules

These rules apply to all v2 work.
A passing test suite does not certify production security.

## Keys and signing

- **No private key, seed phrase or signing authority in the browser, in logs, or in any prompt sent to an LLM.**
- Users sign their own payments with their own wallet: one signature per payment.
  - No unrestricted or standing signing authority.
  - Delegated spending (PB-30) needs a separate owner decision and an independent review.
- The fee sponsor is a dedicated key, separate from every legacy key (coordinator, attestor, settlers, treasury). Before it signs, the server checks:
  - the exact message, program IDs, accounts, authorities and address lookup tables;
  - fees, rent and permitted effects;
  - per-payment and per-period spending caps, rate limits and the emergency disable switch.
- **No mainnet transaction** without the owner approving the exact amount, recipient, network and fee.

## Data

- Secrets come from the server environment only. Nothing secret goes in `NEXT_PUBLIC_*`.
- `.env*` (except `.env.example`), `evidence/`, `.vercel/`, database dumps and keys are gitignored. Keep it that way.
- No personal data in on-chain memos or public references.
  - Recipient identifiers are stored encrypted (AES-GCM; see `intents.ts`, `customers.ts`).
  - Raw bank data never goes into an LLM prompt.
- Merchant references are unpredictable. The public status endpoint shows only minimal order state.
- Do not commit provider payloads, beneficiary or sender IDs, or internal approval packages. They stay in the ignored `evidence/` folder.

## Integrity

- Money is an integer, or exact decimal math in shared code, never a JS float.
- Quotes and authorizations bind wallet, network, recipient, amount, mint, expiry and maximum debit.
- Database uniqueness on the intent idempotency key, the reference, the transaction signature and the provider reference, with row-locked state transitions.
- Webhooks are signature-verified and deduplicated, then reconciled with an independent status read.
- An unknown outcome is reconciled. It is never retried blindly.

## Release negative cases (PB-17)

Each of these needs a trace or test from real validators or providers, never a mocked acceptance response:

- tampered amount, recipient, mint or fee payer;
- unapproved instruction;
- expired quote or blockhash;
- double click, two tabs, reload or disconnect;
- wrong wallet or network;
- insufficient funds, or a wallet with no SOL using the sponsor;
- sponsor exhausted;
- stale CoinGecko data or no route;
- RPC outage;
- reverted or unknown transaction;
- duplicate or failed payout;
- unauthorized record access;
- unsupported QR code or denied camera.

## Honesty

Do not fabricate or simulate any of the following in the live app:

- balances, prices, quotes, transaction hashes or receipts;
- providers, bids, learning or traction.

Label sandbox and testnet evidence as such.
