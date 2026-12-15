"use client";

import { useEffect, useState } from "react";
import { APPEARANCES, APPEARANCE_KEY, TRANSPARENCY_KEY, type Appearance } from "./appearance-settings.ts";

/**
 * Edits device-only appearance settings. The operating system remains authoritative
 * when System is selected, and its reduced-transparency setting is always respected.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Theme and transparency controls.
 *
 * Errors:
 *   None. Blocked storage leaves settings active for the current visit.
 */
export function AppearanceSettings() {
  const [appearance, setAppearance] = useState<Appearance>("system");
  const [solid, setSolid] = useState(false);

  useEffect(() => {
    const root = document.getElementById("payblo-glass");
    const current = root?.dataset.appearance;
    if (current === "light" || current === "dark") setAppearance(current);
    setSolid(root?.dataset.solid === "true");
  }, []);

  /**
   * Updates styles and saves the choice when device storage is available.
   *
   * Inputs:
   *   next - Device color scheme choice.
   *   reduced - Whether to use opaque controls.
   *
   * Returns:
   *   Nothing.
   *
   * Errors:
   *   None. Storage restrictions are handled locally.
   */
  function applyAppearance(next: Appearance, reduced: boolean) {
    setAppearance(next);
    setSolid(reduced);
    const root = document.getElementById("payblo-glass");
    if (root) {
      root.dataset.appearance = next;
      root.dataset.solid = String(reduced);
    }
    try {
      localStorage.setItem(APPEARANCE_KEY, next);
      localStorage.setItem(TRANSPARENCY_KEY, String(reduced));
    } catch {
      // Styles still apply for this visit.
    }
  }

  return (
    <div className="glass-stack">
      <fieldset className="glass-settings-group">
        <legend>Theme</legend>
        <div className="glass-segments glass-material">
          {APPEARANCES.map((value) => (
            <label key={value}>
              <input type="radio" name="appearance" value={value} checked={appearance === value}
                onChange={() => applyAppearance(value, solid)} />
              <span>{value}</span>
            </label>
          ))}
        </div>
        <p className="glass-caption">System follows your device appearance.</p>
      </fieldset>
      <fieldset className="glass-settings-group">
        <legend>Accessibility</legend>
        <label className="glass-panel glass-toggle">
          <span>Reduce transparency</span>
          <input type="checkbox" checked={solid} onChange={(event) => applyAppearance(appearance, event.target.checked)} />
        </label>
        <p className="glass-caption">Use solid surfaces for controls and navigation. Motion follows your device settings separately.</p>
      </fieldset>
    </div>
  );
}
