"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { DetailRow } from "@sdp/ui/detail-list";
import type { ReactNode } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatDateTime } from "@/lib/date-format";
import { useClientNow } from "@/lib/use-client-now";
import { formatBasisPoints, formatReviewAmount, formatShareAmount } from "./earn-format";
import { EarnOperationCosts, EarnPayoutSwapRows } from "./earn-operation-review";
import { EarnSummaryLabel } from "./earn-transaction-fields";
import type { EarnSectionStep } from "./earn-transaction-section";
import {
  type WithdrawSummaryKind,
  withdrawalDates,
  withdrawSummaryKind,
} from "./earn-withdraw-terms";

/**
 * What a withdrawal section's summary says, route by route: an instant exit's proceeds, its
 * tolerance and the least it accepts, or a delayed exit's amount, the discount it takes, when
 * payment can start and when it can be cancelled. Each kind's rows are their own component,
 * picked by the prepared option (`withdrawSummaryKind`).
 */

/** What a withdrawal is about: its strategy, for the provider's name and the share mint. */
export interface EarnWithdrawStrategy {
  readonly name: string;
  readonly provider: string | undefined;
  readonly shareMint: string | undefined;
  /** Absent only for positions no longer listed in discovery. */
  readonly withdrawalSlippage?: EarnStrategy["withdrawalSlippage"];
  /** The cluster the strategy runs on; payout swaps run only where deposit swaps do. */
  readonly cluster?: SolanaCluster;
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
  instant: InstantSummary,
  delayed: DelayedSummary,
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
  const input = operation.terms.inputAmount;
  return (
    <>
      {input?.mint === props.position.shareMint ? <WithdrawalShares value={input.value} /> : null}
      <Summary operation={operation} {...props} />
    </>
  );
}

function WithdrawalShares({ value }: { value: string }) {
  const t = useTranslations();
  const locale = useLocale();
  const shares = formatShareAmount(value, locale, t, "review");
  return (
    <DetailRow fit="figure" label={t("DashboardEarn.core.redeeming")}>
      {shares}
    </DetailRow>
  );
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

/**
 * An instant exit: the proceeds expected, the tolerance, the least it pays before the
 * transaction fails, where it pays and that it pays in the same transaction, then the fees.
 */
function InstantSummary(props: SummaryProps) {
  const t = useTranslations();
  return (
    <>
      <ExpectedProceedsRows {...props} />
      <EarnPayoutSwapRows operation={props.operation} shareMint={props.strategy.shareMint} />
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <DetailRow fit="wrap" label={t("DashboardEarn.core.paidOut")}>
        {t("DashboardEarn.core.paidOutSameTransaction")}
      </DetailRow>
      <EarnOperationCosts operation={props.operation} position={props.position} />
    </>
  );
}

/** A quote that names no single route: its proceeds and the least it pays, then the fees. */
function QuotedSummary(props: SummaryProps) {
  return (
    <>
      <ExpectedProceedsRows {...props} />
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <EarnOperationCosts operation={props.operation} position={props.position} />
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
      <DetailRow fit="figure" label={t("DashboardEarn.core.estimate")}>
        {estimate
          ? formatReviewAmount(estimate, strategy.shareMint, locale, t)
          : t("DashboardEarn.core.quoteUnavailable")}
      </DetailRow>
      {minimum ? slippage : null}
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
          {formatReviewAmount(minimum, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
    </>
  );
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
 * lapse, when it can be cancelled. Then where it pays and the fees.
 */
function DelayedSummary(props: SummaryProps) {
  const t = useTranslations();
  const locale = useLocale();
  const now = useClientNow(60_000);
  const { operation, strategy } = props;
  const option = preparedWithdrawalOption(operation);
  if (option === null) return <QuotedSummary {...props} />;
  // The route's amount is already net of a solver's discount.
  const receive = operation.terms.estimate ?? option.amount;
  const dates = withdrawalDates(operation, option, now);
  // Only a request that can lapse waits to be cancelled: the solver queue's, with its fill window.
  const lapses =
    earnWithdrawalRouteOf(option)?.id === "solver_queue" ||
    option.fillWindowSeconds !== undefined ||
    operation.result?.withdrawalRequest?.sharesRecoverableAfter != null;
  return (
    <>
      <DetailRow fit="figure" label={t("DashboardEarn.core.estimate")}>
        {receive
          ? formatReviewAmount(receive, strategy.shareMint, locale, t)
          : t("DashboardEarn.core.quoteUnavailable")}
      </DetailRow>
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
          {formatReviewAmount(operation.terms.minimum, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      <DetailRow fit="wrap" label={t("DashboardEarn.core.paymentCanStartAfter")}>
        <UtcDate iso={dates.paymentCanStartAt} />
      </DetailRow>
      {lapses ? (
        <DetailRow fit="wrap" label={t("DashboardEarn.core.canCancelAfter")}>
          <UtcDate iso={dates.sharesRecoverableAfter} />
        </DetailRow>
      ) : null}
      {props.showPaidTo ? <PaidToRow {...props} /> : null}
      <EarnOperationCosts operation={operation} position={props.position} />
    </>
  );
}
