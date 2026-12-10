import type { Operation } from "@sdp/types/operations";
import { failedByExpiry } from "./earn-movement-status";
import { earnWithdrawalPositionIds, expiredWithdrawalRequest } from "./earn-withdrawal-recovery";

/** Why an Earn operation waits on its owner. */
export type EarnNeedsYouReason =
  /** The latest deposit from a wallet into a strategy failed. */
  | "deposit_failed"
  /** The latest deposit from a wallet into a strategy expired unconfirmed: nothing moved. */
  | "deposit_expired"
  /** A custody withdrawal's provider request ended unpaid, so its shares can come back. */
  | "withdrawal_not_paid"
  /** The latest withdrawal from a position waits for its owner to pick a recovery route. */
  | "choose_route";

/** One thing in Earn that waits on a person, and since when. */
export interface EarnNeedsYouItem {
  operation: Operation;
  reason: EarnNeedsYouReason;
  /**
   * When the wait began (ISO 8601): the failure, the end of an unpaid request's payment window,
   * or the recovery's preparation.
   */
  since: string;
  /**
   * The route choice waiting on an unpaid request's position, which the request's row answers:
   * Get shares back takes it up on the record, and with no record the row opens its review.
   */
  routeChoice?: Operation;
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

/** The latest operation of each attempt (`attemptKey`), the only one that counts. */
function latestAttempts(operations: readonly Operation[]): Operation[] {
  const latest = new Map<string, Operation>();
  for (const operation of operations) {
    const key = attemptKey(operation);
    if (isNewer(operation, latest.get(key))) latest.set(key, operation);
  }
  return [...latest.values()];
}

/** A withdrawal waiting for its owner to pick a recovery route (`select_option`). */
function awaitsRouteChoice(operation: Operation): boolean {
  return (
    operation.kind === "earn.withdraw" &&
    operation.status === "prepared" &&
    operation.nextAction?.type === "select_option"
  );
}

/**
 * The route choice waiting on each position: the latest withdrawal from it, where that waits for
 * its owner to pick a recovery route (`select_option`), under every position it names. Get shares
 * back answers it rather than preparing another, whether or not Needs action lists it.
 *
 * @param operations - The shared feed's operations.
 * @returns The waiting route choice by position id.
 */
export function earnRouteChoicesByPosition(
  operations: readonly Operation[]
): ReadonlyMap<string, Operation> {
  return routeChoicesByPosition(latestAttempts(operations));
}

/** `earnRouteChoicesByPosition` over attempts already narrowed to the latest of each. */
function routeChoicesByPosition(latest: readonly Operation[]): ReadonlyMap<string, Operation> {
  const byPosition = new Map<string, Operation>();
  for (const operation of latest) {
    if (!awaitsRouteChoice(operation)) continue;
    for (const id of earnWithdrawalPositionIds(operation)) byPosition.set(id, operation);
  }
  return byPosition;
}

/**
 * One item per custody withdrawal whose provider request ended unpaid, waiting since its payment
 * window ended, with the route choice waiting on its position.
 */
function unpaidRequestItems(
  operations: readonly Operation[],
  routeChoices: ReadonlyMap<string, Operation>
): EarnNeedsYouItem[] {
  const items: EarnNeedsYouItem[] = [];
  for (const operation of operations) {
    const request = expiredWithdrawalRequest(operation);
    const source = operation.result?.source;
    if (request === undefined || source === undefined || !("walletId" in source)) continue;
    items.push({
      operation,
      reason: "withdrawal_not_paid",
      since: request.sharesRecoverableAfter ?? operation.updatedAt,
      routeChoice: earnWithdrawalPositionIds(operation)
        .map((id) => routeChoices.get(id))
        .find((choice) => choice !== undefined),
    });
  }
  return items;
}

/**
 * What in Earn waits on a person, oldest wait first. It reads the operations feed alone, with no
 * store of its own, so an item leaves on the read that resolves it:
 * - **A withdrawal not paid**: one row per custody withdrawal whose provider request ended unpaid
 *   (`expiredWithdrawalRequest`), waiting since its payment window ended. Each request counts,
 *   whatever came after it on its position, since a newer withdrawal leaves its shares set aside.
 *   It leaves once its shares are returning or back. An owner wallet's request is its owner's.
 * - **A failed or expired deposit**: the latest deposit from a wallet into a strategy failed, or
 *   expired unconfirmed, though not one its owner cancelled. A newer attempt replaces it.
 * - **A route to choose**: the latest withdrawal from a position waits for its owner to pick a
 *   recovery route (`select_option`). On a position an unpaid request lists, that row answers it
 *   (`routeChoice`), so it lists once.
 *
 * A preparation closed unsigned is not listed: nothing moved, and the dialog leaves it
 * `prepared`. The feed holds active work, the newest page of history and any older page a
 * reader loaded, so a failure older than what it holds drops out until Activity loads its page.
 *
 * @param operations - The shared feed's operations.
 * @returns The waiting items, oldest first.
 */
export function earnNeedsYouItems(operations: readonly Operation[]): EarnNeedsYouItem[] {
  const latest = latestAttempts(operations);
  const items = unpaidRequestItems(operations, routeChoicesByPosition(latest));
  const unpaidPositions = new Set(
    items.flatMap(({ operation }) => earnWithdrawalPositionIds(operation))
  );
  for (const operation of latest) {
    const { intent } = operation;
    switch (intent.kind) {
      case "earn.deposit":
        // A deposit its owner cancelled can still end `failed`; it waits on no one.
        if (operation.status === "failed" && operation.cancelRequestedAt === null)
          items.push({
            operation,
            reason: failedByExpiry(operation) ? "deposit_expired" : "deposit_failed",
            since: operation.updatedAt,
          });
        break;
      case "earn.withdraw":
        if (
          awaitsRouteChoice(operation) &&
          !earnWithdrawalPositionIds(operation).some((id) => unpaidPositions.has(id))
        )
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
