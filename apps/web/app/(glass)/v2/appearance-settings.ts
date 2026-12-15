export const APPEARANCE_KEY = "payblo-appearance";
export const TRANSPARENCY_KEY = "payblo-reduced-transparency";
export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = (typeof APPEARANCES)[number];

export const APPEARANCE_BOOTSTRAP = `try {
  const root = document.getElementById("payblo-glass");
  const appearance = localStorage.getItem(${JSON.stringify(APPEARANCE_KEY)});
  if (appearance === "light" || appearance === "dark") root.dataset.appearance = appearance;
  if (localStorage.getItem(${JSON.stringify(TRANSPARENCY_KEY)}) === "true") root.dataset.solid = "true";
} catch {}`;
