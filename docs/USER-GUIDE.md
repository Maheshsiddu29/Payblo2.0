# User guide

## Connect and fund a test wallet

1. Set Phantom to **Solana Devnet** and use a dedicated test account. Open the [demo](https://payblo-demo.vercel.app), select the wallet and approve the sign-in message. A payment requires its own approval.
2. At the [Circle Testnet Faucet](https://faucet.circle.com/), choose **USDC** and **Solana Devnet**, paste the payer's public address, complete the challenge and request test USDC. Circle currently lists 20 test USDC per address and network every two hours.
3. Return to **Home** and check the Devnet wallet balance. If the review shows a sponsored payment, the payer can have zero SOL. If sponsorship is unavailable, use Devnet SOL for a supported customer-paid route or use the presenter's funded demo wallet.

## Send USDC

1. Open **Send → Wallet address**.
2. Paste the recipient's Devnet Solana address and enter the amount. Choose **Review transfer**.
3. Check the address, amount and fee coverage. Choose **Send USDC** and approve in your wallet.
4. Wait for the finalized receipt or reopen the submitted payment in **Activity**. Pending and confirmed states can appear before finality.

## Accept and pay an invoice

1. Connect the receiving wallet in a separate wallet profile. Open **Accept → Crypto payment** and enter the amount and merchant label.
2. Share the resulting payment link, six-digit payment code or QR.
3. In the payer session, open the link, or use **Scan & Pay → Enter payment code** or **Choose QR image**. The camera control may read **Open camera** or **Take photo of QR** depending on the browser. Use a fresh invoice if the quote expires.
4. Check the merchant, the amount they receive, your exact debit and the network fee. Open **Funding details** when available to see price context. Choose the payment action and approve the wallet transaction once.
5. Return to **Activity** to reopen the payment. The merchant can check the matching invoice and confirm the final credit.

## Sandbox bank payments

- **Accept → Fiat payment** is available for authorized merchant Sandbox tests with a verified destination. The USDC collection can finalize while the payout stays on hold. Earlier completed USD Sandbox receipts represent simulated bank delivery.
- **Send → Bank account** is the INR personal remittance path in the locally qualified configuration. Choose a verified Indian recipient, enter INR and select **Review sandbox remittance**. Review the recipient amount, estimated and maximum USDC cost, expiry and any refund that may follow reconciliation. Execution is disabled on the public demo.
- The checkout keeps each payment tied to its own funding options. Devnet does not provide a Jupiter SOL conversion route. See [availability and evidence](demo-evidence/README.md).
