import { type DatabaseExecutor, getDb } from "@/db/client";
import { insertNetworkFee } from "@/db/repositories/earn-network-fees.repository";
import { describeError, logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";

interface LandedAttempt {
  id: string | null;
  organizationId: string;
}

interface FeeReceipt {
  fee?: bigint | string;
  /** In message order. The network charges the first one. */
  accountKeys: readonly string[] | undefined;
  blockTime?: bigint | number | string | null;
}

/**
 * Record what a landed transaction paid the network, from the receipt settlement already read.
 * Call it only once that receipt's execution result is known: a parsed receipt without metadata
 * reads as a zero fee. Call it before settlement commits, so a crash in between reads the receipt
 * again. A settlement that never reads its receipt twice uses `recordNetworkFeeWithin`.
 *
 * Reporting only. A failed write is logged and never holds up settlement, so a missing row means
 * the fee is unknown, never zero.
 */
export async function recordNetworkFee(
  env: Env,
  attempt: LandedAttempt,
  receipt: FeeReceipt
): Promise<void> {
  await writeNetworkFee(getDb(env), attempt, receipt);
}

/**
 * `recordNetworkFee` inside the transaction that settles the attempt, so the two commit together.
 * The savepoint keeps a failed write from aborting that transaction. Savepoint failures propagate,
 * because the transaction is then unsafe.
 */
export async function recordNetworkFeeWithin(
  tx: DatabaseExecutor,
  attempt: LandedAttempt,
  receipt: FeeReceipt
): Promise<void> {
  await tx.execute("SAVEPOINT earn_network_fee");
  if (!(await writeNetworkFee(tx, attempt, receipt)))
    await tx.execute("ROLLBACK TO SAVEPOINT earn_network_fee");
  await tx.execute("RELEASE SAVEPOINT earn_network_fee");
}

/** @returns False when the write failed. */
async function writeNetworkFee(
  db: DatabaseExecutor,
  attempt: LandedAttempt,
  receipt: FeeReceipt
): Promise<boolean> {
  if (receipt.fee === undefined) return true;
  const lamports = receipt.fee.toString();
  try {
    await insertNetworkFee(db, {
      attemptId: attempt.id,
      organizationId: attempt.organizationId,
      lamports,
      feePayer: receipt.accountKeys?.[0] ?? null,
      blockTime: receipt.blockTime?.toString() ?? null,
    });
    return true;
  } catch (error) {
    logEvent("error", {
      event: "sdp_api_earn_network_fee_write_failed",
      attempt_id: attempt.id,
      organization_id: attempt.organizationId,
      lamports,
      ...describeError(error),
    });
    return false;
  }
}
