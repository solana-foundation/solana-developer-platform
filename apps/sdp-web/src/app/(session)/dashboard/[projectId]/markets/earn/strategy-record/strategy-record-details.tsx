"use client";

import {
  EARN_COMPOSITION_OFF_CHAIN_RESERVE,
  EARN_COMPOSITION_REFRESH_MINUTES,
  type EarnCachedVaultComposition,
} from "@sdp/types/earn-composition";
import { cn } from "@sdp/ui/cn";
import { ChevronDownIcon, ExternalLinkIcon } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import {
  type CompositionFreshness,
  compositionFreshness,
  earnCuratorLabel,
  earnProviderLabel,
  earnStrategyLiquidityLabel,
  formatAllocationWeight,
  formatBasisPoints,
  formatCompactUsd,
  formatEarnAmounts,
  shortenMarketAddress,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import type { EarnUnitTotal } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-unit";
import type { HoldingsStrategy } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import {
  type StrategyCompositionRow,
  strategyHoldingName,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-composition";
import {
  type StrategyDetailsCopy,
  strategyDetailsCopy,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-details-copy";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { RecordBlock, RecordColumns, RecordLine } from "@/components/refresh-record";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import type { TranslationValues } from "@/i18n/translate";
import { formatCalendarDate, formatDate, formatDateTime } from "@/lib/date-format";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { useClientNow } from "@/lib/use-client-now";
import type {
  StrategyRecordFacts,
  StrategyRecordFee,
  StrategyRecordTransaction,
} from "./strategy-record";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

type LiquiditySchedule = NonNullable<EarnCachedVaultComposition["liquiditySchedule"]>;

const QUIET = "text-tertiary";

const ICON_LINK = "inline-flex text-secondary hover:text-primary";

/** A fact the provider has not published, in the design's words. */
function NotPublished() {
  const t = useTranslations();
  return <span className={QUIET}>{t("DashboardMarkets.strategyRecord.notPublished")}</span>;
}

/** A fact that could not be worked out from what was read. */
function CouldNotRead() {
  const t = useTranslations();
  return <span className={QUIET}>{t("DashboardMarkets.strategyRecord.couldNotRead")}</span>;
}

const FEE_LABELS = {
  performance: "DashboardMarkets.strategyRecord.performanceFee",
  management: "DashboardMarkets.strategyRecord.managementFee",
} as const satisfies Record<StrategyRecordFee["kind"], MessageKey>;

/** What the strategy charges, and what its provider says that does to the APY on the page. */
function Fees({
  apy,
  copy,
  fees,
}: Pick<StrategyRecordFacts, "apy" | "fees"> & { copy: StrategyDetailsCopy }) {
  const t = useTranslations();
  const locale = useLocale();
  const listFormat = useMemo(() => new Intl.ListFormat(locale, { type: "conjunction" }), [locale]);
  if (fees.kind !== "value") return <NotPublished />;
  if (fees.value.length === 0) return t("DashboardMarkets.strategyRecord.noFee");
  const charges = fees.value.map(({ kind, bps }) =>
    t(FEE_LABELS[kind], { rate: formatBasisPoints(bps, locale) })
  );
  return (
    <>
      <span>{listFormat.format(charges)}</span>
      {copy.apyAfterFees && apy.kind === "value" ? (
        <span className={QUIET}>{t(copy.apyAfterFees)}</span>
      ) : null}
    </>
  );
}

/** What a Details value opens under its line, and what the toggle says to a screen reader. */
interface LineDisclosure {
  label: string;
  content: ReactNode;
}

/** One Details line, with what it opens where it opens more. */
interface DetailsRow {
  key: string;
  label: string;
  value: ReactNode;
  disclosure?: LineDisclosure;
}

/** The project's holding as Details states it, and the strategy it sits in. */
interface DetailsHolding {
  /** The one wallet the holding is in, and since when; undefined with none or several. */
  fundedFrom: { wallet: string; since: string | undefined } | undefined;
  /** Deposits on their way into the strategy, one total per unit. */
  incoming: readonly EarnUnitTotal[];
  lastTransaction: StrategyRecordTransaction | undefined;
  strategy: HoldingsStrategy;
}

/**
 * A Details line whose value opens more under it: the value and a chevron, a button that opens
 * on a click or a key press, never on hover. What it opens is the line's second `dd`, spanning
 * the line under the label and the value, so a table keeps the row's full width on a phone.
 */
function DisclosureLine({
  label,
  disclosure,
  value,
}: {
  label: string;
  disclosure: LineDisclosure;
  value: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <RecordLine
      detail={
        // Classes only while open: a display class would override `hidden`.
        <dd
          className={
            open ? "flex basis-full flex-col gap-3 text-meta leading-5 text-secondary" : undefined
          }
          hidden={!open}
          id={id}
        >
          {open ? disclosure.content : null}
        </dd>
      }
      label={label}
    >
      <button
        aria-controls={id}
        aria-expanded={open}
        className="inline-flex items-center gap-1 rounded-sm text-body text-primary tabular-nums hover:text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        {value}
        <span className="sr-only">{disclosure.label}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 text-tertiary transition-transform duration-150 ease-out motion-reduce:transition-none",
            open && "rotate-180"
          )}
        />
      </button>
    </RecordLine>
  );
}

/**
 * Where a snapshot's figures come from: a notice while it is stale, then its read time and
 * cadence, and the provider's guide where it publishes one.
 */
function SnapshotSources({
  snapshot,
  source,
  children,
}: {
  snapshot: EarnCachedVaultComposition;
  source: StrategyDetailsCopy["source"];
  children: ReactNode;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const now = useClientNow(15_000);
  // Judged on `fetchedAt`: the cache's marker only moves when a refresh succeeds.
  const freshness = compositionFreshness(snapshot.fetchedAt, now);
  return (
    <>
      {freshness.state === "stale" ? (
        <p role="status">
          {t("DashboardMarkets.strategyDetails.stale", { minutes: freshness.ageMinutes })}
        </p>
      ) : null}
      {children}
      <div className="border-t border-border-subtle pt-3 text-tertiary">
        <p>
          {t("DashboardMarkets.strategyDetails.asOf", {
            date: formatDateTime(locale, timeZone, snapshot.asOf) ?? snapshot.asOf,
          })}
        </p>
        <SnapshotCadence freshness={freshness} />
        {source ? (
          <a
            className="mt-2 inline-block text-secondary underline underline-offset-2 hover:text-primary"
            href={source.href}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t(source.label)}
          </a>
        ) : null}
      </div>
    </>
  );
}

/** The refresh cadence, except while the snapshot is stale: the notice states its age. */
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

/** A composition row's name; a shortened address keeps the full string in `title`. */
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

/** Where the strategy's capital sits: one weight per holding, heaviest first, then the rest. */
function Allocation({
  composition,
  copy,
  rows,
}: {
  composition: EarnCachedVaultComposition;
  copy: StrategyDetailsCopy;
  rows: readonly StrategyCompositionRow[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const showsUnallocated = rows.some((row) => row.kind === "unallocated");
  return (
    <SnapshotSources snapshot={composition} source={copy.source}>
      <p>{t(copy.compositionExplanation)}</p>
      <dl className="divide-y divide-border-subtle text-primary">
        {rows.map((row) => (
          <div
            className="flex justify-between gap-4 py-2"
            key={row.kind === "holding" ? `holding:${row.reserve}` : "unallocated"}
          >
            <CompositionRowName copy={copy} row={row} />
            <dd className="shrink-0 tabular-nums">{formatAllocationWeight(row.pct, locale)}</dd>
          </div>
        ))}
      </dl>
      {showsUnallocated && copy.unallocatedNote ? (
        <p className={QUIET}>{t(copy.unallocatedNote)}</p>
      ) : null}
      {copy.compositionNote ? <p className={QUIET}>{t(copy.compositionNote)}</p> : null}
    </SnapshotSources>
  );
}

/** One tier's deadline: `null` business days is a scheduled date, not a wait. */
function tierDeadlineLabel(businessDays: number | null, t: Translate): string {
  if (businessDays === null) return t("DashboardMarkets.strategyDetails.scheduled");
  if (businessDays === 1) {
    return t("DashboardMarkets.strategyDetails.businessDayOne", { days: 1 });
  }
  return t("DashboardMarkets.strategyDetails.businessDays", { days: businessDays });
}

/** The provider's redemption commitments: how much it pays out by each deadline. */
function RedemptionSchedule({
  composition,
  copy,
  tiers,
}: {
  composition: EarnCachedVaultComposition;
  copy: StrategyDetailsCopy;
  tiers: LiquiditySchedule;
}) {
  const t = useTranslations();
  const locale = useLocale();
  // Truncation keeps a commitment from rounding up to the next dollar.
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
  return (
    <SnapshotSources snapshot={composition} source={copy.source}>
      <p>{t(copy.scheduleExplanation)}</p>
      {tiers.length === 0 ? (
        <p>{t("DashboardMarkets.strategyDetails.scheduleEmpty")}</p>
      ) : (
        <dl className="divide-y divide-border-subtle text-primary">
          {tiers.map((tier) => (
            <div
              className="flex items-center justify-between gap-4 py-2"
              key={`${tier.date}-${tier.businessDays}`}
            >
              <dt>
                {tierDeadlineLabel(tier.businessDays, t)}
                <span className="block text-tertiary">
                  {/* A provider calendar date, not an instant to shift into the viewer's zone. */}
                  {formatCalendarDate(locale, tier.date) ?? tier.date}
                </span>
              </dt>
              <dd className="shrink-0 tabular-nums">{usd.format(tier.liquidityUsd)}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className={QUIET}>{t(copy.scheduleNote)}</p>
    </SnapshotSources>
  );
}

/**
 * The strategy's details as the design lists them, in two columns: where the project's holding
 * came from and its last transaction, then the catalogue's facts and the provider's terms. A fact
 * the provider does not publish reads Not published; Liquidity opens the redemption schedule
 * and Deployed the allocation, where the composition snapshot reports them.
 */
export function StrategyRecordDetails({
  facts,
  fundedFrom,
  incoming,
  lastTransaction,
  strategy,
}: DetailsHolding & { facts: StrategyRecordFacts }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const copy = strategyDetailsCopy(strategy.provider);
  const composition = strategy.composition;
  const schedule = composition?.liquiditySchedule;
  const liquidity = earnStrategyLiquidityLabel(strategy, t);

  const rows = holdingRows(
    { fundedFrom, incoming, lastTransaction, strategy },
    locale,
    timeZone,
    t
  );
  rows.push(
    {
      key: "source",
      label: t("DashboardMarkets.strategyRecord.source"),
      value: earnProviderLabel(strategy.provider),
    },
    {
      key: "curator",
      label: t("DashboardMarkets.strategyRecord.curator"),
      value:
        facts.curator.kind === "value" ? earnCuratorLabel(facts.curator.value) : <NotPublished />,
    },
    composition && schedule
      ? {
          key: "liquidity",
          label: t("DashboardMarkets.strategyRecord.liquidity"),
          value: liquidity ?? t("DashboardMarkets.strategyRecord.notPublished"),
          disclosure: {
            label: t("DashboardMarkets.strategyRecord.showSchedule"),
            content: <RedemptionSchedule composition={composition} copy={copy} tiers={schedule} />,
          },
        }
      : {
          key: "liquidity",
          label: t("DashboardMarkets.strategyRecord.liquidity"),
          value: liquidity ?? <NotPublished />,
        },
    {
      key: "total-deposits",
      label: t("DashboardMarkets.strategyRecord.totalDeposits"),
      value:
        facts.totalDeposits.kind === "value" ? (
          formatCompactUsd(facts.totalDeposits.value, locale)
        ) : (
          <NotPublished />
        ),
    },
    {
      key: "deployed",
      label: t("DashboardMarkets.strategyRecord.deployed"),
      ...deployedValue(facts.deployed, copy, locale, t),
    },
    {
      key: "share-token",
      label: t("DashboardMarkets.strategyRecord.shareToken"),
      value:
        facts.shareMint.kind === "value" ? (
          <span className="inline-flex items-center gap-1.5">
            <span title={facts.shareMint.value}>{shortenMarketAddress(facts.shareMint.value)}</span>
            <WalletMetadataCopyButton
              label={t("DashboardMarkets.strategyRecord.shareTokenAddress")}
              value={facts.shareMint.value}
            />
            <a
              aria-label={t("DashboardMarkets.strategyRecord.viewShareToken")}
              className={ICON_LINK}
              href={explorerAddressUrl(facts.shareMint.value, strategy.hostCluster)}
              rel="noopener noreferrer"
              target="_blank"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            </a>
          </span>
        ) : (
          <NotPublished />
        ),
    },
    {
      key: "fees",
      label: t("DashboardMarkets.strategyRecord.fees"),
      value: <Fees apy={facts.apy} copy={copy} fees={facts.fees} />,
    }
  );
  // Only a verified terms page is linked; discovery answers null for any other.
  if (strategy.termsUrl) {
    rows.push({
      key: "terms",
      label: t("DashboardMarkets.strategyRecord.terms"),
      value: (
        <a
          className="inline-flex items-center gap-1.5 underline underline-offset-2 hover:text-primary"
          href={strategy.termsUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t("DashboardMarkets.strategyRecord.providerTerms", {
            provider: earnProviderLabel(strategy.provider),
          })}
          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
        </a>
      ),
    });
  }

  const split = Math.ceil(rows.length / 2);
  return (
    <RecordBlock title={t("DashboardMarkets.strategyRecord.details")}>
      <RecordColumns>
        {[rows.slice(0, split), rows.slice(split)].map((column) => (
          <dl key={column[0]?.key ?? "empty"}>
            {column.map((row) =>
              row.disclosure ? (
                <DisclosureLine
                  disclosure={row.disclosure}
                  key={row.key}
                  label={row.label}
                  value={row.value}
                />
              ) : (
                <RecordLine key={row.key} label={row.label}>
                  {row.value}
                </RecordLine>
              )
            )}
          </dl>
        ))}
      </RecordColumns>
    </RecordBlock>
  );
}

/**
 * The lines only a holding has: the wallet it came from and since when, its last transaction,
 * and what is on its way in. A line with nothing to say is left out.
 */
function holdingRows(
  { fundedFrom, incoming, lastTransaction, strategy }: DetailsHolding,
  locale: string,
  timeZone: string,
  t: Translate
): DetailsRow[] {
  const rows: DetailsRow[] = [];
  if (fundedFrom) {
    rows.push({
      key: "funded-from",
      label: t("DashboardMarkets.strategyRecord.fundedFrom"),
      value: <span className="min-w-0 break-words">{fundedFrom.wallet}</span>,
    });
    const since = fundedFrom.since ? formatDate(locale, timeZone, fundedFrom.since) : undefined;
    if (since) {
      rows.push({ key: "since", label: t("DashboardMarkets.strategyRecord.since"), value: since });
    }
  }
  if (lastTransaction) {
    rows.push({
      key: "last-transaction",
      label: t("DashboardMarkets.strategyRecord.lastTransaction"),
      value: (
        <span className="inline-flex items-center gap-1.5">
          <span>{formatDateTime(locale, timeZone, lastTransaction.at) ?? lastTransaction.at}</span>
          <WalletMetadataCopyButton
            label={t("DashboardMarkets.strategyRecord.transactionSignature")}
            value={lastTransaction.signature}
          />
          <a
            aria-label={t("DashboardMarkets.strategyRecord.viewTransaction")}
            className={ICON_LINK}
            href={explorerTxUrl(lastTransaction.signature, strategy.hostCluster)}
            rel="noopener noreferrer"
            target="_blank"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
          </a>
        </span>
      ),
    });
  }
  if (incoming.length > 0) {
    rows.push({
      key: "incoming",
      label: t("DashboardMarkets.strategyRecord.incoming"),
      value: formatEarnAmounts(incoming, locale),
    });
  }
  return rows;
}

/** Deployed's value: the share at work, opening the allocation, or why there is none. */
function deployedValue(
  deployed: StrategyRecordFacts["deployed"],
  copy: StrategyDetailsCopy,
  locale: string,
  t: Translate
): { value: ReactNode; disclosure?: LineDisclosure } {
  switch (deployed.kind) {
    case "value":
      return {
        value: formatAllocationWeight(deployed.value.pct, locale),
        disclosure: {
          label: t("DashboardMarkets.strategyRecord.showAllocation"),
          content: (
            <Allocation
              composition={deployed.value.composition}
              copy={copy}
              rows={deployed.value.rows}
            />
          ),
        },
      };
    case "unread":
      return { value: <CouldNotRead /> };
    // Only holdings figures wait on a read or a settlement; a strategy fact never does.
    case "pending":
    case "settling":
    case "unpublished":
      return { value: <NotPublished /> };
    default: {
      const exhaustive: never = deployed;
      throw new Error(`Unhandled deployed figure: ${JSON.stringify(exhaustive)}`);
    }
  }
}
