import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  isMovementOperationStatus,
  isTerminalOperationStatus,
  type Operation,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import {
  earnProviderLabel,
  formatIntentAmount,
  formatReviewTokenQuantity,
  formatShareAmount,
  tokenSymbol,
} from "./earn-format";
import {
  deliveredAmount,
  depositInputAmount,
  type EarnMovementWord,
  earnMovementStatus,
  failedByExpiry,
  isCancellingExit,
  isDelayedExit,
  isEarnMovement,
  movementSettlement,
  returnedShares,
} from "./earn-movement-status";
import type { EarnSectionOutcome } from "./earn-transaction-section";
import { withdrawalDates } from "./earn-withdraw-terms";
import { earnCancelledNote } from "./earn-withdrawal-route-copy";

/**
 * How submitted work reads in its toast: "Deposit of 100 USDC requested" while it moves, "Deposit
 * confirmed" once it lands, and how it ended otherwise. Where the work stands
 * comes from the movement's word (`earnMovementStatus`), the one Activity lists it by, so the two
 * never disagree.
 */

type Translate = ReturnType<typeof useTranslations>;

/** What the outcome names besides the operation. */
export interface EarnOutcomeContext {
  /** The strategy's name. */
  readonly strategy: string;
  /** The strategy's provider, which counts a deposit and records a request. */
  readonly provider: string | undefined;
  /** The wallet the money leaves or reaches, by name. */
  readonly wallet: string;
  readonly locale: string;
  readonly t: Translate;
}

function providerName({ provider, t }: EarnOutcomeContext): string {
  return provider === undefined
    ? t("DashboardEarn.core.consentProviderFallback")
    : earnProviderLabel(provider);
}

/**
 * Why a withdrawal failed: the error's own message. A payout swap whose transaction failed on
 * chain (`TRANSACTION_FAILED`) may have failed its balance check, when the vault paid less than
 * the swap needs, so it adds the same withdrawal without the swap. Any other failure, such as a
 * signing refusal, keeps its message alone.
 */
function withdrawalFailedNote(operation: Operation, t: Translate): string | undefined {
  const { payout } = operation.terms;
  const reason = operation.error?.message;
  if (payout === undefined || operation.error?.code !== "TRANSACTION_FAILED") return reason;
  const retry = t("DashboardEarn.outcome.payoutSwapFailedRetry", {
    token: tokenSymbol(payout.swapInput.mint),
  });
  return reason ? `${reason} ${retry}` : retry;
}

/** A movement that ended without landing: failed, expired or cancelled before it moved. */
function endedOutcome(
  operation: Operation,
  word: EarnMovementWord,
  titles: { failed: string; expired: string; cancelled: string },
  t: Translate
): EarnSectionOutcome | undefined {
  switch (word) {
    case "depositFailed":
      return { tone: "failed", title: titles.failed, note: operation.error?.message };
    case "withdrawalFailed":
      return { tone: "failed", title: titles.failed, note: withdrawalFailedNote(operation, t) };
    case "expired":
      return {
        tone: "ended",
        title: titles.expired,
        note: t("DashboardEarn.outcome.nothingMoved"),
      };
    case "cancelled":
      return {
        tone: "ended",
        title: titles.cancelled,
        note: t("DashboardEarn.outcome.nothingMoved"),
      };
    default:
      return undefined;
  }
}

/**
 * A submitted deposit: Depositing (or Swapping, then depositing) while it moves, with who counts
 * it; Deposit confirmed once SDP verifies it, naming what landed where; else how it ended.
 *
 * @param operation - The deposit, once submitted.
 * @param context - The strategy, provider and wallet it names.
 * @returns The outcome, or undefined before submission.
 */
export function earnDepositOutcome(
  operation: Operation,
  context: EarnOutcomeContext
): EarnSectionOutcome | undefined {
  const input = depositInputAmount(operation);
  if (!isEarnMovement(operation) || !input) return undefined;
  const { locale, t } = context;
  const { word } = earnMovementStatus(operation);
  const swap = operation.terms.swap;
  if (word === "depositing" || word === "depositPending") {
    const paid = formatReviewTokenQuantity(input, locale);
    return {
      tone: "pending",
      title: swap
        ? t("DashboardEarn.outcome.swapping", { amount: paid })
        : t("DashboardEarn.outcome.depositing", { amount: paid }),
      note: t("DashboardEarn.outcome.depositingNote", { provider: providerName(context) }),
    };
  }
  if (movementSettlement(operation) === "delivered") {
    const landed = deliveredAmount(operation);
    const title = t("DashboardEarn.outcome.depositConfirmed");
    if (!landed) return { tone: "landed", title, note: t("DashboardEarn.outcome.amountUnknown") };
    const amount = formatReviewTokenQuantity(landed, locale);
    return {
      tone: "landed",
      title,
      note: swap
        ? t("DashboardEarn.outcome.swapConfirmedNote", { amount, strategy: context.strategy })
        : t("DashboardEarn.outcome.depositConfirmedNote", {
            amount,
            strategy: context.strategy,
            wallet: context.wallet,
          }),
    };
  }
  return endedOutcome(
    operation,
    word,
    {
      failed: t("DashboardEarn.outcome.depositFailed"),
      expired: t("DashboardEarn.outcome.depositExpired"),
      cancelled: t("DashboardEarn.outcome.depositCancelled"),
    },
    t
  );
}

/** A par redemption can use wYLDS even when the owner asked for all holdings. */
function requestedHolding(operation: Operation, { locale, t }: EarnOutcomeContext): string {
  const { intent } = operation;
  const option = preparedWithdrawalOption(operation);
  if (
    (option && earnWithdrawalRouteOf(option)?.id === "operator_redemption") ||
    (intent.kind === "earn.withdraw" && intent.amount.kind === "intermediate")
  ) {
    return t("DashboardEarn.parRedemption.pendingBody");
  }
  const shares = operation.terms.inputAmount?.value;
  return shares === undefined
    ? t("DashboardEarn.outcome.requestedPlain")
    : t("DashboardEarn.outcome.requestedNote", { amount: formatShareAmount(shares, locale, t) });
}

/**
 * A recorded request: what it holds and, once SDP states it or the route's wait implies it, when
 * payment can start, in UTC.
 */
function requestedNote(operation: Operation, context: EarnOutcomeContext) {
  const { locale, t } = context;
  const status = operation.result?.withdrawalRequest?.status;
  switch (status) {
    case "closed_or_unknown":
      return t("DashboardEarn.queuedWithdraw.closedOrUnknownBody");
    case "expired_cancelable":
      return t("DashboardEarn.queuedWithdraw.recoveryReady");
    case "cancelling":
    case "fulfilled":
    case "cancelled":
    case "failed":
      // Only a terminal operation establishes the outcome of the request.
      return t("DashboardEarn.queuedWithdraw.statusChecking");
    case undefined:
    case "creating":
    case "pending":
    case "fulfillable":
      break;
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled withdrawal request status: ${String(exhaustive)}`);
    }
  }
  const setAside = requestedHolding(operation, context);
  const option = preparedWithdrawalOption(operation);
  const iso = option === null ? null : withdrawalDates(operation, option, null).paymentCanStartAt;
  const date = iso === null ? null : formatDateTime(locale, "UTC", iso);
  if (date === null) return setAside;
  const starts = t("DashboardEarn.outcome.paymentCanStart", {
    date: t("DashboardEarn.core.dateUtc", { date }),
  });
  return `${setAside} ${starts}`;
}

/**
 * A withdrawal taken back, read from it or from the operation that cancels it: Cancelling
 * withdrawal while that runs, then Withdrawal cancelled with what came back, or why it was not.
 */
function earnCancelOutcome(operation: Operation, context: EarnOutcomeContext): EarnSectionOutcome {
  const { locale, t } = context;
  if (movementSettlement(operation) === "returned") {
    const shares = returnedShares(operation);
    return {
      tone: "landed",
      title: t("DashboardEarn.outcome.withdrawalCancelled"),
      note:
        shares === undefined
          ? earnCancelledNote(operation, t)
          : t("DashboardEarn.outcome.sharesReturnedAmount", {
              amount: formatShareAmount(shares, locale, t),
              wallet: context.wallet,
            }),
    };
  }
  if (isTerminalOperationStatus(operation.status)) {
    const title = t("DashboardEarn.outcome.withdrawalNotCancelled");
    return operation.status === "cancelled" || failedByExpiry(operation)
      ? { tone: "ended", title, note: t("DashboardEarn.outcome.nothingMoved") }
      : { tone: "failed", title, note: operation.error?.message };
  }
  return {
    tone: "pending",
    title: t("DashboardEarn.outcome.cancelling"),
    note: t("DashboardEarn.outcome.returningSharesNote", { provider: providerName(context) }),
  };
}

/**
 * A submitted withdrawal, by the route it took. Instant: Withdrawing, then Withdrawal confirmed.
 * Delayed: Requesting withdrawal until its provider holds it (`isPendingExit`), then Withdrawal
 * requested with when payment can start, and Withdrawal confirmed once it pays. One taken back, or
 * the operation that cancels it: `earnCancelOutcome`. Else how it ended.
 *
 * @param operation - The withdrawal, once submitted.
 * @param context - The strategy, provider and wallet it names.
 * @returns The outcome, or undefined before submission.
 */
export function earnWithdrawOutcome(
  operation: Operation,
  context: EarnOutcomeContext
): EarnSectionOutcome | undefined {
  const { intent, status } = operation;
  if (!isMovementOperationStatus(status) || intent.kind !== "earn.withdraw") return undefined;
  const { locale, t } = context;
  if (status === "settling" && operation.error) {
    return {
      tone: "pending",
      title: t("DashboardEarn.queuedWithdraw.statusChecking"),
      note: operation.error.message,
    };
  }
  const settlement = movementSettlement(operation);
  if (!isEarnMovement(operation) || isCancellingExit(operation) || settlement === "returned")
    return earnCancelOutcome(operation, context);
  const { word } = earnMovementStatus(operation);
  if (word === "withdrawalPending" || word === "withdrawalExpired") {
    // The request is on record: the provider pays it later, on its own schedule.
    return {
      tone: "landed",
      title: t(
        word === "withdrawalExpired"
          ? "DashboardEarn.movementStatus.withdrawalExpired"
          : "DashboardEarn.outcome.requested"
      ),
      note: requestedNote(operation, context),
    };
  }
  if (word === "withdrawing") {
    if (isDelayedExit(operation)) {
      return {
        tone: "pending",
        title: t("DashboardEarn.outcome.requesting"),
        note: t("DashboardEarn.outcome.requestingNote", { provider: providerName(context) }),
      };
    }
    return {
      tone: "pending",
      title:
        intent.amount.kind === "all"
          ? t("DashboardEarn.movementStatus.withdrawing")
          : t("DashboardEarn.outcome.withdrawing", {
              amount: formatIntentAmount(intent, locale, t),
            }),
      note: t("DashboardEarn.outcome.withdrawingNote", { wallet: context.wallet }),
    };
  }
  if (settlement === "delivered") {
    const paid = deliveredAmount(operation);
    return {
      tone: "landed",
      title: t("DashboardEarn.outcome.withdrawalConfirmed"),
      note: paid
        ? t("DashboardEarn.outcome.withdrawalConfirmedNote", {
            amount: formatReviewTokenQuantity(paid, locale),
            wallet: context.wallet,
          })
        : t("DashboardEarn.outcome.amountUnknown"),
    };
  }
  return endedOutcome(
    operation,
    word,
    {
      failed: t("DashboardEarn.outcome.withdrawalFailed"),
      expired: t("DashboardEarn.outcome.withdrawalExpired"),
      cancelled: t("DashboardEarn.outcome.withdrawalCancelled"),
    },
    t
  );
}
