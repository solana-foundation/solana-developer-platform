"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  type EarnStrategy as BaseEarnStrategy,
  type EarnVaultPosition,
  isEarnVaultHoldingEmpty,
} from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { SOLANA_CLUSTER_LABELS } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { InfoHint } from "@sdp/ui/info-hint";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@sdp/ui/tooltip";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import type { EarnFundingWallet } from "@/app/(session)/dashboard/[projectId]/markets/earn/deposit/earn-funding-wallets";
import {
  compareUnsignedDecimals,
  isPositiveDecimal,
  sortByOptionalDecimal,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import {
  type EarnProviderAccess,
  earnVaultDepositAvailability,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import {
  type EarnDepositAvailabilityLabels,
  earnDepositAvailabilityLabel,
  earnDetailLine,
  earnProviderLabel,
  formatCompactUsd,
  formatProviderAmount,
  formatTokenValue,
  formatUsd,
  positionDisplayName,
  shortenMarketAddress,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  earnMintAsset,
  earnStrategyAsset,
  earnStrategyReferenceKey,
  formatProviderApy,
  sumDecimalStrings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-market-presentation";
import {
  EarnRowIdentity,
  EarnSummary,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import {
  EARN_TABLE,
  EARN_TABLE_FRAME,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-table-layout";
import type { EarnVaultParRedemptionSource } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import { earnVaultHoldingValue } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import {
  type EarnVaultPositionUiStatus,
  earnVaultDepositUiState,
  earnVaultPositionStatusLabels,
  earnVaultWithdrawalUiState,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-ui-state";
import { StrategyDetailsRow } from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-details-disclosure";
import {
  EarnSummarySkeleton,
  EarnTableSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import { EARN_MOVEMENT_PARAM, earnTabHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { isOpenVaultPosition, type TreasuryAllocation } from "./treasury-allocation";
import {
  TREASURY_POSITION_COLUMNS,
  TREASURY_POSITIONS_BODY,
  TREASURY_STRATEGIES_BODY,
  TREASURY_STRATEGY_COLUMNS,
} from "./treasury-layout";
import type { TrackedVaultDeposit, TrackedVaultWithdrawal } from "./treasury-solutions-workspace";
import { vaultActivities } from "./treasury-vault-balance";
import type { TreasuryPositionBalance } from "./use-treasury-balances";

type TrackedVaultActivity = ReturnType<
  typeof vaultActivities<TrackedVaultDeposit, TrackedVaultWithdrawal>
>[number];

type NumericSortDirection = "ascending" | "descending";
type NumericSortState = NumericSortDirection | "none";
type StrategySortField = "apy" | "tvl";

type EarnStrategy = BaseEarnStrategy &
  Pick<EarnCoreStrategy, "capabilities"> &
  Partial<Pick<EarnCoreStrategy, "rate" | "composition">>;

/** Whether the project's own shelf can take a deposit, as far as the page knows. */
type TreasuryShelfDeposits = "loading" | "failed" | "open" | "closed";

/**
 * The project's own shelf, judged by the check each row's Deposit button uses.
 * Sandbox's mirrored mainnet rows answer `cluster_unavailable`, so only the
 * project's own shelf can open deposits.
 */
function treasuryShelfDeposits(shelf: {
  environment: SdpEnvironment;
  failed: boolean;
  loading: boolean;
  providerAccess: EarnProviderAccess | null;
  strategies: readonly EarnStrategy[] | undefined;
}): TreasuryShelfDeposits {
  if (shelf.failed) return "failed";
  if (shelf.loading || shelf.strategies === undefined) return "loading";
  const open = shelf.strategies.some(
    (strategy) =>
      earnVaultDepositAvailability(strategy, shelf.environment, shelf.providerAccess) ===
      "available"
  );
  return open ? "open" : "closed";
}

const TREASURY_AVAILABILITY_LABELS = {
  available: "DashboardMarkets.treasury.depositAvailable",
  cluster_unavailable: "DashboardMarkets.treasury.clusterUnavailable",
  strategy_unavailable: "DashboardMarkets.treasury.depositUnavailable",
  environment_unavailable: "DashboardMarkets.treasury.productionUnavailable",
  region_unavailable: "DashboardMarkets.treasury.regionUnavailable",
  access_unavailable: "DashboardMarkets.treasury.accessUnavailable",
  provider_not_configured: "DashboardMarkets.treasury.depositUnavailable",
  provider_disabled: "DashboardMarkets.treasury.depositUnavailable",
  production_only: "DashboardMarkets.treasury.sandboxUnavailable",
} as const satisfies EarnDepositAvailabilityLabels;

/** When a stale balance was last verified, in UTC so every reader sees the same instant. */
const VERIFIED_AT_FORMAT = {
  timeZone: "UTC",
  timeZoneName: "short",
} as const satisfies Intl.DateTimeFormatOptions;

/**
 * A wire decimal that can be compared. Strategy rows are provider-supplied,
 * so an unparseable value ranks as unknown (last) rather than being trusted
 * to compare.
 */
function knownWireDecimal(value: string | undefined): string | undefined {
  return value !== undefined && compareUnsignedDecimals(value, "0") !== undefined
    ? value
    : undefined;
}

function strategyTvlUsd(strategy: EarnStrategy): string | undefined {
  const tvl = strategy.riskMetadata?.tvlUsd;
  return typeof tvl === "number" && Number.isFinite(tvl) && tvl >= 0 ? String(tvl) : undefined;
}

function strategyNetworkRank(strategy: EarnStrategy): number {
  if (strategy.hostCluster === "mainnet-beta") return 0;
  if (strategy.hostCluster === "devnet") return 1;
  return 2;
}

function latestVaultActivityByPosition(
  activities: readonly TrackedVaultActivity[]
): Map<string, TrackedVaultActivity> {
  const latestActivityByPositionId = new Map<string, TrackedVaultActivity>();
  const rememberLatest = (activity: TrackedVaultActivity) => {
    const current = latestActivityByPositionId.get(activity.movement.positionId);
    const activityCreatedAt = activity.movement.createdAt;
    const currentCreatedAt = current?.movement.createdAt;
    const isNewer =
      current === undefined ||
      (activityCreatedAt !== undefined && currentCreatedAt !== undefined
        ? activityCreatedAt > currentCreatedAt ||
          (activityCreatedAt === currentCreatedAt &&
            activity.movement.observedOrder > current.movement.observedOrder)
        : activity.movement.observedOrder > current.movement.observedOrder);
    if (isNewer) latestActivityByPositionId.set(activity.movement.positionId, activity);
  };
  for (const activity of activities) rememberLatest(activity);
  return latestActivityByPositionId;
}

/**
 * The positions the table lists, newest first as the API orders them: a just-submitted
 * deposit's provisional row leads until the API lists the position itself, so the row keeps
 * its place when it does.
 */
function displayedVaultPositions(
  positions: readonly EarnVaultPosition[] | undefined,
  deposits: readonly TrackedVaultDeposit[]
): EarnVaultPosition[] {
  const authoritative = positions ?? [];
  const shownIds = new Set(authoritative.map(({ id }) => id));
  const provisional: EarnVaultPosition[] = [];
  for (const deposit of [...deposits].reverse()) {
    const position = deposit.provisionalPosition;
    if (deposit.status === "failed" || !position || shownIds.has(position.id)) continue;
    provisional.push(position);
    shownIds.add(position.id);
  }
  return [...provisional, ...authoritative];
}

function strategyPositionValue(
  strategy: EarnStrategy,
  positions: readonly EarnVaultPosition[] | undefined,
  /** Undefined when the witness is unavailable, so nothing can be certified. */
  unrecordedShareMints: ReadonlySet<string> | undefined
): { count: number; unrecorded?: boolean; value?: string } {
  const active = (positions ?? []).filter(
    (position) =>
      isOpenVaultPosition(position) &&
      earnStrategyReferenceKey(position.provider, position.providerReference) ===
        earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
  );
  // Applies to a row WITH recorded positions too, not just an empty one: a
  // second wallet holding this vault's shares with no row behind them makes
  // the recorded figure a floor, and printing it would contradict the summary
  // and that wallet's tile, which both read unavailable here. Without the
  // witness at all, "no active position" is equally unsupportable.
  const unrecorded =
    unrecordedShareMints === undefined ||
    (strategy.shareMint !== undefined && unrecordedShareMints.has(strategy.shareMint));
  if (unrecorded) return { count: active.length, unrecorded };
  if (active.length === 0) return { count: 0 };
  const values = active.map(earnVaultHoldingValue);
  if (values.some((value) => value === undefined)) return { count: active.length };
  return { count: active.length, value: sumDecimalStrings(values as string[]) };
}

function treasuryStrategiesDisclosureKey(
  shelfDeposits: TreasuryShelfDeposits,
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

/** Where a position's balance read stands, for tests and tooling reading the row. */
function balanceReadState(
  syncing: boolean,
  lastVerifiedAt: number | undefined
): "syncing" | "stale" | "live" {
  if (syncing) return "syncing";
  if (lastVerifiedAt !== undefined) return "stale";
  return "live";
}

/**
 * A figure whose read is in flight: a placeholder the figure's own size, so the row keeps its
 * height, named for assistive tech. Affected amounts wait for a verified read rather than
 * showing the one before the movement.
 */
function BalanceRefreshing({ className }: { className: string }) {
  const t = useTranslations();
  const label = t("DashboardMarkets.treasury.positionBalanceSyncing");
  return (
    <div aria-label={label} className="flex items-center" role="status">
      <span className="sr-only">{label}</span>
      <SkeletonBlock className={className} />
    </div>
  );
}

function SortableNumericTableHead({
  children,
  className,
  direction,
  onToggle,
}: {
  children: ReactNode;
  className: string;
  direction: NumericSortState;
  onToggle: () => void;
}) {
  const SortIcon =
    direction === "ascending"
      ? ArrowUpIcon
      : direction === "descending"
        ? ArrowDownIcon
        : ArrowUpDownIcon;

  return (
    <TableHead aria-sort={direction} className={cn(PAYMENTS_TABLE_HEAD, className)}>
      <button
        className="-mx-1 inline-flex items-center gap-1 rounded-sm px-1 text-inherit transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong"
        onClick={onToggle}
        type="button"
      >
        <SortIcon
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", direction === "none" && "opacity-50")}
        />
        <span>{children}</span>
      </button>
    </TableHead>
  );
}

/**
 * The page's summary: what is deposited is the hero figure, then the stat line with the cash still
 * in custody and the rate the positions earn.
 */
function TreasurySummary({
  allocation,
  estimatedApy,
  isLoading,
  refreshing,
}: {
  allocation: TreasuryAllocation;
  estimatedApy: string | undefined;
  isLoading: boolean;
  refreshing: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (isLoading) return <EarnSummarySkeleton />;

  const deployedHint =
    allocation.deployedValue !== undefined
      ? undefined
      : allocation.deployedAbsence === "unreconciled"
        ? t("DashboardMarkets.treasury.summaryDeployedUnreconciled")
        : t("DashboardMarkets.treasury.summaryDeployedUnavailable");
  return (
    <EarnSummary
      figure={
        refreshing ? (
          <BalanceRefreshing className="h-11 w-40" />
        ) : (
          formatUsd(allocation.deployedValue, locale)
        )
      }
      hint={deployedHint}
      label={t("DashboardMarkets.treasury.summaryDeposited")}
      stats={[
        {
          id: "cash",
          hint: t(
            allocation.availableCash === undefined
              ? "DashboardMarkets.treasury.summaryCashUnavailable"
              : "DashboardMarkets.treasury.summaryCashCaption"
          ),
          label: t("DashboardMarkets.treasury.summaryLineCash"),
          value: refreshing ? (
            <BalanceRefreshing className="h-4 w-12" />
          ) : (
            formatUsd(allocation.availableCash, locale)
          ),
        },
        {
          id: "apy",
          hint: t(
            estimatedApy === undefined
              ? "DashboardMarkets.treasury.summaryApyUnavailable"
              : "DashboardMarkets.treasury.summaryApyCaption"
          ),
          label: t("DashboardMarkets.treasury.summaryLineApy"),
          value: refreshing ? (
            <BalanceRefreshing className="h-4 w-12" />
          ) : (
            formatProviderApy(estimatedApy, locale)
          ),
        },
      ]}
    />
  );
}

const POSITION_STATUS_TONE = {
  active: "positive",
  pending: "progress",
} as const satisfies Record<EarnVaultPositionUiStatus, StatusTone>;

/**
 * Settled positions read Active, ones whose latest deposit or withdrawal is still moving read
 * Pending.
 */
function vaultPositionStatus(
  activity: TrackedVaultActivity | undefined
): EarnVaultPositionUiStatus {
  if (activity === undefined) return "active";
  if (activity.kind === "deposit") {
    return earnVaultDepositUiState(activity.movement.status).positionStatus;
  }
  return earnVaultWithdrawalUiState(activity.movement.status).positionStatus;
}

/** A position's status in its tone, explained on hover and focus. */
function TreasuryPositionStatus({ status }: { status: EarnVaultPositionUiStatus }) {
  const t = useTranslations();
  const display = earnVaultPositionStatusLabels(status, t);
  const description =
    status === "pending"
      ? t("DashboardMarkets.treasury.positionStatusPendingDescription")
      : t("DashboardMarkets.treasury.positionStatusActiveDescription");

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            aria-label={`${display.label}: ${description}`}
            className="inline-flex max-w-full cursor-help rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong"
            type="button"
          >
            <StatusText className="truncate" tone={POSITION_STATUS_TONE[status]}>
              {display.label}
            </StatusText>
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-64 text-xs leading-5">{description}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function TreasuryPositionBalanceCell({
  formattedBalance,
  parIntermediate,
  status,
  syncing,
  lastVerifiedAt,
}: {
  formattedBalance: string;
  parIntermediate: EarnVaultPosition["parIntermediate"];
  status: EarnVaultPositionUiStatus;
  syncing: boolean;
  lastVerifiedAt?: number;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const syncingLabel = t("DashboardMarkets.treasury.positionBalanceSyncing");
  // One line under the balance qualifies it: a stale read, the par intermediate it includes, or,
  // on a phone, where the status column drops out, the position's status. A note never shows
  // while a movement is unconfirmed, so a position that has one reads Active.
  let note: ReactNode;
  if (lastVerifiedAt !== undefined) {
    note = (
      <span
        className="block truncate text-tertiary"
        title={new Date(lastVerifiedAt).toLocaleString(locale, VERIFIED_AT_FORMAT)}
      >
        {t("DashboardMarkets.treasury.positionBalanceLastVerified")}
      </span>
    );
  } else if (parIntermediate !== undefined && !syncing) {
    // Wraps rather than truncates, so the amount reads whole.
    note = (
      <span
        className="block whitespace-normal text-pretty text-tertiary"
        data-earn-vault-par-intermediate
      >
        {t("DashboardEarn.parRedemption.positionIntermediate", {
          amount: formatProviderAmount(parIntermediate.amount, locale),
        })}
      </span>
    );
  } else {
    note = (
      <StatusText className="block truncate @2xl:hidden" tone={POSITION_STATUS_TONE[status]}>
        {earnVaultPositionStatusLabels(status, t).label}
      </StatusText>
    );
  }
  return (
    <TableCell
      className={cn(
        PAYMENTS_TABLE_CELL,
        TREASURY_POSITION_COLUMNS.balance,
        "text-primary tabular-nums"
      )}
    >
      <div
        className="flex h-5 items-center justify-end"
        data-earn-vault-balance={balanceReadState(syncing, lastVerifiedAt)}
        title={syncing ? syncingLabel : undefined}
      >
        <div data-earn-vault-balance-value>
          {syncing ? (
            <>
              <span className="sr-only">{syncingLabel}</span>
              <SkeletonBlock className="h-3.5 w-12" />
            </>
          ) : (
            formattedBalance
          )}
        </div>
      </div>
      {parIntermediate === undefined ? (
        note
      ) : (
        // The par note wraps to three lines at most (its amount never breaks), and the cell
        // keeps them whatever the read shows, so the note can give way to a sync or a stale
        // read without moving the rows below.
        <div className="min-h-15" data-earn-vault-par-slot>
          {note}
        </div>
      )}
    </TableCell>
  );
}

function TreasuryPositionActions({
  onWithdraw,
  position,
}: {
  onWithdraw: (position: EarnVaultPosition, parSource?: EarnVaultParRedemptionSource) => void;
  position: EarnVaultPosition;
}) {
  const t = useTranslations();
  const canWrite = useCanWrite();
  // The exit routes (PRO-1702). Deliberately NOT gated on availability,
  // the Earn shelf, or environment: money out beats money off (ADR 0002), so the
  // verbs stay live wherever a position exists. A provider whose exit SDP
  // cannot build yet answers 501 with a clear error inside the modal rather
  // than a silently dead button. Unhydrated shares may still exist, so only a
  // provable zero (a row kept open by its par intermediate) hides the share
  // exit; a held par intermediate gets its own verb, since only the par route
  // can redeem it.
  const holdsShares =
    position.shares === undefined || !isEarnVaultHoldingEmpty({ shares: position.shares });
  const redeemable = position.parIntermediate?.withdrawableAmount;
  const holdsIntermediate = redeemable !== undefined && isPositiveDecimal(redeemable);
  // A read-only member (`viewer`) sees the position but no exit, which the API refuses them.
  if (!canWrite) return null;
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {holdsIntermediate ? (
        // A phone's action slot fits the verb alone, so the token drops from the label there;
        // the button's name keeps it at every width.
        <Button
          aria-label={t("DashboardMarkets.treasury.redeemIntermediate")}
          onClick={() => onWithdraw(position, "intermediate")}
          size="sm"
          type="button"
          variant="outline"
        >
          <span className="@2xl:hidden">
            {t("DashboardMarkets.treasury.redeemIntermediateShort")}
          </span>
          <span className="hidden @2xl:inline">
            {t("DashboardMarkets.treasury.redeemIntermediate")}
          </span>
        </Button>
      ) : null}
      {holdsShares ? (
        <Button
          data-earn-vault-withdraw-focus-fallback={position.id}
          onClick={() => onWithdraw(position)}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("DashboardMarkets.treasury.withdraw")}
        </Button>
      ) : null}
    </div>
  );
}

function TreasuryPositions({
  balanceOf,
  deposits,
  failed,
  isLoading,
  onWithdraw,
  positions,
  recoverableWithdrawalId,
  unrecordedShareMints,
  wallets,
  withdrawals,
}: {
  balanceOf: (position: EarnVaultPosition) => TreasuryPositionBalance;
  deposits: readonly TrackedVaultDeposit[];
  failed: boolean;
  isLoading: boolean;
  onWithdraw: (position: EarnVaultPosition, parSource?: EarnVaultParRedemptionSource) => void;
  positions: readonly EarnVaultPosition[] | undefined;
  /** A withdrawal whose provider request holds a position's shares, so the list drops it. */
  recoverableWithdrawalId?: string;
  unrecordedShareMints: ReadonlySet<string> | undefined;
  wallets: readonly EarnFundingWallet[];
  withdrawals: readonly TrackedVaultWithdrawal[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  // Newest first until the reader sorts: a balance that changes under an action must not move
  // its row.
  const [balanceSort, setBalanceSort] = useState<NumericSortState>("none");
  const activities = useMemo(() => vaultActivities(deposits, withdrawals), [deposits, withdrawals]);
  const latestActivityByPositionId = useMemo(
    () => latestVaultActivityByPosition(activities),
    [activities]
  );
  const activePositions = useMemo(() => {
    const listed = displayedVaultPositions(positions, deposits).filter(
      (position) => isOpenVaultPosition(position) || balanceOf(position).syncing
    );
    return balanceSort === "none"
      ? listed
      : sortByOptionalDecimal(
          listed,
          (position) => knownWireDecimal(balanceOf(position).value),
          balanceSort
        );
  }, [balanceOf, balanceSort, deposits, positions]);
  const walletById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );

  // An empty or failed list sits in the middle of the rows' footprint.
  const centered = !isLoading && activePositions.length === 0;
  let body: ReactNode;
  if (isLoading) {
    body = <EarnTableSkeleton columns={TREASURY_POSITION_COLUMNS} rows={2} />;
  } else if (failed && activePositions.length === 0) {
    body = (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.vaultPositionsErrorDescription")}
        message={t("DashboardMarkets.treasury.vaultPositionsErrorTitle")}
      />
    );
  } else if (activePositions.length === 0) {
    // "No positions" is a claim of ABSENCE, so it needs the same witness every other surface
    // needs. Receipt tokens with no row behind them, or a witness that could not be built,
    // mean holdings may exist that this list cannot show.
    body =
      unrecordedShareMints === undefined || unrecordedShareMints.size > 0 ? (
        <ListEmptyState
          description={t("DashboardMarkets.treasury.vaultPositionsIncompleteDescription")}
          message={t("DashboardMarkets.treasury.vaultPositionsIncompleteTitle")}
        />
      ) : (
        <ListEmptyState
          description={t("DashboardMarkets.treasury.vaultPositionsEmptyDescription")}
          message={t("DashboardMarkets.treasury.vaultPositionsEmptyTitle")}
        />
      );
  } else {
    body = (
      <div className={EARN_TABLE_FRAME}>
        <Table className={EARN_TABLE} data-treasury-table="positions">
          <TableHeader>
            <TableRow>
              <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_POSITION_COLUMNS.position)}>
                {t("DashboardMarkets.treasury.position")}
              </TableHead>
              <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_POSITION_COLUMNS.wallet)}>
                {t("DashboardMarkets.treasury.custodyWallet")}
              </TableHead>
              <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_POSITION_COLUMNS.status)}>
                {t("DashboardMarkets.treasury.positionStatus")}
              </TableHead>
              <SortableNumericTableHead
                className={TREASURY_POSITION_COLUMNS.balance}
                direction={balanceSort}
                onToggle={() =>
                  setBalanceSort((current) =>
                    current === "descending" ? "ascending" : "descending"
                  )
                }
              >
                {t("DashboardMarkets.treasury.balance")}
              </SortableNumericTableHead>
              <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_POSITION_COLUMNS.actions)}>
                <span className="sr-only">{t("DashboardMarkets.treasury.actions")}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activePositions.map((position) => {
              const asset = earnMintAsset(position.tokenMint);
              const wallet = walletById.get(position.custodyWalletId);
              const balance = balanceOf(position);
              const status = vaultPositionStatus(latestActivityByPositionId.get(position.id));
              return (
                <TableRow key={position.id}>
                  <TableCell
                    className={cn(PAYMENTS_TABLE_CELL, TREASURY_POSITION_COLUMNS.position)}
                  >
                    <EarnRowIdentity
                      asset={asset}
                      detail={earnDetailLine([earnProviderLabel(position.provider), asset.symbol])}
                      name={positionDisplayName(position)}
                    />
                  </TableCell>
                  <TableCell
                    className={cn(
                      PAYMENTS_TABLE_CELL,
                      TREASURY_POSITION_COLUMNS.wallet,
                      "truncate text-secondary"
                    )}
                  >
                    {wallet?.label?.trim() ||
                      shortenMarketAddress(wallet?.publicKey ?? position.custodyWalletId)}
                  </TableCell>
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, TREASURY_POSITION_COLUMNS.status)}>
                    <TreasuryPositionStatus status={status} />
                  </TableCell>
                  <TreasuryPositionBalanceCell
                    formattedBalance={formatTokenValue(balance.value, position.tokenMint, locale)}
                    lastVerifiedAt={balance.lastVerifiedAt}
                    parIntermediate={position.parIntermediate}
                    status={status}
                    syncing={balance.syncing}
                  />
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, TREASURY_POSITION_COLUMNS.actions)}>
                    <TreasuryPositionActions onWithdraw={onWithdraw} position={position} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    );
  }

  return (
    <RecordBlock
      // The escrowed position is off this list; its Movements row holds the way back.
      aside={
        recoverableWithdrawalId === undefined ? undefined : (
          <Button asChild size="sm" variant="outline">
            <DashboardTabLink
              href={href(
                earnTabHref("movements", { [EARN_MOVEMENT_PARAM]: recoverableWithdrawalId })
              )}
            >
              {t("DashboardEarn.core.recoveryOptions")}
            </DashboardTabLink>
          </Button>
        )
      }
      title={t("DashboardMarkets.treasury.vaultPositionsTitle")}
    >
      <div className={cn(TREASURY_POSITIONS_BODY, centered && "justify-center")}>{body}</div>
    </RecordBlock>
  );
}

/**
 * A strategy row's way in: Deposit where this project can fund it, otherwise the reason it
 * cannot, as words. A Sandbox project browses Mainnet vaults without funding them.
 */
function StrategyAction({
  environment,
  onDeposit,
  providerAccess,
  strategy,
  hint = true,
}: {
  environment: SdpEnvironment;
  onDeposit: (strategy: EarnStrategy) => void;
  providerAccess: EarnProviderAccess | null;
  strategy: EarnStrategy;
  /** The table explains "Mainnet only" with an info hint; the details footer's words suffice. */
  hint?: boolean;
}) {
  const t = useTranslations();
  // A read-only member (`viewer`) sees the shelf but no way in, which the API refuses them.
  const canWrite = useCanWrite();
  if (!canWrite) return null;
  const availability = earnVaultDepositAvailability(strategy, environment, providerAccess);
  const sandboxMainnet = environment === "sandbox" && strategy.hostCluster === "mainnet-beta";
  if (availability === "available" && !sandboxMainnet) {
    return (
      <Button onClick={() => onDeposit(strategy)} size="sm" type="button" variant="outline">
        {t("DashboardMarkets.treasury.deposit")}
      </Button>
    );
  }
  const reason = sandboxMainnet
    ? t("DashboardMarkets.treasury.clusterUnavailable", {
        cluster: SOLANA_CLUSTER_LABELS["mainnet-beta"],
      })
    : earnDepositAvailabilityLabel(availability, TREASURY_AVAILABILITY_LABELS, strategy, t);
  // The reason wraps rather than truncates: on a phone its column is too narrow for two words.
  return (
    <span className="inline-flex max-w-full items-center justify-end gap-1.5 text-tertiary">
      <span className="min-w-0 whitespace-normal text-right" data-treasury-deposit-unavailable>
        {reason}
      </span>
      {sandboxMainnet && hint ? (
        <InfoHint
          className="shrink-0"
          text={t("DashboardMarkets.treasury.mainnetDepositUnavailable")}
        />
      ) : null}
    </span>
  );
}

function strategyRateValue(strategy: EarnStrategy): string | undefined {
  return strategy.rate ? (strategy.rate.value ?? undefined) : strategy.currentApy;
}

function StrategyRate({ strategy }: { strategy: EarnStrategy }) {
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
      {formatProviderApy(strategyRateValue(strategy), locale)}
      <InfoHint text={`${provenance} ${observation}`} />
    </span>
  );
}

function StrategyTable({
  environment,
  onDeposit,
  positions,
  providerAccess,
  strategies,
  unrecordedShareMints,
}: {
  environment: SdpEnvironment;
  onDeposit: (strategy: EarnStrategy) => void;
  positions: readonly EarnVaultPosition[] | undefined;
  providerAccess: EarnProviderAccess | null;
  strategies: readonly EarnStrategy[];
  unrecordedShareMints: ReadonlySet<string> | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const [strategySort, setStrategySort] = useState<{
    direction: NumericSortDirection;
    field: StrategySortField;
  }>({ direction: "descending", field: "apy" });
  const sortedStrategies = useMemo(() => {
    const sortedByMetric = sortByOptionalDecimal(
      strategies,
      strategySort.field === "apy"
        ? (strategy) => knownWireDecimal(strategyRateValue(strategy))
        : (strategy) => knownWireDecimal(strategyTvlUsd(strategy)),
      strategySort.direction
    );
    return sortedByMetric.sort(
      (left, right) => strategyNetworkRank(left) - strategyNetworkRank(right)
    );
  }, [strategies, strategySort]);
  const toggleStrategySort = (field: StrategySortField) => {
    setStrategySort((current) => ({
      direction:
        current.field === field && current.direction === "descending" ? "ascending" : "descending",
      field,
    }));
  };
  const canWrite = useCanWrite();

  return (
    <div className={EARN_TABLE_FRAME}>
      <Table className={EARN_TABLE} data-treasury-table="strategies">
        <TableHeader>
          <TableRow>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_STRATEGY_COLUMNS.strategy)}>
              {t("DashboardMarkets.treasury.strategy")}
            </TableHead>
            <SortableNumericTableHead
              className={TREASURY_STRATEGY_COLUMNS.apy}
              direction={strategySort.field === "apy" ? strategySort.direction : "none"}
              onToggle={() => toggleStrategySort("apy")}
            >
              {t("DashboardMarkets.treasury.apy")}
            </SortableNumericTableHead>
            <SortableNumericTableHead
              className={TREASURY_STRATEGY_COLUMNS.tvl}
              direction={strategySort.field === "tvl" ? strategySort.direction : "none"}
              onToggle={() => toggleStrategySort("tvl")}
            >
              {t("DashboardMarkets.treasury.tvl")}
            </SortableNumericTableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_STRATEGY_COLUMNS.position)}>
              {t("DashboardMarkets.treasury.yourPosition")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, TREASURY_STRATEGY_COLUMNS.actions)}>
              <span className="sr-only">{t("DashboardMarkets.treasury.actions")}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sortedStrategies.map((strategy) => {
            const asset = earnStrategyAsset(strategy);
            const position = positions
              ? strategyPositionValue(strategy, positions, unrecordedShareMints)
              : null;
            const positionUnavailable =
              position === null ||
              position.unrecorded === true ||
              (position.count > 0 && position.value === undefined);
            return (
              <StrategyDetailsRow
                key={strategy.id}
                asset={asset}
                name={strategy.name}
                detail={earnDetailLine([
                  earnProviderLabel(strategy.provider),
                  ...(strategy.hostCluster === "devnet" ? [SOLANA_CLUSTER_LABELS.devnet] : []),
                ])}
                identityClassName={cn(PAYMENTS_TABLE_CELL, TREASURY_STRATEGY_COLUMNS.strategy)}
                strategy={strategy}
                // A read-only member's modal footer renders nothing: the same
                // canWrite gate the actions cell applies.
                action={
                  canWrite
                    ? (close) => (
                        <StrategyAction
                          environment={environment}
                          providerAccess={providerAccess}
                          strategy={strategy}
                          onDeposit={(value) => {
                            close();
                            onDeposit(value);
                          }}
                          hint={false}
                        />
                      )
                    : undefined
                }
              >
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    TREASURY_STRATEGY_COLUMNS.apy,
                    "text-primary tabular-nums"
                  )}
                >
                  <StrategyRate strategy={strategy} />
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    TREASURY_STRATEGY_COLUMNS.tvl,
                    "text-primary tabular-nums"
                  )}
                >
                  {formatCompactUsd(strategyTvlUsd(strategy), locale)}
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    TREASURY_STRATEGY_COLUMNS.position,
                    "text-primary tabular-nums"
                  )}
                >
                  {position === null || position.unrecorded || position.count === 0
                    ? "—"
                    : asset
                      ? formatTokenValue(position.value, asset.mint, locale)
                      : formatProviderAmount(position.value, locale)}
                  {positionUnavailable ? (
                    <span className="block truncate text-tertiary">
                      {t("DashboardMarkets.treasury.positionValueUnavailable")}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className={cn(PAYMENTS_TABLE_CELL, TREASURY_STRATEGY_COLUMNS.actions)}>
                  <StrategyAction
                    environment={environment}
                    onDeposit={onDeposit}
                    providerAccess={providerAccess}
                    strategy={strategy}
                  />
                </TableCell>
              </StrategyDetailsRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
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

interface TreasuryStrategiesProps {
  devnetFailed: boolean;
  devnetLoading: boolean;
  environment: SdpEnvironment;
  failed: boolean;
  isLoading: boolean;
  mainnetFailed: boolean;
  mainnetLoading: boolean;
  onDeposit: (strategy: EarnStrategy) => void;
  onRefresh: () => void;
  positions: readonly EarnVaultPosition[] | undefined;
  providerAccess: EarnProviderAccess | null;
  strategies: readonly EarnStrategy[] | undefined;
  unrecordedShareMints: ReadonlySet<string> | undefined;
}

/** The shelf's rows, or what stands in for them while they load, fail or come back empty. */
function StrategiesBody({
  devnetFailed,
  environment,
  failed,
  isLoading,
  mainnetFailed,
  onDeposit,
  positions,
  providerAccess,
  strategies,
  unrecordedShareMints,
}: Omit<TreasuryStrategiesProps, "devnetLoading" | "mainnetLoading" | "onRefresh">) {
  const t = useTranslations();
  if (isLoading) return <EarnTableSkeleton columns={TREASURY_STRATEGY_COLUMNS} rows={4} />;
  if (failed) {
    return (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.strategiesErrorDescription")}
        message={t("DashboardMarkets.treasury.strategiesErrorTitle")}
      />
    );
  }
  if (strategies === undefined || strategies.length === 0) {
    return (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.strategiesEmptyDescription")}
        message={t("DashboardMarkets.treasury.strategiesEmptyTitle")}
      />
    );
  }
  return (
    <>
      {mainnetFailed ? <CatalogueShelfError shelf="mainnet" /> : null}
      {devnetFailed ? <CatalogueShelfError shelf="devnet" /> : null}
      <StrategyTable
        environment={environment}
        onDeposit={onDeposit}
        positions={positions}
        providerAccess={providerAccess}
        strategies={strategies}
        unrecordedShareMints={unrecordedShareMints}
      />
    </>
  );
}

/** The shelf's refresh, and while a second shelf still loads, a quiet status naming which. */
function StrategiesRefresh({
  mainnetLoading,
  onRefresh,
  shelfLoading,
}: {
  mainnetLoading: boolean;
  onRefresh: () => void;
  shelfLoading: boolean;
}) {
  const t = useTranslations();
  return (
    <>
      {shelfLoading ? (
        <span className="sr-only" role="status">
          {t(
            mainnetLoading
              ? "DashboardMarkets.treasury.mainnetStrategiesLoading"
              : "DashboardMarkets.treasury.devnetStrategiesLoading"
          )}
        </span>
      ) : null}
      <Button
        iconLeft={
          <RefreshCwIcon
            aria-hidden="true"
            className={cn("size-4", shelfLoading && "motion-safe:animate-spin")}
          />
        }
        onClick={onRefresh}
        size="sm"
        type="button"
        variant="ghost"
      >
        {t("DashboardMarkets.treasury.refresh")}
      </Button>
    </>
  );
}

function TreasuryStrategies({
  devnetFailed,
  devnetLoading,
  environment,
  failed,
  isLoading,
  mainnetFailed,
  mainnetLoading,
  onDeposit,
  onRefresh,
  positions,
  providerAccess,
  strategies,
  unrecordedShareMints,
}: TreasuryStrategiesProps) {
  const t = useTranslations();
  // The project's own shelf: devnet's lane in sandbox, the base shelf in production.
  const shelfDeposits = treasuryShelfDeposits({
    environment,
    failed: environment === "sandbox" ? devnetFailed : failed,
    loading: environment === "sandbox" ? devnetLoading : isLoading,
    providerAccess,
    strategies,
  });
  const hasRows = !isLoading && !failed && strategies !== undefined && strategies.length > 0;

  return (
    <RecordBlock
      aside={
        <StrategiesRefresh
          mainnetLoading={mainnetLoading}
          onRefresh={onRefresh}
          shelfLoading={hasRows && (mainnetLoading || devnetLoading)}
        />
      }
      hint={t(treasuryStrategiesDisclosureKey(shelfDeposits, providerAccess))}
      title={t("DashboardMarkets.treasury.strategiesTitle")}
    >
      {/* A failed or empty shelf sits in the middle of the four rows it replaces. */}
      <div className={cn(TREASURY_STRATEGIES_BODY, !isLoading && !hasRows && "justify-center")}>
        <StrategiesBody
          devnetFailed={devnetFailed}
          environment={environment}
          failed={failed}
          isLoading={isLoading}
          mainnetFailed={mainnetFailed}
          onDeposit={onDeposit}
          positions={positions}
          providerAccess={providerAccess}
          strategies={strategies}
          unrecordedShareMints={unrecordedShareMints}
        />
      </div>
    </RecordBlock>
  );
}

interface TreasuryWorkspaceContentProps {
  allocation: TreasuryAllocation;
  catalogueFailed: boolean;
  catalogueLoading: boolean;
  catalogueStrategies: readonly EarnStrategy[] | undefined;
  devnetCatalogueFailed: boolean;
  devnetCatalogueLoading: boolean;
  environment: SdpEnvironment;
  mainnetCatalogueFailed: boolean;
  mainnetCatalogueLoading: boolean;
  onDeposit: (strategy: EarnStrategy) => void;
  onRefresh: () => void;
  onWithdrawPosition: (
    position: EarnVaultPosition,
    parSource?: EarnVaultParRedemptionSource
  ) => void;
  portfolioApy: string | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  positionsFailed: boolean;
  positionsLoading: boolean;
  balanceOf: (position: EarnVaultPosition) => TreasuryPositionBalance;
  providerAccess: EarnProviderAccess | null;
  /** A withdrawal waiting on its provider request for a position this tab no longer lists. */
  recoverableWithdrawalId?: string;
  summaryLoading: boolean;
  balancesRefreshing: boolean;
  vaultDeposits: readonly TrackedVaultDeposit[];
  vaultWithdrawals: readonly TrackedVaultWithdrawal[];
  /** The custody wallets, to name each position's wallet. */
  wallets: readonly EarnFundingWallet[];
}

/**
 * Earn's Strategies tab, in the page column the shell titles: the summary, open positions and
 * the strategies available to deposit into.
 */
export function TreasuryWorkspaceContent({
  allocation,
  catalogueFailed,
  catalogueLoading,
  catalogueStrategies,
  devnetCatalogueFailed,
  devnetCatalogueLoading,
  environment,
  mainnetCatalogueFailed,
  mainnetCatalogueLoading,
  onDeposit,
  onRefresh,
  onWithdrawPosition,
  portfolioApy,
  positions,
  positionsFailed,
  positionsLoading,
  balanceOf,
  providerAccess,
  recoverableWithdrawalId,
  summaryLoading,
  balancesRefreshing,
  vaultDeposits,
  vaultWithdrawals,
  wallets,
}: TreasuryWorkspaceContentProps) {
  return (
    <RecordStack>
      <TreasurySummary
        allocation={allocation}
        estimatedApy={portfolioApy}
        isLoading={summaryLoading}
        refreshing={balancesRefreshing}
      />
      <TreasuryPositions
        balanceOf={balanceOf}
        deposits={vaultDeposits}
        failed={positionsFailed}
        isLoading={positionsLoading}
        onWithdraw={onWithdrawPosition}
        positions={positions}
        recoverableWithdrawalId={recoverableWithdrawalId}
        unrecordedShareMints={allocation.unrecordedShareMints}
        wallets={wallets}
        withdrawals={vaultWithdrawals}
      />
      <TreasuryStrategies
        devnetFailed={devnetCatalogueFailed}
        devnetLoading={devnetCatalogueLoading}
        environment={environment}
        failed={catalogueFailed}
        isLoading={catalogueLoading}
        mainnetFailed={mainnetCatalogueFailed}
        mainnetLoading={mainnetCatalogueLoading}
        onDeposit={onDeposit}
        onRefresh={onRefresh}
        positions={positionsFailed ? undefined : positions}
        providerAccess={providerAccess}
        strategies={catalogueStrategies}
        unrecordedShareMints={allocation.unrecordedShareMints}
      />
    </RecordStack>
  );
}
