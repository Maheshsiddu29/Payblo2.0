"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { Icon } from "./controls.tsx";
import { useExperience } from "./experience.tsx";
import { EXPERIENCE_HOME, type Experience } from "./experience-settings.ts";
import { useWallet } from "./wallet.tsx";

const CHOICES: { experience: Experience; title: string; description: string; icon: "profile" | "shop" }[] = [
  { experience: "PERSONAL", title: "Personal account", description: "Pay, send and request money.", icon: "profile" },
  { experience: "MERCHANT", title: "Merchant account", description: "Accept payments and track sales and settlement.", icon: "shop" },
];

/**
 * Asks how this device will use Payblo before the first wallet connection, and sends a returning, signed-in user
 * straight to the remembered experience. Inputs: None. Returns: The two choices. Errors: None.
 */
export function ExperienceChooser() {
  const router = useRouter();
  const { experience, choose } = useExperience();
  const { session, loading } = useWallet();

  // Redirect a returning user once: the silent wallet re-attach replaces the session object, and a second replace
  // could pull the user back to Home after they had already navigated on (M6.6 H-01, WebKit navigation race).
  const redirected = useRef(false);
  useEffect(() => {
    if (redirected.current || !experience || !session || loading) return;
    redirected.current = true;
    router.replace(EXPERIENCE_HOME[experience]);
  }, [experience, session, loading, router]);

  return <fieldset className="glass-experience-choice">
    <legend>How will you use Payblo?</legend>
    {CHOICES.map((choice) => <Link key={choice.experience} href={session ? EXPERIENCE_HOME[choice.experience] : "/v2/wallet"}
      className="glass-experience-option glass-material" aria-current={experience === choice.experience ? "true" : undefined}
      onClick={() => choose(choice.experience)}>
      <span className="glass-emblem"><Icon name={choice.icon} /></span>
      <span><strong>{choice.title}</strong><small>{choice.description}</small></span>
      <Icon name="right" />
    </Link>)}
    <p className="glass-caption">You can switch later in your profile without reconnecting your wallet.</p>
  </fieldset>;
}

/** Inputs: None. Returns: The wallet screen's continue action, to the chosen experience's home. Errors: None. */
export function ContinueToExperience() {
  const { experience } = useExperience();
  const { session } = useWallet();
  return <Link className={`glass-action ${session ? "glass-primary" : "glass-secondary glass-material"}`}
    href={EXPERIENCE_HOME[experience ?? "PERSONAL"]}>{session ? "Continue" : "Explore Payblo"}</Link>;
}

/**
 * Switches between the Personal and Merchant experiences from settings. The wallet stays connected and signed in.
 * Inputs: None. Returns: The current experience and the switch. Errors: None.
 */
export function ExperienceSwitch() {
  const router = useRouter();
  const { experience, choose } = useExperience();
  const current = experience ?? "PERSONAL";
  const other: Experience = current === "PERSONAL" ? "MERCHANT" : "PERSONAL";
  return <section className="glass-panel glass-stack" aria-label="Account experience">
    <h2>Account experience</h2>
    <p>{current === "PERSONAL" ? "Personal account" : "Merchant account"}</p>
    <p className="glass-caption">Switching changes the screens on this device only. Your wallet stays connected, and Payblo still checks every merchant permission.</p>
    <button type="button" className="glass-action glass-secondary glass-material" onClick={() => {
      choose(other);
      router.push(EXPERIENCE_HOME[other]);
    }}>Switch to {other === "PERSONAL" ? "Personal" : "Merchant"} account</button>
  </section>;
}
