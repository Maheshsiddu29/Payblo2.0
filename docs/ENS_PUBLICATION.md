# DEMO-04A ENS publication and renewal

Run this flow from the Payblo-integration checkout. It reads the approved JSON
from `/private/tmp/payblo-demo04a-ens-approval.json`, uses Ethereum Sepolia
(chain ID `11155111`) for ENS writes and uses read-only Hedera testnet (chain
ID `296`) calls for registry verification. The standalone tool starts no
Payblo workers and requires no API secrets or signing keys.

## Publish with MetaMask

1. Start the tool from the integration repository root with Node 22 or later.

   ```sh
   node apps/api/scripts/ens-publication.ts
   ```

2. Open `http://127.0.0.1:4174` in the Chrome profile with MetaMask. Select
   Sepolia and owner `0x3A0428c3eB806DbC2bB1816526c4374055013648`. Connect
   the account, then request a fresh preflight.
3. Review the destination, the three text values, the exact calldata, the
   nonce, and the fee fields. Open the MetaMask confirmation for that
   transaction. Confirm only if the wallet's chain, account, destination,
   value, data and fee terms agree with the reviewed request. Keep the gas
   fields as reviewed and reject the prompt if MetaMask changes the request.
   The transaction fee caps are 0.005 Sepolia ETH individually and 0.015
   Sepolia ETH across the batch. Native transfer value is zero.
4. Wait for the successful receipt, exact transaction and record reads to
   verify on both Sepolia RPCs. The page then allows you to preflight the
   next name. Continue from alpha to beta to gamma. The final report gives
   the receipt hashes, Etherscan links, actual fees, exact record strings and
   the live identity verdict from each RPC.
5. If the confirmation window closes with an unknown outcome, look up the
   original transaction in MetaMask activity. Use its exact Sepolia hash in
   the page's recovery field. The journal retains the pending request across
   reloads and restarts. Resolve the existing request before opening another.

## If MetaMask changes the transaction

Reject any prompt that upgrades the account to a smart account or bundles
the request. An EIP-7702 transaction can install account delegation while
still publishing the requested ENS records. The flow keeps a changed mined
transaction in the journal and blocks the next publication. Check the
receipt, destination, calldata, authorization and owner code on both
Sepolia RPCs. A separate read of Payblo admission can confirm which
records are live. Preserve the original hash and approval record when
reconciling the outcome. Switching back to a standard account sends a
separate Sepolia transaction that requires its own approval.
[MetaMask smart account documentation](https://support.metamask.io/configure/accounts/switch-to-or-revert-from-a-smart-account/)

## Resume with the approved gamma-only publication

After the explicit gamma-only approval, start the local tool with
`node apps/api/scripts/ens-publication.ts --gamma-only`. It retains the
original stopped journal, rechecks the historical beta receipt on both
Sepolia RPCs, counts both earlier fees, and verifies that alpha and beta
already have the exact approved ENS records. The gamma-only run pins the
owner's existing delegation state and requests one direct type-2 call to the
Permissioned Resolver. A direct call uses the owner's normal transaction
signature and leaves the delegation in place. [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702)

In MetaMask, use the owner account's Sepolia ETH for the network fee and
check the destination and raw transaction details before confirming.
Reject sponsored fees, bundling and account authorization prompts.
After gamma mines, the tool checks the transaction and all three identities
on both Sepolia RPCs.

## Pinned ENSv2 contracts

| Dependency | Sepolia address or code hash |
| --- | --- |
| ENSv2 read resolver | `0x24e1d8e068620b647ca097f961a61055f4f42d72` |
| ENSv2 read resolver runtime code hash | `0xba000662dd1e21589f13962b7d6c23638d040698cb74006e1f9d78fd10a74753` |
| ENSv2 `.eth` registry | `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` |
| `payblo.eth` subregistry | `0x64b05b26f97c0d5159a70f7a55d0e00e28a4f3d9` |
| Permissioned Resolver proxy | `0x37b2b0b33669388798a89e3db3e5a490fb2622dd` |
| Permissioned Resolver implementation in the EIP-1967 slot | `0x115eb53f0c60696633855f90b138178fb40b2b2c` |

Payblo's verifier resolves text through the pinned ENSv2 reader and compares
its returned resolver with the subregistry entry. On December 9, 2026 the
shared Universal Resolver at `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`
routed through an older registry tree. Before writes, the local tool checks
the pinned read resolver bytecode, registry route, owner and the write
proxy implementation on both independent Sepolia RPCs. Changed routing or
implementation requires a new review and simulation. [ENSv2 deployment documentation](https://github.com/ensdomains/contracts-v2/blob/main/contracts/README.md)

The approved write format is `multicall(bytes[])` with one DNS-encoded
`setText(bytes,string,string)` per approved key. The owner must have root
`ROLE_SET_TEXT` (`hasRoles(0, 16, owner)`). The maximum fee is
`gasLimit * maxFeePerGas`. The actual fee is
`gasUsed * effectiveGasPrice` from the successful receipt.

## Renew before expiry

The DEMO-04A signatures expire on December 23, 2026 at 5:10:16 p.m. Pacific
time (December 24 at 01:10:16 UTC, Unix `1798074616`).

1. Read the parent and agent ENS expiry, routed resolver, and each agent's
   registered account and available bond. Verify the current binding. Obtain
   separate approval if either ENS registration also needs renewal.
2. Pick an expiry in the future and at or before the earlier finite parent
   and agent ENS expiry. Have the registered Hedera settlement account sign
   a fresh EIP-712 `IdentityBinding`. The domain is `Payblo`, version `1`,
   chain ID `296`, with the configured SettlerRegistry as
   `verifyingContract`. Sign the exact ENS namehash, chain IDs `11155111`
   and `296`, settlement account, registry, binding version `1`, purpose
   `payblo.settler.v1`, and new expiry. Recover the signer and match it to
   `payblo.account`.
3. Prepare a new approval package for the exact text and calldata.
   When the account and registry stay the same, update only
   `payblo.binding`. The DEMO-04A tool is tied to the original approval
   digest, so a renewal requires a separately reviewed transaction flow.
4. Check each successful receipt and compare the exact text through both
   Sepolia RPCs. Run `resolveIdentity` and `discoverAgents` against live
   reads to verify the namehash, signer, registry and domain, binding expiry,
   active registration, available collateral and admission.
