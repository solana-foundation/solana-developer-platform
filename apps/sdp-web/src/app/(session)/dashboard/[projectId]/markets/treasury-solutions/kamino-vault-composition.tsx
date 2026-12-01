"use client";

import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import { formatAllocationWeight } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useClientNow } from "@/lib/use-client-now";
import {
  formatKaminoAsOf,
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

/**
 * The composition tab's content for a Kamino strategy, from the snapshot the
 * strategy row itself carries — discovery attaches the one shared database
 * snapshot, so this costs no read of its own.
 */
export function KaminoVaultComposition({
  allocations,
}: {
  allocations: EarnCachedVaultComposition;
}) {
  const locale = useLocale();
  const t = useTranslations();
  const rows = kaminoDisclosureRows(allocations);
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  const asOfLabel = formatKaminoAsOf(allocations.asOf, locale, timeZone);
  const freshness = kaminoCompositionFreshness(allocations.fetchedAt, now);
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
      {/* Keep amounts whole and let long market labels wrap inside the expanded row. */}
      <table className="w-full table-fixed border-collapse">
        <caption className="mb-2 caption-top text-left opacity-80">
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
                  <span className="block break-words" title={row.marketName}>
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
                  <span className="block break-words">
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
        <span className="mt-2 block break-words opacity-80">
          {t("DashboardMarkets.treasury.allocationsAsOf", { date: asOfLabel })}
        </span>
      ) : null}
    </>
  );
}
