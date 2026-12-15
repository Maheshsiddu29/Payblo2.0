import { preload } from "react-dom";
import { Wordmark } from "./controls.tsx";
import { ExperienceChooser } from "./welcome.tsx";

/**
 * Introduces Payblo on the welcome surface.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Welcome screen with the Personal or Merchant choice, then wallet entry.
 *
 * Errors:
 *   None.
 */
export default function WelcomePage() {
  // The welcome art is a CSS background and the page's LCP element: request it with the document (M6.6 P-01).
  preload("/payblo/glass/Payblo-Glass.webp", { as: "image", type: "image/webp", fetchPriority: "high" });
  return (
    <main id="payblo-content" tabIndex={-1} className="glass-phone glass-welcome glass-backdrop" data-backdrop="welcome">
      <div className="glass-welcome-brand"><Wordmark /></div>
      <div className="glass-welcome-art" aria-hidden="true" />
      <div className="glass-welcome-copy">
        <h1>Make your assets<br /> spendable.</h1>
        <p>Pay, send and request money with eligible assets in your wallet.</p>
      </div>
      <footer className="glass-actions">
        <ExperienceChooser />
      </footer>
    </main>
  );
}
