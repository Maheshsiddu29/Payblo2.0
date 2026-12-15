"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Field } from "./controls.tsx";
import { readBankEligibility, readBankRecipient, readBankRecipients } from "./recipient-service.ts";
import { RECIPIENT_CORRIDORS, type RecipientCorridor } from "./recipient-corridors.ts";
import { remittanceBlockers } from "./remittance-service.ts";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

const BeneficiaryRegistration = dynamic(() => import("./beneficiary-registration.tsx").then((module) => module.BeneficiaryRegistration));

type BankRecipient = ReturnType<typeof readBankRecipient>;

/** Inputs: selectedId - Quote's selected recipient. onSelect - Selects a masked record. canCreate - Core advertises sandbox recipient registration. Returns: Owner-scoped recipient workspace. Errors: Shown without echoing bank details. */
export function SavedBankRecipients({ selectedId, onSelect, canCreate, registration, inr = false }: {
  selectedId: string | null; onSelect: (recipient: BankRecipient | null) => void; canCreate: boolean; registration: boolean;
  /** 026: India bank recipients can be added (Core reports the INR Sandbox route). */
  inr?: boolean;
}) {
  const [addCorridor, setAddCorridor] = useState<RecipientCorridor>("US-USD");
  const { cluster, invalidateSession } = useWallet();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<BankRecipient[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [adding, setAdding] = useState(false);
  const [eligibility, setEligibility] = useState<ReturnType<typeof readBankEligibility> | null>(null);
  const [eligibilityError, setEligibilityError] = useState("");
  const [check, setCheck] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError("");
    void api("remittance/recipients", readBankRecipients, { signal: controller.signal }).then((list) => {
      if (!controller.signal.aborted) setItems(list.items);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setError("Could not read your saved bank recipients.");
    });
    return () => controller.abort();
  }, [open, reload, invalidateSession]);

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    setEligibilityError("");
    void api(`remittance/recipients/${selectedId}/eligibility`, readBankEligibility, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (result.recipientId !== selectedId) throw new Error("Recipient eligibility mismatch.");
      setEligibility(result);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setEligibilityError("Could not verify delivery eligibility.");
    });
    return () => controller.abort();
  }, [selectedId, check, invalidateSession]);

  /** Inputs: recipient - Core's saved recipient. Returns: The updated list with the saved item selected. Errors: None. */
  function onSaved(recipient: BankRecipient) {
    setItems((prior) => [recipient, ...(prior ?? []).filter((item) => item.recipientId !== recipient.recipientId)]);
    setAdding(false);
    onSelect(recipient);
  }

  const allowedCreate = canCreate && cluster === "solana-devnet" && items !== null && !error;
  return <section className="glass-stack" aria-label="Saved bank recipients">
    <button type="button" className="glass-action glass-secondary" aria-expanded={open} onClick={() => {
      setOpen((current) => !current);
      if (open) setAdding(false);
    }}>{open ? "Hide saved bank recipients" : "Saved bank recipients"}</button>
    {open && <>
      {error ? <button type="button" className="glass-underlined" onClick={() => setReload((count) => count + 1)}>
        {error} Try again</button> : !items ? <p role="status">Reading bank recipients…</p>
        : !items.length ? <p>No saved bank recipients.</p>
        : <ul className="glass-transfer-list">
          {items.filter((item) => item.state === "ACTIVE").map((item) => <li key={item.recipientId}>
            <button type="button" className="glass-funding-option" aria-pressed={selectedId === item.recipientId}
              onClick={() => {
                setEligibility(null);
                setEligibilityError("");
                onSelect(item.recipientId === selectedId ? null : item);
              }}><span>{item.displayName}<small>{RECIPIENT_CORRIDORS[item.corridor].label} · •••• {item.accountLast4}</small></span>
              <span>{item.verification.providerState === "PROVIDER_CHANGED" ? "Provider record changed" :
                item.verification.providerState === "PROVIDER_MISSING" ? "Provider record missing" :
                item.verification.state === "VERIFIED" ? "Sandbox registered" : "Registration rejected"}</span>
            </button>
          </li>)}
        </ul>}
      {selectedId && (eligibilityError ? <button type="button" className="glass-underlined" onClick={() => setCheck((count) => count + 1)}>
        {eligibilityError} Check again</button>
        : eligibility?.recipientId === selectedId ? <div className="glass-stack" role="status">
          <strong>{eligibility.eligible ? "Eligible for sandbox delivery" : "Bank delivery unavailable for this recipient"}</strong>
          {[...new Set(remittanceBlockers([...eligibility.blockedReasons, ...eligibility.notices]))].map((message) => <p key={message}>{message}</p>)}
        </div> : <p role="status">Checking delivery eligibility…</p>)}
      {adding && canCreate && cluster === "solana-devnet" && inr && <div className="glass-field glass-bank-field">
        <label htmlFor="recipient-country">Recipient's bank country</label>
        <select id="recipient-country" value={addCorridor} onChange={(event) => setAddCorridor(event.target.value as RecipientCorridor)}>
          <option value="US-USD">{RECIPIENT_CORRIDORS["US-USD"].label}</option><option value="IN-INR">{RECIPIENT_CORRIDORS["IN-INR"].label}</option>
        </select></div>}
      {adding && canCreate && cluster === "solana-devnet" ? registration
        ? <BeneficiaryRegistration key={addCorridor} corridor={inr ? addCorridor : "US-USD"} onSaved={onSaved} onClose={() => setAdding(false)} />
        : <RecipientForm key={addCorridor} corridor={inr ? addCorridor : "US-USD"} onSaved={onSaved} onCancel={() => setAdding(false)} onCheck={() => setReload((count) => count + 1)} />
        : allowedCreate && <button type="button" className="glass-action glass-secondary" onClick={() => setAdding(true)}>Add sandbox recipient</button>}
      {!allowedCreate && items && <p className="glass-caption">Adding bank recipients is unavailable on this service.</p>}
    </>}
  </section>;
}

/** Inputs: onSaved - Receives the server's masked record. onCancel - Closes the form. onCheck - Re-reads saved recipients. Returns: Sandbox-only registration form. Errors: Generic status and safe retry with the same key. */
function RecipientForm({ corridor = "US-USD", onSaved, onCancel, onCheck }: {
  corridor?: RecipientCorridor; onSaved: (recipient: BankRecipient) => void; onCancel: () => void; onCheck: () => void;
}) {
  const india = corridor === "IN-INR";
  const { invalidateSession } = useWallet();
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState("");
  const key = useRef<string | null>(null);
  const lock = useRef(false);

  /** Inputs: event - Registration form event. Returns: Authenticated sandbox registration. Errors: Sensitive values remain in the form and outbound request only. */
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    lock.current = true;
    setBusy(true);
    setError("");
    key.current ??= crypto.randomUUID();
    try {
      const recipient = await api("remittance/recipients", readBankRecipient, { method: "POST", key: key.current,
        body: { country: RECIPIENT_CORRIDORS[corridor].country, currency: RECIPIENT_CORRIDORS[corridor].currency, deliveryMethod: RECIPIENT_CORRIDORS[corridor].deliveryMethod,
          displayName: String(fields.get("name") ?? "").trim(),
          holder: { firstName: String(fields.get("firstName") ?? "").trim(), lastName: String(fields.get("lastName") ?? "").trim() },
          bank: india ? { ifsc: String(fields.get("ifsc") ?? "").trim().toUpperCase(), accountNumber: String(fields.get("account") ?? ""), accountType: String(fields.get("accountType") ?? "Savings") }
            : { routingNumber: String(fields.get("routing") ?? ""), accountNumber: String(fields.get("account") ?? "") } } });
      if (recipient.corridor !== corridor) throw new Error("Recipient corridor mismatch.");
      form.reset();
      onSaved(recipient);
    } catch (cause) {
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) {
        form.reset(); invalidateSession();
      } else if (cause instanceof ServiceError && cause.code === "VALIDATION_FAILED") {
        key.current = null;
        setBlocked(false);
        setError("Check the sandbox account holder and bank numbers.");
      } else if (cause instanceof ServiceError && cause.code === "FIAT_PAYOUT_DISABLED") {
        form.reset();
        setBlocked(true);
        setUnavailable(true);
        setError("Sandbox registration is unavailable on this service.");
      } else {
        setBlocked(true);
        setError("Registration could not be confirmed. Check the saved list or retry these same details.");
        onCheck();
      }
    } finally { lock.current = false; setBusy(false); }
  }

  return <form className="glass-stack" onSubmit={(event) => void save(event)}>
    <p className="glass-caption">Use isolated test details for {RECIPIENT_CORRIDORS[corridor].label}.</p>
    <div className="glass-stack" aria-busy={busy}>
      <Field label="Recipient label" id="recipient-name" name="name" autoComplete="off" maxLength={80} readOnly={blocked || busy} />
      <Field label="Account holder first name" id="recipient-first" name="firstName" autoComplete="off" maxLength={40} required readOnly={blocked || busy} />
      <Field label="Account holder last name" id="recipient-last" name="lastName" autoComplete="off" maxLength={40} required readOnly={blocked || busy} />
      {india && <div className="glass-field"><label htmlFor="recipient-account-type">Account type</label>
        <select id="recipient-account-type" name="accountType" defaultValue="Savings" disabled={blocked || busy}>
          <option value="Savings">Savings</option><option value="Checking">Checking</option></select></div>}
      {india ? <Field label="IFSC code" id="recipient-ifsc" name="ifsc" autoComplete="off" autoCapitalize="characters"
        pattern="[A-Za-z]{4}0[A-Za-z0-9]{6}" maxLength={11} required readOnly={blocked || busy} description="11 characters, for example HDFC0001234" />
        : <Field label="Test routing number" id="recipient-routing" name="routing" type="password" inputMode="numeric"
          autoComplete="off" pattern="[0-9]{9}" maxLength={9} required readOnly={blocked || busy} />}
      <Field label="Test account number" id="recipient-account" name="account" type="password" inputMode="numeric"
        autoComplete="off" pattern={india ? "[0-9]{9,18}" : "[0-9]{4,17}"} maxLength={india ? 18 : 17} required readOnly={blocked || busy} />
    </div>
    {error && <p role="alert">{error}</p>}
    <button type="submit" className="glass-action glass-secondary" disabled={busy || unavailable}>{busy ? "Saving…" : blocked ? "Retry same registration" : "Save sandbox recipient"}</button>
    <button type="button" className="glass-underlined" disabled={busy} onClick={onCancel}>Close recipient form</button>
  </form>;
}
