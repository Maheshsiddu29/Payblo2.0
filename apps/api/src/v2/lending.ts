import {
  AccountRole,
  type Address,
  type Blockhash,
  type V0CompiledTransactionMessage,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { TOKEN_PROGRAM_ADDRESS, getTransferCheckedInstruction, getTransferCheckedInstructionDataDecoder } from "@solana-program/token";
import { createHash } from "node:crypto";
import {
  DEFAULT_REPAYMENT_HORIZON_DAYS,
  type LendTerms,
  MAX_TARGET_LTV_PERMILLE,
  MIN_PRICE_FALL_TO_LIQUIDATION_PERMILLE,
  collateralForBorrow,
  financingCost,
  positionRisk,
} from "@payblo/shared/v2";
import { type V2Context, V2Error } from "./context.ts";
import { type ConversionAccounts, conversionAccounts } from "./conversion.ts";
import { consistentSimulation } from "./snapshot.ts";
import { ASSOCIATED_TOKEN_PROGRAM, type JupiterInstruction, SYSTEM_PROGRAM, TOKEN_ACCOUNT_SPACE, WSOL_MINT } from "./solana/conversion-tx.ts";
import { PaymentTransactionShapeError } from "./solana/payment-tx.ts";

/**
 * Borrow-to-spend through Jupiter Lend vault 1 (SOL collateral, USDC debt).
 *
 *   compute limit, compute price
 *   create the wrapped-SOL account (only if missing), wrap exactly collateral + rounding, sync
 *   [open position]                          (Jupiter Lend, only for a new position)
 *   operate: deposit exactly the collateral, borrow exactly the payment
 *   TransferChecked: exactly the payment to the recipient, with the references
 *   close the wrapped-SOL account            (only when this transaction created it)
 *
 * Off unless ctx.lending.enabled (V2_LENDING=enabled). Never recommended:
 * the customer selects it explicitly.
 */

export const LEND_PROGRAM = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
export const INIT_POSITION_DISCRIMINATOR = "c5140a0161a0b15b";
export const OPERATE_DISCRIMINATOR = "d96ad06374972a87";
/** Lamports the vault may pull above the requested collateral (observed: 1, from rounding up). */
export const COLLATERAL_ROUNDING_LAMPORTS = 1n;
/** Repay or withdraw everything: the protocol's i128 minimum sentinel. */
export const MIN_I128 = -(2n ** 127n);

export type LendingConfig = {
  enabled: boolean;
  vaultId: number;
  targetLtvPermille: number;
  repaymentHorizonDays: number;
  /** Upper bound on lamports a new position may cost to open; anything above is refused. */
  maxPositionOpeningLamports: bigint;
  maxComputeUnitPriceMicroLamports: bigint;
  measureComputeUnitLimit: number;
};

export const DEFAULT_LENDING_CONFIG: LendingConfig = {
  enabled: false, vaultId: 1, targetLtvPermille: 250, repaymentHorizonDays: DEFAULT_REPAYMENT_HORIZON_DAYS,
  maxPositionOpeningLamports: 20_000_000n, maxComputeUnitPriceMicroLamports: 200_000n, measureComputeUnitLimit: 1_400_000,
};

/** The protocol fields Payblo reads, in protocol units (see @payblo/shared/v2 lending.ts). */
export type LendVault = {
  id: number;
  supplyMint: string;
  borrowMint: string;
  collateralFactor: number;
  liquidationThreshold: number;
  liquidationMaxLimit: number;
  liquidationPenalty: number;
  borrowRate: number;
  borrowFee: number;
  borrowable: bigint;
  minimumBorrowing: bigint;
  /** USD per SOL × 1e15. */
  oraclePrice: bigint;
};

export type LendPosition = { id: number; vaultId: number; owner: string; supply: bigint; borrow: bigint; dustBorrow: bigint; isLiquidated: boolean };

/** Jupiter Lend. Tests replace it. */
export interface LendPort {
  getVault(vaultId: number): Promise<LendVault>;
  getPositions(owner: string): Promise<LendPosition[]>;
  operateInstructions(params: { vaultId: number; positionId: number; colAmount: bigint; debtAmount: bigint; signer: string }):
    Promise<{ nftId: number; instructions: JupiterInstruction[]; lookupTableAddresses: string[] }>;
  readLookupTable(table: string): Promise<string[]>;
}

/**
 * Creates the Jupiter Lend client.
 *
 * Inputs:
 *   apiKey - Optional Jupiter key (x-api-key).
 *   rpcUrl - RPC used to read lookup-table contents.
 *   transport - fetch.
 *
 * Returns:
 *   The port.
 *
 * Errors: None (calls throw V2Error PROVIDER_UNAVAILABLE).
 */
export function createJupiterLendPort(apiKey: string | null, rpcUrl: string, transport: typeof fetch = fetch): LendPort {
  const headers: Record<string, string> = apiKey === null ? {} : { "x-api-key": apiKey };
  const get = async (path: string) => {
    const r = await transport(`https://api.jup.ag/lend/v1${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (r === null || !r.ok) throw new V2Error("PROVIDER_UNAVAILABLE", "The lending provider did not answer.");
    return r.json() as Promise<unknown>;
  };
  const vaultOf = (v: Record<string, unknown>): LendVault => ({
    id: Number(v.id), supplyMint: String((v.supplyToken as { address?: unknown })?.address), borrowMint: String((v.borrowToken as { address?: unknown })?.address),
    collateralFactor: Number(v.collateralFactor), liquidationThreshold: Number(v.liquidationThreshold), liquidationMaxLimit: Number(v.liquidationMaxLimit),
    liquidationPenalty: Number(v.liquidationPenalty), borrowRate: Number(v.borrowRate), borrowFee: Number(v.borrowFee),
    borrowable: BigInt(String(v.borrowable)), minimumBorrowing: BigInt(String(v.minimumBorrowing)), oraclePrice: BigInt(String(v.oraclePrice)),
  });
  return {
    async getVault(vaultId) {
      const list = await get("/borrow/vaults") as Record<string, unknown>[];
      const v = Array.isArray(list) ? list.find((x) => Number(x.id) === vaultId) : undefined;
      if (v === undefined) throw new V2Error("PROVIDER_UNAVAILABLE", "The lending vault is not listed.");
      return vaultOf(v);
    },
    async getPositions(owner) {
      const list = await get(`/borrow/positions?users=${encodeURIComponent(owner)}`) as Record<string, unknown>[];
      return (Array.isArray(list) ? list : []).map((p) => ({
        id: Number(p.id), vaultId: Number(p.vaultId), owner: String(p.ownerAddress), supply: BigInt(String(p.supply)), borrow: BigInt(String(p.borrow)),
        dustBorrow: BigInt(String(p.dustBorrow ?? "0")), isLiquidated: p.isLiquidated === true,
      }));
    },
    async operateInstructions(params) {
      const r = await transport("https://api.jup.ag/lend/v1/borrow/operate-instructions", {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ vaultId: params.vaultId, positionId: params.positionId, colAmount: params.colAmount.toString(), debtAmount: params.debtAmount.toString(), signer: params.signer }),
      }).catch(() => null);
      if (r === null || !r.ok) throw new V2Error("PROVIDER_UNAVAILABLE", "The lending provider did not build the position change.");
      const body = await r.json() as { nftId?: unknown; instructions?: unknown; addressLookupTableAddresses?: unknown };
      if (!Array.isArray(body.instructions)) throw new V2Error("PROVIDER_UNAVAILABLE", "Malformed lending instructions.");
      return { nftId: Number(body.nftId), instructions: body.instructions as JupiterInstruction[], lookupTableAddresses: (body.addressLookupTableAddresses ?? []) as string[] };
    },
    async readLookupTable(table) {
      const r = await transport(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [table, { encoding: "base64", commitment: "confirmed" }] }) }).catch(() => null);
      const body = r === null ? null : await r.json() as { result?: { value?: { data?: [string] } } };
      const data = body?.result?.value?.data?.[0];
      if (typeof data !== "string") throw new V2Error("PROVIDER_UNAVAILABLE", "A lending lookup table could not be read.");
      const bytes = Buffer.from(data, "base64");
      const out: string[] = [];
      for (let offset = 56; offset + 32 <= bytes.length; offset += 32) out.push(getBase58Decoder().decode(bytes.subarray(offset, offset + 32)));
      return out;
    },
  };
}

const i128At = (data: Uint8Array, offset: number) => BigInt.asIntN(128, Buffer.from(data).readBigUInt64LE(offset) + (Buffer.from(data).readBigUInt64LE(offset + 8) << 64n));

const toInstruction = (ix: JupiterInstruction) => ({
  programAddress: address(ix.programId),
  data: new Uint8Array(Buffer.from(ix.data, "base64")),
  accounts: ix.accounts.map((a) => ({ address: address(a.pubkey),
    role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY) })),
});

/**
 * Composes the borrow-to-spend transaction.
 *
 * Inputs:
 *   params - Accounts, recipient, payment, references, collateral, the lending instructions, lookup tables, lifetime, budget.
 *
 * Returns:
 *   Message bytes, wire bytes with one empty signature slot, digest.
 *
 * Errors: Error from the encoder.
 */
export function buildLendTransaction(params: {
  accounts: ConversionAccounts; recipientTokenAccount: string; payment: bigint; references: string[]; collateral: bigint; wsolExists: boolean;
  lendInstructions: JupiterInstruction[]; lookupTables: Record<string, string[]>; blockhash: string; lastValidBlockHeight: bigint;
  computeUnitLimit: number; computeUnitPriceMicroLamports: bigint;
  /** Defaults to closing exactly when the account is created here; only tests override it, to prove the analyser refuses. */
  closeWsol?: boolean;
}) {
  const a = params.accounts;
  const customer = address(a.customer);
  const signer = { address: customer, role: AccountRole.WRITABLE_SIGNER };
  const closeWsol = params.closeWsol ?? !params.wsolExists;
  const wrap = Buffer.alloc(12);
  wrap.writeUInt32LE(2, 0);
  wrap.writeBigUInt64LE(params.collateral + COLLATERAL_ROUNDING_LAMPORTS, 4);
  const transfer = getTransferCheckedInstruction({ source: address(a.customerUsdcAccount), mint: address(a.usdcMint), destination: address(params.recipientTokenAccount),
    authority: customer, amount: params.payment, decimals: 6 });
  const ixs = [
    getSetComputeUnitLimitInstruction({ units: params.computeUnitLimit }),
    getSetComputeUnitPriceInstruction({ microLamports: params.computeUnitPriceMicroLamports }),
    ...(params.wsolExists ? [] : [{ programAddress: address(ASSOCIATED_TOKEN_PROGRAM), data: new Uint8Array([1]), accounts: [signer,
      { address: address(a.wsolAccount), role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.READONLY },
      { address: address(WSOL_MINT), role: AccountRole.READONLY }, { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
      { address: address(TOKEN_PROGRAM_ADDRESS), role: AccountRole.READONLY }] }]),
    { programAddress: address(SYSTEM_PROGRAM), data: new Uint8Array(wrap), accounts: [signer, { address: address(a.wsolAccount), role: AccountRole.WRITABLE }] },
    { programAddress: address(TOKEN_PROGRAM_ADDRESS), data: new Uint8Array([17]), accounts: [{ address: address(a.wsolAccount), role: AccountRole.WRITABLE }] },
    ...params.lendInstructions.map(toInstruction),
    { ...transfer, accounts: [...transfer.accounts.map((x) => (x.address === customer ? { address: x.address, role: AccountRole.READONLY_SIGNER } : { address: x.address, role: x.role })),
      ...params.references.map((r) => ({ address: address(r), role: AccountRole.READONLY }))] },
    ...(!closeWsol ? [] : [{ programAddress: address(TOKEN_PROGRAM_ADDRESS), data: new Uint8Array([9]), accounts: [
      { address: address(a.wsolAccount), role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.READONLY_SIGNER }] }]),
  ];
  const lookupTables = Object.fromEntries(Object.entries(params.lookupTables).map(([t, list]) => [address(t), list.map((x) => address(x))]));
  const message = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(customer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: params.blockhash as Blockhash, lastValidBlockHeight: params.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs as never, m), (m) => compressTransactionMessageUsingAddressLookupTables(m, lookupTables as never));
  const transaction = compileTransaction(message);
  const messageBytes = new Uint8Array(transaction.messageBytes);
  return { messageBytes, unsignedWire: new Uint8Array(getTransactionEncoder().encode(transaction)), messageSha256: createHash("sha256").update(messageBytes).digest() };
}

export type LendMessageFacts = {
  feePayer: string;
  signers: string[];
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  recentBlockhash: string;
  vaultId: number;
  /** Position id from the open-position instruction, or null when an existing position is reused. */
  openedPositionId: number | null;
  newCollateral: bigint;
  newDebt: bigint;
  wrapLamports: bigint;
  createsWsolAccount: boolean;
  closesWsolAccount: boolean;
  transfer: { source: string; mint: string; destination: string; authority: string; amount: bigint; decimals: number; references: string[] };
};

/**
 * Analyses a borrow-to-spend message strictly.
 *
 * Inputs:
 *   messageBytes - Compiled v0 message.
 *   lookupTables - Recorded lookup-table contents.
 *   expected - Customer accounts and the vault.
 *
 * Returns:
 *   The facts.
 *
 * Errors:
 *   PaymentTransactionShapeError - Anything outside the qualified shape.
 */
export function analyseLendMessage(messageBytes: Uint8Array, lookupTables: Record<string, string[]>, expected: ConversionAccounts & { vaultId: number }): LendMessageFacts {
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (decoded.version !== 0) throw new PaymentTransactionShapeError("a borrow payment is a version 0 transaction");
  const message = decoded as V0CompiledTransactionMessage & { lifetimeToken: string };
  const writable: string[] = [];
  const readonly: string[] = [];
  for (const lookup of message.addressTableLookups ?? []) {
    const table = lookupTables[String(lookup.lookupTableAddress)];
    if (table === undefined) throw new PaymentTransactionShapeError("unrecorded lookup table");
    for (const i of lookup.writableIndexes) { const x = table[i]; if (x === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); writable.push(x); }
    for (const i of lookup.readonlyIndexes) { const x = table[i]; if (x === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); readonly.push(x); }
  }
  const keys = [...message.staticAccounts.map(String), ...writable, ...readonly];
  if (message.header.numSignerAccounts !== 1 || keys[0] !== expected.customer) throw new PaymentTransactionShapeError("the customer must be the only signer and the fee payer");
  const ixs = (message.instructions ?? []).map((ix) => ({ program: keys[ix.programAddressIndex] ?? "", accounts: (ix.accountIndices ?? []).map((i) => keys[i] ?? ""),
    data: new Uint8Array(ix.data ?? new Uint8Array()) }));
  const at = (i: number) => ixs[i];
  if (at(0)?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS || at(1)?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS) throw new PaymentTransactionShapeError("compute budget first");
  let computeUnitLimit: number;
  let computeUnitPriceMicroLamports: bigint;
  try {
    computeUnitLimit = parseSetComputeUnitLimitInstruction({ programAddress: at(0)!.program as Address, accounts: [], data: at(0)!.data }).data.units;
    computeUnitPriceMicroLamports = BigInt(parseSetComputeUnitPriceInstruction({ programAddress: at(1)!.program as Address, accounts: [], data: at(1)!.data }).data.microLamports);
  } catch {
    throw new PaymentTransactionShapeError("malformed compute budget instruction");
  }
  let i = 2;
  let createsWsolAccount = false;
  const create = at(i);
  if (create?.program === ASSOCIATED_TOKEN_PROGRAM) {
    if (create.data.length !== 1 || create.data[0] !== 1 || create.accounts[0] !== expected.customer || create.accounts[1] !== expected.wsolAccount ||
        create.accounts[2] !== expected.customer || create.accounts[3] !== WSOL_MINT) throw new PaymentTransactionShapeError("unexpected account creation");
    createsWsolAccount = true;
    i += 1;
  }
  const wrapIx = at(i);
  if (wrapIx?.program !== SYSTEM_PROGRAM || wrapIx.data.length !== 12 || Buffer.from(wrapIx.data).readUInt32LE(0) !== 2 ||
      wrapIx.accounts[0] !== expected.customer || wrapIx.accounts[1] !== expected.wsolAccount) throw new PaymentTransactionShapeError("the collateral must be wrapped into the customer's own account");
  const wrapLamports = Buffer.from(wrapIx.data).readBigUInt64LE(4);
  i += 1;
  const sync = at(i);
  if (sync?.program !== TOKEN_PROGRAM_ADDRESS || sync.data.length !== 1 || sync.data[0] !== 17 || sync.accounts[0] !== expected.wsolAccount) throw new PaymentTransactionShapeError("sync expected");
  i += 1;
  let openedPositionId: number | null = null;
  const open = at(i);
  if (open?.program === LEND_PROGRAM && Buffer.from(open.data).subarray(0, 8).toString("hex") === INIT_POSITION_DISCRIMINATOR) {
    if (open.data.length < 14 || Buffer.from(open.data).readUInt16LE(8) !== expected.vaultId || !open.accounts.includes(expected.customer)) {
      throw new PaymentTransactionShapeError("unexpected position opening");
    }
    openedPositionId = Buffer.from(open.data).readUInt32LE(10);
    i += 1;
  }
  const operate = at(i);
  if (operate?.program !== LEND_PROGRAM || Buffer.from(operate.data).subarray(0, 8).toString("hex") !== OPERATE_DISCRIMINATOR || operate.data.length < 40) {
    throw new PaymentTransactionShapeError("missing Jupiter Lend operate");
  }
  if (!operate.accounts.includes(expected.customer) || !operate.accounts.includes(expected.wsolAccount) || !operate.accounts.includes(expected.customerUsdcAccount)) {
    throw new PaymentTransactionShapeError("operate must deposit from and borrow into the customer's own accounts");
  }
  const newCollateral = i128At(operate.data, 8);
  const newDebt = i128At(operate.data, 24);
  i += 1;
  const t = at(i);
  if (t?.program !== TOKEN_PROGRAM_ADDRESS || t.data.length !== 10 || t.data[0] !== 12 || t.accounts.length < 4) throw new PaymentTransactionShapeError("exactly one TransferChecked must follow");
  const decodedTransfer = getTransferCheckedInstructionDataDecoder().decode(t.data);
  i += 1;
  let closesWsolAccount = false;
  const close = at(i);
  if (close !== undefined) {
    if (close.program !== TOKEN_PROGRAM_ADDRESS || close.data.length !== 1 || close.data[0] !== 9 || close.accounts[0] !== expected.wsolAccount ||
        close.accounts[1] !== expected.customer || close.accounts[2] !== expected.customer) throw new PaymentTransactionShapeError("only the wrapped-SOL close may follow");
    closesWsolAccount = true;
    i += 1;
  }
  if (i !== ixs.length) throw new PaymentTransactionShapeError("unexpected trailing instruction");
  if (closesWsolAccount !== createsWsolAccount) throw new PaymentTransactionShapeError("an existing wrapped-SOL account must not be closed");
  if (newCollateral <= 0n || newDebt <= 0n || wrapLamports !== newCollateral + COLLATERAL_ROUNDING_LAMPORTS) {
    throw new PaymentTransactionShapeError("the deposit and borrow must be exact and the wrap must cover only the deposit and its rounding");
  }
  return {
    feePayer: expected.customer, signers: [expected.customer], computeUnitLimit, computeUnitPriceMicroLamports, recentBlockhash: String(message.lifetimeToken),
    vaultId: expected.vaultId, openedPositionId, newCollateral, newDebt, wrapLamports, createsWsolAccount, closesWsolAccount,
    transfer: { source: t.accounts[0]!, mint: t.accounts[1]!, destination: t.accounts[2]!, authority: t.accounts[3]!, amount: BigInt(decodedTransfer.amount),
      decimals: decodedTransfer.decimals, references: t.accounts.slice(4) },
  };
}

/** A planned borrow option. */
export type BorrowPlan = {
  terms: LendTerms;
  lendInstructions: JupiterInstruction[];
  lookupTables: Record<string, string[]>;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  signatureFeeLamports: bigint;
  priorityFeeLamports: bigint;
  rentNonRecoverable: bigint;
  rentRecoverable: bigint;
  wsolExists: boolean;
  usdcAccountExists: boolean;
  bytes: number;
  unitsConsumed: number;
};

/** What a borrow simulation must show. */
export function checkLendSimulation(
  snapshot: { tokens: Map<string, { exists: boolean; amount: bigint }>; lamports: Map<string, bigint>;
    simulation: { err: unknown | null; unitsConsumed: number; tokenAmounts: Map<string, bigint | null>; lamports: Map<string, bigint> } },
  expected: { accounts: ConversionAccounts; recipientTokenAccount: string; payment: bigint; collateral: bigint; wsolExists: boolean; maxOtherLamports: bigint },
): { ok: boolean; reason: string | null; lamportDelta: bigint; otherLamports: bigint } {
  const s = snapshot.simulation;
  const before = (account: string) => snapshot.tokens.get(account)?.exists === true ? snapshot.tokens.get(account)!.amount : 0n;
  const fail = (reason: string) => ({ ok: false, reason, lamportDelta: 0n, otherLamports: 0n });
  if (s.err !== null) return fail("SIMULATION_FAILED");
  const recipient = s.tokenAmounts.get(expected.recipientTokenAccount) ?? null;
  const usdc = s.tokenAmounts.get(expected.accounts.customerUsdcAccount) ?? null;
  if (recipient === null || usdc === null) return fail("ACCOUNT_MISSING_AFTER");
  if (recipient - before(expected.recipientTokenAccount) !== expected.payment) return fail("RECIPIENT_AMOUNT");
  if (usdc !== before(expected.accounts.customerUsdcAccount)) return fail("CUSTOMER_USDC_CHANGED");
  const wsol = s.tokenAmounts.get(expected.accounts.wsolAccount) ?? null;
  if (expected.wsolExists ? wsol !== before(expected.accounts.wsolAccount) : wsol !== null) return fail("WRAPPED_SOL_ACCOUNT_CHANGED");
  const lamportDelta = (s.lamports.get(expected.accounts.customer) ?? 0n) - (snapshot.lamports.get(expected.accounts.customer) ?? 0n);
  const otherLamports = -lamportDelta - expected.collateral - COLLATERAL_ROUNDING_LAMPORTS;
  if (otherLamports < 0n || otherLamports > expected.maxOtherLamports) return fail("SOL_DEBIT_ABOVE_BOUND");
  return { ok: true, reason: null, lamportDelta, otherLamports };
}

/**
 * Plans a borrow-to-spend option: reads the vault and the customer's positions,
 * sizes collateral at Payblo's target loan-to-value (counting an existing
 * position), builds and analyses the transaction, simulates it against one
 * chain state and measures fees and the cost of opening a position.
 *
 * Inputs:
 *   ctx - Context with ctx.lend and ctx.lending.
 *   intent - Payer, recipient token account, amount and references.
 *
 * Returns:
 *   The plan.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE, QUOTE_UNAVAILABLE (limits, risk, shape or simulation), INSUFFICIENT_FUNDS.
 */
export async function planBorrow(ctx: V2Context, intent: {
  cluster: string; payer_wallet: string; recipient_token_account: string; amount_atomic: string; reference: string; external_references: string[];
}): Promise<BorrowPlan> {
  const policy = ctx.lending!;
  const lend = ctx.lend!;
  const payment = BigInt(intent.amount_atomic);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  const vault = await lend.getVault(policy.vaultId);
  if (vault.supplyMint !== WSOL_MINT || vault.borrowMint !== accounts.usdcMint) throw new V2Error("QUOTE_UNAVAILABLE", "The lending vault does not lend USDC against SOL.");
  if (payment < vault.minimumBorrowing || payment > vault.borrowable) throw new V2Error("QUOTE_UNAVAILABLE", "This amount is outside what the lending vault allows.");
  const oracleSolUsdMicros = vault.oraclePrice / 1_000_000_000n;
  if (oracleSolUsdMicros <= 0n) throw new V2Error("QUOTE_UNAVAILABLE", "The lending vault reports no SOL price.");
  const existing = (await lend.getPositions(accounts.customer)).find((p) => p.vaultId === policy.vaultId && !p.isLiquidated) ?? null;
  const targetLtv = Math.min(policy.targetLtvPermille, MAX_TARGET_LTV_PERMILLE, vault.collateralFactor - 100);
  const fee = (payment * BigInt(vault.borrowFee) + 9_999n) / 10_000n;
  const maxDebt = payment + fee + 1n;
  // Collateral so that the whole position (existing debt and collateral included) sits at the target loan-to-value.
  const totalDebt = (existing?.borrow ?? 0n) + maxDebt;
  const needed = collateralForBorrow(totalDebt, oracleSolUsdMicros, targetLtv);
  const collateral = needed > (existing?.supply ?? 0n) ? needed - (existing?.supply ?? 0n) : 1n;
  const risk = positionRisk((existing?.supply ?? 0n) + collateral, totalDebt, oracleSolUsdMicros, vault.liquidationThreshold);
  if (risk.loanToValuePermille >= vault.collateralFactor || risk.priceFallToLiquidationPermille < MIN_PRICE_FALL_TO_LIQUIDATION_PERMILLE) {
    throw new V2Error("QUOTE_UNAVAILABLE", "The position would be too close to liquidation.");
  }
  const operate = await lend.operateInstructions({ vaultId: policy.vaultId, positionId: existing?.id ?? 0, colAmount: collateral, debtAmount: payment, signer: accounts.customer });
  const lookupTables: Record<string, string[]> = {};
  for (const table of operate.lookupTableAddresses) lookupTables[table] = await lend.readLookupTable(table);
  const [usdcAccount, wsolAccount, blockhash] = await Promise.all([
    ctx.rpc.getTokenAccount(accounts.customerUsdcAccount), ctx.rpc.getTokenAccount(accounts.wsolAccount), ctx.rpc.getLatestBlockhash(),
  ]);
  if (!usdcAccount.exists) throw new V2Error("QUOTE_UNAVAILABLE", "Borrowing needs a USDC account in your wallet to receive the loan.");
  const price = ctx.config.computeUnitPriceMicroLamports < policy.maxComputeUnitPriceMicroLamports ? ctx.config.computeUnitPriceMicroLamports : policy.maxComputeUnitPriceMicroLamports;
  const references = [intent.reference, ...intent.external_references];
  const build = (limit: number) => buildLendTransaction({
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, references, collateral, wsolExists: wsolAccount.exists,
    lendInstructions: operate.instructions, lookupTables, blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight,
    computeUnitLimit: limit, computeUnitPriceMicroLamports: price,
  });
  const verify = (built: ReturnType<typeof buildLendTransaction>) => {
    let facts: LendMessageFacts;
    try {
      facts = analyseLendMessage(built.messageBytes, lookupTables, { ...accounts, vaultId: policy.vaultId });
    } catch {
      throw new V2Error("QUOTE_UNAVAILABLE", "The lending route falls outside what Payblo verifies.");
    }
    if (built.unsignedWire.length > 1232) throw new V2Error("QUOTE_UNAVAILABLE", "The borrowing transaction would be too large.");
    if (facts.newCollateral !== collateral || facts.newDebt !== payment || facts.transfer.amount !== payment || facts.transfer.destination !== intent.recipient_token_account ||
        facts.transfer.source !== accounts.customerUsdcAccount || facts.transfer.authority !== accounts.customer || facts.transfer.mint !== accounts.usdcMint ||
        !references.every((r) => facts.transfer.references.includes(r)) || (existing === null) !== (facts.openedPositionId !== null)) {
      throw new V2Error("QUOTE_UNAVAILABLE", "The lending terms in the transaction differ from the plan.");
    }
    return facts;
  };
  const [lamports, tokenAccountRent] = await Promise.all([
    ctx.rpc.getLamports(accounts.customer).then((read) => read.lamports), ctx.rpc.getRentExemption(TOKEN_ACCOUNT_SPACE)]);
  const upper = collateral + COLLATERAL_ROUNDING_LAMPORTS + 5_000n + (BigInt(policy.measureComputeUnitLimit) * price + 999_999n) / 1_000_000n +
    (existing === null ? policy.maxPositionOpeningLamports : 0n) + (wsolAccount.exists ? 0n : tokenAccountRent);
  if (lamports < upper) {
    throw new V2Error("INSUFFICIENT_FUNDS", "Your SOL balance is below what borrowing needs.", { kind: "INSUFFICIENT_FUNDS", observedSlot: "0" as never,
      shortfalls: [{ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9, requiredAtomic: upper.toString() as never, availableAtomic: lamports.toString() as never,
        shortfallAtomic: (upper - lamports).toString() as never }] });
  }
  const measuring = build(policy.measureComputeUnitLimit);
  verify(measuring);
  const maxOther = 5_000n + (BigInt(policy.measureComputeUnitLimit) * price + 999_999n) / 1_000_000n + (existing === null ? policy.maxPositionOpeningLamports : 0n);
  const snapshot = await consistentSimulation(ctx, measuring.unsignedWire, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, intent.recipient_token_account, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const measured = checkLendSimulation(snapshot, { accounts, recipientTokenAccount: intent.recipient_token_account, payment, collateral, wsolExists: wsolAccount.exists, maxOtherLamports: maxOther });
  if (!measured.ok) throw new V2Error("QUOTE_UNAVAILABLE", `The borrowing transaction did not pass simulation (${measured.reason}).`);
  const limit = Math.min(policy.measureComputeUnitLimit, Math.ceil(snapshot.simulation.unitsConsumed * 1.2));
  const final = build(limit);
  verify(final);
  const signatureFee = 5_000n;
  const priorityFee = (BigInt(limit) * price + 999_999n) / 1_000_000n;
  const measuredFee = 5_000n + (BigInt(policy.measureComputeUnitLimit) * price + 999_999n) / 1_000_000n;
  const opening = existing === null ? measured.otherLamports - measuredFee : 0n;
  if (opening < 0n || opening > policy.maxPositionOpeningLamports) throw new V2Error("QUOTE_UNAVAILABLE", "Opening a position would cost more than allowed.");
  const now = ctx.now();
  const terms: LendTerms = {
    provider: "jupiter-lend", vaultId: policy.vaultId, positionId: existing?.id ?? null, collateralMint: WSOL_MINT as never,
    collateralAtomic: collateral.toString() as never, roundingLamports: COLLATERAL_ROUNDING_LAMPORTS.toString() as never, borrowMint: accounts.usdcMint as never,
    borrowAtomic: payment.toString() as never, maxDebtAtomic: maxDebt.toString() as never, borrowRateBps: vault.borrowRate, borrowFeeBps: vault.borrowFee,
    rateSource: "jupiter-lend-api", rateObservedAt: now.toISOString() as never, collateralFactorPermille: vault.collateralFactor,
    liquidationThresholdPermille: vault.liquidationThreshold, liquidationMaxLimitPermille: vault.liquidationMaxLimit, liquidationPenaltyRaw: vault.liquidationPenalty,
    liquidationPenaltyUnit: "UNVERIFIED", oracleSolUsdMicros: oracleSolUsdMicros.toString() as never, loanToValuePermille: risk.loanToValuePermille,
    liquidationSolUsdMicros: risk.liquidationSolUsdMicros.toString() as never, priceFallToLiquidationPermille: risk.priceFallToLiquidationPermille,
    repaymentHorizonDays: policy.repaymentHorizonDays, financingCostAtomic: financingCost(payment, vault.borrowRate, vault.borrowFee, policy.repaymentHorizonDays).toString() as never,
    positionOpeningLamports: opening.toString() as never, explicitSelectionRequired: true, repayment: "SEPARATE_TRANSACTION",
  };
  return {
    terms, lendInstructions: operate.instructions, lookupTables, computeUnitLimit: limit, computeUnitPriceMicroLamports: price, signatureFeeLamports: signatureFee,
    priorityFeeLamports: priorityFee, rentNonRecoverable: opening, rentRecoverable: wsolAccount.exists ? 0n : tokenAccountRent, wsolExists: wsolAccount.exists,
    usdcAccountExists: usdcAccount.exists, bytes: final.unsignedWire.length, unitsConsumed: snapshot.simulation.unitsConsumed,
  };
}

/**
 * Composes a repay-and-withdraw transaction for an existing position:
 *
 *   compute limit, compute price
 *   create the wrapped-SOL account (only if missing)
 *   operate: repay (exact or everything) and withdraw (exact or everything)
 *   close the wrapped-SOL account, unwrapping to SOL (only when this transaction created it)
 *
 * Inputs:
 *   params - Accounts, the lending instructions, lookup tables, lifetime, budget, whether the wrapped-SOL account exists.
 *
 * Returns:
 *   Message bytes, unsigned wire bytes and digest.
 *
 * Errors: Error from the encoder.
 */
export function buildRepayTransaction(params: {
  accounts: ConversionAccounts; wsolExists: boolean; lendInstructions: JupiterInstruction[]; lookupTables: Record<string, string[]>;
  blockhash: string; lastValidBlockHeight: bigint; computeUnitLimit: number; computeUnitPriceMicroLamports: bigint;
}) {
  const a = params.accounts;
  const customer = address(a.customer);
  const signer = { address: customer, role: AccountRole.WRITABLE_SIGNER };
  const ixs = [
    getSetComputeUnitLimitInstruction({ units: params.computeUnitLimit }),
    getSetComputeUnitPriceInstruction({ microLamports: params.computeUnitPriceMicroLamports }),
    ...(params.wsolExists ? [] : [{ programAddress: address(ASSOCIATED_TOKEN_PROGRAM), data: new Uint8Array([1]), accounts: [signer,
      { address: address(a.wsolAccount), role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.READONLY },
      { address: address(WSOL_MINT), role: AccountRole.READONLY }, { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
      { address: address(TOKEN_PROGRAM_ADDRESS), role: AccountRole.READONLY }] }]),
    ...params.lendInstructions.map(toInstruction),
    ...(params.wsolExists ? [] : [{ programAddress: address(TOKEN_PROGRAM_ADDRESS), data: new Uint8Array([9]), accounts: [
      { address: address(a.wsolAccount), role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.WRITABLE }, { address: customer, role: AccountRole.READONLY_SIGNER }] }]),
  ];
  const lookupTables = Object.fromEntries(Object.entries(params.lookupTables).map(([t, list]) => [address(t), list.map((x) => address(x))]));
  const message = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(customer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: params.blockhash as Blockhash, lastValidBlockHeight: params.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs as never, m), (m) => compressTransactionMessageUsingAddressLookupTables(m, lookupTables as never));
  const transaction = compileTransaction(message);
  const messageBytes = new Uint8Array(transaction.messageBytes);
  return { messageBytes, unsignedWire: new Uint8Array(getTransactionEncoder().encode(transaction)), messageSha256: createHash("sha256").update(messageBytes).digest() };
}

export type RepayMessageFacts = {
  recentBlockhash: string;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  /** Negative: collateral withdrawn; MIN_I128 withdraws everything. */
  newCollateral: bigint;
  /** Negative: debt repaid; MIN_I128 repays everything. */
  newDebt: bigint;
  createsWsolAccount: boolean;
  closesWsolAccount: boolean;
};

/**
 * Analyses a repay-and-withdraw message strictly.
 *
 * Inputs:
 *   messageBytes - Compiled v0 message.
 *   lookupTables - Recorded lookup-table contents.
 *   expected - Customer accounts and the vault.
 *
 * Returns:
 *   The facts.
 *
 * Errors:
 *   PaymentTransactionShapeError - Anything outside the shape, including a borrow or a deposit.
 */
export function analyseRepayMessage(messageBytes: Uint8Array, lookupTables: Record<string, string[]>, expected: ConversionAccounts & { vaultId: number }): RepayMessageFacts {
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (decoded.version !== 0) throw new PaymentTransactionShapeError("a repayment is a version 0 transaction");
  const message = decoded as V0CompiledTransactionMessage & { lifetimeToken: string };
  const writable: string[] = [];
  const readonly: string[] = [];
  for (const lookup of message.addressTableLookups ?? []) {
    const table = lookupTables[String(lookup.lookupTableAddress)];
    if (table === undefined) throw new PaymentTransactionShapeError("unrecorded lookup table");
    for (const i of lookup.writableIndexes) { const x = table[i]; if (x === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); writable.push(x); }
    for (const i of lookup.readonlyIndexes) { const x = table[i]; if (x === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); readonly.push(x); }
  }
  const keys = [...message.staticAccounts.map(String), ...writable, ...readonly];
  if (message.header.numSignerAccounts !== 1 || keys[0] !== expected.customer) throw new PaymentTransactionShapeError("the customer must be the only signer and the fee payer");
  const ixs = (message.instructions ?? []).map((ix) => ({ program: keys[ix.programAddressIndex] ?? "", accounts: (ix.accountIndices ?? []).map((i) => keys[i] ?? ""),
    data: new Uint8Array(ix.data ?? new Uint8Array()) }));
  if (ixs[0]?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS || ixs[1]?.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS) throw new PaymentTransactionShapeError("compute budget first");
  let computeUnitLimit: number;
  let computeUnitPriceMicroLamports: bigint;
  try {
    computeUnitLimit = parseSetComputeUnitLimitInstruction({ programAddress: ixs[0].program as Address, accounts: [], data: ixs[0].data }).data.units;
    computeUnitPriceMicroLamports = BigInt(parseSetComputeUnitPriceInstruction({ programAddress: ixs[1].program as Address, accounts: [], data: ixs[1].data }).data.microLamports);
  } catch {
    throw new PaymentTransactionShapeError("malformed compute budget instruction");
  }
  let i = 2;
  let createsWsolAccount = false;
  const create = ixs[i];
  if (create?.program === ASSOCIATED_TOKEN_PROGRAM) {
    if (create.data.length !== 1 || create.data[0] !== 1 || create.accounts[0] !== expected.customer || create.accounts[1] !== expected.wsolAccount ||
        create.accounts[2] !== expected.customer || create.accounts[3] !== WSOL_MINT) throw new PaymentTransactionShapeError("unexpected account creation");
    createsWsolAccount = true;
    i += 1;
  }
  const operate = ixs[i];
  if (operate?.program !== LEND_PROGRAM || Buffer.from(operate.data).subarray(0, 8).toString("hex") !== OPERATE_DISCRIMINATOR || operate.data.length < 40) {
    throw new PaymentTransactionShapeError("missing Jupiter Lend operate");
  }
  if (!operate.accounts.includes(expected.customer) || !operate.accounts.includes(expected.wsolAccount) || !operate.accounts.includes(expected.customerUsdcAccount)) {
    throw new PaymentTransactionShapeError("operate must repay from and withdraw into the customer's own accounts");
  }
  const newCollateral = i128At(operate.data, 8);
  const newDebt = i128At(operate.data, 24);
  i += 1;
  let closesWsolAccount = false;
  const close = ixs[i];
  if (close !== undefined) {
    if (close.program !== TOKEN_PROGRAM_ADDRESS || close.data.length !== 1 || close.data[0] !== 9 || close.accounts[0] !== expected.wsolAccount ||
        close.accounts[1] !== expected.customer || close.accounts[2] !== expected.customer) throw new PaymentTransactionShapeError("only the wrapped-SOL close may follow");
    closesWsolAccount = true;
    i += 1;
  }
  if (i !== ixs.length) throw new PaymentTransactionShapeError("unexpected trailing instruction");
  if (closesWsolAccount !== createsWsolAccount) throw new PaymentTransactionShapeError("an existing wrapped-SOL account must not be closed");
  // A repayment only reduces: it never deposits or borrows.
  if (newCollateral > 0n || newDebt > 0n || (newCollateral === 0n && newDebt === 0n)) throw new PaymentTransactionShapeError("a repayment must only repay and withdraw");
  return { recentBlockhash: String(message.lifetimeToken), computeUnitLimit, computeUnitPriceMicroLamports, newCollateral, newDebt, createsWsolAccount, closesWsolAccount };
}
