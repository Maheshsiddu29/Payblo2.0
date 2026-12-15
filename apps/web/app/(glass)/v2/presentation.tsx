import Link from "next/link";
import { atomicToDecimal, type Cluster, type TokenAmountView, type VerifiedReceipt } from "@payblo/shared/v2";

/** Inputs: value - Verified token amount. Returns: Display quantity with symbol. Errors: None. */
export function displayToken(value: TokenAmountView) {
  return `${atomicToDecimal(value.amountAtomic, value.decimals)} ${value.symbol}`;
}

/** Inputs: value - Integer USD cents. Returns: Currency label obscuring no precision. Errors: None. */
export function displayUsd(value: string) {
  const digits = value.padStart(3, "0");
  return `$${digits.slice(0, -2)}.${digits.slice(-2)} USD`;
}

/** Inputs: signature - Validated signature. cluster - Verified chain. Returns: Explorer URL. Errors: None. */
export function explorer(signature: string, cluster: Cluster) {
  return `https://explorer.solana.com/tx/${signature}${cluster === "solana-devnet" ? "?cluster=devnet" : ""}`;
}

/** Inputs: receipt - Validated active server receipt. fiat - Whether Payblo collected the USDC for a bank settlement. manageLoan - Whether the customer may open their position. invoiceSettlementUnknown - Invoice details could not be read. Returns: Verification evidence. Errors: None. */
export function ReceiptPanel({ receipt, fiat = false, manageLoan = false, walletTransfer = false, invoiceSettlementUnknown = false }: { receipt: VerifiedReceipt; fiat?: boolean; manageLoan?: boolean; walletTransfer?: boolean; invoiceSettlementUnknown?: boolean }) {
  return <section className="glass-panel glass-stack">
    <header>
      <h2>{receipt.status === "INVALIDATED" ? "Invalidated receipt" : receipt.status === "SUPERSEDED" ? "Superseded receipt"
        : receipt.complete ? "Finalized receipt" : "Confirmed receipt"}</h2>
      <p className="glass-caption">{receipt.status === "INVALIDATED" ? "Core invalidated this verification."
        : receipt.status === "SUPERSEDED" ? "A later receipt replaced this verification."
        : receipt.complete ? fiat || invoiceSettlementUnknown ? "USDC payment finalized." : "Payment verified." : "Finality is pending."}</p>
    </header>
    <dl className="glass-details">
      <div><dt>Network</dt><dd>{receipt.cluster === "solana-mainnet" ? "Solana Mainnet" : "Solana Devnet"}{fiat ? " · Sandbox payout" : invoiceSettlementUnknown ? " · Invoice settlement details unavailable" : ""}</dd></div>
      {manageLoan && <div><dt>Payment ID</dt><dd className="glass-address">{receipt.intentId}</dd></div>}
      <div><dt>{receipt.status !== "ACTIVE" ? "Amount on this receipt" : invoiceSettlementUnknown ? "Verified USDC amount" : fiat ? "USDC collected by Payblo" : walletTransfer ? "Recipient received" : "Merchant received"}</dt><dd>{displayToken(receipt.settlement)}</dd></div>
      <div><dt>{receipt.borrow ? "Customer SOL debit" : receipt.conversion ? "SOL converted" : "Customer paid"}</dt>
        <dd>{displayToken(receipt.customerDebit)}</dd></div>
      {receipt.conversion && <>
        <div><dt>Actual Jupiter output</dt><dd>{atomicToDecimal(receipt.conversion.actualOutputAtomic, receipt.settlement.decimals)} USDC</dd></div>
        <div><dt>USDC surplus kept by customer</dt><dd>{atomicToDecimal(receipt.conversion.surplusToCustomerAtomic, receipt.settlement.decimals)} USDC</dd></div>
      </>}
      {receipt.borrow && <>
        <div><dt>SOL deposited as collateral</dt><dd>{atomicToDecimal(receipt.borrow.collateralLamports, 9)} SOL</dd></div>
        <div><dt>USDC borrowed</dt><dd>{atomicToDecimal(receipt.borrow.borrowedAtomic, receipt.settlement.decimals)} USDC</dd></div>
        <div><dt>Jupiter lending position</dt><dd>Vault {receipt.borrow.vaultId} · {receipt.borrow.positionId ?? "Awaiting position readback"}</dd></div>
      </>}
      <div><dt>Network fee</dt><dd>{atomicToDecimal(receipt.feeLamports, 9)} SOL · {receipt.feePayer.role === "PAYBLO" ? "Payblo" : "Customer"}</dd></div>
      <div><dt>Verified checks</dt><dd>{receipt.checks.length}</dd></div>
      <div><dt>Signature</dt><dd className="glass-address">{receipt.signature}</dd></div>
    </dl>
    {manageLoan && receipt.complete && receipt.borrow && <Link className="glass-underlined" href="/v2/lending">View lending positions</Link>}
    <a className="glass-underlined" href={explorer(receipt.signature, receipt.cluster)} target="_blank" rel="noreferrer">View on Solana Explorer</a>
  </section>;
}
