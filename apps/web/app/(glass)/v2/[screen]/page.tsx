import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { PaymentRecordLookup } from "../payment-record-view.tsx";
import { ScanPayAction } from "../scan-still.tsx";
import { ContinueToExperience, ExperienceSwitch } from "../welcome.tsx";
import { NetworkBadge, WalletPanel, WalletBalances } from "../account.tsx";
import { AppearanceSettings } from "../appearance.tsx";
import { ActionLink, Icon, StatePanel, Toolbar, UnavailableAction } from "../controls.tsx";
import { ConsumerLink, Sheet } from "../interaction.tsx";
import { LendingEntry } from "../lending-entry.tsx";

const HOME = "/v2/home";
const WELCOME = "/v2";
const ROOTS = ["home", "assets", "activity", "profile"] as const;
const FLOW_TITLES = {
  wallet: "Connect wallet", appearance: "Appearance", scan: "Scan & Pay", link: "Payment code", lending: "Borrow",
  send: "Send money", "send-amount": "Send USDC", request: "Request money", review: "Review and pay",
} as const;

type Root = (typeof ROOTS)[number];
type Flow = keyof typeof FLOW_TITLES;

/**
 * Supplies the supported customer destinations for static generation.
 *
 * Inputs:
 *   None.
 *
 * Returns:
 *   Route parameters for customer screens.
 *
 * Errors:
 *   None.
 */
export function generateStaticParams() {
  return [...ROOTS, ...Object.keys(FLOW_TITLES)].map((screen) => ({ screen }));
}

export const dynamicParams = false;

/**
 * Renders the customer tab roots and their associated flows.
 *
 * Inputs:
 *   params - Next.js route parameters with the requested screen.
 *
 * Returns:
 *   Requested Glass page, or the framework's not-found response.
 *
 * Errors:
 *   Next.js not-found signal when the route does not exist.
 */
export default async function CustomerPage({ params }: { params: Promise<{ screen: string }> }) {
  const { screen } = await params;
  if (ROOTS.some((root) => root === screen)) return <TabScreen screen={screen as Root} />;
  if (!Object.hasOwn(FLOW_TITLES, screen)) notFound();
  return <FlowScreen screen={screen as Flow} />;
}

/**
 * Renders the primary navigation shell and unavailable account surfaces.
 *
 * Inputs:
 *   screen - Active tab.
 *
 * Returns:
 *   Active tab with persistent navigation.
 *
 * Errors:
 *   None.
 */
function TabScreen({ screen }: { screen: Root }) {
  const titles = { home: "Home", assets: "Portfolio", activity: "Payment history", profile: "Profile" };
  return (
    <main id="payblo-content" tabIndex={-1} className="glass-phone glass-tab-shell glass-backdrop"
      data-backdrop={screen === "home" ? "home" : "review"}>
      <header className="glass-tab-heading">
        <h1>{titles[screen]}</h1>
        {screen === "home" && <Link href="/v2/profile" className="glass-icon-button glass-material"
          aria-label="Profile"><Icon name="profile" /></Link>}
      </header>
      {screen === "home" && (
        <>
          <div className="glass-balance"><NetworkBadge /><p>Wallet balance</p><WalletBalances /></div>
          <div className="glass-home-actions">
            <ConsumerLink href="/v2/send"><span className="glass-material"><Icon name="send" /></span>Send</ConsumerLink>
            <ScanPayAction link={<ConsumerLink href="/v2/scan"><span className="glass-primary"><Icon name="scan" /></span>Scan &amp; Pay</ConsumerLink>}>
              <span className="glass-primary"><Icon name="scan" /></span>Scan &amp; Pay
            </ScanPayAction>
            <ConsumerLink href="/v2/request"><span className="glass-material"><Icon name="request" /></span>Request</ConsumerLink>
          </div>
          <div className="glass-home-body glass-stack">
            <div className="glass-list">
              <Link href="/v2/assets"><Icon name="assets" /><span>Portfolio</span><Icon name="right" /></Link>
              <LendingEntry label="Borrow" />
              <Link href="/v2/activity"><Icon name="activity" /><span>Payment history</span><Icon name="right" /></Link>
              <Link href="/v2/profile"><Icon name="profile" /><span>Profile</span><Icon name="right" /></Link>
            </div>
          </div>
        </>
      )}
      {screen === "assets" && (
        <div className="glass-stack">
          <NetworkBadge /><WalletBalances />
          <StatePanel title="Tokenized equities" icon="equity">Equity information is for reference only. Equity-funded payments are unavailable.</StatePanel>
        </div>
      )}
      {screen === "activity" && (
        <div className="glass-stack">
          <Sheet trigger="About payment status" title="Payment status">
            <dl className="glass-details">
              <div><dt>Confirmed</dt><dd>Solana has confirmed the transfer. Finality is pending.</dd></div>
              <div><dt>Finalized</dt><dd>The transfer has reached finality. The payment is complete.</dd></div>
            </dl>
          </Sheet>
          <Suspense fallback={<p role="status">Opening activity…</p>}><PaymentRecordLookup /></Suspense>
        </div>
      )}
      {screen === "profile" && (
        <div className="glass-stack">
          <WalletPanel />
          <div className="glass-panel glass-list">
            <Link href="/v2/request"><Icon name="request" /><span>My receiving QR</span><Icon name="right" /></Link>
            <LendingEntry label="Lending positions" />
            <Link href="/v2/appearance"><Icon name="profile" /><span>Appearance</span><Icon name="right" /></Link>
          </div>
          <ExperienceSwitch />
        </div>
      )}
    </main>
  );
}

/**
 * Renders standalone wallet, accessibility and payment preparation screens.
 *
 * Inputs:
 *   screen - Active flow screen.
 *
 * Returns:
 *   Flow toolbar, content and available navigation.
 *
 * Errors:
 *   None.
 */
async function FlowScreen({ screen }: { screen: Flow }) {
  const night = screen === "scan";
  const back = screen === "appearance" ? "/v2/profile"
    : screen === "send-amount" ? "/v2/send" : screen === "wallet" ? WELCOME : HOME;
  let content: ReactNode;

  switch (screen) {
    case "wallet":
      content = (
        <>
          <div className="glass-flow-intro">
            <span className="glass-emblem"><Icon name="wallet" /></span>
            <h2>Choose your wallet</h2>
            <p>Use Phantom’s in-app browser on mobile.</p>
          </div>
          <WalletPanel />
          <footer className="glass-actions"><ContinueToExperience /></footer>
        </>
      );
      break;
    case "appearance":
      content = <><AppearanceSettings /><footer className="glass-actions"><ActionLink href="/v2/profile">Done</ActionLink></footer></>;
      break;
    case "scan": {
      const { PaymentEntry } = await import("../scan.tsx");
      content = <PaymentEntry />;
      break;
    }
    case "link": {
      const { PaymentEntry } = await import("../scan.tsx");
      content = <PaymentEntry preferCode />;
      break;
    }
    case "send": {
      const { SendFlow } = await import("../send-flow.tsx");
      content = <Suspense fallback={<p role="status">Opening Send…</p>}><SendFlow /></Suspense>;
      break;
    }
    case "lending": {
      const { LendingPositions } = await import("../lending.tsx");
      content = <LendingPositions labLending={process.env.NODE_ENV !== "production" &&
        process.env.PAYBLO_V2_LOCAL_LENDING_FIXTURE === "on" &&
        Boolean(process.env.PAYBLO_V2_WEB_ORIGIN?.startsWith("http://localhost:"))} />;
      break;
    }
    case "send-amount": {
      const { SendTransfer } = await import("../send-transfer.tsx");
      content = <SendTransfer />;
      break;
    }
    case "request": {
      const { PersonalRequest } = await import("../request.tsx");
      content = <PersonalRequest />;
      break;
    }
    case "review":
      content = (
        <>
          <div className="glass-flow-intro"><span className="glass-emblem"><Icon name="lock" /></span><h2>Review your payment</h2></div>
          <StatePanel title="Payment review unavailable">Verified recipient and settlement terms are required before authorization.</StatePanel>
          <Sheet trigger="Smart Funding" title="Smart Funding">
            <p>Available routes will show Payblo’s calculated costs using CoinGecko market data and executable Jupiter quotes.</p>
            <StatePanel title="Funding comparison unavailable">SOL-funded payments require a verified conversion route.</StatePanel>
          </Sheet>
          <footer className="glass-actions">
            <p id="review-unavailable" className="glass-caption">Payment authorization is unavailable.</p>
            <UnavailableAction describedBy="review-unavailable">Pay</UnavailableAction>
          </footer>
        </>
      );
      break;
  }

  return (
    <main id="payblo-content" tabIndex={-1} data-backdrop={night ? "night" : "review"}
      className={`glass-phone glass-flow glass-backdrop ${night ? "glass-night" : ""}`}>
      <Toolbar title={FLOW_TITLES[screen]} back={back} close={HOME} />
      {content}
    </main>
  );
}
