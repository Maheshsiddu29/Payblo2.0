import Link from "next/link";
import type { InputHTMLAttributes, ReactNode } from "react";

export type GlassIcon = "activity" | "alert" | "assets" | "back" | "check" | "clock" | "close" |
  "coffee" | "delete" | "equity" | "home" | "info" | "lock" | "profile" | "request" | "right" |
  "scan" | "send" | "shop" | "wallet";

/**
 * Draws a kit icon in the current control color.
 *
 * Inputs:
 *   name - Icon from the approved set.
 *
 * Returns:
 *   Decorative icon.
 *
 * Errors:
 *   None.
 */
export function Icon({ name }: { name: GlassIcon }) {
  return <span aria-hidden="true" className="glass-icon" style={{ maskImage: `url("/payblo/glass/icons/${name}.svg")` }} />;
}

/**
 * Renders the approved wordmark for the current appearance.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Payblo branding.
 *
 * Errors:
 *   None.
 */
export function Wordmark() {
  return <span className="glass-wordmark" role="img" aria-label="Payblo" />;
}

/**
 * Renders a primary or secondary navigation action.
 *
 * Inputs:
 *   href - Internal or approved external destination.
 *   icon - Optional decorative symbol.
 *   secondary - Whether to use the secondary material.
 *   children - Visible action label.
 *
 * Returns:
 *   Keyboard-accessible link.
 *
 * Errors:
 *   None.
 */
export function ActionLink({ href, icon, secondary, children }: {
  href: string; icon?: GlassIcon; secondary?: boolean; children: ReactNode;
}) {
  return (
    <Link className={`glass-action ${secondary ? "glass-secondary glass-material" : "glass-primary"}`} href={href}>
      {icon && <Icon name={icon} />}{children}
    </Link>
  );
}

/**
 * Withholds an action until its service is available.
 *
 * Inputs:
 *   children - Action label.
 *   describedBy - Visible explanation element ID.
 *
 * Returns:
 *   Disabled action with a visible reason elsewhere on the screen.
 *
 * Errors:
 *   None.
 */
export function UnavailableAction({ children, describedBy }: { children: ReactNode; describedBy: string }) {
  return <button className="glass-action glass-primary" type="button" disabled aria-describedby={describedBy}>{children}</button>;
}

/**
 * Provides visible labels and descriptions for Glass text fields.
 *
 * Inputs:
 *   id - Field and description identity.
 *   label - Visible field label.
 *   description - Optional help text.
 *   input - Native input attributes.
 *
 * Returns:
 *   Labeled, described input.
 *
 * Errors:
 *   None.
 */
export function Field({ id, label, description, ...input }: InputHTMLAttributes<HTMLInputElement> & {
  id: string; label: string; description?: string;
}) {
  return (
    <div className="glass-field">
      <label htmlFor={id}>{label}</label>
      <input {...input} id={id} aria-describedby={description ? `${id}-help` : undefined} />
      {description && <p id={`${id}-help`} className="glass-caption">{description}</p>}
    </div>
  );
}

/**
 * Keeps the screen title centered between predictable navigation targets.
 *
 * Inputs:
 *   title - Current screen heading.
 *   back - Parent screen.
 *   close - Destination for leaving the current flow.
 *   heading - Whether this toolbar contains the page heading.
 *
 * Returns:
 *   Screen toolbar.
 *
 * Errors:
 *   None.
 */
export function Toolbar({ title, back, close, heading = true }: { title: string; back: string; close: string; heading?: boolean }) {
  return (
    <header className="glass-toolbar">
      <Link href={back} className="glass-icon-button glass-material" aria-label="Back"><Icon name="back" /></Link>
      {heading ? <h1>{title}</h1> : <p className="glass-toolbar-title">{title}</p>}
      <Link href={close} className="glass-icon-button glass-material" aria-label="Close"><Icon name="close" /></Link>
    </header>
  );
}

/**
 * Identifies the recipient or recipient role without implying a verified identity.
 *
 * Inputs:
 *   name - Display name or role.
 *   detail - Settlement or account description.
 *   icon - Decorative recipient symbol.
 *
 * Returns:
 *   Recipient summary.
 *
 * Errors:
 *   None.
 */
export function Recipient({ name, detail, icon = "coffee" }: { name: string; detail: string; icon?: GlassIcon }) {
  return (
    <div className="glass-recipient">
      <span className="glass-emblem"><Icon name={icon} /></span>
      <div><strong>{name}</strong><p>{detail}</p></div>
    </div>
  );
}

/**
 * Renders empty, unavailable and loading messages with distinct accessible status copy.
 *
 * Inputs:
 *   title - Short status heading.
 *   children - Status explanation.
 *   kind - Whether the surface is empty, unavailable or loading.
 *   icon - Optional decorative status symbol.
 *
 * Returns:
 *   Inline status panel.
 *
 * Errors:
 *   None.
 */
export function StatePanel({ title, children, kind = "unavailable", icon }: {
  title: string; children: ReactNode; kind?: "unavailable" | "empty" | "loading"; icon?: GlassIcon;
}) {
  return (
    <section className="glass-panel glass-state" role={kind === "loading" ? "status" : undefined}>
      <span className="glass-emblem"><Icon name={icon ?? (kind === "loading" ? "clock" : "info")} /></span>
      <div><h2>{title}</h2><p>{children}</p></div>
    </section>
  );
}
