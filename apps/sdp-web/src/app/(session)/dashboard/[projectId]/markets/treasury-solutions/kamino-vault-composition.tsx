"use client";

import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@sdp/ui/tooltip";
import { InfoIcon } from "lucide-react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useClientNow } from "@/lib/use-client-now";
import {
  formatAllocationWeight,
  formatKaminoAsOf,
  hasKaminoAllocationContent,
  kaminoDisclosureRows,
  kaminoMarketLabel,
} from "./kamino-allocations-format";

/**
 * A healthy worker refreshes every EARN_COMPOSITION_REFRESH_MINUTES, but the
 * snapshot's own markers can lag that: `fetchedAt` only moves when a refresh
 * SUCCEEDS, and an outage keeps the previous one. Judging staleness at the
 * interval itself would brand an ordinary outage-delayed snapshot stale one
 * run after it was fresh, so the threshold gets one full interval of headroom.
 */
const EARN_COMPOSITION_STALE_MINUTES = EARN_COMPOSITION_REFRESH_MINUTES * 2;

/** How current a composition snapshot is, named so its message can be selected with a switch. */
type KaminoCompositionFreshness =
  | { state: "unknown" }
  | { state: "stale"; ageMinutes: number }
  | { state: "fresh" };

function kaminoCompositionFreshness(
  fetchedAt: string,
  now: number | null
): KaminoCompositionFreshness {
  if (now === null) return { state: "unknown" };
  const ageMinutes = Math.max(0, Math.ceil((now - Date.parse(fetchedAt)) / 60_000));
  if (!Number.isFinite(ageMinutes)) return { state: "unknown" };
  if (ageMinutes > EARN_COMPOSITION_STALE_MINUTES) return { state: "stale", ageMinutes };
  return { state: "fresh" };
}

function KaminoAllocationsTooltipContent({
  composition,
  locale,
}: {
  composition: EarnCachedVaultComposition;
  locale: string;
}) {
  const t = useTranslations();
  const rows = kaminoDisclosureRows(composition);
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  const asOfLabel = formatKaminoAsOf(composition.asOf, locale, timeZone);
  const freshness = kaminoCompositionFreshness(composition.fetchedAt, now);
  let freshnessNote: string;
  switch (freshness.state) {
    case "unknown": {
      freshnessNote = t("DashboardMarkets.treasury.allocationsFreshnessUnknown");
      break;
    }
    case "stale": {
      freshnessNote = t("DashboardMarkets.treasury.allocationsStale", {
        minutes: freshness.ageMinutes,
      });
      break;
    }
    case "fresh": {
      freshnessNote = t("DashboardMarkets.treasury.allocationsFreshness", {
        minutes: EARN_COMPOSITION_REFRESH_MINUTES,
      });
      break;
    }
    default: {
      const exhaustive: never = freshness;
      throw new Error(`Unhandled composition freshness: ${String(exhaustive)}`);
    }
  }

  return (
    <>
      <p className="mb-2 font-medium">
        {t("DashboardMarkets.treasury.allocationsTitle")}
        <sup aria-hidden="true">*</sup>
      </p>
      <p className="mb-3 opacity-80">{t("DashboardMarkets.treasury.allocationsExplanation")}</p>
      {/* Two columns in a FIXED layout inside the tooltip's fixed width: the market column
      truncates on its child span (never the cell, see CLAUDE.md), the weight column is sized
      for "100.0%" and never wraps, so no market name or figure can run past the tooltip's
      edge. The visible caption explains what the percentages measure. */}
      <table className="w-full table-fixed border-collapse">
        <caption className="mb-2 text-left opacity-80">
          {t("DashboardMarkets.treasury.allocationsShares")}
        </caption>
        <colgroup>
          <col />
          <col className="w-16" />
        </colgroup>
        <thead>
          <tr className="opacity-80">
            <th className="pb-1.5 text-left font-normal" scope="col">
              {t("DashboardMarkets.treasury.allocationsMarket")}
            </th>
            <th className="pb-1.5 text-right font-normal" scope="col">
              {t("DashboardMarkets.treasury.allocationsAllocation")}
            </th>
          </tr>
        </thead>
        <tbody className="border-t border-border-subtle">
          {rows.map((row) =>
            row.kind === "market" ? (
              <tr key={row.reserve}>
                <td className="pt-1.5 pe-4">
                  <span className="block truncate" title={row.marketName}>
                    {kaminoMarketLabel(row.marketName)}
                  </span>
                </td>
                <td className="whitespace-nowrap pt-1.5 text-right tabular-nums">
                  {formatAllocationWeight(row.pct, locale)}
                </td>
              </tr>
            ) : (
              <tr className="opacity-80" key="idle">
                <td className="pt-1.5 pe-4">
                  <span className="block truncate">
                    {t("DashboardMarkets.treasury.allocationsIdle")}
                  </span>
                </td>
                <td className="whitespace-nowrap pt-1.5 text-right tabular-nums">
                  {formatAllocationWeight(row.pct, locale)}
                </td>
              </tr>
            )
          )}
        </tbody>
      </table>
      {rows.some((row) => row.kind === "idle") ? (
        <p className="mt-2 opacity-80">
          {t("DashboardMarkets.treasury.allocationsIdleExplanation")}
        </p>
      ) : null}
      <p className="mt-2 opacity-80">* {freshnessNote}</p>
      {asOfLabel ? (
        <span className="mt-2 block truncate opacity-80">
          {t("DashboardMarkets.treasury.allocationsAsOf", { date: asOfLabel })}
        </span>
      ) : null}
    </>
  );
}

/**
 * An info icon beside Kamino's name explains how the vault earns interest, with
 * its own composition on hover and focus. The composition rides the strategy
 * row itself — discovery attaches the one shared database snapshot, so this
 * costs no read of its own. A row without a snapshot (a devnet vault Kamino's
 * mainnet-only source cannot describe, a non-Kamino strategy, or a mainnet
 * vault before its first successful refresh) adds nothing.
 */
export function StrategyAllocations({
  strategy,
}: {
  strategy: Pick<EarnCoreStrategy, "composition">;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { composition } = strategy;
  if (!composition || !hasKaminoAllocationContent(composition)) return null;

  // A phone's detail line has room for the provider alone.
  return (
    <span className="ms-1.5 hidden @2xl:inline">
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={t("DashboardMarkets.treasury.allocationsTitle")}
              className="inline-flex items-center rounded-sm align-middle text-tertiary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong"
              type="button"
            >
              <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </button>
          </TooltipTrigger>
          <TooltipContent className="w-72 text-xs leading-5">
            <KaminoAllocationsTooltipContent composition={composition} locale={locale} />
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </span>
  );
}
