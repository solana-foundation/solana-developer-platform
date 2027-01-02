import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  type Operation,
  type OperationOption,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import { movementRecoveryRoute } from "./earn-movement-status";
import type { EarnSectionStep } from "./earn-transaction-section";
import { earnWithdrawalRouteCopy } from "./earn-withdrawal-route-copy";

/**
 * How a prepared withdrawal reads, route by route: which rows its summary draws
 * (`earn-withdraw-summary.tsx`), when a delayed exit can pay, and the words on its submit button
 * and under it. Its outcome reads the same rules (`earn-section-outcome.ts`).
 */

type Translate = ReturnType<typeof useTranslations>;

/** The rows a quoted withdrawal draws, by how the route SDP prepared settles. */
export type WithdrawSummaryKind = OperationOption["settlement"] | "quoted";

/**
 * Which rows a prepared withdrawal draws: an instant or delayed exit's, or, for a preparation
 * that names no single option, the quote alone.
 *
 * @param operation - The withdrawal SDP prepared.
 * @returns The kind of summary.
 */
export function withdrawSummaryKind(operation: Operation): WithdrawSummaryKind {
  return preparedWithdrawalOption(operation)?.settlement ?? "quoted";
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
 * When a delayed exit can pay or its shares can come back, as every surface states it: in UTC and
 * saying so, so no two of them name different days for one date.
 *
 * @param iso - The date, if known.
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The date with its zone, null while unknown.
 */
export function formatWithdrawalDate(
  iso: string | null | undefined,
  locale: string,
  t: Translate
): string | null {
  const date = formatDateTime(locale, "UTC", iso);
  return date === null ? null : t("DashboardEarn.core.dateUtc", { date });
}

/** The entered value sizes a redemption. Only settlement proves its payout. */
export function withdrawSubmitLabel(operation: Operation | undefined, t: Translate): string {
  if (operation === undefined) return t("DashboardEarn.core.withdraw");
  if (movementRecoveryRoute(operation) !== undefined)
    return t("DashboardEarn.core.cancelWithdrawal");
  return t(
    withdrawSummaryKind(operation) === "delayed"
      ? "DashboardEarn.core.requestWithdrawal"
      : "DashboardEarn.core.confirmWithdrawal"
  );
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
