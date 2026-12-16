import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import {
  type Operation,
  type OperationResponse,
  type operationsPageSchema,
  type SigningBlock,
  splitOperationQuote,
} from "@sdp/types/operations";
import type { Slot } from "@solana/kit";
import type { z } from "zod";
import { getAuth } from "@/lib/auth";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/earn/context";
import { logVendorCallFailure } from "@/runtime/vendor-calls";

function dashboardOperation(operation: Operation): Operation {
  return { ...operation, terms: splitOperationQuote(operation.terms).terms };
}

/**
 * The API ships before web. Older tabs reject unknown terms and the previous
 * proxy forwards them unchanged. Omit hidden fields before idempotency stores
 * the dashboard response so a rollback can replay it verbatim. API keys have
 * their own replay principal and always receive the available inline quote.
 */
export function operationSuccess(
  c: AppContext,
  data: OperationResponse | z.infer<typeof operationsPageSchema>,
  status: 200 | 202 = 200,
  metadata?: { signingBlock: SigningBlock }
) {
  if (getAuth(c).authType !== "clerk") return success(c, data, status, metadata);
  const dashboard =
    "operation" in data
      ? { operation: dashboardOperation(data.operation) }
      : { ...data, operations: data.operations.map(dashboardOperation) };
  return success(c, dashboard, status, metadata);
}

/** Return the confirmed block used to price this owner's transaction, when available. */
export async function preparedOperationSuccess(c: AppContext, operation: Operation, slot?: Slot) {
  let metadata: { signingBlock: SigningBlock } | undefined;
  if (slot !== undefined) {
    const startedAt = Date.now();
    try {
      const block = await createClusterRpc({ timeoutMs: 2_000 })
        .getBlock(slot, {
          commitment: "confirmed",
          transactionDetails: "none",
          rewards: false,
          maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
        })
        .send();
      if (block?.blockHeight != null) {
        metadata = {
          signingBlock: {
            height: block.blockHeight.toString(),
            blockTime:
              block.blockTime == null
                ? null
                : new Date(Number(block.blockTime) * 1000).toISOString(),
          },
        };
      }
    } catch (error) {
      logVendorCallFailure("solana_rpc", "earn_signing_block", error, startedAt, {
        boundary: "call_site",
        cluster: currentClusterScope().cluster,
      });
    }
  }
  return operationSuccess(c, { operation }, 202, metadata);
}
