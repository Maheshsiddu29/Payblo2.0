import { ProviderStatus } from "@payblo/shared";
import type { CashfreeClient, TransferRequest, TransferStatus } from "../../src/providers/cashfree.ts";

/**
 * Builds an in-process stand-in for Cashfree, for local settlement tests.
 *
 * Everything it records is labeled "cashfree-simulator", and its provider
 * id differs from the sandbox's, so its evidence can never pass for a
 * sandbox receipt. No rupees or sandbox calls are involved. A transfer
 * reads PENDING on its first status check and resolves on the second: a
 * recipient whose identifier starts with "fail" resolves FINAL_FAILURE,
 * anything else SUCCESS. State is in memory: after a restart a transfer it
 * no longer knows reads UNKNOWN, and its order stays locked, exactly as an
 * unanswerable provider must leave it.
 *
 * Inputs: none.
 *
 * Returns:
 *   A CashfreeClient whose provider is "cashfree-simulator".
 *
 * Errors: None building it. initiateTransfer never fails;
 *   getTransferStatus never fails.
 */
export function createCashfreeSimulator(): CashfreeClient {
  const transfers = new Map<string, { fails: boolean; checks: number }>();

  return {
    provider: "cashfree-simulator",

    async initiateTransfer(request: TransferRequest): Promise<{ providerEventId: string }> {
      if (!transfers.has(request.transferId)) {
        transfers.set(request.transferId, {
          fails: request.recipient.startsWith("fail"),
          checks: 0,
        });
      }
      return { providerEventId: `sim_${request.transferId}` };
    },

    async getTransferStatus({ transferId }: TransferRequest): Promise<TransferStatus> {
      const transfer = transfers.get(transferId);
      if (transfer === undefined) {
        return { status: ProviderStatus.UNKNOWN, providerEventId: `sim_${transferId}:not_found` };
      }
      transfer.checks += 1;
      if (transfer.checks === 1) {
        return { status: ProviderStatus.PENDING, providerEventId: `sim_${transferId}:1` };
      }
      return {
        status: transfer.fails ? ProviderStatus.FINAL_FAILURE : ProviderStatus.SUCCESS,
        providerEventId: `sim_${transferId}:final`,
      };
    },
  };
}

