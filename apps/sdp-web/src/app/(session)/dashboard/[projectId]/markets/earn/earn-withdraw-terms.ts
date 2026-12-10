import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  type Operation,
  type OperationOption,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { useTranslations } from "@/i18n/provider";
import { formatAskedWithdrawal, formatReviewTokenQuantity } from "./earn-format";
import type { EarnSectionStep } from "./earn-transaction-section";
import { earnWithdrawalRouteCopy } from "./earn-withdrawal-route-copy";

/**
 * How a prepared withdrawal reads, route by route: which rows its summary draws
 * (`earn-withdraw-summary.tsx`), when a delayed exit can pay, and the words on its submit button
 * and under it. Its outcome reads the same rules (`earn-section-outcome.ts`).
 */

type Translate = ReturnType<typeof useTranslations>;

/** The rows a quoted withdrawal draws, by the route SDP prepared. */
export type WithdrawSummaryKind = "choice" | "instant" | "delayed" | "recovery" | "quoted";

/**
 * Which rows a prepared withdrawal draws: a route still to be chosen, an instant or delayed exit,
 * a recovery, or, for a preparation that names no single option, the quote alone.
 *
 * @param operation - The withdrawal SDP prepared.
 * @returns The kind of summary.
 */
export function withdrawSummaryKind(operation: Operation): WithdrawSummaryKind {
  if (operation.nextAction?.type === "select_option") return "choice";
  const option = preparedWithdrawalOption(operation);
  if (option === null) return "quoted";
  // A route this build doesn't know still reads by how it settles.
  if (earnWithdrawalRouteOf(option)?.purpose === "recovery") return "recovery";
  return option.settlement === "instant" ? "instant" : "delayed";
}

/**
 * When a delayed exit can pay and when its shares can come back. Once SDP observes the request it
 * states both (`result.withdrawalRequest`); until then they count from when the request is made:
 * now, while it is under review, else its last update. Payment can start the provider's stated
 * wait after that (`estimatedSeconds`), and the shares can come back once the fill window that
 * follows has passed (`fillWindowSeconds`). A wait the provider does not state is unknown.
 *
 * @param operation - The withdrawal, prepared or submitted.
 * @param option - The delayed route it takes.
 * @param now - The client's clock, for a request still under review; null once submitted.
 * @returns Both dates as ISO strings, each null when unknown.
 */
export function withdrawalDates(
  operation: Operation,
  option: OperationOption,
  now: number | null
): { paymentCanStartAt: string | null; sharesRecoverableAfter: string | null } {
  const stored = operation.result?.withdrawalRequest;
  const base =
    operation.status === "prepared" && now !== null ? now : Date.parse(operation.updatedAt);
  const after = (seconds: number | null) =>
    seconds === null || !Number.isFinite(base)
      ? null
      : new Date(base + seconds * 1000).toISOString();
  const wait = option.estimatedSeconds;
  const window = option.fillWindowSeconds;
  return {
    paymentCanStartAt: stored?.paymentCanStartAt ?? after(wait),
    sharesRecoverableAfter:
      stored?.sharesRecoverableAfter ??
      after(wait === null || window === undefined ? null : wait + window),
  };
}

/**
 * What the submission says it does: a recovery's own name, Request withdrawal for a delayed exit,
 * else Withdraw and the amount asked (or the proceeds quoted, for shares or All).
 *
 * @param operation - The withdrawal SDP prepared; undefined before Review.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The submit button's words.
 */
export function withdrawSubmitLabel(
  operation: Operation | undefined,
  locale: string,
  t: Translate
): string {
  if (operation === undefined) return t("DashboardEarn.core.withdraw");
  const kind = withdrawSummaryKind(operation);
  const option = preparedWithdrawalOption(operation);
  if (kind === "recovery" && option !== null) return earnWithdrawalRouteCopy(option, t).title;
  if (kind === "delayed") return t("DashboardEarn.core.requestWithdrawal");
  const { intent } = operation;
  if (
    intent.kind === "earn.withdraw" &&
    (intent.amount.kind === "token" || intent.amount.kind === "intermediate")
  ) {
    return t("DashboardEarn.core.withdrawAmount", {
      amount: formatAskedWithdrawal(intent.amount, locale, t),
    });
  }
  const quoted = operation.terms.estimate;
  return quoted
    ? t("DashboardEarn.core.withdrawAmount", { amount: formatReviewTokenQuantity(quoted, locale) })
    : t("DashboardEarn.core.withdraw");
}

/**
 * The line under the actions under review: what a delayed exit does with the shares, the queue's
 * in the design's words and any other route's own promise. Once submitted, the outcome says it.
 *
 * @param operation - The withdrawal SDP prepared; undefined before Review.
 * @param step - The section's step.
 * @param t - The translator.
 * @returns The note, or undefined.
 */
export function withdrawNote(
  operation: Operation | undefined,
  step: EarnSectionStep,
  t: Translate
): string | undefined {
  if (step !== "review" || operation === undefined) return undefined;
  const option = preparedWithdrawalOption(operation);
  if (option === null || option.settlement !== "delayed") return undefined;
  if (earnWithdrawalRouteOf(option)?.id === "solver_queue")
    return t("DashboardEarn.core.queueNote");
  return earnWithdrawalRouteCopy(option, t).note;
}
