"use client";

import type { EarnStrategy } from "@sdp/types/earn";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@sdp/ui/tooltip";
import { InfoIcon } from "lucide-react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useClientNow } from "@/lib/use-client-now";
import { type KaminoVaultAllocationsRead, kaminoAllocationsVault } from "./kamino-allocations";
import {
  formatAllocationWeight,
  formatKaminoAsOf,
  hasKaminoAllocationContent,
  kaminoDisclosureRows,
  kaminoMarketLabel,
} from "./kamino-allocations-format";
import type { KaminoVaultAllocations } from "./kamino-allocations-schema";

/** How current a composition snapshot is, named so its message can be selected with a switch. */
type KaminoCompositionFreshness =
  | { state: "unknown" }
  | { state: "stale"; ageMinutes: number }
  | { state: "fresh" };

function kaminoCompositionFreshness(
  asOf: string | undefined,
  now: number | null
): KaminoCompositionFreshness {
  if (now === null || asOf === undefined) return { state: "unknown" };
  const ageMinutes = Math.max(0, Math.ceil((now - Date.parse(asOf)) / 60_000));
  if (!Number.isFinite(ageMinutes)) return { state: "unknown" };
  if (ageMinutes > EARN_COMPOSITION_REFRESH_MINUTES) return { state: "stale", ageMinutes };
  return { state: "fresh" };
}

function KaminoAllocationsTooltipContent({
  allocations,
  locale,
}: {
  allocations: KaminoVaultAllocations;
  locale: string;
}) {
  const t = useTranslations();
  const rows = kaminoDisclosureRows(allocations);
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  const asOfLabel = formatKaminoAsOf(allocations.asOf, locale, timeZone);
  const freshness = kaminoCompositionFreshness(allocations.asOf, now);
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
 * An info icon beside Kamino's name explains how the vault earns interest, with its own
 * allocations on hover and focus from the table's one read. Other providers, and devnet
 * vaults Kamino's mainnet-only source cannot describe, add
 * nothing and are never part of that read. A later failed read keeps the last disclosure rather
 * than blanking it.
 */
export function StrategyAllocations({
  allocationsRead,
  strategy,
}: {
  allocationsRead: KaminoVaultAllocationsRead;
  strategy: Pick<EarnStrategy, "provider" | "providerReference" | "hostCluster">;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const vaultAddress = kaminoAllocationsVault(strategy);
  const allocations =
    vaultAddress === undefined ? undefined : allocationsRead.allocationsByVault?.[vaultAddress];
  if (!allocations || !hasKaminoAllocationContent(allocations)) return null;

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
            <KaminoAllocationsTooltipContent allocations={allocations} locale={locale} />
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </span>
  );
}
