import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { InfoHint } from "@sdp/ui/info-hint";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { type ReactNode, useState } from "react";
import { TokenMark } from "@/components/token-mark";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatEarnings } from "./earn-format";
import type { EarnAmountDisplay } from "./earn-row-amount";
import { EARN_SUMMARY_FIGURE, EARN_SUMMARY_LABEL } from "./earn-summary-layout";

/**
 * One figure in a summary's stat line: the value, what it is, and what it means behind an (i).
 * `refreshing` swaps the value for a placeholder while a settlement re-reads it.
 */
export interface EarnSummaryStat {
  id: string;
  label: string;
  value: ReactNode;
  hint?: string;
  refreshing?: boolean;
}

/** Keep the Markets and Strategies figures and their accessible hints in sync. */
export function useNetEarningsStat(
  earnedUsd: string | undefined,
  refreshing: boolean
): EarnSummaryStat {
  const t = useTranslations();
  const locale = useLocale();
  // A refresh withholds the previous amount from the hint as well as the row.
  const earnings = refreshing ? undefined : formatEarnings(earnedUsd, "USD", locale);
  return {
    id: "earned",
    label: t("DashboardMarkets.overview.netEarnings"),
    value: earnings?.display ?? "—",
    hint: earnings
      ? t("DashboardMarkets.overview.earnedCaption", { amount: earnings.exact })
      : t("DashboardMarkets.overview.earnedUnavailable"),
    refreshing,
  };
}

/**
 * A row's amount over the line that qualifies it, both at the cell's end. A figure never breaks
 * inside its digits: one whose unit or dollar sign a space sets apart may wrap at that space, and
 * any other stays whole, spilling into the gap before it when a column is too narrow.
 *
 * @param props - The amount's props.
 * @param props.amount - The figure, its note and what only a screen reader hears.
 * @param props.className - How the two sit where a row is one line.
 * @param props.noteClassName - The note's size, where it is smaller than the figure's.
 * @returns The amount.
 */
export function EarnRowAmount({
  amount,
  className,
  noteClassName,
}: {
  amount: EarnAmountDisplay;
  className?: string;
  noteClassName?: string;
}) {
  return (
    <span className={cn("flex flex-col items-end", className)}>
      <span className={cn("shrink-0", amount.figure.includes(" ") && "whitespace-normal")}>
        {amount.figure}
        {amount.spokenNote ? <span className="sr-only"> {amount.spokenNote}</span> : null}
      </span>
      {amount.note ? (
        <span className={cn("whitespace-normal text-tertiary", noteClassName)}>{amount.note}</span>
      ) : null}
    </span>
  );
}

/**
 * Try again: re-reads what failed, spinning in place while it reads.
 *
 * @param props - The button's props.
 * @param props.onRetry - Reads again, settled once every read has.
 * @returns The button.
 */
export function EarnRetryButton({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const t = useTranslations();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };
  return (
    <Button
      loading={retrying}
      onClick={() => void retry()}
      size="sm"
      type="button"
      variant="outline"
    >
      {t("DashboardMarkets.strategyRecord.retry")}
    </Button>
  );
}

/** A verb in all its words, or in the one a phone has room for. Its name keeps them all. */
export function EarnVerb({ full, short }: { full: string; short: string }) {
  return (
    <>
      <span aria-hidden="true" className="@2xl:hidden">
        {short}
      </span>
      <span className="sr-only @2xl:not-sr-only">{full}</span>
    </>
  );
}

/**
 * A row's figure whose read is in flight: a placeholder the figure's own size, so the row keeps its
 * height, and its words for assistive tech. Affected amounts wait for a verified read rather than
 * showing the one before the movement. It is no status region, since a list would announce every
 * row at once.
 *
 * @param props - The placeholder's props.
 * @param props.className - The figure's size.
 * @returns The placeholder.
 */
export function RowBalanceRefreshing({ className }: { className: string }) {
  const t = useTranslations();
  return (
    <>
      <span className="sr-only">{t("DashboardMarkets.treasury.positionBalanceSyncing")}</span>
      <SkeletonBlock className={className} />
    </>
  );
}

/**
 * `RowBalanceRefreshing` for a page's own figure, announced as its read starts.
 *
 * @param props - The placeholder's props.
 * @param props.className - The figure's size.
 * @returns The placeholder.
 */
export function BalanceRefreshing({ className }: { className: string }) {
  const t = useTranslations();
  return (
    <div
      aria-label={t("DashboardMarkets.treasury.positionBalanceSyncing")}
      className="flex items-center"
      role="status"
    >
      <RowBalanceRefreshing className={className} />
    </div>
  );
}

/**
 * An Earn page's summary, as Payments sets a balance: a 13px label (an (i) after it when the
 * figure is withheld), the 40px hero figure 6px under it, then a rule and the 24px stat line.
 * Strategies opens with it, and `EarnSummarySkeleton` draws its footprint.
 */
export function EarnSummary({
  figure,
  hint,
  label,
  stats,
}: {
  figure: ReactNode;
  hint?: string;
  label: string;
  stats: readonly EarnSummaryStat[];
}) {
  return (
    <section className="min-w-0" data-earn-summary="">
      <h2 className={EARN_SUMMARY_LABEL}>
        {label}
        {hint ? <InfoHint text={hint} /> : null}
      </h2>
      <div className={EARN_SUMMARY_FIGURE}>{figure}</div>
      <EarnSummaryStatLine className="mt-10 border-t border-border-default pt-6" stats={stats} />
    </section>
  );
}

/**
 * A summary's stat line: each figure at 16px over its 13px words, on one baseline as Payments
 * sets its counts, a middle dot between them and an (i) after one that says what it means.
 * Each figure brings the dot before it and the row starts one dot to the left, so a dot that
 * would open a line is clipped. A figure that fills the line, as earnings in several currencies
 * do on a phone, drops its words under it. `EarnSummary` closes with it, and the Markets
 * overview's hero with its facts.
 *
 * @param props - The line's props.
 * @param props.stats - The figures, in order.
 * @param props.className - Where the line sits (a rule above it, its margin).
 * @returns The stat line.
 */
export function EarnSummaryStatLine({
  className,
  stats,
}: {
  className?: string;
  stats: readonly EarnSummaryStat[];
}) {
  return (
    <div className={cn("overflow-x-clip text-meta text-secondary", className)}>
      <div className="-ml-6.5 flex min-h-6 flex-wrap gap-y-1">
        {stats.map((stat) => (
          <div className="flex items-center" key={stat.id}>
            <span aria-hidden="true" className="w-6.5 shrink-0 text-center text-tertiary">
              ·
            </span>
            <div className="flex min-h-6 flex-wrap items-baseline gap-x-1">
              <div className="text-field font-medium text-primary tabular-nums">
                {stat.refreshing ? <BalanceRefreshing className="h-4 w-12" /> : stat.value}
              </div>
              <span className="flex items-center gap-1">
                {stat.label}
                {stat.hint ? <InfoHint text={stat.hint} /> : null}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A table row's subject over its 13px detail line, both truncating with the whole text kept in a
 * title, as every Earn table sets its first cell.
 */
export function EarnRowIdentity({
  asset,
  detail,
  name,
}: {
  asset?: { mint: string; symbol: string };
  detail: ReactNode;
  name: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      {asset ? <TokenMark mint={asset.mint} size="sm" symbol={asset.symbol} /> : null}
      <span className="min-w-0">
        <span className="block truncate font-medium text-primary" title={name}>
          {name}
        </span>
        <span
          className="block truncate text-tertiary"
          title={typeof detail === "string" ? detail : undefined}
        >
          {detail}
        </span>
      </span>
    </span>
  );
}
