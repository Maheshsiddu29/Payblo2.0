import { createHash } from "node:crypto";
import {
  AccountRole,
  type Address,
  type Blockhash,
  type Transaction,
  type V0CompiledTransactionMessage,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  TOKEN_PROGRAM_ADDRESS,
  getTransferCheckedInstruction,
  getTransferCheckedDiscriminatorBytes,
  getTransferCheckedInstructionDataDecoder,
} from "@solana-program/token";

/**
 * Builds, decodes, verifies and co-signs Payblo payment transactions.
 *
 * A payment transaction is, in order:
 *   1. Compute Budget SetComputeUnitLimit
 *   2. Compute Budget SetComputeUnitPrice
 *   3. SPL Token TransferChecked of the exact amount from the customer's
 *      token account to the recipient's existing token account, with the
 *      payment references appended as read-only, non-signer accounts.
 * The fee payer is Payblo's fee payer or the customer. Nothing else is ever
 * added, and analysePaymentMessage refuses any message that differs.
 */

/** Inputs to buildPaymentTransaction. Every value comes from the server's own records. */
export type PaymentTransactionParams = {
  feePayer: string;
  customer: string;
  customerTokenAccount: string;
  recipientTokenAccount: string;
  mint: string;
  decimals: number;
  amount: bigint;
  references: string[];
  blockhash: string;
  lastValidBlockHeight: bigint;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
};

/** Key pair accepted by Solana Kit's signer functions (a WebCrypto Ed25519 key pair). */
export type FeePayerKeyPair = Parameters<typeof partiallySignTransaction>[0][number];

/** A built, unsigned payment transaction. */
export type BuiltPaymentTransaction = {
  messageBytes: Uint8Array;
  /** Wire bytes with empty signature slots, for the wallet. */
  unsignedWire: Uint8Array;
  messageSha256: Buffer;
};

/** What a decoded payment message does. */
export type PaymentMessageFacts = {
  feePayer: string;
  /** Signers in message order. The first is the fee payer. */
  signers: string[];
  programIds: string[];
  instructionCount: number;
  usesLookupTables: boolean;
  /** True when the fee payer appears in any instruction's accounts. */
  feePayerUsedElsewhere: boolean;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  recentBlockhash: string;
  transfer: {
    source: string;
    mint: string;
    destination: string;
    authority: string;
    amount: bigint;
    decimals: number;
    /** Accounts after the four TransferChecked accounts: the references. */
    references: string[];
  };
};

/** The bytes are not a Payblo payment transaction of the expected shape. */
export class PaymentTransactionShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentTransactionShapeError";
  }
}

/**
 * Builds the exact payment transaction.
 *
 * Inputs:
 *   params - Fee payer, parties, accounts, amount, references, blockhash and compute budget.
 *
 * Returns:
 *   The message bytes, the unsigned wire transaction and the message SHA-256.
 *
 * Errors:
 *   Error - If an address is malformed (Solana Kit validation).
 */
export function buildPaymentTransaction(params: PaymentTransactionParams): BuiltPaymentTransaction {
  const transfer = getTransferCheckedInstruction({
    source: address(params.customerTokenAccount),
    mint: address(params.mint),
    destination: address(params.recipientTokenAccount),
    authority: address(params.customer),
    amount: params.amount,
    decimals: params.decimals,
  });
  const authorityIndex = transfer.accounts.findIndex((account) => account.address === params.customer);
  const accounts = transfer.accounts.map((account, index) =>
    index === authorityIndex ? { address: account.address, role: AccountRole.READONLY_SIGNER } : account);
  const transferWithReferences = {
    ...transfer,
    accounts: [...accounts, ...params.references.map((reference) => ({ address: address(reference), role: AccountRole.READONLY }))],
  };
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(params.feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: params.blockhash as Blockhash, lastValidBlockHeight: params.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions([
      getSetComputeUnitLimitInstruction({ units: params.computeUnitLimit }),
      getSetComputeUnitPriceInstruction({ microLamports: params.computeUnitPriceMicroLamports }),
      transferWithReferences,
    ], m),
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
 * Decodes a payment message and refuses anything that is not exactly the
 * Payblo payment shape.
 *
 * Inputs:
 *   messageBytes - Compiled message bytes.
 *
 * Returns:
 *   The facts the policy, the review and the receipt checks rely on.
 *
 * Errors:
 *   PaymentTransactionShapeError - If the message has lookup tables, other
 *   programs, other instructions, or a malformed transfer.
 */
export function analysePaymentMessage(messageBytes: Uint8Array): PaymentMessageFacts {
  const decodedMessage = getCompiledTransactionMessageDecoder().decode(messageBytes);
  if (decodedMessage.version !== 0) {
    throw new PaymentTransactionShapeError("a payment is a version 0 transaction");
  }
  const message = decodedMessage as V0CompiledTransactionMessage & { lifetimeToken: string };
  const keys = message.staticAccounts.map((key) => String(key));
  const signerCount = message.header.numSignerAccounts;
  const lookups = message.addressTableLookups ?? [];
  const instructions = message.instructions ?? [];
  if (instructions.length !== 3) {
    throw new PaymentTransactionShapeError("a payment has exactly three instructions");
  }
  const programOf = (index: number) => keys[index] ?? "";
  const accountsOf = (indices: readonly number[] | undefined) => (indices ?? []).map((index) => keys[index] ?? "");
  const [limitIx, priceIx, transferIx] = instructions as [typeof instructions[number], typeof instructions[number], typeof instructions[number]];
  if (programOf(limitIx.programAddressIndex) !== COMPUTE_BUDGET_PROGRAM_ADDRESS ||
      programOf(priceIx.programAddressIndex) !== COMPUTE_BUDGET_PROGRAM_ADDRESS ||
      programOf(transferIx.programAddressIndex) !== TOKEN_PROGRAM_ADDRESS) {
    throw new PaymentTransactionShapeError("unexpected program or instruction order");
  }
  const asInstruction = (ix: typeof limitIx) => ({
    programAddress: programOf(ix.programAddressIndex) as Address,
    accounts: [],
    data: new Uint8Array(ix.data ?? new Uint8Array()),
  });
  let computeUnitLimit: number;
  let computeUnitPriceMicroLamports: bigint;
  try {
    computeUnitLimit = parseSetComputeUnitLimitInstruction(asInstruction(limitIx)).data.units;
    computeUnitPriceMicroLamports = BigInt(parseSetComputeUnitPriceInstruction(asInstruction(priceIx)).data.microLamports);
  } catch {
    throw new PaymentTransactionShapeError("malformed compute budget instruction");
  }
  const data = new Uint8Array(transferIx.data ?? new Uint8Array());
  const discriminator = getTransferCheckedDiscriminatorBytes();
  if (data.length !== 10 || data[0] !== discriminator[0]) {
    throw new PaymentTransactionShapeError("the third instruction must be TransferChecked");
  }
  const decoded = getTransferCheckedInstructionDataDecoder().decode(data);
  const transferAccounts = accountsOf(transferIx.accountIndices);
  if (transferAccounts.length < 4) {
    throw new PaymentTransactionShapeError("TransferChecked needs four accounts");
  }
  const feePayer = keys[0] ?? "";
  const instructionAccounts = instructions.flatMap((ix) => accountsOf(ix.accountIndices));
  return {
    feePayer,
    signers: keys.slice(0, signerCount),
    programIds: [...new Set(instructions.map((ix) => programOf(ix.programAddressIndex)))],
    instructionCount: instructions.length,
    usesLookupTables: lookups.length > 0,
    feePayerUsedElsewhere: instructionAccounts.includes(feePayer),
    computeUnitLimit,
    computeUnitPriceMicroLamports,
    recentBlockhash: String(message.lifetimeToken),
    transfer: {
      source: transferAccounts[0]!,
      mint: transferAccounts[1]!,
      destination: transferAccounts[2]!,
      authority: transferAccounts[3]!,
      amount: BigInt(decoded.amount),
      decimals: decoded.decimals,
      references: transferAccounts.slice(4),
    },
  };
}

/** A wire transaction split into message and signatures. */
export type DecodedTransaction = {
  transaction: Transaction;
  messageBytes: Uint8Array;
  /** Signature per signer address, null for an empty slot. */
  signatures: Map<string, Uint8Array | null>;
};

/**
 * Decodes wire bytes into message and signatures.
 *
 * Inputs:
 *   wireBytes - Serialized transaction.
 *
 * Returns:
 *   The decoded transaction. An all-zero signature counts as empty.
 *
 * Errors:
 *   PaymentTransactionShapeError - If the bytes do not decode.
 */
export function decodeWireTransaction(wireBytes: Uint8Array): DecodedTransaction {
  let transaction: Transaction;
  try {
    transaction = getTransactionDecoder().decode(wireBytes);
  } catch {
    throw new PaymentTransactionShapeError("the bytes are not a Solana transaction");
  }
  const signatures = new Map<string, Uint8Array | null>();
  for (const [signer, bytes] of Object.entries(transaction.signatures)) {
    const value = bytes === null || bytes === undefined || bytes.every((byte) => byte === 0) ? null : new Uint8Array(bytes);
    signatures.set(signer, value);
  }
  return { transaction, messageBytes: new Uint8Array(transaction.messageBytes), signatures };
}

/**
 * Verifies one ed25519 signature over the message bytes.
 *
 * Inputs:
 *   signer - Signer address.
 *   signatureBytes - 64-byte signature.
 *   messageBytes - Exact message bytes.
 *
 * Returns:
 *   True when the signature verifies.
 *
 * Errors: None.
 */
export async function verifyMessageSignature(signer: string, signatureBytes: Uint8Array, messageBytes: Uint8Array): Promise<boolean> {
  try {
    const key = await getPublicKeyFromAddress(address(signer));
    return await verifySignature(key, signatureBytes as never, messageBytes as never);
  } catch {
    return false;
  }
}

/**
 * Adds Payblo's fee-payer signature. Call only after every check passed.
 *
 * Inputs:
 *   transaction - The customer-signed transaction.
 *   keyPair - Payblo's fee-payer key pair for the cluster.
 *
 * Returns:
 *   The fully signed wire bytes and the transaction signature (the fee payer's).
 *
 * Errors:
 *   Error - If signing fails.
 */
export async function cosignAsFeePayer(transaction: Transaction, keyPair: FeePayerKeyPair): Promise<{ wireBytes: Uint8Array; signature: string }> {
  const signed = await partiallySignTransaction([keyPair], transaction as never);
  const wireBytes = new Uint8Array(getTransactionEncoder().encode(signed));
  return { wireBytes, signature: transactionSignatureOf(wireBytes) };
}

/**
 * The transaction id: the first signature, base58.
 *
 * Inputs:
 *   wireBytes - Signed wire transaction.
 *
 * Returns:
 *   The base58 signature.
 *
 * Errors:
 *   PaymentTransactionShapeError - If the first signature slot is empty.
 */
export function transactionSignatureOf(wireBytes: Uint8Array): string {
  const decoded = decodeWireTransaction(wireBytes);
  const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  const first = decoded.signatures.get(String(message.staticAccounts[0]));
  if (first === null || first === undefined) {
    throw new PaymentTransactionShapeError("the fee payer has not signed");
  }
  return getBase58Decoder().decode(first);
}

/**
 * SHA-256 of message bytes.
 *
 * Inputs:
 *   messageBytes - Message bytes.
 *
 * Returns:
 *   The 32-byte digest.
 *
 * Errors: None.
 */
export function messageDigest(messageBytes: Uint8Array): Buffer {
  return createHash("sha256").update(messageBytes).digest();
}

/**
 * The same transaction with its fee payer's signature slot emptied (all zeros) and every other signature kept.
 *
 * Solana will not execute a transaction whose fee payer has not signed, so these bytes cannot land wherever they
 * are sent. They are what the pre-sponsorship simulation sends (signature verification off): the exact message,
 * the customer's authorization, and no executable transaction. For a Payblo-paid attempt the wallet's bytes already
 * have Payblo's slot empty, so the result is byte-identical to them; for a customer-paid attempt the customer's
 * signature, which alone would make the bytes executable, is withheld.
 *
 * Inputs:
 *   transaction - Decoded transaction.
 *
 * Returns:
 *   Wire bytes with the fee payer's signature withheld.
 *
 * Errors:
 *   PaymentTransactionShapeError - If the message has no fee payer.
 */
export function withFeePayerSignatureWithheld(transaction: Transaction): Uint8Array {
  const feePayer = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).staticAccounts[0];
  if (feePayer === undefined) throw new PaymentTransactionShapeError("the message has no fee payer");
  const withheld = { ...transaction, signatures: { ...transaction.signatures, [String(feePayer)]: null } };
  const wireBytes = new Uint8Array(getTransactionEncoder().encode(withheld as never));
  assertNotExecutable(wireBytes);
  return wireBytes;
}

/**
 * Refuses bytes that carry a fee payer signature: the guard before any pre-record RPC call.
 *
 * Inputs:
 *   wireBytes - Bytes about to leave the process before they are recorded.
 *
 * Returns: nothing.
 *
 * Errors:
 *   PaymentTransactionShapeError - If the fee payer's signature slot is not empty.
 */
export function assertNotExecutable(wireBytes: Uint8Array): void {
  const decoded = decodeWireTransaction(wireBytes);
  const feePayer = String(getCompiledTransactionMessageDecoder().decode(decoded.messageBytes).staticAccounts[0]);
  if (decoded.signatures.get(feePayer) !== null) {
    throw new PaymentTransactionShapeError("executable bytes must not leave the process before they are recorded");
  }
}

/**
 * Verifies, locally and deterministically, that signed bytes carry the exact message and a valid ed25519
 * signature from every required signer and from no one else.
 *
 * Inputs:
 *   wireBytes - Signed wire bytes.
 *   messageBytes - The prepared message they must carry.
 *
 * Returns:
 *   The required signers, in message order, when every check passes; null otherwise.
 *
 * Errors: None.
 */
export async function verifyAllSignatures(wireBytes: Uint8Array, messageBytes: Uint8Array): Promise<string[] | null> {
  let decoded: DecodedTransaction;
  try {
    decoded = decodeWireTransaction(wireBytes);
  } catch {
    return null;
  }
  if (!Buffer.from(decoded.messageBytes).equals(Buffer.from(messageBytes))) return null;
  const header = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  const signers = header.staticAccounts.slice(0, header.header.numSignerAccounts).map((key) => String(key));
  if (decoded.signatures.size !== signers.length || signers.some((signer) => !decoded.signatures.has(signer))) return null;
  for (const signer of signers) {
    const signature = decoded.signatures.get(signer) ?? null;
    if (signature === null || !(await verifyMessageSignature(signer, signature, decoded.messageBytes))) return null;
  }
  return signers;
}
