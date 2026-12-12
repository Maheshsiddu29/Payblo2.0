"use client";

import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";

export const VIEWS = [
  ["payments", "Payments"], ["activity", "Activity"], ["contacts", "Contacts"],
  ["agents", "Agents"], ["memory", "Memory"], ["notifications", "Notifications"],
] as const;
export type View = typeof VIEWS[number][0];

const LINES = {
  payments: "M4 10.5 12 4l8 6.5V20H4V10.5ZM9 20v-6h6v6",
  activity: "M4 12h4l2-6 4 12 2-6h4",
  contacts: "M16 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m15 0v-2a4 4 0 0 0-2-3.5M14 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm3-3a3.5 3.5 0 0 1 0 7",
  agents: "M12 3 4 8v8l8 5 8-5V8l-8-5ZM4 8l8 5 8-5m-8 5v8",
  memory: "M4 5h5a3 3 0 0 1 3 3v12a4 4 0 0 0-4-2H4V5Zm16 0h-5a3 3 0 0 0-3 3v12a4 4 0 0 1 4-2h4V5Z",
  notifications: "M5 17h14l-2-3V9A5 5 0 0 0 7 9v5l-2 3Zm5 3h4",
  wallet: "M3 7h16v12H3V7Zm0 0 14-3v3m2 4h2v4h-5v-4h3",
  mic: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0V6Zm-3 5v1a6 6 0 0 0 12 0v-1m-6 7v3m-3 0h6",
  type: "M3 6h18v12H3V6Zm4 4h.01m5 0h.01m5 0h.01M7 14h.01m3 0h4m3 0h.01",
  arrow: "M4 12h15m-6-6 6 6-6 6",
  shield: "M12 22s7-3 7-10V6l-7-3-7 3v6c0 7 7 10 7 10Zm-3-10 2 2 4-4",
  plus: "M12 5v14M5 12h14",
  close: "m6 6 12 12M6 18 18 6",
  clock: "M12 8v5l3 2m6-3a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
} as const;

/**
 * Draws a consistent outline icon beside an accessible label.
 * Inputs: name - Icon name. size - Icon width and height in pixels.
 * Returns: Decorative SVG. Errors: None.
 */
export function Icon({ name, size = 18 }: { name: keyof typeof LINES; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={LINES[name]} /></svg>;
}

/**
 * Renders the shared desktop rail, mobile navigation and environment header.
 * Inputs: active - Selected view. children - Current content. wallet - Optional wallet control.
 *   onNavigate - In-page navigation preserving the payment draft when supplied.
 * Returns: Application frame. Errors: None.
 */
export function Workspace({ active, children, wallet, onNavigate }: {
  active: View; children: ReactNode; wallet?: ReactNode; onNavigate?: (view: View) => void;
}) {
  const label = VIEWS.find(([view]) => view === active)?.[1];
  /**
   * Keeps unmodified navigation in the current composer; new tabs use the link URL.
   * Inputs: event - Link click. view - Destination. Returns: Nothing. Errors: None.
   */
  function follow(event: MouseEvent<HTMLAnchorElement>, view: View): void {
    if (!onNavigate || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onNavigate(view);
  }

  return (
    <div className="workspace">
      <aside className="rail">
        <Link href="/" className="brand" onClick={(event) => follow(event, "payments")}>
          {/* The outlined lockup is the supplied brand artwork. */}
          <picture><source media="(min-width: 761px) and (max-width: 1100px)" srcSet="/payblo/mark.svg" /><img src="/payblo/logo.svg" alt="Payblo" width={105} height={26} /></picture>
        </Link>
        <nav className="main-nav" aria-label="Workspace">
          {VIEWS.filter(([view]) => view !== "notifications").map(([view, name]) => (
            <Link title={name} key={view} href={view === "payments" ? "/" : `/?view=${view}`} aria-current={active === view ? "page" : undefined} onClick={(event) => follow(event, view)}>
              <Icon name={view} /><span>{name}</span>
            </Link>
          ))}
        </nav>
        <div className="rail-footer"><Icon name="shield" /><span>Sandbox workspace</span></div>
      </aside>
      <div className="workspace-body">
        <header className="topbar">
          <Link href="/" className="brand mobile-brand" onClick={(event) => follow(event, "payments")}><img src="/payblo/logo.svg" alt="Payblo" width={99} height={25} /></Link>
          <div className="breadcrumb"><span>Workspace</span><span aria-hidden="true">/</span><strong>{label}</strong></div>
          <div className="top-actions">
            <span className="environment"><span />Hedera testnet</span>
            <Link href="/?view=notifications" className="icon-button" aria-current={active === "notifications" ? "page" : undefined} aria-label="Notifications" onClick={(event) => follow(event, "notifications")}><Icon name="notifications" /></Link>
            {wallet ?? <Link className="icon-button" href="/pay" aria-label="Wallet payout"><Icon name="wallet" /></Link>}
          </div>
        </header>
        {children}
      </div>
    </div>
  );
}
