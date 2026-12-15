"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { ActionLink, Icon, UnavailableAction } from "./controls.tsx";
import { readAmountDraft } from "./amount-input.ts";
import { useExperience } from "./experience.tsx";

/**
 * Shows an informational sheet using native modal focus and Escape behavior.
 *
 * Inputs:
 *   trigger - Button label.
 *   title - Accessible sheet heading.
 *   children - Information displayed once opened.
 *
 * Returns:
 *   Modal opener and sheet.
 *
 * Errors:
 *   None.
 */
export function Sheet({ trigger, title, children, disabled = false }: {
  trigger: string; title: string; children: ReactNode; disabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; y: number } | null>(null);

  /** Inputs: event - Pointer on the grab area. Returns: Captures a single touch or pen. Errors: None. */
  function beginDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" || !event.isPrimary) return;
    drag.current = { id: event.pointerId, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  /** Inputs: event - Pointer on the grab area. Returns: Moves the sheet downward with the gesture. Errors: None. */
  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id === event.pointerId) dialog.current?.style.setProperty("--sheet-drag", `${Math.max(0, event.clientY - start.y)}px`);
  }

  /** Inputs: event - Released or cancelled pointer. Returns: Dismisses a completed pull or returns to rest. Errors: None. */
  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    if (event.type === "pointerup" && event.clientY - start.y > 64) dialog.current?.close();
    dialog.current?.style.removeProperty("--sheet-drag");
  }

  return (
    <>
      <button ref={opener} className="glass-action glass-secondary glass-material" type="button" disabled={disabled}
        aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>{trigger}</button>
      <dialog ref={dialog} className="glass-sheet" aria-label={title} onClose={() => opener.current?.focus()}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.clientY < bounds.top || event.clientY > bounds.bottom || event.clientX < bounds.left || event.clientX > bounds.right) {
            event.currentTarget.close();
          }
        }}>
        <div className="glass-sheet-grab" aria-hidden="true" onPointerDown={beginDrag} onPointerMove={moveDrag}
          onPointerUp={endDrag} onPointerCancel={endDrag}><div className="glass-sheet-handle" /></div>
        <header>
          <h2>{title}</h2>
          <button className="glass-icon-button glass-material" type="button" aria-label="Close sheet"
            onClick={() => dialog.current?.close()}><Icon name="close" /></button>
        </header>
        {children}
      </dialog>
    </>
  );
}

/**
 * Builds Phantom's browse link only from the current HTTPS origin.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Wallet navigation action, or instructions for a local HTTP preview.
 *
 * Errors:
 *   None.
 */
export function PhantomBrowserLink() {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    if (location.protocol !== "https:") return;
    const { pathname, search, origin } = location;
    let path = "/v2/wallet";
    if (pathname === "/v2/scan") path = "/v2/link";
    if (pathname.startsWith("/pay/") || pathname.startsWith("/v2/merchant") || pathname === "/v2/link") path = pathname + search;
    const destination = new URL(path, origin);
    setHref(`https://phantom.com/ul/browse/${encodeURIComponent(destination.href)}?ref=${encodeURIComponent(location.origin)}`);
  }, []);

  return href
    ? <ActionLink href={href} icon="wallet">Open in Phantom</ActionLink>
    : <p className="glass-caption">Open the HTTPS Payblo site from Phantom’s browser on your phone.</p>;
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "delete"] as const;

/**
 * Presents a local amount draft with an editable field and mirrored keypad.
 *
 * Inputs:
 *   mode - Merchant invoice, personal request, or a direct send.
 *   denomination - Unit for a merchant invoice, defaulting to USD.
 *   footer - Merchant action with the current draft and its edit validity.
 *   initialValue - Amount already chosen (for example from a payment link); the person can still change it.
 *
 * Returns:
 *   Amount entry controls and an unavailable submission action.
 *
 * Errors:
 *   None. Invalid edits leave the current value intact.
 */
export function AmountEditor({ mode, denomination = "USD", footer, initialValue }: {
  mode: "merchant" | "send" | "request"; denomination?: "USD" | "USDC"; footer?: (amount: string, invalid: boolean) => ReactNode; initialValue?: string;
}) {
  const merchant = mode === "merchant";
  const dollars = merchant && denomination === "USD";
  const precision = dollars ? 2 : 6;
  const [value, setValue] = useState(() => initialValue && readAmountDraft(initialValue, precision) !== null ? initialValue : "");
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const amountMotion = useRef<Animation | null>(null);

  /**
   * Validates the text without converting the amount or choosing settlement terms.
   *
   * Inputs:
   *   draft - Next amount text.
   *
   * Returns:
   *   Nothing.
   *
   * Errors:
   *   None. Rejections update the input status.
   */
  function setDraft(draft: string, keypad = false) {
    const accepted = readAmountDraft(draft, precision);
    setInvalid(accepted === null);
    if (accepted === null) return;
    setValue(accepted);
    if (keypad && accepted !== value && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      amountMotion.current?.cancel();
      amountMotion.current = input.current?.animate([{ transform: "scale(.985)" }, { transform: "scale(1)" }],
        { duration: 110, easing: "ease-out" }) ?? null;
    }
  }

  return (
    <div className={merchant ? "glass-merchant-editor" : "glass-amount-editor"}>
      <div className="glass-amount-summary">
        <label htmlFor="glass-amount">{merchant ? `Amount in ${denomination}` : mode === "send" ? "Recipient receives" : "Request amount"}</label>
        <div className="glass-amount-text">
          {dollars && <span aria-hidden="true">$</span>}
          <input ref={input} id="glass-amount" type="text" dir="ltr" inputMode="decimal" autoComplete="off" placeholder="0.00"
            value={value} onChange={(event) => setDraft(event.target.value)} aria-invalid={invalid}
            aria-describedby={invalid ? "glass-amount-unit glass-amount-error" : "glass-amount-unit"} />
        </div>
        <p id="glass-amount-unit" className="glass-caption">{dollars ? "US dollars" : "USDC on Solana"}</p>
        {invalid && <p id="glass-amount-error" role="status" className="glass-caption">Enter digits with up to {precision} decimal places.</p>}
      </div>
      <div className="glass-entry">
        <div className="glass-keypad" role="group" aria-label="Amount keypad">
          {KEYS.map((key) => (
            <button key={key} className="glass-key glass-material" type="button"
              aria-label={key === "delete" ? "Delete last character" : key === "." ? "Decimal point" : undefined}
              onClick={() => setDraft(key === "delete" ? value.slice(0, -1) : value + key, true)}>
              {key === "delete" ? <Icon name="delete" /> : key}
            </button>
          ))}
        </div>
        <div className="glass-entry-actions">{footer ? footer(value, invalid) : <>
          <p id="glass-entry-unavailable" className="glass-caption">
            {merchant ? "Invoice creation is unavailable. A payment link and QR will appear after issuance."
              : mode === "request" ? "Payment request creation is unavailable." : "Payment review is unavailable."}
          </p>
          <UnavailableAction describedBy="glass-entry-unavailable">
            {merchant ? "Generate QR" : mode === "request" ? "Create request" : "Continue"}
          </UnavailableAction></>}
        </div>
      </div>
    </div>
  );
}

/**
 * Prefetches the full destination on user intent, including content below the loading boundary.
 * Inputs: href - Consumer route. current - Whether it is active. children - Link content.
 * Returns: A client-side navigation link.
 * Errors: Next.js handles prefetch and navigation failures.
 */
export function ConsumerLink({ href, current = false, children }: { href: string; current?: boolean; children: ReactNode }) {
  const [warm, setWarm] = useState(false);
  return <Link href={href} prefetch={!current && warm} aria-current={current ? "page" : undefined}
    onFocus={() => setWarm(true)} onPointerEnter={() => setWarm(true)} onPointerDown={() => setWarm(true)}>
    {children}
  </Link>;
}

const PERSONAL_NAVIGATION = [
  { label: "Home", icon: "home", href: "/v2/home" }, { label: "Pay", icon: "scan", href: "/v2/scan" },
  { label: "Send", icon: "send", href: "/v2/send" }, { label: "Activity", icon: "activity", href: "/v2/activity" },
] as const;
const MERCHANT_NAVIGATION = [
  { label: "Home", icon: "home", href: "/v2/business" }, { label: "Accept", icon: "shop", href: "/v2/merchant" },
  { label: "Activity", icon: "activity", href: "/v2/business/activity" }, { label: "Profile", icon: "profile", href: "/v2/business/profile" },
] as const;
const NAVIGATION_SCREENS = ["/v2/home", "/v2/scan", "/v2/link", "/v2/send", "/v2/request", "/v2/lending", "/v2/merchant", "/v2/assets",
  "/v2/activity", "/v2/profile", "/v2/business", "/v2/business/activity", "/v2/business/profile"];

/**
 * Keeps the chosen experience's primary destinations available across top-level screens. Personal: home, pay, send
 * and activity (borrowing is reached from Home only where Core runs lending, M6.6 D-01). Merchant: home, accept, activity and business profile. Presentation only.
 * Inputs: None. Returns: Primary navigation with intent-based prefetch.
 * Errors: None.
 */
export function BottomNavigation() {
  const path = usePathname();
  const { experience } = useExperience();
  if (!NAVIGATION_SCREENS.includes(path)) return null;
  const items = experience === "MERCHANT" ? MERCHANT_NAVIGATION : PERSONAL_NAVIGATION;
  return <nav aria-label="Primary navigation" className="glass-bottom glass-material" data-experience={experience === "MERCHANT" ? "merchant" : "personal"}>
    {items.map(({ label, icon, href }) => <ConsumerLink key={href} href={href}
      current={path === href || path === "/v2/link" && href === "/v2/scan"}>
      <Icon name={icon} /><span>{label}</span>
    </ConsumerLink>)}
  </nav>;
}
