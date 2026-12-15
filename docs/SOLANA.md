# Solana integration

Payblo connects to a wallet through Wallet Standard. The customer signs a domain-bound sign-in message and then approves each payment in the wallet. The payment request binds the recipient and amount to the prepared transaction. Merchant checkout can be created from a regular recipient wallet and reached by link, code or QR.

## Devnet USDC

For a direct payment, the Solana transaction moves the exact amount of the configured USDC mint. An eligible sponsored payment gives Payblo the network-fee responsibility while the customer authorizes the USDC transfer. The wallet can pay fees on eligible customer-paid routes when configured.

After submission, the API reads confirmation and verifies the finalized transaction effects, including the sender debit, recipient credit and fee. The resulting receipt can be reopened from Activity after a refresh. Devnet records use test assets and their explorer links select the Devnet cluster.

## Mainnet SOL conversion

The gated conversion route uses Jupiter build instructions and combines an exact-in SOL swap and the exact USDC transfer in one Solana transaction. The customer pays the SOL network fee and any applicable account funding. The minimum swap output must cover the payment. Excess USDC stays with the customer. The recorded 1 USDC mainnet payment used a script to sign the customer's transaction. The submission's public Devnet checkout has no executable Jupiter route.

[Transaction records](demo-evidence/TRANSACTIONS.md) · [Jupiter Build API](https://developers.jup.ag/docs/swap/build)
