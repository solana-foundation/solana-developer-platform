"use client";

import type { CustomerLedger, CustomerTotals } from "@sdp/types/earn-core";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { DateField } from "@sdp/ui/date-field";
import { InfoHint } from "@sdp/ui/info-hint";
import { Label } from "@sdp/ui/label";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { type ReactNode, useId } from "react";
import { ScopePicker } from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import { RecordBlock, RecordRow } from "@/components/refresh-record";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { useClientNow } from "@/lib/use-client-now";
import {
  CUSTOMER_PERIOD_PRESETS,
  type CustomerPeriod,
  type CustomerPeriodPreset,
  customerDayParams,
  customerPeriodQuery,
  customerPresetParams,
  readCustomerPeriod,
} from "./customer-totals-period";
import { type CustomerTotalsRead, useEarnCustomerTotals } from "./earn-data";
import { isPositiveDecimal } from "./earn-decimal";
import { formatEarnAmount, formatFeeTokenQuantity } from "./earn-format";
import { type EarnUnitTotal, sumByUnit } from "./earn-unit";
import {
  CUSTOMER_TOTALS_COLUMNS,
  CUSTOMER_TOTALS_CONTROLS,
  CUSTOMER_TOTALS_DATES,
  CUSTOMER_TOTALS_DAY,
  CUSTOMER_TOTALS_NOTE,
} from "./embedded-yield-layout";

const PRESET_LABELS = {
  "30d": "DashboardMarkets.customers.last30Days",
  "90d": "DashboardMarkets.customers.last90Days",
  all: "DashboardMarkets.customers.allTime",
} as const satisfies Record<CustomerPeriodPreset, MessageKey>;

const DAY_FIELDS = [
  { side: "from", label: "DashboardMarkets.customers.periodFrom" },
  { side: "to", label: "DashboardMarkets.customers.periodTo" },
] as const satisfies readonly { side: "from" | "to"; label: MessageKey }[];

const SETTLED_ROWS = [
  { side: "deposits", label: "DashboardMarkets.customers.periodDeposits" },
  { side: "withdrawals", label: "DashboardMarkets.customers.periodWithdrawals" },
] as const satisfies readonly { side: "deposits" | "withdrawals"; label: MessageKey }[];

const FEE_ROWS = [
  { payer: "wallet", label: "DashboardMarkets.customers.paidByCustomers" },
  { payer: "partner", label: "DashboardMarkets.customers.paidByFeePayer" },
  { payer: "sponsored", label: "DashboardMarkets.customers.paidBySdp" },
] as const satisfies readonly { payer: keyof CustomerTotals["networkFees"]; label: MessageKey }[];

/** What the sums leave out or can't confirm, worded for one and for more. */
const GAPS = [
  {
    count: "quotedFeeCount",
    one: "DashboardMarkets.customers.oneQuotedFee",
    many: "DashboardMarkets.customers.quotedFeeCount",
  },
  {
    count: "unknownFeeCount",
    one: "DashboardMarkets.customers.oneUnknownFee",
    many: "DashboardMarkets.customers.unknownFeeCount",
  },
  {
    count: "undatedFeeCount",
    one: "DashboardMarkets.customers.oneUndatedFee",
    many: "DashboardMarkets.customers.undatedFeeCount",
  },
  {
    count: "unknownAmountCount",
    one: "DashboardMarkets.customers.oneUnknownAmount",
    many: "DashboardMarkets.customers.unknownAmountCount",
  },
] as const satisfies readonly {
  count: keyof CustomerTotals["coverage"];
  one: MessageKey;
  many: MessageKey;
}[];

/** The presets beside From and To, which always show the days the totals cover. */
function PeriodControls({ period }: { period: CustomerPeriod }) {
  const t = useTranslations();
  const id = useId();
  return (
    <div className={CUSTOMER_TOTALS_CONTROLS}>
      <ScopePicker
        label={t("DashboardMarkets.customers.period")}
        onChange={(preset) => replaceDashboardSearchParams(customerPresetParams(preset))}
        options={CUSTOMER_PERIOD_PRESETS.map((preset) => ({
          id: preset,
          label: t(PRESET_LABELS[preset]),
        }))}
        value={period.preset}
      />
      <div className={CUSTOMER_TOTALS_DATES}>
        {DAY_FIELDS.map(({ side, label }) => (
          <div className={CUSTOMER_TOTALS_DAY} key={side}>
            <Label htmlFor={`${id}-${side}`}>{t(label)}</Label>
            <div className="sm:w-36">
              <DateField
                id={`${id}-${side}`}
                label={t(label)}
                onChange={(day) =>
                  replaceDashboardSearchParams(customerDayParams(period, side, day))
                }
                placeholder={t("Shared.SharedComponents.chooseDate")}
                value={period[side]}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function TotalsGroup({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <h3 className="flex h-5 items-center gap-1.5 text-body font-medium text-primary">
        {title}
        {hint ? <InfoHint text={hint} /> : null}
      </h3>
      <dl>{children}</dl>
    </div>
  );
}

/** A payer's network fees in SOL. A quote is labelled and never added to what was read on chain. */
function NetworkFee({ fee }: { fee: CustomerTotals["networkFees"]["wallet"] }) {
  const t = useTranslations();
  const locale = useLocale();
  const sol = (value: string) => formatFeeTokenQuantity({ mint: SOL_MINT, value }, locale);
  if (!isPositiveDecimal(fee.quoted)) return sol(fee.actual);
  const actual = isPositiveDecimal(fee.actual) ? `${sol(fee.actual)} + ` : "";
  return (
    <span>
      {actual}
      <span className="text-secondary">
        {t("DashboardMarkets.customers.quotedAmount", { amount: sol(fee.quoted) })}
      </span>
    </span>
  );
}

/** One side's settled totals, or a lone dollar line until a deposit settles and names a token. */
function settledTotals(
  side: "deposits" | "withdrawals",
  totals: CustomerTotals | undefined,
  tokenMints: readonly string[]
): readonly EarnUnitTotal[] {
  const settled = sumByUnit(
    totals?.totalsByToken.map((row) => ({ mint: row.tokenMint, value: row[side] })) ??
      tokenMints.map((mint) => ({ mint, value: undefined }))
  );
  return settled.length > 0 ? settled : [{ unit: "USD", value: totals && "0" }];
}

function nothingSettled({ totalsByToken, coverage }: CustomerTotals): boolean {
  return (
    coverage.unknownAmountCount === 0 &&
    !totalsByToken.some(
      (row) => isPositiveDecimal(row.deposits) || isPositiveDecimal(row.withdrawals)
    )
  );
}

/** Whether a customer transaction was ever charged, at a known amount or not. */
function hasNetworkFees({ networkFees, coverage }: CustomerTotals): boolean {
  return (
    coverage.quotedFeeCount > 0 ||
    coverage.unknownFeeCount > 0 ||
    FEE_ROWS.some(({ payer }) => isPositiveDecimal(networkFees[payer].actual))
  );
}

/** What the totals leave out, or that they could not be read, in the height the longest needs. */
function TotalsNote({ read }: { read: CustomerTotalsRead }) {
  const t = useTranslations();
  const locale = useLocale();
  if (read.status === "loading") {
    return (
      <>
        <span className="sr-only">{t("Shared.SharedComponents.loading")}</span>
        <SkeletonBlock className="my-1 h-3 w-72 max-w-full" />
      </>
    );
  }
  if (read.totals === undefined) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        {t("DashboardMarkets.customers.totalsFailed")}
        <Button
          loading={read.retrying}
          onClick={read.retry}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("DashboardMarkets.customers.totalsRetry")}
        </Button>
      </div>
    );
  }
  const { totals } = read;
  return [
    ...(read.status === "failed" ? [t("DashboardMarkets.customers.totalsStale")] : []),
    ...(nothingSettled(totals) ? [t("DashboardMarkets.customers.noTrackedSettlements")] : []),
    ...GAPS.flatMap(({ count, one, many }) => {
      const value = totals.coverage[count];
      return value ? [t(value === 1 ? one : many, { count: value.toLocaleString(locale) })] : [];
    }),
    t("DashboardMarkets.customers.outsideSdp"),
  ].join(" ");
}

/**
 * One period's totals. Every row keeps its place while the period loads or fails and holds no
 * figure of another period, so neither the page nor a reader is misled by a change of dates.
 */
function PeriodTotals({
  period,
  tokenMints,
}: {
  period: CustomerPeriod;
  /** The tokens customers have used, which hold the rows before the first read. */
  tokenMints: readonly string[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const read = useEarnCustomerTotals(customerPeriodQuery(period));
  const { status, totals } = read;
  const absent = status === "loading" ? <SkeletonBlock className="h-3.5 w-24" /> : "—";
  // Part of each row's key, so new figures replace the row. A figure that changed width in place
  // would slide along it, which counts as a layout shift.
  const shown = totals ? JSON.stringify(totals) : status;
  return (
    <>
      <div aria-busy={status === "loading"} className={CUSTOMER_TOTALS_COLUMNS}>
        <TotalsGroup title={t("DashboardMarkets.customers.settled")}>
          {SETTLED_ROWS.map(({ side, label }) => (
            <RecordRow key={`${side} ${shown}`} label={t(label)}>
              <div className="flex flex-col gap-1 tabular-nums md:items-end">
                {settledTotals(side, totals, tokenMints).map(({ unit, value }) => (
                  <div className="flex h-5 items-center" key={unit === "USD" ? unit : unit.mint}>
                    {value === undefined ? absent : formatEarnAmount(value, unit, locale)}
                  </div>
                ))}
              </div>
            </RecordRow>
          ))}
        </TotalsGroup>
        <TotalsGroup
          hint={t("DashboardMarkets.customers.networkFeeScopeHint")}
          title={t("DashboardMarkets.customers.networkFees")}
        >
          {FEE_ROWS.map(({ payer, label }) => (
            <RecordRow key={`${payer} ${shown}`} label={t(label)}>
              <div className="flex min-h-5 items-center tabular-nums">
                {totals ? <NetworkFee fee={totals.networkFees[payer]} /> : absent}
              </div>
            </RecordRow>
          ))}
        </TotalsGroup>
      </div>
      <div className={CUSTOMER_TOTALS_NOTE} role="status">
        <TotalsNote read={read} />
      </div>
    </>
  );
}

/**
 * What customers deposited, withdrew and paid in network fees over the days the viewer picks.
 * The dates live in the URL and belong to this block alone: the readings above it are current or
 * lifetime figures. It counts every customer wallet, so a filtered list never shortens it.
 */
export function CustomerTotalsBlock({ positions }: { positions: readonly CustomerLedger[] }) {
  const t = useTranslations();
  const now = useClientNow(60_000);
  const from = useDashboardSearchParam("from");
  const to = useDashboardSearchParam("to");
  const tokenMints = new Set(
    positions.filter((row) => row.tracked !== false).map((row) => row.tokenMint)
  );
  // The clock is read before the first paint, so the page never shows without the block.
  if (now === null) return null;
  const period = readCustomerPeriod(from, to, now);
  return (
    <RecordBlock
      hint={t("DashboardMarkets.customers.periodScopeHint")}
      title={t("DashboardMarkets.customers.periodTotals")}
    >
      <PeriodControls period={period} />
      <PeriodTotals period={period} tokenMints={[...tokenMints]} />
    </RecordBlock>
  );
}

/**
 * The same block while the project has no customer. A first deposit that fails on chain still pays
 * a network fee, so it shows once any was charged, or when that could not be read.
 */
export function CustomerTotalsWithoutCustomers() {
  const { totals, status } = useEarnCustomerTotals({});
  const show = totals ? hasNetworkFees(totals) : status === "failed";
  return show ? <CustomerTotalsBlock positions={[]} /> : null;
}
