"use client";

import { Popover } from "@base-ui/react/popover";
import { Tabs } from "@base-ui/react/tabs";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import { InfoIcon } from "lucide-react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { useClientNow } from "@/lib/use-client-now";

type Strategy = Pick<EarnCoreStrategy, "provider" | "hostCluster" | "composition">;

const TAB_CLASS =
  "flex-1 rounded-control px-3 py-1.5 text-xs text-secondary outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-border-strong data-[active]:bg-surface data-[active]:text-primary data-[active]:shadow-sm";

/** Uses the existing discovery snapshot. Opening or hovering never causes provider I/O. */
export function PlumeVaultDetails({ strategy }: { strategy: Strategy }) {
  const t = useTranslations();
  if (strategy.provider !== "plume" || strategy.hostCluster !== "mainnet-beta") return null;
  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={120}
        aria-label={t("DashboardMarkets.plumeDetails.title")}
        className="ms-1.5 inline-flex items-center rounded-sm align-middle text-tertiary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={8}
          collisionPadding={16}
          className="z-50"
        >
          <Popover.Popup
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            className="max-h-[min(80dvh,var(--available-height))] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-card border border-border-subtle bg-surface p-4 text-xs leading-5 text-primary shadow-lg outline-none"
          >
            <Popover.Title className="font-medium">
              {t("DashboardMarkets.plumeDetails.title")}
            </Popover.Title>
            <Popover.Description className="mt-1 text-tertiary">
              {t("DashboardMarkets.plumeDetails.description")}
            </Popover.Description>
            <PlumeDetailsContent strategy={strategy} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function PlumeDetailsContent({ strategy }: { strategy: Strategy }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  const snapshot = strategy.composition;
  const age =
    snapshot && now !== null
      ? Math.max(0, Math.ceil((now - Date.parse(snapshot.asOf)) / 60_000))
      : null;
  const isStale = age !== null && age > EARN_COMPOSITION_REFRESH_MINUTES;
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
    minimumFractionDigits: 1,
  });
  const usd = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  // These are provider calendar dates in Eastern time, not instants to shift into the viewer's zone.
  const deadline = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const hasHoldings =
    snapshot && (snapshot.allocations.length > 0 || Number(snapshot.unallocated.pct) > 0);
  return (
    <>
      {isStale ? (
        <p className="mt-3 text-secondary" role="status">
          {t("DashboardMarkets.plumeDetails.stale", { minutes: age })}
        </p>
      ) : null}
      <Tabs.Root defaultValue="composition" className="mt-4">
        <Tabs.List
          aria-label={t("DashboardMarkets.plumeDetails.title")}
          className="mb-4 flex gap-1 rounded-control bg-surface-tile p-1"
        >
          <Tabs.Tab value="composition" className={TAB_CLASS}>
            {t("DashboardMarkets.plumeDetails.composition")}
          </Tabs.Tab>
          <Tabs.Tab value="liquidity" className={TAB_CLASS}>
            {t("DashboardMarkets.plumeDetails.liquidity")}
          </Tabs.Tab>
          <Tabs.Tab value="timing" className={TAB_CLASS}>
            {t("DashboardMarkets.plumeDetails.timing")}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="composition">
          {hasHoldings ? (
            <>
              <p className="mb-3 text-secondary">
                {t("DashboardMarkets.plumeDetails.compositionExplanation")}
              </p>
              <dl className="divide-y divide-border-subtle">
                {snapshot.allocations.map((holding) => (
                  <div key={holding.reserve} className="flex justify-between gap-4 py-2">
                    <dt className="min-w-0 break-words">{holding.marketName}</dt>
                    <dd className="shrink-0 tabular-nums">
                      {percent.format(Number(holding.actualPct) / 100)}
                    </dd>
                  </div>
                ))}
                {Number(snapshot.unallocated.pct) > 0 ? (
                  <div className="flex justify-between gap-4 py-2">
                    <dt>{t("DashboardMarkets.plumeDetails.liquidAssets")}</dt>
                    <dd className="shrink-0 tabular-nums">
                      {percent.format(Number(snapshot.unallocated.pct) / 100)}
                    </dd>
                  </div>
                ) : null}
              </dl>
              <p className="mt-3 text-tertiary">
                {t("DashboardMarkets.plumeDetails.compositionNote")}
              </p>
            </>
          ) : (
            <p className="text-secondary">
              {t("DashboardMarkets.plumeDetails.compositionUnavailable")}
            </p>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="liquidity">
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
                    {tier.businessDays === null
                      ? t("DashboardMarkets.plumeDetails.scheduled")
                      : t(
                          tier.businessDays === 1
                            ? "DashboardMarkets.plumeDetails.businessDayOne"
                            : "DashboardMarkets.plumeDetails.businessDays",
                          { days: tier.businessDays }
                        )}
                    <span className="block text-tertiary">
                      {deadline.format(new Date(`${tier.date}T12:00:00Z`))}
                    </span>
                  </dt>
                  <dd className="shrink-0 tabular-nums">{usd.format(tier.liquidityUsd)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-secondary">
              {t("DashboardMarkets.plumeDetails.liquidityUnavailable")}
            </p>
          )}
          <p className="mt-3 text-tertiary">{t("DashboardMarkets.plumeDetails.liquidityNote")}</p>
        </Tabs.Panel>
        <Tabs.Panel value="timing">
          <dl className="space-y-4">
            <div>
              <dt className="font-medium">{t("DashboardMarkets.plumeDetails.deposit")}</dt>
              <dd className="mt-1 text-secondary">
                {t("DashboardMarkets.plumeDetails.depositTiming")}
              </dd>
            </div>
            <div>
              <dt className="font-medium">
                {t("DashboardMarkets.plumeDetails.standardWithdrawal")}
              </dt>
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
            <div>
              <dt className="font-medium">
                {t("DashboardMarkets.plumeDetails.instantWithdrawal")}
              </dt>
              <dd className="mt-1 text-secondary">
                {t("DashboardMarkets.plumeDetails.instantTiming")}
              </dd>
            </div>
          </dl>
        </Tabs.Panel>
      </Tabs.Root>
      <div className="mt-4 border-t border-border-subtle pt-3 text-tertiary">
        {snapshot ? (
          <>
            <p>
              {t("DashboardMarkets.plumeDetails.asOf", {
                date: new Intl.DateTimeFormat(locale, {
                  dateStyle: "medium",
                  timeStyle: "short",
                  timeZone,
                }).format(new Date(snapshot.asOf)),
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
