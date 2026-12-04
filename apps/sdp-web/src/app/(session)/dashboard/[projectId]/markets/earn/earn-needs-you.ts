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
 * position a withdrawal exits, the recorded one where SDP tracks it.
 */
function attemptKey(operation: Operation): string {
  const { intent } = operation;
  switch (intent.kind) {
    case "earn.deposit": {
      const source =
        "walletId" in intent.source
          ? `wallet:${intent.source.walletId}`
          : `owner:${intent.source.ownerAddress}`;
      return `deposit ${intent.strategyId} ${source}`;
    }
    case "earn.withdraw":
      return `withdraw ${operation.result?.positionId ?? intent.positionId}`;
    default: {
      const exhaustive: never = intent;
      throw new Error(`Unhandled Earn intent: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function isNewer(candidate: Operation, current: Operation | undefined): boolean {
  return current === undefined || Date.parse(candidate.createdAt) > Date.parse(current.createdAt);
}

/**
 * What in Earn waits on a person, oldest wait first. It reads the operations feed alone, with no
 * store of its own, and only the latest attempt counts, so an item leaves on the read that
 * resolves it or brings a newer attempt:
 * - **A failed deposit**: the latest deposit from a wallet into a strategy failed, an expired
 *   transaction included, though not one its owner cancelled. A newer attempt, whatever its
 *   state, replaces it.
 * - **A route to choose**: the latest withdrawal from a position waits for its owner to pick a
 *   recovery route (`select_option`).
 *
 * A preparation closed unsigned is not listed: nothing moved, and the dialog leaves it
 * `prepared`. The feed holds active work, the newest page of history and any older page a
 * reader loaded, so a failure older than what it holds drops out until Movements loads its
 * page. A queued request past its payment date is not listed either: every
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
    const { intent } = operation;
    switch (intent.kind) {
      case "earn.deposit":
        // A deposit its owner cancelled can still end `failed`; it waits on no one.
        if (operation.status === "failed" && operation.cancelRequestedAt === null)
          items.push({ operation, reason: "deposit_failed", since: operation.updatedAt });
        break;
      case "earn.withdraw":
        if (operation.status === "prepared" && operation.nextAction?.type === "select_option")
          items.push({ operation, reason: "choose_route", since: operation.createdAt });
        break;
      default: {
        const exhaustive: never = intent;
        throw new Error(`Unhandled Earn intent: ${JSON.stringify(exhaustive)}`);
      }
    }
  }
  return items.sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
}
