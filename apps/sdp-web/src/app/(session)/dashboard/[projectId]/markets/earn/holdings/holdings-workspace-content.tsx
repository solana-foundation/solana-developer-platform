"use client";

import { type EarnVaultPosition, isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { EarnSectionReveal } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-action-section";
import {
  isPositiveDecimal,
  knownWireDecimal,
  sortByOptionalDecimal,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import {
  earnDetailLine,
  earnProviderLabel,
  formatProviderAmount,
  formatProviderApy,
  formatTokenValue,
  formatUsd,
  netReturnReading,
  positionDisplayName,
  shortenMarketAddress,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import type { EarnFundingWallet } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import { LazyEarnWithdrawSection } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-lazy-sections";
import {
  type EarnMovement,
  earnInFlightMovementByPosition,
  earnMovementStatus,
  earnTopUpPosition,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import {
  BalanceRefreshing,
  EarnSummary,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import { focusEarnSectionHeading } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-focus";
import { preloadEarnWithdrawSection } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-preload";
import {
  earnMintAsset,
  earnStrategyReferenceKey,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import {
  EARN_ROW_CONTROL,
  EarnStrategyRecordRow,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy-record-row";
import {
  EARN_TABLE,
  EARN_TABLE_FRAME,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-table-layout";
import type { EarnVaultParRedemptionSource } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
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
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { EARN_ACTION_PARAMS, earnMovementHref, earnStrategyHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  type HoldingsAllocation,
  holdingsSummaryHints,
  isOpenVaultPosition,
} from "./holdings-allocation";
import { HOLDINGS_POSITION_COLUMNS, HOLDINGS_POSITIONS_BODY } from "./holdings-layout";
import { HoldingsStrategies, type HoldingsStrategiesProps } from "./holdings-strategies";
import type { HoldingsPositionBalance } from "./use-holdings-balances";

type NumericSortState = "ascending" | "descending" | "none";

/** When a stale balance was last verified, in UTC so every reader sees the same instant. */
const VERIFIED_AT_FORMAT = {
  timeZone: "UTC",
  timeZoneName: "short",
} as const satisfies Intl.DateTimeFormatOptions;

/** Where a position's balance read stands, for tests and tooling reading the row. */
function balanceReadState(
  syncing: boolean,
  lastVerifiedAt: number | undefined
): "syncing" | "stale" | "live" {
  if (syncing) return "syncing";
  if (lastVerifiedAt !== undefined) return "stale";
  return "live";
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
 * The tab's readings: what is in strategies as the hero figure, then the estimated APY, the
 * stablecoins a deposit can start from and what the positions earned. Holdings the shelf no
 * longer lists are in none of them.
 */
function HoldingsSummary({
  allocation,
  earned,
  earnedPending,
  estimatedApy,
  isLoading,
  refreshing,
}: {
  allocation: HoldingsAllocation;
  earned: string | undefined;
  earnedPending: boolean;
  estimatedApy: string | undefined;
  isLoading: boolean;
  refreshing: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (isLoading) return <EarnSummarySkeleton />;

  const hints = holdingsSummaryHints(allocation);
  const net = netReturnReading(earned);
  let depositCashHint: MessageKey = "DashboardMarkets.treasury.summaryDepositCashCaption";
  if (allocation.depositableCash === undefined) {
    depositCashHint =
      allocation.availableCash === undefined
        ? hints.cash
        : "DashboardMarkets.treasury.summaryDepositCashPending";
  }
  return (
    <EarnSummary
      figure={
        refreshing ? (
          <BalanceRefreshing className="h-11 w-40" />
        ) : (
          formatUsd(allocation.deployedValue, locale)
        )
      }
      hint={hints.deployed && t(hints.deployed)}
      label={t("DashboardMarkets.overview.inStrategies")}
      stats={[
        {
          id: "apy",
          hint: t(
            estimatedApy === undefined
              ? "DashboardMarkets.treasury.summaryApyUnavailable"
              : "DashboardMarkets.treasury.summaryApyCaption"
          ),
          label: t("DashboardMarkets.treasury.summaryLineApy"),
          value: formatProviderApy(estimatedApy, locale),
          refreshing,
        },
        {
          id: "cash",
          hint: t(depositCashHint),
          label: t("DashboardMarkets.treasury.summaryLineDepositCash"),
          value: formatUsd(allocation.depositableCash, locale),
          refreshing,
        },
        {
          id: "earned",
          hint: t(
            earned === undefined
              ? "DashboardMarkets.overview.earnedUnavailable"
              : "DashboardMarkets.overview.earnedCaption"
          ),
          label: t(
            net.loss
              ? "DashboardMarkets.treasury.summaryLineLost"
              : "DashboardMarkets.treasury.summaryLineEarned"
          ),
          value: formatUsd(net.amount, locale),
          refreshing: refreshing || earnedPending,
        },
      ]}
    />
  );
}

/** How a position reads: its newest movement under way, in words with why, or Active. */
interface PositionStatusText {
  word: string;
  tone: StatusTone;
  reason?: string;
}

function positionStatusText(
  movement: EarnMovement | undefined,
  t: ReturnType<typeof useTranslations>
): PositionStatusText {
  if (movement === undefined) {
    return { word: t("DashboardMarkets.treasury.positionStatusActive"), tone: "positive" };
  }
  const status = earnMovementStatus(movement);
  return {
    word: t(`DashboardEarn.movementStatus.${status.word}` as const),
    tone: status.tone,
    reason: t(`DashboardEarn.core.status.${movement.status}` as const),
  };
}

function HoldingsPositionBalanceCell({
  formattedBalance,
  parIntermediate,
  status,
  syncing,
  lastVerifiedAt,
}: {
  formattedBalance: string;
  parIntermediate: EarnVaultPosition["parIntermediate"];
  status: PositionStatusText;
  syncing: boolean;
  lastVerifiedAt?: number;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const syncingLabel = t("DashboardMarkets.treasury.positionBalanceSyncing");
  // One line under the balance qualifies it: a stale read, the par intermediate it includes, or,
  // on a phone, where the status column drops out, the position's status word.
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
      <StatusText className="block truncate @2xl:hidden" tone={status.tone}>
        {status.word}
      </StatusText>
    );
  }
  return (
    <TableCell
      className={cn(
        PAYMENTS_TABLE_CELL,
        HOLDINGS_POSITION_COLUMNS.balance,
        "text-primary tabular-nums"
      )}
    >
      <div
        className="flex min-h-5 items-center justify-end"
        data-earn-vault-balance={balanceReadState(syncing, lastVerifiedAt)}
        title={syncing ? syncingLabel : undefined}
      >
        <div
          className="min-w-0 whitespace-normal [overflow-wrap:anywhere]"
          data-earn-vault-balance-value
        >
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

/** The block a positions table sits in, which an exit opened in place draws under. */
type HoldingsTable = "positions" | "retired-positions";

/** An exit opened in place, on a row whose strategy has no record page to open it on. */
interface HoldingsOpenExit {
  readonly table: HoldingsTable;
  readonly position: EarnVaultPosition;
  readonly source: EarnVaultParRedemptionSource;
}

/** The record page's parameter that opens each exit there. */
const EXIT_PARAMS = {
  shares: EARN_ACTION_PARAMS.withdraw,
  intermediate: EARN_ACTION_PARAMS.redeem,
} as const satisfies Record<EarnVaultParRedemptionSource, string>;

/** A row exit's toggle, found again to take focus back when its section closes. */
function exitToggleId({ position, source }: Pick<HoldingsOpenExit, "position" | "source">) {
  return `${position.id}:${source}`;
}

/** A custody wallet's name as the Wallet column reads it: its label, else its address. */
function holdingsWalletName(
  walletById: ReadonlyMap<string, EarnFundingWallet>,
  walletId: string
): string {
  const wallet = walletById.get(walletId);
  return wallet?.label?.trim() || shortenMarketAddress(wallet?.publicKey ?? walletId);
}

/**
 * One exit verb on a row: a link that opens it on the strategy's record page, or, for a row with
 * no record (a strategy no shelf lists), a toggle that opens it in place under the table.
 */
function HoldingsExitControl({
  children,
  exitPending,
  label,
  onToggle,
  open,
  position,
  recordStrategyId,
  source,
}: {
  children: ReactNode;
  /** The exit open in place has a request in flight, so this verb waits. */
  exitPending: boolean;
  /** The verb's full name, where the visible words shorten on a phone. */
  label?: string;
  onToggle: () => void;
  open: boolean;
  position: EarnVaultPosition;
  recordStrategyId: string | undefined;
  source: EarnVaultParRedemptionSource;
}) {
  const href = useProjectHref();
  if (recordStrategyId !== undefined) {
    return (
      <Button asChild size="sm" variant="outline">
        <Link
          aria-label={label}
          href={href(earnStrategyHref(recordStrategyId, { [EXIT_PARAMS[source]]: position.id }))}
        >
          {children}
        </Link>
      </Button>
    );
  }
  return (
    <Button
      aria-label={label}
      aria-pressed={open}
      className="aria-pressed:bg-fill-subtle"
      data-earn-position-exit={exitToggleId({ position, source })}
      disabled={exitPending}
      onClick={onToggle}
      // Pointing at it loads the section's code, ahead of the press that opens it.
      onFocus={preloadEarnWithdrawSection}
      onPointerEnter={preloadEarnWithdrawSection}
      size="sm"
      type="button"
      variant="outline"
    >
      {children}
    </Button>
  );
}

function HoldingsPositionActions({
  exitPending,
  onToggleExit,
  openSource,
  position,
  recordStrategyId,
  withdrawing,
}: {
  /** The exit open in place has a request in flight. */
  exitPending: boolean;
  onToggleExit: (position: EarnVaultPosition, source: EarnVaultParRedemptionSource) => void;
  /** The row's exit open in place, if any. */
  openSource: EarnVaultParRedemptionSource | undefined;
  position: EarnVaultPosition;
  /** The strategy whose record page takes the exit; undefined where none lists it. */
  recordStrategyId: string | undefined;
  /** A withdrawal from it is under way, so another one withdraws more. */
  withdrawing: boolean;
}) {
  const t = useTranslations();
  const canWrite = useCanWrite();
  // The exit routes (PRO-1702). Deliberately NOT gated on availability,
  // the Earn shelf, or environment: money out beats money off (ADR 0002), so the
  // verbs stay live wherever a position exists. A provider whose exit SDP
  // cannot build yet answers 501 with a clear error in its section rather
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
        // the control's name keeps it at every width.
        <HoldingsExitControl
          exitPending={exitPending}
          label={t("DashboardMarkets.treasury.redeemIntermediate")}
          onToggle={() => onToggleExit(position, "intermediate")}
          open={openSource === "intermediate"}
          position={position}
          recordStrategyId={recordStrategyId}
          source="intermediate"
        >
          <span className="@2xl:hidden">
            {t("DashboardMarkets.treasury.redeemIntermediateShort")}
          </span>
          <span className="hidden @2xl:inline">
            {t("DashboardMarkets.treasury.redeemIntermediate")}
          </span>
        </HoldingsExitControl>
      ) : null}
      {holdsShares ? (
        <HoldingsExitControl
          exitPending={exitPending}
          onToggle={() => onToggleExit(position, "shares")}
          open={openSource === "shares"}
          position={position}
          recordStrategyId={recordStrategyId}
          source="shares"
        >
          {t(
            withdrawing
              ? "DashboardMarkets.treasury.withdrawMore"
              : "DashboardMarkets.treasury.withdraw"
          )}
        </HoldingsExitControl>
      ) : null}
    </div>
  );
}

/**
 * An exit opened in place on a row with no record page: the withdraw section, framed under the
 * table, for that one position. Its heading takes focus as it opens.
 */
function HoldingsExitSection({
  exit,
  onClose,
  onPendingChange,
  onUpdated,
  operations,
  walletName,
}: {
  exit: HoldingsOpenExit;
  onClose: () => void;
  /** Told while the section has a request in flight. */
  onPendingChange: (pending: boolean) => void;
  onUpdated: (operation: Operation) => void;
  operations: readonly Operation[] | undefined;
  walletName: (walletId: string) => string;
}) {
  const { position } = exit;
  return (
    <LazyEarnWithdrawSection
      framed
      headingRef={focusEarnSectionHeading}
      initialPosition={position}
      onClose={onClose}
      onPendingChange={onPendingChange}
      onUpdated={onUpdated}
      operations={operations}
      positions={[position]}
      source={exit.source}
      strategy={{
        name: positionDisplayName(position),
        provider: position.provider,
        shareMint: position.shareMint,
      }}
      walletName={walletName}
    />
  );
}

interface HoldingsPositionRows {
  balanceOf: (position: EarnVaultPosition) => HoldingsPositionBalance;
  /** The shelf strategy whose record a position's row opens; left out, rows stay plain. */
  recordStrategyIdOf?: (position: EarnVaultPosition) => string | undefined;
  /** Each position's newest movement under way (`earnInFlightMovementByPosition`). */
  inFlight: ReadonlyMap<string, EarnMovement>;
  /** The exit open in place on a row with no record page, if any. */
  openExit: HoldingsOpenExit | null;
  /** That exit has a request in flight, so no row opens or closes one. */
  exitPending: boolean;
  onToggleExit: (exit: HoldingsOpenExit) => void;
  walletById: ReadonlyMap<string, EarnFundingWallet>;
}

/**
 * A positions table: Position (name and provider), Balance, Wallet, Status (the word and why) and
 * the exits. Newest first until the reader sorts by balance: a balance that changes under an
 * action must not move its row.
 */
function HoldingsPositionsTable({
  balanceOf,
  exitPending,
  inFlight,
  onToggleExit,
  openExit,
  positions,
  recordStrategyIdOf,
  table,
  walletById,
}: HoldingsPositionRows & {
  positions: readonly EarnVaultPosition[];
  /** Names the table for tests and tooling, and the block an exit opens in place under. */
  table: HoldingsTable;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const [balanceSort, setBalanceSort] = useState<NumericSortState>("none");
  const sorted =
    balanceSort === "none"
      ? positions
      : sortByOptionalDecimal(
          positions,
          (position) => knownWireDecimal(balanceOf(position).value),
          balanceSort
        );
  return (
    <div className={EARN_TABLE_FRAME}>
      <Table className={EARN_TABLE} data-holdings-table={table}>
        <TableHeader>
          <TableRow>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_POSITION_COLUMNS.position)}>
              {t("DashboardMarkets.treasury.position")}
            </TableHead>
            <SortableNumericTableHead
              className={HOLDINGS_POSITION_COLUMNS.balance}
              direction={balanceSort}
              onToggle={() =>
                setBalanceSort((current) => (current === "descending" ? "ascending" : "descending"))
              }
            >
              {t("DashboardMarkets.treasury.balance")}
            </SortableNumericTableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_POSITION_COLUMNS.wallet)}>
              {t("DashboardMarkets.treasury.custodyWallet")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_POSITION_COLUMNS.status)}>
              {t("DashboardMarkets.treasury.positionStatus")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_POSITION_COLUMNS.actions)}>
              <span className="sr-only">{t("DashboardMarkets.treasury.actions")}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sorted.map((position) => {
            const asset = earnMintAsset(position.tokenMint);
            const balance = balanceOf(position);
            const movement = inFlight.get(position.id);
            const status = positionStatusText(movement, t);
            const recordStrategyId = recordStrategyIdOf?.(position);
            return (
              <EarnStrategyRecordRow
                asset={asset}
                detail={earnDetailLine([earnProviderLabel(position.provider), asset.symbol])}
                identityClassName={cn(PAYMENTS_TABLE_CELL, HOLDINGS_POSITION_COLUMNS.position)}
                key={position.id}
                name={positionDisplayName(position)}
                strategyId={recordStrategyId}
              >
                <HoldingsPositionBalanceCell
                  formattedBalance={formatTokenValue(balance.value, position.tokenMint, locale)}
                  lastVerifiedAt={balance.lastVerifiedAt}
                  parIntermediate={position.parIntermediate}
                  status={status}
                  syncing={balance.syncing}
                />
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    HOLDINGS_POSITION_COLUMNS.wallet,
                    "truncate text-secondary"
                  )}
                >
                  {holdingsWalletName(walletById, position.custodyWalletId)}
                </TableCell>
                <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_POSITION_COLUMNS.status)}>
                  <StatusText className="block truncate" tone={status.tone}>
                    {status.word}
                  </StatusText>
                  {status.reason ? (
                    <span className="block text-pretty text-tertiary">{status.reason}</span>
                  ) : null}
                </TableCell>
                <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_POSITION_COLUMNS.actions)}>
                  <div className={EARN_ROW_CONTROL}>
                    <HoldingsPositionActions
                      exitPending={exitPending}
                      onToggleExit={(exitPosition, source) =>
                        onToggleExit({ table, position: exitPosition, source })
                      }
                      openSource={
                        openExit?.table === table && openExit.position.id === position.id
                          ? openExit.source
                          : undefined
                      }
                      position={position}
                      recordStrategyId={recordStrategyId}
                      withdrawing={movement?.kind === "earn.withdraw"}
                    />
                  </div>
                </TableCell>
              </EarnStrategyRecordRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/** Active positions: the open holdings the shelf still lists, or what stands in for them. */
function HoldingsPositions({
  exitSection,
  failed,
  isLoading,
  positions,
  recoverableWithdrawalId,
  unrecordedShareMints,
  ...rows
}: HoldingsPositionRows & {
  /** An exit opened in place on one of its rows, drawn under the table. */
  exitSection: ReactNode;
  failed: boolean;
  isLoading: boolean;
  positions: readonly EarnVaultPosition[];
  /** A withdrawal whose provider request holds a position's shares, so the list drops it. */
  recoverableWithdrawalId?: string;
  unrecordedShareMints: ReadonlySet<string> | undefined;
}) {
  const t = useTranslations();
  const href = useProjectHref();

  // An empty or failed list sits in the middle of the rows' footprint.
  const centered = !isLoading && positions.length === 0;
  let body: ReactNode;
  if (isLoading) {
    body = <EarnTableSkeleton columns={HOLDINGS_POSITION_COLUMNS} rows={2} />;
  } else if (failed && positions.length === 0) {
    body = (
      <ListEmptyState
        description={t("DashboardMarkets.treasury.vaultPositionsErrorDescription")}
        message={t("DashboardMarkets.treasury.vaultPositionsErrorTitle")}
      />
    );
  } else if (positions.length === 0) {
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
    body = <HoldingsPositionsTable {...rows} positions={positions} table="positions" />;
  }

  return (
    <RecordBlock
      // The escrowed position is off this list; its Activity row's review holds the way back.
      aside={
        recoverableWithdrawalId === undefined ? undefined : (
          <Button asChild size="sm" variant="outline">
            <DashboardTabLink href={href(earnMovementHref(recoverableWithdrawalId))}>
              {t("DashboardEarn.core.recoveryOptions")}
            </DashboardTabLink>
          </Button>
        )
      }
      title={t("DashboardMarkets.treasury.vaultPositionsTitle")}
    >
      <div className={cn(HOLDINGS_POSITIONS_BODY, centered && "justify-center")}>{body}</div>
      {exitSection}
    </RecordBlock>
  );
}

/**
 * No longer offered: holdings in strategies the shelf no longer lists, closed to deposits and
 * left out of the readings, with their exits open. Drawn only when there are some.
 */
function HoldingsRetiredPositions({
  exitOpen,
  exitSection,
  positions,
  ...rows
}: HoldingsPositionRows & {
  /** Whether an exit is open in place on one of its rows. */
  exitOpen: boolean;
  /** Where an exit opened in place on one of its rows is drawn, under the table. */
  exitSection: ReactNode;
  positions: readonly EarnVaultPosition[];
}) {
  const t = useTranslations();
  // An exit under way keeps the block while it runs, though its position may leave the list.
  if (positions.length === 0 && !exitOpen) return null;
  return (
    <RecordBlock
      hint={t("DashboardMarkets.treasury.noLongerOfferedHint")}
      title={t("DashboardMarkets.treasury.noLongerOfferedTitle")}
    >
      {positions.length > 0 ? (
        <HoldingsPositionsTable {...rows} positions={positions} table="retired-positions" />
      ) : null}
      {exitSection}
    </RecordBlock>
  );
}

/**
 * The positions each list shows, newest first as the API orders them: an open one, or one whose
 * balance is still syncing, under No longer offered when its strategy left the shelf
 * (`offShelfPositionIds`), otherwise under Active positions.
 */
function partitionListedPositions(
  positions: readonly EarnVaultPosition[] | undefined,
  balanceOf: (position: EarnVaultPosition) => HoldingsPositionBalance,
  offShelfPositionIds: ReadonlySet<string> | undefined
) {
  const active: EarnVaultPosition[] = [];
  const retired: EarnVaultPosition[] = [];
  for (const position of positions ?? []) {
    if (!isOpenVaultPosition(position) && !balanceOf(position).syncing) continue;
    (offShelfPositionIds?.has(position.id) ? retired : active).push(position);
  }
  return { active, retired };
}

/**
 * The one exit open in place on Strategies, for rows with no record page. A row's verb toggles
 * its own, and closing hands focus back to it.
 */
function useHoldingsOpenExit() {
  const [open, setOpen] = useState<HoldingsOpenExit | null>(null);
  const toggle = useCallback((exit: HoldingsOpenExit) => {
    setOpen((current) =>
      current !== null &&
      current.table === exit.table &&
      exitToggleId(current) === exitToggleId(exit)
        ? null
        : exit
    );
  }, []);
  const close = useCallback(() => {
    if (open !== null) {
      const id = exitToggleId(open);
      Array.from(document.querySelectorAll<HTMLElement>("[data-earn-position-exit]"))
        .find((element) => element.dataset.earnPositionExit === id)
        ?.focus();
    }
    setOpen(null);
  }, [open]);
  return { open, toggle, close };
}

interface EarnHoldingsWorkspaceContentProps
  extends Pick<HoldingsStrategiesProps, "environment" | "providerAccess" | "strategies"> {
  allocation: HoldingsAllocation;
  balanceOf: (position: EarnVaultPosition) => HoldingsPositionBalance;
  balancesRefreshing: boolean;
  catalogueFailed: boolean;
  catalogueLoading: boolean;
  devnetCatalogueFailed: boolean;
  devnetCatalogueLoading: boolean;
  /** Net return to date, signed; undefined while unknown. */
  earned: string | undefined;
  /** Earned to date waits on a movement that just settled, so it shows as refreshing. */
  earnedPending: boolean;
  mainnetCatalogueFailed: boolean;
  mainnetCatalogueLoading: boolean;
  /** What waits on the owner (Earn's Needs action), under the summary. */
  needsYou?: ReactNode;
  /** Takes each operation an exit opened in place prepares or observes. */
  onOperationUpdated: (operation: Operation) => void;
  /** The shared operations feed, for what each position has under way. */
  operations: readonly Operation[] | undefined;
  portfolioApy: string | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  positionsFailed: boolean;
  /**
   * Until the positions and the project's own shelf both read: the shelf decides which list an
   * open position belongs in, so one it no longer offers never shows under Active positions first.
   */
  positionsLoading: boolean;
  /** A withdrawal waiting on its provider request for a position this tab no longer lists. */
  recoverableWithdrawalId?: string;
  summaryLoading: boolean;
  /** The custody wallets, to name each position's wallet. */
  wallets: readonly EarnFundingWallet[];
}

/**
 * Earn's Strategies tab, in the page column the shell titles: the readings, what waits on the
 * owner, active positions, the strategies available to deposit into, and holdings the shelf no
 * longer offers.
 */
export function EarnHoldingsWorkspaceContent({
  allocation,
  balanceOf,
  balancesRefreshing,
  catalogueFailed,
  catalogueLoading,
  devnetCatalogueFailed,
  devnetCatalogueLoading,
  earned,
  earnedPending,
  environment,
  mainnetCatalogueFailed,
  mainnetCatalogueLoading,
  needsYou,
  onOperationUpdated,
  operations,
  portfolioApy,
  positions,
  positionsFailed,
  positionsLoading,
  providerAccess,
  recoverableWithdrawalId,
  strategies,
  summaryLoading,
  wallets,
}: EarnHoldingsWorkspaceContentProps) {
  const walletById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const listed = useMemo(
    () => partitionListedPositions(positions, balanceOf, allocation.offShelfPositionIds),
    [allocation.offShelfPositionIds, balanceOf, positions]
  );
  const inFlight = useMemo(
    () =>
      earnInFlightMovementByPosition(
        operations,
        earnTopUpPosition([...listed.active, ...listed.retired], strategies)
      ),
    [listed, operations, strategies]
  );
  const exits = useHoldingsOpenExit();
  const [exitPending, setExitPending] = useState(false);
  const walletName = useCallback(
    (walletId: string) => holdingsWalletName(walletById, walletId),
    [walletById]
  );
  const positionRows = {
    balanceOf,
    exitPending,
    inFlight,
    onToggleExit: exits.toggle,
    openExit: exits.open,
    walletById,
  };
  // The section eases open under its table and closes the same way; the block's 16px gap goes
  // inside it, so the space opens with the section rather than before it.
  const exitSection = (table: HoldingsTable) => (
    <EarnSectionReveal className="-mt-4" open={exits.open?.table === table}>
      {exits.open?.table === table ? (
        <div className="pt-4">
          <HoldingsExitSection
            exit={exits.open}
            key={`${exitToggleId(exits.open)}`}
            onClose={exits.close}
            onPendingChange={setExitPending}
            onUpdated={onOperationUpdated}
            operations={operations}
            walletName={walletName}
          />
        </div>
      ) : null}
    </EarnSectionReveal>
  );
  // An active position's row opens its strategy's record; one the shelf no longer lists has none.
  const recordStrategyIdOf = useMemo(() => {
    const byReference = new Map(
      (strategies ?? []).map(
        (strategy) =>
          [
            earnStrategyReferenceKey(strategy.provider, strategy.providerReference),
            strategy.id,
          ] as const
      )
    );
    return (position: EarnVaultPosition) =>
      byReference.get(earnStrategyReferenceKey(position.provider, position.providerReference));
  }, [strategies]);
  return (
    <RecordStack>
      <HoldingsSummary
        allocation={allocation}
        earned={earned}
        earnedPending={earnedPending}
        estimatedApy={portfolioApy}
        isLoading={summaryLoading}
        refreshing={balancesRefreshing}
      />
      {needsYou}
      <HoldingsPositions
        {...positionRows}
        exitSection={exitSection("positions")}
        recordStrategyIdOf={recordStrategyIdOf}
        failed={positionsFailed}
        isLoading={positionsLoading}
        positions={listed.active}
        recoverableWithdrawalId={recoverableWithdrawalId}
        unrecordedShareMints={allocation.unrecordedShareMints}
      />
      <HoldingsStrategies
        devnetFailed={devnetCatalogueFailed}
        devnetLoading={devnetCatalogueLoading}
        environment={environment}
        failed={catalogueFailed}
        isLoading={catalogueLoading}
        mainnetFailed={mainnetCatalogueFailed}
        mainnetLoading={mainnetCatalogueLoading}
        positions={positionsFailed ? undefined : positions}
        providerAccess={providerAccess}
        strategies={strategies}
        unrecordedShareMints={allocation.unrecordedShareMints}
      />
      <HoldingsRetiredPositions
        {...positionRows}
        exitOpen={exits.open?.table === "retired-positions"}
        exitSection={exitSection("retired-positions")}
        positions={listed.retired}
      />
    </RecordStack>
  );
}
