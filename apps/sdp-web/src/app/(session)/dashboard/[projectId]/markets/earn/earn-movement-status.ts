import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  earnTransactionFailureCodeSchema,
  isAwaitingSubmission,
  isMovementOperationStatus,
  isSdpProgressOperationStatus,
  isTerminalOperationStatus,
  type MovementOperationStatus,
  type Operation,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { StatusTone } from "@sdp/ui/status-text";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import {
  EARN_OPERATION_STATUS_TONE,
  formatIntentAmount,
  formatShareAmount,
  formatTickerAmount,
  positionDisplayName,
} from "./earn-format";
import { earnStrategyReferenceKey } from "./earn-strategy";

/**
 * How a movement reads in a list: its direction joined to where it stands ("Depositing",
 * "Withdrawal pending"), the design's words, one per key in `DashboardEarn.movementStatus`.
 */
export const EARN_MOVEMENT_WORDS = [
  "depositing",
  "depositPending",
  "deposited",
  "depositFailed",
  "expired",
  "withdrawing",
  "withdrawalPending",
  "checkingOutcome",
  "withdrawalExpired",
  "withdrawn",
  "withdrawalFailed",
  "cancelling",
  "cancelled",
] as const;

/** One of a movement's words (`EARN_MOVEMENT_WORDS`). */
export type EarnMovementWord = (typeof EARN_MOVEMENT_WORDS)[number];

/** SDP's verdict on a signed transaction that went nowhere: it never ran, or it landed and failed. */
const { TRANSACTION_EXPIRED, TRANSACTION_FAILED } = earnTransactionFailureCodeSchema.enum;

/**
 * Whether an operation failed because its signed transaction never ran before its blockhash
 * expired (`TRANSACTION_EXPIRED`): nothing moved, so Activity reads it Expired and Needs action
 * Deposit expired, never as a failure.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it failed by expiring.
 */
export function failedByExpiry(operation: Pick<Operation, "status" | "error">): boolean {
  return operation.status === "failed" && operation.error?.code === TRANSACTION_EXPIRED;
}

/**
 * Whether an operation's transaction landed and failed (`TRANSACTION_FAILED`). A movement's
 * message is then the program's own error, an instruction's index and a code, so every surface
 * says what it means instead.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it failed on chain.
 */
export function failedOnChain(operation: Pick<Operation, "status" | "error">): boolean {
  return operation.status === "failed" && operation.error?.code === TRANSACTION_FAILED;
}

/**
 * What is wrong with work still under way. While something is, no line promises when it pays and
 * its toast stays open. Work that ended says why as its outcome instead.
 *
 * @param operation - An operation from the shared feed.
 * @returns The error, or null while nothing is wrong or once the work ended.
 */
export function errorUnderWay(operation: Pick<Operation, "status" | "error">): Operation["error"] {
  return isTerminalOperationStatus(operation.status) ? null : operation.error;
}

/** A movement's word and the tone it reads in, for its `StatusText`. */
interface EarnMovementStatusText {
  word: EarnMovementWord;
  tone: StatusTone;
}

/** What tells a movement from a preparation or a cancellation. */
type EarnMovementIdentity = Pick<Operation, "status" | "nextAction" | "terms">;

/** What says where a movement stands: with SDP, with its provider, or being cancelled. */
type EarnMovementProgress = EarnMovementIdentity &
  Pick<Operation, "kind" | "resourceRef" | "canCancel" | "cancelRequestedAt">;

/**
 * Whether an operation moved, or set out to move, anything. A preparation (`prepared`) is a
 * review nobody submitted: closing the dialog leaves it so, and nothing left the wallet, so a
 * list of movements leaves it out. The operation that cancels a withdrawal is left out too: the
 * withdrawal it takes back reads Cancelling, then Cancelled, so one withdrawal stays one row.
 */
export function isEarnMovement<T extends EarnMovementIdentity>(
  operation: T
): operation is EarnMovement<T> {
  return (
    isMovementOperationStatus(operation.status) && movementRecoveryRoute(operation) === undefined
  );
}

/** An operation that moved, or set out to move, anything (`isEarnMovement`). */
export type EarnMovement<T extends EarnMovementIdentity = Operation> = T & {
  status: MovementOperationStatus;
};

/**
 * Whether a movement is still moving money: queued, waiting on a signature, submitted or
 * settling with its provider.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it is a movement that has not ended.
 */
export function isEarnMovementInFlight<T extends EarnMovementIdentity>(
  operation: T
): operation is EarnMovement<T> {
  return isEarnMovement(operation) && !isTerminalOperationStatus(operation.status);
}

/**
 * Whether a withdrawal's provider pays it later. An instant exit pays in its own transaction, and
 * so does the operation that cancels a withdrawal.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether its provider holds it between the two.
 */
export function isDelayedExit(
  operation: Pick<Operation, "kind" | "nextAction" | "terms">
): boolean {
  return (
    operation.kind === "earn.withdraw" &&
    preparedWithdrawalOption(operation)?.settlement !== "instant"
  );
}

/**
 * Whether a withdrawal waits on its provider: sent, and not paid, cancelled or failed yet. The
 * one rule behind every Withdrawal pending. An instant exit still settling waits on SDP to read
 * it, never on a provider.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether its provider still holds it.
 */
export function isPendingExit(operation: EarnMovementProgress): boolean {
  return operation.status === "settling" && isDelayedExit(operation);
}

/**
 * Whether a pending withdrawal is being cancelled: its cancellation was accepted and has not
 * ended. Only a request can be taken back; an order that landed after someone asked its custody
 * provider to stop it still pays out.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it reads Cancelling.
 */
export function isCancellingExit(operation: EarnMovementProgress): boolean {
  return (
    isPendingExit(operation) &&
    operation.resourceRef?.kind === "earn.withdrawal_request" &&
    operation.cancelRequestedAt !== null &&
    !operation.canCancel
  );
}

/** Where a withdrawal its provider holds stands, as the record, Activity and Strategies say. */
export type ProviderRequestState =
  /** Its payment window ended unpaid (`expired_cancelable`), so it is there to cancel. */
  | "ready"
  /** Its provider holds it and has not paid (`isPendingExit`). */
  | "waiting"
  /**
   * It ended, and SDP has yet to settle how (`closed_or_unknown`, or any end the withdrawal itself
   * has not reached): paid or returned, so nothing promises either.
   */
  | "checking"
  /** It is being cancelled (`isCancellingExit`). */
  | "returning";

/** One label and tone per request state across Activity, Strategies and review. */
export const REQUEST_STATE_STATUS = {
  ready: { word: "withdrawalExpired", tone: "attention" },
  waiting: { word: "withdrawalPending", tone: "progress" },
  checking: { word: "checkingOutcome", tone: "progress" },
  returning: { word: "cancelling", tone: "progress" },
  returned: { word: "cancelled", tone: "neutral" },
} as const satisfies Record<ProviderRequestState | "returned", EarnMovementStatusText>;

/**
 * Where a withdrawal its provider holds stands: the request's own last recorded status, as the API
 * projects it (`result.withdrawalRequest`), never a deadline compared with a clock.
 *
 * @param operation - An operation from the shared feed.
 * @returns The state, or undefined for one no provider holds.
 */
export function providerRequestState(
  operation: EarnMovementProgress & Pick<Operation, "result">
): ProviderRequestState | undefined {
  if (!isPendingExit(operation)) return undefined;
  if (isCancellingExit(operation)) return "returning";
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
 * Where a pending withdrawal stands once it no longer waits to be paid. What its route quoted no
 * longer stands then, so Activity says what was requested.
 *
 * @param operation - An operation from the shared feed.
 * @returns The state, or undefined while the quote stands: the withdrawal still waits to be paid,
 *   or no provider holds it.
 */
export function requestPastWaiting(
  operation: Parameters<typeof providerRequestState>[0]
): Exclude<ProviderRequestState, "waiting"> | undefined {
  const state = providerRequestState(operation);
  return state === "waiting" ? undefined : state;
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

/** The position a deposit adds to, or undefined when it opens one. */
type EarnTopUpPosition = (
  intent: Extract<Operation["intent"], { kind: "earn.deposit" }>
) => string | undefined;

/**
 * Finds the position a deposit tops up before SDP records it: the one its custody wallet already
 * holds in its strategy. SDP names a deposit's position only once its signed transaction lands,
 * so a top-up still queued or waiting on a signature has no `result` to read it from.
 *
 * @param positions - The positions a list shows.
 * @param strategies - The shelf, to read a deposit's strategy as its provider and reference.
 * @returns The lookup; a first deposit, or one from an owner address, finds nothing.
 */
export function earnTopUpPosition(
  positions: readonly Pick<
    EarnVaultPosition,
    "custodyWalletId" | "id" | "provider" | "providerReference"
  >[],
  strategies: readonly Pick<EarnStrategy, "id" | "provider" | "providerReference">[] | undefined
): EarnTopUpPosition {
  const holding = (walletId: string, provider: string, providerReference: string) =>
    JSON.stringify([walletId, provider, providerReference]);
  const positionByHolding = new Map<string, string>();
  for (const position of positions) {
    const key = holding(position.custodyWalletId, position.provider, position.providerReference);
    if (!positionByHolding.has(key)) positionByHolding.set(key, position.id);
  }
  const strategyById = new Map(strategies?.map((strategy) => [strategy.id, strategy] as const));
  return ({ source, strategyId }) => {
    const strategy = strategyById.get(strategyId);
    if (strategy === undefined || !("walletId" in source)) return undefined;
    return positionByHolding.get(
      holding(source.walletId, strategy.provider, strategy.providerReference)
    );
  };
}

/**
 * Each position's newest movement still under way, from the shared feed (newest first): a
 * withdrawal by the position it names, a deposit by the position SDP records it settling into or,
 * before SDP records one, the position it tops up. A position with none has nothing moving.
 *
 * @param operations - The shared feed, undefined while it loads.
 * @param topUpPosition - Finds a deposit's position before SDP records it (`earnTopUpPosition`).
 * @returns The in-flight movement per position id.
 */
export function earnInFlightMovementByPosition(
  operations: readonly Operation[] | undefined,
  topUpPosition?: EarnTopUpPosition
): ReadonlyMap<string, EarnMovement> {
  const byPosition = new Map<string, EarnMovement>();
  for (const operation of operations ?? []) {
    if (!isEarnMovementInFlight(operation)) continue;
    const positionIds =
      operation.intent.kind === "earn.withdraw"
        ? earnWithdrawalPositionIds(operation)
        : [operation.result?.positionId ?? topUpPosition?.(operation.intent)];
    for (const id of positionIds) {
      if (id !== undefined && !byPosition.has(id)) byPosition.set(id, operation);
    }
  }
  return byPosition;
}

/** Strategies custody movements are under way in, by `earnStrategyReferenceKey` and mover. */
export interface EarnStrategiesInFlight {
  /** SDP's own pipeline is moving one: queued, signing or confirming. */
  sdp: ReadonlySet<string>;
  /** One waits on its provider (`settling`), which can take days. */
  provider: ReadonlySet<string>;
}

/**
 * The strategies custody movements in the shared feed are under way in: a deposit by the shelf
 * strategy it enters, a withdrawal by the position it names. A movement from an owner address
 * touches no custody holding, so neither set names it.
 *
 * @param operations - The shared feed, undefined while it loads.
 * @param strategies - The shelf, to read a deposit's strategy.
 * @param positions - The custody positions read, to read a withdrawal's strategy.
 * @returns The strategies SDP is moving money in, and those waiting on their provider.
 */
export function earnCustodyStrategiesInFlight(
  operations: readonly Operation[] | undefined,
  strategies: readonly Pick<EarnStrategy, "id" | "provider" | "providerReference">[] | undefined,
  positions: readonly Pick<EarnVaultPosition, "id" | "provider" | "providerReference">[] | undefined
): EarnStrategiesInFlight {
  const strategyById = new Map(strategies?.map((strategy) => [strategy.id, strategy] as const));
  const positionById = new Map(positions?.map((position) => [position.id, position] as const));
  const sdp = new Set<string>();
  const provider = new Set<string>();
  for (const operation of operations ?? []) {
    let mover: Set<string>;
    if (isSdpProgressOperationStatus(operation.status)) mover = sdp;
    else if (operation.status === "settling") mover = provider;
    else continue;
    const { intent } = operation;
    const holdings =
      intent.kind === "earn.deposit"
        ? ["walletId" in intent.source ? strategyById.get(intent.strategyId) : undefined]
        : earnWithdrawalPositionIds(operation).map((id) => positionById.get(id));
    for (const holding of holdings) {
      if (holding) mover.add(earnStrategyReferenceKey(holding.provider, holding.providerReference));
    }
  }
  return { sdp, provider };
}

/**
 * The direction a movement reads by, as its Activity row says it: Deposit or Withdrawal. It
 * titles the review, and names a movement where no read has what it moved money in.
 *
 * @param operation - The operation behind the movement.
 * @returns The direction's message key.
 */
export function earnMovementKindKey(operation: Pick<Operation, "kind">) {
  return operation.kind === "earn.deposit"
    ? ("DashboardEarn.activity.deposit" as const)
    : ("DashboardEarn.activity.withdrawal" as const);
}

/**
 * The movement SDP recorded for an operation, by the id its transaction's page opens on. A queued
 * withdrawal's is its payout, which only its result names.
 *
 * @param operation - The operation behind the movement.
 * @returns The movement's id, undefined until SDP records one.
 */
export function recordedMovementId({
  resourceRef,
  result,
}: Pick<Operation, "resourceRef" | "result">): string | undefined {
  return resourceRef?.kind === "earn.movement" ? resourceRef.id : result?.movementId;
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
 * The strategy a movement moved money in, for the row to open: a deposit's, the one SDP recorded
 * for a withdrawal, else the strategy its position holds, matched by provider and reference as
 * a top-up's position is (`earnTopUpPosition`). A withdrawal SDP has not recorded names no
 * strategy, so its position is the only way to it.
 *
 * @param operation - The operation behind the movement.
 * @param strategies - The shelf read.
 * @param positions - The positions read.
 * @returns The strategy, undefined when no read has it.
 */
export function earnMovementStrategy<
  Strategy extends Pick<EarnStrategy, "id" | "provider" | "providerReference">,
>(
  operation: Pick<Operation, "intent" | "result">,
  strategies: readonly Strategy[] | undefined,
  positions: readonly Pick<EarnVaultPosition, "id" | "provider" | "providerReference">[] | undefined
): Strategy | undefined {
  const { intent } = operation;
  const strategyId =
    intent.kind === "earn.deposit" ? intent.strategyId : operation.result?.strategyId;
  if (strategyId !== undefined) return strategies?.find(({ id }) => id === strategyId);
  const position = positions?.find(({ id }) => isWithdrawalPosition(operation, id));
  if (position === undefined) return undefined;
  return strategies?.find(
    (strategy) =>
      strategy.provider === position.provider &&
      strategy.providerReference === position.providerReference
  );
}

/** The recovery an operation takes when it is one that cancels a withdrawal. */
export function movementRecoveryRoute(operation: Pick<Operation, "nextAction" | "terms">) {
  const option = preparedWithdrawalOption(operation);
  const route = option && earnWithdrawalRouteOf(option);
  return route?.purpose === "recovery" ? route.id : undefined;
}

/**
 * A movement's word, from its kind, status, route, cancellation and error code, never from which
 * result fields happen to be present. An expired transaction moved nothing and
 * reads neutral. An expired withdrawal needs attention to restore the shares.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @returns Its word and tone.
 */
export function earnMovementStatus(
  operation: EarnMovement<EarnMovementProgress & Pick<Operation, "error" | "result">>
): EarnMovementStatusText {
  // Best effort until it is sent: one that goes out anyway reads by its status again.
  if (operation.cancelRequestedAt !== null && isAwaitingSubmission(operation.status))
    return REQUEST_STATE_STATUS.returning;
  const deposit = operation.kind === "earn.deposit";
  let word: EarnMovementWord;
  switch (operation.status) {
    case "queued":
    case "awaiting_signature":
    case "submitted":
      word = deposit ? "depositing" : "withdrawing";
      break;
    case "settling": {
      const request = providerRequestState(operation);
      if (request) return REQUEST_STATE_STATUS[request];
      word = deposit ? "depositPending" : "withdrawing";
      break;
    }
    case "completed":
      word = deposit ? "deposited" : "withdrawn";
      break;
    case "failed":
      if (failedByExpiry(operation)) return { word: "expired", tone: "neutral" };
      word = deposit ? "depositFailed" : "withdrawalFailed";
      break;
    case "cancelled":
      word = "cancelled";
      break;
    default: {
      const exhaustive: never = operation.status;
      throw new Error(`Unhandled operation status: ${String(exhaustive)}`);
    }
  }
  return { word, tone: EARN_OPERATION_STATUS_TONE[operation.status] };
}

/**
 * What an operation that settled did: `delivered` paid a deposit in or a withdrawal out, and
 * `returned` gave a cancelled withdrawal's holdings back, read from the withdrawal or from the
 * operation that cancelled it. Null while it runs, and when it ended with nothing moved.
 */
export function movementSettlement(
  operation: Pick<Operation, "status" | "result" | "nextAction" | "terms">
): "delivered" | "returned" | null {
  const { status, result } = operation;
  if (status === "completed")
    return movementRecoveryRoute(operation) === undefined ? "delivered" : "returned";
  return status === "cancelled" && result?.settlementOutcome === "cancelled" ? "returned" : null;
}

/**
 * A delivered amount requires both a completed movement and evidence of the delivery. A
 * withdrawal that swapped its payout delivered the swap's output, not the exit's deposit
 * token; while that output is unknown, so is the delivery.
 */
export function deliveredAmount(operation: Pick<Operation, "status" | "result" | "terms">) {
  const { result } = operation;
  if (operation.status !== "completed" || result?.settlementOutcome !== "delivered")
    return undefined;
  if (swapsPayout(operation)) return result.settledPayout ?? undefined;
  return result.settledAmount ?? undefined;
}

/**
 * Whether the withdrawal's transaction swaps its payout. Its prepared terms carry the swap; a
 * `payoutMint` naming the deposit token itself prepares a plain withdrawal with no swap.
 */
export function swapsPayout(operation: Pick<Operation, "terms">): boolean {
  return operation.terms.payout !== undefined;
}

/**
 * The shares a cancelled withdrawal gave back, undefined while SDP can't prove how many or when
 * it gave back none: a redemption at par leaves its intermediate token in the wallet.
 */
export function returnedShares(
  operation: Parameters<typeof movementSettlement>[0]
): string | undefined {
  return movementSettlement(operation) === "returned"
    ? operation.result?.settledAmount?.value
    : undefined;
}

/** What the deposit pays with. Older operations carry the input only in their intent. */
export function depositInputAmount(operation: Pick<Operation, "intent" | "terms">) {
  return operation.intent.kind === "earn.deposit"
    ? (operation.terms.inputAmount ?? operation.intent.amount)
    : undefined;
}

/**
 * The token amount a movement names, and so the token its row's mark draws: what a completed one
 * is proven to have moved, else what it asked to move, a cancelled one's included. Shares,
 * everything and an unproven delivery name none, and neither does a cancelled withdrawal that
 * gave back shares SDP can prove, which are never a payout.
 */
export function movementTokenAmount(
  operation: Pick<Operation, "intent" | "nextAction" | "status" | "result" | "terms">
): { mint: string; value: string } | undefined {
  const { intent, status } = operation;
  if (status === "completed") return deliveredAmount(operation);
  if (intent.kind === "earn.deposit") return depositInputAmount(operation);
  if (returnedShares(operation) !== undefined) return undefined;
  return intent.amount.kind === "token" || intent.amount.kind === "intermediate"
    ? intent.amount
    : undefined;
}

/** A sign asserts a wallet debit or credit. A swap's deposit is in the strategy token. */
export function movementAmountSign(
  operation: Pick<Operation, "intent" | "result" | "status" | "terms">
): "−" | "+" | "" {
  if (!deliveredAmount(operation) || operation.terms.swap) return "";
  return operation.intent.kind === "earn.deposit" ? "−" : "+";
}

/**
 * A movement's amount in one line that names its token ("−$1,000.00 USDC"), for Needs action, the
 * strategy record and a customer's history. A row with a token mark states it as
 * `earnMovementAmount` does. Only completed deliveries carry a sign. A missing result never falls
 * back to the ask.
 *
 * @param operation - The movement.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The amount as it reads, a dash for a delivery SDP can't prove.
 */
export function formatMovementTickerAmount(
  operation: Operation,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const { status, intent } = operation;
  // A cancelled withdrawal that returned no shares, or none SDP can prove, reads what was asked.
  const shares = returnedShares(operation);
  if (shares !== undefined) return formatShareAmount(shares, locale, t);
  if (status === "completed") {
    const delivered = deliveredAmount(operation);
    return delivered
      ? `${movementAmountSign(operation)}${formatTickerAmount(delivered, locale)}`
      : "—";
  }
  const depositInput = depositInputAmount(operation);
  return depositInput
    ? formatTickerAmount(depositInput, locale)
    : formatIntentAmount(intent, locale, t);
}
