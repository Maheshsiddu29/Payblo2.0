import { createHmac, randomBytes } from "node:crypto";
import { RapydError } from "../../src/providers/rapyd.ts";
import { type ProviderPayout, type RapydUsdPort, parseProviderPayout } from "../../src/v2/settlement/rapyd-usd.ts";
import { type BeneficiaryProviderAdapter, createRapydBeneficiaryAdapter } from "../../src/v2/settlement/rapyd-beneficiaries.ts";
import { FakeRapydBeneficiaries } from "./fake-rapyd-beneficiaries.ts";

/**
 * In-memory Rapyd Sandbox for USD payouts. It honours idempotency keys the
 * way the provider does (the same key returns the payout already created),
 * and can lose a response, reject, crash after executing, fail a payout or
 * report an unknown status. Nothing here touches the network.
 */

export type CreateMode = "ok" | "lost" | "reject" | "no-record-timeout" | "crash-after-execute";

type Record_ = {
  id: string; status: string; amount: number; paid_amount: number; payout_currency: string; sender_amount: number; sender_currency: string; merchant_reference_id: string;
  fx_rate?: number; payout_fees?: { fee_currency: string; gross_fees: number; net_fees: number } | null;
  payout_method_type: string; payout_type: string; beneficiary: { id: string }; sender: { id: string }; ewallets: { ewallet_id: string; amount: number; percent: number }[];
  created_at: number; paid_at: string | null;
};

export const hex = (bytes: number): string => randomBytes(bytes).toString("hex");

export class FakeRapyd implements RapydUsdPort {
  availableCents: bigint;
  readonly payouts = new Map<string, Record_>();
  readonly byKey = new Map<string, string>();
  createMode: CreateMode = "ok";
  /** Reference lookups that still return nothing after a payout exists (stale or delayed listing). */
  lookupDelay = 0;
  /** Milliseconds the create call takes, so concurrent workers overlap inside it. */
  createDelayMs = 0;
  /** Milliseconds the pre-send sender read takes, so concurrent workers all pass their checks before any reaches the fence. */
  preflightDelayMs = 0;
  creates = 0;
  completes = 0;
  confirms = 0;
  indications = 0;
  /**
   * OFFLINE TEST FIXTURE ONLY (never acceptance evidence): INR behaviour modelled on the historical Rapyd Sandbox INR
   * payout (in_ach_bank, sender USD, payout_fees null, ewallet debited the sender amount). inrRate is INR per USD.
   */
  inrRate = 84.7241778352;
  /** Rate the provider uses at payout creation (defaults to the indicated one); set to simulate movement. */
  inrPayoutRate: number | null = null;
  /** Fee in USD cents the provider adds at payout creation (0 = payout_fees null, as observed). */
  inrFeeCents = 0;
  /** Confirmation answer: ok, lost (executes, answer lost) or reject (refused, nothing executed). */
  confirmMode: "ok" | "lost" | "reject" | "authentication" = "ok";
  /** Rapyd Sandbox lifecycle (demo06d, INR-Q1, INR-Q2): a payout in status Confirmation is served neither by id nor by reference. */
  sandboxLifecycle = false;
  reads = 0;
  readonly senderId = `sender_${hex(16)}`;
  readonly beneficiaryId = `beneficiary_${hex(16)}`;
  readonly walletId = `ewallet_${hex(16)}`;
  readonly accessKey = `rak_${hex(12)}`;
  readonly secretKey = `rsk_${hex(24)}`;
  private readonly nowSeconds: () => number;

  constructor(nowSeconds: () => number, availableCents = 999_882n) {
    this.nowSeconds = nowSeconds;
    this.availableCents = availableCents;
  }

  private parse(record: Record_): ProviderPayout {
    return parseProviderPayout(JSON.parse(JSON.stringify(record)))!;
  }

  /** Adds a payout that some other runtime created from the same wallet. */
  addForeign(amountCents: number, status = "Created", createdAt = this.nowSeconds()): string {
    const id = `payout_${hex(16)}`;
    this.payouts.set(id, {
      id, status, amount: amountCents / 100, paid_amount: 0, payout_currency: "USD", sender_amount: amountCents / 100, sender_currency: "USD", merchant_reference_id: `other_${hex(4)}`,
      payout_method_type: "us_standard_ach_bank", payout_type: "bank", beneficiary: { id: this.beneficiaryId }, sender: { id: this.senderId },
      ewallets: [{ ewallet_id: this.walletId, amount: amountCents / 100, percent: 100 }], created_at: createdAt, paid_at: null,
    });
    return id;
  }

  setStatus(id: string, status: string, paid = false): void {
    const record = this.payouts.get(id)!;
    record.status = status;
    if (paid) {
      record.paid_amount = record.amount;
      record.paid_at = String(this.nowSeconds());
    }
  }

  onlyPayout(): Record_ {
    const ours = [...this.payouts.values()].filter((p) => p.merchant_reference_id.startsWith("pb_"));
    if (ours.length !== 1) throw new Error(`expected one Payblo payout, found ${ours.length}`);
    return ours[0]!;
  }

  async readWalletUsd(walletId: string) {
    if (walletId !== this.walletId) throw new RapydError("evidence", "unknown wallet");
    return { availableCents: this.availableCents, digest: hex(32) };
  }

  async listRecentPayouts() {
    return [...this.payouts.values()].reverse().map((p) => this.parse(p));
  }

  async findByReference(reference: string) {
    this.reads += 1;
    if (this.lookupDelay > 0) {
      this.lookupDelay -= 1;
      return [];
    }
    return [...this.payouts.values()].filter((p) => p.merchant_reference_id === reference && !(this.sandboxLifecycle && p.status === "Confirmation")).map((p) => this.parse(p));
  }

  async getPayout(id: string) {
    this.reads += 1;
    const record = this.payouts.get(id);
    return record === undefined || (this.sandboxLifecycle && record.status === "Confirmation") ? null : this.parse(record);
  }

  /** INR paise -> USD cents at a rate, rounded up (what the fake provider charges). */
  private usdFor(paise: number, rate: number): number {
    return Math.ceil(Math.round(paise / rate * 1e6) / 1e6);
  }

  async indicateInr(paise: bigint) {
    this.indications += 1;
    const sell = BigInt(this.usdFor(Number(paise), this.inrRate));
    return { rate: String(this.inrRate), sellCents: sell, observedAt: new Date(this.nowSeconds() * 1000), digest: hex(32) };
  }

  async confirmPayout(id: string, key: string) {
    this.confirms += 1;
    const record = this.payouts.get(id);
    // Provider refused the request's authentication (INR-Q1 HTTP 401): nothing processed, nothing debited.
    if (this.confirmMode === "authentication") throw new RapydError("authentication", "Rapyd sandbox authentication was rejected");
    if (this.confirmMode === "reject" || record === undefined || record.status !== "Confirmation") throw new RapydError("rejected", "cannot confirm", "ERROR_CONFIRM");
    if (!this.byKey.has(key)) {
      this.byKey.set(key, id);
      record.status = "Created";
      this.availableCents -= BigInt(Math.round(record.ewallets[0]!.amount * 100));
    }
    if (this.confirmMode === "lost") throw new RapydError("uncertain", "Rapyd did not return a usable response");
    return this.parse(record);
  }

  async createPayout(body: Record<string, unknown>, key: string) {
    this.creates += 1;
    if (this.createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.createDelayMs));
    if (this.createMode === "reject") throw new RapydError("rejected", "Rapyd rejected the sandbox request", "ERROR_PAYOUT_INVALID");
    if (this.createMode === "no-record-timeout") throw new RapydError("uncertain", "Rapyd did not return a usable response");
    const existing = this.byKey.get(key);
    if (existing !== undefined) return this.parse(this.payouts.get(existing)!);
    const id = `payout_${hex(16)}`;
    const amount = Number(body.payout_amount);
    if (body.payout_currency === "INR") {
      // FX not confirmed automatically: status Confirmation, nothing debited until confirmPayout.
      // Provider rates carry at most 10 decimals (84.7241778352).
      const rate = Number((this.inrPayoutRate ?? this.inrRate).toFixed(10));
      const senderCents = this.usdFor(Math.round(amount * 100), rate);
      const debit = (senderCents + this.inrFeeCents) / 100;
      this.payouts.set(id, {
        id, status: body.confirm_automatically === false ? "Confirmation" : "Created", amount, paid_amount: 0, payout_currency: "INR", sender_amount: senderCents / 100,
        sender_currency: String(body.sender_currency), merchant_reference_id: String(body.merchant_reference_id), fx_rate: rate,
        payout_fees: this.inrFeeCents === 0 ? null : { fee_currency: "USD", gross_fees: this.inrFeeCents / 100, net_fees: 0 },
        payout_method_type: String(body.payout_method_type), payout_type: "bank", beneficiary: { id: String(body.beneficiary) }, sender: { id: String(body.sender) },
        ewallets: [{ ewallet_id: String(body.ewallet), amount: debit, percent: 100 }], created_at: this.nowSeconds(), paid_at: null,
      });
      this.byKey.set(key, id);
      if (this.createMode === "lost") throw new RapydError("uncertain", "Rapyd did not return a usable response");
      return this.parse(this.payouts.get(id)!);
    }
    this.payouts.set(id, {
      id, status: "Created", amount, paid_amount: 0, payout_currency: String(body.payout_currency), sender_amount: amount, sender_currency: String(body.sender_currency),
      merchant_reference_id: String(body.merchant_reference_id),
      payout_method_type: String(body.payout_method_type), payout_type: "bank", beneficiary: { id: String(body.beneficiary) }, sender: { id: String(body.sender) },
      ewallets: [{ ewallet_id: String(body.ewallet), amount, percent: 100 }], created_at: this.nowSeconds(), paid_at: null,
    });
    this.byKey.set(key, id);
    this.availableCents -= BigInt(Math.round(amount * 100));
    if (this.createMode === "lost") throw new RapydError("uncertain", "Rapyd did not return a usable response");
    if (this.createMode === "crash-after-execute") throw new Error("process crashed after the provider executed");
    return this.parse(this.payouts.get(id)!);
  }

  async completeSandboxPayout(id: string, amount: string) {
    this.completes += 1;
    const record = this.payouts.get(id);
    if (record === undefined || record.status !== "Created" || Number(amount) !== record.amount) throw new RapydError("rejected", "cannot complete");
    this.setStatus(id, "Completed", true);
  }

  /** Beneficiary registration (M6.2.2): the real adapter over a fixture transport sharing this provider's records. */
  readonly beneficiaries = new FakeRapydBeneficiaries();
  readonly beneficiaryAdapter: BeneficiaryProviderAdapter = createRapydBeneficiaryAdapter({ accessKey: this.accessKey, secretKey: this.secretKey }, this.beneficiaries.transport);

  async readBeneficiary(id: string) {
    const registered = this.beneficiaries.store.get(id);
    if (registered !== undefined) return { ...registered };
    if (id !== this.beneficiaryId) throw new RapydError("rejected", "unknown beneficiary");
    return { id, category: "bank", country: "US", currency: "USD", entity_type: "company", default_payout_method_type: "us_standard_ach_bank",
      company_name: "PaybloSandboxMerchant", account_number: "000123456789", aba: "500000005", bank_account_type: "CHECKING" };
  }

  /** INR sender (OFFLINE FIXTURE): purpose_code inward_remittance, as in_ach_bank requires (R1). */
  readonly inrSenderId = `sender_${hex(16)}`;
  inrSenderPurpose = "inward_remittance";

  async readSender(id: string) {
    if (this.preflightDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.preflightDelayMs));
    if (id === this.inrSenderId) return { id, country: "US", currency: "USD", entity_type: "company", company_name: "Payblo Demo Remit", purpose_code: this.inrSenderPurpose };
    if (id !== this.senderId) throw new RapydError("rejected", "unknown sender");
    return { id, country: "US", currency: "USD", entity_type: "company", company_name: "Payblo Demo Payroll" };
  }

  /** Signs a callback the way Rapyd does, over the registered URL and exact body. */
  signWebhook(url: string, body: string, timestamp: number): Record<string, string> {
    // Like Rapyd: Base64 of random bytes, 24 characters with '=' padding and sometimes '+' or '/'.
    const salt = randomBytes(16).toString("base64");
    const ts = String(timestamp);
    const digest = createHmac("sha256", this.secretKey).update(url + salt + ts + this.accessKey + this.secretKey + body).digest("hex");
    return { salt, timestamp: ts, signature: Buffer.from(digest, "ascii").toString("base64"), "content-type": "application/json" };
  }
}
