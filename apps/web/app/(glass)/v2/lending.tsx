"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  atomicToDecimal, encodeBase58, parseAtomicAmount, parseEnumValue, parseIntegerValue, parseIsoTimestamp, parseText,
  parseTransactionSignature, parseUuid, readNullable, readResponseArray, readResponseObject, type SessionView,
} from "@payblo/shared/v2";
import { readCoreFeatures } from "./features.ts";
import { readRepaymentItem, readRepaymentList, REPAYMENT_STATES } from "./recovery-service.ts";
import { Field, StatePanel } from "./controls.tsx";
import { NetworkBadge, WalletPanel } from "./account.tsx";
import { explorer } from "./presentation.tsx";
import { api, errorMessage, ServiceError, signPreparedWire } from "./service.ts";
import { useWallet } from "./wallet.tsx";

const POSITIONS = "lending/positions";
const REPAYMENTS = "lending/repayments";
type Position = ReturnType<typeof readPosition>;
type Preparation = ReturnType<typeof readRepayment>;
type Status = ReturnType<typeof readStatus>;
type RepaymentItem = ReturnType<typeof readRepaymentItem>;
type Journal = { vaultId: number; positionId: number; prepareKey: string; operationId?: string; submitKey?: string; signature?: string };

/** Inputs: value - Position response. Returns: Identity and the last protocol-read state. Errors: Invalid field or partial verification. */
export function readPosition(value: unknown) {
  const o = readResponseObject(value, "position");
  const collateralLamports = readNullable(o, "collateralLamports", "position", (v, p) => parseAtomicAmount(v, p, { allowZero: true }));
  const debtAtomic = readNullable(o, "debtAtomic", "position", (v, p) => parseAtomicAmount(v, p, { allowZero: true }));
  const verifiedAt = readNullable(o, "verifiedAt", "position", parseIsoTimestamp);
  const state = parseEnumValue(o.state, "position.state", ["OPEN", "REPAID"] as const);
  if ((collateralLamports !== null) !== (verifiedAt !== null) || (debtAtomic !== null) !== (verifiedAt !== null) ||
      state === "REPAID" && (collateralLamports !== "0" || debtAtomic !== "0")) throw new Error("Invalid protocol verification.");
  return { vaultId: parseIntegerValue(o.vaultId, "position.vaultId", 1), positionId: parseIntegerValue(o.positionId, "position.positionId", 1),
    state, collateralLamports, debtAtomic, verifiedAt, disclosure: parseText(o.disclosure, "position.disclosure", 1000) };
}

/** Inputs: value - Prepared repayment JSON. Returns: Validated repay-all bounds and unsigned message. Errors: Invalid terms. */
export function readRepayment(value: unknown) {
  const o = readResponseObject(value, "");
  const debtAtomic = parseAtomicAmount(o.debtAtomic, "debtAtomic", { allowZero: true });
  const maxRepayAtomic = parseAtomicAmount(o.maxRepayAtomic, "maxRepayAtomic");
  const messageSha256 = parseText(o.messageSha256, "messageSha256", 64);
  if (BigInt(maxRepayAtomic) < BigInt(debtAtomic) || !/^[a-f0-9]{64}$/u.test(messageSha256)) throw new Error("Invalid repayment bounds.");
  return { operationId: parseUuid(o.operationId, "operationId"), transaction: parseText(o.transaction, "transaction", 1644), messageSha256,
    lastValidBlockHeight: parseAtomicAmount(o.lastValidBlockHeight, "lastValidBlockHeight"), debtAtomic, maxRepayAtomic,
    collateralLamports: parseAtomicAmount(o.collateralLamports, "collateralLamports", { allowZero: true }),
    networkFeeLamports: parseAtomicAmount(o.networkFeeLamports, "networkFeeLamports"),
    collateralReturnsAs: parseEnumValue(o.collateralReturnsAs, "collateralReturnsAs", ["SOL", "WRAPPED_SOL"] as const) };
}

/** Inputs: value - Read or submit status. Returns: Checked state and signature. Errors: Invalid response. */
function readStatus(value: unknown) {
  const o = readResponseObject(value, "");
  const state = parseEnumValue(o.state, "state", REPAYMENT_STATES);
  const signature = readNullable(o, "signature", "", parseTransactionSignature);
  if (signature === null && state !== "PREPARED" && state !== "EXPIRED") throw new Error("Repayment signature is missing.");
  const recovery = o.statusVersion === undefined ? null : readRepaymentItem(o);
  return { operationId: parseUuid(o.operationId, "operationId"), signature, state, recovery,
    position: o.position === undefined ? null : readNullable(o, "position", "", readPosition) };
}

/** Inputs: status - Validated Core repayment status. Returns: Wording that distinguishes finality and closure. Errors: None. */
function repaymentText(status: Status) {
  switch (status.state) {
    case "FINALIZED": return status.position?.state === "REPAID" ? "Repayment finalized. The protocol verifies the position is repaid."
      : "Repayment finalized. Waiting for the protocol to verify closure.";
    case "CONFIRMED": return "Repayment confirmed. Finality is pending.";
    case "FAILED": return "Repayment failed on Solana.";
    case "EXPIRED": return status.recovery?.expiredReason === "BLOCKHASH_EXPIRED_UNSIGNED"
      ? "The unsigned repayment expired. Core verified that this operation did not land."
      : status.recovery?.expiredReason === "BLOCKHASH_EXPIRED_NOT_LANDED"
        ? "The signed repayment expired. Core verified that this operation did not land." : "Repayment expired.";
    case "PREPARED": return "The repayment is prepared. Core has no recorded signature for this operation.";
    case "SUBMITTED": return "Repayment submitted. Checking network verification.";
  }
}

/** Inputs: key - Wallet-scoped storage location. Returns: A checked journal or null. Errors: Invalid or unavailable storage. */
function readJournal(key: string): Journal | null {
  const raw = localStorage.getItem(key);
  if (raw === null) return null;
  const o = readResponseObject(JSON.parse(raw), "");
  const operationId = o.operationId === undefined ? undefined : parseUuid(o.operationId, "operationId");
  const submitKey = o.submitKey === undefined ? undefined : parseUuid(o.submitKey, "submitKey");
  const signature = o.signature === undefined ? undefined : parseTransactionSignature(o.signature, "signature");
  if ((submitKey === undefined) !== (signature === undefined) || (submitKey && !operationId)) throw new Error("Invalid repayment journal.");
  return { prepareKey: parseUuid(o.prepareKey, "prepareKey"), vaultId: parseIntegerValue(o.vaultId, "vaultId", 1),
    positionId: parseIntegerValue(o.positionId, "positionId", 1), operationId, submitKey, signature };
}

/** Inputs: None. Returns: Lending workspace for the authenticated mainnet wallet. Errors: Shown by the workspace. */
export function LendingPositions({ labLending = false }: { labLending?: boolean }) {
  const wallet = useWallet();
  if (wallet.cluster !== "solana-mainnet" && !labLending) return <section className="glass-stack">
    <NetworkBadge />
    <h2>Borrowing is unavailable</h2>
    <p className="glass-caption">Eligible SOL can back a USDC payment when lending is enabled on Solana Mainnet.</p>
  </section>;
  return wallet.session
    ? <><PositionWorkspace key={wallet.session.walletAddress} session={wallet.session} />
      {labLending && <p className="glass-caption">Isolated lending fixture · no live borrowing</p>}</>
    : <section className="glass-stack">
      <NetworkBadge />
      <p className="glass-caption">Sign in to view protocol-verified lending positions and any repayment in progress.</p>
      <WalletPanel />
    </section>;
}

/** Inputs: session - Verified position owner. Returns: Protocol positions and an idempotent repay-and-withdraw flow. Errors: Shown inline. */
function PositionWorkspace({ session }: { session: SessionView }) {
  const wallet = useWallet();
  const key = `payblo-v2:repay:${session.cluster}:${session.walletAddress}`;
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [draft, setDraft] = useState<Journal | null>(null);
  const [prepared, setPrepared] = useState<Preparation | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [statusCheck, setStatusCheck] = useState(0);
  const [repaymentEnabled, setRepaymentEnabled] = useState(false);
  const [repaymentHistory, setRepaymentHistory] = useState<RepaymentItem[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [historyCheck, setHistoryCheck] = useState(0);
  const [recoveryEntry, setRecoveryEntry] = useState("");
  const [recoveryId, setRecoveryId] = useState("");
  const operationId = draft?.operationId ?? recoveryId;
  const signed = useRef<string | null>(null);
  const lock = useRef(false);
  const statusRecord = useRef<Status | null>(null);
  const invalidateSession = wallet.invalidateSession;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    try { setDraft(readJournal(key)); setReady(true); }
    catch {
      setReady(false);
      setNotice("Local recovery storage is unavailable. You can still read your positions or check a known repayment ID.");
    }
    void api(POSITIONS, (value) => readResponseArray(readResponseObject(value, "").items, "items", 250, readPosition),
      { signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) setPositions(items);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setNotice(cause instanceof ServiceError && cause.code === "NOT_FOUND" ? "Jupiter Lend is unavailable on this service." : errorMessage(cause));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [key, refresh, invalidateSession]);

  useEffect(() => {
    const controller = new AbortController();
    void api("features", readCoreFeatures, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted && value.cluster === session.cluster) setRepaymentEnabled(value.repayments);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted && cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
    });
    return () => controller.abort();
  }, [session.cluster, invalidateSession]);

  useEffect(() => {
    const controller = new AbortController();
    setHistoryError(false);
    void api(REPAYMENTS, readRepaymentList, { signal: controller.signal }).then((page) => {
      if (!controller.signal.aborted) setRepaymentHistory(page.items);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else setHistoryError(true);
    });
    return () => controller.abort();
  }, [historyCheck, refresh, invalidateSession]);

  /** Inputs: value - State read from the API. record - Current repayment journal. Returns: Nothing. Errors: Operation, signature or position mismatch. */
  const acceptStatus = useCallback((value: Status, record: Pick<Journal, "operationId"> & Partial<Journal>) => {
    if (value.operationId !== record.operationId || value.recovery && record.vaultId !== undefined &&
        (value.recovery.vaultId !== record.vaultId || value.recovery.positionId !== record.positionId) || record.signature && value.signature !== null && value.signature !== record.signature ||
        value.position && (value.state !== "FINALIZED" || record.vaultId !== undefined && value.position.vaultId !== record.vaultId || record.positionId !== undefined && value.position.positionId !== record.positionId)) {
      throw new Error("Repayment status binding mismatch.");
    }
    const prior = statusRecord.current;
    if (prior?.operationId === value.operationId) {
      if (value.recovery && prior.recovery && value.recovery.statusVersion < prior.recovery.statusVersion) return prior;
      if (prior.state === "FAILED" || prior.state === "EXPIRED" ||
          prior.state === "FINALIZED" && (value.state !== "FINALIZED" || prior.position?.state === "REPAID") ||
          prior.state === "CONFIRMED" && value.state === "SUBMITTED" ||
          prior.signature !== null && value.signature === null) return prior;
    }
    statusRecord.current = value;
    setStatus(value);
    if (value.state === "EXPIRED" || value.state === "FAILED" || value.state === "FINALIZED") {
      setPrepared(null);
      signed.current = null;
    }
    return value;
  }, []);

  useEffect(() => {
    if (!operationId) return;
    const record = draft ?? { operationId };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let terminal = false;
    let failures = 0;

    /** Inputs: None. Returns: Reads this operation when visible and online. Errors: Retains the journal and latest verified status. */
    async function checkStatus() {
      if (running || terminal || document.hidden || navigator.onLine === false) return;
      clearTimeout(timer);
      running = true;
      try {
        const value = await api(`${REPAYMENTS}/${record.operationId}`, readStatus, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const accepted = acceptStatus(value, record);
        failures = 0;
        terminal = accepted.state === "FAILED" || accepted.state === "EXPIRED" ||
          accepted.state === "PREPARED" && !draft?.submitKey ||
          accepted.state === "FINALIZED" && accepted.position?.state === "REPAID";
        setNotice((text) => text === "Repayment status is unavailable. Check this operation before authorizing another." ? "" : text);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) {
          terminal = true;
          invalidateSession();
        } else if (!draft && cause instanceof ServiceError && ["NOT_FOUND", "FORBIDDEN"].includes(cause.code)) {
          terminal = true;
          setNotice("The repayment record could not be opened for this wallet. Check the operation ID.");
        } else {
          failures += 1;
          setNotice("Repayment status is unavailable. Check this operation before authorizing another.");
        }
      } finally {
        running = false;
        if (!controller.signal.aborted && !terminal && !document.hidden) {
          timer = setTimeout(checkStatus, Math.min(4500 * 2 ** failures, 30_000));
        }
      }
    }
    void checkStatus();
    document.addEventListener("visibilitychange", checkStatus);
    window.addEventListener("online", checkStatus);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkStatus);
      window.removeEventListener("online", checkStatus);
    };
  }, [draft, operationId, statusCheck, acceptStatus, invalidateSession]);

  useEffect(() => {
    /** Inputs: event - Update from another tab. Returns: Restores its repayment journal without writing it. Errors: Keeps all authorization controls blocked. */
    function storageChanged(event: StorageEvent) {
      if (event.key !== key) return;
      try {
        const next = readJournal(key);
        if (statusRecord.current?.operationId !== next?.operationId) {
          statusRecord.current = null;
          setStatus(null);
        }
        setPrepared(null);
        signed.current = null;
        setDraft(next);
        if (!next) setRefresh((count) => count + 1);
      } catch {
        setReady(false);
        setPrepared(null);
        setNotice("Repayment recovery storage is unavailable. Check your current position before starting another repayment.");
      }
    }
    window.addEventListener("storage", storageChanged);
    return () => window.removeEventListener("storage", storageChanged);
  }, [key]);

  /** Inputs: record - Current wallet operation. Returns: Nothing. Errors: Storage failures stop authorization. */
  function save(record: Journal) {
    localStorage.setItem(key, JSON.stringify(record));
    setDraft(record);
  }

  /** Inputs: work - Explicit user action. Returns: Nothing. Errors: Shown inline. */
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (navigator.locks) await navigator.locks.request(key, { ifAvailable: true }, async (lease) => {
        if (lease) await work();
        else setNotice("This repayment is open in another tab.");
      });
      else setNotice("This browser cannot coordinate repayment across tabs. Open Payblo in a browser with repayment recovery support.");
    } catch (cause) {
      if (cause instanceof ServiceError && ["UNAUTHENTICATED", "SESSION_EXPIRED"].includes(cause.code)) invalidateSession();
      else {
        if (cause instanceof ServiceError && cause.code === "OUTCOME_PENDING") setHistoryCheck((count) => count + 1);
        setNotice(errorMessage(cause));
      }
    } finally { lock.current = false; setBusy(false); }
  }

  /** Inputs: position - Readback for this wallet. Returns: Repay-all review without wallet authorization. Errors: Position changed or unavailable. */
  async function prepare(position: Pick<Position, "vaultId" | "positionId">) {
    if (!repaymentEnabled) return;
    const prior = readJournal(key);
    if (prior && (prior.submitKey || prior.vaultId !== position.vaultId || prior.positionId !== position.positionId)) {
      setDraft(prior);
      throw new ServiceError("INVALID_STATE", "Check the existing repayment before preparing another.");
    }
    const { vaultId, positionId } = position;
    const active = prior ? null : await api(`${REPAYMENTS}?vaultId=${vaultId}&positionId=${positionId}&active=true`, readRepaymentList);
    if (active?.items.some((item) => item.vaultId !== vaultId || item.positionId !== positionId) || (active?.items.length ?? 0) > 1) {
      throw new Error("Repayment recovery binding mismatch.");
    }
    const existing = active?.items[0];
    const record = prior ?? { vaultId, positionId, prepareKey: crypto.randomUUID(), operationId: existing?.operationId };
    if (existing) {
      save(record);
      acceptStatus({ ...existing, recovery: existing, position: null }, record);
    }
    if (record.operationId) {
      const value = acceptStatus(await api(`${REPAYMENTS}/${record.operationId}`, readStatus), record);
      if (value.state !== "PREPARED") return;
    }
    save(record);
    const view = await api(`${POSITIONS}/${record.vaultId}/${record.positionId}/repay`, readRepayment,
      { method: "POST", key: record.prepareKey });
    if (record.operationId && view.operationId !== record.operationId) throw new Error("Prepared repayment changed.");
    save({ ...record, operationId: view.operationId });
    setPrepared(view);
    setHistoryCheck((count) => count + 1);
  }

  /** Inputs: record - Persisted operation and submit key. bytes - Exact base64 signed wire. Returns: Nothing. Errors: Server rejection or ambiguous submission. */
  async function submit(record: Journal, bytes: string) {
    const value = await api(`${REPAYMENTS}/${record.operationId}/submit`, readStatus,
      { method: "POST", key: record.submitKey, body: { signedTransaction: bytes } });
    if (!value.signature) throw new Error("The repayment response did not include a signature.");
    acceptStatus(value, record);
    signed.current = null;
    setPrepared(null);
    setStatusCheck((count) => count + 1);
    setHistoryCheck((count) => count + 1);
  }

  /** Inputs: None. Returns: Authorizes only the displayed repayment, or retries the exact wire in memory. Errors: Rejection and ambiguous submit preserve recovery. */
  async function authorize() {
    if (!repaymentEnabled) return;
    const record = readJournal(key);
    if (!record || record.prepareKey !== draft?.prepareKey || !record.operationId) throw new Error("Repayment changed.");
    if (record.submitKey) {
      if (signed.current && (!status || status.state === "PREPARED")) await submit(record, signed.current);
      return;
    }
    if (!prepared || prepared.operationId !== record.operationId) return;
    const current = acceptStatus(await api(`${REPAYMENTS}/${record.operationId}`, readStatus), record);
    if (current.state !== "PREPARED") return;
    let wire: Uint8Array;
    try { wire = await signPreparedWire(prepared.transaction, prepared.messageSha256, 1, wallet.sign); }
    catch (cause) {
      if (cause instanceof ServiceError) throw cause;
      throw new ServiceError("SIGNING_INTERRUPTED", "Wallet approval was interrupted. You can reopen the same repayment review.");
    }
    const latest = readJournal(key);
    if (latest?.operationId !== record.operationId || latest.submitKey) throw new Error("Repayment changed during approval.");
    const next = { ...record, submitKey: crypto.randomUUID(), signature: encodeBase58(wire.slice(1, 65)) };
    save(next);
    const bytes = btoa(String.fromCharCode(...wire));
    signed.current = bytes;
    await submit(next, bytes);
  }

  /** Inputs: None. Returns: Clears the reviewed journal when it has no possible in-flight submission. Errors: Concurrent change. */
  function clear() {
    const record = readJournal(key);
    const accepted = statusRecord.current;
    const terminal = accepted && accepted.operationId === record?.operationId &&
      (accepted.state === "FAILED" || accepted.state === "EXPIRED" || accepted.state === "FINALIZED" && accepted.position?.state === "REPAID");
    if (record?.prepareKey !== draft?.prepareKey || record?.operationId && !terminal) {
      throw new Error("Keep this operation until Core verifies its outcome.");
    }
    localStorage.removeItem(key);
    signed.current = null;
    statusRecord.current = null;
    setStatus(null);
    setDraft(null);
    setPrepared(null);
    setRefresh((count) => count + 1);
  }

  return <>
    <NetworkBadge />
    {notice && <p className="glass-panel" role="status">{notice}</p>}
    {/* The positions area holds one position panel's height while it loads, so the recovery form below never jumps (FE-M6.4 CLS). */}
    <div className="glass-lending-positions">
    {loading && !positions && <div role="status" className="glass-skeleton-stack">
      <span className="glass-visually-hidden">Reading lending positions.</span>
      <span className="glass-skeleton glass-skeleton-title" />
      <span className="glass-skeleton glass-skeleton-line" />
    </div>}
    {positions && positions.length === 0 && <p>No Jupiter Lend positions for this wallet.</p>}
    {positions?.map((cached) => {
      const knownRepayment = repaymentHistory?.find((row) => row.vaultId === cached.vaultId && row.positionId === cached.positionId);
      const open = knownRepayment && ["PREPARED", "SUBMITTED", "CONFIRMED"].includes(knownRepayment.state);
      const item = status?.position?.vaultId === cached.vaultId && status.position.positionId === cached.positionId ? status.position : cached;
      return <section key={`${item.vaultId}/${item.positionId}`} className="glass-panel glass-stack">
      <h2>Jupiter Lend position {item.positionId}</h2>
      <p>Vault {item.vaultId} · {item.state === "REPAID"
        ? open ? "No debt on protocol readback · repayment verification pending" : "Repaid" : "Open"}</p>
      {item.collateralLamports !== null && item.debtAtomic !== null && item.verifiedAt ? <dl className="glass-details">
        <div><dt>Verified collateral</dt><dd>{atomicToDecimal(item.collateralLamports, 9)} SOL</dd></div>
        <div><dt>Verified debt</dt><dd>{atomicToDecimal(item.debtAtomic, 6)} USDC</dd></div>
        <div><dt>Last verified</dt><dd><time dateTime={item.verifiedAt}>{new Date(item.verifiedAt).toLocaleString()}</time></dd></div>
      </dl> : <p>Protocol readback is pending.</p>}
      <p className="glass-caption">{item.disclosure}</p>
      {repaymentEnabled && ready && !draft && !recoveryId && (open || item.state === "OPEN" && item.verifiedAt) && repaymentHistory && !historyError &&
        <button type="button" className="glass-action glass-secondary" disabled={busy}
          onClick={() => void run(() => prepare(item))}>{open ? "Open existing repayment" : "Review repayment and withdrawal"}</button>}
    </section>; })}
    </div>
    {historyError && <StatePanel title="Repayment history unavailable">
      <button type="button" className="glass-underlined" onClick={() => setHistoryCheck((count) => count + 1)}>Check again</button>
    </StatePanel>}
    {!historyError && <details className="glass-panel glass-payment-details">
      <summary>Recent repayments</summary>
      {!repaymentHistory ? <p role="status">Reading repayments…</p> : repaymentHistory.length === 0 && <p>No repayments yet.</p>}
      <ul className="glass-transfer-list">{(repaymentHistory ?? []).map((item) => <li key={item.operationId}>
        <p>Position {item.positionId} · {session.cluster === "solana-devnet" ? "Solana Devnet" : "Solana Mainnet"}</p>
        <p className="glass-caption">{repaymentText({ ...item, recovery: item, position: null })}</p>
        {!draft && <button type="button" className="glass-underlined" onClick={() => {
          statusRecord.current = null;
          setStatus(null);
          setRecoveryId(item.operationId);
          setRecoveryEntry(item.operationId);
          setStatusCheck((count) => count + 1);
        }}>Check repayment status</button>}
      </li>)}</ul>
    </details>}
    {!draft && <section className="glass-stack" aria-label="Repayment recovery">
      <form className="glass-stack" onSubmit={(event) => {
        event.preventDefault();
        try {
          const id = parseUuid(recoveryEntry.trim(), "Repayment ID");
          if (id !== recoveryId) { statusRecord.current = null; setStatus(null); }
          setRecoveryId(id);
          setNotice("");
          setStatusCheck((count) => count + 1);
        } catch { setNotice("Enter a valid repayment operation ID."); }
      }}>
        <Field id="repayment-id" label="Repayment operation ID" value={recoveryEntry}
          onChange={(event) => setRecoveryEntry(event.target.value)} autoComplete="off" spellCheck={false} maxLength={36} />
        <button type="submit" className="glass-action glass-secondary">Check existing repayment</button>
      </form>
      {recoveryId && <p role="status">{status?.operationId === recoveryId ? repaymentText(status) :
        notice || "Reading repayment status…"}</p>}
      {recoveryId && status?.operationId === recoveryId && status.signature && <a className="glass-underlined"
        href={explorer(status.signature, session.cluster)} target="_blank" rel="noreferrer">View repayment on Solana Explorer</a>}
    </section>}
    {draft && <section className="glass-panel glass-stack">
      <h2>Repay and withdraw</h2>
      <p>Vault {draft.vaultId} · Position {draft.positionId}</p>
      {draft.operationId && <p className="glass-address">Repayment ID {draft.operationId}</p>}
      {draft.submitKey || status?.signature ? <>
        <p role="status">{status ? repaymentText(status) : "Checking your repayment. Keep this operation for recovery."}</p>
        {status?.state === "PREPARED" && !signed.current &&
          <p className="glass-caption">The service has no recorded signature yet. Keep this operation for review before preparing another repayment.</p>}
        {status?.signature && <a className="glass-underlined" href={explorer(status.signature, session.cluster)} target="_blank" rel="noreferrer">View repayment on Solana Explorer</a>}
        {(!status || status.state === "PREPARED") && signed.current && <button type="button" className="glass-action glass-secondary"
          disabled={busy || !repaymentEnabled} onClick={() => void run(authorize)}>Retry the same repayment</button>}
        <button type="button" className="glass-action glass-secondary" disabled={busy}
          onClick={() => setStatusCheck((count) => count + 1)}>Check repayment status</button>
        {(status?.state === "FAILED" || status?.state === "EXPIRED" || status?.state === "FINALIZED" && status.position?.state === "REPAID") &&
          <button type="button" className="glass-action glass-secondary" disabled={busy} onClick={() => void run(async () => clear())}>Done</button>}
      </> : <>
        {status?.state === "EXPIRED" ? <p role="status">This repayment preparation expired. Open a new review when you’re ready.</p> : prepared ? <>
          <dl className="glass-details">
            <div><dt>Current debt</dt><dd>{atomicToDecimal(prepared.debtAtomic, 6)} USDC</dd></div>
            <div><dt>Maximum USDC debit</dt><dd>{atomicToDecimal(prepared.maxRepayAtomic, 6)} USDC</dd></div>
            <div><dt>Collateral to withdraw</dt><dd>{atomicToDecimal(prepared.collateralLamports, 9)} {prepared.collateralReturnsAs === "SOL" ? "SOL" : "wrapped SOL"}</dd></div>
            <div><dt>Network fee</dt><dd>{atomicToDecimal(prepared.networkFeeLamports, 9)} SOL</dd></div>
            <div><dt>Last valid block height</dt><dd>{prepared.lastValidBlockHeight}</dd></div>
          </dl>
          <p>Repay the full debt and withdraw the remaining collateral in one wallet transaction.</p>
          {!wallet.attached && <WalletPanel />}
          <button type="button" className="glass-action glass-primary" disabled={busy || !wallet.attached || !repaymentEnabled}
            onClick={() => void run(authorize)}>Authorize repayment</button>
        </> : <button type="button" className="glass-action glass-secondary" disabled={busy || !repaymentEnabled}
          onClick={() => void run(() => prepare(draft))}>Recover repayment review</button>}
        {(!draft.operationId || status?.state === "EXPIRED") && <button type="button" className="glass-underlined" disabled={busy}
          onClick={() => void run(async () => clear())}>Close repayment review</button>}
      </>}
    </section>}
    {!draft && <button type="button" className="glass-underlined" disabled={busy}
      onClick={() => { setNotice(""); setRefresh((count) => count + 1); }}>Refresh positions</button>}
  </>;
}
