"use client";

import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
import { useLocale, useTranslations } from "@/i18n/provider";
import {
  formatEarnAmount,
  formatEarnAmounts,
  formatEarnings,
  formatProviderApy,
  joinAmounts,
} from "./earn-format";
import type { EarnSummaryStat } from "./earn-page-blocks";
import { earnStrategyRateValue, earnStrategyReferenceKey } from "./earn-strategy";
import { type EarnUnitTotal, sumByUnit } from "./earn-unit";
import { estimatedHoldingsApy } from "./holdings/holdings-allocation";

/** Est. earnings in each unit, with the exact figures for the hint once any is known. */
function customerEarnings(totals: readonly EarnUnitTotal[], locale: string) {
  const parts = totals.map(({ unit, value }) => {
    const unknown = formatEarnAmount(undefined, unit, locale);
    return formatEarnings(value, unit, locale) ?? { display: unknown, exact: unknown };
  });
  const known = totals.some(({ value }) => value !== undefined);
  return {
    display: joinAmounts(parts.map(({ display }) => display)) || "—",
    exact: known ? joinAmounts(parts.map(({ exact }) => exact)) : undefined,
  };
}

/** Use the complete selected wallet set, including its closed strategies, never the visible page. */
export function customerFigures(
  summary: EarnCorePositionSummary,
  addresses: ReadonlySet<string>,
  strategies: readonly EarnCoreStrategy[] | undefined,
  locale: string,
  incomplete = false
) {
  const records = (summary.customerHistory?.positions ?? []).filter((row) =>
    addresses.has(row.ownerAddress)
  );
  const live = summary.totalsByStrategy
    .flatMap((strategy) => strategy.positions ?? [])
    .filter((row) => addresses.has(row.ownerAddress));
  const historyIds = new Set(records.map((row) => row.id));
  const apy =
    incomplete || live.some((row) => !isWellKnownUsdStableMint(row.tokenMint))
      ? undefined
      : estimatedHoldingsApy({
          positions: live,
          strategies: strategies?.map((strategy) => ({
            provider: strategy.provider,
            providerReference: strategy.providerReference,
            currentApy: earnStrategyRateValue(strategy),
          })),
        });
  // Earnings are unknown on an untracked holding, while a settlement is pending, and on a new
  // position, which cannot inherit the basis of a previous one in the same vault.
  const earned = [
    ...records.map((row) => ({
      mint: row.tokenMint,
      value: row.pending || row.tracked === false ? null : row.earned,
    })),
    ...live
      .filter((row) => !historyIds.has(row.id))
      .map((row) => ({ mint: row.tokenMint, value: null })),
  ];
  // A watch has no settlement ledger, so it is left out rather than making a real one unknown.
  const ledgers = records.filter((row) => row.tracked !== false);
  const settled = (side: "deposits" | "withdrawals") =>
    formatEarnAmounts(
      sumByUnit(ledgers.map((row) => ({ mint: row.tokenMint, value: row[side] }))),
      locale
    ) || "—";
  return {
    apy,
    earned: customerEarnings(incomplete ? [] : sumByUnit(earned), locale),
    deposits: settled("deposits"),
    withdrawals: settled("withdrawals"),
    activeStrategies: new Set(
      live.map((row) => earnStrategyReferenceKey(row.provider, row.providerReference))
    ).size,
  };
}

export function useCustomerStats(figures: ReturnType<typeof customerFigures>): EarnSummaryStat[] {
  const locale = useLocale();
  const t = useTranslations();
  return [
    {
      id: "apy",
      label: t("DashboardMarkets.treasury.summaryLineApy"),
      value: formatProviderApy(figures.apy, locale),
      hint: t("DashboardMarkets.customers.apyHint"),
    },
    {
      id: "earned",
      label: t("DashboardMarkets.customers.earned"),
      value: figures.earned.display,
      hint: figures.earned.exact
        ? t("DashboardMarkets.customers.earnedCaption", { amount: figures.earned.exact })
        : t("DashboardMarkets.customers.earningsHint"),
    },
  ];
}
