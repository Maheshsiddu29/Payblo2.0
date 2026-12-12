/**
 * The two vault ABI entries the browser needs, copied exactly from
 * contracts/out/SettlementVault.sol/SettlementVault.json. The customer's own
 * wallet signs createAndLockOrder; this app holds no key.
 */
export const VAULT_LOCK_ABI = [
  {
    type: "function",
    name: "createAndLockOrder",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "intent",
        type: "tuple",
        components: [
          { name: "intentId", type: "bytes32" },
          { name: "owner", type: "address" },
          { name: "recipientCommitment", type: "bytes32" },
          { name: "settlementAsset", type: "address" },
          { name: "maxDebitUsdc", type: "uint256" },
          { name: "maxFeeUsdc", type: "uint256" },
          { name: "minInrPaise", type: "uint256" },
          { name: "riskPreference", type: "uint8" },
          { name: "deadline", type: "uint256" },
        ],
      },
    ],
    outputs: [{ name: "orderId", type: "bytes32" }],
  },
  {
    type: "event",
    name: "IntentConsumed",
    anonymous: false,
    inputs: [
      { name: "intentId", type: "bytes32", indexed: true },
      { name: "orderId", type: "bytes32", indexed: true },
    ],
  },
] as const;

/** PaybloTypes.RiskPreference, in Solidity declaration order. */
export const RISK_PREFERENCE_CODE = { CONSERVATIVE: 0, BALANCED: 1, AGGRESSIVE: 2 } as const;
