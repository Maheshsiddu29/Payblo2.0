import type { PaymentIntentView, VerifiedReceipt } from "@payblo/shared/v2";

/** Inputs: receipt - Verified server response. payment - Bound intent. Returns: Whether receipt identity and settlement terms match. Errors: None. */
export function receiptMatchesPayment(receipt: VerifiedReceipt, payment: Pick<PaymentIntentView,
  "receiptId" | "intentId" | "cluster" | "currentAttempt" | "reference" | "externalReferences" | "recipient" | "settlement">) {
  return receipt.receiptId === payment.receiptId && receipt.intentId === payment.intentId &&
    receipt.cluster === payment.cluster && receipt.attemptId === payment.currentAttempt?.attemptId &&
    receipt.signature === payment.currentAttempt?.signature &&
    [payment.reference, ...payment.externalReferences].every((item) => receipt.references.includes(item)) &&
    receipt.recipientWallet === payment.recipient.walletAddress && receipt.recipientTokenAccount === payment.recipient.tokenAccount &&
    receipt.settlement.mint === payment.settlement.mint && receipt.settlement.symbol === payment.settlement.symbol &&
    receipt.settlement.decimals === payment.settlement.decimals && receipt.settlement.amountAtomic === payment.settlement.amountAtomic;
}
