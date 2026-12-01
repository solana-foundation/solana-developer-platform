"use client";

import {
  EARN_COMPOSITION_REFRESH_MINUTES,
  EARN_COMPOSITION_STALE_MINUTES,
} from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { useMemo } from "react";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import type { TranslationValues } from "@/i18n/translate";
import { useClientNow } from "@/lib/use-client-now";
import { formatAllocationWeight } from "./earn-format";

type DetailsSection = "composition" | "liquidity" | "timing";

type Strategy = Pick<EarnCoreStrategy, "provider" | "hostCluster" | "composition">;

/** Read-only content for one provider-details tab; no extra provider reads. */
export function PlumeVaultDetails({
  strategy,
  section,
}: {
  strategy: Strategy;
  section: DetailsSection;
}) {
  if (strategy.provider !== "plume" || strategy.hostCluster !== "mainnet-beta") return null;
  return <PlumeDetailsContent strategy={strategy} section={section} />;
}

function PlumeDetailsContent({
  strategy,
  section,
}: {
  strategy: Strategy;
  section: DetailsSection;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  const snapshot = strategy.composition;
  const age =
    snapshot && now !== null
      ? Math.max(0, Math.ceil((now - Date.parse(snapshot.asOf)) / 60_000))
      : null;
  // Kamino's tab shares this headroom: discovery is not polled here, so an
  // interval-length threshold would flag a healthy worker's snapshot as delayed
  // before that cycle's save lands.
  const isStale = age !== null && age > EARN_COMPOSITION_STALE_MINUTES;
  const readTimestamp = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
      }),
    [locale, timeZone]
  );
  const hasHoldings =
    snapshot && (snapshot.allocations.length > 0 || Number(snapshot.unallocated.pct) > 0);
  return (
    <>
      {isStale ? (
        <p className="mb-4 text-secondary" role="status">
          {t("DashboardMarkets.plumeDetails.stale", { minutes: age })}
        </p>
      ) : null}
      {section === "composition" ? (
        <PlumeCompositionSection hasHoldings={hasHoldings === true} snapshot={snapshot} />
      ) : null}
      {section === "liquidity" ? <PlumeLiquiditySection snapshot={snapshot} /> : null}
      {section === "timing" ? <PlumeTimingSection snapshot={snapshot} /> : null}
      <div className="mt-4 border-t border-border-subtle pt-3 text-tertiary">
        {snapshot ? (
          <>
            <p>
              {t("DashboardMarkets.plumeDetails.asOf", {
                date: readTimestamp.format(new Date(snapshot.asOf)),
              })}
            </p>
            {!isStale ? (
              <p>
                {t("DashboardMarkets.plumeDetails.freshness", {
                  minutes: EARN_COMPOSITION_REFRESH_MINUTES,
                })}
              </p>
            ) : null}
          </>
        ) : (
          <p>{t("DashboardMarkets.plumeDetails.unavailable")}</p>
        )}
        <a
          className="mt-2 inline-block text-secondary underline underline-offset-2 hover:text-primary"
          href="https://app.plume.org/docs/about/liquidity-and-redemptions"
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("DashboardMarkets.plumeDetails.source")}
        </a>
      </div>
    </>
  );
}

/** The holdings tab: one weight per reported asset, then the liquid share. */
function PlumeCompositionSection({
  hasHoldings,
  snapshot,
}: {
  hasHoldings: boolean;
  snapshot: Strategy["composition"] | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (!snapshot || !hasHoldings) {
    return (
      <section className="min-w-0">
        <p className="text-secondary">
          {t("DashboardMarkets.plumeDetails.compositionUnavailable")}
        </p>
      </section>
    );
  }
  return (
    <section className="min-w-0">
      <p className="mb-3 text-secondary">
        {t("DashboardMarkets.plumeDetails.compositionExplanation")}
      </p>
      <dl className="divide-y divide-border-subtle">
        {snapshot.allocations.map((holding) => (
          <div key={holding.reserve} className="flex justify-between gap-4 py-2">
            <dt className="min-w-0 break-words">{holding.marketName}</dt>
            <dd className="shrink-0 tabular-nums">
              {formatAllocationWeight(holding.actualPct, locale)}
            </dd>
          </div>
        ))}
        {Number(snapshot.unallocated.pct) > 0 ? (
          <div className="flex justify-between gap-4 py-2">
            <dt>{t("DashboardMarkets.plumeDetails.liquidAssets")}</dt>
            <dd className="shrink-0 tabular-nums">
              {formatAllocationWeight(snapshot.unallocated.pct, locale)}
            </dd>
          </div>
        ) : null}
      </dl>
      <p className="mt-3 text-tertiary">{t("DashboardMarkets.plumeDetails.compositionNote")}</p>
    </section>
  );
}

/** One tier's deadline label: `null` business days is a scheduled date, not a wait. */
function plumeTierDeadlineLabel(
  businessDays: number | null,
  t: (key: MessageKey, values?: TranslationValues) => string
): string {
  if (businessDays === null) return t("DashboardMarkets.plumeDetails.scheduled");
  if (businessDays === 1) return t("DashboardMarkets.plumeDetails.businessDayOne", { days: 1 });
  return t("DashboardMarkets.plumeDetails.businessDays", { days: businessDays });
}

/** The liquidity tab: the provider's cumulative redemption commitments by deadline. */
function PlumeLiquiditySection({ snapshot }: { snapshot: Strategy["composition"] | undefined }) {
  const t = useTranslations();
  const locale = useLocale();
  const usd = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
      }),
    [locale]
  );
  // These are provider calendar dates in Eastern time, not instants to shift into the viewer's zone.
  const deadline = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }),
    [locale]
  );
  return (
    <section className="min-w-0">
      <p className="mb-3 text-secondary">
        {t("DashboardMarkets.plumeDetails.liquidityExplanation")}
      </p>
      {snapshot?.liquiditySchedule?.length ? (
        <dl className="divide-y divide-border-subtle">
          {snapshot.liquiditySchedule.map((tier) => (
            <div
              key={`${tier.date}-${tier.businessDays}`}
              className="flex items-center justify-between gap-4 py-2"
            >
              <dt>
                {plumeTierDeadlineLabel(tier.businessDays, t)}
                <span className="block text-tertiary">
                  {deadline.format(new Date(`${tier.date}T12:00:00Z`))}
                </span>
              </dt>
              <dd className="shrink-0 tabular-nums">{usd.format(tier.liquidityUsd)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-secondary">{t("DashboardMarkets.plumeDetails.liquidityUnavailable")}</p>
      )}
      <p className="mt-3 text-tertiary">{t("DashboardMarkets.plumeDetails.liquidityNote")}</p>
    </section>
  );
}

/** The timing tab: the standard routes' published expectations, gaps stated as gaps. */
function PlumeTimingSection({ snapshot }: { snapshot: Strategy["composition"] | undefined }) {
  const t = useTranslations();
  return (
    <section className="min-w-0">
      <dl className="space-y-4">
        <div>
          <dt className="font-medium">{t("DashboardMarkets.plumeDetails.deposit")}</dt>
          <dd className="mt-1 text-secondary">
            {t("DashboardMarkets.plumeDetails.depositTiming")}
          </dd>
        </div>
        <div>
          <dt className="font-medium">{t("DashboardMarkets.plumeDetails.standardWithdrawal")}</dt>
          <dd className="mt-1 text-secondary">
            {snapshot?.withdrawalMinimumHours === undefined
              ? t("DashboardMarkets.plumeDetails.waitUnavailable")
              : t("DashboardMarkets.plumeDetails.minimumWait", {
                  hours: snapshot.withdrawalMinimumHours,
                })}
          </dd>
          <dd className="mt-1 text-tertiary">
            {t("DashboardMarkets.plumeDetails.standardTiming")}
          </dd>
        </div>
      </dl>
    </section>
  );
}
