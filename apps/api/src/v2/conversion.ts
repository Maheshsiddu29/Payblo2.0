import { CLUSTER_PROFILES, checkSwapBuildResponse } from "@payblo/shared/v2";
import type { V2Context } from "./context.ts";
import { V2Error } from "./context.ts";
import { associatedTokenAccount } from "./intents.ts";
import { consistentSimulation } from "./snapshot.ts";
import {
  type ConversionMessageFacts,
  type JupiterInstruction,
  TOKEN_ACCOUNT_RENT_LAMPORTS,
  TOKEN_ACCOUNT_SPACE,
  WSOL_MINT,
  analyseConversionMessage,
  buildConversionTransaction,
} from "./solana/conversion-tx.ts";

/**
 * Atomic SOL-to-USDC funding through Jupiter's exact-input build API.
 *
 * Off unless `ctx.conversion.enabled` (V2_CONVERSION=enabled). Jupiter routes
 * mainnet liquidity only: on devnet the provider finds no route and the option
 * stays unavailable. Executable conversion stays disabled until an authorised
 * mainnet qualification has passed.
 */

/** The parts of a Jupiter /swap/v2/build response Payblo uses. */
export type JupiterBuild = {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string | null;
  routeLabels: string[];
  contextSlot: string;
  computeBudgetInstructions: JupiterInstruction[];
  setupInstructions: JupiterInstruction[];
  swapInstruction: JupiterInstruction;
  cleanupInstruction: JupiterInstruction | null;
  otherInstructions: JupiterInstruction[];
  lookupTables: Record<string, string[]>;
};

/** The routing provider. Tests replace it. */
export interface JupiterPort {
  build(params: { inputMint: string; outputMint: string; amount: bigint; taker: string; slippageBps: number }): Promise<JupiterBuild>;
}

export type ConversionConfig = {
  enabled: boolean;
  maxSlippageBps: number;
  /** Upper bound on the compute-unit price Payblo accepts from the provider. */
  maxComputeUnitPriceMicroLamports: bigint;
  /** Compute-unit limit used when measuring a composed transaction. */
  measureComputeUnitLimit: number;
};

export const DEFAULT_CONVERSION_CONFIG: ConversionConfig = {
  enabled: false, maxSlippageBps: 50, maxComputeUnitPriceMicroLamports: 200_000n, measureComputeUnitLimit: 1_400_000,
};

/**
 * Creates the Jupiter client.
 *
 * Inputs:
 *   apiKey - Optional free-tier key (x-api-key); keyless otherwise.
 *   transport - fetch.
 *
 * Returns:
 *   The port.
 *
 * Errors: None (calls throw V2Error PROVIDER_UNAVAILABLE).
 */
export function createJupiterPort(apiKey: string | null, transport: typeof fetch = fetch): JupiterPort {
  return {
    async build(params) {
      const url = new URL("https://api.jup.ag/swap/v2/build");
      url.searchParams.set("inputMint", params.inputMint);
      url.searchParams.set("outputMint", params.outputMint);
      url.searchParams.set("amount", params.amount.toString());
      url.searchParams.set("taker", params.taker);
      url.searchParams.set("slippageBps", String(params.slippageBps));
      let response: Response;
      try {
        response = await transport(url, { headers: apiKey === null ? {} : { "x-api-key": apiKey }, redirect: "error", signal: AbortSignal.timeout(10_000) });
      } catch {
        throw new V2Error("PROVIDER_UNAVAILABLE", "The conversion provider did not answer.");
      }
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || body === null) throw new V2Error("PROVIDER_UNAVAILABLE", "The conversion provider found no usable route.");
      return parseJupiterBuild(body);
    },
  };
}

/**
 * Narrows a Jupiter build response.
 *
 * Inputs:
 *   body - Response JSON.
 *
 * Returns:
 *   The build.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE - Malformed response.
 */
export function parseJupiterBuild(body: Record<string, unknown>): JupiterBuild {
  const ix = (value: unknown): JupiterInstruction => {
    const o = value as JupiterInstruction;
    if (typeof o?.programId !== "string" || typeof o.data !== "string" || !Array.isArray(o.accounts)) throw new V2Error("PROVIDER_UNAVAILABLE", "Malformed provider instruction.");
    return o;
  };
  const list = (value: unknown) => (Array.isArray(value) ? value.map(ix) : []);
  const tables = (body.addressesByLookupTableAddress ?? {}) as Record<string, unknown>;
  const lookupTables: Record<string, string[]> = {};
  for (const [table, addresses] of Object.entries(tables)) {
    if (!Array.isArray(addresses) || addresses.some((a) => typeof a !== "string")) throw new V2Error("PROVIDER_UNAVAILABLE", "Malformed lookup table.");
    lookupTables[table] = addresses as string[];
  }
  if (typeof body.inAmount !== "string" || typeof body.outAmount !== "string" || typeof body.otherAmountThreshold !== "string" || body.swapInstruction == null) {
    throw new V2Error("PROVIDER_UNAVAILABLE", "Malformed provider build.");
  }
  return {
    inputMint: String(body.inputMint), outputMint: String(body.outputMint), inAmount: body.inAmount, outAmount: body.outAmount,
    otherAmountThreshold: body.otherAmountThreshold, swapMode: String(body.swapMode), slippageBps: Number(body.slippageBps),
    priceImpactPct: typeof body.priceImpactPct === "string" ? body.priceImpactPct : null,
    routeLabels: Array.isArray(body.routePlan) ? body.routePlan.map((s) => String((s as { swapInfo?: { label?: unknown } }).swapInfo?.label ?? "")) : [],
    contextSlot: String(body.contextSlot ?? "0"),
    computeBudgetInstructions: list(body.computeBudgetInstructions), setupInstructions: list(body.setupInstructions), swapInstruction: ix(body.swapInstruction),
    cleanupInstruction: body.cleanupInstruction == null ? null : ix(body.cleanupInstruction), otherInstructions: list(body.otherInstructions), lookupTables,
  };
}

/** The customer accounts a conversion touches. */
export type ConversionAccounts = { customer: string; customerUsdcAccount: string; wsolAccount: string; usdcMint: string };

/**
 * Derives the customer's USDC and wrapped-SOL accounts.
 *
 * Inputs:
 *   cluster - Cluster.
 *   customer - Customer wallet.
 *
 * Returns:
 *   The accounts.
 *
 * Errors: None.
 */
export async function conversionAccounts(cluster: keyof typeof CLUSTER_PROFILES, customer: string): Promise<ConversionAccounts> {
  const usdcMint = CLUSTER_PROFILES[cluster].settlementAssets[0]!.mint;
  return { customer, usdcMint, customerUsdcAccount: await associatedTokenAccount(customer, usdcMint), wsolAccount: await associatedTokenAccount(customer, WSOL_MINT) };
}

/**
 * Finds the exact SOL input whose guaranteed minimum output covers the payment.
 *
 * Inputs:
 *   ctx - Context with the Jupiter port.
 *   accounts - Customer accounts.
 *   payment - Settlement amount in USDC atomic units.
 *
 * Returns:
 *   The build whose otherAmountThreshold is at least the payment.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE - No qualifying build within four attempts.
 */
export async function sizeConversion(ctx: V2Context, accounts: ConversionAccounts, payment: bigint, slippageBps: number): Promise<JupiterBuild> {
  const jupiter = ctx.jupiter!;
  const request = (amount: bigint) => jupiter.build({ inputMint: WSOL_MINT, outputMint: accounts.usdcMint, amount, taker: accounts.customer, slippageBps });
  const probeAmount = 50_000_000n;
  const probe = await request(probeAmount);
  const probeMinimum = BigInt(probe.otherAmountThreshold);
  if (probeMinimum <= 0n) throw new V2Error("PROVIDER_UNAVAILABLE", "The conversion provider returned no output.");
  let amount = (payment * probeAmount * 1_003n) / (probeMinimum * 1_000n) + 1n;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const build = await request(amount);
    if (BigInt(build.inAmount) === amount && BigInt(build.otherAmountThreshold) >= payment) {
      checkSwapBuildResponse({ ...build, swapMode: build.swapMode }, { inputMint: WSOL_MINT, outputMint: accounts.usdcMint, inAmountAtomic: amount.toString() as never,
        paymentAmountAtomic: payment.toString() as never });
      return build;
    }
    amount = (amount * 1_005n) / 1_000n + 1n;
  }
  throw new V2Error("PROVIDER_UNAVAILABLE", "No conversion route covers this payment right now.");
}

/**
 * Composes and strictly re-analyses the conversion transaction. When the
 * customer already has a wrapped-SOL account, Jupiter's create and close of it
 * are dropped, so that account is neither created nor closed.
 *
 * Inputs:
 *   build - The provider build.
 *   input - Accounts, recipient, payment, references, whether the wrapped-SOL account exists, lifetime and compute budget.
 *
 * Returns:
 *   The built transaction, its facts and the lookup tables it uses.
 *
 * Errors:
 *   V2Error QUOTE_UNAVAILABLE - The provider's instructions fall outside the qualified shape, or the message is too large.
 */
export function composeConversion(build: JupiterBuild, input: {
  accounts: ConversionAccounts; recipientTokenAccount: string; payment: bigint; references: string[]; wsolExists: boolean;
  blockhash: string; lastValidBlockHeight: bigint; computeUnitLimit: number; computeUnitPriceMicroLamports: bigint;
}): { built: ReturnType<typeof buildConversionTransaction>; facts: ConversionMessageFacts; lookupTables: Record<string, string[]> } {
  if (build.otherInstructions.length > 0) throw new V2Error("QUOTE_UNAVAILABLE", "The conversion route needs instructions Payblo does not allow.");
  const setup = build.setupInstructions.filter((ix) => !(input.wsolExists && ix.programId === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" &&
    ix.accounts[1]?.pubkey === input.accounts.wsolAccount));
  let built;
  let facts;
  try {
    built = buildConversionTransaction({
      customer: input.accounts.customer, customerUsdcAccount: input.accounts.customerUsdcAccount, wsolAccount: input.accounts.wsolAccount,
      recipientTokenAccount: input.recipientTokenAccount, usdcMint: input.accounts.usdcMint, payment: input.payment, references: input.references,
      setupInstructions: setup, swapInstruction: build.swapInstruction, cleanupInstruction: build.cleanupInstruction, includeCleanup: !input.wsolExists,
      lookupTables: build.lookupTables, blockhash: input.blockhash, lastValidBlockHeight: input.lastValidBlockHeight,
      computeUnitLimit: input.computeUnitLimit, computeUnitPriceMicroLamports: input.computeUnitPriceMicroLamports,
    });
    facts = analyseConversionMessage(built.messageBytes, build.lookupTables, input.accounts);
  } catch (error) {
    if (error instanceof V2Error) throw error;
    throw new V2Error("QUOTE_UNAVAILABLE", "The conversion route falls outside what Payblo verifies.");
  }
  if (built.unsignedWire.length > 1232) throw new V2Error("QUOTE_UNAVAILABLE", "The conversion transaction would be too large.");
  if (facts.swap.inAmount !== BigInt(build.inAmount) || facts.swap.minimumOutput < input.payment ||
      facts.transfer.amount !== input.payment || facts.transfer.destination !== input.recipientTokenAccount ||
      facts.transfer.source !== input.accounts.customerUsdcAccount || facts.transfer.authority !== input.accounts.customer ||
      facts.transfer.mint !== input.accounts.usdcMint || facts.transfer.decimals !== 6 ||
      !input.references.every((r) => facts.transfer.references.includes(r)) || facts.createsWsolAccount === input.wsolExists) {
    throw new V2Error("QUOTE_UNAVAILABLE", "The conversion terms in the transaction differ from the quote.");
  }
  return { built, facts, lookupTables: build.lookupTables };
}

/** What a simulation of a composed conversion must show. */
export type ConversionSimulationResult = {
  ok: boolean;
  reason: string | null;
  unitsConsumed: number;
  swapOutput: bigint;
  surplus: bigint;
  lamportDelta: bigint;
};

/**
 * Checks a conversion simulation against one consistent snapshot.
 *
 * Inputs:
 *   snapshot - Balances before and the simulation, all at one slot.
 *   expected - Accounts, recipient, payment, minimum output, exact input, fee and rent bounds, and whether the wrapped-SOL account existed.
 *
 * Returns:
 *   The verdict and the measured figures.
 *
 * Errors: None.
 */
export function checkConversionSimulation(
  snapshot: { tokens: Map<string, { exists: boolean; amount: bigint }>; lamports: Map<string, bigint>;
    simulation: { err: unknown | null; unitsConsumed: number; tokenAmounts: Map<string, bigint | null>; lamports: Map<string, bigint> } },
  expected: { accounts: ConversionAccounts; recipientTokenAccount: string; payment: bigint; minimumOutput: bigint; inAmount: bigint;
    maxFeeLamports: bigint; maxRentLamports: bigint; wsolExists: boolean },
): ConversionSimulationResult {
  const { simulation } = snapshot;
  const before = (account: string) => snapshot.tokens.get(account)?.exists === true ? snapshot.tokens.get(account)!.amount : 0n;
  const after = (account: string) => simulation.tokenAmounts.get(account) ?? null;
  const fail = (reason: string): ConversionSimulationResult => ({ ok: false, reason, unitsConsumed: simulation.unitsConsumed, swapOutput: 0n, surplus: 0n, lamportDelta: 0n });
  if (simulation.err !== null) return fail("SIMULATION_FAILED");
  const recipientAfter = after(expected.recipientTokenAccount);
  const customerAfter = after(expected.accounts.customerUsdcAccount);
  if (recipientAfter === null || customerAfter === null) return fail("ACCOUNT_MISSING_AFTER");
  if (recipientAfter - before(expected.recipientTokenAccount) !== expected.payment) return fail("RECIPIENT_AMOUNT");
  const surplus = customerAfter - before(expected.accounts.customerUsdcAccount);
  const swapOutput = surplus + expected.payment;
  if (surplus < 0n || swapOutput < expected.minimumOutput) return fail("BELOW_MINIMUM_OUTPUT");
  const wsolAfter = after(expected.accounts.wsolAccount);
  if (expected.wsolExists) {
    if (wsolAfter === null || wsolAfter !== before(expected.accounts.wsolAccount)) return fail("WRAPPED_SOL_ACCOUNT_CHANGED");
  } else if (wsolAfter !== null) {
    return fail("TEMPORARY_WRAPPED_SOL_ACCOUNT_LEFT_OPEN");
  }
  const lamportsBefore = snapshot.lamports.get(expected.accounts.customer) ?? 0n;
  const lamportsAfter = simulation.lamports.get(expected.accounts.customer) ?? 0n;
  const lamportDelta = lamportsAfter - lamportsBefore;
  if (-lamportDelta > expected.inAmount + expected.maxFeeLamports + expected.maxRentLamports) return fail("SOL_DEBIT_ABOVE_BOUND");
  return { ok: true, reason: null, unitsConsumed: simulation.unitsConsumed, swapOutput, surplus, lamportDelta };
}

/** Rent the customer may pay: a new USDC account (kept) and a temporary wrapped-SOL account (refunded in the same transaction). */
export function conversionRent(usdcAccountExists: boolean, wsolExists: boolean, tokenAccountRent: bigint): { nonRecoverable: bigint; recoverable: bigint } {
  return { nonRecoverable: usdcAccountExists ? 0n : tokenAccountRent, recoverable: wsolExists ? 0n : tokenAccountRent };
}

/**
 * Proves the minimum output is enforced on chain for this route: the same
 * transaction with the quoted output doubled must fail in simulation.
 *
 * Inputs:
 *   ctx - Context.
 *   build - The build.
 *   compose - Composer for a modified build.
 *
 * Returns:
 *   True when the doubled-quote simulation failed.
 *
 * Errors: RpcUnavailableError.
 */
export async function minimumEnforcedOnChain(ctx: V2Context, build: JupiterBuild, compose: (b: JupiterBuild) => Uint8Array): Promise<boolean> {
  const data = Buffer.from(build.swapInstruction.data, "base64");
  data.writeBigUInt64LE(data.readBigUInt64LE(16) * 2n, 16);
  const tampered = { ...build, swapInstruction: { ...build.swapInstruction, data: data.toString("base64") } };
  const simulation = await ctx.rpc.simulate(compose(tampered), { sigVerify: false, tokenAccounts: [], lamportAccounts: [] });
  return simulation.err !== null;
}

/** A conversion option ready to store: its terms, fee figures and the provider data preparation reuses. */
export type ConversionQuotePlan = {
  build: JupiterBuild;
  inAmount: bigint;
  expectedOutput: bigint;
  minimumOutput: bigint;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  signatureFeeLamports: bigint;
  priorityFeeLamports: bigint;
  rent: { nonRecoverable: bigint; recoverable: bigint };
  wsolExists: boolean;
  usdcAccountExists: boolean;
  measured: ConversionSimulationResult;
  bytes: number;
  /** When the executable quote (provider build) was obtained: price protection bounds its age. */
  fetchedAt?: Date;
};

/**
 * Plans a conversion option: sizes the input, composes and analyses the
 * transaction, measures it in simulation against one chain state, and proves
 * the minimum output is enforced on chain.
 *
 * Inputs:
 *   ctx - Context with Jupiter and the conversion policy.
 *   intent - Payer, recipient token account, amount, reference and external references.
 *
 * Returns:
 *   The plan.
 *
 * Errors:
 *   V2Error PROVIDER_UNAVAILABLE or QUOTE_UNAVAILABLE - No qualifying route; RpcUnavailableError.
 */
export async function planConversion(ctx: V2Context, intent: {
  cluster: string; payer_wallet: string; recipient_token_account: string; amount_atomic: string; reference: string; external_references: string[];
  funding_preferences: { maxSlippageBps: number };
}): Promise<ConversionQuotePlan> {
  const policy = ctx.conversion!;
  const payment = BigInt(intent.amount_atomic);
  const accounts = await conversionAccounts(intent.cluster as never, intent.payer_wallet);
  // The tighter of the customer's limit and Payblo's policy.
  const build = await sizeConversion(ctx, accounts, payment, Math.min(policy.maxSlippageBps, intent.funding_preferences.maxSlippageBps));
  const fetchedAt = ctx.now();
  const [usdcAccount, wsolAccount, blockhash] = await Promise.all([
    ctx.rpc.getTokenAccount(accounts.customerUsdcAccount), ctx.rpc.getTokenAccount(accounts.wsolAccount), ctx.rpc.getLatestBlockhash(),
  ]);
  const wsolExists = wsolAccount.exists;
  const providerPrice = build.computeBudgetInstructions.map((ix) => Buffer.from(ix.data, "base64")).find((d) => d[0] === 3 && d.length >= 9)?.readBigUInt64LE(1) ?? 0n;
  const price = providerPrice < policy.maxComputeUnitPriceMicroLamports ? providerPrice : policy.maxComputeUnitPriceMicroLamports;
  const references = [intent.reference, ...intent.external_references];
  const compose = (b: JupiterBuild, limit: number) => composeConversion(b, {
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, references, wsolExists,
    blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight, computeUnitLimit: limit, computeUnitPriceMicroLamports: price,
  });
  // The cluster's live rent, not a remembered figure: it changed on mainnet and devnet (754,475 lamports on 2026-12-14).
  const rent = conversionRent(usdcAccount.exists, wsolExists, await ctx.rpc.getRentExemption(TOKEN_ACCOUNT_SPACE));
  // Refuse before simulating when the wallet cannot cover the input, the most the fee can be and every rent.
  const lamports = (await ctx.rpc.getLamports(accounts.customer)).lamports;
  const upperBound = BigInt(build.inAmount) + 5_000n + (BigInt(policy.measureComputeUnitLimit) * price + 999_999n) / 1_000_000n + rent.nonRecoverable + rent.recoverable;
  if (lamports < upperBound) {
    throw new V2Error("INSUFFICIENT_FUNDS", "Your SOL balance is below what this payment needs.", {
      kind: "INSUFFICIENT_FUNDS", observedSlot: "0" as never,
      shortfalls: [{ balance: "LAMPORTS", mint: null, symbol: "SOL", decimals: 9, requiredAtomic: upperBound.toString() as never,
        availableAtomic: lamports.toString() as never, shortfallAtomic: (upperBound - lamports).toString() as never }],
    });
  }
  const measuring = compose(build, policy.measureComputeUnitLimit);
  const snapshot = await consistentSimulation(ctx, measuring.built.unsignedWire, {
    sigVerify: false, tokenAccounts: [accounts.customerUsdcAccount, intent.recipient_token_account, accounts.wsolAccount], lamportAccounts: [accounts.customer],
  });
  const feeBound = (limit: number) => 5_000n + (BigInt(limit) * price + 999_999n) / 1_000_000n;
  const measured = checkConversionSimulation(snapshot, {
    accounts, recipientTokenAccount: intent.recipient_token_account, payment, minimumOutput: measuring.facts.swap.minimumOutput,
    inAmount: measuring.facts.swap.inAmount, maxFeeLamports: feeBound(policy.measureComputeUnitLimit), maxRentLamports: rent.nonRecoverable, wsolExists,
  });
  if (!measured.ok) throw new V2Error("QUOTE_UNAVAILABLE", `The conversion did not pass simulation (${measured.reason}).`);
  const limit = Math.min(policy.measureComputeUnitLimit, Math.ceil(measured.unitsConsumed * 1.2));
  const final = compose(build, limit);
  if (!(await minimumEnforcedOnChain(ctx, build, (b) => compose(b, limit).built.unsignedWire))) {
    throw new V2Error("QUOTE_UNAVAILABLE", "The route's minimum output could not be shown to be enforced on chain.");
  }
  return {
    build, inAmount: final.facts.swap.inAmount, expectedOutput: BigInt(build.outAmount), minimumOutput: final.facts.swap.minimumOutput,
    computeUnitLimit: limit, computeUnitPriceMicroLamports: price, signatureFeeLamports: 5_000n,
    priorityFeeLamports: (BigInt(limit) * price + 999_999n) / 1_000_000n, rent, wsolExists, usdcAccountExists: usdcAccount.exists, measured,
    bytes: final.built.unsignedWire.length, fetchedAt,
  };
}
