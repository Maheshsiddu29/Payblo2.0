import { randomBytes } from "node:crypto";
import { encodeBase58 } from "@payblo/shared/v2";
import { V2Error } from "../../src/v2/context.ts";
import { conversionAccounts } from "../../src/v2/conversion.ts";
import { INIT_POSITION_DISCRIMINATOR, LEND_PROGRAM, type LendPort, type LendPosition, type LendVault, OPERATE_DISCRIMINATOR } from "../../src/v2/lending.ts";
import type { JupiterInstruction } from "../../src/v2/solana/conversion-tx.ts";
import type { FakeLedger } from "./fake-ledger.ts";

const randomAddress = () => encodeBase58(randomBytes(32));
const WSOL = "So11111111111111111111111111111111111111112";
const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** Two's-complement little-endian i128. */
export function i128le(value: bigint): Buffer {
  const out = Buffer.alloc(16);
  const v = BigInt.asUintN(128, value);
  out.writeBigUInt64LE(v & 0xffff_ffff_ffff_ffffn, 0);
  out.writeBigUInt64LE(v >> 64n, 8);
  return out;
}

/**
 * In-memory Jupiter Lend vault 1 over the fake ledger. Instructions have the
 * live shape (open position: 14 bytes; operate: discriminator, new_col i128,
 * new_debt i128, transfer type, remaining-accounts vec), and position state
 * lives in the ledger so it changes only when a transaction lands. Modes let a
 * test return something Payblo must refuse.
 */
export class FakeJupiterLend implements LendPort {
  mode: "ok" | "debt-differs" | "collateral-differs" | "third-party-signer" | "provider-down" = "ok";
  calls = 0;
  vault: LendVault = {
    id: 1, supplyMint: WSOL, borrowMint: USDC_DEVNET, collateralFactor: 800, liquidationThreshold: 850, liquidationMaxLimit: 900, liquidationPenalty: 100,
    borrowRate: 420, borrowFee: 0, borrowable: 15_000_000_000_000n, minimumBorrowing: 1_070_074n, oraclePrice: 57n * 10n ** 15n,
  };
  readonly vaultAccounts = Array.from({ length: 30 }, randomAddress);
  private readonly table = randomAddress();
  private readonly ledger: FakeLedger;

  constructor(ledger: FakeLedger) {
    this.ledger = ledger;
    ledger.registerLookupTable(this.table, this.vaultAccounts);
  }

  async getVault(vaultId: number): Promise<LendVault> {
    if (this.mode === "provider-down") throw new V2Error("PROVIDER_UNAVAILABLE", "down");
    if (vaultId !== 1) throw new V2Error("PROVIDER_UNAVAILABLE", "unknown vault");
    return { ...this.vault };
  }

  async getPositions(owner: string): Promise<LendPosition[]> {
    const p = this.ledger.lendPositions.get(owner);
    return p === undefined ? [] : [{ id: p.id, vaultId: 1, owner, supply: p.supply, borrow: p.borrow, dustBorrow: 0n, isLiquidated: false }];
  }

  async operateInstructions(params: { vaultId: number; positionId: number; colAmount: bigint; debtAmount: bigint; signer: string }) {
    this.calls += 1;
    const accounts = await conversionAccounts("solana-devnet", params.signer);
    const ix = (data: Buffer, list: [string, boolean, boolean][]): JupiterInstruction =>
      ({ programId: LEND_PROGRAM, data: data.toString("base64"), accounts: list.map(([pubkey, isSigner, isWritable]) => ({ pubkey, isSigner, isWritable })) });
    const out: JupiterInstruction[] = [];
    let positionId = params.positionId;
    if (positionId === 0) {
      positionId = this.ledger.lendNextPositionId;
      const data = Buffer.alloc(14);
      Buffer.from(INIT_POSITION_DISCRIMINATOR, "hex").copy(data, 0);
      data.writeUInt16LE(params.vaultId, 8);
      data.writeUInt32LE(positionId, 10);
      out.push(ix(data, [[params.signer, true, true], ...this.vaultAccounts.slice(0, 12).map((a) => [a, false, true] as [string, boolean, boolean])]));
    }
    const col = this.mode === "collateral-differs" ? params.colAmount + 1_000n : params.colAmount;
    const debt = this.mode === "debt-differs" ? params.debtAmount + 1n : params.debtAmount;
    const data = Buffer.concat([Buffer.from(OPERATE_DISCRIMINATOR, "hex"), i128le(col), i128le(debt), Buffer.from([0]), Buffer.alloc(8)]);
    const extraSigner: [string, boolean, boolean][] = this.mode === "third-party-signer" ? [[randomAddress(), true, false]] : [];
    out.push(ix(data, [[params.signer, true, true], [accounts.wsolAccount, false, true], [accounts.customerUsdcAccount, false, true], ...extraSigner,
      ...this.vaultAccounts.map((a, i) => [a, false, i < 20] as [string, boolean, boolean])]));
    return { nftId: positionId, instructions: out, lookupTableAddresses: [this.table] };
  }

  async readLookupTable(table: string): Promise<string[]> {
    const list = this.ledger.lookupTables.get(table);
    if (list === undefined) throw new V2Error("PROVIDER_UNAVAILABLE", "unknown table");
    return list;
  }
}
