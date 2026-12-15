import { createHash } from "node:crypto";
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
import { PaymentTransactionShapeError } from "./payment-tx.ts";

/**
 * The atomic SOL-to-USDC payment: one v0 transaction, paid and signed by the
 * customer alone.
 *
 *   compute limit, compute price            (Payblo's, from simulation and a cap)
 *   setup                                    (Jupiter: create the wrapped-SOL and USDC accounts if missing, wrap exactly the input)
 *   swap                                     (Jupiter, exact input, minimum output enforced on chain)
 *   TransferChecked                          (Payblo: exactly the payment to the recipient, with the references)
 *   close the wrapped-SOL account            (only when this transaction created it)
 *
 * The analyser below accepts nothing else. It resolves lookup tables from the
 * addresses recorded with the attempt, pins the swap instruction's
 * discriminator, decodes the exact input and the minimum output from the swap
 * data itself, and checks every setup and cleanup instruction's accounts.
 */

export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
/** Rent-exempt balance of a 165-byte token account. */
/**
 * Ceiling on a token account's rent, used only as a conservative bound in submit-time checks (fail closed above it).
 * What a customer is told comes from the cluster's live rent (getRentExemption(165)); on 2026-12-14 mainnet and
 * devnet both read 754,475 lamports.
 */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
/** Size of an SPL token account. */
export const TOKEN_ACCOUNT_SPACE = 165;
/**
 * Swap instruction layouts qualified by simulation (2026-12-13): the
 * discriminator, then in_amount (u64) at byte 8, quoted_out_amount (u64) at
 * byte 16 and slippage_bps (u16) at byte 24, on one-hop and three-hop routes.
 * Any other discriminator is refused until it is qualified the same way.
 */
export const QUALIFIED_SWAP_DISCRIMINATORS = new Set(["bb64facc31c4af14"]);

/** One instruction as Jupiter returns it. */
export type JupiterInstruction = { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };

export type ConversionTransactionParams = {
  customer: string;
  customerUsdcAccount: string;
  wsolAccount: string;
  recipientTokenAccount: string;
  usdcMint: string;
  payment: bigint;
  references: string[];
  setupInstructions: JupiterInstruction[];
  swapInstruction: JupiterInstruction;
  /** Jupiter's close of the wrapped-SOL account; included only when the account does not exist before the transaction. */
  cleanupInstruction: JupiterInstruction | null;
  includeCleanup: boolean;
  lookupTables: Record<string, string[]>;
  blockhash: string;
  lastValidBlockHeight: bigint;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
};

export type ConversionMessageFacts = {
  feePayer: string;
  signers: string[];
  programIds: string[];
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  recentBlockhash: string;
  swap: { discriminator: string; inAmount: bigint; quotedOutAmount: bigint; slippageBps: number; minimumOutput: bigint };
  wrapLamports: bigint;
  createsWsolAccount: boolean;
  createsUsdcAccount: boolean;
  closesWsolAccount: boolean;
  transfer: { source: string; mint: string; destination: string; authority: string; amount: bigint; decimals: number; references: string[] };
};

const toInstruction = (ix: JupiterInstruction) => ({
  programAddress: address(ix.programId),
  data: new Uint8Array(Buffer.from(ix.data, "base64")),
  accounts: ix.accounts.map((a) => ({
    address: address(a.pubkey),
    role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY),
  })),
});

/**
 * Composes the conversion transaction.
 *
 * Inputs:
 *   params - Parties, Jupiter's setup, swap and cleanup instructions, lookup tables, lifetime and compute budget.
 *
 * Returns:
 *   Message bytes, wire bytes with an empty signature slot and the message digest.
 *
 * Errors:
 *   Error from the encoder if the message cannot be compiled.
 */
export function buildConversionTransaction(params: ConversionTransactionParams) {
  const transfer = getTransferCheckedInstruction({
    source: address(params.customerUsdcAccount), mint: address(params.usdcMint), destination: address(params.recipientTokenAccount),
    authority: address(params.customer), amount: params.payment, decimals: 6,
  });
  const transferIx = {
    ...transfer,
    accounts: [
      ...transfer.accounts.map((a) => (a.address === params.customer ? { address: a.address, role: AccountRole.READONLY_SIGNER } : { address: a.address, role: a.role })),
      ...params.references.map((reference) => ({ address: address(reference), role: AccountRole.READONLY })),
    ],
  };
  const lookupTables = Object.fromEntries(Object.entries(params.lookupTables).map(([table, addresses]) => [address(table), addresses.map((a) => address(a))]));
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(params.customer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: params.blockhash as Blockhash, lastValidBlockHeight: params.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions([
      getSetComputeUnitLimitInstruction({ units: params.computeUnitLimit }),
      getSetComputeUnitPriceInstruction({ microLamports: params.computeUnitPriceMicroLamports }),
      ...params.setupInstructions.map(toInstruction),
      toInstruction(params.swapInstruction),
      transferIx,
      ...(params.includeCleanup && params.cleanupInstruction !== null ? [toInstruction(params.cleanupInstruction)] : []),
    ], m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, lookupTables as never),
  );
  const transaction = compileTransaction(message);
  const messageBytes = new Uint8Array(transaction.messageBytes);
  return {
    messageBytes,
    unsignedWire: new Uint8Array(getTransactionEncoder().encode(transaction)),
    messageSha256: createHash("sha256").update(messageBytes).digest(),
  };
}

/**
 * Decodes the swap arguments Payblo relies on.
 *
 * Inputs:
 *   data - Swap instruction data.
 *
 * Returns:
 *   Discriminator, exact input, quoted output, slippage and the enforced minimum (rounded down, so never above what the program enforces).
 *
 * Errors:
 *   PaymentTransactionShapeError - Unqualified discriminator or short data.
 */
export function decodeSwapArguments(data: Uint8Array) {
  const bytes = Buffer.from(data);
  const discriminator = bytes.subarray(0, 8).toString("hex");
  if (!QUALIFIED_SWAP_DISCRIMINATORS.has(discriminator) || bytes.length < 26) {
    throw new PaymentTransactionShapeError("the swap instruction is not a qualified Jupiter exact-input route");
  }
  const inAmount = bytes.readBigUInt64LE(8);
  const quotedOutAmount = bytes.readBigUInt64LE(16);
  const slippageBps = bytes.readUInt16LE(24);
  if (slippageBps > 10_000) throw new PaymentTransactionShapeError("slippage out of range");
  return { discriminator, inAmount, quotedOutAmount, slippageBps, minimumOutput: (quotedOutAmount * BigInt(10_000 - slippageBps)) / 10_000n };
}

/**
 * Analyses a conversion message strictly.
 *
 * Inputs:
 *   messageBytes - Compiled v0 message.
 *   lookupTables - Addresses of every lookup table the message uses, as recorded at preparation.
 *   expected - Customer, its wrapped-SOL and USDC accounts and the USDC mint.
 *
 * Returns:
 *   The facts preparation, submission and receipts check.
 *
 * Errors:
 *   PaymentTransactionShapeError - Anything outside the qualified shape.
 */
export function analyseConversionMessage(
  messageBytes: Uint8Array,
  lookupTables: Record<string, string[]>,
  expected: { customer: string; wsolAccount: string; customerUsdcAccount: string; usdcMint: string },
): ConversionMessageFacts {
  const decoded = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (decoded.version !== 0) throw new PaymentTransactionShapeError("a conversion is a version 0 transaction");
  const message = decoded as V0CompiledTransactionMessage & { lifetimeToken: string };
  const lookups = message.addressTableLookups ?? [];
  const writable: string[] = [];
  const readonly: string[] = [];
  for (const lookup of lookups) {
    const table = lookupTables[String(lookup.lookupTableAddress)];
    if (table === undefined) throw new PaymentTransactionShapeError("the message uses an unrecorded lookup table");
    for (const index of lookup.writableIndexes) { const a = table[index]; if (a === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); writable.push(a); }
    for (const index of lookup.readonlyIndexes) { const a = table[index]; if (a === undefined) throw new PaymentTransactionShapeError("lookup index out of range"); readonly.push(a); }
  }
  const keys = [...message.staticAccounts.map(String), ...writable, ...readonly];
  const signerCount = message.header.numSignerAccounts;
  const feePayer = keys[0] ?? "";
  if (signerCount !== 1 || feePayer !== expected.customer) throw new PaymentTransactionShapeError("the customer must be the only signer and the fee payer");
  const ixs = (message.instructions ?? []).map((ix) => ({
    program: keys[ix.programAddressIndex] ?? "",
    accounts: (ix.accountIndices ?? []).map((i) => keys[i] ?? ""),
    data: new Uint8Array(ix.data ?? new Uint8Array()),
  }));
  if (ixs.length < 5 || ixs[0]!.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS || ixs[1]!.program !== COMPUTE_BUDGET_PROGRAM_ADDRESS) {
    throw new PaymentTransactionShapeError("a conversion starts with the compute limit and price");
  }
  let computeUnitLimit: number;
  let computeUnitPriceMicroLamports: bigint;
  try {
    computeUnitLimit = parseSetComputeUnitLimitInstruction({ programAddress: ixs[0]!.program as Address, accounts: [], data: ixs[0]!.data }).data.units;
    computeUnitPriceMicroLamports = BigInt(parseSetComputeUnitPriceInstruction({ programAddress: ixs[1]!.program as Address, accounts: [], data: ixs[1]!.data }).data.microLamports);
  } catch {
    throw new PaymentTransactionShapeError("malformed compute budget instruction");
  }
  let index = 2;
  let wrapLamports = 0n;
  let createsWsolAccount = false;
  let createsUsdcAccount = false;
  let synced = false;
  // Setup: only what wrapping needs, all owned and paid by the customer.
  for (; index < ixs.length && ixs[index]!.program !== JUPITER_PROGRAM; index += 1) {
    const ix = ixs[index]!;
    if (ix.program === ASSOCIATED_TOKEN_PROGRAM && ix.data.length === 1 && ix.data[0] === 1 &&
        ix.accounts[0] === expected.customer && ix.accounts[2] === expected.customer && ix.accounts[4] === SYSTEM_PROGRAM && ix.accounts[5] === TOKEN_PROGRAM_ADDRESS) {
      if (ix.accounts[1] === expected.wsolAccount && ix.accounts[3] === WSOL_MINT) { createsWsolAccount = true; continue; }
      if (ix.accounts[1] === expected.customerUsdcAccount && ix.accounts[3] === expected.usdcMint) { createsUsdcAccount = true; continue; }
    }
    if (ix.program === SYSTEM_PROGRAM && ix.data.length === 12 && Buffer.from(ix.data).readUInt32LE(0) === 2 &&
        ix.accounts[0] === expected.customer && ix.accounts[1] === expected.wsolAccount && wrapLamports === 0n) {
      wrapLamports = Buffer.from(ix.data).readBigUInt64LE(4);
      continue;
    }
    if (ix.program === TOKEN_PROGRAM_ADDRESS && ix.data.length === 1 && ix.data[0] === 17 && ix.accounts[0] === expected.wsolAccount && !synced) {
      synced = true;
      continue;
    }
    throw new PaymentTransactionShapeError("unexpected setup instruction");
  }
  const swapIx = ixs[index];
  if (swapIx === undefined || swapIx.program !== JUPITER_PROGRAM) throw new PaymentTransactionShapeError("missing Jupiter swap");
  const swap = decodeSwapArguments(swapIx.data);
  if (!swapIx.accounts.includes(expected.customerUsdcAccount) || !swapIx.accounts.includes(expected.wsolAccount) ||
      !swapIx.accounts.includes(expected.customer)) {
    throw new PaymentTransactionShapeError("the swap must spend the customer's wrapped SOL into the customer's USDC account");
  }
  if (wrapLamports !== swap.inAmount || !synced) throw new PaymentTransactionShapeError("exactly the swap input must be wrapped");
  index += 1;
  const transferIx = ixs[index];
  if (transferIx === undefined || transferIx.program !== TOKEN_PROGRAM_ADDRESS || transferIx.data.length !== 10 || transferIx.data[0] !== 12 ||
      transferIx.accounts.length < 4) {
    throw new PaymentTransactionShapeError("the swap must be followed by exactly one TransferChecked");
  }
  const t = getTransferCheckedInstructionDataDecoder().decode(transferIx.data);
  index += 1;
  let closesWsolAccount = false;
  if (index < ixs.length) {
    const close = ixs[index]!;
    if (close.program !== TOKEN_PROGRAM_ADDRESS || close.data.length !== 1 || close.data[0] !== 9 || close.accounts[0] !== expected.wsolAccount ||
        close.accounts[1] !== expected.customer || close.accounts[2] !== expected.customer) {
      throw new PaymentTransactionShapeError("only the close of the wrapped-SOL account may follow the transfer");
    }
    closesWsolAccount = true;
    index += 1;
  }
  if (index !== ixs.length) throw new PaymentTransactionShapeError("unexpected trailing instruction");
  // The wrapped-SOL account is closed exactly when this transaction created it, so an existing account is never closed.
  if (closesWsolAccount !== createsWsolAccount) throw new PaymentTransactionShapeError("an existing wrapped-SOL account must not be closed");
  return {
    feePayer, signers: keys.slice(0, signerCount), programIds: [...new Set(ixs.map((ix) => ix.program))], computeUnitLimit, computeUnitPriceMicroLamports,
    recentBlockhash: String(message.lifetimeToken), swap, wrapLamports, createsWsolAccount, createsUsdcAccount, closesWsolAccount,
    transfer: {
      source: transferIx.accounts[0]!, mint: transferIx.accounts[1]!, destination: transferIx.accounts[2]!, authority: transferIx.accounts[3]!,
      amount: BigInt(t.amount), decimals: t.decimals, references: transferIx.accounts.slice(4),
    },
  };
}
