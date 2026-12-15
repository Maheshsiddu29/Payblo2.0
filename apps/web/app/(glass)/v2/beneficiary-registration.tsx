"use client";

import { parseUuid } from "@payblo/shared/v2";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ACH, REGISTRATION_PATH, readBeneficiaryRegistration, readBeneficiaryResult, readDeliveryMethods } from "./beneficiary-service.ts";
import { RECIPIENT_CORRIDORS, type RecipientCorridor } from "./recipient-corridors.ts";
import { Field } from "./controls.tsx";
import { readBankRecipient } from "./recipient-service.ts";
import { api, ServiceError } from "./service.ts";
import { useWallet } from "./wallet.tsx";

const STATUS = {
  AWAITING_DETAILS: "Waiting for sandbox account details.",
  SUBMITTING: "The provider is processing this registration.",
  REGISTERED: "The sandbox provider accepted the account details.",
  REJECTED: "The sandbox provider rejected the registration.",
  OUTCOME_UNKNOWN: "The provider outcome is unknown. Check this registration before submitting again.",
  EXPIRED: "This registration expired.",
  MANUAL_REVIEW: "This registration requires review.",
};
const LABELS = {
  first_name: "Account holder first name", last_name: "Account holder last name",
  account_number: "Test account number", aba: "Test routing number", ifsc: "IFSC code",
} as Record<string, string>;

type Registration = ReturnType<typeof readBeneficiaryRegistration>;

/** Inputs: onSaved - Receives the masked recipient. onClose - Closes the panel. Returns: A sandbox registration and recovery form. Errors: Safe status without account details. */
export function BeneficiaryRegistration({ corridor = "US-USD", onSaved, onClose }: {
  corridor?: RecipientCorridor; onSaved: (recipient: ReturnType<typeof readBankRecipient>) => void; onClose: () => void;
}) {
  const spec = RECIPIENT_CORRIDORS[corridor];
  const { invalidateSession } = useWallet();
  const [methods, setMethods] = useState<ReturnType<typeof readDeliveryMethods> | null>(null);
  const [deliveryCheck, setDeliveryCheck] = useState(0);
  const [record, setRecord] = useState<Registration | null>(null);
  const [recoveryId, setRecoveryId] = useState("");
  const [needsCheck, setNeedsCheck] = useState(false);
  const [elapsedDeadline, setElapsedDeadline] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const detailsDeadline = record?.state === "AWAITING_DETAILS" ? record.expiresAt
    : record?.state === "OUTCOME_UNKNOWN" ? record.replayUntil : null;

  useEffect(() => {
    if (!detailsDeadline) return;
    const timer = setTimeout(() => setElapsedDeadline(detailsDeadline), Math.max(0, Date.parse(detailsDeadline) - Date.now()));
    return () => clearTimeout(timer);
  }, [detailsDeadline]);

  useEffect(() => {
    const controller = new AbortController();
    void api(`remittance/delivery-methods?country=${spec.country}&currency=${spec.currency}`, (value) => readDeliveryMethods(value, corridor), { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setMethods(value); })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
        else setError(`Could not check the ${spec.country}/${spec.currency} delivery methods.`);
      });
    return () => controller.abort();
  }, [deliveryCheck, invalidateSession, corridor, spec.country, spec.currency]);

  /** Inputs: cause - Failed API call. message - Safe fallback text. Returns: Inline error or sign-in recovery. Errors: None. */
  function showError(cause: unknown, message: string) {
    if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
    else setError(message);
  }

  /** Inputs: None. Returns: Core's new registration and its requirements. Errors: Shown inline. */
  async function start() {
    if (lock.current || !methods?.supported) return;
    lock.current = true;
    setBusy(true); setError("");
    try {
      setRecord(await api(REGISTRATION_PATH, readBeneficiaryRegistration, { method: "POST",
        body: { country: spec.country, currency: spec.currency, deliveryMethod: spec.deliveryMethod } }).then((started) => {
          if (started.corridorKey !== corridor) throw new Error("Registration corridor mismatch.");
          return started;
        }));
    } catch (cause) { showError(cause, "Could not start sandbox registration."); }
    finally { lock.current = false; setBusy(false); }
  }

  /** Inputs: id - Registration ID. Returns: Core's current status and, where registered, the masked recipient. Errors: An ownership or response mismatch. */
  async function readExisting(id: string) {
    const existing = await api(`${REGISTRATION_PATH}/${id}`, readBeneficiaryRegistration);
    if (existing.registrationId !== id) throw new Error("Registration identity mismatch.");
    setRecord(existing);
    setNeedsCheck(false);
    if (existing.recipientId) {
      const recipient = await api(`remittance/recipients/${existing.recipientId}`, readBankRecipient);
      if (recipient.recipientId !== existing.recipientId) throw new Error("Recipient identity mismatch.");
      onSaved(recipient);
    }
    return existing;
  }

  /** Inputs: event - Optional recovery form event. Returns: A checked status for the exact registration ID. Errors: Invalid IDs and access failures are shown inline. */
  async function check(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true); setError("");
    try { await readExisting(record?.registrationId ?? parseUuid(recoveryId.trim(), "Registration ID")); }
    catch (cause) { showError(cause, "Could not open that registration. Check its ID and wallet."); }
    finally { lock.current = false; setBusy(false); }
  }

  /** Inputs: event - Details form submission. Returns: Authenticated outcome for the existing registration. Errors: A lost response requires a status read before replay. */
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!record || lock.current || needsCheck || !detailsDeadline) return;
    if (Date.parse(detailsDeadline) <= Date.now()) { setElapsedDeadline(detailsDeadline); return; }
    const form = event.currentTarget;
    const data = new FormData(form);
    const fields = Object.fromEntries(record.fields.filter((field) => field.collected)
      .map(({ name }) => [name, String(data.get(name) ?? "").trim()]).filter(([, value]) => value !== ""));
    lock.current = true;
    setBusy(true); setError("");
    try {
      const result = await api(`${REGISTRATION_PATH}/${record.registrationId}/submit`, readBeneficiaryResult, {
        method: "POST", key: record.registrationId, body: { displayName: String(data.get("label") ?? "").trim(), fields },
      });
      if (result.registration.registrationId !== record.registrationId) throw new Error("Registration identity mismatch.");
      setRecord(result.registration);
      if (result.recipient) { form.reset(); onSaved(result.recipient); }
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "VALIDATION_FAILED") {
        setError("Check the required sandbox account details and try again.");
      } else {
        form.reset();
        setNeedsCheck(true);
        try {
          const updated = await readExisting(record.registrationId);
          if (updated.state === "AWAITING_DETAILS" || updated.state === "OUTCOME_UNKNOWN") {
            showError(cause, "The submission could not be confirmed. If Core permits a retry, use the same details for this registration.");
          }
        } catch { showError(cause, "Could not confirm the registration. Check this registration again before submitting."); }
      }
    } finally { lock.current = false; setBusy(false); }
  }

  return <div className="glass-stack" aria-label="Sandbox beneficiary registration">
    <p className="glass-caption">Test details only. Provider registration checks the format of the details. Account ownership remains unverified.</p>
    {!record ? <>
      {methods ? <ul>{methods.methods.map((method) => <li key={method.method}>
        {method.method === ACH ? "US · USD Standard ACH" : method.method === spec.deliveryMethod ? spec.label : method.name} · {method.supported ? "Available in sandbox" : "Unavailable in Payblo"}
      </li>)}</ul> : !error ? <p role="status">Checking supported delivery methods…</p>
        : <button type="button" className="glass-underlined" disabled={busy}
          onClick={() => { setError(""); setDeliveryCheck((count) => count + 1); }}>Check delivery methods again</button>}
      {methods?.supported && <button type="button" className="glass-action glass-secondary" disabled={busy} onClick={() => void start()}>
        Start sandbox registration</button>}
      <form className="glass-stack" onSubmit={(event) => void check(event)}>
        <Field label="Registration ID" id="beneficiary-resume" value={recoveryId} onChange={(event) => setRecoveryId(event.target.value)}
          autoComplete="off" maxLength={36} />
        <button type="submit" className="glass-underlined" disabled={busy || !recoveryId.trim()}>Open existing registration</button>
      </form>
    </> : <>
      <p className="glass-caption">Registration ID {record.registrationId}</p>
      <p role="status">{STATUS[record.state]}</p>
      {detailsDeadline && detailsDeadline === elapsedDeadline && <p role="status">The details window closed. Check registration status.</p>}
      {!needsCheck && detailsDeadline && detailsDeadline !== elapsedDeadline && <form className="glass-stack" onSubmit={(event) => void save(event)}>
        {record.state === "OUTCOME_UNKNOWN" && <p>Enter the same details before the retry window closes.</p>}
        <Field label="Recipient label" id="beneficiary-label" name="label" autoComplete="off" maxLength={80} readOnly={busy} />
        {spec.fields.map((name) => {
          const field = record.fields.find((entry) => entry.name === name && entry.collected);
          if (!field) return null;
          const id = `beneficiary-${name}`;
          // US ACH: CHECKING | SAVING; India (R1): Checking | Savings.
          if (name === "bank_account_type") return <div className="glass-field" key={name}>
            <label htmlFor={id}>Account type</label><select id={id} name={name} required={field.required} disabled={busy} defaultValue="">
              <option value="">Select account type</option>
              <option value={corridor === "IN-INR" ? "Checking" : "CHECKING"}>Checking</option><option value={corridor === "IN-INR" ? "Savings" : "SAVING"}>Savings</option>
            </select></div>;
          const bankNumber = name === "account_number" || name === "aba";
          const india = corridor === "IN-INR";
          // IFSC is a bank branch code, shown as typed (not masked) so it can be checked; account numbers stay masked.
          return <Field label={LABELS[name] ?? name} key={name} id={id} name={name} type={bankNumber || field.sensitive && name !== "ifsc" ? "password" : "text"}
            inputMode={bankNumber ? "numeric" : undefined} autoComplete="off" required={field.required}
            pattern={name === "aba" ? "[0-9]{9}" : name === "ifsc" ? "[A-Z]{4}0[A-Z0-9]{6}" : name === "account_number" ? (india ? "[0-9]{9,18}" : "[0-9]{4,17}") : undefined}
            maxLength={name === "aba" ? 9 : name === "ifsc" ? 11 : name === "account_number" ? (india ? 18 : 17) : 100} readOnly={busy} />;
        })}
        <button type="submit" className="glass-action glass-secondary" disabled={busy}>{busy ? "Checking status…" : "Save sandbox recipient"}</button>
      </form>}
      <button type="button" className="glass-underlined" disabled={busy} onClick={() => void check()}>Check registration status</button>
    </>}
    {error && <p role="alert">{error}</p>}
    <button type="button" className="glass-underlined" disabled={busy} onClick={onClose}>Close recipient form</button>
  </div>;
}
