import { StatePanel } from "./controls.tsx";

/**
 * Announces route loading while the requested Payblo page is pending.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Accessible loading state.
 *
 * Errors:
 *   None.
 */
export default function Loading() {
  return (
    <main id="payblo-content" tabIndex={-1} className="glass-phone glass-flow glass-backdrop" data-backdrop="review">
      <StatePanel kind="loading" title="Loading Payblo">Opening the requested screen.</StatePanel>
    </main>
  );
}
