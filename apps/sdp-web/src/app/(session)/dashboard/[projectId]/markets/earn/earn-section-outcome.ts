import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import { earnProviderLabel, formatAskedWithdrawal } from "./earn-format";
import { type EarnMovementWord, earnMovementStatus, isEarnMovement } from "./earn-movement-status";
import { formatReviewTokenQuantity } from "./earn-operation-review";
import type { EarnSectionOutcome } from "./earn-transaction-section";
import { withdrawalDates, withdrawSummaryKind } from "./earn-withdraw-summary";

/**
 * How submitted work reads in its section, in the design's words: "Depositing 100 USDC" while it
 * moves, "Deposit confirmed" once it lands, and how it ended otherwise. Where the work stands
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

/** What SDP proved it delivered, else undefined. */
function delivered(operation: Operation): { mint: string; value: string } | undefined {
  const { result } = operation;
  return result?.settlementOutcome === "delivered" && result.settledAmount
    ? result.settledAmount
    : undefined;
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
    case "withdrawalFailed":
      return { tone: "failed", title: titles.failed, note: operation.error?.message };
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
  if (!isEarnMovement(operation) || operation.intent.kind !== "earn.deposit") return undefined;
  const { locale, t } = context;
  const { word } = earnMovementStatus(operation);
  const paid = formatReviewTokenQuantity(
    operation.terms.inputAmount ?? operation.intent.amount,
    locale
  );
  const swap = operation.terms.swap;
  if (word === "depositing") {
    return {
      tone: "pending",
      title: swap
        ? t("DashboardEarn.outcome.swapping", { amount: paid })
        : t("DashboardEarn.outcome.depositing", { amount: paid }),
      note: t("DashboardEarn.outcome.depositingNote", { provider: providerName(context) }),
    };
  }
  if (word === "deposited") {
    const landed = delivered(operation) ?? swap?.depositAmount;
    const amount = landed === undefined ? paid : formatReviewTokenQuantity(landed, locale);
    return {
      tone: "landed",
      title: t("DashboardEarn.outcome.depositConfirmed"),
      note: swap
        ? t("DashboardEarn.outcome.swapConfirmedNote", {
            paid,
            deposited: amount,
            strategy: context.strategy,
            wallet: context.wallet,
          })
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

/** The amount a withdrawal asked for in a token, else the proceeds quoted, formatted. */
function withdrawalAmount(operation: Operation, locale: string, t: Translate): string | undefined {
  const { intent } = operation;
  if (
    intent.kind === "earn.withdraw" &&
    (intent.amount.kind === "token" || intent.amount.kind === "intermediate")
  ) {
    return formatAskedWithdrawal(intent.amount, locale, t);
  }
  const quoted = operation.terms.estimate;
  return quoted ? formatReviewTokenQuantity(quoted, locale) : undefined;
}

/**
 * What a landed withdrawal paid: what SDP proved it delivered, else the amount asked, which is in
 * the token it pays. A Redeem asks in wYLDS and pays USDC, so it names the proceeds quoted instead.
 */
function paidAmount(
  operation: Operation,
  asked: string | undefined,
  locale: string
): string | undefined {
  const landed = delivered(operation);
  if (landed !== undefined) return formatReviewTokenQuantity(landed, locale);
  const { intent } = operation;
  if (intent.kind !== "earn.withdraw" || intent.amount.kind !== "intermediate") return asked;
  const quoted = operation.terms.estimate;
  return quoted ? formatReviewTokenQuantity(quoted, locale) : undefined;
}

/** What a recorded request holds: a Redeem's wYLDS awaiting the operator, else shares set aside. */
function requestedHolding(operation: Operation, amount: string | undefined, t: Translate): string {
  const { intent } = operation;
  if (intent.kind === "earn.withdraw" && intent.amount.kind === "intermediate") {
    return t("DashboardEarn.parRedemption.pendingBody");
  }
  return amount === undefined
    ? t("DashboardEarn.outcome.requestedPlain")
    : t("DashboardEarn.outcome.requestedNote", { amount });
}

/**
 * A recorded request: what it holds and, once SDP states it or the route's wait implies it, when
 * payment can start, in UTC.
 */
function requestedNote(
  operation: Operation,
  amount: string | undefined,
  context: EarnOutcomeContext
) {
  const { locale, t } = context;
  const setAside = requestedHolding(operation, amount, t);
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
 * A submitted withdrawal, by the route it took. Instant: Withdrawing, then Withdrawal confirmed.
 * Delayed: Requesting withdrawal until the request is onchain (`settling`), then Withdrawal
 * requested with when payment can start, and Withdrawal confirmed once it pays. A recovery:
 * Returning shares, then Shares returned. Else how it ended.
 *
 * @param operation - The withdrawal, once submitted.
 * @param context - The strategy, provider and wallet it names.
 * @returns The outcome, or undefined before submission.
 */
export function earnWithdrawOutcome(
  operation: Operation,
  context: EarnOutcomeContext
): EarnSectionOutcome | undefined {
  if (!isEarnMovement(operation) || operation.intent.kind !== "earn.withdraw") return undefined;
  const { locale, t } = context;
  const { word } = earnMovementStatus(operation);
  const kind = withdrawSummaryKind(operation);
  const amount = withdrawalAmount(operation, locale, t);
  const sharesBack = {
    title: t("DashboardEarn.outcome.sharesReturned"),
    note: t("DashboardEarn.outcome.sharesReturnedNote", { wallet: context.wallet }),
  };
  if (word === "withdrawing") {
    if (kind === "recovery") {
      return {
        tone: "pending",
        title: t("DashboardEarn.outcome.returningShares"),
        note: t("DashboardEarn.outcome.returningSharesNote", { provider: providerName(context) }),
      };
    }
    if (kind === "delayed") {
      // Settling, a request is on record: the provider pays it later, on its own schedule.
      return operation.status === "settling"
        ? {
            tone: "landed",
            title: t("DashboardEarn.outcome.requested"),
            note: requestedNote(operation, amount, context),
          }
        : {
            tone: "pending",
            title: t("DashboardEarn.outcome.requesting"),
            note: t("DashboardEarn.outcome.requestingNote", { provider: providerName(context) }),
          };
    }
    return {
      tone: "pending",
      title:
        amount === undefined
          ? t("DashboardEarn.movementStatus.withdrawing")
          : t("DashboardEarn.outcome.withdrawing", { amount }),
      note: t("DashboardEarn.outcome.withdrawingNote", { wallet: context.wallet }),
    };
  }
  // A recovery lands by returning the shares; any other withdrawal that returns them ended.
  if (kind === "recovery" && (word === "recovered" || word === "withdrawn")) {
    return { tone: "landed", ...sharesBack };
  }
  if (word === "withdrawn") {
    const paid = paidAmount(operation, amount, locale);
    return {
      tone: "landed",
      title: t("DashboardEarn.outcome.withdrawalConfirmed"),
      note:
        paid === undefined
          ? undefined
          : t("DashboardEarn.outcome.withdrawalConfirmedNote", {
              amount: paid,
              wallet: context.wallet,
            }),
    };
  }
  if (word === "recovered" || word === "sharesReturned") return { tone: "ended", ...sharesBack };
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
