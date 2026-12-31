"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnStrategySourceKind, EarnVaultPosition } from "@sdp/types/earn";
import { CLUSTER_BY_SDP_ENVIRONMENT, SOLANA_CLUSTER_LABELS } from "@sdp/types/well-known-tokens";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions, type FilterMenuSection } from "@sdp/ui/filter-menu";
import { InfoHint } from "@sdp/ui/info-hint";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { Select, SelectItem } from "@sdp/ui/select";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import Link from "next/link";
import { type ReactNode, useMemo, useState } from "react";
import {
  type EarnProviderAccess,
  earnVaultDepositAvailability,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import {
  earnDepositAvailabilityLabel,
  earnDetailLine,
  earnProviderLabel,
  earnStrategyLiquidityLabel,
  formatCompactUsd,
  formatProviderApy,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  EarnRowAmount,
  RowBalanceRefreshing,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import { earnRowAmount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-row-amount";
import { preloadEarnDepositSection } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-preload";
import {
  earnStrategyAsset,
  earnStrategyRateValue,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import {
  EARN_ROW_CONTROL,
  EarnStrategyRecordRow,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy-record-row";
import {
  EARN_TABLE,
  EARN_TABLE_FRAME,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-table-layout";
import { EarnStrategiesListSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { RecordBlock } from "@/components/refresh-record";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import { EARN_ACTION_PARAMS, earnStrategyHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { usePagedList } from "@/lib/use-paged-list";
import {
  HOLDINGS_STRATEGIES_BODY,
  HOLDINGS_STRATEGIES_SEARCH,
  HOLDINGS_STRATEGIES_TOOLBAR,
  HOLDINGS_STRATEGY_COLUMNS,
} from "./holdings-layout";
import {
  HOLDINGS_AVAILABILITY_LABELS,
  HOLDINGS_HOLDING_FILTERS,
  HOLDINGS_STRATEGIES_PAGE_SIZE,
  HOLDINGS_STRATEGY_SORTS,
  type HoldingsHoldingFilter,
  type HoldingsStrategy,
  type HoldingsStrategyFilterOptions,
  type HoldingsStrategyQuery,
  type HoldingsStrategyRow,
  type HoldingsStrategySort,
  holdingsStrategyFilterOptions,
  holdingsStrategyRows,
  listHoldingsStrategies,
  offeredHoldingsStrategyQuery,
} from "./holdings-strategy-list";

/** Whether the project's own shelf can take a deposit, as far as the page knows. */
type HoldingsShelfDeposits = "loading" | "failed" | "open" | "closed";

/**
 * The project's own shelf, judged by the check each row's Deposit button uses.
 * Sandbox's mirrored mainnet rows answer `cluster_unavailable`, so only the
 * project's own shelf can open deposits.
 */
function holdingsShelfDeposits(shelf: {
  environment: SdpEnvironment;
  failed: boolean;
  loading: boolean;
  providerAccess: EarnProviderAccess | null;
  strategies: readonly HoldingsStrategy[] | undefined;
}): HoldingsShelfDeposits {
  if (shelf.failed) return "failed";
  if (shelf.loading || shelf.strategies === undefined) return "loading";
  const open = shelf.strategies.some(
    (strategy) =>
      earnVaultDepositAvailability(strategy, shelf.environment, shelf.providerAccess) ===
      "available"
  );
  return open ? "open" : "closed";
}

function holdingsStrategiesDisclosureKey(
  shelfDeposits: HoldingsShelfDeposits,
  providerAccess: EarnProviderAccess | null
) {
  if (providerAccess === null) return "DashboardMarkets.treasury.accessDisclosure" as const;
  switch (shelfDeposits) {
    case "closed":
      return "DashboardMarkets.treasury.depositsClosedDisclosure" as const;
    // A loading or failed shelf says nothing about deposits; the body shows it.
    case "loading":
    case "failed":
    case "open":
      return "DashboardMarkets.treasury.rateDisclosure" as const;
    default: {
      const unhandled: never = shelfDeposits;
      throw new Error(`Unhandled shelf deposit state: ${String(unhandled)}`);
    }
  }
}

const SORT_LABELS = {
  held: "DashboardMarkets.treasury.sortHeldFirst",
  name: "DashboardMarkets.treasury.sortName",
  apy: "DashboardMarkets.treasury.apy",
  tvl: "DashboardMarkets.treasury.tvl",
} as const satisfies Record<HoldingsStrategySort, MessageKey>;

const HOLDING_LABELS = {
  held: "DashboardMarkets.treasury.holdingHeld",
  not_held: "DashboardMarkets.treasury.holdingNotHeld",
} as const satisfies Record<HoldingsHoldingFilter, MessageKey>;

const ASSET_CLASS_LABELS = {
  defi: "DashboardMarkets.treasury.assetClassDefi",
  rwa: "DashboardMarkets.treasury.assetClassRwa",
} as const satisfies Record<EarnStrategySourceKind, MessageKey>;

/**
 * A strategy row's way in: Deposit, which opens the deposit on the strategy's record page, where
 * this project can fund it, otherwise the reason it cannot, as words. A Sandbox project browses
 * Mainnet vaults without funding them.
 */
function StrategyAction({
  environment,
  providerAccess,
  strategy,
}: {
  environment: SdpEnvironment;
  providerAccess: EarnProviderAccess | null;
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  // A read-only member (`viewer`) sees the shelf but no way in, which the API refuses them.
  const canWrite = useCanWrite();
  if (!canWrite) return null;
  const availability = earnVaultDepositAvailability(strategy, environment, providerAccess);
  const sandboxMainnet = environment === "sandbox" && strategy.hostCluster === "mainnet-beta";
  if (availability === "available" && !sandboxMainnet) {
    return (
      <Button asChild size="sm" variant="outline">
        <Link
          href={href(earnStrategyHref(strategy.id, { [EARN_ACTION_PARAMS.deposit]: "1" }))}
          // Pointing at it loads the deposit's code, so the record opens on the form.
          onFocus={preloadEarnDepositSection}
          onPointerEnter={preloadEarnDepositSection}
        >
          {t("DashboardMarkets.treasury.deposit")}
        </Link>
      </Button>
    );
  }
  const reason = sandboxMainnet
    ? t("DashboardMarkets.treasury.clusterUnavailable", {
        cluster: SOLANA_CLUSTER_LABELS["mainnet-beta"],
      })
    : earnDepositAvailabilityLabel(availability, HOLDINGS_AVAILABILITY_LABELS, strategy, t);
  // The reason wraps rather than truncates: on a phone its column is too narrow for two words.
  return (
    <span className="inline-flex max-w-full items-center justify-end gap-1.5 text-tertiary">
      <span className="min-w-0 whitespace-normal text-right" data-holdings-deposit-unavailable>
        {reason}
      </span>
      {sandboxMainnet ? (
        <InfoHint
          className="shrink-0"
          text={t("DashboardMarkets.treasury.mainnetDepositUnavailable")}
        />
      ) : null}
    </span>
  );
}

function StrategyRate({ strategy }: { strategy: HoldingsStrategy }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const timestamp = formatDateTime(locale, timeZone, strategy.rate?.observedAt);
  const observation = timestamp
    ? t("DashboardEarn.core.rateObserved", { timestamp })
    : t("DashboardEarn.core.rateObservationUnknown");
  const provenance = t("DashboardEarn.core.rateProviderReported", {
    provider: earnProviderLabel(strategy.rate?.source.provider ?? strategy.provider),
  });
  return (
    <span className="inline-flex items-center justify-end gap-1.5">
      {formatProviderApy(earnStrategyRateValue(strategy), locale)}
      <InfoHint className={EARN_ROW_CONTROL} text={`${provenance} ${observation}`} />
    </span>
  );
}

/** What the project holds in a strategy, or why its row states no value. */
function StrategyHolding({
  markMint,
  position,
}: {
  markMint: string | undefined;
  position: HoldingsStrategyRow["position"];
}) {
  const t = useTranslations();
  const locale = useLocale();
  switch (position?.kind) {
    case "known":
      return (
        <EarnRowAmount
          amount={earnRowAmount(position.value, position.unit, { locale, markMint, t })}
        />
      );
    case "none":
      return <EarnRowAmount amount={{ figure: "—" }} />;
    case "awaitsPayout":
      return (
        <span className="block whitespace-normal text-tertiary">
          {t("DashboardMarkets.treasury.positionPendingUnpriced")}
        </span>
      );
    case "unrecorded":
      return (
        <span className="block whitespace-normal text-tertiary">
          {t("DashboardMarkets.treasury.positionUnrecorded")}
        </span>
      );
    case "unread":
    case undefined:
      return (
        <>
          <EarnRowAmount amount={{ figure: "—" }} />
          <span className="block truncate text-tertiary">
            {t("DashboardMarkets.treasury.positionValueUnavailable")}
          </span>
        </>
      );
    default: {
      const exhaustive: never = position;
      throw new Error(`Unhandled strategy holding: ${JSON.stringify(exhaustive)}`);
    }
  }
}

interface StrategyRowProps {
  environment: SdpEnvironment;
  holdingsLoading: boolean;
  providerAccess: EarnProviderAccess | null;
}

/**
 * One strategy: what the project holds in it, its rate, size and liquidity, and the way in. The
 * row opens the strategy's record.
 */
function HoldingsStrategyRowView({
  environment,
  holdingsLoading,
  providerAccess,
  row,
}: StrategyRowProps & { row: HoldingsStrategyRow }) {
  const t = useTranslations();
  const locale = useLocale();
  const { position, strategy } = row;
  const asset = earnStrategyAsset(strategy);
  const numeric = "text-primary tabular-nums";
  return (
    <EarnStrategyRecordRow
      asset={asset}
      name={strategy.name}
      detail={earnDetailLine([
        row.providerLabel,
        ...(strategy.hostCluster === "devnet" ? [SOLANA_CLUSTER_LABELS.devnet] : []),
      ])}
      identityClassName={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.strategy)}
      strategyId={strategy.id}
    >
      <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.position, numeric)}>
        {holdingsLoading ? (
          <RowBalanceRefreshing className="ml-auto h-3.5 w-16" />
        ) : (
          <StrategyHolding markMint={asset?.mint} position={position} />
        )}
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.apy, numeric)}>
        <StrategyRate strategy={strategy} />
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.tvl, numeric)}>
        {formatCompactUsd(row.tvl, locale)}
      </TableCell>
      <TableCell
        className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.liquidity, "text-primary")}
      >
        {earnStrategyLiquidityLabel(strategy, t) ?? "—"}
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_STRATEGY_COLUMNS.actions)}>
        <span className={EARN_ROW_CONTROL}>
          <StrategyAction
            environment={environment}
            providerAccess={providerAccess}
            strategy={strategy}
          />
        </span>
      </TableCell>
    </EarnStrategyRecordRow>
  );
}

/** Filter (Holding, Asset class, Provider), the sort select and the search. */
function HoldingsStrategiesToolbar({
  onQueryChange,
  onSortChange,
  options,
  query,
  sort,
}: {
  onQueryChange: (change: Partial<HoldingsStrategyQuery>) => void;
  onSortChange: (sort: HoldingsStrategySort) => void;
  options: HoldingsStrategyFilterOptions;
  query: HoldingsStrategyQuery;
  sort: HoldingsStrategySort;
}) {
  const t = useTranslations();
  const anyLabel = t("Shared.SharedComponents.any");
  const sections: FilterMenuSection[] = [];
  if (options.holding) {
    sections.push({
      id: "holding",
      label: t("DashboardMarkets.treasury.holding"),
      value: query.holding && t(HOLDING_LABELS[query.holding]),
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(value) =>
            onQueryChange({ holding: HOLDINGS_HOLDING_FILTERS.find((choice) => choice === value) })
          }
          options={HOLDINGS_HOLDING_FILTERS.map((value) => ({
            value,
            label: t(HOLDING_LABELS[value]),
          }))}
          value={query.holding}
        />
      ),
    });
  }
  sections.push(
    {
      id: "asset-class",
      label: t("DashboardMarkets.treasury.assetClass"),
      value: query.assetClass && t(ASSET_CLASS_LABELS[query.assetClass]),
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(value) =>
            onQueryChange({ assetClass: options.assetClasses.find((kind) => kind === value) })
          }
          options={options.assetClasses.map((value) => ({
            value,
            label: t(ASSET_CLASS_LABELS[value]),
          }))}
          value={query.assetClass}
        />
      ),
    },
    {
      id: "provider",
      label: t("DashboardMarkets.treasury.provider"),
      value: options.providers.find(({ value }) => value === query.provider)?.label,
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(provider) => onQueryChange({ provider })}
          options={options.providers}
          value={query.provider}
        />
      ),
    }
  );
  return (
    <ListToolbar
      className={HOLDINGS_STRATEGIES_TOOLBAR}
      filters={
        <FilterMenu
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={sections}
        />
      }
    >
      <Select
        ariaLabel={t("DashboardMarkets.treasury.sort")}
        className="w-auto shrink-0"
        onValueChange={(value) => {
          const next = HOLDINGS_STRATEGY_SORTS.find((choice) => choice === value);
          if (next) onSortChange(next);
        }}
        textSize="body"
        value={sort}
      >
        {HOLDINGS_STRATEGY_SORTS.map((value) => (
          <SelectItem key={value} value={value}>
            {t(SORT_LABELS[value])}
          </SelectItem>
        ))}
      </Select>
      <SearchInput
        className={HOLDINGS_STRATEGIES_SEARCH}
        clear={{
          label: t("DashboardMarkets.treasury.strategiesClearSearch"),
          onClear: () => onQueryChange({ search: "" }),
        }}
        onChange={(event) => onQueryChange({ search: event.target.value })}
        placeholder={t("DashboardMarkets.treasury.strategiesSearch")}
        value={query.search}
      />
    </ListToolbar>
  );
}

type CatalogueShelf = "devnet" | "mainnet";

/**
 * One Sandbox shelf that failed while the other still has rows: said above them, since either
 * shelf can fail on its own without taking the other's rows off the screen. A shelf still
 * loading only turns the Refresh mark; the rows already there stay put.
 */
function CatalogueShelfError({ shelf }: { shelf: CatalogueShelf }) {
  const t = useTranslations();
  return (
    <Callout live variant="warning">
      {shelf === "devnet"
        ? t("DashboardMarkets.treasury.devnetStrategiesUnavailable")
        : t("DashboardMarkets.treasury.mainnetStrategiesUnavailable")}
    </Callout>
  );
}

interface HoldingsStrategiesListProps extends StrategyRowProps {
  devnetFailed: boolean;
  mainnetFailed: boolean;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: readonly HoldingsStrategy[];
  unrecordedShareMints: ReadonlySet<string> | undefined;
}

/**
 * The shelf's rows under the toolbar, 25 a page. Each row is worked out once per read; a filter,
 * search or sort only reorders and pages those rows, in the same table, and goes back to the
 * first page.
 */
function HoldingsStrategiesList({
  devnetFailed,
  environment,
  holdingsLoading,
  mainnetFailed,
  positions,
  providerAccess,
  strategies,
  unrecordedShareMints,
}: HoldingsStrategiesListProps) {
  const t = useTranslations();
  const locale = useLocale();
  const [query, setQuery] = useState<HoldingsStrategyQuery>({ search: "" });
  const [sort, setSort] = useState<HoldingsStrategySort>("held");
  const collator = useMemo(
    () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }),
    [locale]
  );
  const rows = useMemo(
    () =>
      holdingsStrategyRows(strategies, {
        cluster: CLUSTER_BY_SDP_ENVIRONMENT[environment],
        positions,
        unrecordedShareMints,
      }),
    [environment, positions, strategies, unrecordedShareMints]
  );
  const options = useMemo(() => holdingsStrategyFilterOptions(rows, collator), [rows, collator]);
  const applied = useMemo(() => offeredHoldingsStrategyQuery(query, options), [query, options]);
  const listed = useMemo(
    () => listHoldingsStrategies(rows, applied, sort, collator),
    [rows, applied, sort, collator]
  );
  const { page, pageCount, visible, setPage, reset } = usePagedList(
    listed,
    HOLDINGS_STRATEGIES_PAGE_SIZE
  );
  const changeQuery = (change: Partial<HoldingsStrategyQuery>) => {
    setQuery((current) => ({ ...current, ...change }));
    reset();
  };

  return (
    <>
      <HoldingsStrategiesToolbar
        onQueryChange={changeQuery}
        onSortChange={(next) => {
          setSort(next);
          reset();
        }}
        options={options}
        query={applied}
        sort={sort}
      />
      {mainnetFailed ? <CatalogueShelfError shelf="mainnet" /> : null}
      {devnetFailed ? <CatalogueShelfError shelf="devnet" /> : null}
      {listed.length === 0 ? (
        // Nothing matches: the state sits where the rows were, so the block keeps its height.
        <div className="flex flex-1 flex-col justify-center">
          <ListEmptyState
            action={
              <Button
                onClick={() => {
                  setQuery({ search: "" });
                  reset();
                }}
                size="sm"
                type="button"
                variant="secondary"
              >
                {t("DashboardMarkets.treasury.strategiesClearAll")}
              </Button>
            }
            description={t("DashboardMarkets.treasury.strategiesNoMatchDescription")}
            message={t("DashboardMarkets.treasury.strategiesNoMatchTitle")}
          />
        </div>
      ) : (
        <div className={EARN_TABLE_FRAME}>
          <Table className={EARN_TABLE} data-holdings-table="strategies">
            <TableHeader>
              <TableRow>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.strategy)}>
                  {t("DashboardMarkets.treasury.strategy")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.position)}>
                  {t("DashboardMarkets.treasury.yourPosition")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.apy)}>
                  {t("DashboardMarkets.treasury.apy")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.tvl)}>
                  {t("DashboardMarkets.treasury.tvl")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.liquidity)}>
                  {t("DashboardMarkets.treasury.liquidity")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_STRATEGY_COLUMNS.actions)}>
                  <span className="sr-only">{t("DashboardMarkets.treasury.actions")}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((row) => (
                <HoldingsStrategyRowView
                  environment={environment}
                  holdingsLoading={holdingsLoading}
                  key={row.strategy.id}
                  providerAccess={providerAccess}
                  row={row}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {listed.length > 0 && pageCount > 1 ? (
        <ArrowPagination onPageChange={setPage} page={page} pageCount={pageCount} />
      ) : null}
    </>
  );
}

/**
 * Says the shelf is re-reading behind rows already on screen, for a screen reader; the tab row's
 * read stamp is the refresh.
 */
function StrategiesLoadingStatus({ mainnetLoading }: { mainnetLoading: boolean }) {
  const t = useTranslations();
  return (
    <span className="sr-only" role="status">
      {t(
        mainnetLoading
          ? "DashboardMarkets.treasury.mainnetStrategiesLoading"
          : "DashboardMarkets.treasury.devnetStrategiesLoading"
      )}
    </span>
  );
}

export interface HoldingsStrategiesProps extends StrategyRowProps {
  devnetFailed: boolean;
  devnetLoading: boolean;
  failed: boolean;
  isLoading: boolean;
  mainnetFailed: boolean;
  mainnetLoading: boolean;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: readonly HoldingsStrategy[] | undefined;
  unrecordedShareMints: ReadonlySet<string> | undefined;
}

/**
 * Available strategies: the shelf as a list to filter, sort and search, or what stands in for
 * it while it loads, fails or comes back empty, at the list's footprint either way.
 */
export function HoldingsStrategies({
  devnetFailed,
  devnetLoading,
  environment,
  failed,
  holdingsLoading,
  isLoading,
  mainnetFailed,
  mainnetLoading,
  positions,
  providerAccess,
  strategies,
  unrecordedShareMints,
}: HoldingsStrategiesProps) {
  const t = useTranslations();
  // The project's own shelf: devnet's lane in sandbox, the base shelf in production.
  const shelfDeposits = holdingsShelfDeposits({
    environment,
    failed: environment === "sandbox" ? devnetFailed : failed,
    loading: environment === "sandbox" ? devnetLoading : isLoading,
    providerAccess,
    strategies,
  });
  // The strategies to list, once there are some.
  const listable = isLoading || failed || strategies?.length === 0 ? undefined : strategies;

  let body: ReactNode;
  if (isLoading) {
    body = <EarnStrategiesListSkeleton />;
  } else if (failed) {
    body = (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.strategiesErrorDescription")}
        message={t("DashboardMarkets.treasury.strategiesErrorTitle")}
      />
    );
  } else if (listable === undefined) {
    body = (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.strategiesEmptyDescription")}
        message={t("DashboardMarkets.treasury.strategiesEmptyTitle")}
      />
    );
  } else {
    body = (
      <HoldingsStrategiesList
        devnetFailed={devnetFailed}
        environment={environment}
        holdingsLoading={holdingsLoading}
        mainnetFailed={mainnetFailed}
        positions={positions}
        providerAccess={providerAccess}
        strategies={listable}
        unrecordedShareMints={unrecordedShareMints}
      />
    );
  }

  return (
    <RecordBlock
      aside={
        listable !== undefined && (mainnetLoading || devnetLoading) ? (
          <StrategiesLoadingStatus mainnetLoading={mainnetLoading} />
        ) : undefined
      }
      hint={t(holdingsStrategiesDisclosureKey(shelfDeposits, providerAccess))}
      title={t("DashboardMarkets.treasury.strategiesTitle")}
    >
      {/* A failed or empty shelf sits in the middle of the list's footprint. */}
      <div
        className={cn(
          HOLDINGS_STRATEGIES_BODY,
          !isLoading && listable === undefined && "justify-center"
        )}
      >
        {body}
      </div>
    </RecordBlock>
  );
}
