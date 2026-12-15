import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { preload } from "react-dom";
import { APPEARANCE_BOOTSTRAP } from "./v2/appearance-settings.ts";
import { parseCluster } from "@payblo/shared/v2";
import { WalletProvider } from "./v2/wallet.tsx";
import { ExperienceProvider } from "./v2/experience.tsx";
import { EXPERIENCE_COOKIE, parseExperience } from "./v2/experience-settings.ts";
import "./v2/glass.css";

export const metadata: Metadata = {
  title: { default: "Payblo", template: "%s | Payblo" },
  description: "Make eligible assets spendable with Payblo.",
  manifest: "/payblo/manifest.webmanifest",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

/**
 * Applies Glass styles and restores device appearance before the first paint.
 *
 * Inputs:
 *   children - Active Payblo screen.
 *
 * Returns:
 *   Scoped Payblo application surface.
 *
 * Errors:
 *   None.
 */
export default async function GlassLayout({ children }: { children: ReactNode }) {
  // The Glass typeface is requested with the document, not after styles are computed, so on a real network it is
  // usually present for the first paint and its swap cannot move text later (UX-PERF-01 D3).
  preload("/payblo/glass/Inter.woff2", { as: "font", type: "font/woff2", crossOrigin: "anonymous" });
  await connection();
  const experience = parseExperience((await cookies()).get(EXPERIENCE_COOKIE)?.value);
  return (
    <div id="payblo-glass" className="glass-app" suppressHydrationWarning>
      <script dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOTSTRAP }} />
      <a className="glass-skip" href="#payblo-content">Skip to content</a>
      <WalletProvider cluster={parseCluster(process.env.PAYBLO_V2_CLUSTER ?? "solana-devnet", "cluster")}>
        <ExperienceProvider initial={experience}>{children}</ExperienceProvider>
      </WalletProvider>
    </div>
  );
}
