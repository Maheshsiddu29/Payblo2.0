import { randomBytes } from "node:crypto";
import { encodeBase58 } from "@payblo/shared/v2";
import { V2Error } from "../../src/v2/context.ts";
import { type JupiterBuild, type JupiterPort, conversionAccounts } from "../../src/v2/conversion.ts";
import { ASSOCIATED_TOKEN_PROGRAM, JUPITER_PROGRAM, SYSTEM_PROGRAM, type JupiterInstruction } from "../../src/v2/solana/conversion-tx.ts";
import type { FakeLedger } from "./fake-ledger.ts";

const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const WSOL = "So11111111111111111111111111111111111111112";
const randomAddress = () => encodeBase58(randomBytes(32));

/**
 * In-memory Jupiter /swap/v2/build. Quotes follow the fake ledger's market
 * rate, and the instruction set has the same shape as a live build. Modes let
 * a test return something Payblo must refuse.
 */
export class FakeJupiter implements JupiterPort {
  mode: "ok" | "no-route" | "extra-instruction" | "unknown-discriminator" | "setup-pays-third-party" | "oversized" = "ok";
  calls = 0;
  computeUnitPrice = 12_000n;
  private readonly ledger: FakeLedger;

  constructor(ledger: FakeLedger) {
    this.ledger = ledger;
  }

  async build(params: { inputMint: string; outputMint: string; amount: bigint; taker: string; slippageBps: number }): Promise<JupiterBuild> {
    this.calls += 1;
    if (this.mode === "no-route") throw new V2Error("PROVIDER_UNAVAILABLE", "No routes found");
    const accounts = await conversionAccounts("solana-devnet", params.taker);
    const quoted = (params.amount * this.ledger.swapRate.num) / this.ledger.swapRate.den;
    const threshold = (quoted * BigInt(10_000 - params.slippageBps) + 9_999n) / 10_000n;
    const table = randomAddress();
    const pools = Array.from({ length: this.mode === "oversized" ? 0 : 6 }, randomAddress);
    const extraPools = this.mode === "oversized" ? Array.from({ length: 40 }, randomAddress) : [];
    this.ledger.registerLookupTable(table, pools);
    const ix = (programId: string, accounts: [string, boolean, boolean][], data: Buffer): JupiterInstruction =>
      ({ programId, accounts: accounts.map(([pubkey, isSigner, isWritable]) => ({ pubkey, isSigner, isWritable })), data: data.toString("base64") });
    const transfer = Buffer.alloc(12);
    transfer.writeUInt32LE(2, 0);
    transfer.writeBigUInt64LE(params.amount, 4);
    const wrapTarget = this.mode === "setup-pays-third-party" ? randomAddress() : accounts.wsolAccount;
    const swapData = Buffer.alloc(30);
    Buffer.from(this.mode === "unknown-discriminator" ? "0011223344556677" : "bb64facc31c4af14", "hex").copy(swapData, 0);
    swapData.writeBigUInt64LE(params.amount, 8);
    swapData.writeBigUInt64LE(quoted, 16);
    swapData.writeUInt16LE(params.slippageBps, 24);
    const price = Buffer.alloc(9);
    price[0] = 3;
    price.writeBigUInt64LE(this.computeUnitPrice, 1);
    return {
      inputMint: params.inputMint, outputMint: params.outputMint, inAmount: params.amount.toString(), outAmount: quoted.toString(),
      otherAmountThreshold: threshold.toString(), swapMode: "ExactIn", slippageBps: params.slippageBps, priceImpactPct: "0.0001",
      routeLabels: ["FakePool"], contextSlot: "5000",
      computeBudgetInstructions: [ix("ComputeBudget111111111111111111111111111111", [], price)],
      setupInstructions: [
        ix(ASSOCIATED_TOKEN_PROGRAM, [[params.taker, true, true], [accounts.wsolAccount, false, true], [params.taker, false, false], [WSOL, false, false], [SYSTEM_PROGRAM, false, false], [TOKEN, false, false]], Buffer.from([1])),
        ix(ASSOCIATED_TOKEN_PROGRAM, [[params.taker, true, true], [accounts.customerUsdcAccount, false, true], [params.taker, false, false], [params.outputMint, false, false], [SYSTEM_PROGRAM, false, false], [TOKEN, false, false]], Buffer.from([1])),
        ix(SYSTEM_PROGRAM, [[params.taker, true, true], [wrapTarget, false, true]], transfer),
        ix(TOKEN, [[accounts.wsolAccount, false, true]], Buffer.from([17])),
      ],
      swapInstruction: ix(JUPITER_PROGRAM, [[TOKEN, false, false], [params.taker, true, false], [accounts.wsolAccount, false, true],
        [accounts.customerUsdcAccount, false, true], ...pools.map((p, i) => [p, false, i < 3] as [string, boolean, boolean]),
        ...extraPools.map((p) => [p, false, true] as [string, boolean, boolean])], swapData),
      cleanupInstruction: ix(TOKEN, [[accounts.wsolAccount, false, true], [params.taker, false, true], [params.taker, true, false]], Buffer.from([9])),
      otherInstructions: this.mode === "extra-instruction" ? [ix(SYSTEM_PROGRAM, [[params.taker, true, true], [randomAddress(), false, true]], transfer)] : [],
      lookupTables: { [table]: pools },
    };
  }
}
