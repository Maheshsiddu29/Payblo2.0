import { randomBytes } from "node:crypto";
import { encodeBase58 } from "@payblo/shared/v2";
import { analysePaymentMessage, decodeWireTransaction, transactionSignatureOf, verifyMessageSignature } from "../../src/v2/solana/payment-tx.ts";
import { TOKEN_ACCOUNT_RENT_LAMPORTS, WSOL_MINT, analyseConversionMessage } from "../../src/v2/solana/conversion-tx.ts";
import { conversionAccounts } from "../../src/v2/conversion.ts";
import { COLLATERAL_ROUNDING_LAMPORTS, MIN_I128, analyseLendMessage, analyseRepayMessage } from "../../src/v2/lending.ts";
import { PaymentTransactionShapeError } from "../../src/v2/solana/payment-tx.ts";
import { getCompiledTransactionMessageDecoder } from "@solana/kit";
import {
  type Commitment,
  type LandedTransaction,
  type SignatureStatus,
  type SimulationResult,
  type SolanaRpcPort,
  type TokenAccountRead,
  RpcUnavailableError,
  staticKeysOf,
} from "../../src/v2/solana/rpc.ts";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

type Token = { owner: string; mint: string; amount: bigint };
type Recorded = {
  wire: Uint8Array;
  slot: bigint;
  err: unknown | null;
  fee: bigint;
  commitment: "confirmed" | "finalized";
  balances: LandedTransaction["tokenBalances"];
  keys: string[];
  /** Fixed block time; absent: the ledger's current blockTimeSec at read time (as before). */
  blockTime?: number;
};

/**
 * An in-memory Solana ledger with the payment engine's RPC interface. It
 * verifies ed25519 signatures, enforces blockhash validity by block height,
 * applies SPL TransferChecked to token balances, charges fees, and separates
 * confirmed from finalized commitment. Tests drive time, landing, failure,
 * rollback and finality explicitly. It is test infrastructure only.
 */
export class FakeLedger implements SolanaRpcPort {
  readonly label: string;
  genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  confirmedHeight = 1_000n;
  finalizedHeight = 968n;
  slot = 5_000n;
  /** Block time reported for landed transactions, in Unix seconds. */
  blockTimeSec = 1_765_000_000;
  readonly tokens = new Map<string, Token>();
  readonly lamports = new Map<string, bigint>();
  readonly blockhashes = new Map<string, bigint>();
  readonly transactions = new Map<string, Recorded>();
  /**
   * accept: queue; throw: RPC error before the bytes reach the node; land: land at confirmed immediately;
   * acceptThenTimeout: the node takes the bytes (queued) but the answer is lost (an ambiguous broadcast).
   */
  sendMode: "accept" | "throw" | "land" | "acceptThenTimeout" = "land";
  /** When set, the next landing fails with an execution error. */
  failNextLanding = false;
  readonly sent: string[] = [];
  /** Every signature-list request, with its options, across endpoints sharing this view. */
  /** Size of every batched status request, across endpoints sharing this view. */
  readonly statusBatches: number[] = [];
  readonly listCalls: { account: string; limit?: number; before?: string; until?: string; withContextSlot?: boolean }[] = [];
  readonly queued = new Map<string, Uint8Array>();
  /**
   * Fault injection: runs once, just before the next simulation of bytes that carry a signature (a submission's
   * pre-sponsorship simulation: the customer's authorization, the fee payer's signature withheld), so a test can
   * change the chain at an exact point between a submission's balance reads and its simulation.
   */
  beforeSignedSimulation: (() => Promise<void>) | null = null;
  /** Lookup tables the chain knows, by address. */
  readonly lookupTables = new Map<string, string[]>();
  /** Market for the fake swap program: USDC out = SOL in × num / den, independent of the quoted amount in the instruction. */
  swapRate = { num: 57n, den: 1_000n };
  /** When true the fake swap program ignores the minimum output (a route without on-chain enforcement). */
  swapIgnoresMinimum = false;
  /** Jupiter Lend vault 1 positions by owner (one per owner here), changed only by landed transactions. */
  readonly lendPositions = new Map<string, { id: number; supply: bigint; borrow: bigint }>();
  /** Lamports the customer pays to open a position (position, NFT and related accounts; live: about 13.7M with fees). */
  lendOpeningLamports = 13_600_000n;
  lendNextPositionId = 11_447;
  /** Interest accrued on every open position before the next repayment, in USDC atomic. */
  lendAccruedInterest = 0n;
  /** The same, for the next simulation of bytes with no signature at all (preparation). */
  beforeUnsignedSimulation: (() => Promise<void>) | null = null;
  /**
   * Every byte string any endpoint sharing this view received, in order, and whether it could have executed
   * (its fee payer's signature present and valid). The D1 invariant is checked against this log.
   */
  readonly exposures: { method: "simulateTransaction" | "sendTransaction"; endpoint: string; executable: boolean; wire: Uint8Array }[] = [];
  /** Called at the moment executable bytes reach an endpoint, before the endpoint acts on them. */
  onExecutableExposure: ((wire: Uint8Array) => Promise<void>) | null = null;
  /** Fault injection for simulateTransaction: a classified RPC failure thrown before the simulation runs, per call. */
  simulateFailures: RpcUnavailableError[] = [];
  /** Emulates the node's standard preflight on sendTransaction (signature check and simulation). */
  preflight = true;
  /** Shared state when several ledgers stand for several endpoints of one chain. */
  private readonly view: FakeLedger;

  constructor(label = "fake-1", shared?: FakeLedger) {
    this.label = label;
    this.view = shared ?? this;
  }

  /** A second endpoint reading the same chain. */
  endpoint(label: string): FakeLedger {
    return new FakeLedger(label, this.view);
  }

  setToken(account: string, owner: string, mint: string, amount: bigint): void {
    this.view.tokens.set(account, { owner, mint, amount });
  }

  setLamports(account: string, lamports: bigint): void {
    this.view.lamports.set(account, lamports);
  }

  /** Advances both block heights. */
  advance(blocks: bigint): void {
    this.view.confirmedHeight += blocks;
    this.view.finalizedHeight += blocks;
    this.view.slot += blocks;
  }

  async getGenesisHash(): Promise<string> {
    return this.view.genesis;
  }

  async getLatestBlockhash() {
    const blockhash = encodeBase58(randomBytes(32));
    const lastValidBlockHeight = this.view.confirmedHeight + 150n;
    this.view.blockhashes.set(blockhash, lastValidBlockHeight);
    return { blockhash, lastValidBlockHeight, slot: this.view.slot };
  }

  async getBlockHeight(commitment: Commitment): Promise<bigint> {
    return commitment === "finalized" ? this.view.finalizedHeight : this.view.confirmedHeight;
  }

  async getLamports(account: string) {
    return { lamports: this.view.lamports.get(account) ?? 0n, slot: this.view.slot };
  }

  /** Rent exemption for a 165-byte token account (the tests' figure; mainnet and devnet read 754,475 on 2026-12-14). */
  tokenAccountRent = 2_039_280n;

  async getRentExemption(space: number): Promise<bigint> {
    if (space !== 165) throw new Error(`fake ledger knows rent for 165-byte accounts only, not ${space}`);
    return this.view.tokenAccountRent;
  }

  async getTokenAccount(account: string): Promise<TokenAccountRead> {
    const token = this.view.tokens.get(account);
    return token === undefined
      ? { exists: false, programId: null, owner: null, mint: null, amount: 0n, slot: this.view.slot }
      : { exists: true, programId: TOKEN_PROGRAM, owner: token.owner, mint: token.mint, amount: token.amount, slot: this.view.slot };
  }

  /** Executes a transaction against a copy of the state. */
  private async execute(wire: Uint8Array, sigVerify: boolean): Promise<{
    err: unknown; facts: { feePayer: string; signers: string[]; recentBlockhash: string; transfer: { source: string; destination: string } };
    tokens: Map<string, Token> | null; fee: bigint; lamports: Map<string, bigint> | null;
    lend?: { owner: string; id: number; supply: bigint; borrow: bigint } | null;
  }> {
    const decoded = decodeWireTransaction(wire);
    let facts;
    try {
      facts = analysePaymentMessage(decoded.messageBytes);
    } catch {
      try {
        return await this.executeConversion(decoded, sigVerify);
      } catch (error) {
        if (!(error instanceof PaymentTransactionShapeError)) throw error;
        try {
          return await this.executeLend(decoded, sigVerify);
        } catch (lendError) {
          if (!(lendError instanceof PaymentTransactionShapeError)) throw lendError;
          return this.executeRepay(decoded, sigVerify);
        }
      }
    }
    if (sigVerify) {
      for (const signer of facts.signers) {
        const signature = decoded.signatures.get(signer) ?? null;
        if (signature === null || !(await verifyMessageSignature(signer, signature, decoded.messageBytes))) {
          return { err: { SignatureFailure: signer }, facts, tokens: null, fee: 0n, lamports: null };
        }
      }
    }
    const lvbh = this.view.blockhashes.get(facts.recentBlockhash);
    if (lvbh === undefined || this.view.confirmedHeight > lvbh) {
      return { err: "BlockhashNotFound", facts, tokens: null, fee: 0n, lamports: null };
    }
    const fee = 5_000n * BigInt(facts.signers.length) + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    const tokens = new Map([...this.view.tokens].map(([k, v]) => [k, { ...v }]));
    const source = tokens.get(facts.transfer.source);
    const destination = tokens.get(facts.transfer.destination);
    if (source === undefined || destination === undefined || source.owner !== facts.transfer.authority ||
        source.mint !== facts.transfer.mint || destination.mint !== facts.transfer.mint || source.amount < facts.transfer.amount) {
      return { err: { InstructionError: [2, "Custom"] }, facts, tokens: null, fee, lamports: null };
    }
    source.amount -= facts.transfer.amount;
    destination.amount += facts.transfer.amount;
    return { err: null, facts, tokens, fee, lamports: null };
  }

  /** Executes the qualified SOL-to-USDC conversion shape: wrap, swap at the market rate, transfer, close. */
  private async executeConversion(decoded: ReturnType<typeof decodeWireTransaction>, sigVerify: boolean) {
    const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
    const customer = String(compiled.staticAccounts[0]);
    const accounts = await conversionAccounts("solana-devnet", customer);
    const facts = analyseConversionMessage(decoded.messageBytes, Object.fromEntries(this.view.lookupTables), accounts);
    const outFacts = { feePayer: facts.feePayer, signers: facts.signers, recentBlockhash: facts.recentBlockhash, transfer: facts.transfer };
    if (sigVerify) {
      const signature = decoded.signatures.get(customer) ?? null;
      if (signature === null || !(await verifyMessageSignature(customer, signature, decoded.messageBytes))) {
        return { err: { SignatureFailure: customer }, facts: outFacts, tokens: null, fee: 0n, lamports: null };
      }
    }
    const lvbh = this.view.blockhashes.get(facts.recentBlockhash);
    if (lvbh === undefined || this.view.confirmedHeight > lvbh) return { err: "BlockhashNotFound", facts: outFacts, tokens: null, fee: 0n, lamports: null };
    const fee = 5_000n + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    const tokens = new Map([...this.view.tokens].map(([k, v]) => [k, { ...v }]));
    const lamports = new Map(this.view.lamports);
    const lam = (a: string) => lamports.get(a) ?? 0n;
    const fail = (index: number, code: number) => ({ err: { InstructionError: [index, { Custom: code }] }, facts: outFacts, tokens: null, fee, lamports: null });
    lamports.set(customer, lam(customer) - fee);
    if (facts.createsUsdcAccount && !tokens.has(accounts.customerUsdcAccount)) {
      tokens.set(accounts.customerUsdcAccount, { owner: customer, mint: accounts.usdcMint, amount: 0n });
      lamports.set(customer, lam(customer) - TOKEN_ACCOUNT_RENT_LAMPORTS);
      lamports.set(accounts.customerUsdcAccount, TOKEN_ACCOUNT_RENT_LAMPORTS);
    }
    if (facts.createsWsolAccount && !tokens.has(accounts.wsolAccount)) {
      tokens.set(accounts.wsolAccount, { owner: customer, mint: WSOL_MINT, amount: 0n });
      lamports.set(customer, lam(customer) - TOKEN_ACCOUNT_RENT_LAMPORTS);
      lamports.set(accounts.wsolAccount, TOKEN_ACCOUNT_RENT_LAMPORTS);
    }
    const wsol = tokens.get(accounts.wsolAccount);
    if (wsol === undefined || lam(customer) < facts.wrapLamports) return fail(3, 1);
    lamports.set(customer, lam(customer) - facts.wrapLamports);
    lamports.set(accounts.wsolAccount, lam(accounts.wsolAccount) + facts.wrapLamports);
    wsol.amount += facts.wrapLamports;
    const output = (facts.swap.inAmount * this.view.swapRate.num) / this.view.swapRate.den;
    if (wsol.amount < facts.swap.inAmount) return fail(5, 1);
    if (!this.view.swapIgnoresMinimum && output < facts.swap.minimumOutput) return fail(5, 6001);
    wsol.amount -= facts.swap.inAmount;
    lamports.set(accounts.wsolAccount, lam(accounts.wsolAccount) - facts.swap.inAmount);
    const usdc = tokens.get(accounts.customerUsdcAccount)!;
    usdc.amount += output;
    const destination = tokens.get(facts.transfer.destination);
    if (destination === undefined || destination.mint !== facts.transfer.mint || usdc.amount < facts.transfer.amount) return fail(6, 1);
    usdc.amount -= facts.transfer.amount;
    destination.amount += facts.transfer.amount;
    if (facts.closesWsolAccount) {
      if (wsol.amount !== 0n) return fail(7, 11);
      lamports.set(customer, lam(customer) + lam(accounts.wsolAccount));
      lamports.delete(accounts.wsolAccount);
      tokens.delete(accounts.wsolAccount);
    }
    return { err: null, facts: outFacts, tokens, fee, lamports };
  }

  /** Executes the borrow-to-spend shape: wrap, [open position], deposit and borrow, transfer, [close]. */
  private async executeLend(decoded: ReturnType<typeof decodeWireTransaction>, sigVerify: boolean) {
    const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
    const customer = String(compiled.staticAccounts[0]);
    const accounts = await conversionAccounts("solana-devnet", customer);
    const facts = analyseLendMessage(decoded.messageBytes, Object.fromEntries(this.view.lookupTables), { ...accounts, vaultId: 1 });
    const outFacts = { feePayer: facts.feePayer, signers: facts.signers, recentBlockhash: facts.recentBlockhash, transfer: facts.transfer };
    if (sigVerify) {
      const signature = decoded.signatures.get(customer) ?? null;
      if (signature === null || !(await verifyMessageSignature(customer, signature, decoded.messageBytes))) {
        return { err: { SignatureFailure: customer }, facts: outFacts, tokens: null, fee: 0n, lamports: null };
      }
    }
    const lvbh = this.view.blockhashes.get(facts.recentBlockhash);
    if (lvbh === undefined || this.view.confirmedHeight > lvbh) return { err: "BlockhashNotFound", facts: outFacts, tokens: null, fee: 0n, lamports: null };
    const fee = 5_000n + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    const tokens = new Map([...this.view.tokens].map(([k, v]) => [k, { ...v }]));
    const lamports = new Map(this.view.lamports);
    const lam = (a: string) => lamports.get(a) ?? 0n;
    const fail = (index: number, code: number) => ({ err: { InstructionError: [index, { Custom: code }] }, facts: outFacts, tokens: null, fee, lamports: null });
    lamports.set(customer, lam(customer) - fee);
    if (facts.createsWsolAccount && !tokens.has(accounts.wsolAccount)) {
      tokens.set(accounts.wsolAccount, { owner: customer, mint: WSOL_MINT, amount: 0n });
      lamports.set(customer, lam(customer) - TOKEN_ACCOUNT_RENT_LAMPORTS);
      lamports.set(accounts.wsolAccount, TOKEN_ACCOUNT_RENT_LAMPORTS);
    }
    const wsol = tokens.get(accounts.wsolAccount);
    if (wsol === undefined || lam(customer) < facts.wrapLamports) return fail(3, 1);
    lamports.set(customer, lam(customer) - facts.wrapLamports);
    lamports.set(accounts.wsolAccount, lam(accounts.wsolAccount) + facts.wrapLamports);
    wsol.amount += facts.wrapLamports;
    const existing = this.view.lendPositions.get(customer) ?? null;
    if (facts.openedPositionId !== null) {
      if (existing !== null) return fail(5, 2);
      if (lam(customer) < this.view.lendOpeningLamports) return fail(5, 1);
      lamports.set(customer, lam(customer) - this.view.lendOpeningLamports);
    } else if (existing === null) {
      return fail(5, 3);
    }
    // The vault pulls the deposit rounded up by one lamport.
    const pulled = facts.newCollateral + COLLATERAL_ROUNDING_LAMPORTS;
    if (wsol.amount < pulled) return fail(6, 1);
    wsol.amount -= pulled;
    lamports.set(accounts.wsolAccount, lam(accounts.wsolAccount) - pulled);
    const usdc = tokens.get(accounts.customerUsdcAccount);
    if (usdc === undefined) return fail(6, 4);
    usdc.amount += facts.newDebt;
    const destination = tokens.get(facts.transfer.destination);
    if (destination === undefined || destination.mint !== facts.transfer.mint || usdc.amount < facts.transfer.amount) return fail(7, 1);
    usdc.amount -= facts.transfer.amount;
    destination.amount += facts.transfer.amount;
    if (facts.closesWsolAccount) {
      if (wsol.amount !== 0n) return fail(8, 11);
      lamports.set(customer, lam(customer) + lam(accounts.wsolAccount));
      lamports.delete(accounts.wsolAccount);
      tokens.delete(accounts.wsolAccount);
    }
    const lend = { owner: customer, id: facts.openedPositionId ?? existing!.id, supply: (existing?.supply ?? 0n) + facts.newCollateral,
      borrow: (existing?.borrow ?? 0n) + facts.newDebt + 1n };
    return { err: null, facts: outFacts, tokens, fee, lamports, lend };
  }

  /** Executes repayment and withdrawal: repay everything from USDC, withdraw all collateral into wrapped SOL, unwrap. */
  private async executeRepay(decoded: ReturnType<typeof decodeWireTransaction>, sigVerify: boolean) {
    const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
    const customer = String(compiled.staticAccounts[0]);
    const accounts = await conversionAccounts("solana-devnet", customer);
    const facts = analyseRepayMessage(decoded.messageBytes, Object.fromEntries(this.view.lookupTables), { ...accounts, vaultId: 1 });
    const outFacts = { feePayer: customer, signers: [customer], recentBlockhash: facts.recentBlockhash,
      transfer: { source: accounts.customerUsdcAccount, destination: accounts.wsolAccount } };
    if (sigVerify) {
      const signature = decoded.signatures.get(customer) ?? null;
      if (signature === null || !(await verifyMessageSignature(customer, signature, decoded.messageBytes))) {
        return { err: { SignatureFailure: customer }, facts: outFacts, tokens: null, fee: 0n, lamports: null };
      }
    }
    const lvbh = this.view.blockhashes.get(facts.recentBlockhash);
    if (lvbh === undefined || this.view.confirmedHeight > lvbh) return { err: "BlockhashNotFound", facts: outFacts, tokens: null, fee: 0n, lamports: null };
    const fee = 5_000n + (BigInt(facts.computeUnitLimit) * facts.computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    const tokens = new Map([...this.view.tokens].map(([k, v]) => [k, { ...v }]));
    const lamports = new Map(this.view.lamports);
    const lam = (a: string) => lamports.get(a) ?? 0n;
    const fail = (index: number, code: number) => ({ err: { InstructionError: [index, { Custom: code }] }, facts: outFacts, tokens: null, fee, lamports: null });
    lamports.set(customer, lam(customer) - fee);
    const position = this.view.lendPositions.get(customer);
    if (position === undefined) return fail(2, 3);
    if (facts.createsWsolAccount && !tokens.has(accounts.wsolAccount)) {
      tokens.set(accounts.wsolAccount, { owner: customer, mint: WSOL_MINT, amount: 0n });
      lamports.set(customer, lam(customer) - TOKEN_ACCOUNT_RENT_LAMPORTS);
      lamports.set(accounts.wsolAccount, TOKEN_ACCOUNT_RENT_LAMPORTS);
    }
    const owed = position.borrow + this.view.lendAccruedInterest;
    const repay = facts.newDebt === MIN_I128 ? owed : -facts.newDebt;
    const withdraw = facts.newCollateral === MIN_I128 ? position.supply : -facts.newCollateral;
    const usdc = tokens.get(accounts.customerUsdcAccount);
    if (usdc === undefined || usdc.amount < repay) return fail(3, 1);
    usdc.amount -= repay;
    const wsol = tokens.get(accounts.wsolAccount)!;
    wsol.amount += withdraw;
    lamports.set(accounts.wsolAccount, lam(accounts.wsolAccount) + withdraw);
    if (facts.closesWsolAccount) {
      lamports.set(customer, lam(customer) + lam(accounts.wsolAccount));
      lamports.delete(accounts.wsolAccount);
      tokens.delete(accounts.wsolAccount);
    }
    const lend = { owner: customer, id: position.id, supply: position.supply - withdraw, borrow: owed - repay };
    return { err: null, facts: outFacts, tokens, fee, lamports, lend };
  }

  /** Registers a lookup table's addresses. */
  registerLookupTable(address: string, addresses: string[]): void {
    this.view.lookupTables.set(address, addresses);
  }

  /** Whether bytes carry a valid fee payer signature, i.e. could execute. */
  private async executable(wire: Uint8Array): Promise<boolean> {
    const decoded = decodeWireTransaction(wire);
    const feePayer = staticKeysOf(wire)[0]!;
    const signature = decoded.signatures.get(feePayer) ?? null;
    return signature !== null && await verifyMessageSignature(feePayer, signature, decoded.messageBytes);
  }

  /** Logs bytes reaching this endpoint and runs the executable-exposure hook. */
  private async expose(method: "simulateTransaction" | "sendTransaction", wire: Uint8Array): Promise<void> {
    const executable = await this.executable(wire);
    this.view.exposures.push({ method, endpoint: this.label, executable, wire: new Uint8Array(wire) });
    if (executable && this.view.onExecutableExposure !== null) await this.view.onExecutableExposure(wire);
  }

  async simulate(wireBytes: Uint8Array, options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] }): Promise<SimulationResult> {
    const failure = this.view.simulateFailures.shift();
    if (failure !== undefined) throw failure;
    await this.expose("simulateTransaction", wireBytes);
    const carriesSignature = [...decodeWireTransaction(wireBytes).signatures.values()].some((value) => value !== null);
    const hook = carriesSignature ? this.view.beforeSignedSimulation : this.view.beforeUnsignedSimulation;
    if (hook !== null) {
      if (carriesSignature) this.view.beforeSignedSimulation = null;
      else this.view.beforeUnsignedSimulation = null;
      await hook();
    }
    const run = await this.execute(wireBytes, options.sigVerify);
    const tokens = run.tokens ?? this.view.tokens;
    const feePayer = run.facts.feePayer;
    return {
      err: run.err,
      unitsConsumed: 6_000,
      slot: this.view.slot,
      tokenAmounts: new Map(options.tokenAccounts.map((a) => [a, tokens.get(a)?.amount ?? null])),
      lamports: new Map(options.lamportAccounts.map((a) => [a, run.lamports !== null ? (run.lamports.get(a) ?? 0n)
        : (this.view.lamports.get(a) ?? 0n) - (a === feePayer && run.err === null ? run.fee : 0n)])),
      logs: [],
      endpoint: this.label,
    };
  }

  /** Reads first (values fixed at call time, like a request that has left), then simulates, all on this view. */
  async snapshotSimulation(wireBytes: Uint8Array, options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] }) {
    const tokens = await Promise.all(options.tokenAccounts.map((account) => this.getTokenAccount(account)));
    const lamportReads = await Promise.all(options.lamportAccounts.map((account) => this.getLamports(account)));
    const accountsSlot = tokens[0]?.slot ?? lamportReads[0]?.slot ?? this.view.slot;
    const simulation = await this.simulate(wireBytes, options);
    return { accountsSlot, tokens, lamports: lamportReads.map((read) => read.lamports), simulation };
  }

  async sendRaw(wireBytes: Uint8Array): Promise<string> {
    if (this.view.sendMode === "throw") throw new RpcUnavailableError("simulated RPC outage");
    await this.expose("sendTransaction", wireBytes);
    const signature = transactionSignatureOf(wireBytes);
    this.view.sent.push(signature);
    if (this.view.preflight) {
      // As a node's preflight: an already-processed or failing transaction is refused, not forwarded.
      if (this.view.transactions.has(signature)) {
        throw new RpcUnavailableError("preflight: already processed", { category: "REJECTED", method: "sendTransaction", endpoint: this.label, rpcCode: -32002 });
      }
      const run = await this.execute(wireBytes, true);
      if (run.err !== null) {
        throw new RpcUnavailableError("preflight: simulation failed", { category: "REJECTED", method: "sendTransaction", endpoint: this.label, rpcCode: -32002 });
      }
    }
    if (this.view.transactions.has(signature)) return signature;
    if (this.view.sendMode === "land") {
      await this.land(wireBytes);
    } else {
      this.view.queued.set(signature, wireBytes);
    }
    if (this.view.sendMode === "acceptThenTimeout") {
      throw new RpcUnavailableError("simulated lost answer", { category: "TIMEOUT", method: "sendTransaction", endpoint: this.label });
    }
    return signature;
  }

  /** Lands bytes at confirmed commitment (an external broadcast too). Returns the signature. */
  async land(wireBytes: Uint8Array): Promise<string> {
    const signature = transactionSignatureOf(wireBytes);
    if (this.view.transactions.has(signature)) return signature;
    const run = await this.execute(wireBytes, true);
    if (run.err === "BlockhashNotFound" || (typeof run.err === "object" && run.err !== null && "SignatureFailure" in run.err)) {
      throw new Error(`cannot land: ${JSON.stringify(run.err)}`);
    }
    const fail = this.view.failNextLanding || run.err !== null;
    this.view.failNextLanding = false;
    const before = new Map([...this.view.tokens].map(([k, v]) => [k, v.amount]));
    if (!fail && run.tokens !== null) {
      for (const key of [...this.view.tokens.keys()]) if (!run.tokens.has(key)) this.view.tokens.delete(key);
      for (const [k, v] of run.tokens) this.view.tokens.set(k, v);
    }
    const feePayer = run.facts.feePayer;
    if (!fail && run.lamports !== null) {
      for (const key of [...this.view.lamports.keys()]) if (!run.lamports.has(key)) this.view.lamports.delete(key);
      for (const [k, v] of run.lamports) this.view.lamports.set(k, v);
    } else {
      this.view.lamports.set(feePayer, (this.view.lamports.get(feePayer) ?? 0n) - run.fee);
    }
    if (!fail && run.lend != null) {
      // A repaid position stays, empty, as on chain: the next borrow reuses it.
      this.view.lendPositions.set(run.lend.owner, { id: run.lend.id, supply: run.lend.supply, borrow: run.lend.borrow });
      if (run.lend.id === this.view.lendNextPositionId) this.view.lendNextPositionId += 1;
      this.view.lendAccruedInterest = 0n;
    }
    this.view.slot += 1n;
    const accounts = [run.facts.transfer.source, run.facts.transfer.destination];
    this.view.transactions.set(signature, {
      wire: wireBytes, slot: this.view.slot, err: fail ? (run.err ?? { InstructionError: [2, { Custom: 1 }] }) : null, fee: run.fee, commitment: "confirmed",
      balances: accounts.flatMap((account) => {
        const token = this.view.tokens.get(account);
        return token === undefined ? [] : [{ account, mint: token.mint, owner: token.owner, pre: before.get(account) ?? 0n, post: token.amount }];
      }),
      keys: staticKeysOf(wireBytes),
    });
    this.view.queued.delete(signature);
    return signature;
  }

  /** Lands every queued transaction. */
  async landQueued(): Promise<void> {
    for (const wire of [...this.view.queued.values()]) await this.land(wire);
  }

  /** Moves a landed transaction to finalized commitment. */
  finalize(signature: string): void {
    const tx = this.view.transactions.get(signature);
    if (tx !== undefined) tx.commitment = "finalized";
  }

  finalizeAll(): void {
    for (const tx of this.view.transactions.values()) tx.commitment = "finalized";
  }

  /** Removes a confirmed transaction as a fork would, restoring balances. */
  rollback(signature: string): void {
    const tx = this.view.transactions.get(signature);
    if (tx === undefined || tx.commitment === "finalized") return;
    for (const balance of tx.balances) {
      const token = this.view.tokens.get(balance.account);
      if (token !== undefined) token.amount = balance.pre;
    }
    this.view.transactions.delete(signature);
  }

  async getSignatureStatus(signature: string): Promise<SignatureStatus | null> {
    const tx = this.view.transactions.get(signature);
    return tx === undefined ? null : { slot: tx.slot, err: tx.err, confirmationStatus: tx.commitment };
  }

  async getSignatureStatuses(signatures: string[]): Promise<(SignatureStatus | null)[]> {
    this.view.statusBatches.push(signatures.length);
    return Promise.all(signatures.map((signature) => this.getSignatureStatus(signature)));
  }

  async getTransaction(signature: string, commitment: Commitment): Promise<LandedTransaction | null> {
    const tx = this.view.transactions.get(signature);
    if (tx === undefined || (commitment === "finalized" && tx.commitment !== "finalized")) return null;
    return { slot: tx.slot, blockTime: tx.blockTime ?? this.view.blockTimeSec, err: tx.err, fee: tx.fee, wireBytes: tx.wire, tokenBalances: tx.balances };
  }

  /** As the RPC method: newest first, `before` and `until` exclusive, at most `limit` (default 1,000 here). */
  async getSignaturesForAddress(account: string, commitment: Commitment,
    options: { limit?: number; before?: string; until?: string; withContextSlot?: boolean } = {}) {
    this.view.listCalls.push({ account, ...options });
    let signatures = [...this.view.transactions.entries()]
      .filter(([, tx]) => tx.keys.includes(account) && (commitment === "confirmed" || tx.commitment === "finalized"))
      .map(([signature]) => signature)
      .reverse();
    if (options.before !== undefined) {
      const index = signatures.indexOf(options.before);
      signatures = index === -1 ? [] : signatures.slice(index + 1);
    }
    if (options.until !== undefined) {
      const index = signatures.indexOf(options.until);
      if (index !== -1) signatures = signatures.slice(0, index);
    }
    signatures = signatures.slice(0, options.limit ?? 1_000);
    return { signatures, blockTimes: signatures.map((signature) => this.view.transactions.get(signature)!.blockTime ?? this.view.blockTimeSec), contextSlot: options.withContextSlot === false ? null : this.view.slot };
  }
}
