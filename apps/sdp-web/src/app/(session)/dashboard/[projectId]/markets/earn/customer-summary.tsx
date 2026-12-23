"use client";

import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatExactAmount } from "@/lib/token-amount-format";
import type { CustomerHolding } from "./earn-customers-data";
import {
  formatNetEarningsUsd,
  formatProviderApy,
  formatSignedPositionAmount,
  tokenSymbol,
} from "./earn-format";
import type { EarnSummaryStat } from "./earn-page-blocks";
import { earnStrategyRateValue, earnStrategyReferenceKey } from "./earn-strategy";
import { estimatedHoldingsApy, isWellKnownUsdStableMint } from "./holdings/holdings-allocation";

type Amount = { tokenMint: string; value: string | null };
type FormattedAmount = { display: string; exact?: string };

/** Add only dollar stablecoins at par. Keep every other mint distinct and preserve sub-cent amounts. */
function customerAmounts(amounts: readonly Amount[], locale: string, earnings = false) {
  const groups = new Map<string, (string | null)[]>();
  for (const { tokenMint, value } of amounts) {
    const unit = isWellKnownUsdStableMint(tokenMint) ? "USD" : tokenMint;
    const group = groups.get(unit) ?? [];
    group.push(value);
    groups.set(unit, group);
  }
  const formatted = Array.from(groups, ([unit, values]): FormattedAmount => {
    const total = values.every((v) => v !== null) ? sumSignedDecimalAmounts(values) : undefined;
    if (total === undefined) return { display: unit === "USD" ? "—" : `— ${tokenSymbol(unit)}` };
    if (unit === "USD") {
      if (earnings) return formatNetEarningsUsd(total, locale) ?? { display: "—" };
      return { display: `$${formatExactAmount(total, locale)}` };
    }
    const exact = formatExactAmount(total, locale, tokenSymbol(unit));
    return {
      display: earnings
        ? (formatSignedPositionAmount(total, { mint: unit }, locale) ?? "—")
        : exact,
      exact,
    };
  });
  return {
    display: formatted.map((amount) => amount.display).join(", ") || "—",
    exact: formatted.some((amount) => amount.exact)
      ? formatted.map((amount) => amount.exact ?? amount.display).join(", ")
      : undefined,
  };
}

export function walletHoldings(holding: CustomerHolding, locale: string) {
  if (holding === undefined) return "—";
  return holding.length
    ? customerAmounts(holding, locale).display
    : `$${formatExactAmount("0", locale)}`;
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
  // A new position in the same vault cannot inherit a previous position's basis.
  const missing = live
    .filter((row) => !historyIds.has(row.id))
    .map((row) => ({ tokenMint: row.tokenMint, value: null }));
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
  const total = (field: "deposits" | "withdrawals" | "earned") => {
    const earnings = field === "earned";
    if (earnings && incomplete) return { display: "—", exact: undefined };
    // A watch has no settlement ledger. Keep unknown amounts from real
    // ledgers unknown, and withhold earnings on any untracked holding.
    const included = earnings ? records : records.filter((row) => row.tracked !== false);
    const amounts = included.map((row) => ({
      tokenMint: row.tokenMint,
      value: earnings && (row.pending || row.tracked === false) ? null : row[field],
    }));
    return customerAmounts(earnings ? [...amounts, ...missing] : amounts, locale, earnings);
  };
  return {
    apy,
    earned: total("earned"),
    deposits: total("deposits").display,
    withdrawals: total("withdrawals").display,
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
