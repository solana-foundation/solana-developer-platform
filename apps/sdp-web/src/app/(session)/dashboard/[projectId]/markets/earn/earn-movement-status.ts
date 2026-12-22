import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  isMovementOperationStatus,
  isSdpProgressOperationStatus,
  isSettlementOperationStatus,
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
  formatReviewTokenQuantity,
  formatShareAmount,
  positionDisplayName,
} from "./earn-format";
import { earnStrategyReferenceKey } from "./earn-strategy";
import {
  earnWithdrawalPositionIds,
  isWithdrawalPosition,
  PROVIDER_REQUEST_WORDS,
  requestPastWaiting,
} from "./earn-withdrawal-recovery";

/**
 * How a movement reads in a list: its direction joined to where it stands ("Depositing",
 * "Withdrawn"), the design's words, one per key in `DashboardEarn.movementStatus`.
 */
export const EARN_MOVEMENT_WORDS = [
  "depositing",
  "deposited",
  "depositFailed",
  "expired",
  "withdrawing",
  "withdrawn",
  "withdrawalFailed",
  "sharesReturned",
  "recovering",
  "recovered",
  "cancelled",
] as const;

/** One of a movement's words (`EARN_MOVEMENT_WORDS`). */
export type EarnMovementWord = (typeof EARN_MOVEMENT_WORDS)[number];

const IN_FLIGHT_WORDS = {
  "earn.deposit": "depositing",
  "earn.withdraw": "withdrawing",
} as const satisfies Record<Operation["kind"], EarnMovementWord>;

/**
 * The code a failed operation carries when SDP proved its signed transaction never ran before
 * its blockhash expired: nothing moved, so it reads Expired rather than failed.
 */
const TRANSACTION_EXPIRED = "TRANSACTION_EXPIRED";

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
 * Whether a movement is still moving money: queued, waiting on a signature, submitted or
 * settling with its provider.
 *
 * @param operation - An operation from the shared feed.
 * @returns Whether it is a movement that has not ended.
 */
export function isEarnMovementInFlight<T extends Pick<Operation, "status">>(
  operation: T
): operation is EarnMovement<T> {
  return isEarnMovement(operation) && !isTerminalOperationStatus(operation.status);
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

/** The selected route distinguishes escrow recovery from releasing a pending redemption. */
export function movementRecoveryRoute(operation: Pick<Operation, "nextAction" | "terms">) {
  const option = preparedWithdrawalOption(operation);
  const route = option && earnWithdrawalRouteOf(option);
  return route?.purpose === "recovery" ? route.id : undefined;
}

/**
 * A movement's word, from its kind, status, route, settlement outcome and error code, never from
 * which result fields happen to be present. Work in flight reads Depositing or Withdrawing whether
 * SDP or the provider is moving it. A transaction SDP proved never ran before it expired reads
 * Expired, a queued withdrawal the provider cancelled reads Shares returned, a selected recovery
 * that released held assets reads Recovered, and a preparation cancelled before submission reads
 * Cancelled. Each word reads in its status's tone (`EARN_OPERATION_STATUS_TONE`) but Expired and
 * Recovered: nothing left the wallet, or what was held came back, so they read plain.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @returns Its word and tone.
 */
export function earnMovementStatus(
  operation: EarnMovement<
    Pick<Operation, "kind" | "status" | "result" | "error" | "terms" | "nextAction">
  >
): EarnMovementStatusText {
  const { kind } = operation;
  const deposit = kind === "earn.deposit";
  const outcome = operation.result?.settlementOutcome ?? null;
  const recovery = !deposit && movementRecoveryRoute(operation) !== undefined;
  let word: EarnMovementWord;
  switch (operation.status) {
    case "queued":
    case "awaiting_signature":
    case "submitted":
    case "settling":
      word = recovery ? "recovering" : IN_FLIGHT_WORDS[kind];
      break;
    case "completed":
      switch (kind) {
        case "earn.deposit":
          word = "deposited";
          break;
        case "earn.withdraw":
          word = recovery || outcome === "recovered" ? "recovered" : "withdrawn";
          break;
        default: {
          const exhaustive: never = kind;
          throw new Error(`Unhandled operation kind: ${String(exhaustive)}`);
        }
      }
      break;
    case "failed":
      if (failedByExpiry(operation)) word = "expired";
      else word = deposit ? "depositFailed" : "withdrawalFailed";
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
    tone:
      word === "recovered" || word === "expired"
        ? "neutral"
        : EARN_OPERATION_STATUS_TONE[operation.status],
  };
}

/**
 * Why a movement under way stands where it does, as Activity and a Strategies position say under
 * its word: what its status waits on, or where its provider request stands once that no longer
 * waits for payment (`requestPastWaiting`). The status can't say that alone, since a withdrawal
 * stays `settling` after its request ended unpaid.
 *
 * @param operation - A movement that has not ended (`isEarnMovementInFlight`).
 * @returns The reason's message key.
 */
export function earnInFlightReasonKey(operation: EarnMovement): MessageKey {
  const request = requestPastWaiting(operation);
  return request === undefined
    ? `DashboardEarn.core.status.${operation.status}`
    : PROVIDER_REQUEST_WORDS[request];
}

/** A selected recovery alone proves neither a release nor a share return. */
export function movementSettlement(operation: Operation) {
  const { status, result } = operation;
  if (!isSettlementOperationStatus(status)) return null;
  if (operation.kind === "earn.deposit") return status === "completed" ? operation.kind : null;
  const outcome = result?.settlementOutcome;
  if (status === "cancelled") return outcome === "cancelled" ? "returned" : null;
  const recovery = movementRecoveryRoute(operation);
  if (outcome === "recovered") {
    return recovery === "release_current_redemption" ? "released" : "returned";
  }
  if (recovery) return "recoveryUnknown";
  return operation.kind;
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

/** A release makes the intermediate token available. It never returns shares. */
export function returnedShares(operation: Operation): string | undefined {
  if (movementRecoveryRoute(operation) === "release_current_redemption") return undefined;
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
 * everything and an unproven delivery name none, and returned shares and released redemptions are
 * never a withdrawal payout.
 */
export function movementTokenAmount(
  operation: Operation
): { mint: string; value: string } | undefined {
  const { intent, status } = operation;
  if (intent.kind === "earn.withdraw" && movementRecoveryRoute(operation)) return undefined;
  if (status === "completed") return deliveredAmount(operation);
  if (intent.kind === "earn.deposit") return depositInputAmount(operation);
  if (movementSettlement(operation) === "returned") return undefined;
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
 * A movement's amount in its own units, the same in Recent activity, Needs action and the
 * strategy record. Activity leads with dollars and states this where it has none
 * (`earnMovementAmount`). Only completed deliveries carry a sign. A missing result never falls
 * back to the ask.
 */
export function formatMovementTickerAmount(
  operation: Operation,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  const { status, intent, terms } = operation;
  if (intent.kind === "earn.withdraw") {
    const settlement = movementSettlement(operation);
    if (settlement === "recoveryUnknown") return "—";
    if (settlement === "returned") {
      const shares = returnedShares(operation);
      return shares === undefined ? "—" : formatShareAmount(shares, locale, t);
    }
    const recovery = movementRecoveryRoute(operation);
    if (recovery === "release_current_redemption") return "—";
    if (recovery)
      return terms.inputAmount ? formatShareAmount(terms.inputAmount.value, locale, t) : "—";
  }
  if (status === "completed") {
    const delivered = deliveredAmount(operation);
    return delivered
      ? `${movementAmountSign(operation)}${formatReviewTokenQuantity(delivered, locale)}`
      : "—";
  }
  const depositInput = depositInputAmount(operation);
  return depositInput
    ? formatReviewTokenQuantity(depositInput, locale)
    : formatIntentAmount(intent, locale, t);
}
