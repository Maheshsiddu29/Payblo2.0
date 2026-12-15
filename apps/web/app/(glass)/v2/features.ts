import { parseCluster, readResponseObject } from "@payblo/shared/v2";

/** Inputs: value - Core's authenticated feature flags. Returns: Validated wallet cluster and the relevant capabilities. Errors: Invalid or unexpected financial capability. */
export function readCoreFeatures(value: unknown) {
  const data = readResponseObject(value, "features");
  const remittance = readResponseObject(data.remittance, "remittance");
  const settlement = readResponseObject(data.usdBankSettlement, "usdBankSettlement");
  const recovery = readResponseObject(data.recovery, "recovery");
  const cluster = parseCluster(data.cluster, "cluster");
  if (remittance.liveDelivery !== false || typeof remittance.savedRecipients !== "boolean" ||
      typeof settlement.payoutExecution !== "boolean" || typeof recovery.repayments !== "boolean" || remittance.sandboxPayoutsToRecipients !== undefined &&
        typeof remittance.sandboxPayoutsToRecipients !== "boolean") throw new Error("Invalid feature flags.");
  const registration = remittance.beneficiaryRegistration === undefined ? null
    : readResponseObject(remittance.beneficiaryRegistration, "beneficiaryRegistration");
  if (registration && (registration.accountOwnershipVerification !== false || typeof registration.available !== "boolean")) {
    throw new Error("Invalid beneficiary registration capability.");
  }
  return { cluster, beneficiaryRegistration: cluster === "solana-devnet" && registration?.available === true, savedRecipients: cluster === "solana-devnet" && remittance.savedRecipients,
    sandboxRemittance: cluster === "solana-devnet" && remittance.savedRecipients &&
      remittance.sandboxPayoutsToRecipients === true && settlement.payoutExecution,
    // 026: India bank delivery (Sandbox). An older Core does not report it: off.
    inrSandbox: cluster === "solana-devnet" && remittance.inrSandbox === true,
    repayments: recovery.repayments,
    // M6.7 §C: whether a new USD (fiat) collection may start. An earlier Core does not report acceptingCollections; then a
    // paused payout route means no new fiat collection either (never a collection that would be held after payment).
    fiat: {
      available: settlement.available === true && cluster === "solana-devnet",
      payoutExecution: settlement.payoutExecution === true,
      acceptingCollections: settlement.available === true && (typeof settlement.acceptingCollections === "boolean"
        ? settlement.acceptingCollections : settlement.payoutExecution === true),
      heldCollectionTest: settlement.heldCollectionTest === true,
    },
    // Borrowing surfaces (navigation, Home, Profile) appear only where Core runs lending (M6.6 D-01).
    lending: recovery.repayments || (typeof data.funding === "object" && data.funding !== null && (data.funding as { borrowToPay?: unknown }).borrowToPay === true) };
}
