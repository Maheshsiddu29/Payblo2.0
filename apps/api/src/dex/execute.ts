import {
  decodeEventLog, keccak256, parseAbi, recoverTransactionAddress, parseTransaction,
  type Hex, type PublicClient, type WalletClient,
} from "viem";
import { parseAddress, type Address } from "@payblo/shared";
import { ERC20_ABI, readAllowance } from "./client.ts";
import { assertAllowanceCovers, assertReceiptMatchesPlan, type SwapPlan, type SwapPolicy, type SwapRequest } from "./policy.ts";

export type PrepareSwap = (
  request: SwapRequest, policy: SwapPolicy, spentTodayIn: bigint, nowMs: number, nowSeconds: bigint,
) => SwapPlan;

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const TEST_CHAINS = [296n, 11155111n];

export type SwapEvidence = {
  txHash: Hex;
  payer: Address;
  plan: SwapPlan;
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  gasCost: bigint;
  observedAmountIn: bigint;
  observedAmountOut: bigint;
  payerTokenInAtBlock: bigint | null;
  recipientTokenOutAtBlock: bigint | null;
  status: "CONFIRMED" | "REVERTED";
};

/**
 * Validates the network, funding and exact call using read-only RPC.
 * Inputs: client - chain RPC; plan - approved route; payer - dedicated signer; minimumGas - native units.
 * Returns: balance and estimated units for the exact call.
 * Errors: Error - Wrong chain, insufficient funding, or simulation rejection.
 */
export async function simulateSwap(client: PublicClient, plan: SwapPlan, payer: Address, minimumGas: bigint, inputReserve = 0n) {
  if (!TEST_CHAINS.includes(plan.chainId) || BigInt(await client.getChainId()) !== plan.chainId ||
      plan.value !== 0n || plan.recipient !== payer) throw new Error("Swap chain, value or recipient is not authorized");
  const [allowance, balance, gasBalance, gasPrice] = await Promise.all([
    readAllowance(client, plan.tokenIn, payer, plan.to),
    client.readContract({ address: plan.tokenIn, abi: ERC20_ABI, functionName: "balanceOf", args: [payer] }),
    client.getBalance({ address: payer }), client.getGasPrice(),
  ]);
  assertAllowanceCovers(allowance, plan.amountIn);
  if (balance < plan.amountIn + inputReserve) throw new Error("Treasury input balance is insufficient");
  const call = { account: payer, to: plan.to, data: plan.data, value: plan.value };
  const [, gas] = await Promise.all([client.call(call), client.estimateGas(call)]);
  if (gasBalance < minimumGas + gas * gasPrice) throw new Error("Treasury gas reserve would be breached");
  return { gasBalance, gas, estimatedCost: gas * gasPrice };
}

/**
 * Fences a locally signed transaction before one raw submission, then reads its evidence.
 * Inputs: input - approved plan, dedicated clients, reserve floor, and durable fence callback.
 * Returns: verified receipt evidence when already available.
 * Errors: Error - Any failed safety check or uncertain submission or receipt; the durable fence retains the hash.
 */
export async function executeSwap(input: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  plan: SwapPlan;
  minimumGas: bigint;
  inputReserve: bigint;
  fence: (hash: Hex) => Promise<void>;
}): Promise<SwapEvidence> {
  const { publicClient, walletClient, plan, minimumGas } = input;
  const account = walletClient.account;
  const chain = walletClient.chain;
  if (!account || account.type !== "local" || !chain || BigInt(chain.id) !== plan.chainId ||
      BigInt(await walletClient.getChainId()) !== plan.chainId) throw new Error("Treasury wallet is not on the approved chain");
  const payer = parseAddress(account.address);
  const { gasBalance } = await simulateSwap(publicClient, plan, payer, minimumGas, input.inputReserve);
  const request = await walletClient.prepareTransactionRequest({
    account, chain, to: plan.to, data: plan.data, value: plan.value,
  });
  if (!request.gas || (request.maxFeePerGas ?? request.gasPrice) === undefined ||
      gasBalance < minimumGas + request.gas * (request.maxFeePerGas ?? request.gasPrice ?? 0n)) {
    throw new Error("Signed transaction would exceed the treasury gas budget");
  }
  const signed = await walletClient.signTransaction({ ...request, account, chain });
  const tx = parseTransaction(signed);
  if (tx.chainId !== chain.id || !tx.to || parseAddress(tx.to) !== plan.to || tx.data !== plan.data ||
      (tx.value ?? 0n) !== plan.value || parseAddress(await recoverTransactionAddress({ serializedTransaction: signed })) !== payer) {
    throw new Error("Signed bytes differ from the treasury plan");
  }
  const now = Date.now();
  if (now >= Number(plan.deadlineSeconds) * 1000 || now < plan.quotedAtMs) throw new Error("Treasury plan expired before submission");
  const txHash = keccak256(signed);
  await input.fence(txHash);
  if (await walletClient.sendRawTransaction({ serializedTransaction: signed }) !== txHash) {
    throw new Error("RPC returned a different treasury transaction hash");
  }
  await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 30_000, confirmations: plan.chainId === 296n ? 1 : 2, checkReplacement: false });
  return readSwapEvidence(publicClient, plan, payer, txHash);
}

/**
 * Verifies the exact transaction and derives net flows from its own transfer logs.
 * Inputs: client - approved testnet RPC; plan - fenced calldata and amounts; payer - expected signer; txHash - signed hash.
 * Returns: mined confirmation or revert with actual gas and block balance evidence.
 * Errors: Error - Missing receipt, mismatched transaction or unverified successful swap.
 */
export async function readSwapEvidence(client: PublicClient, plan: SwapPlan, payer: Address, txHash: Hex): Promise<SwapEvidence> {
  if (!TEST_CHAINS.includes(plan.chainId) || BigInt(await client.getChainId()) !== plan.chainId) {
    throw new Error("Treasury receipt chain mismatch");
  }
  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash: txHash }), client.getTransactionReceipt({ hash: txHash }),
  ]);
  if (tx.hash !== txHash || receipt.transactionHash !== txHash || !tx.to || !receipt.to ||
      tx.chainId !== Number(plan.chainId) || parseAddress(tx.from) !== payer || parseAddress(receipt.from) !== payer ||
      parseAddress(tx.to) !== plan.to || parseAddress(receipt.to) !== plan.to || tx.input !== plan.data ||
      tx.value !== plan.value || tx.blockHash !== receipt.blockHash) throw new Error("Treasury receipt does not match the signed plan");
  if (plan.chainId !== 296n && await client.getBlockNumber() <= receipt.blockNumber) {
    throw new Error("Treasury transaction is waiting for Sepolia confirmations");
  }
  let observedAmountIn = 0n;
  let observedAmountOut = 0n;
  for (const log of receipt.logs) {
    const token = parseAddress(log.address);
    if (token !== plan.tokenIn && token !== plan.tokenOut) continue;
    if (log.removed || log.transactionHash !== txHash || log.blockHash !== receipt.blockHash) {
      throw new Error("Treasury transfer log does not belong to the receipt");
    }
    if (log.topics[0] !== "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") continue;
    const { args: { from, to, value } } = decodeEventLog({ abi: TRANSFER, data: log.data, topics: log.topics });
    if (token === plan.tokenIn) {
      if (parseAddress(from) === payer) observedAmountIn += value;
      if (parseAddress(to) === payer) observedAmountIn -= value;
    } else {
      if (parseAddress(to) === plan.recipient) observedAmountOut += value;
      if (parseAddress(from) === plan.recipient) observedAmountOut -= value;
    }
  }
  if (receipt.status === "success") {
    assertReceiptMatchesPlan(plan, { to: plan.to, amountIn: observedAmountIn, amountOut: observedAmountOut });
    if (observedAmountIn !== plan.amountIn) throw new Error("Treasury exact-input swap spent a different amount");
  }
  const [inBalance, outBalance] = receipt.status === "success"
    ? await Promise.all([
        client.readContract({ address: plan.tokenIn, abi: ERC20_ABI, functionName: "balanceOf", args: [payer], blockNumber: receipt.blockNumber }),
        client.readContract({ address: plan.tokenOut, abi: ERC20_ABI, functionName: "balanceOf", args: [plan.recipient], blockNumber: receipt.blockNumber }),
      ])
    : [null, null];
  return {
    txHash, payer, plan, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash,
    gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice,
    gasCost: receipt.gasUsed * receipt.effectiveGasPrice, observedAmountIn, observedAmountOut,
    payerTokenInAtBlock: inBalance, recipientTokenOutAtBlock: outBalance,
    status: receipt.status === "success" ? "CONFIRMED" : "REVERTED",
  };
}

/**
 * Converts chain amounts to decimal strings for PostgreSQL and API output.
 * Inputs: value - evidence or plan containing bigints.
 * Returns: JSON text.
 * Errors: TypeError - Cyclic input.
 */
export function swapJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item);
}
