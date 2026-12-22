import type { EarnVaultPosition } from "@sdp/types/earn";
import {
  isMovementOperationStatus,
  isSdpProgressOperationStatus,
  isTerminalOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import { compareUnsignedDecimals, sumDecimalStrings } from "./earn-decimal";
import {
  earnWithdrawalPositionIds,
  isCancellingExit,
  isDelayedExit,
  isPendingExit,
  isWithdrawalPosition,
  movementRecoveryRoute,
  movementTokenAmount,
} from "./earn-movement-status";

/**
 * What a position's withdrawals have waiting with their provider. The shares left the wallet and
 * nothing is paid yet, so the position still counts it.
 */
export interface EarnPendingExit {
  /** In the strategy's deposit token. Absent while the provider sets the amount when it pays. */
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
    const requestId = operation.terms.selectedOptionId?.split(":", 2)[1];
    return requestId === undefined
      ? earnWithdrawalPositionIds(operation).some((id) => positionIds.includes(id))
      : requestId === withdrawal.resourceRef?.id;
  });
}

/**
 * The feed with each withdrawal a cancellation is taking back marked as SDP marks it once it
 * records the cancellation. Every list then reads Cancelling, and offers no second Cancel, from
 * the moment one is submitted.
 *
 * @param operations - The feed's operations.
 * @returns The same operations, those withdrawals marked.
 */
export function markCancellationsUnderWay(operations: readonly Operation[]): Operation[] {
  return operations.map((operation) => {
    const cancellation = cancellationUnderWay(operation, operations);
    return cancellation === undefined || isCancellingExit(operation)
      ? operation
      : { ...operation, canCancel: false, cancelRequestedAt: cancellation.createdAt };
  });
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
  const takenBack = operations.filter((operation) => {
    const cancellation = cancellationUnderWay(operation, operations);
    return cancellation !== undefined && ids.includes(cancellation.id);
  });
  return [...new Set([...ids, ...takenBack.map(({ id }) => id)])];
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
 * What a pending withdrawal pays, in the strategy's own token: the amount it asked for in that
 * token, as every list shows it, else its quote.
 *
 * @param withdrawal - An operation from the shared feed.
 * @returns The amount, null while its provider sets it as it pays.
 */
export function pendingExitAmount(withdrawal: Operation): Operation["terms"]["estimate"] {
  const { estimate } = withdrawal.terms;
  const asked = movementTokenAmount(withdrawal);
  return estimate && asked?.mint === estimate.mint ? asked : estimate;
}

/** What it counts for: nothing once it closed with no outcome known, since it may be paid. */
function pendingValue(withdrawal: Operation): string | undefined {
  const closed = withdrawal.result?.withdrawalRequest?.status === "closed_or_unknown";
  return closed ? undefined : pendingExitAmount(withdrawal)?.value;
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
    const known = values.filter((value) => value !== undefined);
    pending.set(id, known.length === 0 ? {} : { tokenValue: sumDecimalStrings(known) });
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
 * @returns The position, with `pendingExit` null when it has none.
 */
export function withPendingExit<
  Position extends { id: string; pendingExit?: EarnPendingExit | null },
>(position: Position, exits: EarnExitsUnderWay | undefined): Position {
  if (exits === undefined || position.pendingExit !== undefined) return position;
  return { ...position, pendingExit: exits.pending.get(position.id) ?? null };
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
