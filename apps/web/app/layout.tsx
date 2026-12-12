import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Payblo",
  description: "Agents compete to settle cross-border payouts.",
};

/**
 * Wraps every page in the document shell.
 *
 * Inputs:
 *   children - The active page.
 *
 * Returns:
 *   The root HTML document.
 *
 * Errors: None.
 */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
