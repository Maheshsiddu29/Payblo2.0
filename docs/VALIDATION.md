# Validation

The qualification records below are tied to the frozen [application source](PROVENANCE.md).

## Funding decisions

An independent evaluator reviewed a frozen synthetic benchmark of 80 cases. The original implementation passed 73/80. The revised implementation passed 79/80, with zero critical failures in evaluated candidate paths, zero ineligible recommendations and zero new regressions against baseline. This is a fixed test set, so the score does not estimate production payment success.

The evaluator reviewed the earlier 71 database-backed tests without re-executing them. A separate integrated local financial run executed and passed its full 182-test gate.

## Local integrated verification

| Suite | Passed | Failed | Counted skips |
| --- | ---: | ---: | ---: |
| Core with a local Solana validator | 940 | 0 | 2 |
| Database-backed financial gate | 182 | 0 | 0 |
| Focused financial, migration, signing and funding checks | 99 | 0 | 0 |
| Shared package | 175 | 0 | 0 |
| Web unit tests | 130 | 0 | 0 |
| Chromium and desktop WebKit regressions | 34 | 0 | 0 |

The financial and focused suites overlap other counts. The two Core skips were an optional invoice load test and a payout-dispatch latency measurement. Legacy live Uniswap and SaucerSwap suites were skipped at suite level because their RPC settings were absent. Browser regressions covered scanner behavior (12), merchant checkout (16), invoice access (2), personal payment receipts (2), and quote expiry and refresh (2). Type checks and the API, shared and Webpack builds also passed in qualification.

A rehearsal on the previous local DB schema rejected migrations without approval, applied both expected changes once and found nothing left to apply on a repeat. The network evidence in the [transaction inventory](demo-evidence/TRANSACTIONS.md) comes from separate recorded test and mainnet runs.

## Checkout timing

With quote delivery held for 750 ms in a controlled test, starting the balance read alongside the quote made the balance visible 798 ms before the delayed quote in Chromium and 772 ms before it in desktop WebKit. These are controlled observations. The test measured neither live payment latency nor physical iPhone behavior. A physical iPhone retest remains pending for the submitted checkout.

## Hosted verification

The qualified Devnet release is live. After deployment, the browser smoke run passed 36/36 checks in Chromium and 28/29 in desktop WebKit. The WebKit check failed on trailing whitespace in a navigation label. Those runs exercised wallet sign-in, receipt recovery and checkout entry points without signing a transaction. A separate live wallet session confirmed that direct USDC, sponsorship and payment codes are enabled, and that payouts, INR execution, SOL conversion, lending and the optional advisor are disabled. The session also reported held USD Sandbox test collection enabled for eligible merchant setups. The live balance endpoint returned a USD valuation.

Physical iPhone QR acceptance remains open. The shipped backup paths are the QR image picker, payment code and payment link.
