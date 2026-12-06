"use client";

/**
 * Customer payment page. The compiler builds a draft. The customer authorizes
 * it, if at all, through the existing POST /intents route.
 */

import {
  CONFIRM_WINDOW_SECONDS,
  VOICE_SILENCE_MS,
  bindWallet,
  compilePaymentDraft,
  createVoiceSession,
  formatRupees,
  formatUsdc,
  maskDestination,
  paymentSummary,
  postReviewedIntent,
  reduceVoice,
  reviewPayment,
  toIntentRequest,
  type ExecutionEvent,
  type FormInput,
  type LastPayment,
  type PaymentDraft,
  type PaymentReview,
  type SessionContact,
  type SubmitLock,
  type VoiceSession,
} from "@payblo/shared";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { PaymentRoom } from "./payment-room";
import { PromptBar } from "./prompt-bar";

const SUGGESTIONS = [
  "Send 100 USDC to Mom.",
  "Send 50 USDC to Rahul at the best rate.",
  "Pay Dad using the most reliable agent.",
  "I want Mom to receive 5000 INR.",
  "Send twenty-five USDC to Rahul.",
] as const;

const PREFERENCE_LABEL = {
  BALANCED: "Balanced",
  AGGRESSIVE: "Best rate (AGGRESSIVE)",
  CONSERVATIVE: "Most reliable (CONSERVATIVE)",
} as const;

type SpeechRow = ArrayLike<{ transcript: string }> & { isFinal: boolean };

type SpeechRecognizer = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechRow> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

/**
 * Finds the browser speech API when this browser has one.
 *
 * Inputs: none.
 *
 * Returns:
 *   The constructor, or null.
 *
 * Errors: None.
 */
function speechRecognizer(): (new () => SpeechRecognizer) | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognizer;
    webkitSpeechRecognition?: new () => SpeechRecognizer;
  };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
}

/**
 * Reads the configured settlement asset. An empty value stays empty.
 *
 * Inputs: none.
 *
 * Returns:
 *   The public asset address, or null when it was not configured.
 *
 * Errors: None.
 */
function settlementAsset(): string | null {
  const value = process.env.NEXT_PUBLIC_SETTLEMENT_ASSET?.trim() ?? "";
  return value === "" ? null : value;
}

/**
 * Reads the configured network label. An empty value stays empty.
 *
 * Inputs: none.
 *
 * Returns:
 *   The public network name, or null when it was not configured.
 *
 * Errors: None.
 */
function settlementNetwork(): string | null {
  const value = process.env.NEXT_PUBLIC_SETTLEMENT_NETWORK?.trim() ?? "";
  return value === "" ? null : value;
}

/**
 * Renders one review figure.
 *
 * Inputs:
 *   label - Field name.
 *   value - Text to show. Unavailable stays visible.
 *
 * Returns:
 *   A labeled row.
 *
 * Errors: None.
 */
function ReviewRow({ label, value }: { label: string; value: string }): ReactNode {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-zinc-200 py-2 text-sm">
      <dt className="text-zinc-500">{label}</dt>
      <dd className="text-right font-medium text-zinc-950">{value}</dd>
    </div>
  );
}

/**
 * Payment assistant. Contacts live in this tab only.
 *
 * Inputs: none.
 *
 * Returns:
 *   The instruction field, contact chips, preview, review, and activity list.
 *
 * Errors: None. Authorization failures are shown as text.
 */
export function PaymentAssistant(): ReactNode {
  const [prompt, setPrompt] = useState("");
  const [contacts, setContacts] = useState<SessionContact[]>([]);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [contactName, setContactName] = useState("");
  const [contactUpi, setContactUpi] = useState("");
  const [contactError, setContactError] = useState("");
  const [draft, setDraft] = useState<PaymentDraft | null>(null);
  const [lastPayment, setLastPayment] = useState<LastPayment | null>(null);
  const [form, setForm] = useState<FormInput>({
    contactId: null,
    amount: "",
    currency: "USDC",
    preference: null,
    maxFeeUsdc: null,
  });
  const [useForm, setUseForm] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);
  const [interim, setInterim] = useState("");
  const [voiceNote, setVoiceNote] = useState("");
  const [token, setToken] = useState("");
  const [lock, setLock] = useState<SubmitLock | null>(null);
  const [authMessage, setAuthMessage] = useState("");
  const [intentId, setIntentId] = useState<string | null>(null);
  const [session, setSession] = useState<VoiceSession>(() => createVoiceSession("payblo-tab"));
  const events: ExecutionEvent[] = [];
  const asset = settlementAsset();
  const network = settlementNetwork();
  const sessionRef = useRef(session);
  const voiceRef = useRef(false);
  const speakingRef = useRef(false);
  const recognizerRef = useRef<SpeechRecognizer | null>(null);
  const piecesRef = useRef(new Map<number, string>());
  const silenceRef = useRef<number | null>(null);
  const serialRef = useRef(0);
  sessionRef.current = session;
  voiceRef.current = voiceMode;

  const review: PaymentReview | null = useMemo(() => {
    if (draft === null) return null;
    return reviewPayment(draft, null, null, BigInt(Math.floor(Date.now() / 1000)), asset);
  }, [asset, draft]);

  /**
   * Compiles the current instruction. Speech and typing use the same compiler.
   *
   * Inputs:
   *   nextPrompt - Instruction to read.
   *   fromVoice - True when the text came from the microphone.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  /**
   * Stops the browser recognizer without storing audio.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function stopRecognizer(): void {
    if (silenceRef.current !== null) window.clearTimeout(silenceRef.current);
    recognizerRef.current?.stop();
    recognizerRef.current = null;
    setListening(false);
  }

  /**
   * Speaks text and pauses recognition until the browser finishes.
   *
   * Inputs:
   *   text - Words to speak. This must not include a raw UPI.
   *   done - Called after speech ends. Not called when speech cannot start.
   *
   * Returns:
   *   True when the browser accepted the utterance.
   *
   * Errors: None.
   */
  function speak(text: string, done: () => void): boolean {
    if (typeof window === "undefined" || window.speechSynthesis === undefined) {
      setVoiceNote("This browser cannot speak the summary, so voice confirmation stays off.");
      return false;
    }
    speakingRef.current = true;
    stopRecognizer();
    setSession((current) => reduceVoice(current, { type: "SPEAK_START" }));
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => {
      speakingRef.current = false;
      setSession((current) => reduceVoice(current, { type: "SPEAK_END" }));
      if (voiceRef.current && document.visibilityState === "visible") startRecognizer();
      done();
    };
    utterance.onerror = () => {
      speakingRef.current = false;
      setSession((current) => reduceVoice(current, { type: "SPEAK_END" }));
      setVoiceNote("Speech playback failed. Voice confirmation was not opened.");
    };
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
    return true;
  }

  /**
   * Compiles one finalized utterance and moves the conversation.
   *
   * Inputs:
   *   text - Final transcript or typed instruction.
   *   id - Id that makes a repeated final a no-op.
   *   fromVoice - True when the text came from the microphone.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function acceptUtterance(text: string, id: string, fromVoice: boolean): void {
    const compiled = compilePaymentDraft({
      prompt: text,
      contacts,
      lastPayment,
      form: useForm ? form : null,
      selectedContactId,
    });
    const now = BigInt(Math.floor(Date.now() / 1000));
    const priced = reviewPayment(compiled.draft, null, null, now, asset);
    let next = sessionRef.current;
    if (fromVoice || next.state !== "IDLE") {
      next = reduceVoice(next, {
        type: "FINAL",
        id,
        text,
        speech: compiled.speech,
        draft: compiled.draft,
        review: priced,
        now,
        walletBinding: bindWallet(token),
        network,
      });
      setSession(next);
    }
    setDraft(next.draft ?? compiled.draft);
    setLock(null);
    setAuthMessage(next.message ?? "");
    if (next.state === "AUTHORIZING_WALLET") {
      void authorize(next);
      return;
    }
    if (!fromVoice || next.state === "IDLE") return;
    if (next.state === "PREVIEW_READY" && next.review?.readyToAuthorize === true && next.draft !== null) {
      const summary = paymentSummary({
        recipient: next.draft.contactName ?? "the recipient",
        mask: maskFor(next.draft.contactId),
        asset: next.review.settlementAsset ?? "not configured",
        maxDebit: next.review.maxDebitUsdc === null ? "unavailable" : `${formatUsdc(next.review.maxDebitUsdc)} USDC`,
        maxFee: next.review.maxFeeUsdc === null ? "unavailable" : `${formatUsdc(next.review.maxFeeUsdc)} USDC`,
        minReceive: next.review.minInrPaise === null ? "unavailable" : `${formatRupees(next.review.minInrPaise)} INR`,
        preference: PREFERENCE_LABEL[next.review.preference],
        network: network ?? "not configured",
        expiry: next.review.deadlineSeconds === null ? "missing" : `${next.review.deadlineSeconds.toString()} unix seconds`,
      });
      const opened = speak(summary, () => {
        setSession((current) => reduceVoice(current, {
          type: "SPOKEN",
          summary,
          nonce: crypto.randomUUID(),
          expiresAt: BigInt(Math.floor(Date.now() / 1000)) + CONFIRM_WINDOW_SECONDS,
        }));
      });
      if (!opened) setVoiceNote("The preview is on screen. This browser did not speak it, so say-confirm stays off.");
      return;
    }
    const question = next.draft?.issues[0]?.text ?? next.message;
    if (question !== null && question !== undefined) speak(question, () => undefined);
  }

  /**
   * Masks the selected contact without reading the identifier aloud.
   *
   * Inputs:
   *   contactId - Session contact id, or null.
   *
   * Returns:
   *   A masked destination, or "saved contact" when none is selected.
   *
   * Errors: None.
   */
  function maskFor(contactId: string | null): string {
    const contact = contacts.find((item) => item.id === contactId);
    return contact === undefined ? "saved contact" : maskDestination(contact.upi);
  }

  /**
   * Starts browser speech recognition after voice mode is on.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None. A missing API or a denied permission is shown as text.
   */
  function startRecognizer(): void {
    if (!voiceRef.current || speakingRef.current || document.visibilityState === "hidden") return;
    const Recognizer = speechRecognizer();
    if (Recognizer === null) {
      setVoiceNote("This browser has no speech recognition. Type the payment or use the form. Payblo does not run a local speech model.");
      setSession((current) => reduceVoice(current, { type: "MIC_DENIED" }));
      setVoiceMode(false);
      return;
    }
    if (recognizerRef.current !== null) return;
    const recognizer = new Recognizer();
    recognizer.lang = "en-US";
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        voiceRef.current = false;
        stopRecognizer();
        setVoiceMode(false);
        setSession((current) => reduceVoice(current, { type: "MIC_DENIED" }));
        setVoiceNote("Microphone permission was denied.");
      }
    };
    recognizer.onend = () => {
      recognizerRef.current = null;
      setListening(false);
      if (voiceRef.current && !speakingRef.current && document.visibilityState === "visible") startRecognizer();
    };
    recognizer.onresult = (event) => {
      if (speakingRef.current) return;
      let pending = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const row = event.results[index];
        const said = row?.[0]?.transcript ?? "";
        if (row?.isFinal === true) piecesRef.current.set(index, said);
        else pending += said;
      }
      setInterim(pending);
      if (silenceRef.current !== null) window.clearTimeout(silenceRef.current);
      silenceRef.current = window.setTimeout(() => {
        const text = [...piecesRef.current.values()].join(" ").replace(/\s+/g, " ").trim();
        piecesRef.current.clear();
        setInterim("");
        if (text === "") return;
        serialRef.current += 1;
        acceptUtterance(text, `voice-${serialRef.current}`, true);
      }, VOICE_SILENCE_MS);
    };
    recognizerRef.current = recognizer;
    try {
      recognizer.start();
      setListening(true);
      setSession((current) => current.state === "IDLE" ? reduceVoice(current, { type: "START_LISTENING" }) : current);
    } catch {
      setVoiceNote("The microphone could not start.");
      recognizerRef.current = null;
    }
  }

  /**
   * Saves a contact for this tab. The UPI is not copied into the draft.
   *
   * Inputs:
   *   event - Form submit.
   *
   * Returns: nothing.
   *
   * Errors: None. A bad name is shown next to the form.
   */
  function addContact(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = contactName.trim();
    const upi = contactUpi.trim();
    if (name === "" || upi === "" || upi.includes("\n") || name.length > 40 || upi.length > 120) {
      setContactError("Enter a name and a UPI. The UPI stays in this tab.");
      return;
    }
    if (contacts.some((contact) => contact.name.trim().toLowerCase() === name.toLowerCase())) {
      setContactError("That name is already saved. Two contacts with one name would be ambiguous.");
      return;
    }
    setContacts((current) => [...current, { id: crypto.randomUUID(), name, upi }]);
    setContactName("");
    setContactUpi("");
    setContactError("");
  }

  /**
   * Compiles a typed instruction without treating it as a spoken confirmation.
   *
   * Inputs:
   *   nextPrompt - Text from the keyboard or a suggestion.
   *
   * Returns: nothing.
   *
   * Errors: None.
   */
  function readInstruction(nextPrompt: string): void {
    setPrompt(nextPrompt);
    serialRef.current += 1;
    acceptUtterance(nextPrompt, `typed-${serialRef.current}`, false);
  }

  useEffect(() => {
    /**
     * Stops recognition when the tab is hidden.
     *
     * Inputs: none.
     *
     * Returns: nothing.
     *
     * Errors: None.
     */
    function onHide(): void {
      if (document.visibilityState !== "hidden") return;
      stopRecognizer();
      setSession((current) => reduceVoice(current, { type: "STOP" }));
    }
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      stopRecognizer();
    };
  }, []);

  /**
   * Submits the reviewed draft once. A second click is ignored while it is open.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None. A refused request is shown without the recipient identifier.
   */
  async function authorize(active: VoiceSession | null = null): Promise<void> {
    const currentDraft = active?.draft ?? draft;
    const currentReview = active?.review ?? review;
    if (currentDraft === null || currentReview === null || !currentReview.readyToAuthorize || lock?.phase === "pending" || lock?.phase === "settled") {
      return;
    }
    const contact = contacts.find((item) => item.id === currentDraft.contactId);
    if (contact === undefined) {
      setAuthMessage("The selected contact is no longer in this tab.");
      return;
    }
    if (token.trim() === "") {
      setAuthMessage("Enter the customer session token. This page cannot sign for you.");
      return;
    }
    const key = active?.idempotencyKey ?? lock?.key ?? crypto.randomUUID();
    let body;
    try {
      body = toIntentRequest(currentReview, contact.upi, key);
    } catch {
      setAuthMessage("The draft is not ready to authorize.");
      return;
    }
    const api = process.env.NEXT_PUBLIC_API_URL?.trim() || "http://127.0.0.1:3001";
    let result;
    try {
      result = await postReviewedIntent(fetch, `${api}/intents`, token, body, lock);
    } catch {
      setSession((current) => reduceVoice(current, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown: true }));
      setAuthMessage("The outcome is unknown. The same intent must be reconciled, not sent again.");
      return;
    }
    setLock(result.lock);
    if (result.intentId === null) {
      const unknown = result.error === "The execution API could not be reached.";
      setSession((current) => reduceVoice(current, { type: "WALLET", ok: false, intentId: null, orderVerified: false, unknown }));
      setAuthMessage(result.error ?? "Authorization did not complete.");
      return;
    }
    setIntentId(result.intentId);
    setSession((current) => reduceVoice(current, { type: "WALLET", ok: true, intentId: result.intentId, orderVerified: false, unknown: false }));
    setLastPayment({
      contactId: contact.id,
      amountUsdc: currentDraft.amountUsdc,
      amountInrPaise: currentDraft.amountInrPaise,
    });
    setAuthMessage(
      result.replayed
        ? "The execution API returned the existing intent. No second payout was created."
        : "The intent was accepted. This page did not start a payout. Autonomous execution stays off until the duplicate-lock and worker-fencing issues are resolved.",
    );
  }

  const questions = draft?.issues.filter((issue) => issue.kind === "NEEDS_CLARIFICATION") ?? [];
  const refusals = draft?.issues.filter((issue) => issue.kind !== "NEEDS_CLARIFICATION") ?? [];
  const amountText =
    draft?.amountUsdc !== null && draft?.amountUsdc !== undefined
      ? `${formatUsdc(BigInt(draft.amountUsdc))} USDC`
      : draft?.amountInrPaise !== null && draft?.amountInrPaise !== undefined
        ? `${formatRupees(BigInt(draft.amountInrPaise))} INR`
        : "Needs an answer";

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-8 px-6 py-12">
      <header>
        <p className="text-sm font-medium text-zinc-500">Payblo</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Send a payment</h1>
        <p className="mt-3 max-w-2xl text-sm leading-6 text-zinc-600">
          Describe who should be paid. Payblo turns that into a draft you can review.
          The draft is not a signature, and it does not pick an agent or a chain.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Contacts</h2>
        <p className="text-sm text-zinc-600">
          Saved for this tab only. A UPI is not sent to a model, written to a log, or put on chain from this page.
          This checkout has no encrypted contact store.
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Saved contacts">
          {contacts.length === 0 ? <p className="text-sm text-zinc-500">No contacts yet.</p> : null}
          {contacts.map((contact) => (
            <button
              key={contact.id}
              type="button"
              className={`rounded-full border px-3 py-1 text-sm ${selectedContactId === contact.id ? "border-indigo-600 bg-indigo-50" : "border-zinc-300"}`}
              aria-pressed={selectedContactId === contact.id}
              onClick={() => setSelectedContactId(contact.id)}
            >
              {contact.name}
            </button>
          ))}
        </div>
        <form className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]" onSubmit={addContact}>
          <label className="text-sm">
            Name
            <input className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" value={contactName} autoComplete="off" onChange={(event) => setContactName(event.target.value)} />
          </label>
          <label className="text-sm">
            UPI
            <input className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" value={contactUpi} autoComplete="off" spellCheck={false} onChange={(event) => setContactUpi(event.target.value)} />
          </label>
          <button className="self-end rounded-lg bg-zinc-950 px-3 py-2 text-sm text-white" type="submit">Save contact</button>
        </form>
        {contactError !== "" ? <p className="text-sm text-red-700" role="alert">{contactError}</p> : null}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested commands">
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="rounded-full border border-zinc-300 px-3 py-1 text-left text-sm"
              onClick={() => readInstruction(suggestion)}
            >
              {suggestion}
            </button>
          ))}
        </div>
        <PromptBar value={prompt} onChange={setPrompt} onSend={() => readInstruction(prompt)} busy={listening} />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={voiceMode}
            onChange={(event) => {
              const enabled = event.target.checked;
              voiceRef.current = enabled;
              setVoiceMode(enabled);
              if (!enabled) {
                stopRecognizer();
                setInterim("");
                setSession((current) => reduceVoice(current, { type: "STOP" }));
                return;
              }
              setVoiceNote("Listening for Hey Payblo. Speech is processed by this browser's speech service, not on this device. Payblo does not store the audio.");
              setSession((current) => current.state === "IDLE" ? reduceVoice(current, { type: "START_LISTENING" }) : current);
              startRecognizer();
            }}
          />
          Hey Payblo voice mode
        </label>
        <p className="flex items-center gap-2 text-sm text-zinc-600">
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${listening ? "animate-pulse bg-indigo-600 motion-reduce:animate-none" : "bg-zinc-300"}`} aria-hidden="true" />
          {listening ? "Listening" : "Microphone off"}
          <span className="text-zinc-400">· {session.state.replaceAll("_", " ").toLowerCase()}</span>
        </p>
        {interim !== "" ? <p className="text-sm text-zinc-500" aria-live="polite">Hearing: {interim}</p> : null}
        {session.state === "AWAITING_CONFIRMATION" ? <p className="text-sm text-zinc-800">Say confirm, including the amount and recipient if this is a new contact. That is not a signature.</p> : null}
        {voiceNote !== "" ? <p className="text-sm text-zinc-600">{voiceNote}</p> : null}
        {session.message !== null && session.message !== authMessage ? <p className="text-sm text-zinc-700">{session.message}</p> : null}
      </section>

      {draft !== null ? (
        <section className="rounded-2xl border border-zinc-200 p-4">
          <h2 className="text-sm font-semibold">Payment preview</h2>
          <dl className="mt-2">
            <ReviewRow label="Recipient" value={draft.contactName ?? "Needs an answer"} />
            <ReviewRow label="Amount" value={amountText} />
            <ReviewRow label="Preference" value={PREFERENCE_LABEL[draft.preference]} />
            <ReviewRow label="Your fee ceiling" value={draft.maxFeeUsdc === null ? "Not set" : `${formatUsdc(BigInt(draft.maxFeeUsdc))} USDC`} />
          </dl>
          {questions.length > 0 ? (
            <div className="mt-3 space-y-1 text-sm text-zinc-800">
              {questions.map((issue) => <p key={issue.text}>{issue.text}</p>)}
            </div>
          ) : null}
          {refusals.length > 0 ? (
            <div className="mt-3 space-y-1 text-sm text-red-800" role="alert">
              {refusals.map((issue) => <p key={issue.text}>{issue.text}</p>)}
            </div>
          ) : null}
          {draft.notes.map((note) => <p key={note} className="mt-2 text-sm text-zinc-500">{note}</p>)}
        </section>
      ) : null}

      <details className="rounded-2xl border border-zinc-200 p-4">
        <summary className="cursor-pointer text-sm font-semibold">Use the payment form instead</summary>
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            setUseForm(true);
            const compiled = compilePaymentDraft({
              prompt,
              contacts,
              lastPayment,
              form,
              selectedContactId,
            });
            setDraft(compiled.draft);
            setLock(null);
            setIntentId(null);
            setAuthMessage("");
          }}
        >
          <label className="text-sm">
            Contact
            <select className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" value={form.contactId ?? ""} onChange={(event) => setForm({ ...form, contactId: event.target.value === "" ? null : event.target.value })}>
              <option value="">Prompt or chip</option>
              {contacts.map((contact) => <option key={contact.id} value={contact.id}>{contact.name}</option>)}
            </select>
          </label>
          <label className="text-sm">
            Preference
            <select
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2"
              value={form.preference ?? ""}
              onChange={(event) => setForm({
                ...form,
                preference: event.target.value === "" ? null : event.target.value as FormInput["preference"],
              })}
            >
              <option value="">Balanced, unless the instruction says otherwise</option>
              <option value="BALANCED">Balanced</option>
              <option value="AGGRESSIVE">Best rate</option>
              <option value="CONSERVATIVE">Most reliable</option>
            </select>
          </label>
          <label className="text-sm">
            Amount
            <input className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" inputMode="decimal" value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} />
          </label>
          <label className="text-sm">
            Currency
            <select className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" value={form.currency} onChange={(event) => setForm({ ...form, currency: event.target.value === "INR" ? "INR" : "USDC" })}>
              <option value="USDC">USDC</option>
              <option value="INR">INR</option>
            </select>
          </label>
          <button className="rounded-lg border border-zinc-300 px-3 py-2 text-sm sm:col-span-2" type="submit">Preview this form</button>
        </form>
      </details>

      <section className="rounded-2xl border border-zinc-950 p-4">
        <h2 className="text-sm font-semibold">Review before authorization</h2>
        <p className="mt-2 text-sm text-zinc-600">Nothing is signed until you authorize, and only the execution API can record the intent.</p>
        {review === null ? <p className="mt-3 text-sm text-zinc-500">Read an instruction to see the review.</p> : (
          <dl>
            <ReviewRow label="Recipient" value={review.contactName ?? "Missing"} />
            <ReviewRow label="Destination" value={maskFor(draft?.contactId ?? null)} />
            <ReviewRow label="Settlement token" value={review.settlementAsset ?? "Not configured"} />
            <ReviewRow label="Network" value={network ?? "Not configured"} />
            <ReviewRow label="Maximum debit" value={review.maxDebitUsdc === null ? "Unavailable" : `${formatUsdc(review.maxDebitUsdc)} USDC`} />
            <ReviewRow label="Maximum fee" value={review.maxFeeUsdc === null ? "Unavailable" : `${formatUsdc(review.maxFeeUsdc)} USDC`} />
            <ReviewRow label="Minimum recipient amount" value={review.minInrPaise === null ? "Unavailable" : `${formatRupees(review.minInrPaise)} INR`} />
            <ReviewRow label="Preference" value={PREFERENCE_LABEL[review.preference]} />
            <ReviewRow label="Expiry" value={review.deadlineSeconds === null ? "Missing" : `Unix ${review.deadlineSeconds.toString()} seconds`} />
          </dl>
        )}
        {review?.blockers.map((blocker) => <p key={blocker} className="mt-2 text-sm text-red-800" role="alert">{blocker}</p>)}
        <label className="mt-4 block text-sm">
          Customer session token
          <input className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2" type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
        </label>
        <button
          type="button"
          className="mt-4 rounded-lg bg-zinc-950 px-4 py-2 text-sm text-white disabled:bg-zinc-300"
          disabled={review?.readyToAuthorize !== true || lock?.phase === "pending" || lock?.phase === "settled"}
          onClick={() => void authorize()}
        >
          {lock?.phase === "pending" ? "Authorizing…" : "Authorize payment"}
        </button>
        {authMessage !== "" ? <p className="mt-3 text-sm text-zinc-700">{authMessage}</p> : null}
        {intentId !== null ? <p className="mt-1 break-all text-sm text-zinc-500">Intent {intentId}</p> : null}
      </section>

      <PaymentRoom events={events} />
    </main>
  );
}
