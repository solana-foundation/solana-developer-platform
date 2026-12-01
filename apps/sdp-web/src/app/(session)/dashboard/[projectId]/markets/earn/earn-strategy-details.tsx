"use client";

import type { EarnStrategy } from "@sdp/types/earn";
import {
  EARN_COMPOSITION_OFF_CHAIN_RESERVE,
  EARN_COMPOSITION_REFRESH_MINUTES,
  type EarnCachedVaultComposition,
} from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { Tab, TabList, TabPanel, Tabs } from "@solana/design-system/tabs";
import { type ReactNode, useMemo } from "react";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import type { TranslationValues } from "@/i18n/translate";
import { formatDateTime } from "@/lib/date-format";
import { useClientNow } from "@/lib/use-client-now";
import {
  type CompositionFreshness,
  compositionFreshness,
  earnStrategyLiquidityLabel,
  formatAllocationWeight,
} from "./earn-format";
import {
  type StrategyCompositionRow,
  strategyCompositionRows,
  strategyHoldingName,
} from "./strategy-composition";
import { type StrategyDetailsCopy, strategyDetailsCopy } from "./strategy-details-copy";

/**
 * Every strategy a details disclosure can describe: discovery rows carry
 * composition (only discovery populates it), Treasury's rows keep it optional
 * beside the catalogue fields they join.
 */
type Strategy = EarnStrategy & Pick<EarnCoreStrategy, "composition">;

type Snapshot = EarnCachedVaultComposition | undefined;

type LiquiditySchedule = NonNullable<EarnCachedVaultComposition["liquiditySchedule"]>;

type Translate = (key: MessageKey, values?: TranslationValues) => string;

const SECTIONS = ["composition", "liquidity", "timing"] as const;

type DetailsSection = (typeof SECTIONS)[number];

/**
 * The details every strategy shows, DeFi vault or RWA fund alike: one layout,
 * fed by the strategy's own data (its catalogue fields and the composition
 * snapshot discovery attaches) and its provider's wording
 * (`strategyDetailsCopy`). A section the strategy does not report says so;
 * nothing renders a figure the strategy did not carry, and nothing here reads
 * a provider.
 */
export function EarnStrategyDetails({ strategy }: { strategy: Strategy }) {
  const t = useTranslations();
  const copy = strategyDetailsCopy(strategy.provider);
  return (
    <Tabs defaultValue="composition" className="flex min-h-0 flex-1 flex-col">
      <TabList className="mx-6 mb-5 flex shrink-0 gap-1 rounded-control bg-surface-tile p-1">
        {SECTIONS.map((section) => (
          <Tab key={section} value={section} className="flex-1">
            {t(`DashboardMarkets.strategyDetails.${section}`)}
          </Tab>
        ))}
      </TabList>
      {SECTIONS.map((section) => (
        <TabPanel
          key={section}
          value={section}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6 text-meta leading-5 text-secondary outline-none"
        >
          <StrategyDetailsPanel section={section} strategy={strategy} copy={copy} />
        </TabPanel>
      ))}
    </Tabs>
  );
}

/** One tab: the section, then where its figures come from. */
function StrategyDetailsPanel({
  section,
  strategy,
  copy,
}: {
  section: DetailsSection;
  strategy: Strategy;
  copy: StrategyDetailsCopy;
}) {
  const snapshot = strategy.composition;
  const content = (
    <StrategyDetailsSection section={section} strategy={strategy} snapshot={snapshot} copy={copy} />
  );
  // Only a snapshot has an age to count, so a strategy without one runs no clock.
  if (!snapshot) {
    return (
      <>
        {content}
        <StrategyDetailsSources source={copy.source} />
      </>
    );
  }
  return (
    <SnapshotPanel snapshot={snapshot} source={copy.source}>
      {content}
    </SnapshotPanel>
  );
}

/** A tab backed by a snapshot: a notice while it is stale, its read time below. */
function SnapshotPanel({
  snapshot,
  source,
  children,
}: {
  snapshot: EarnCachedVaultComposition;
  source: StrategyDetailsCopy["source"];
  children: ReactNode;
}) {
  const t = useTranslations();
  // Read before the first paint, so a stale notice never pops in after the tab shows.
  const now = useClientNow(15_000);
  // Judged on `fetchedAt`: the cache's marker only moves when a refresh
  // SUCCEEDS, and the shared threshold carries one interval of headroom.
  const freshness = compositionFreshness(snapshot.fetchedAt, now);
  return (
    <>
      {freshness.state === "stale" ? (
        <p className="mb-4 text-secondary" role="status">
          {t("DashboardMarkets.strategyDetails.stale", { minutes: freshness.ageMinutes })}
        </p>
      ) : null}
      {children}
      <StrategyDetailsSources observation={{ asOf: snapshot.asOf, freshness }} source={source} />
    </>
  );
}

function StrategyDetailsSection({
  section,
  strategy,
  snapshot,
  copy,
}: {
  section: DetailsSection;
  strategy: Strategy;
  snapshot: Snapshot;
  copy: StrategyDetailsCopy;
}) {
  switch (section) {
    case "composition":
      return <CompositionSection snapshot={snapshot} copy={copy} />;
    case "liquidity":
      return <LiquiditySection strategy={strategy} snapshot={snapshot} copy={copy} />;
    case "timing":
      return <TimingSection snapshot={snapshot} copy={copy} />;
    default: {
      const unhandledSection: never = section;
      throw new Error(`Unknown strategy details section: ${JSON.stringify(unhandledSection)}`);
    }
  }
}

/** The holdings: one weight per reported holding, heaviest first, then the unallocated share. */
function CompositionSection({ snapshot, copy }: { snapshot: Snapshot; copy: StrategyDetailsCopy }) {
  const t = useTranslations();
  const locale = useLocale();
  const rows = snapshot ? strategyCompositionRows(snapshot) : [];
  if (rows.length === 0) {
    return (
      <section className="min-w-0">
        <p className="text-secondary">
          {t("DashboardMarkets.strategyDetails.compositionUnavailable")}
        </p>
      </section>
    );
  }
  const showsUnallocated = rows.some((row) => row.kind === "unallocated");
  return (
    <section className="min-w-0">
      <p className="mb-3 text-secondary">{t(copy.compositionExplanation)}</p>
      <dl className="divide-y divide-border-subtle">
        {rows.map((row) => (
          <div
            key={row.kind === "holding" ? `holding:${row.reserve}` : "unallocated"}
            className="flex justify-between gap-4 py-2"
          >
            <CompositionRowName row={row} copy={copy} />
            <dd className="shrink-0 tabular-nums">{formatAllocationWeight(row.pct, locale)}</dd>
          </div>
        ))}
      </dl>
      {showsUnallocated && copy.unallocatedNote ? (
        <p className="mt-3 text-tertiary">{t(copy.unallocatedNote)}</p>
      ) : null}
      {copy.compositionNote ? (
        <p className="mt-3 text-tertiary">{t(copy.compositionNote)}</p>
      ) : null}
    </section>
  );
}

/** A row's name; a shortened address keeps the full string in `title`. */
function CompositionRowName({
  row,
  copy,
}: {
  row: StrategyCompositionRow;
  copy: StrategyDetailsCopy;
}) {
  const t = useTranslations();
  if (row.kind === "unallocated") return <dt>{t(copy.unallocatedLabel)}</dt>;
  if (row.reserve === EARN_COMPOSITION_OFF_CHAIN_RESERVE) {
    return (
      <dt className="min-w-0 break-words">
        {t("DashboardMarkets.strategyDetails.offChainAssets")}
      </dt>
    );
  }
  const name = strategyHoldingName(row.marketName);
  return (
    <dt
      className="min-w-0 break-words"
      title={name === row.marketName ? undefined : row.marketName}
    >
      {name}
    </dt>
  );
}

/** Redemption capacity: the provider's schedule when it reports one, else the catalogue's term. */
function LiquiditySection({
  strategy,
  snapshot,
  copy,
}: {
  strategy: Strategy;
  snapshot: Snapshot;
  copy: StrategyDetailsCopy;
}) {
  const t = useTranslations();
  const schedule = snapshot?.liquiditySchedule;
  if (schedule) {
    return (
      <section className="min-w-0">
        <p className="mb-3 text-secondary">{t(copy.scheduleExplanation)}</p>
        <LiquidityTiers tiers={schedule} />
        <p className="mt-3 text-tertiary">{t(copy.scheduleNote)}</p>
      </section>
    );
  }
  const term = earnStrategyLiquidityLabel(strategy, t);
  return (
    <section className="min-w-0">
      {term === undefined ? (
        <p className="text-secondary">
          {t("DashboardMarkets.strategyDetails.liquidityUnavailable")}
        </p>
      ) : (
        <>
          <p className="mb-3 text-secondary">
            {t("DashboardMarkets.strategyDetails.termExplanation")}
          </p>
          <dl className="divide-y divide-border-subtle">
            <div className="flex justify-between gap-4 py-2">
              <dt>{t("DashboardMarkets.strategyDetails.redemption")}</dt>
              <dd className="shrink-0 tabular-nums">{term}</dd>
            </div>
          </dl>
        </>
      )}
      <p className="mt-3 text-tertiary">{t("DashboardMarkets.strategyDetails.liquidityNote")}</p>
    </section>
  );
}

/** One tier's deadline label: `null` business days is a scheduled date, not a wait. */
function tierDeadlineLabel(businessDays: number | null, t: Translate): string {
  if (businessDays === null) return t("DashboardMarkets.strategyDetails.scheduled");
  if (businessDays === 1) {
    return t("DashboardMarkets.strategyDetails.businessDayOne", { days: 1 });
  }
  return t("DashboardMarkets.strategyDetails.businessDays", { days: businessDays });
}

/** The schedule's cumulative tiers, or the copy for a schedule with none published. */
function LiquidityTiers({ tiers }: { tiers: LiquiditySchedule }) {
  const t = useTranslations();
  const locale = useLocale();
  // Truncation keeps a commitment from rounding UP to the next dollar, the way
  // every Earn figure stays honest about ceilings.
  const usd = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
        roundingMode: "trunc",
      }),
    [locale]
  );
  // Tier dates are provider calendar dates, not instants to shift into the viewer's zone.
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
  if (tiers.length === 0) {
    return <p className="text-secondary">{t("DashboardMarkets.strategyDetails.scheduleEmpty")}</p>;
  }
  return (
    <dl className="divide-y divide-border-subtle">
      {tiers.map((tier) => (
        <div
          key={`${tier.date}-${tier.businessDays}`}
          className="flex items-center justify-between gap-4 py-2"
        >
          <dt>
            {tierDeadlineLabel(tier.businessDays, t)}
            <span className="block text-tertiary">
              {deadline.format(new Date(`${tier.date}T12:00:00Z`))}
            </span>
          </dt>
          <dd className="shrink-0 tabular-nums">{usd.format(tier.liquidityUsd)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The minimum-wait line: a lone hour stays singular, like the business-day label. */
function minimumWaitLabel(hours: number, t: Translate): string {
  if (hours === 1) return t("DashboardMarkets.strategyDetails.minimumWaitOne", { hours: 1 });
  return t("DashboardMarkets.strategyDetails.minimumWait", { hours });
}

/** Deposit and withdrawal timing: only what the provider publishes, gaps stated as gaps. */
function TimingSection({ snapshot, copy }: { snapshot: Snapshot; copy: StrategyDetailsCopy }) {
  const t = useTranslations();
  const minimumHours = snapshot?.withdrawalMinimumHours;
  const unpublished = t("DashboardMarkets.strategyDetails.timingUnavailable");
  return (
    <section className="min-w-0">
      <dl className="space-y-4">
        <div>
          <dt className="font-medium">{t(copy.depositLabel)}</dt>
          <dd className="mt-1 text-secondary">
            {copy.depositTiming ? t(copy.depositTiming) : unpublished}
          </dd>
        </div>
        <div>
          <dt className="font-medium">{t(copy.withdrawalLabel)}</dt>
          {minimumHours === undefined && copy.withdrawalTiming === undefined ? (
            <dd className="mt-1 text-secondary">{unpublished}</dd>
          ) : null}
          {minimumHours === undefined ? null : (
            <dd className="mt-1 text-secondary">{minimumWaitLabel(minimumHours, t)}</dd>
          )}
          {copy.withdrawalTiming ? (
            <dd className="mt-1 text-tertiary">{t(copy.withdrawalTiming)}</dd>
          ) : null}
        </div>
      </dl>
    </section>
  );
}

/** Where the figures come from: the snapshot's read time and cadence, and the provider's guide. */
function StrategyDetailsSources({
  observation,
  source,
}: {
  observation?: { asOf: string; freshness: CompositionFreshness };
  source: StrategyDetailsCopy["source"];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  if (!observation && !source) return null;
  return (
    <div className="mt-4 border-t border-border-subtle pt-3 text-tertiary">
      {observation ? (
        <>
          <p>
            {t("DashboardMarkets.strategyDetails.asOf", {
              date: formatDateTime(locale, timeZone, observation.asOf) ?? observation.asOf,
            })}
          </p>
          <SnapshotCadence freshness={observation.freshness} />
        </>
      ) : null}
      {source ? (
        <a
          className="mt-2 inline-block text-secondary underline underline-offset-2 hover:text-primary"
          href={source.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t(source.label)}
        </a>
      ) : null}
    </div>
  );
}

/** The refresh cadence, except while the snapshot is stale: the notice above states its age. */
function SnapshotCadence({ freshness }: { freshness: CompositionFreshness }) {
  const t = useTranslations();
  switch (freshness.state) {
    case "stale":
      return null;
    // Before the viewer's clock first ticks the age is unknown; the cadence still holds.
    case "unknown":
    case "fresh":
      return (
        <p>
          {t("DashboardMarkets.strategyDetails.freshness", {
            minutes: EARN_COMPOSITION_REFRESH_MINUTES,
          })}
        </p>
      );
    default: {
      const exhaustive: never = freshness;
      throw new Error(`Unhandled composition freshness: ${JSON.stringify(exhaustive)}`);
    }
  }
}
