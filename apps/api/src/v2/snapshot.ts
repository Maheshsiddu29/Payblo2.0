import { type V2Context, V2Error } from "./context.ts";
import { assertNotExecutable } from "./solana/payment-tx.ts";
import { countTrace } from "./trace.ts";

/** Attempts at reading balances and simulating against one chain state before giving up. */
const SNAPSHOT_ATTEMPTS = 4;

/**
 * Reads balances (one batched read) and simulates the exact bytes in parallel on
 * one endpoint, and accepts the answers only when both reflect the same slot. Deltas between
 * a balance read and a simulation are meaningful only against one chain
 * state: another payment landing between separate reads (the same customer,
 * the same merchant, or anyone moving the shared fee payer's balance) would
 * otherwise look like this transaction doing something it does not.
 *
 * Inputs:
 *   ctx - Service context.
 *   wireBytes - Transaction to simulate.
 *   options - Signature verification and the accounts to read.
 *
 * Returns:
 *   Balances before, keyed by account, and the simulation, all at one slot.
 *
 * Errors:
 *   V2Error RPC_UNAVAILABLE - No consistent snapshot after SNAPSHOT_ATTEMPTS tries. Nothing was recorded or sent.
 */
export async function consistentSimulation(
  ctx: V2Context,
  wireBytes: Uint8Array,
  options: { sigVerify: boolean; tokenAccounts: string[]; lamportAccounts: string[] },
) {
  // Nothing sent before it is recorded may be executable, whichever port serves the call.
  assertNotExecutable(wireBytes);
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
    countTrace("simulate.attempts");
    // One getMultipleAccounts (one slot for every account) in parallel with the simulation, both on one endpoint.
    const { accountsSlot, tokens, lamports, simulation } = await ctx.rpc.snapshotSimulation(wireBytes, options);
    if (accountsSlot === simulation.slot && tokens.length === options.tokenAccounts.length && lamports.length === options.lamportAccounts.length &&
        tokens.every((read) => read.slot === simulation.slot)) {
      return {
        tokens: new Map(options.tokenAccounts.map((account, index) => [account, tokens[index]!])),
        lamports: new Map(options.lamportAccounts.map((account, index) => [account, lamports[index]!])),
        simulation,
      };
    }
  }
  throw new V2Error("RPC_UNAVAILABLE", "Solana moved on while this payment was being checked. Nothing was sent. Try again.");
}
