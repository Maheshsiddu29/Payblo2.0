"use server";

import { ApiError, type IntentView, createIntent } from "../lib/api";
import { INR_DECIMALS, USDC_DECIMALS, toBaseUnits } from "../lib/money";

/** What the pay form shows after a submission. */
export type PayState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "created"; intent: IntentView };

const RISK_PREFERENCES = new Set(["CONSERVATIVE", "BALANCED", "AGGRESSIVE"]);

/**
 * Reads one text field from submitted form data.
 *
 * Inputs:
 *   formData - The submission.
 *   name - Field name.
 *
 * Returns:
 *   The trimmed value, or "" when absent or not text.
 *
 * Errors: None.
 */
function readField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Creates a payout intent from the pay form.
 *
 * The idempotency key comes from the page, generated once per render, so a
 * double click or a resubmitted form replays the same intent instead of
 * authorizing a second payout. The settlement asset comes from the server
 * environment, never from the form. Amounts are parsed exactly into base
 * units; nothing is rounded.
 *
 * Inputs:
 *   _previous - Previous form state, unused.
 *   formData - idempotencyKey, recipient, budgetUsdc, feeCapUsdc, minInr,
 *   riskPreference, deadlineMinutes.
 *
 * Returns:
 *   The created intent, or an error message to show.
 *
 * Errors: None thrown. Validation and API failures become an error state.
 */
export async function createIntentAction(_previous: PayState, formData: FormData): Promise<PayState> {
  const field = (name: string): string => readField(formData, name);
  const settlementAsset = (process.env.PAYBLO_SETTLEMENT_ASSET ?? "").trim();
  if (settlementAsset.length === 0) {
    return { status: "error", message: "PAYBLO_SETTLEMENT_ASSET is not configured on this deployment." };
  }

  try {
    const idempotencyKey = field("idempotencyKey");
    if (idempotencyKey.length === 0) throw new Error("The form is missing its idempotency key; reload the page.");
    const recipient = field("recipient");
    if (recipient.length === 0) throw new Error("Enter the recipient's UPI id.");
    const riskPreference = field("riskPreference");
    if (!RISK_PREFERENCES.has(riskPreference)) throw new Error("Choose a risk preference.");
    const deadlineMinutes = Number.parseInt(field("deadlineMinutes"), 10);
    if (!Number.isInteger(deadlineMinutes) || deadlineMinutes < 5 || deadlineMinutes > 1440) {
      throw new Error("The deadline must be between 5 and 1440 minutes.");
    }

    const intent = await createIntent({
      idempotencyKey,
      recipient,
      settlementAsset,
      maxDebitUsdc: toBaseUnits(field("budgetUsdc"), USDC_DECIMALS),
      maxFeeUsdc: toBaseUnits(field("feeCapUsdc"), USDC_DECIMALS),
      minInrPaise: toBaseUnits(field("minInr"), INR_DECIMALS),
      riskPreference,
      deadlineSeconds: String(Math.floor(Date.now() / 1000) + deadlineMinutes * 60),
    });
    return { status: "created", intent };
  } catch (error) {
    if (error instanceof ApiError) {
      return { status: "error", message: `${error.code}: ${error.message}` };
    }
    return { status: "error", message: error instanceof Error ? error.message : "Unexpected error." };
  }
}
