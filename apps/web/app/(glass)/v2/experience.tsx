"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { EXPERIENCE_COOKIE, parseExperience, type Experience } from "./experience-settings.ts";

type ExperienceState = { experience: Experience | null; choose: (next: Experience) => void };
const Context = createContext<ExperienceState | null>(null);

/**
 * Remembers whether this device uses Payblo's Personal or Merchant experience. It only chooses which screens and
 * navigation are shown: it grants nothing. Core authorizes every merchant operation by its own session or wallet
 * ownership, whatever is chosen here. The choice never touches the wallet connection or the signed-in session.
 * Inputs: initial - Value read from the request cookie by the server, so the first paint is already right. children - Screens.
 * Returns: The provider. Errors: None (an unavailable cookie keeps the choice for this visit).
 */
export function ExperienceProvider({ initial, children }: { initial: Experience | null; children: ReactNode }) {
  const [experience, setExperience] = useState<Experience | null>(initial);

  useEffect(() => {
    // Another tab may have switched: follow the cookie when this tab returns to the foreground.
    /** Inputs: None. Returns: Nothing. Errors: None. */
    function sync() {
      if (document.visibilityState !== "visible") return;
      const value = parseExperience(document.cookie.split("; ").find((part) => part.startsWith(`${EXPERIENCE_COOKIE}=`))?.slice(EXPERIENCE_COOKIE.length + 1));
      if (value) setExperience(value);
    }
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  const choose = useCallback((next: Experience) => {
    const secure = location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${EXPERIENCE_COOKIE}=${next.toLowerCase()}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax${secure}`;
    setExperience(next);
  }, []);

  return <Context.Provider value={{ experience, choose }}>{children}</Context.Provider>;
}

/** Inputs: None. Returns: The chosen experience and the chooser. Errors: Missing provider. */
export function useExperience() {
  const value = useContext(Context);
  if (!value) throw new Error("Experience provider is missing.");
  return value;
}
