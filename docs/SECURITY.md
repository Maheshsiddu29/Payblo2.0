# Payment protections

- **Wallet approval.** Sign-in proves control of a wallet. The customer separately approves the exact prepared payment. The payment service checks the returned signature and message before sending it.
- **Exact terms and timed quotes.** Review shows the recipient, debit, fee and funding option. A route with missing required price data or expired terms must be refreshed or refused. The conversion path has minimum output and price-protection checks.
- **Duplicate prevention.** A single-use request and the recorded payment attempt guard repeated submissions. The attempt is persisted before broadcast so the service can recover the existing payment after an interruption. Receipts follow verified on-chain effects.
- **Settlement reconciliation.** The customer authorizes USDC collection. A separate approval controls provider payout execution. The service reconciles the reported provider result and debit. Missing or contradictory evidence goes to a review state.
- **Refunds.** The INR flow tracks verified refundable amounts separately from provider settlement. A recorded refund operation is checked against its actual chain effects before a finalized refund appears in the receipt. An uncertain provider outcome requires resolution before an associated refund proceeds.

Devnet and Sandbox are test environments. The [validation record](VALIDATION.md) describes the scope of engineering checks and the limits of the evidence.
