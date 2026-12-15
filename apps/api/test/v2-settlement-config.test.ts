import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listenHost } from "../src/v2/server.ts";
import { createFailoverRpc } from "../src/v2/solana/failover-rpc.ts";
import { type SolanaRpcPort, RpcUnavailableError } from "../src/v2/solana/rpc.ts";

/** P0 settlement acceleration: configuration and read-failover behaviour around the settlement observer. No database, no network. */
const unavailable = (category: "TIMEOUT" | "RATE_LIMITED" | "TRANSPORT", method: string, endpoint: string) =>
  new RpcUnavailableError(`RPC ${method} failed (${category})`, { category, method, endpoint, httpStatus: category === "RATE_LIMITED" ? 429 : null });

describe("settlement configuration", () => {
  it("binds a local-signing mainnet engine to loopback unless told otherwise", () => {
    assert.equal(listenHost({}, "solana-mainnet", "local"), "127.0.0.1");
    assert.equal(listenHost({}, "solana-mainnet", "hosted"), "0.0.0.0");
    assert.equal(listenHost({}, "solana-devnet", "local"), "0.0.0.0");
    assert.equal(listenHost({ V2_LISTEN_HOST: "10.0.0.5" }, "solana-mainnet", "local"), "10.0.0.5");
  });

  it("stops preferring a failing secondary once the primary answers again", async () => {
    const calls: string[] = [];
    let primaryDown = true;
    let secondaryDown = false;
    const port = (label: string, down: () => boolean): SolanaRpcPort => ({
      label,
      getBlockHeight: async () => {
        calls.push(label);
        if (down()) throw unavailable("TIMEOUT", "getBlockHeight", label);
        return 1n;
      },
    }) as unknown as SolanaRpcPort;
    const rpc = createFailoverRpc([port("rpc-1", () => primaryDown), port("rpc-2", () => secondaryDown)], { log: () => undefined, sleep: async () => undefined });
    await rpc.getBlockHeight("confirmed"); // rpc-1 fails, rpc-2 answers: rpc-2 preferred for the cool-down
    primaryDown = false;
    secondaryDown = true;
    await rpc.getBlockHeight("confirmed"); // rpc-2 fails, rpc-1 answers
    calls.length = 0;
    await rpc.getBlockHeight("confirmed");
    assert.deepEqual(calls, ["rpc-1"], "the recovered primary is tried first again");
  });
});
