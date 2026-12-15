"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";

import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { InfoHint } from "@sdp/ui/info-hint";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import {
  ArrowDownIcon,
  ArrowLeftRightIcon,
  CodeIcon,
  LandmarkIcon,
  ListIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { type ComponentProps, useMemo } from "react";
import { RecordLoadError } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import {
  DashboardWorkspaceOverviewPanel,
  dashboardOverviewColumnsClassName,
  dashboardOverviewTilesClassName,
} from "@/components/dashboard-workspace-panel";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
import { ActionTile } from "@/components/ui/action-tile";
import { useCanWrite, useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import {
  DASHBOARD_MARKETS_SUBNAV_HREFS,
  DASHBOARD_SIDE_NAV_HREFS,
} from "@/lib/dashboard-navigation-loading";
import { formatDateTime } from "@/lib/date-format";
import {
  mergeOperations,
  useEarnOperations,
  useLatestEarnMovementHistory,
} from "@/lib/earn-operations";
import { earnMovementHref, earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { earnStrategyLogo } from "@/lib/earn-strategy-logos";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  earnDetailLine,
  earnProviderLabel,
  formatIntentAmount,
  formatProviderApy,
  formatTokenValue,
  formatUsd,
  netReturnReading,
  tokenSymbol,
} from "./earn/earn-format";
import {
  type EarnMovement,
  earnMovementHolding,
  earnMovementKindKey,
  earnMovementStatus,
  movementAmountSign,
  movementTokenAmount,
} from "./earn/earn-movement-status";
import { EarnNeedsYouBlock, useEarnNeedsYouItems } from "./earn/earn-needs-you-block";
import { BalanceRefreshing, EarnSummaryStatLine } from "./earn/earn-page-blocks";
import { EARN_TABLE, EARN_TABLE_FRAME } from "./earn/earn-table-layout";
import {
  type HoldingsAllocation,
  holdingsSummaryHints,
  onShelfPositions,
} from "./earn/holdings/holdings-allocation";
import { useHoldingsSummary } from "./earn/holdings/use-holdings-summary";
import {
  heldStrategies,
  type MarketsHeldStrategy,
  type MarketsHeroState,
  recentEarnMovements,
  resolveMarketsHeroState,
} from "./markets-overview.data";
import {
  MarketsHeroFrame,
  MarketsHeroHold,
  MarketsHeroSkeleton,
  MarketsTilesSkeleton,
} from "./markets-overview-frame";
import {
  MARKETS_HELD_ROW,
  MARKETS_MOVEMENT_COLUMNS,
  type MarketsTile,
  marketsOverviewTiles,
} from "./markets-overview-layout";
import { UsdCountUp } from "./usd-count-up";

/** Where each tile goes and what it says. Withdraw opens Strategies, where each position's is. */
const TILES = {
  deposit: {
    href: earnTabHref("strategies"),
    icon: LandmarkIcon,
    label: "DashboardMarkets.overview.depositTile",
    description: "DashboardMarkets.overview.depositTileBody",
  },
  newTrade: {
    href: `${DASHBOARD_MARKETS_SUBNAV_HREFS.dvp}/create`,
    icon: ArrowLeftRightIcon,
    label: "DashboardMarkets.overview.newTradeTile",
    description: "DashboardMarkets.overview.newTradeTileBody",
  },
  offerYield: {
    href: earnTabHref("integration"),
    icon: CodeIcon,
    label: "DashboardMarkets.overview.offerYieldTile",
    description: "DashboardMarkets.overview.offerYieldTileBody",
  },
  withdraw: {
    href: earnTabHref("strategies"),
    icon: ArrowDownIcon,
    label: "DashboardMarkets.overview.withdrawTile",
    description: "DashboardMarkets.overview.withdrawTileBody",
  },
  trades: {
    href: DASHBOARD_MARKETS_SUBNAV_HREFS.dvp,
    icon: ListIcon,
    label: "DashboardMarkets.dvp.navLabel",
    description: "DashboardMarkets.dvp.landingTileDescription",
  },
} as const satisfies Record<
  MarketsTile,
  { href: string; icon: LucideIcon; label: MessageKey; description: MessageKey }
>;

/** The tiles that start each path, two to a row, named for assistive tech. */
function MarketsTiles({ tiles }: { tiles: readonly MarketsTile[] }) {
  const t = useTranslations();
  const href = useProjectHref();
  if (tiles.length === 0) return null;
  return (
    <section
      aria-label={t("DashboardMarkets.overview.actionsLabel")}
      className={dashboardOverviewTilesClassName}
      data-markets-section="tiles"
    >
      {tiles.map((tile) => {
        const { description, href: path, icon, label } = TILES[tile];
        return (
          <ActionTile
            description={t(description)}
            href={href(path)}
            icon={icon}
            key={tile}
            label={t(label)}
          />
        );
      })}
    </section>
  );
}

/**
 * A held strategy: its token, its name over its provider and rate, and what it holds. A shelf
 * strategy's row opens its record.
 */
function HeldStrategyRow({ row }: { row: MarketsHeldStrategy }) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  const detail = earnDetailLine([
    earnProviderLabel(row.provider),
    ...(row.rate === undefined
      ? []
      : [
          t("DashboardMarkets.embeddedYield.apyFact", { apy: formatProviderApy(row.rate, locale) }),
        ]),
  ]);
  const content = (
    <>
      {/* The strategy's own mark where one is bundled, else its deposit token's. */}
      {earnStrategyLogo(row.shareMint, row.provider) ? (
        <TokenMark mint={row.shareMint} size="lg" symbol={row.name} />
      ) : (
        <TokenMark mint={row.tokenMint} size="lg" symbol={tokenSymbol(row.tokenMint)} />
      )}
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-field text-primary group-hover/held:underline"
          title={row.name}
        >
          {row.name}
        </span>
        <span className="block truncate text-body text-secondary">{detail}</span>
      </span>
      <span className="shrink-0 whitespace-nowrap text-field text-primary tabular-nums">
        {formatTokenValue(row.value, row.tokenMint, locale)}
      </span>
    </>
  );
  if (row.strategyId === undefined) return <li className={MARKETS_HELD_ROW}>{content}</li>;
  return (
    <li>
      <Link
        className={cn(
          MARKETS_HELD_ROW,
          "group/held rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong"
        )}
        href={href(earnStrategyHref(row.strategyId))}
      >
        {content}
      </Link>
    </li>
  );
}

/**
 * The hero with its figures: what is in strategies, counted up once, the strategies holding it,
 * and what is available and earned. A withheld figure says why, as on Strategies.
 */
function MarketsHero({
  allocation,
  earned,
  earnedPending,
  positions,
  refreshing,
  strategies,
}: {
  allocation: HoldingsAllocation;
  earned: string | undefined;
  /** Earned waits on a movement that just settled, so it shows as refreshing. */
  earnedPending: boolean;
  positions: readonly EarnVaultPosition[] | undefined;
  refreshing: boolean;
  strategies: ReturnType<typeof useHoldingsSummary>["shelf"]["strategies"];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const hints = holdingsSummaryHints(allocation);
  const { offShelfPositionIds, unrecordedShareMints } = allocation;
  const held = useMemo(
    () =>
      heldStrategies(
        onShelfPositions(positions, offShelfPositionIds),
        strategies,
        unrecordedShareMints
      ),
    [offShelfPositionIds, positions, strategies, unrecordedShareMints]
  );
  const net = netReturnReading(earned);
  return (
    <section aria-labelledby="markets-in-strategies" data-markets-section="hero">
      <MarketsHeroFrame
        facts={
          <EarnSummaryStatLine
            stats={[
              {
                id: "available",
                label: t("DashboardMarkets.overview.available"),
                value: formatUsd(allocation.availableCash, locale),
                hint: t(hints.cash),
                refreshing,
              },
              {
                id: "earned",
                label: t(
                  net.loss ? "DashboardMarkets.overview.loss" : "DashboardMarkets.overview.earned"
                ),
                value: formatUsd(net.amount, locale),
                hint: t(
                  earned === undefined
                    ? "DashboardMarkets.overview.earnedUnavailable"
                    : "DashboardMarkets.overview.earnedCaption"
                ),
                refreshing: refreshing || earnedPending,
              },
            ]}
          />
        }
        figure={
          <>
            {/* Hidden, not swapped out, while a settlement refreshes, so it counts up once. */}
            <span className={refreshing ? "hidden" : undefined}>
              <UsdCountUp value={allocation.deployedValue} />
            </span>
            {refreshing ? <BalanceRefreshing className="h-11 w-40" /> : null}
          </>
        }
        label={
          <h2 className="flex items-center gap-1.5" id="markets-in-strategies">
            {t("DashboardMarkets.overview.inStrategies")}
            {hints.deployed ? <InfoHint text={t(hints.deployed)} /> : null}
          </h2>
        }
      >
        {held.rows.map((row) => (
          <HeldStrategyRow key={row.key} row={row} />
        ))}
        {held.more ? (
          <li className={MARKETS_HELD_ROW}>
            <span aria-hidden="true" className="size-9 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-field text-secondary">
              {t("DashboardMarkets.overview.heldMore", { count: held.more.count })}
            </span>
            <span className="shrink-0 whitespace-nowrap text-field text-primary tabular-nums">
              {formatUsd(held.more.value, locale)}
            </span>
          </li>
        ) : null}
      </MarketsHeroFrame>
    </section>
  );
}

/** Nothing in strategies and no stablecoin to put there: one way in, funding a wallet. */
function MarketsZero({ custody, dvp }: { custody: boolean; dvp: boolean }) {
  const t = useTranslations();
  const href = useProjectHref();
  return (
    <MarketsHeroHold>
      <section
        aria-labelledby="markets-zero-title"
        className="flex flex-col items-start gap-1"
        data-markets-section="zero"
      >
        <h2 className="text-subheading font-medium text-primary" id="markets-zero-title">
          {t("DashboardMarkets.overview.zeroTitle")}
        </h2>
        <p className="max-w-md text-nav text-secondary">
          {t(
            dvp
              ? "DashboardMarkets.overview.zeroBodyWithTrades"
              : "DashboardMarkets.overview.zeroBody"
          )}
        </p>
        {custody ? (
          <Button asChild className="mt-1.5" size="sm" variant="outline">
            <Link href={href(DASHBOARD_SIDE_NAV_HREFS.wallets)}>
              {t("DashboardMarkets.overview.fundWallet")}
            </Link>
          </Button>
        ) : null}
      </section>
    </MarketsHeroHold>
  );
}

/** One recent movement, opening its row on Activity. */
function RecentMovementRow({
  operation,
  positions,
  strategies,
}: {
  operation: EarnMovement;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: ReturnType<typeof useHoldingsSummary>["shelf"]["strategies"];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const href = useProjectHref();
  const status = earnMovementStatus(operation);
  const word = t(`DashboardEarn.movementStatus.${status.word}` as const);
  const holding = earnMovementHolding(operation, strategies, positions);
  const name = holding.name ?? t(earnMovementKindKey(operation));
  // Signed by where the money went; a withdrawal with no token amount yet reads as asked.
  const token = movementTokenAmount(operation);
  const mint = token?.mint ?? holding.position?.tokenMint;
  const amount = token
    ? `${movementAmountSign(operation)}${formatTokenValue(token.value, token.mint, locale)}`
    : formatIntentAmount(operation.intent, locale, t);
  const time = formatDateTime(locale, timeZone, operation.createdAt);
  return (
    <TableRow className={DASHBOARD_TABLE_ROW_LINK.row}>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, MARKETS_MOVEMENT_COLUMNS.time, "text-primary")}>
        {/* The row opens the movement: the link stretches over it, and names it whole. */}
        <Link
          className={DASHBOARD_TABLE_ROW_LINK.link}
          href={href(earnMovementHref(operation.id))}
          prefetch={false}
        >
          <time dateTime={operation.createdAt}>{time}</time>
          <span className="sr-only">{`, ${word}, ${name}, ${amount}`}</span>
        </Link>
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, MARKETS_MOVEMENT_COLUMNS.status)}>
        <StatusText className="block truncate" tone={status.tone}>
          {word}
        </StatusText>
      </TableCell>
      <TableCell className={cn(PAYMENTS_TABLE_CELL, MARKETS_MOVEMENT_COLUMNS.strategy)}>
        <span className="flex min-w-0 items-center gap-2">
          {mint ? <TokenMark mint={mint} size="xs" symbol={tokenSymbol(mint)} /> : null}
          <span className="min-w-0">
            <span className="block truncate text-primary" title={name}>
              {name}
            </span>
            {/* On a phone the status column drops out, so the word reads here. */}
            <StatusText className="block truncate @2xl:hidden" tone={status.tone}>
              {word}
            </StatusText>
          </span>
        </span>
      </TableCell>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          MARKETS_MOVEMENT_COLUMNS.amount,
          "whitespace-nowrap text-primary tabular-nums"
        )}
      >
        {amount}
      </TableCell>
    </TableRow>
  );
}

/** The newest movements, each opening its Activity row, and the way to all of them. */
function RecentMovements({
  movements,
  positions,
  strategies,
}: {
  movements: readonly EarnMovement[] | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: ReturnType<typeof useHoldingsSummary>["shelf"]["strategies"];
}) {
  const t = useTranslations();
  const href = useProjectHref();
  return (
    <RecordBlock
      aside={
        <Button asChild size="sm" variant="outline">
          <Link href={href(earnTabHref("movements"))}>
            {t("DashboardMarkets.overview.allMovements")}
          </Link>
        </Button>
      }
      title={t("DashboardMarkets.overview.recentMovements")}
    >
      {movements === undefined ? (
        <p className="text-body text-secondary">{t("DashboardMarkets.overview.movementsFailed")}</p>
      ) : (
        <div className={EARN_TABLE_FRAME}>
          <Table className={EARN_TABLE}>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, MARKETS_MOVEMENT_COLUMNS.time)}>
                  {t("DashboardMarkets.overview.movementTime")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, MARKETS_MOVEMENT_COLUMNS.status)}>
                  {t("DashboardMarkets.overview.movementStatus")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, MARKETS_MOVEMENT_COLUMNS.strategy)}>
                  {t("DashboardMarkets.overview.movementStrategy")}
                </TableHead>
                <TableHead className={cn(PAYMENTS_TABLE_HEAD, MARKETS_MOVEMENT_COLUMNS.amount)}>
                  {t("DashboardMarkets.overview.movementAmount")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {movements.map((operation) => (
                <RecentMovementRow
                  key={operation.id}
                  operation={operation}
                  positions={positions}
                  strategies={strategies}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </RecordBlock>
  );
}

/**
 * The hero in its state: placeholders while the first reads load, the failure panel in the
 * hero's footprint, the zero state, or the figures.
 */
function MarketsHeroBlock({
  custody,
  dvp,
  hero,
  onRetry,
  ...ready
}: ComponentProps<typeof MarketsHero> & {
  custody: boolean;
  dvp: boolean;
  hero: MarketsHeroState;
  onRetry: () => void;
}) {
  const t = useTranslations();
  switch (hero) {
    case "loading":
      return <MarketsHeroSkeleton />;
    case "failed":
      return (
        <MarketsHeroHold>
          <RecordLoadError
            description={t("DashboardMarkets.overview.loadFailedDescription")}
            onRetry={onRetry}
            title={t("DashboardMarkets.overview.loadFailedTitle")}
          />
        </MarketsHeroHold>
      );
    case "zero":
      return <MarketsZero custody={custody} dvp={dvp} />;
    case "ready":
      return <MarketsHero {...ready} />;
    default: {
      const exhaustive: never = hero;
      throw new Error(`Unhandled Markets hero: ${String(exhaustive)}`);
    }
  }
}

/** The activity sections share one feed and wait for its first answer. */
function MarketsActivity({
  historyExpanded,
  operations,
  positions,
  strategies,
  wallets,
  walletsFailed,
}: Pick<ComponentProps<typeof RecentMovements>, "positions" | "strategies"> &
  Pick<ComponentProps<typeof EarnNeedsYouBlock>, "wallets" | "walletsFailed"> & {
    historyExpanded: boolean;
    operations: readonly Operation[] | undefined;
  }) {
  const { operations: latest, isLoading } = useLatestEarnMovementHistory(historyExpanded);
  const activity = useMemo(
    () => (latest ? mergeOperations(operations ?? [], latest) : operations),
    [operations, latest]
  );
  const needsYou = useEarnNeedsYouItems(activity);
  const recent = useMemo(
    () => recentEarnMovements(historyExpanded && latest === undefined ? undefined : activity),
    [activity, historyExpanded, latest]
  );
  if (isLoading) return null;
  return (
    <>
      {needsYou.length > 0 ? (
        <EarnNeedsYouBlock
          items={needsYou}
          positions={positions}
          strategies={strategies}
          variant="overview"
          wallets={wallets}
          walletsFailed={walletsFailed}
        />
      ) : null}
      {recent?.length === 0 ? null : (
        <RecentMovements movements={recent} positions={positions} strategies={strategies} />
      )}
    </>
  );
}

/**
 * Markets with Earn running: what the project has at work, from the reads Strategies makes
 * (`useHoldingsSummary`), the tiles that put more to work, then what waits on someone and the
 * newest movements from the shared feed.
 */
function EarnMarketsOverview({
  canWrite,
  custody,
  dvp,
}: {
  canWrite: boolean;
  custody: boolean;
  dvp: boolean;
}) {
  const t = useTranslations();
  const { allocation, balances, earnedPending, earnedUsd, readStage, shelf, retryFailedReads } =
    useHoldingsSummary();
  const { balancesRefreshing, positions, wallets, walletsError } = balances;
  const {
    error: feedError,
    historyExpanded,
    operations,
    retry: retryOperations,
  } = useEarnOperations();

  const hero = resolveMarketsHeroState({
    readStage,
    allocation,
    movements: { operations, failed: Boolean(feedError) },
  });
  const tiles = marketsOverviewTiles({ earn: true, dvp, canWrite, zero: hero === "zero" });
  const retry = () => {
    void retryFailedReads();
    if (operations === undefined && feedError) void retryOperations();
  };
  const feedAnswered = operations !== undefined || Boolean(feedError);

  return (
    <DashboardWorkspaceOverviewPanel data-markets-overview={hero}>
      <RecordStack>
        <div className={dashboardOverviewColumnsClassName}>
          <MarketsHeroBlock
            allocation={allocation}
            custody={custody}
            dvp={dvp}
            earned={earnedUsd}
            earnedPending={earnedPending}
            hero={hero}
            onRetry={retry}
            positions={positions}
            refreshing={balancesRefreshing}
            strategies={shelf.strategies}
          />
          {hero === "loading" ? (
            <MarketsTilesSkeleton count={tiles.length} />
          ) : (
            <div className="min-w-0 space-y-3">
              <MarketsTiles tiles={tiles} />
              {!dvp && canWrite ? (
                <p className="text-meta text-secondary">
                  {t("DashboardMarkets.overview.tradingUnavailable")}
                </p>
              ) : null}
            </div>
          )}
        </div>
        {feedAnswered ? (
          <MarketsActivity
            historyExpanded={historyExpanded}
            operations={operations}
            positions={positions}
            strategies={shelf.strategies}
            wallets={wallets}
            walletsFailed={Boolean(walletsError)}
          />
        ) : null}
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}

/**
 * The Markets overview. With Earn running it opens on what the project has at work
 * (`EarnMarketsOverview`); with only DvP, on DvP's own tiles, reading nothing. Markets runs when
 * either does, and each part uses the signed-in organization’s module access snapshot,
 * which comes from the same gates as the segment layouts.
 */
export function MarketsOverview() {
  const { flags } = useDashboardWorkspace();
  const canWrite = useCanWrite();
  if (flags.earn) {
    return <EarnMarketsOverview canWrite={canWrite} custody={flags.custody} dvp={flags.dvp} />;
  }
  return (
    <DashboardWorkspaceOverviewPanel data-markets-overview="dvp">
      <MarketsTiles
        tiles={marketsOverviewTiles({ earn: false, dvp: flags.dvp, canWrite, zero: false })}
      />
    </DashboardWorkspaceOverviewPanel>
  );
}
