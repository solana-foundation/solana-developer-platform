import type { EarnVaultPosition } from "@sdp/types/earn";
import { requestIdOfOption } from "@sdp/types/earn-withdrawal-routes";
import {
  isMovementOperationStatus,
  isSdpProgressOperationStatus,
  isTerminalOperationStatus,
  type Operation,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { MessageKey } from "@/i18n/messages";
import { compareUnsignedDecimals, sumDecimalStrings } from "./earn-decimal";
import {
  type EarnMovement,
  earnWithdrawalPositionIds,
  isCancellingExit,
  isDelayedExit,
  isPendingExit,
  isWithdrawalPosition,
  movementRecoveryRoute,
  movementTokenAmount,
  requestPastWaiting,
} from "./earn-movement-status";

/**
 * What a position's withdrawals have waiting with their provider. The shares left the wallet and
 * nothing is paid yet, so the position still counts it.
 */
export interface EarnPendingExit {
  /** In the strategy's deposit token. Absent while any amount waits for its provider to pay it. */
  readonly tokenValue?: string;
}

/** The delayed withdrawals one answer of the feed has under way, by the position each leaves. */
export interface EarnExitsUnderWay {
  /** Positions SDP is sending a withdrawal from. */
  readonly leaving: ReadonlySet<string>;
  /** Positions a withdrawal is being taken back into. */
  readonly returning: ReadonlySet<string>;
  /** What each position has with its provider (`isPendingExit`). */
  readonly pending: ReadonlyMap<string, EarnPendingExit>;
  /** Changes with any of them, so a read begun under one answer is never shared with the next. */
  readonly key: string;
}

/** Whether an operation is cancelling a withdrawal: submitted, and not ended. */
function isCancellationInFlight(operation: Operation): boolean {
  return (
    isMovementOperationStatus(operation.status) &&
    !isTerminalOperationStatus(operation.status) &&
    movementRecoveryRoute(operation) !== undefined
  );
}

/**
 * The operation cancelling a withdrawal, from its submission until it ends. Lists show the
 * withdrawal alone, so whatever its cancellation waits on (a custody approval) shows there.
 *
 * @param withdrawal - The withdrawal it takes back.
 * @param operations - The shared feed, undefined while it loads.
 * @returns The cancellation, undefined when none is under way.
 */
export function cancellationUnderWay(
  withdrawal: Operation,
  operations: readonly Operation[] | undefined
): Operation | undefined {
  if (!isPendingExit(withdrawal)) return undefined;
  const positionIds = earnWithdrawalPositionIds(withdrawal);
  return operations?.find((operation) => {
    if (!isCancellationInFlight(operation)) return false;
    // A queued request's cancellation names it. A redemption's takes back the one its position
    // has open.
    const option = preparedWithdrawalOption(operation);
    const requestId = option && requestIdOfOption(option.id);
    return requestId === null
      ? positionIds.some((id) => isWithdrawalPosition(operation, id))
      : requestId === withdrawal.resourceRef?.id;
  });
}

/**
 * Why a movement under way stands where it does, as Activity and a Strategies position say under
 * its word: what its status waits on, or its cancellation's while one takes it back. A withdrawal
 * stays `settling` after its request closes, so once SDP is checking the outcome the reason says
 * that, never that the provider has yet to pay.
 *
 * @param movement - A movement that has not ended (`isEarnMovementInFlight`).
 * @param operations - The shared feed, undefined while it loads.
 * @returns The reason's message key, undefined for an expired withdrawal, whose word says it.
 */
export function earnInFlightReasonKey(
  movement: EarnMovement,
  operations: readonly Operation[] | undefined
): MessageKey | undefined {
  const request = requestPastWaiting(movement);
  if (request === "ready") return undefined;
  if (request === "checking") return "DashboardMarkets.strategyRecord.requestChecking";
  const { status } = cancellationUnderWay(movement, operations) ?? movement;
  return `DashboardEarn.core.status.${status}`;
}

/**
 * Operations to read, with the withdrawal each cancellation among them takes back: landing ends
 * both, so one answer carries both and no list shows one ended without the other.
 *
 * @param ids - The operations to read.
 * @param operations - The shared feed, undefined while it loads.
 * @returns Their ids, then those withdrawals'.
 */
export function withWithdrawalsTakenBack(
  ids: readonly string[],
  operations: readonly Operation[] = []
): string[] {
  const asked = new Set(ids);
  const takenBack = operations.filter((operation) => {
    const cancellation = cancellationUnderWay(operation, operations);
    return cancellation !== undefined && asked.has(cancellation.id);
  });
  return [...new Set([...asked, ...takenBack.map(({ id }) => id)])];
}

/**
 * Whether a pending withdrawal can be cancelled now. The one rule behind every Cancel: a
 * position's row, the strategy's page and a link that opens it there.
 *
 * @param withdrawal - An operation from the shared feed.
 * @returns Whether to offer Cancel.
 */
export function canCancelWithdrawal(withdrawal: Operation): boolean {
  return withdrawal.canCancel && isPendingExit(withdrawal);
}

/**
 * The withdrawal a position's Cancel takes back: its newest that can be cancelled.
 *
 * @param positionId - The position it leaves.
 * @param operations - The shared feed, newest first, undefined while it loads.
 * @returns The withdrawal, undefined when none can be cancelled.
 */
export function cancellableWithdrawal(
  positionId: string,
  operations: readonly Operation[] | undefined
): Operation | undefined {
  return operations?.find(
    (operation) => isWithdrawalPosition(operation, positionId) && canCancelWithdrawal(operation)
  );
}

/**
 * Show what was requested. The provider can apply a discount or reprice
 * the request when it lands.
 *
 * @param withdrawal - An operation from the shared feed.
 * @returns The amount, null while its provider sets it as it pays.
 */
export function pendingExitAmount(withdrawal: Operation): Operation["terms"]["estimate"] {
  const { estimate } = withdrawal.terms;
  const asked = movementTokenAmount(withdrawal);
  return estimate && asked?.mint === estimate.mint ? asked : estimate;
}

/**
 * What its provider is set to pay: the amount SDP observed on the request, else what the route
 * quoted. Only a settled amount proves a payout.
 *
 * @param withdrawal - An operation from the shared feed.
 * @returns The amount, null while its provider sets it as it pays.
 */
export function pendingExitQuote({
  result,
  terms,
}: Pick<Operation, "result" | "terms">): Operation["terms"]["estimate"] {
  return result?.requestAmount ?? terms.estimate;
}

/** What it counts for: unknown once it closed with no outcome yet, since it may be paid already. */
function pendingValue(withdrawal: Operation): string | undefined {
  if (withdrawal.result?.withdrawalRequest?.status === "closed_or_unknown") return undefined;
  return pendingExitQuote(withdrawal)?.value;
}

/**
 * Reads the delayed withdrawals under way from the shared feed.
 *
 * @param operations - The shared feed, undefined while it loads.
 * @returns The withdrawals under way, undefined while the feed is unread.
 */
export function earnExitsUnderWay(
  operations: readonly Operation[] | undefined
): EarnExitsUnderWay | undefined {
  if (operations === undefined) return undefined;
  const leaving = new Set<string>();
  const returning = new Set<string>();
  const amounts = new Map<string, (string | undefined)[]>();
  for (const operation of operations) {
    const cancelling = isCancellationInFlight(operation) || isCancellingExit(operation);
    const sending = isSdpProgressOperationStatus(operation.status) && isDelayedExit(operation);
    for (const id of earnWithdrawalPositionIds(operation)) {
      if (cancelling) returning.add(id);
      if (sending) leaving.add(id);
      if (isPendingExit(operation))
        amounts.set(id, [...(amounts.get(id) ?? []), pendingValue(operation)]);
    }
  }
  const pending = new Map<string, EarnPendingExit>();
  for (const [id, values] of amounts) {
    const known = values.every((value) => value !== undefined);
    pending.set(id, known ? { tokenValue: sumDecimalStrings(values) } : {});
  }
  const key = JSON.stringify([[...leaving], [...returning], [...pending]]);
  return { leaving, returning, pending, key };
}

/**
 * A position with what its withdrawals have pending. The answer a read began under stays with
 * it: a later one can already count shares that read still shows in the wallet.
 *
 * @param position - The position as read.
 * @param exits - The withdrawals under way when its read began, undefined while unread.
 * @param previous - Last read with a known pending balance, if available.
 * @returns The position, with `pendingExit` null when it has none.
 */
export function withPendingExit<
  Position extends { id: string; pendingExit?: EarnPendingExit | null },
>(
  position: Position,
  exits: EarnExitsUnderWay | undefined,
  previous?: HeldUnits & { pendingExit?: EarnPendingExit | null }
): Position {
  if (exits === undefined || position.pendingExit !== undefined) return position;
  const pendingExit = exits.pending.get(position.id) ?? null;
  // The wallet can show returned shares or wYLDS before the cancellation settles.
  // An unpriced read cannot become a trusted baseline on the next poll.
  if (
    pendingExit &&
    exits.returning.has(position.id) &&
    (previous?.pendingExit?.tokenValue === undefined || heldUnits(previous) === undefined)
  )
    return { ...position, pendingExit: {} };
  return { ...position, pendingExit };
}

type HeldUnits = Pick<EarnVaultPosition, "id" | "shares" | "parIntermediate">;

/** Shares and any par intermediate together: an exit or its cancellation moves one of the two. */
function heldUnits({ shares, parIntermediate }: HeldUnits): string | undefined {
  return shares === undefined
    ? undefined
    : sumDecimalStrings([shares, parIntermediate?.amount ?? "0"]);
}

/**
 * Whether a read caught a transaction before the feed reported it: the position holds less while
 * a withdrawal is on its way out, or more while one is being taken back. Shown then, the money
 * would go missing, or count twice, until the feed caught up.
 *
 * @param position - The position as just read.
 * @param shown - The copy shown now.
 * @param exits - The withdrawals under way when the read began.
 * @returns Whether to keep the copy until the next read.
 */
export function isReadAheadOfFeed(
  position: HeldUnits,
  shown: HeldUnits,
  exits: EarnExitsUnderWay | undefined
): boolean {
  const now = heldUnits(position);
  const before = heldUnits(shown);
  if (exits === undefined || now === undefined || before === undefined) return false;
  const change = compareUnsignedDecimals(now, before);
  return (
    (change === -1 && exits.leaving.has(position.id)) ||
    (change === 1 && exits.returning.has(position.id))
  );
}
