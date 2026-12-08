import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import {
  isMovementOperationStatus,
  type MovementOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import type { StatusTone } from "@sdp/ui/status-text";
import { EARN_OPERATION_STATUS_TONE, positionDisplayName } from "./earn-format";
import { isWithdrawalPosition } from "./earn-withdrawal-recovery";

/**
 * How a movement reads in a list: its direction joined to where it stands ("Depositing",
 * "Withdrawn"), the design's words, one per key in `DashboardEarn.movementStatus`.
 */
type EarnMovementWord =
  | "depositing"
  | "deposited"
  | "depositFailed"
  | "withdrawing"
  | "withdrawn"
  | "withdrawalFailed"
  | "sharesReturned"
  | "recovered"
  | "cancelled";

/** A movement's word and the tone it reads in, for its `StatusText`. */
interface EarnMovementStatusText {
  word: EarnMovementWord;
  tone: StatusTone;
}

/**
 * Whether an operation moved, or set out to move, anything. A preparation (`prepared`) is a
 * review nobody submitted: closing the dialog leaves it so, and nothing left the wallet, so a
 * list of movements leaves it out.
 */
export function isEarnMovement<T extends Pick<Operation, "status">>(
  operation: T
): operation is EarnMovement<T> {
  return isMovementOperationStatus(operation.status);
}

/** An operation that moved, or set out to move, anything (`isEarnMovement`). */
export type EarnMovement<T extends Pick<Operation, "status"> = Operation> = T & {
  status: MovementOperationStatus;
};

/**
 * The direction a movement reads by where no read names what it moved money in: Deposit or
 * Withdraw.
 *
 * @param operation - The operation behind the movement.
 * @returns The direction's message key.
 */
export function earnMovementKindKey(operation: Pick<Operation, "kind">) {
  return operation.kind === "earn.deposit"
    ? ("DashboardEarn.core.deposit" as const)
    : ("DashboardEarn.core.withdraw" as const);
}

/**
 * What a movement moved money in, by the one rule every Earn list names it by: a deposit by the
 * strategy it entered; a withdrawal by its position (`positionDisplayName`), else by the strategy
 * SDP recorded for it when the read no longer holds the position.
 *
 * @param operation - The operation behind the movement.
 * @param strategies - The shelf read.
 * @param positions - The positions read.
 * @returns Its name, undefined when neither read has it, and the strategy and position matched.
 */
export function earnMovementHolding<
  Strategy extends Pick<EarnStrategy, "id" | "name">,
  Position extends Pick<EarnVaultPosition, "id" | "label" | "providerReference">,
>(
  operation: Pick<Operation, "intent" | "result">,
  strategies: readonly Strategy[] | undefined,
  positions: readonly Position[] | undefined
): { name: string | undefined; strategy: Strategy | undefined; position: Position | undefined } {
  const { intent } = operation;
  const strategyId =
    intent.kind === "earn.deposit" ? intent.strategyId : operation.result?.strategyId;
  const strategy = strategies?.find(({ id }) => id === strategyId);
  const position = positions?.find(({ id }) => isWithdrawalPosition(operation, id));
  return { name: position ? positionDisplayName(position) : strategy?.name, strategy, position };
}

/**
 * A movement's word, from its kind, status and settlement outcome alone, never from which result
 * fields happen to be present. Work in flight reads Depositing or Withdrawing whether SDP or the
 * provider is moving it. A queued withdrawal the provider cancelled reads Shares returned, a
 * selected recovery that released held assets reads Recovered, and a preparation cancelled before
 * submission reads Cancelled. Each word reads in its status's tone (`EARN_OPERATION_STATUS_TONE`)
 * but Recovered, which hands back what was held rather than paying out, so it reads plain.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @returns Its word and tone.
 */
export function earnMovementStatus(
  operation: EarnMovement<Pick<Operation, "kind" | "status" | "result">>
): EarnMovementStatusText {
  const { kind } = operation;
  const deposit = kind === "earn.deposit";
  const outcome = operation.result?.settlementOutcome ?? null;
  let word: EarnMovementWord;
  switch (operation.status) {
    case "queued":
    case "awaiting_signature":
    case "submitted":
    case "settling":
      word = deposit ? "depositing" : "withdrawing";
      break;
    case "completed":
      switch (kind) {
        case "earn.deposit":
          word = "deposited";
          break;
        case "earn.withdraw":
          word = outcome === "recovered" ? "recovered" : "withdrawn";
          break;
        default: {
          const exhaustive: never = kind;
          throw new Error(`Unhandled operation kind: ${String(exhaustive)}`);
        }
      }
      break;
    case "failed":
      word = deposit ? "depositFailed" : "withdrawalFailed";
      break;
    case "cancelled":
      word = !deposit && outcome === "cancelled" ? "sharesReturned" : "cancelled";
      break;
    default: {
      const exhaustive: never = operation.status;
      throw new Error(`Unhandled operation status: ${String(exhaustive)}`);
    }
  }
  return {
    word,
    tone: word === "recovered" ? "neutral" : EARN_OPERATION_STATUS_TONE[operation.status],
  };
}
