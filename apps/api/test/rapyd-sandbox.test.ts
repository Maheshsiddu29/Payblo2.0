import assert from "node:assert/strict";
import { test } from "node:test";
import { hashTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashQuote, type PayoutIntent, type Quote } from "@payblo/shared";
import {
  RAPYD_DEMO_FEE_BASE_USDC, RAPYD_DEMO_MAX_USDC, RAPYD_DEMO_MODEL_USD_CENTS, RAPYD_DEMO_PAISE,
  RAPYD_DEMO_PRINCIPAL_USDC, RAPYD_DEMO_USDC_FLOOR_E8, rapydDemoTypedData, verifyRapydDemoApproval, type RapydDemoApproval,
} from "../src/market/rapyd-sandbox.ts";
import { rapydMerchantReference } from "../src/market/rapyd-policy.ts";
import { providerRefHashFor } from "../src/providers/payout.ts";

const fixtureAddress = `0x${"11".repeat(20)}` as const;
const fixtureHash = `0x${"22".repeat(32)}` as const;
const time = 1_796_930_000n;

/**
 * Signs a local sandbox-only test authorization from three distinct fixture identities.
 * Inputs: None. Returns: Signed scope. Errors: Fixture signing failure.
 */
async function fixture(): Promise<RapydDemoApproval> {
  const [customer, operator, settler] = Array.from({length: 3}, () => privateKeyToAccount(generatePrivateKey()));
  const intent: PayoutIntent = { intentId: fixtureHash, owner: customer!.address, recipientCommitment: fixtureHash,
    settlementAsset: fixtureAddress, maxDebitUsdc: RAPYD_DEMO_MAX_USDC, maxFeeUsdc: 250_000n,
    minInrPaise: RAPYD_DEMO_PAISE, riskPreference: "BALANCED", deadline: time + 1800n };
  const quote: Quote = { orderId: fixtureHash, attempt: 1n, settler: settler!.address,
    recipientCommitment: intent.recipientCommitment, settlementAsset: intent.settlementAsset, principalUsdc: RAPYD_DEMO_PRINCIPAL_USDC,
    feeUsdc: RAPYD_DEMO_FEE_BASE_USDC, amountInrPaise: RAPYD_DEMO_PAISE, expiry: time + 900n, nonce: 1n };
  const q = hashQuote({ chainId: 296n, verifyingContract: fixtureAddress }, quote);
  const consent: RapydDemoApproval["consent"] = { intentId: intent.intentId, orderId: quote.orderId, attempt: 1n,
    customer: customer!.address, operator: operator!.address, quoteDigest: q, auctionDecisionId: fixtureHash,
    providerProfileHash: fixtureHash, providerRequestSha256: fixtureHash,
    providerRefHash: providerRefHashFor("rapyd", rapydMerchantReference(fixtureAddress, quote.orderId)), recipientPaise: RAPYD_DEMO_PAISE,
    customerDebitUsdc: quote.principalUsdc + quote.feeUsdc, maxCustomerDebitUsdc: RAPYD_DEMO_MAX_USDC,
    modeledProviderBudgetUsdCents: RAPYD_DEMO_MODEL_USD_CENTS, usdcUsdFloorE8: RAPYD_DEMO_USDC_FLOOR_E8,
    providerDebitCeilingUnverified: true, operatorAcceptsSimulatedCostExposure: true, allowSandboxCompletion: true,
    issuedAt: time, expiry: quote.expiry };
  const hash = hashTypedData(rapydDemoTypedData(fixtureAddress, consent));
  const [customerSignature, operatorSignature, signature] = await Promise.all([
    customer!.sign({ hash }), operator!.sign({ hash }), settler!.sign({ hash: q }),
  ]);
  return { intent, selected: { quote, signature }, consent, vault: fixtureAddress, customerSignature, operatorSignature };
}

/**
 * Checks the scope cannot be altered, replayed as a different provider request, or used without separate signatures.
 * Inputs: None. Returns: Nothing. Errors: Assertion failure.
 */
async function verifyNarrowScope(): Promise<void> {
  const approval = await fixture();
  const operator = approval.consent.operator;
  const result = await verifyRapydDemoApproval(approval, operator, fixtureHash, fixtureHash, time);
  assert.equal(result.reference, rapydMerchantReference(approval.vault, approval.selected.quote.orderId));
  await assert.rejects(verifyRapydDemoApproval({ ...approval, operatorSignature: approval.customerSignature }, operator, fixtureHash, fixtureHash, time));
  await assert.rejects(verifyRapydDemoApproval({ ...approval, consent: { ...approval.consent, providerDebitCeilingUnverified: false } },
    operator, fixtureHash, fixtureHash, time));
  await assert.rejects(verifyRapydDemoApproval(approval, operator, fixtureHash, fixtureAddress, time));
  await assert.rejects(verifyRapydDemoApproval(approval, operator, fixtureHash, fixtureHash, time + 899n));
}
test("sandbox automatic FX binds both acknowledgements, the agent signature, exact request and expiry", verifyNarrowScope);
