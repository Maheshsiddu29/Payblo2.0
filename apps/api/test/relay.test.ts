import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { type Address, type Bytes32 } from "@payblo/shared";
import { sendVaultCall } from "../src/chain/relay.ts";
import type { VaultCall } from "../src/chain/vault.ts";

const VAULT = `0x${"44".repeat(20)}` as Address;
const CALL: VaultCall = { to: VAULT, data: "0x1234", functionName: "markPaymentInitiated" };

/** A fake wallet client that returns a fixed hash and records what it was sent. */
function fakeWalletClient(txHash: Bytes32): {
  client: WalletClient<Transport, Chain | undefined, Account>;
  sent: unknown[];
} {
  const sent: unknown[] = [];
  const client = {
    sendTransaction: async (args: unknown) => {
      sent.push(args);
      return txHash;
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  return { client, sent };
}

/** A fake public client that resolves waitForTransactionReceipt with a fixed receipt. */
function fakePublicClient(receipt: { status: "success" | "reverted"; blockNumber: bigint }): PublicClient {
  return {
    waitForTransactionReceipt: async () => receipt,
  } as unknown as PublicClient;
}

describe("sendVaultCall", () => {
  it("sends the call's to and data, and returns the hash and block once mined", async () => {
    const txHash = `0x${"aa".repeat(32)}` as Bytes32;
    const { client: walletClient, sent } = fakeWalletClient(txHash);
    const publicClient = fakePublicClient({ status: "success", blockNumber: 42n });

    const result = await sendVaultCall(walletClient, publicClient, CALL);

    assert.equal(result.txHash, txHash);
    assert.equal(result.blockNumber, 42n);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { to: CALL.to, data: CALL.data, chain: null });
  });

  it("throws when the transaction was mined but reverted", async () => {
    const txHash = `0x${"bb".repeat(32)}` as Bytes32;
    const { client: walletClient } = fakeWalletClient(txHash);
    const publicClient = fakePublicClient({ status: "reverted", blockNumber: 43n });

    await assert.rejects(
      () => sendVaultCall(walletClient, publicClient, CALL),
      (error: unknown) => error instanceof Error && error.message.includes("markPaymentInitiated"),
    );
  });

  it("propagates an error from a wallet client that cannot send the transaction", async () => {
    const walletClient = {
      sendTransaction: async () => {
        throw new Error("connection refused");
      },
    } as unknown as WalletClient<Transport, Chain | undefined, Account>;
    const publicClient = fakePublicClient({ status: "success", blockNumber: 1n });

    await assert.rejects(() => sendVaultCall(walletClient, publicClient, CALL), /connection refused/);
  });
});
