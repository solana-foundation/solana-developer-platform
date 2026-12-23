import type { Operation } from "@sdp/types/operations";
import { failedByExpiry } from "./earn-movement-status";
import { canCancelWithdrawal } from "./earn-pending-exit";

/** Why an Earn operation waits on its owner. */
export type EarnNeedsYouReason =
  /** The latest deposit from a wallet into a strategy failed. */
  | "deposit_failed"
  /** The latest deposit from a wallet into a strategy expired unconfirmed: nothing moved. */
  | "deposit_expired"
  /** A custody withdrawal's provider request ended unpaid, so it can be cancelled. */
  | "withdrawal_not_paid";

/** One thing in Earn that waits on a person, and since when. */
export interface EarnNeedsYouItem {
  operation: Operation;
  reason: EarnNeedsYouReason;
  /** When the wait began (ISO 8601): the failure, or the end of an unpaid request's window. */
  since: string;
}

/** The latest deposit from each wallet into each strategy, the only one that counts. */
function latestDeposits(operations: readonly Operation[]): Operation[] {
  const latest = new Map<string, Operation>();
  for (const operation of operations) {
    const { intent } = operation;
    if (intent.kind !== "earn.deposit") continue;
    const key = JSON.stringify([intent.strategyId, intent.source]);
    const current = latest.get(key);
    if (current === undefined || Date.parse(operation.createdAt) > Date.parse(current.createdAt))
      latest.set(key, operation);
  }
  return [...latest.values()];
}

/**
 * One item per custody withdrawal whose provider request ended unpaid, as the API last recorded
 * it (`expired_cancelable`), never a deadline compared with a clock.
 */
function unpaidWithdrawals(operations: readonly Operation[]): EarnNeedsYouItem[] {
  return operations.flatMap((operation): EarnNeedsYouItem[] => {
    const { source, withdrawalRequest: request } = operation.result ?? {};
    const since = request?.status === "expired_cancelable" ? request.sharesRecoverableAfter : null;
    return since !== null &&
      source !== undefined &&
      "walletId" in source &&
      canCancelWithdrawal(operation)
      ? [{ operation, reason: "withdrawal_not_paid", since }]
      : [];
  });
}

/**
 * What in Earn waits on a person, oldest wait first. It reads the operations feed alone, with no
 * store of its own, so an item leaves on the read that resolves it:
 * - **A withdrawal not paid**: one row per custody withdrawal whose provider request ended unpaid,
 *   waiting since its payment window ended. Each request counts, whatever came after it on its
 *   position, since a newer withdrawal leaves its shares set aside. It leaves once it is being
 *   cancelled. An owner wallet's request is its owner's.
 * - **A failed or expired deposit**: the latest deposit from a wallet into a strategy failed, or
 *   expired unconfirmed, though not one its owner cancelled. A newer attempt replaces it.
 *
 * A preparation closed unsigned is not listed: nothing moved, and the dialog leaves it
 * `prepared`. The feed holds active work, the newest page of history and any older page a
 * reader loaded, so a failure older than what it holds drops out until Activity loads its page.
 *
 * @param operations - The shared feed's operations.
 * @returns The waiting items, oldest first.
 */
export function earnNeedsYouItems(operations: readonly Operation[]): EarnNeedsYouItem[] {
  const items = unpaidWithdrawals(operations);
  for (const operation of latestDeposits(operations)) {
    // A deposit its owner cancelled can still end `failed`; it waits on no one.
    if (operation.status !== "failed" || operation.cancelRequestedAt !== null) continue;
    items.push({
      operation,
      reason: failedByExpiry(operation) ? "deposit_expired" : "deposit_failed",
      since: operation.updatedAt,
    });
  }
  return items.sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
}
