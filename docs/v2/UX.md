# Payblo 2.0 UX baseline

**Owner:** frontend (Codex), with owner approval in PB-03.
This file records the starting point and the constraints from the [handbook](Payblo_2_Architecture_and_Roadmap.md) §4.
The design lock happens in PB-03, before any UI is implemented.

## What exists today (legacy web app)

- **Shell:** a desktop sidebar workspace with a 198 px rail. Navigation: Payments, Activity, Contacts, Agents, Memory, Notifications. See `apps/web/app/globals.css` and `apps/web/components/workspace.tsx`.
- **Look:** espresso and peach theme with gradients. Fonts: Open Sans and Azeret Mono, self-hosted under SIL OFL; licence texts are in `apps/web/public/payblo/`.
- **Assets:** logo, mark, backdrops and voice "orb" images in `apps/web/public/payblo/`. The owner should confirm the provenance and licence of the raster images before public release.
- **Reusable pieces to evaluate:** the voice and conversation layer (`apps/web/lib/`), payment records, contacts and payment requests, and the same-origin API proxy with its sealed session cookie (`apps/web/app/api/payblo/[...path]/route.ts`).
- **Not mobile-first.** There is no PWA manifest, no Solana wallet connection and no QR scanning.

## v2 constraints

- A mobile-first hosted PWA. Navigation: Home, Activity, Profile.
- Home actions: Scan, Send, Request. Review has one primary Pay button. Receipts show crypto and fiat status separately.
- No invented balances, prices or contacts. Empty, loading, offline, failure and permission-denied states are all designed.
- Accessibility: WCAG AA contrast, visible focus, 48 px touch targets, reduced motion, safe areas. Test at widths of 320, 375, 390 and 430 px.
- The proposed palette and type scale are in handbook §4. Check them against the existing brand before overriding it.
- The merchant view is a full-screen QR code with amount and live status.
