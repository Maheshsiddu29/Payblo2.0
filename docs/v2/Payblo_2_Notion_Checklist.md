# Payblo 2.0 — Delivery checklist

Import as Markdown in Notion. Mirror this file in the repo; no automatic sync implied. All tasks below start Not started. Check a box only after acceptance evidence and applicable review are recorded. P0 = launch-critical; P1 = conditional; P2 = later. No real-money transaction or production publication without owner approval.

## Dec 12 | Foundation and lock
- [ ] **PB-00 | P0 | Claude** — Reconcile local source baseline. Record branch/SHA, worktrees, dirty files, existing components, prior submission and reuse map. No destructive changes. Evidence: baseline report.
- [ ] **PB-01 | P0 | Claude + owner | PB-00** — Verify organizer eligibility/deadline, CoinGecko, Solana RPC, Jupiter, JEV, Rapyd method/environment and funded sponsor access (read-only checks). Determine allowed assets/jurisdictions. Evidence: redacted actual responses, versions, blockers. No secrets.
- [ ] **PB-02 | P0 | Claude + Codex | PB-00** — Lock API schema, integer amounts, quote binding, state machine, DB uniqueness, owner boundaries. Evidence: reviewed spec and migration plan.
- [ ] **PB-03 | P0 | Codex + owner | PB-00** — Audit existing UI and brand; lock palette, typography, components, responsive navigation and all user/error flows. Evidence: approved UX spec, not a mock payment.
- [ ] **PB-04 | P0 | Claude | PB-01, PB-02** — Implement direct USDC transfer and reference verification on authorized Solana environment. Evidence: real transaction and actual balance deltas.
- [ ] **PB-05 | P0 | Claude | PB-04** — Add bounded fee sponsorship; no SOL needed in payer wallet. Validate exact signed message, instruction/fee/rent policy, sponsor budget, abuse controls. Evidence: approved real transfer from zero-SOL wallet and negative checks.
- [ ] **PB-06 | P0 | Codex | PB-02, PB-03** — Mobile home, wallet connection and real balances/empty/loading states. Evidence: browser run using actual wallet/RPC.
- [ ] **PB-07 | P0 | Codex | PB-02, PB-03** — QR scan/paste, Send and Request screens, exact amount parsing, saved contacts, review and one Pay action. Evidence: actual generated/scanned reference; bad QR/camera denial handled.

## Dec 13 | End-to-end core
- [ ] **PB-08 | P0 | Claude | PB-04, PB-05** — Durable intent, submit/reconciliation and verification; idempotency and expiry handling. Evidence: reload, repeat click, unknown outcome tests with real transaction evidence; no duplicate transfer.
- [ ] **PB-09 | P0 | Codex | PB-05, PB-06, PB-07, PB-08** — Integrate live signing, pending, merchant view and receipt. Evidence: independent customer/merchant real payment journey; no manual developer step.
- [ ] **PB-10 | P0 | Claude | PB-01, PB-02** — CoinGecko live prices, mint metadata, liquidity and depeg/freshness checks; bounded caching and failure behavior. Evidence: timestamped real API responses and route decision affected by market data.
- [ ] **PB-11 | P0 | Claude | PB-10** — Real Jupiter quotes; verify exact amount, max debit, actual fees and atomic composition with sponsorship. Evidence: supported route proof; explicitly block unsupported paths.
- [ ] **PB-12 | P0 | Claude | PB-10, PB-11** — Reuse JEV where useful; numerical comparison, user preferences, verifiable explanation and post-payment outcomes. Evidence: two real alternative quotes or honest single-route output; no fake competing agents; deterministic constraints enforced.
- [ ] **PB-13 | P1 | Claude + Codex | PB-11, PB-09** — Conversion-funded payment (SOL then eligible tokenized assets). Evidence: approved real swap + exact recipient output in atomic transaction; eligibility enforced. If blocked, disable; no simulated execution.
- [ ] **PB-14 | P0 | Codex | PB-09, PB-12** — Real funding choices and quote details, activity and memory/preferences UI. Evidence: actual values and verified receipts, refreshed quotes on expiry, mobile browsers.

## Dec 14 | Qualified extensions and acceptance
- [ ] **PB-15 | P1 | Claude + owner | PB-01, PB-08** — Production INR payout gate: authorized provider/corridor, KYB/compliance, prefunding, recovery and idempotency. Evidence: approved actual bank delivery; sandbox labeled separately and never counted as live. If blocked, no real customer debit for fiat.
- [ ] **PB-16 | P1 | Codex | PB-15, PB-14** — Merchant fiat/remittance UI and distinct payout statuses, genuine beneficiary confirmation. Evidence: complete authorized workflow; otherwise show supported USDC only.
- [ ] **PB-17 | P0 | Claude + Codex | PB-09, PB-14** — Security and reliability review: tampering, replay, expiry, double click, two tabs, reload, disconnect, wrong network, insufficient funds, sponsor exhaustion, stale quote, API/RPC outage; payout duplicate/failure if enabled. Evidence: trace and tests; no mocked acceptance responses.
- [ ] **PB-18 | P0 | Claude | PB-17** — Measure signed-to-submit, signed-to-finalized, merchant notification and scan-to-review p50/p95, sample size, failures; separate network/environment and routes. Evidence: timestamped real transaction log; don't advertise unmet targets.
- [ ] **PB-19 | P0 | Codex + owner | PB-17** — Independent mobile user test, keyboard/focus, camera fallback, contrast, 320/375/390/430px, pending/recovery; fix all blocking bugs. Evidence: observed real sessions, genuine feedback, no invented traction.
- [ ] **PB-20 | P0 | Both + owner | PB-17, PB-18, PB-19** — Release qualification, secret scan, pinned revisions, clean build, actual hosted smoke after explicit deployment approval. Document new feature vs prior submission, actual supported paths, CoinGecko role, limitations, reproduce instructions. Evidence: public URL and working workflow after owner approval.

## Dec 14–15 | Submission
- [ ] **PB-21 | P0 | Owner + both | PB-20** — Record <=3 minute unedited or clearly edited real workflow; real receipts and measured latency; no simulated bank delivery or hidden manual intervention. Confirm links and public repo with owner approval.
- [ ] **PB-22 | P0 | Owner | PB-21** — Submit Consumer Apps entry by verified deadline; preserve submission commit and confirmation. No agent submission without approval.

## Later, not hackathon critical path
- [ ] **PB-30 | P2** — Explicitly authorized embedded wallet/session spending policy: bounded, expiring, revocable; external independent review.
- [ ] **PB-31 | P2** — NFC payment URL tags and native mobile if needed; not card terminal emulation.
- [ ] **PB-32 | P2** — Authorized instant fiat/UPI corridors, merchant guarantee and prefunding with measured delivery and recovery.
- [ ] **PB-33 | P2** — Licensed virtual card program, wallet provisioning, card acceptance at existing merchants, including Uber/DoorDash if eligible.
- [ ] **PB-34 | P2** — More eligible assets/currencies, measured agent learning and model tuning only after benchmark proves benefit.

## Evidence template (copy into each task)

- Task ID / status / owner:
- Started and completed at (UTC):
- Base and result commit:
- Dependencies and scope:
- Changed files:
- Exact test commands and results:
- Live evidence (network, real transaction signature or redacted provider reference, timestamps):
- Acceptance result and reviewer:
- Unverified items, blockers and next step:
- Notion sync status:

**Rule:** Done is an evidence-backed state, not a claim. A blocked task stays Blocked. If Notion is disconnected, report pending sync and update the repository checklist. No private keys, API credentials or bank PII in any evidence.
