/**
 * Strict readers for untrusted JSON, plus the exact encodings Payblo 2.0 uses:
 * base58 Solana keys and signatures, integer atomic amounts carried as decimal
 * strings, and the decimal display amounts the Solana Pay URL format requires.
 *
 * Every reader rejects instead of coercing. A number where a string is
 * expected, an unknown field, a leading zero or a fraction in an atomic amount
 * are all errors, because silently accepting them is how a tampered request
 * becomes a different payment.
 */

/** Largest value an SPL token amount or a lamport balance can hold (u64). */
export const U64_MAX = 18_446_744_073_709_551_615n;

/** Base58 alphabet used by Solana (Bitcoin ordering). */
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const BASE58_INDEX: ReadonlyMap<string, number> = new Map(
  [...BASE58_ALPHABET].map((character, index) => [character, index]),
);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ATOMIC_PATTERN = /^(0|[1-9][0-9]*)$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** Branded string types. The brand proves the value went through a parser. */
export type SolanaAddress = string & { readonly __brand: "SolanaAddress" };
export type TransactionSignature = string & { readonly __brand: "TransactionSignature" };
export type Uuid = string & { readonly __brand: "Uuid" };
/** Canonical base-10 integer string in a token's smallest unit. */
export type AtomicAmount = string & { readonly __brand: "AtomicAmount" };
/** UTC timestamp with millisecond precision, `YYYY-MM-DDTHH:MM:SS.sssZ`. */
export type IsoTimestamp = string & { readonly __brand: "IsoTimestamp" };

/**
 * A request field failed validation. Distinct from infrastructure errors.
 *
 * Inputs:
 *   path - JSON path of the offending field, such as `recipient.walletAddress`.
 *   reason - What is wrong with it. Never echoes the raw value.
 *
 * Returns:
 *   An Error named V2ValidationError.
 *
 * Errors: None.
 */
export class V2ValidationError extends Error {
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = "V2ValidationError";
    this.path = path;
    this.reason = reason;
  }
}

/** A parsed JSON object whose keys are still unchecked. */
export type JsonObject = Readonly<Record<string, unknown>>;

/**
 * Accepts a plain JSON object and rejects any key outside the allowed set.
 *
 * Inputs:
 *   value - Untrusted parsed JSON.
 *   path - JSON path used in errors.
 *   allowed - Every key the schema defines.
 *
 * Returns:
 *   The same value, typed as an object.
 *
 * Errors:
 *   V2ValidationError - If value is not a plain object or has an unknown key.
 */
export function readObject(value: unknown, path: string, allowed: readonly string[]): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new V2ValidationError(path, "must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new V2ValidationError(path, "must be a plain object");
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new V2ValidationError(join(path, key), "is not a recognised field");
    }
  }
  return value as JsonObject;
}

/**
 * Joins a parent path and a key for error messages.
 *
 * Inputs:
 *   path - Parent path, possibly empty.
 *   key - Child key or array index.
 *
 * Returns:
 *   `path.key`, or `key` when path is empty.
 *
 * Errors: None.
 */
export function join(path: string, key: string | number): string {
  if (typeof key === "number") {
    return `${path}[${key}]`;
  }
  return path.length === 0 ? key : `${path}.${key}`;
}

/**
 * Reads a required string with a length limit and an optional pattern.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   options.maxLength - Longest accepted length, in UTF-16 code units.
 *   options.minLength - Shortest accepted length. Defaults to 1.
 *   options.pattern - Regular expression the whole value must match.
 *
 * Returns:
 *   The string, unchanged. It is not trimmed: a value with surrounding
 *   whitespace is rejected rather than silently altered.
 *
 * Errors:
 *   V2ValidationError - If missing, not a string, outside the length limits,
 *   padded with whitespace, holding control characters, or not matching.
 */
export function readString(
  object: JsonObject,
  key: string,
  path: string,
  options: { maxLength: number; minLength?: number; pattern?: RegExp },
): string {
  const fieldPath = join(path, key);
  const value = object[key];
  if (typeof value !== "string") {
    throw new V2ValidationError(fieldPath, "must be a string");
  }
  const minLength = options.minLength ?? 1;
  if (value.length < minLength || value.length > options.maxLength) {
    throw new V2ValidationError(fieldPath, `must be ${minLength} to ${options.maxLength} characters`);
  }
  if (value.trim() !== value) {
    throw new V2ValidationError(fieldPath, "must not start or end with whitespace");
  }
  // Control characters have no place in any Payblo text field and can spoof
  // what a reviewer sees.
  if (/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(value)) {
    throw new V2ValidationError(fieldPath, "must not contain control or bidirectional characters");
  }
  if (options.pattern !== undefined && !options.pattern.test(value)) {
    throw new V2ValidationError(fieldPath, "has an invalid format");
  }
  return value;
}

/**
 * Reads an optional field with a reader for the present case.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   read - Reader applied when the key is present and not null.
 *
 * Returns:
 *   The reader's result, or null when the field is absent or null.
 *
 * Errors:
 *   Whatever the reader raises for a present value.
 */
export function readOptional<T>(object: JsonObject, key: string, read: () => T): T | null {
  if (!(key in object) || object[key] === null || object[key] === undefined) {
    return null;
  }
  return read();
}

/**
 * Reads a string that must be one of a fixed set of values.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   values - Accepted values.
 *
 * Returns:
 *   The value, typed as the union of accepted values.
 *
 * Errors:
 *   V2ValidationError - If missing or not one of values.
 */
export function readEnum<T extends string>(
  object: JsonObject,
  key: string,
  path: string,
  values: readonly T[],
): T {
  const value = object[key];
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new V2ValidationError(join(path, key), `must be one of ${values.join(", ")}`);
  }
  return value as T;
}

/**
 * Reads a JSON boolean.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *
 * Returns:
 *   The boolean.
 *
 * Errors:
 *   V2ValidationError - If missing or not true or false.
 */
export function readBoolean(object: JsonObject, key: string, path: string): boolean {
  const value = object[key];
  if (typeof value !== "boolean") {
    throw new V2ValidationError(join(path, key), "must be true or false");
  }
  return value;
}

/**
 * Reads a small JSON integer, such as basis points or a page size. Money is
 * never read with this function.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   min - Smallest accepted value.
 *   max - Largest accepted value. Must be a safe integer.
 *
 * Returns:
 *   The integer.
 *
 * Errors:
 *   V2ValidationError - If missing, not an integer, or out of range.
 */
export function readSmallInteger(
  object: JsonObject,
  key: string,
  path: string,
  min: number,
  max: number,
): number {
  const value = object[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new V2ValidationError(join(path, key), `must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * Reads a JSON array and applies a reader to each element.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   maxItems - Longest accepted array.
 *   read - Reader for one element, given its value and path.
 *
 * Returns:
 *   The parsed elements, in order.
 *
 * Errors:
 *   V2ValidationError - If not an array, too long, or an element fails.
 */
export function readArray<T>(
  object: JsonObject,
  key: string,
  path: string,
  maxItems: number,
  read: (value: unknown, elementPath: string) => T,
): T[] {
  const fieldPath = join(path, key);
  const value = object[key];
  if (!Array.isArray(value)) {
    throw new V2ValidationError(fieldPath, "must be an array");
  }
  if (value.length > maxItems) {
    throw new V2ValidationError(fieldPath, `must have at most ${maxItems} items`);
  }
  return value.map((element, index) => read(element, join(fieldPath, index)));
}

/**
 * Decodes a base58 string to bytes.
 *
 * Inputs:
 *   value - Base58 text using the Solana alphabet.
 *
 * Returns:
 *   The decoded bytes. Leading `1` characters become leading zero bytes.
 *
 * Errors:
 *   V2ValidationError - If value is empty or contains a character outside the alphabet.
 */
export function decodeBase58(value: string): Uint8Array {
  if (value.length === 0) {
    throw new V2ValidationError("", "base58 value is empty");
  }
  let number = 0n;
  for (const character of value) {
    const digit = BASE58_INDEX.get(character);
    if (digit === undefined) {
      throw new V2ValidationError("", "is not valid base58");
    }
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) {
    bytes.push(Number(number & 0xffn));
    number >>= 8n;
  }
  for (const character of value) {
    if (character !== "1") {
      break;
    }
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/**
 * Encodes bytes as base58.
 *
 * Inputs:
 *   bytes - Raw bytes, such as a 32-byte public key.
 *
 * Returns:
 *   Base58 text. Leading zero bytes become leading `1` characters.
 *
 * Errors: None.
 */
export function encodeBase58(bytes: Uint8Array): string {
  let number = 0n;
  for (const byte of bytes) {
    number = (number << 8n) | BigInt(byte);
  }
  let text = "";
  while (number > 0n) {
    text = BASE58_ALPHABET[Number(number % 58n)] + text;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) {
      break;
    }
    text = "1" + text;
  }
  return text;
}

/**
 * Decodes base58 text that must decode to an exact byte length and must be
 * the canonical encoding of those bytes.
 *
 * Inputs:
 *   value - Untrusted text.
 *   length - Required byte length.
 *   path - Path used in errors.
 *
 * Returns:
 *   The decoded bytes.
 *
 * Errors:
 *   V2ValidationError - If value is not base58, has the wrong length, or is a
 *   non-canonical spelling of the same bytes.
 */
function decodeExactBase58(value: string, length: number, path: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase58(value);
  } catch {
    throw new V2ValidationError(path, "must be base58");
  }
  if (bytes.length !== length || encodeBase58(bytes) !== value) {
    throw new V2ValidationError(path, `must be base58 encoding of exactly ${length} bytes`);
  }
  return bytes;
}

/**
 * Parses a Solana account address. Off-curve addresses (program-derived
 * accounts, Solana Pay references) are valid account keys and are accepted;
 * signers are checked separately where a signature must verify.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The address, branded.
 *
 * Errors:
 *   V2ValidationError - If value is not a 32-byte canonical base58 string.
 */
export function parseSolanaAddress(value: unknown, path: string): SolanaAddress {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) {
    throw new V2ValidationError(path, "must be a base58 Solana address");
  }
  decodeExactBase58(value, 32, path);
  return value as SolanaAddress;
}

/**
 * Parses an ed25519 transaction or message signature.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The signature, branded.
 *
 * Errors:
 *   V2ValidationError - If value is not a 64-byte canonical base58 string.
 */
export function parseTransactionSignature(value: unknown, path: string): TransactionSignature {
  if (typeof value !== "string" || value.length < 64 || value.length > 88) {
    throw new V2ValidationError(path, "must be a base58 signature");
  }
  decodeExactBase58(value, 64, path);
  return value as TransactionSignature;
}

/**
 * Parses a lowercase RFC 9562 UUID.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The UUID, branded.
 *
 * Errors:
 *   V2ValidationError - If value is not a lowercase UUID string.
 */
export function parseUuid(value: unknown, path: string): Uuid {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new V2ValidationError(path, "must be a lowercase UUID");
  }
  return value as Uuid;
}

/**
 * Parses a client idempotency key from the `Idempotency-Key` header.
 *
 * Inputs:
 *   value - Header value, or undefined when absent.
 *
 * Returns:
 *   The key. 16 to 128 characters of `A-Z a-z 0-9 _ -`.
 *
 * Errors:
 *   V2ValidationError - If absent or malformed.
 */
export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new V2ValidationError(
      "headers.idempotency-key",
      "must be 16 to 128 characters of letters, digits, underscore or hyphen",
    );
  }
  return value;
}

/**
 * Parses an integer atomic amount carried as a canonical decimal string.
 *
 * Inputs:
 *   value - Untrusted value. JSON numbers are rejected: a float cannot carry
 *   a u64 exactly.
 *   path - Path used in errors.
 *   options.allowZero - Accept "0". Defaults to false.
 *
 * Returns:
 *   The amount as a branded string. Use atomicToBigInt for arithmetic.
 *
 * Errors:
 *   V2ValidationError - If not a string, not canonical (sign, fraction,
 *   exponent, leading zero, whitespace), zero when not allowed, or above u64.
 */
export function parseAtomicAmount(
  value: unknown,
  path: string,
  options: { allowZero?: boolean } = {},
): AtomicAmount {
  if (typeof value !== "string" || !ATOMIC_PATTERN.test(value) || value.length > 20) {
    throw new V2ValidationError(path, "must be a decimal integer string with no sign, fraction or leading zero");
  }
  const amount = BigInt(value);
  if (amount > U64_MAX) {
    throw new V2ValidationError(path, "exceeds the largest token amount (u64)");
  }
  if (amount === 0n && options.allowZero !== true) {
    throw new V2ValidationError(path, "must be greater than zero");
  }
  return value as AtomicAmount;
}

/**
 * Converts a parsed atomic amount to a bigint for exact arithmetic.
 *
 * Inputs:
 *   amount - A value returned by parseAtomicAmount or atomicFromBigInt.
 *
 * Returns:
 *   The same amount as a bigint.
 *
 * Errors: None.
 */
export function atomicToBigInt(amount: AtomicAmount): bigint {
  return BigInt(amount);
}

/**
 * Converts a bigint to an atomic amount string.
 *
 * Inputs:
 *   amount - Integer amount in a token's smallest unit.
 *
 * Returns:
 *   The canonical decimal string.
 *
 * Errors:
 *   V2ValidationError - If amount is negative or above u64.
 */
export function atomicFromBigInt(amount: bigint): AtomicAmount {
  if (amount < 0n || amount > U64_MAX) {
    throw new V2ValidationError("amount", "must be from 0 to u64 max");
  }
  return amount.toString(10) as AtomicAmount;
}

/**
 * Formats an atomic amount as the decimal display amount used by Solana Pay
 * URLs: no exponent, no trailing fractional zeros, a leading `0` before the
 * point when the amount is below one.
 *
 * Inputs:
 *   amount - Atomic amount.
 *   decimals - Mint decimals, 0 to 18.
 *
 * Returns:
 *   For 1_500_000 with 6 decimals, "1.5". For 1_000_000, "1".
 *
 * Errors:
 *   V2ValidationError - If decimals is out of range.
 */
export function atomicToDecimal(amount: AtomicAmount, decimals: number): string {
  assertDecimals(decimals);
  const digits = amount.padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return fraction.length === 0 ? whole : `${whole}.${fraction}`;
}

/**
 * Parses a decimal display amount, as found in a Solana Pay URL, into an
 * atomic amount without any floating-point step.
 *
 * Inputs:
 *   value - Decimal text such as "12.5". Exponents, signs, a bare leading
 *   point and more fractional digits than the mint supports are rejected.
 *   decimals - Mint decimals, 0 to 18.
 *   path - Path used in errors.
 *
 * Returns:
 *   The atomic amount. Zero is rejected.
 *
 * Errors:
 *   V2ValidationError - If the text is malformed, too precise, zero, or above u64.
 */
export function decimalToAtomic(value: string, decimals: number, path: string): AtomicAmount {
  assertDecimals(decimals);
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (match === null) {
    throw new V2ValidationError(path, "must be a plain decimal number");
  }
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    throw new V2ValidationError(path, `must have at most ${decimals} decimal places`);
  }
  const atomic = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (atomic === 0n) {
    throw new V2ValidationError(path, "must be greater than zero");
  }
  if (atomic > U64_MAX) {
    throw new V2ValidationError(path, "exceeds the largest token amount (u64)");
  }
  return atomic.toString(10) as AtomicAmount;
}

/**
 * Rejects a mint decimals value outside what SPL tokens use.
 *
 * Inputs:
 *   decimals - Mint decimals.
 *
 * Returns: nothing.
 *
 * Errors:
 *   V2ValidationError - If decimals is not an integer from 0 to 18.
 */
function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new V2ValidationError("decimals", "must be an integer from 0 to 18");
  }
}

/**
 * Parses a UTC timestamp in the single format the v2 API emits.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The timestamp, branded.
 *
 * Errors:
 *   V2ValidationError - If not `YYYY-MM-DDTHH:MM:SS.sssZ` or not a real instant.
 */
export function parseIsoTimestamp(value: unknown, path: string): IsoTimestamp {
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value)) {
    throw new V2ValidationError(path, "must be a UTC timestamp like 2026-12-12T10:00:00.000Z");
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new V2ValidationError(path, "is not a real instant");
  }
  return value as IsoTimestamp;
}

/**
 * Formats an instant in the v2 timestamp format.
 *
 * Inputs:
 *   date - Instant to format.
 *
 * Returns:
 *   `YYYY-MM-DDTHH:MM:SS.sssZ`.
 *
 * Errors: None.
 */
export function toIsoTimestamp(date: Date): IsoTimestamp {
  return date.toISOString() as IsoTimestamp;
}

// ---------------------------------------------------------------------------
// Response readers
// ---------------------------------------------------------------------------
//
// Request bodies are strict: an unknown field is an error. Responses are
// forward-compatible: the server may add fields, so response readers ignore
// keys they do not know while still checking every key they do. In responses
// every documented field is always present; `null` means "not applicable" or
// "not known yet", never "omitted".

/**
 * Accepts a plain JSON object from a response, ignoring unknown keys.
 *
 * Inputs:
 *   value - Untrusted parsed JSON.
 *   path - JSON path used in errors.
 *
 * Returns:
 *   The value, typed as an object.
 *
 * Errors:
 *   V2ValidationError - If value is not a plain object.
 */
export function readResponseObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new V2ValidationError(path, "must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new V2ValidationError(path, "must be a plain object");
  }
  return value as JsonObject;
}

/**
 * Reads a response field that must be present and may be null.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   read - Reader applied when the value is not null.
 *
 * Returns:
 *   The reader's result, or null when the value is null.
 *
 * Errors:
 *   V2ValidationError - If the key is missing, or the reader rejects the value.
 */
export function readNullable<T>(object: JsonObject, key: string, path: string, read: (value: unknown, fieldPath: string) => T): T | null {
  if (!(key in object) || object[key] === undefined) {
    throw new V2ValidationError(join(path, key), "is required (null is allowed, omission is not)");
  }
  const value = object[key];
  return value === null ? null : read(value, join(path, key));
}

/**
 * Reads a required response field with a value parser.
 *
 * Inputs:
 *   object - Object being read.
 *   key - Field name.
 *   path - Path of the object.
 *   read - Parser for the value.
 *
 * Returns:
 *   The parsed value.
 *
 * Errors:
 *   V2ValidationError - If missing or null, or the parser rejects the value.
 */
export function readField<T>(object: JsonObject, key: string, path: string, read: (value: unknown, fieldPath: string) => T): T {
  const fieldPath = join(path, key);
  if (!(key in object) || object[key] === undefined || object[key] === null) {
    throw new V2ValidationError(fieldPath, "is required");
  }
  return read(object[key], fieldPath);
}

/**
 * Reads a required JSON array of values in a response.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   maxItems - Longest accepted array.
 *   read - Reader for one element.
 *
 * Returns:
 *   The parsed elements.
 *
 * Errors:
 *   V2ValidationError - If not an array, too long, or an element fails.
 */
export function readResponseArray<T>(value: unknown, path: string, maxItems: number, read: (value: unknown, elementPath: string) => T): T[] {
  if (!Array.isArray(value)) {
    throw new V2ValidationError(path, "must be an array");
  }
  if (value.length > maxItems) {
    throw new V2ValidationError(path, `must have at most ${maxItems} items`);
  }
  return value.map((element, index) => read(element, join(path, index)));
}

/**
 * Parses a string value with a length limit, for response fields.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   maxLength - Longest accepted length.
 *
 * Returns:
 *   The string.
 *
 * Errors:
 *   V2ValidationError - If not a string within the limit, or holding control characters.
 */
export function parseText(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new V2ValidationError(path, `must be a string of at most ${maxLength} characters`);
  }
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) {
    throw new V2ValidationError(path, "must not contain control or bidirectional characters");
  }
  return value;
}

/**
 * Parses a value that must be one of a fixed set of strings.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   values - Accepted values.
 *
 * Returns:
 *   The value.
 *
 * Errors:
 *   V2ValidationError - If not one of values.
 */
export function parseEnumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new V2ValidationError(path, `must be one of ${values.join(", ")}`);
  }
  return value as T;
}

/**
 * Parses a JSON boolean value.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The boolean.
 *
 * Errors:
 *   V2ValidationError - If not true or false.
 */
export function parseBooleanValue(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new V2ValidationError(path, "must be true or false");
  }
  return value;
}

/**
 * Parses a non-negative safe JSON integer value, such as a version.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   min - Smallest accepted value.
 *
 * Returns:
 *   The integer.
 *
 * Errors:
 *   V2ValidationError - If not a safe integer at least min.
 */
export function parseIntegerValue(value: unknown, path: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new V2ValidationError(path, `must be an integer of at least ${min}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Exact decimals and signed integers
// ---------------------------------------------------------------------------

/** Canonical decimal string, such as a market price: `0.999884`, `134.27`. */
export type DecimalString = string & { readonly __brand: "DecimalString" };
/** Canonical signed base-10 integer string, used for cost differences. */
export type SignedIntegerString = string & { readonly __brand: "SignedIntegerString" };

const DECIMAL_PATTERN = /^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/;
const SIGNED_INTEGER_PATTERN = /^(0|-?[1-9][0-9]*)$/;

/**
 * Parses a canonical non-negative decimal string: no sign, exponent,
 * leading zero or trailing fractional zero.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *   maxFractionDigits - Most fractional digits accepted. Defaults to 18.
 *
 * Returns:
 *   The decimal, branded.
 *
 * Errors:
 *   V2ValidationError - If not canonical or too precise.
 */
export function parseDecimalString(value: unknown, path: string, maxFractionDigits = 18): DecimalString {
  if (typeof value !== "string" || value.length > 64 || !DECIMAL_PATTERN.test(value)) {
    throw new V2ValidationError(path, "must be a canonical decimal string such as 0.999884");
  }
  const fraction = value.split(".")[1] ?? "";
  if (fraction.length > maxFractionDigits) {
    throw new V2ValidationError(path, `must have at most ${maxFractionDigits} decimal places`);
  }
  return value as DecimalString;
}

/**
 * Parses a canonical signed integer string, as used for cost differences.
 *
 * Inputs:
 *   value - Untrusted value.
 *   path - Path used in errors.
 *
 * Returns:
 *   The integer string, branded.
 *
 * Errors:
 *   V2ValidationError - If not canonical (no plus sign, no leading zero, no "-0").
 */
export function parseSignedInteger(value: unknown, path: string): SignedIntegerString {
  if (typeof value !== "string" || value.length > 40 || !SIGNED_INTEGER_PATTERN.test(value)) {
    throw new V2ValidationError(path, "must be a canonical signed integer string");
  }
  return value as SignedIntegerString;
}

/**
 * Formats a bigint as a canonical signed integer string.
 *
 * Inputs:
 *   value - Any integer.
 *
 * Returns:
 *   Its base-10 text.
 *
 * Errors: None.
 */
export function signedFromBigInt(value: bigint): SignedIntegerString {
  return value.toString(10) as SignedIntegerString;
}
