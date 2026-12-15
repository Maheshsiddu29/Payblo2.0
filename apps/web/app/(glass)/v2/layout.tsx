import type { ReactNode } from "react";
import { BottomNavigation } from "./interaction.tsx";

/**
 * Keeps the consumer destinations mounted while the active screen loads.
 * Inputs: children - Current v2 route.
 * Returns: The active screen and navigation where it applies.
 * Errors: None.
 */
export default function ConsumerLayout({ children }: { children: ReactNode }) {
  return <>{children}<BottomNavigation /></>;
}
