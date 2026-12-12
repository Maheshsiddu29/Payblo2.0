# Payblo 2.0 UX baseline

**Owners:** visual design by Astra; implementation by the frontend owner (Codex) from approved designs; final approval by the project owner.
Visual design runs alongside technical development and does not block it.
**Decision status:** These design requirements are the owner's decisions of 12 December 2026.
They **replace** the palette and typography proposed in the [handbook](Payblo_2_Architecture_and_Roadmap.md) §4, which suggested forest green.
The rest of handbook §4 (flows, states, accessibility) still applies unless it is changed here.
Project management happens in a private workspace. Do not link to it from this repository.

## Design tokens

| Token | Value | Use |
|---|---|---|
| `indigo` | `#6065F5` | Primary actions, focus, selected state |
| `midnight` | `#111322` | Dark surfaces, primary button text contrast partner |
| `text-primary` | `#191D35` | Body and headings |
| `text-secondary` | `#62677B` | Metadata, labels, helper text |
| `lavender` | `#E9E8FF` | Accent backgrounds, selected rows |
| `ice` | `#E9F7FA` | Informational backgrounds |
| `canvas` | `#F6F7FC` | App background |
| `white` | `#FFFFFF` | Cards and sheets |
| `border` | `#E0E3EE` | Dividers and input borders |

Check every text and background pair for WCAG AA contrast before use.
If indigo fails as a text colour at small sizes, keep it for fills and icons.

### Typography and numbers

- **Inter.** Self-host it under the SIL Open Font License and ship the licence text next to the font file.
- Use **tabular numbers** (`font-variant-numeric: tabular-nums`) for every amount, rate, fee, time and reference.

### Transaction status

- Status **text stays neutral**: primary or secondary text colour. Examples: "Processing", "Paid", "Failed — not charged".
- Status colour appears **only in the icon** and in **restrained animations**:
  - a short progress motion while a payment is pending;
  - a single confirmation motion on finality.
  - Both respect `prefers-reduced-motion`.
- Status is never conveyed by colour alone. The icon shape and the text carry the meaning.
- No success state appears before the chain or the provider has verified the outcome.

## Platform and demonstration

- A **mobile-first PWA served over HTTPS**, with a manifest, icons and safe-area handling. HTTPS is also required for camera access (QR scanning) and wallet deep links.
- Navigation: Home, Activity, Profile. Home actions: Scan, Send, Request. Review has one primary Pay button. Receipts show crypto and fiat status separately.
- **The demonstration uses a real phone and a real merchant view:**
  - a customer pays from a physical phone with a real wallet;
  - a separate merchant screen shows the full-screen QR code, the amount and the live status.
  - No staged screens, mocked backends or simulated confirmations.
- No invented balances, prices or contacts. Empty, loading, offline, failure and permission-denied states are all designed.
- Accessibility: WCAG AA contrast, visible focus, 48 px touch targets, reduced motion. Test at widths of 320, 375, 390 and 430 px.

## What exists today (legacy web app)

- **Shell:** a desktop sidebar workspace with an espresso and peach gradient theme, using Open Sans and Azeret Mono. See `apps/web/app/globals.css` and `apps/web/components/workspace.tsx`. It does not match the v2 tokens and will be replaced in PB-03.
- **Reusable pieces to evaluate:** the voice and conversation layer (`apps/web/lib/`), payment records, contacts and payment requests, and the same-origin API proxy with its sealed session cookie (`apps/web/app/api/payblo/[...path]/route.ts`).
- **Not mobile-first.** There is no PWA manifest, no Solana wallet connection and no QR scanning.
- **Images:** the legacy raster backdrops and voice orbs were left out of this repository because their publication rights could not be established. The legacy theme uses solid colours and a CSS-drawn orb instead. New artwork must be original or properly licensed (see `DEVELOPMENT.md`).
