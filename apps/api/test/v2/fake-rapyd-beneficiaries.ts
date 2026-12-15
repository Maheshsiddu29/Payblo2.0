import { randomBytes } from "node:crypto";

/**
 * A deterministic, in-memory stand-in for Rapyd Sandbox's beneficiary endpoints, served through `fetch` so the REAL
 * adapter (createRapydBeneficiaryAdapter over requestWith: signing, envelope parsing, error classification) is what the
 * tests exercise. Response shapes follow genuine read-only Sandbox responses (2026-12-13/14), including the ones Payblo
 * must defend against: create and retrieve echo the FULL account number, there is no search by reference, an unknown
 * beneficiary answers 400 ERROR_GET_BENEFICIARY, and an unsupported country answers 400 INVALID_COUNTRY. Values are
 * synthetic. Nothing here touches the network.
 */

export type BeneficiaryMode = "ok" | "lost-after-create" | "reject" | "http-429" | "http-401" | "timeout" | "server-error" | "no-id" | "wrong-reference";

type Stored = Record<string, string> & { id: string };

const METHOD_TYPES = [
  { payout_method_type: "us_standard_ach_bank", name: "ACH", category: "bank", beneficiary_country: "us", payout_currencies: ["USD"], beneficiary_entity_types: ["individual"],
    status: 1, sender_country: "*", sender_currencies: ["USD"], sender_entity_types: ["company"], is_cancelable: 0, is_expirable: 0 },
  { payout_method_type: "us_wires_bank", name: "Wire", category: "bank", beneficiary_country: "us", payout_currencies: ["USD"], beneficiary_entity_types: ["individual"],
    status: 1, sender_country: "*", sender_currencies: ["USD"], sender_entity_types: ["company"], is_cancelable: 0, is_expirable: 0 },
];

/**
 * OFFLINE TEST FIXTURE: in_ach_bank / individual beneficiary_required_fields exactly as the approved read-only Rapyd
 * Sandbox check returned them (evidence/inr01/rapyd-readonly, 2026-12-15). The fixture itself is not provider evidence.
 */
const IN_METHOD_TYPES = [
  { payout_method_type: "in_ach_bank", name: "Bank transfer", category: "bank", beneficiary_country: "in", payout_currencies: ["INR"], beneficiary_entity_types: ["individual"],
    status: 1, sender_country: "*", sender_currencies: ["USD"], sender_entity_types: ["company"], is_cancelable: 0, is_expirable: 0 },
];
const IN_INDIVIDUAL_FIELDS = [
  { name: "first_name", regex: "^.{1,70}$", is_required: true, type: "string" },
  { name: "last_name", regex: "^.{1,68}$", is_required: false, type: "string" },
  { name: "ifsc", regex: "^.{11}$", is_required: true, type: "string" },
  { name: "country", regex: "^[A-Z]{2}$", is_required: true, type: "string" },
  { name: "bank_account_type", regex: "^(Checking|Savings)$", is_required: true, type: "string" },
  { name: "account_number", regex: "^.{1,34}$", is_required: true, type: "string" },
  { name: "date_of_birth", regex: "^(0[1-9]|[12][0-9]|3[01])/(0[1-9]|1[012])/(19|20)[0-9][0-9]$", is_required: false, type: "string" },
];

/** us_standard_ach_bank / individual, as the Sandbox returned it (field names, regexes, required flags). */
const ACH_INDIVIDUAL_FIELDS = [
  { name: "first_name", regex: "^([A-Za-z0-9.]){3,100}$", is_required: true, type: "string" },
  { name: "last_name", regex: "^([A-Za-z0-9.]){3,100}$", is_required: true, type: "string" },
  { name: "bank_account_type", regex: "CHECKING|SAVING", is_required: true, type: "string" },
  { name: "account_number", regex: "^([0-9.]){3,20}$", is_required: true, type: "number" },
  { name: "aba", regex: "^([0-9.]){9}$", is_required: true, type: "number" },
  { name: "date_of_birth", regex: "^(0[1-9]|[12][0-9]|3[01])/(0[1-9]|1[012])/(19|20)[0-9][0-9]$", is_required: false, type: "string" },
];

const ok = (data: unknown) => new Response(JSON.stringify({ status: { error_code: "", status: "SUCCESS", message: "", response_code: "", operation_id: "op" }, data }), { status: 200 });
const err = (http: number, code: string) => new Response(JSON.stringify({ status: { error_code: code, status: "ERROR", message: `echo of input ${code}`, response_code: code, operation_id: "op" } }), { status: http });

export class FakeRapydBeneficiaries {
  readonly store = new Map<string, Stored>();
  readonly byKey = new Map<string, string>();
  mode: BeneficiaryMode = "ok";
  /** Required fields the provider will report next (to test a provider-side specification change). */
  requiredFields = ACH_INDIVIDUAL_FIELDS;
  readonly calls: { method: string; path: string; idempotency: string | null; body: Record<string, unknown> | null }[] = [];

  /** The fetch the adapter is given. */
  readonly transport: typeof fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) as Record<string, unknown> : null;
    this.calls.push({ method, path: url.pathname + url.search, idempotency: headers["idempotency"] ?? null, body });
    if (url.origin !== "https://sandboxapi.rapyd.net") throw new Error("not the sandbox host");
    if (method === "GET" && url.pathname === "/v1/payout_method_types") {
      const country = url.searchParams.get("beneficiary_country");
      if (country === "ZZ") return err(400, "INVALID_COUNTRY");
      if (country === "IN" && url.searchParams.get("payout_currency") === "INR") return ok(IN_METHOD_TYPES);
      return ok(country === "US" && url.searchParams.get("payout_currency") === "USD" ? METHOD_TYPES : []);
    }
    const required = /^\/v1\/payout_methods\/([a-z0-9_]+)\/required_fields$/.exec(url.pathname);
    if (method === "GET" && required !== null) {
      if (url.searchParams.get("beneficiary_country") === "IN" && required[1] === "in_ach_bank") {
        return ok({ payout_method_type: required[1], beneficiary_country: "in", payout_currency: "INR", beneficiary_entity_type: "individual",
          sender_entity_type: "company", status: 1, beneficiary_required_fields: IN_INDIVIDUAL_FIELDS, sender_required_fields: [{ name: "company_name", regex: "", is_required: true, type: "string" }] });
      }
      if (url.searchParams.get("beneficiary_country") !== "US") return ok([]);
      return ok({ payout_method_type: required[1], beneficiary_country: "us", payout_currency: "USD", beneficiary_entity_type: "individual",
        sender_entity_type: "company", status: 1, beneficiary_required_fields: this.requiredFields, sender_required_fields: [{ name: "company_name", regex: "", is_required: true, type: "string" }] });
    }
    const read = /^\/v1\/payouts\/beneficiary\/([a-z0-9_]+)$/.exec(url.pathname);
    if (method === "GET" && read !== null) {
      const found = this.store.get(read[1]!);
      return found === undefined ? err(400, "ERROR_GET_BENEFICIARY") : ok({ ...found });
    }
    if (method === "POST" && url.pathname === "/v1/payouts/beneficiary") return this.create(body ?? {}, headers["idempotency"] ?? null);
    // No beneficiary search: the provider routes these as a payout id and answers like this.
    if (method === "GET" && url.pathname.startsWith("/v1/payouts/beneficiar")) return err(400, "ERROR_GET_PAYOUT");
    return err(404, "NOT_FOUND");
  }) as typeof fetch;

  private create(body: Record<string, unknown>, key: string | null): Response {
    if (this.mode === "http-401") return new Response("{}", { status: 401 });
    if (this.mode === "http-429") return new Response(JSON.stringify({ status: { status: "ERROR", error_code: "TOO_MANY_REQUESTS" } }), { status: 429 });
    if (this.mode === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (this.mode === "server-error") return new Response("upstream", { status: 502 });
    if (this.mode === "reject") return err(400, "ERROR_CREATE_BENEFICIARY_INVALID_FIELDS");
    // Idempotency: the same key returns the object already created (what Rapyd documents it prevents is duplicates).
    const existing = key === null ? undefined : this.byKey.get(key);
    const id = existing ?? `beneficiary_${randomBytes(16).toString("hex")}`;
    if (existing === undefined) {
      const record: Stored = { id, category: String(body.category), country: String(body.country), currency: String(body.currency),
        entity_type: String(body.entity_type), default_payout_method_type: String(body.default_payout_method_type),
        merchant_reference_id: this.mode === "wrong-reference" ? "someone_else" : String(body.merchant_reference_id),
        first_name: String(body.first_name), last_name: String(body.last_name), name: `${String(body.first_name)} ${String(body.last_name)}`,
        bank_account_type: String(body.bank_account_type), account_number: String(body.account_number), aba: String(body.aba),
        ...(body.ifsc !== undefined ? { ifsc: String(body.ifsc) } : {}) } as Stored;
      this.store.set(id, record);
      if (key !== null) this.byKey.set(key, id);
    }
    if (this.mode === "lost-after-create") return new Response("", { status: 504 });
    if (this.mode === "no-id") return ok({ ...this.store.get(id)!, id: "not-an-id" });
    return ok({ ...this.store.get(id)! });
  }

  /** Simulates an edit made at the provider (outside Payblo) to a stored beneficiary. */
  modify(id: string, changes: Record<string, string>): void {
    Object.assign(this.store.get(id)!, changes);
  }

  /** Every create call so far. */
  creates(): { idempotency: string | null; body: Record<string, unknown> | null }[] {
    return this.calls.filter((c) => c.method === "POST" && c.path === "/v1/payouts/beneficiary");
  }
}
