import type { Operation } from "@sdp/types/operations";

/** Why an Earn operation waits on its owner. */
export type EarnNeedsYouReason = "deposit_failed" | "choose_route";

/** One thing in Earn that waits on a person, and since when. */
export interface EarnNeedsYouItem {
  operation: Operation;
  reason: EarnNeedsYouReason;
  /** When the wait began (ISO 8601): the failure, or the recovery's preparation. */
  since: string;
}

/**
 * What a newer operation supersedes: a deposit's strategy and the wallet it spends from, or the
 * position a withdrawal exits.
 */
function attemptKey(operation: Operation): string {
  const { intent } = operation;
  if (intent.kind === "earn.withdraw") return `withdraw ${intent.positionId}`;
  const source =
    "walletId" in intent.source
      ? `wallet:${intent.source.walletId}`
      : `owner:${intent.source.ownerAddress}`;
  return `deposit ${intent.strategyId} ${source}`;
}

function isNewer(candidate: Operation, current: Operation | undefined): boolean {
  return current === undefined || Date.parse(candidate.createdAt) > Date.parse(current.createdAt);
}

/**
 * What in Earn waits on a person, oldest wait first. It reads the operations feed alone, with no
 * store of its own, and only the latest attempt counts, so an item leaves on the read that
 * resolves it or brings a newer attempt:
 * - **A failed deposit**: the latest deposit from a wallet into a strategy failed, an expired
 *   transaction included. A newer attempt, whatever its state, replaces it.
 * - **A route to choose**: the latest withdrawal from a position waits for its owner to pick a
 *   recovery route (`select_option`).
 *
 * A preparation closed unsigned is not listed: nothing moved, and the dialog leaves it
 * `prepared`. The feed holds active work and the newest page of history, so a failure older
 * than that page drops out. A queued request past its payment date is not listed either: every
 * open request reads `settling`, so no read tells it apart from one inside its window
 * (PRO-2695).
 *
 * @param operations - The shared feed's operations.
 * @returns The waiting items, oldest first.
 */
export function earnNeedsYouItems(operations: readonly Operation[]): EarnNeedsYouItem[] {
  const latest = new Map<string, Operation>();
  for (const operation of operations) {
    const key = attemptKey(operation);
    if (isNewer(operation, latest.get(key))) latest.set(key, operation);
  }
  const items: EarnNeedsYouItem[] = [];
  for (const operation of latest.values()) {
    if (operation.kind === "earn.deposit" && operation.status === "failed") {
      items.push({ operation, reason: "deposit_failed", since: operation.updatedAt });
    } else if (
      operation.kind === "earn.withdraw" &&
      operation.status === "prepared" &&
      operation.nextAction?.type === "select_option"
    ) {
      items.push({ operation, reason: "choose_route", since: operation.createdAt });
    }
  }
  return items.sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
}

/**
 * The positions an Earn withdrawal names: its intent's, and the one SDP recorded for it, which
 * differs when the withdrawal named a discovered holding.
 *
 * @param operation - An operation from the shared feed.
 * @returns The position ids, none for a deposit.
 */
export function earnWithdrawalPositionIds(operation: Operation): string[] {
  if (operation.intent.kind !== "earn.withdraw") return [];
  const ids = new Set([operation.intent.positionId]);
  if (operation.result?.positionId) ids.add(operation.result.positionId);
  return [...ids];
}
