import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeEventTopics, encodeAbiParameters, keccak256, parseAbi, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseAddress } from "@payblo/shared";
import { executeSwap, swapJson } from "../src/dex/execute.ts";
import { type SwapPlan, type SwapQuote, SwapVenue, minimumAmountOut } from "../src/dex/policy.ts";
import { SEPOLIA_CHAIN_ID, UNISWAP_SEPOLIA, prepareSepoliaSwap, sepoliaSwapPolicy } from "../src/dex/uniswap.ts";

const TOKEN_IN = UNISWAP_SEPOLIA.weth9;
const TOKEN_OUT = UNISWAP_SEPOLIA.factory;
const ROUTER = UNISWAP_SEPOLIA.swapRouter02;
const ACCOUNT = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const PAYER = parseAddress(ACCOUNT.address);
const BLOCK = `0x${"ef".repeat(32)}` as const;
const GAS_PRICE = 100n;
const TRANSFER = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);

type Overrides = {
  chainId?: number; allowance?: bigint; balanceIn?: bigint; gas?: bigint; simFails?: boolean; reverted?: boolean;
  unknown?: boolean; mismatch?: boolean; input?: bigint; output?: bigint; balanceReadFails?: boolean;
};

/**
 * Builds one test client, preserving a chronological trace of simulation, fence and send.
 * Inputs: plan - exact transaction; overrides - injected chain outcomes.
 * Returns: clients, fence and trace. Errors: None on construction.
 */
function fixture(plan: SwapPlan, overrides: Overrides = {}) {
  const trace: string[] = [];
  let hash: Hex;
  let signedHash: Hex;
  const payerChain = Number(SEPOLIA_CHAIN_ID);
  const publicClient = {
    getChainId: async () => overrides.chainId ?? payerChain,
    readContract: async ({ address, functionName, blockNumber }: { address: string; functionName: string; blockNumber?: bigint }) => {
      if (functionName === "allowance") return overrides.allowance ?? 1_000_000n;
      if (blockNumber !== undefined && overrides.balanceReadFails) throw new Error("historical balance unavailable");
      // Large unrelated balances do not provide evidence for this transaction.
      return address === TOKEN_IN ? overrides.balanceIn ?? 5_000_000n : 99_000_000n;
    },
    call: async () => { trace.push("simulate"); if (overrides.simFails) throw new Error("simulation reverted"); },
    estimateGas: async () => 100_000n,
    getGasPrice: async () => GAS_PRICE,
    getBlockNumber: async () => 8n,
    getBalance: async () => overrides.gas ?? 1_000_000_000n,
    waitForTransactionReceipt: async () => {
      if (overrides.unknown) throw new Error("receipt unavailable");
    },
    getTransaction: async () => ({ hash, chainId: payerChain, from: PAYER, to: ROUTER, value: 0n,
      input: overrides.mismatch ? "0x12" : plan.data, blockHash: BLOCK }),
    getTransactionReceipt: async () => ({
      status: overrides.reverted ? "reverted" : "success", transactionHash: hash, blockNumber: 7n,
      blockHash: BLOCK, from: PAYER, to: ROUTER, gasUsed: 100_000n, effectiveGasPrice: GAS_PRICE,
      logs: overrides.reverted ? [] : [
        { address: TOKEN_IN, from: PAYER, to: ROUTER, amount: overrides.input ?? 1_000_000n },
        { address: TOKEN_OUT, from: ROUTER, to: PAYER, amount: overrides.output ?? 2_000_000n },
      ].map(({ address, from, to, amount }) => ({
        transactionHash: hash, blockHash: BLOCK, address, removed: false,
        topics: encodeEventTopics({ abi: TRANSFER, eventName: "Transfer", args: { from, to } }),
        data: encodeAbiParameters([{ type: "uint256" }], [amount]),
      })),
    }),
  } as unknown as PublicClient;
  const walletClient = {
    account: ACCOUNT, chain: { id: payerChain }, getChainId: async () => payerChain,
    prepareTransactionRequest: async () => ({
      type: "legacy", chainId: payerChain, to: ROUTER, data: plan.data, value: 0n, gas: 100_000n, gasPrice: GAS_PRICE, nonce: 0,
    }),
    signTransaction: async () => {
      trace.push("sign");
      const bytes = await ACCOUNT.signTransaction({
        type: "legacy", chainId: payerChain, to: ROUTER, data: plan.data, value: 0n, gas: 100_000n, gasPrice: GAS_PRICE, nonce: 0,
      });
      signedHash = keccak256(bytes);
      return bytes;
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      trace.push("send");
      hash = keccak256(serializedTransaction);
      assert.equal(signedHash, hash);
      return hash;
    },
  } as unknown as WalletClient;
  /** Records the hash before the send. Inputs: hash - local signed hash. Returns: nothing. Errors: assertion failure. */
  const fence = async (value: Hex) => {
    assert.equal(value, signedHash);
    trace.push("fence");
  };
  return { publicClient, walletClient, fence, trace };
}

const POLICY = sepoliaSwapPolicy({
  allowedTokensIn: [TOKEN_IN], allowedTokensOut: [TOKEN_OUT], maxAmountIn: 1_000_000n, maxDailyAmountIn: 1_000_000n,
  maxSlippageBps: 100n, recipient: PAYER, quoteMaxAgeMs: 60_000,
});

/**
 * Builds the approved Uniswap call. Inputs: overrides - changed quote fields. Returns: approved plan.
 * Errors: ProtocolError - Quote or policy rejection.
 */
function approved(overrides: Partial<SwapQuote> = {}) {
  const now = Date.now();
  const quote: SwapQuote = {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA, chainId: SEPOLIA_CHAIN_ID, tokenIn: TOKEN_IN, tokenOut: TOKEN_OUT,
    amountIn: 1_000_000n, amountOut: 2_000_000n, feeTier: 3000, quoter: UNISWAP_SEPOLIA.quoterV2,
    router: ROUTER, quotedAtMs: now, gasEstimate: 100_000n, ...overrides,
  };
  return prepareSepoliaSwap({
    quote, amountOutMin: minimumAmountOut(quote.amountOut, 100n), recipient: PAYER,
    deadlineSeconds: BigInt(Math.floor(now / 1000) + 40),
  }, POLICY, 0n, now, BigInt(Math.floor(now / 1000)));
}

describe("testnet swap execution", () => {
  it("simulates, signs, fences, sends once and proves exact flows and gas", async () => {
    const plan = approved();
    const chain = fixture(plan);
    const evidence = await executeSwap({ ...chain, plan, minimumGas: 1n, inputReserve: 1n });
    assert.deepEqual(chain.trace, ["simulate", "sign", "fence", "send"]);
    assert.equal(evidence.status, "CONFIRMED");
    assert.equal(evidence.observedAmountIn, 1_000_000n);
    assert.equal(evidence.observedAmountOut, 2_000_000n);
    assert.equal(evidence.gasCost, 10_000_000n);
    assert.equal(JSON.parse(swapJson(evidence)).gasCost, "10000000");
  });

  it("refuses a stale quote or over-cap input before it can become an approved plan", () => {
    assert.throws(() => approved({ quotedAtMs: Date.now() - 61_000 }), /older than the policy/i);
    assert.throws(() => approved({ amountIn: 1_000_001n }), /authorized maximum/i);
  });

  it("refuses wrong chains, inadequate allowance or funding, and failed simulation without a send", async () => {
    const plan = approved();
    for (const inputs of [{ chainId: 296 }, { allowance: 999_999n }, { balanceIn: 1_000_000n }, { gas: 0n }, { simFails: true }]) {
      const chain = fixture(plan, inputs);
      await assert.rejects(executeSwap({ ...chain, plan, minimumGas: 1n, inputReserve: 1n }));
      assert.equal(chain.trace.includes("send"), false);
    }
  });

  it("records a mined revert with gas and no token flows", async () => {
    const plan = approved();
    const chain = fixture(plan, { reverted: true });
    const evidence = await executeSwap({ ...chain, plan, minimumGas: 1n, inputReserve: 0n });
    assert.equal(evidence.status, "REVERTED");
    assert.equal(evidence.observedAmountIn, 0n);
    assert.equal(evidence.gasCost, 10_000_000n);
    assert.equal(chain.trace.filter((step) => step === "send").length, 1);
  });

  it("keeps the fence for low output, extra input, wrong calldata and unavailable post-send evidence", async () => {
    const plan = approved();
    for (const inputs of [{ output: 1_979_999n }, { input: 1_000_001n }, { mismatch: true }, { unknown: true }, { balanceReadFails: true }]) {
      const chain = fixture(plan, inputs);
      await assert.rejects(executeSwap({ ...chain, plan, minimumGas: 1n, inputReserve: 0n }));
      assert.deepEqual(chain.trace, ["simulate", "sign", "fence", "send"]);
    }
  });

  it("never submits if the database refuses the hash fence", async () => {
    const plan = approved();
    const chain = fixture(plan);
    await assert.rejects(executeSwap({
      ...chain, plan, minimumGas: 1n, inputReserve: 0n, fence: async () => { throw new Error("lease lost"); },
    }), /lease lost/);
    assert.deepEqual(chain.trace, ["simulate", "sign"]);
  });
});
