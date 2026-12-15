# Source provenance

The application snapshot comes from Payblo release `b03e9b8c95da4821e5f9828577a95883b448e1bf`. The qualified application release is deployed at the [public Devnet demo](https://payblo-demo.vercel.app) with database schema 027. This publication preserves the [existing public history](https://github.com/Maheshsiddu29/Payblo2.0/commits/f555ac29dab0829207210e0d7d75d2f4e055f327/) and adds the reviewed application snapshot. The full development record is preserved separately. The application packages, lockfile and all 27 SQL migrations were copied from that release. Publication removes private operations material and sanitizes infrastructure examples and local test output paths. The source comparison and full release SHA remain available for verification.

The earlier Hedera settlement foundation first appears in `5d7377a` on December 5, 2026. The distinct Long Tail consumer feature begins with direct sponsored Solana USDC payments in `c6d0817` and CoinGecko reference pricing in `56de045`, both December 12. Merchant and consumer work then added USD Sandbox settlement (`a3257cc`), SOL conversion (`e423521`), short checkout codes (`a8d76bb`), INR reconciliation and refund support, and eligible funding comparison (`5a25e0b`, `9df5b4b`). These IDs refer to the preserved development record.

For the older Hedera contracts, a Git checkout can fetch the pinned dependencies with `git submodule update --init --recursive`. With the source ZIP, clone the upstream repositories into the corresponding paths and check out these exact revisions before running the Foundry scripts:

| Path | Upstream revision |
| --- | --- |
| `contracts/lib/forge-std` | [77041d2ce690e692d6e03cc812b57d1ddaa4d505](https://github.com/foundry-rs/forge-std/tree/77041d2ce690e692d6e03cc812b57d1ddaa4d505) |
| `contracts/lib/openzeppelin-contracts` | [cab19933c33c2ad1d4c7a84864a3601dddfd16f3](https://github.com/OpenZeppelin/openzeppelin-contracts/tree/cab19933c33c2ad1d4c7a84864a3601dddfd16f3) |
