import type { EarnVaultPosition } from "@sdp/types/earn";
import type { Operation, OperationWithdrawalRequest } from "@sdp/types/operations";
import type { MessageKey } from "@/i18n/messages";

/**
 * Where a withdrawal waiting on its provider request can reopen its position's exit. The parent
 * decides which positions qualify and who may act; without it the feed offers no recovery.
 */
export interface EarnWithdrawalRecovery<Position extends Pick<EarnVaultPosition, "id">> {
  /** Positions the holdings list no longer offers an exit for. */
  positions: readonly Position[];
}

/**
 * A withdrawal whose provider request landed and has not resolved. An expired request keeps
 * this state, and its escrow returns only through a new withdrawal the API prepares.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it waits on its provider request.
 */
export function awaitsProviderRequest(operation: Operation): boolean {
  return (
    operation.kind === "earn.withdraw" &&
    operation.status === "settling" &&
    operation.resourceRef?.kind === "earn.withdrawal_request"
  );
}

/** Where an open provider request stands, as the strategy record, Activity and Strategies say. */
export type ProviderRequestState =
  /** Its payment window ended unpaid (`expired_cancelable`): its shares can come back. */
  | "ready"
  /** Its shares are set aside and the provider has not paid (`awaitsProviderRequest`). */
  | "waiting"
  /**
   * It ended, and SDP has yet to settle how (`closed_or_unknown`, or any end the withdrawal itself
   * has not reached): paid or returned, so nothing promises either.
   */
  | "checking"
  /** Its shares are on their way back (`cancelling`). */
  | "returning";

/** Each state in words, the same wherever a request is listed. */
export const PROVIDER_REQUEST_WORDS = {
  ready: "DashboardMarkets.strategyRecord.requestReady",
  waiting: "DashboardMarkets.strategyRecord.requestWaiting",
  checking: "DashboardMarkets.strategyRecord.requestChecking",
  returning: "DashboardMarkets.strategyRecord.requestReturning",
} as const satisfies Record<ProviderRequestState, MessageKey>;

/**
 * Where the provider request a withdrawal waits on stands: the request's own last recorded status,
 * as the API projects it (`result.withdrawalRequest`), never a deadline compared with a clock.
 *
 * @param operation - An operation from the shared feed.
 * @returns The state, or undefined for an operation that waits on no request.
 */
export function providerRequestState(operation: Operation): ProviderRequestState | undefined {
  if (!awaitsProviderRequest(operation)) return undefined;
  const status = operation.result?.withdrawalRequest?.status;
  switch (status) {
    case undefined:
    case "creating":
    case "pending":
    case "fulfillable":
      return "waiting";
    case "expired_cancelable":
      return "ready";
    case "cancelling":
      return "returning";
    case "closed_or_unknown":
    case "fulfilled":
    case "cancelled":
    case "failed":
      // Only a terminal operation establishes how its request ended.
      return "checking";
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled withdrawal request status: ${String(exhaustive)}`);
    }
  }
}

/**
 * Where a provider request stands once it no longer waits to be paid. What its route quoted no
 * longer stands then, so Activity says what was requested, and this state is the reason given
 * (`earnInFlightReasonKey`).
 *
 * @param operation - An operation from the shared feed.
 * @returns The state, or undefined while the quote stands: the request still waits to be paid, or
 *   the operation waits on none.
 */
export function requestPastWaiting(
  operation: Operation
): Exclude<ProviderRequestState, "waiting"> | undefined {
  const state = providerRequestState(operation);
  switch (state) {
    case undefined:
    case "waiting":
      return undefined;
    case "ready":
    case "checking":
    case "returning":
      return state;
    default: {
      const exhaustive: never = state;
      throw new Error(`Unhandled provider request state: ${String(exhaustive)}`);
    }
  }
}

/** A provider request whose payment window ended unpaid, dated by the end of that window. */
export type ExpiredWithdrawalRequest = OperationWithdrawalRequest & {
  sharesRecoverableAfter: string;
};

/**
 * The provider request of a withdrawal whose payment window ended unpaid, as the API last
 * recorded it (`expired_cancelable`, the record's Shares ready), never a deadline compared with a
 * clock: its shares can come back. The API dates a request once it observes it, before it can
 * expire, so an expired request always names when its window ended.
 *
 * @param operation - An operation from the shared feed.
 * @returns The expired request, or undefined for any other operation.
 */
export function expiredWithdrawalRequest(
  operation: Operation
): ExpiredWithdrawalRequest | undefined {
  const request = operation.result?.withdrawalRequest;
  if (!awaitsProviderRequest(operation) || request?.status !== "expired_cancelable") {
    return undefined;
  }
  const { sharesRecoverableAfter } = request;
  return sharesRecoverableAfter === null ? undefined : { ...request, sharesRecoverableAfter };
}

/**
 * The positions an Earn withdrawal names: its intent's, and the one SDP recorded for it, which
 * differs when the withdrawal named a discovered holding.
 *
 * @param operation - An operation from the shared feed.
 * @returns The position ids, none for a deposit.
 */
export function earnWithdrawalPositionIds(
  operation: Pick<Operation, "intent" | "result">
): string[] {
  if (operation.intent.kind !== "earn.withdraw") return [];
  const ids = new Set([operation.intent.positionId]);
  if (operation.result?.positionId) ids.add(operation.result.positionId);
  return [...ids];
}

/**
 * A withdrawal names its position by intent, or by the recorded one once SDP tracks it.
 *
 * @param operation - An operation from the shared feed.
 * @param positionId - The position to match.
 * @returns Whether the operation withdraws from that position.
 */
export function isWithdrawalPosition(
  operation: Pick<Operation, "intent" | "result">,
  positionId: string
): boolean {
  return earnWithdrawalPositionIds(operation).includes(positionId);
}

/**
 * The position a withdrawal waiting on its provider request reopens, where the parent offers
 * recovery for it: the rule behind the Strategies tab's link to that movement's Activity row, and
 * the first half of a review's Recovery options (`reviewRecoveryPosition`).
 *
 * @param operation - An operation from the shared feed.
 * @param recovery - The parent's recovery offer; without one nothing is recoverable.
 * @returns The position to reopen, or undefined when the operation offers no recovery.
 */
export function recoverableWithdrawalPosition<Position extends Pick<EarnVaultPosition, "id">>(
  operation: Operation,
  recovery: EarnWithdrawalRecovery<Position> | undefined
): Position | undefined {
  if (recovery === undefined || !awaitsProviderRequest(operation)) return undefined;
  return recovery.positions.find(({ id }) => isWithdrawalPosition(operation, id));
}

/**
 * The position a movement's review offers Recovery options for: one the parent offers recovery
 * for (`recoverableWithdrawalPosition`), or the position, still open, of a withdrawal whose
 * provider request ended unpaid (`expiredWithdrawalRequest`). Such a position keeps its own exit,
 * but a strategy no shelf lists has no record to offer Get shares back, and Needs action's row
 * for the request opens this review.
 *
 * @param operation - The movement under review.
 * @param recovery - The parent's recovery offer; without one nothing is recoverable.
 * @param positions - The custody positions read, undefined while it loads.
 * @returns The position to reopen, or undefined when the review offers no recovery.
 */
export function reviewRecoveryPosition<Position extends Pick<EarnVaultPosition, "closedAt" | "id">>(
  operation: Operation,
  recovery: EarnWithdrawalRecovery<Position> | undefined,
  positions: readonly Position[] | undefined
): Position | undefined {
  const escrowed = recoverableWithdrawalPosition(operation, recovery);
  if (escrowed !== undefined || recovery === undefined) return escrowed;
  if (expiredWithdrawalRequest(operation) === undefined) return undefined;
  return positions?.find(
    ({ closedAt, id }) => closedAt === null && isWithdrawalPosition(operation, id)
  );
}

/**
 * The first withdrawal in the feed that offers recovery, for a tab that links to its Activity
 * row without listing the feed.
 *
 * @param operations - The shared feed's operations, undefined before it has read.
 * @param recovery - The parent's recovery offer, as the review gets it.
 * @returns The withdrawal, or undefined while none waits or the feed has not loaded.
 */
export function firstRecoverableWithdrawal<Position extends Pick<EarnVaultPosition, "id">>(
  operations: readonly Operation[] | undefined,
  recovery: EarnWithdrawalRecovery<Position> | undefined
): Operation | undefined {
  return operations?.find(
    (operation) => recoverableWithdrawalPosition(operation, recovery) !== undefined
  );
}
