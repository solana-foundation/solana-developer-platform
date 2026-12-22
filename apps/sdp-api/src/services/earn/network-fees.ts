import { getDb } from "@/db/client";
import { insertNetworkFee } from "@/db/repositories/earn-network-fees.repository";
import { describeError, logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";

/**
 * Record what a landed transaction paid the network, from the receipt settlement already read.
 * Call it only once that receipt's execution result is known: a parsed receipt without metadata
 * reads as a zero fee.
 *
 * Reporting only. A failed write is logged and never holds up settlement, so a missing row means
 * the fee is unknown, never zero.
 */
export async function recordNetworkFee(
  env: Env,
  attempt: { id: string | null; organizationId: string },
  receipt: { fee?: bigint | string; blockTime?: bigint | number | string | null }
): Promise<void> {
  if (receipt.fee === undefined) return;
  const lamports = receipt.fee.toString();
  try {
    await insertNetworkFee(getDb(env), {
      attemptId: attempt.id,
      organizationId: attempt.organizationId,
      lamports,
      blockTime: receipt.blockTime?.toString() ?? null,
    });
  } catch (error) {
    logEvent("error", {
      event: "sdp_api_earn_network_fee_write_failed",
      attempt_id: attempt.id,
      organization_id: attempt.organizationId,
      lamports,
      ...describeError(error),
    });
  }
}
