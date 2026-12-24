import {
  isMovementOperationStatus,
  isTerminalOperationStatus,
  type Operation,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { assertNever } from "@sdp/types/payments";
import type { MessageKey } from "@/i18n/messages";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import { formatIntentAmount, formatReviewTokenQuantity, tokenSymbol } from "./earn-format";
import {
  deliveredAmount,
  depositInputAmount,
  type EarnMovement,
  type EarnMovementWord,
  earnMovementStatus,
  errorUnderWay,
  failedByExpiry,
  failedOnChain,
  isEarnMovement,
  movementRecoveryRoute,
  movementSettlement,
  providerRequestState,
  returnedShares,
} from "./earn-movement-status";
import type { EarnSectionOutcome } from "./earn-transaction-section";
import { withdrawalDates } from "./earn-withdraw-terms";
import { earnCancelledNote, earnCancelNote } from "./earn-withdrawal-route-copy";

/**
 * How submitted work reads in its toast: the word its Activity row shows (`earnMovementStatus`)
 * over the one fact that matters then. The two never disagree, since both read the same word.
 */

type Translate = ReturnType<typeof useTranslations>;

/** What the outcome names besides the operation. */
export interface EarnOutcomeContext {
  /** The strategy's name. */
  readonly strategy: string;
  readonly locale: string;
  readonly t: Translate;
}

/** A toast stands alone, so a word that names no direction takes its movement's. */
function outcomeTitleKey(kind: Operation["kind"], word: EarnMovementWord): MessageKey {
  const deposit = kind === "earn.deposit";
  switch (word) {
    case "expired":
      return deposit
        ? "DashboardEarn.outcome.depositExpired"
        : "DashboardEarn.outcome.withdrawalExpired";
    case "cancelling":
      return deposit
        ? "DashboardEarn.outcome.cancellingDeposit"
        : "DashboardEarn.outcome.cancelling";
    case "cancelled":
      return deposit
        ? "DashboardEarn.outcome.depositCancelled"
        : "DashboardEarn.outcome.withdrawalCancelled";
    case "depositing":
    case "depositPending":
    case "deposited":
    case "depositFailed":
    case "withdrawing":
    case "withdrawalPending":
    case "checkingOutcome":
    case "withdrawalExpired":
    case "withdrawn":
    case "withdrawalFailed":
      return `DashboardEarn.movementStatus.${word}`;
    default:
      return assertNever(word);
  }
}

/**
 * Why an ended operation failed, that no funds moved, or what no amount can say. The API words a
 * refusal and a failed cancellation for a reader, but a movement the chain rejected carries the
 * program's own error, so that one reads in our words. It still paid the network fee, so it never
 * says nothing moved. A payout swap may have failed its balance check, when the vault paid less
 * than the swap needs, so it offers the withdrawal without one. SDP can also refuse a movement its
 * owner already signed, which ends cancelled and keeps the refusal.
 */
function endedNote(operation: Operation, t: Translate): string | undefined {
  const settlement = movementSettlement(operation);
  if (settlement === "delivered") {
    return deliveredAmount(operation) ? undefined : t("DashboardEarn.outcome.amountUnknown");
  }
  if (settlement === "returned") {
    return returnedShares(operation) === undefined ? earnCancelledNote(operation, t) : undefined;
  }
  const noFundsMoved = t("DashboardEarn.outcome.noFundsMoved");
  if (failedByExpiry(operation)) return noFundsMoved;
  if (operation.status === "cancelled") return operation.error?.message ?? noFundsMoved;
  if (!isEarnMovement(operation) || !failedOnChain(operation)) return operation.error?.message;
  const { payout } = operation.terms;
  return payout === undefined
    ? t("DashboardEarn.outcome.rejectedOnChain")
    : t("DashboardEarn.outcome.payoutRejectedOnChain", {
        token: tokenSymbol(payout.swapInput.mint),
      });
}

/** When its provider can pay it, in UTC, once SDP states it or the route's wait implies it. */
function payableNote(operation: Operation, locale: string, t: Translate): string | undefined {
  const option = preparedWithdrawalOption(operation);
  const iso = option && withdrawalDates(operation, option, null).paymentCanStartAt;
  const date = iso && formatDateTime(locale, "UTC", iso);
  if (!date) return undefined;
  return t("DashboardEarn.outcome.paymentCanStart", {
    date: t("DashboardEarn.core.dateUtc", { date }),
  });
}

/**
 * The line under an operation's word, the same in its review and its toast: when its provider can
 * pay it, what an expired request needs, what a cancellation gives back where no amount says so,
 * or how it ended.
 *
 * @param operation - The operation, a movement or the one cancelling it.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The line, undefined where the word and the amounts say it all.
 */
export function earnStatusNote(
  operation: Operation,
  locale: string,
  t: Translate
): string | undefined {
  if (isTerminalOperationStatus(operation.status)) return endedNote(operation, t);
  if (movementRecoveryRoute(operation) !== undefined) {
    return operation.terms.estimate === null ? earnCancelNote(operation, t) : undefined;
  }
  const request = providerRequestState(operation);
  switch (request) {
    case "waiting":
      return errorUnderWay(operation) ? undefined : payableNote(operation, locale, t);
    case "ready":
      return t("DashboardEarn.queuedWithdraw.recoveryReady");
    case "checking":
    case "returning":
    case undefined:
      return undefined;
    default:
      return assertNever(request);
  }
}

/** What it moves into or out of its strategy: what was asked, then what SDP proves landed. */
function movedNote(operation: EarnMovement, { strategy, locale, t }: EarnOutcomeContext): string {
  const moved = deliveredAmount(operation) ?? depositInputAmount(operation);
  const amount = moved
    ? formatReviewTokenQuantity(moved, locale)
    : formatIntentAmount(operation.intent, locale, t);
  return t(
    operation.kind === "earn.deposit"
      ? "DashboardEarn.outcome.depositNote"
      : "DashboardEarn.outcome.withdrawalNote",
    { amount, strategy }
  );
}

/**
 * A withdrawal taken back, the same read from it or from the operation that cancelled it: what
 * came back. Undefined unless its holdings did.
 */
function returnedOutcome(operation: Operation, t: Translate): EarnSectionOutcome | undefined {
  if (movementSettlement(operation) !== "returned") return undefined;
  return {
    tone: "landed",
    title: t("DashboardEarn.outcome.withdrawalCancelled"),
    note: earnCancelledNote(operation, t),
  };
}

/** The operation that cancels a withdrawal, read as the withdrawal it takes back. */
function cancellationOutcome(operation: Operation, t: Translate): EarnSectionOutcome {
  if (!isTerminalOperationStatus(operation.status)) {
    return { tone: "pending", title: t("DashboardEarn.outcome.cancelling") };
  }
  return (
    returnedOutcome(operation, t) ?? {
      tone: operation.status === "cancelled" || failedByExpiry(operation) ? "ended" : "failed",
      title: t("DashboardEarn.outcome.withdrawalNotCancelled"),
      note: endedNote(operation, t),
    }
  );
}

/**
 * A submitted deposit, withdrawal or cancellation, as its toast says it: what moves while it is
 * under way, when its provider can pay it, then what landed, what came back or why it ended.
 *
 * @param operation - The operation, once submitted.
 * @param context - The strategy it names.
 * @returns The outcome, or undefined before submission.
 */
export function earnSubmissionOutcome(
  operation: Operation,
  context: EarnOutcomeContext
): EarnSectionOutcome | undefined {
  const { locale, t } = context;
  if (!isMovementOperationStatus(operation.status)) return undefined;
  if (!isEarnMovement(operation)) return cancellationOutcome(operation, t);
  const { word } = earnMovementStatus(operation);
  const title = t(outcomeTitleKey(operation.kind, word));
  const note = earnStatusNote(operation, locale, t);
  // Its provider has it, so the toast is done, unless something is wrong with it.
  const settled = (tone: "recorded" | "ended") => (errorUnderWay(operation) ? "pending" : tone);
  switch (word) {
    case "depositing":
    case "depositPending":
    case "withdrawing":
      return { tone: "pending", title, note: movedNote(operation, context) };
    case "cancelling":
      return { tone: "pending", title };
    case "withdrawalPending":
    case "checkingOutcome":
      return { tone: settled("recorded"), title, note: note ?? movedNote(operation, context) };
    case "withdrawalExpired":
      return { tone: settled("ended"), title, note };
    case "deposited":
    case "withdrawn":
      return { tone: "landed", title, note: note ?? movedNote(operation, context) };
    case "depositFailed":
    case "withdrawalFailed":
      return { tone: "failed", title, note };
    case "expired":
      return { tone: "ended", title, note };
    case "cancelled":
      return returnedOutcome(operation, t) ?? { tone: "ended", title, note };
    default:
      return assertNever(word);
  }
}
