# Rapyd Sandbox receipts

These records describe simulated payout outcomes. Amounts and timestamps come from the original receipts or reconciled provider records. Bank details, account names and internal identifiers have been removed.

| Record | Provider status | Source, recipient and reconciled debit | Scope |
| --- | --- | --- | --- |
| Dec 13 2026 USD receipt | **Completed**, 22:35 UTC | $4.50 sent and $4.50 received. The screenshot displays the sent and received values. | Historical Sandbox payout. The original settlement record ties it to a separate collection. [Provider screenshot](screenshots/usd-sandbox-completed-dec13.png) |
| Dec 15 2026 USD settlement | **Completed**, 21:29:34 UTC | 2.00 Devnet USDC collected. $2.00 sent and $2.00 paid. Provider wallet debit reconciled to $2.00. Completion caused no additional debit. | Integrated checkout and individually authorized Sandbox payout. The [held checkout screenshot](screenshots/usd-checkout-collection-finalized.png) shows the earlier finalized collection state. Completion comes from the later reconciled provider record. |
| Dec 10 2026 INR receipt | **Completed**, 21:13 UTC | ₹100.00 displayed. Source debit is unavailable from this receipt. | Historical Sandbox receipt. [Provider screenshot](screenshots/inr-sandbox-completed-dec10.png) |
| Dec 15 2026 INR payout | **Completed**, 22:29:16 UTC | ₹100.00 paid, $1.18 debit reconciled. No fee was observed and completion caused no additional debit. | Isolated provider test with no customer USDC collection. The earlier confirmation left the provider record in Created state and the later independent read recorded completion. |

See the [Solana transaction inventory](TRANSACTIONS.md) for the on-chain USD collection. INR remittance and refunds were exercised together in a local test environment.
