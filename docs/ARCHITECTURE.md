# Payblo architecture

## Overall application

The Next.js app talks to a Fastify payment engine through a same-origin server proxy. The wallet stays with the customer. PostgreSQL stores requests, quotes, submitted attempts, receipts and payout reconciliation records.

```mermaid
flowchart LR
    Wallet[Solana wallet] <-->|Sign in and approve| Web[Payblo web app]
    Web <-->|Checkout and Activity| API[Payment engine]
    API <--> DB[(Payment records and receipts)]
    API -->|Reference prices| CG[CoinGecko]
    API -->|Submit and verify| Solana[Solana]
    API -. Mainnet conversion .-> Jup[Jupiter]
    API -. Restricted payout .-> Rapyd[Rapyd Sandbox]
```

## Direct crypto payment

```mermaid
sequenceDiagram
    actor Customer
    participant Wallet
    participant Payblo
    participant Solana
    participant Activity
    Customer->>Payblo: Open invoice or enter a wallet address
    Payblo-->>Customer: Show exact USDC and fee terms
    Customer->>Wallet: Approve prepared transaction
    Wallet-->>Payblo: Return customer signature
    Payblo->>Payblo: Verify message and record attempt
    Payblo->>Solana: Send approved transaction
    Solana-->>Payblo: Finalized transfer and fee evidence
    Payblo->>Activity: Record verified receipt
```

Eligible Devnet payments can use a sponsor for network fees. Checkout keeps the record available while finality is pending.

## Asset conversion and payment

```mermaid
sequenceDiagram
    actor Customer
    participant Payblo
    participant CoinGecko
    participant Jupiter
    participant Solana
    Payblo->>CoinGecko: Read fresh SOL and USDC references
    Payblo->>Jupiter: Request exact-input swap instructions
    Payblo->>Payblo: Check price and minimum output
    Payblo-->>Customer: Show SOL input, fees and USDC credit
    Customer->>Payblo: Approve payment in wallet
    Payblo->>Solana: Submit swap and USDC transfer together
    Solana-->>Payblo: Verify finalized debit, fees and credit
```

The conversion path targets mainnet and is off by default. A historical script-signed mainnet transfer verified the mechanism. The Devnet demo uses direct USDC.

## Fiat settlement

```mermaid
flowchart TD
    A[Customer reviews and signs USDC collection] --> B[Solana collection finalizes]
    B --> C[Payout awaits separate approval]
    C --> D[Rapyd Sandbox processes payout]
    D --> E{Provider and debit evidence agree}
    E -->|Yes| F[Update settlement receipt]
    E -->|Unclear| G[Hold for review]
    F -. Unused INR allowance when applicable .-> H[Verify customer refund on Solana]
```

USD merchant settlement has a completed Sandbox example. The INR refund path has local integration coverage. The ₹100 completed provider example ran separately from the customer collection flow. INR merchant settlement is outside the release's available flows.
