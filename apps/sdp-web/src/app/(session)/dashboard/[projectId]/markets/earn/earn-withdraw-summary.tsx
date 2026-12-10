"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import {
  type Operation,
  type OperationOption,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { DetailRow } from "@sdp/ui/detail-list";
import type { ReactNode } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import { useClientNow } from "@/lib/use-client-now";
import { formatAskedWithdrawal, formatBasisPoints, formatOperationAmount } from "./earn-format";
import { EarnOperationCosts, formatReviewTokenQuantity } from "./earn-operation-review";
import { EarnSummaryLabel } from "./earn-transaction-fields";
import type { EarnSectionStep } from "./earn-transaction-section";
import { earnWithdrawalRouteCopy } from "./earn-withdrawal-routes";

/**
 * What a withdrawal section's summary says, route by route: an instant exit's proceeds, its
 * tolerance and the least it accepts; a delayed exit's amount, the discount it takes and when
 * payment can start and the shares can come back; a recovery's shares; and, while a route is
 * still to be chosen, only where the money stands. Each route's rows are their own component,
 * picked by the prepared option (`withdrawSummaryKind`).
 */

type Translate = ReturnType<typeof useTranslations>;

/** What a withdrawal is about: its strategy, for the provider's name and the share mint. */
export interface EarnWithdrawStrategy {
  readonly name: string;
  readonly provider: string | undefined;
  readonly shareMint: string | undefined;
}

/** The rows a quoted withdrawal draws, by the route SDP prepared. */
type WithdrawSummaryKind = "choice" | "instant" | "delayed" | "recovery" | "quoted";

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

interface SummaryProps {
  operation: Operation;
  step: EarnSectionStep;
  position: EarnVaultPosition;
  /** Paid to, named in the summary where no From field names the wallet. */
  showPaidTo: boolean;
  /** The tolerance row the section draws (its control, or the tolerance sent), if any. */
  slippage: ReactNode;
  strategy: EarnWithdrawStrategy;
  walletName: (walletId: string) => string;
}

const SUMMARIES = {
  choice: ChoiceSummary,
  instant: InstantSummary,
  delayed: DelayedSummary,
  recovery: RecoverySummary,
  quoted: QuotedSummary,
} as const satisfies Record<WithdrawSummaryKind, (props: SummaryProps) => ReactNode>;

/**
 * The withdrawal summary: before Review the tolerance and where it pays, then the rows of the
 * route SDP prepared.
 *
 * @param props.operation - The withdrawal SDP prepared; undefined before Review.
 */
export function EarnWithdrawSummary({
  operation,
  ...props
}: Omit<SummaryProps, "operation"> & { operation: Operation | undefined }) {
  if (operation === undefined) {
    return (
      <>
        {props.slippage}
        {props.showPaidTo ? <PaidToRow {...props} /> : null}
      </>
    );
  }
  const Summary = SUMMARIES[withdrawSummaryKind(operation)];
  return <Summary operation={operation} {...props} />;
}

function PaidToRow({ position, walletName }: Pick<SummaryProps, "position" | "walletName">) {
  const t = useTranslations();
  return (
    <DetailRow fit="wrap" label={t("DashboardEarn.core.paidTo")}>
      {walletName(position.custodyWalletId)}
    </DetailRow>
  );
}

/** The tolerance the intent was prepared at, as the minimum's (i) words it. */
function preparedTolerance(operation: Operation, locale: string): string | undefined {
  const bps = operation.intent.kind === "earn.withdraw" ? operation.intent.slippageBps : undefined;
  return bps === undefined ? undefined : formatBasisPoints(bps, locale);
}

/** A route still to be chosen: only the wallet the money stands in; the routes say the rest. */
function ChoiceSummary({ position, walletName }: SummaryProps) {
  const t = useTranslations();
  return (
    <DetailRow fit="wrap" label={t("DashboardEarn.core.from")}>
      {walletName(position.custodyWalletId)}
    </DetailRow>
  );
}

/**
 * An instant exit: the proceeds expected, the tolerance, the least it pays before the
 * transaction fails, where it pays and that it pays in the same transaction, then the fees.
 */
function InstantSummary(props: SummaryProps) {
  const t = useTranslations();
  return (
    <>
      <ExpectedProceedsRows {...props} />
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <DetailRow fit="wrap" label={t("DashboardEarn.core.paidOut")}>
        {t("DashboardEarn.core.paidOutSameTransaction")}
      </DetailRow>
      <EarnOperationCosts operation={props.operation} />
    </>
  );
}

/** A quote that names no single route: its proceeds and the least it pays, then the fees. */
function QuotedSummary(props: SummaryProps) {
  return (
    <>
      <ExpectedProceedsRows {...props} />
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <EarnOperationCosts operation={props.operation} />
    </>
  );
}

function ExpectedProceedsRows({ operation, slippage, strategy }: SummaryProps) {
  const t = useTranslations();
  const locale = useLocale();
  const { estimate, minimum } = operation.terms;
  const tolerance = preparedTolerance(operation, locale);
  return (
    <>
      {estimate ? (
        <DetailRow fit="figure" label={t("DashboardEarn.core.expectedProceeds")}>
          {formatOperationAmount(estimate, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {slippage}
      {minimum ? (
        <DetailRow
          fit="figure"
          label={
            <EarnSummaryLabel
              hint={
                tolerance === undefined
                  ? t("DashboardEarn.core.minimumSharesHelpPlain")
                  : t("DashboardEarn.core.minimumSharesHelp", { tolerance })
              }
              label={t("DashboardEarn.core.minimumReceived")}
            />
          }
        >
          {formatOperationAmount(minimum, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
    </>
  );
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

/** A date in UTC, which v1 states every withdrawal date in; unknown says so. */
function UtcDate({ iso }: { iso: string | null }) {
  const t = useTranslations();
  const locale = useLocale();
  const date = iso === null ? null : formatDateTime(locale, "UTC", iso);
  if (date === null) {
    return (
      <span className="text-tertiary">{t("DashboardMarkets.strategyRecord.notPublished")}</span>
    );
  }
  return t("DashboardEarn.core.dateUtc", { date });
}

/**
 * A delayed exit: what it pays, the discount a solver takes where the route has one, the least it
 * accepts where the quote states one, when payment can start and, for a route whose request can
 * lapse, when the shares can come back. Then where it pays and the fees.
 */
function DelayedSummary(props: SummaryProps) {
  const t = useTranslations();
  const locale = useLocale();
  const now = useClientNow(60_000);
  const { operation, strategy } = props;
  const option = preparedWithdrawalOption(operation);
  if (option === null) return <QuotedSummary {...props} />;
  // The route's amount is already net of a solver's discount.
  const receive = option.amount ?? operation.terms.estimate;
  const dates = withdrawalDates(operation, option, now);
  // Only a request that can lapse returns its shares: the solver queue's, with its fill window.
  const lapses =
    earnWithdrawalRouteOf(option)?.id === "solver_queue" ||
    option.fillWindowSeconds !== undefined ||
    operation.result?.withdrawalRequest !== undefined;
  return (
    <>
      {receive ? (
        <DetailRow fit="figure" label={t("DashboardEarn.core.youReceive")}>
          {formatOperationAmount(receive, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {option.discountBps === undefined ? null : (
        <DetailRow
          fit="figure"
          label={
            <EarnSummaryLabel
              hint={t("DashboardEarn.core.youAcceptLessHelp")}
              label={t("DashboardEarn.core.youAcceptLess")}
            />
          }
        >
          {formatBasisPoints(option.discountBps, locale)}
        </DetailRow>
      )}
      {operation.terms.minimum ? (
        <DetailRow fit="figure" label={t("DashboardEarn.core.minimumReceived")}>
          {formatOperationAmount(operation.terms.minimum, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      <DetailRow fit="wrap" label={t("DashboardEarn.core.paymentCanStartAfter")}>
        <UtcDate iso={dates.paymentCanStartAt} />
      </DetailRow>
      {lapses ? (
        <DetailRow fit="wrap" label={t("DashboardEarn.core.getSharesBackAfter")}>
          <UtcDate iso={dates.sharesRecoverableAfter} />
        </DetailRow>
      ) : null}
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <EarnOperationCosts operation={operation} />
    </>
  );
}

/** A recovery: the shares it returns and the wallet they go back to, then the fees. */
function RecoverySummary({ operation, position, strategy, walletName }: SummaryProps) {
  const t = useTranslations();
  const locale = useLocale();
  const back = preparedWithdrawalOption(operation)?.amount ?? operation.terms.estimate;
  return (
    <>
      {back ? (
        <DetailRow fit="figure" label={t("DashboardEarn.core.youGetBack")}>
          {formatOperationAmount(back, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      <DetailRow fit="wrap" label={t("DashboardEarn.core.returnedTo")}>
        {walletName(position.custodyWalletId)}
      </DetailRow>
      <EarnOperationCosts operation={operation} />
    </>
  );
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
