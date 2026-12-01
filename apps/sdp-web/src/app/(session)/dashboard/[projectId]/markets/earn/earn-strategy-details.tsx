"use client";

import { Tabs } from "@base-ui/react/tabs";
import type { EarnStrategy } from "@sdp/types/earn";
import {
  EARN_COMPOSITION_OFF_CHAIN_RESERVE,
  EARN_COMPOSITION_REFRESH_MINUTES,
  type EarnCachedVaultComposition,
} from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { type ReactNode, useMemo } from "react";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import type { TranslationValues } from "@/i18n/translate";
import { formatDate, formatDateTime } from "@/lib/date-format";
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
export type StrategyForDetails = EarnStrategy & Pick<EarnCoreStrategy, "composition">;

type Strategy = StrategyForDetails;

type Snapshot = EarnCachedVaultComposition | undefined;

type LiquiditySchedule = NonNullable<EarnCachedVaultComposition["liquiditySchedule"]>;

type Translate = (key: MessageKey, values?: TranslationValues) => string;

const SECTIONS = ["composition", "liquidity", "timing"] as const;

type DetailsSection = (typeof SECTIONS)[number];

const PANEL_CLASS =
  "min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6 text-meta leading-5 text-secondary outline-none";

const TAB_LIST_CLASS =
  "relative isolate mx-6 mb-5 flex shrink-0 rounded-control bg-fill-subtle p-0.5";

// One weight in every state, so a label never changes width as it activates.
const TAB_CLASS =
  "relative z-10 flex-1 cursor-pointer rounded-control-inner px-3 py-1.5 text-meta font-medium text-secondary outline-none transition-colors duration-150 ease-out hover:text-primary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-strong data-[active]:text-primary motion-reduce:transition-none";

// Every tab is one width, so only `translate` animates as the pill slides.
const TAB_PILL_CLASS =
  "absolute inset-y-0.5 left-0 z-0 w-[var(--active-tab-width)] translate-x-[var(--active-tab-left)] rounded-control-inner bg-chip shadow-chip transition-[translate] duration-200 ease-out motion-reduce:transition-none";

// A divided figure row. Hovering fades in a soft tile slightly wider than the text column
// and brightens the row's text; the tile is a pseudo-element behind the row, so neither the
// layout nor the dividers move, and only its opacity animates.
const DETAIL_ROW_CLASS =
  "relative isolate flex justify-between gap-4 py-2 transition-colors duration-150 ease-out hover:text-primary motion-reduce:transition-none before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-0.5 before:-z-10 before:rounded-control-inner before:bg-fill-subtle before:opacity-0 before:transition-opacity before:duration-150 before:ease-out hover:before:opacity-100 motion-reduce:before:transition-none";

/**
 * The sections a strategy has something of its own for, in tab order: holdings,
 * a liquidity schedule, or timing its provider publishes. Empty when it reports
 * nothing beyond its catalogue row, so callers offer no details at all; once
 * there is something, the liquidity term joins to frame it.
 *
 * @param strategy - The strategy, with the snapshot discovery attached, if any.
 * @returns The sections to show; empty means no details.
 */
export function strategyDetailsSections(strategy: Strategy): DetailsSection[] {
  const copy = strategyDetailsCopy(strategy.provider);
  const snapshot = strategy.composition;
  const reported = {
    composition: snapshot !== undefined && strategyCompositionRows(snapshot).length > 0,
    liquidity: (snapshot?.liquiditySchedule?.length ?? 0) > 0,
    timing:
      snapshot?.withdrawalMinimumHours !== undefined ||
      copy.depositTiming !== undefined ||
      copy.withdrawalTiming !== undefined,
  } satisfies Record<DetailsSection, boolean>;
  if (!reported.composition && !reported.liquidity && !reported.timing) return [];
  return SECTIONS.filter((section) => section === "liquidity" || reported[section]);
}

/**
 * Whether a strategy has details worth opening; the one rule every info icon follows.
 *
 * @param strategy - The strategy, with the snapshot discovery attached, if any.
 * @returns False when the strategy reports nothing beyond its catalogue row.
 */
export function hasStrategyDetails(strategy: Strategy): boolean {
  return strategyDetailsSections(strategy).length > 0;
}

/**
 * The details every strategy shows, DeFi vault or RWA fund alike: one layout,
 * fed by the strategy's own data (its catalogue fields and the composition
 * snapshot discovery attaches) and its provider's wording
 * (`strategyDetailsCopy`). Only sections with data show, and a lone section
 * drops the tab bar; nothing renders a figure the strategy did not carry, and
 * nothing here reads a provider.
 */
export function EarnStrategyDetails({ strategy }: { strategy: Strategy }) {
  const t = useTranslations();
  const copy = strategyDetailsCopy(strategy.provider);
  // Callers gate on `hasStrategyDetails`; the liquidity term is the floor if one does not.
  const [first = "liquidity", ...rest] = strategyDetailsSections(strategy);
  if (rest.length === 0) {
    return (
      <section aria-label={t(`DashboardMarkets.strategyDetails.${first}`)} className={PANEL_CLASS}>
        <StrategyDetailsPanel section={first} strategy={strategy} copy={copy} />
      </section>
    );
  }
  const sections = [first, ...rest];
  // Base UI tabs, not the design-system TabList, which always draws an underline: a pill
  // slides under the active label instead, with the segmented control's tokens.
  return (
    <Tabs.Root defaultValue={first} className="flex min-h-0 flex-1 flex-col">
      <Tabs.List className={TAB_LIST_CLASS}>
        {sections.map((section) => (
          <Tabs.Tab key={section} value={section} className={TAB_CLASS}>
            {t(`DashboardMarkets.strategyDetails.${section}`)}
          </Tabs.Tab>
        ))}
        <Tabs.Indicator className={TAB_PILL_CLASS} />
      </Tabs.List>
      {sections.map((section) => (
        <Tabs.Panel key={section} value={section} className={PANEL_CLASS}>
          <StrategyDetailsPanel section={section} strategy={strategy} copy={copy} />
        </Tabs.Panel>
      ))}
    </Tabs.Root>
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
            className={DETAIL_ROW_CLASS}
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
            <div className={DETAIL_ROW_CLASS}>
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
  if (tiers.length === 0) {
    return <p className="text-secondary">{t("DashboardMarkets.strategyDetails.scheduleEmpty")}</p>;
  }
  return (
    <dl className="divide-y divide-border-subtle">
      {tiers.map((tier) => (
        <div
          key={`${tier.date}-${tier.businessDays}`}
          className={`${DETAIL_ROW_CLASS} items-center`}
        >
          <dt>
            {tierDeadlineLabel(tier.businessDays, t)}
            <span className="block text-tertiary">
              {/* A provider calendar date, not an instant to shift into the viewer's zone. */}
              {formatDate(locale, "UTC", tier.date) ?? tier.date}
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
          <dd className="mt-1 text-secondary">
            {minimumHours === undefined ? unpublished : minimumWaitLabel(minimumHours, t)}
          </dd>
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
