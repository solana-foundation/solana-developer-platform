"use client";

import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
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
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { EarnSectionReveal } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-action-section";
import type { EarnCustodyPosition } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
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
  formatUsd,
  positionDisplayName,
  shortenMarketAddress,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import type { EarnFundingWallet } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import {
  LazyEarnCancelSection,
  LazyEarnWithdrawSection,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-lazy-sections";
import {
  type EarnMovement,
  earnInFlightMovementByPosition,
  earnMovementStatus,
  earnTopUpPosition,
  isWithdrawalPosition,
  requestPastWaiting,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import {
  BalanceRefreshing,
  EarnRowAmount,
  EarnSummary,
  EarnVerb,
  useNetEarningsStat,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import {
  canCancelWithdrawal,
  cancellableWithdrawal,
  earnInFlightReasonKey,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import { earnTokenAmount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-row-amount";
import { focusEarnSectionHeading } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-focus";
import {
  preloadEarnCancelSection,
  preloadEarnWithdrawSection,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-preload";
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
import { DashboardIdentity } from "@/components/dashboard-identity";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import {
  EARN_ACTION_PARAMS,
  EARN_POSITION_PARAM,
  earnCancelHref,
  earnStrategyHref,
} from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  awaitsPayoutAmount,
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
  const netEarnings = useNetEarningsStat(earned, refreshing || earnedPending);
  if (isLoading) return <EarnSummarySkeleton />;

  const hints = holdingsSummaryHints(allocation);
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
        netEarnings,
      ]}
    />
  );
}

/** How a position reads: its newest movement under way, with why or how much, or Active. */
interface PositionStatusText {
  word: string;
  tone: StatusTone;
  reason?: string;
}

function positionStatusText(
  movement: EarnMovement | undefined,
  { pendingExit, tokenMint }: EarnCustodyPosition,
  operations: readonly Operation[] | undefined,
  locale: string,
  t: ReturnType<typeof useTranslations>
): PositionStatusText {
  if (movement === undefined) {
    return { word: t("DashboardMarkets.treasury.positionStatusActive"), tone: "positive" };
  }
  const { word, tone } = earnMovementStatus(movement);
  const text = { word: t(`DashboardEarn.movementStatus.${word}` as const), tone };
  const isPending = word === "withdrawalPending" || word === "withdrawalExpired";
  // Pending says what it waits on already, so the line under it says how much. While SDP checks
  // how its request closed there may be nothing left to pay, so it says that instead.
  if (isPending && pendingExit != null && requestPastWaiting(movement) !== "checking") {
    return {
      ...text,
      reason:
        pendingExit.tokenValue === undefined
          ? t("DashboardMarkets.treasury.positionPendingUnpriced")
          : earnTokenAmount(
              { mint: tokenMint, value: pendingExit.tokenValue },
              { locale, markMint: tokenMint, t }
            ).figure,
    };
  }
  const reason = earnInFlightReasonKey(movement, operations);
  return { ...text, reason: reason && t(reason) };
}

function HoldingsPositionBalanceCell({
  positionId,
  balance,
  tokenMint,
  parIntermediate,
  status,
  syncing,
  lastVerifiedAt,
}: {
  positionId: string;
  balance: string | undefined;
  tokenMint: string;
  parIntermediate: EarnCustodyPosition["parIntermediate"];
  status: PositionStatusText;
  syncing: boolean;
  lastVerifiedAt?: number;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const syncingLabel = t("DashboardMarkets.treasury.positionBalanceSyncing");
  // One line under the balance qualifies it: a stale read, the par intermediate it includes, or,
  // on a phone, where the status column drops out, the position's status word, which a movement
  // under way puts ahead of the intermediate.
  const underWay = status.reason !== undefined;
  const word = (
    <StatusText className="block whitespace-normal @2xl:hidden" tone={status.tone}>
      {status.word}
    </StatusText>
  );
  let note: ReactNode = word;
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
      <>
        {underWay ? word : null}
        <span
          className={cn(
            "whitespace-normal text-pretty text-tertiary",
            underWay ? "hidden @2xl:block" : "block"
          )}
          data-earn-vault-par-intermediate
        >
          {t("DashboardEarn.parRedemption.positionIntermediate", {
            amount: formatProviderAmount(parIntermediate.amount, locale),
          })}
        </span>
      </>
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
        id={balanceId(positionId)}
        tabIndex={-1}
        title={syncing ? syncingLabel : undefined}
      >
        <div className="min-w-0 whitespace-normal wrap-anywhere" data-earn-vault-balance-value>
          {syncing ? (
            <>
              <span className="sr-only">{syncingLabel}</span>
              <SkeletonBlock className="h-3.5 w-12" />
            </>
          ) : (
            <EarnRowAmount
              amount={earnTokenAmount(
                { mint: tokenMint, value: balance },
                { locale, markMint: tokenMint, t }
              )}
            />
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

/** What a row's verb opens: one of the position's exits, or cancelling its pending withdrawal. */
type HoldingsExit =
  | { readonly source: EarnVaultParRedemptionSource }
  | { readonly source: "cancel"; readonly withdrawal: Operation };

/** One opened in place, on a row whose strategy has no record page to open it on. */
type HoldingsOpenExit = HoldingsExit & {
  readonly table: HoldingsTable;
  readonly position: EarnCustodyPosition;
};

/** The record page's parameter that opens each exit there. */
const EXIT_PARAMS = {
  shares: EARN_ACTION_PARAMS.withdraw,
  intermediate: EARN_ACTION_PARAMS.redeem,
} as const satisfies Record<EarnVaultParRedemptionSource, string>;

/** The record page with a row's verb open on it. */
function exitHref(exit: HoldingsExit, position: EarnCustodyPosition, strategyId: string): string {
  return exit.source === "cancel"
    ? earnCancelHref(exit.withdrawal.id, strategyId)
    : earnStrategyHref(strategyId, { [EXIT_PARAMS[exit.source]]: position.id });
}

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

/** What every verb on a row shares. */
interface HoldingsRowExits {
  /** The section open in place has a request in flight, so the row's verbs wait. */
  exitPending: boolean;
  onToggleExit: (exit: HoldingsExit) => void;
  /** The row's verb open in place, if any. */
  openSource: HoldingsExit["source"] | undefined;
  position: EarnCustodyPosition;
  /** The strategy whose record page takes the verb; undefined where none lists it. */
  recordStrategyId: string | undefined;
}

/**
 * One verb on a row: a link that opens it on the strategy's record page, or, for a row with no
 * record (a strategy no shelf lists), a toggle that opens it in place under the table.
 */
function HoldingsExitControl({
  children,
  exit,
  exitPending,
  label,
  onToggleExit,
  openSource,
  position,
  recordStrategyId,
}: HoldingsRowExits & {
  children: ReactNode;
  exit: HoldingsExit;
  /** The verb's full name, where the visible words are shorter. */
  label?: string;
}) {
  const href = useProjectHref();
  if (recordStrategyId !== undefined) {
    return (
      <Button asChild size="sm" variant="outline">
        <Link aria-label={label} href={href(exitHref(exit, position, recordStrategyId))}>
          {children}
        </Link>
      </Button>
    );
  }
  const { source } = exit;
  const preload = source === "cancel" ? preloadEarnCancelSection : preloadEarnWithdrawSection;
  return (
    <Button
      aria-label={label}
      aria-pressed={openSource === source}
      className="aria-pressed:bg-fill-subtle"
      data-earn-position-exit={exitToggleId({ position, source })}
      disabled={exitPending}
      onClick={() => onToggleExit(exit)}
      // Pointing at it loads the section's code, ahead of the press that opens it.
      onFocus={preload}
      onPointerEnter={preload}
      size="sm"
      type="button"
      variant="outline"
    >
      {children}
    </Button>
  );
}

function HoldingsPositionActions({
  cancellable,
  withdrawing,
  ...exits
}: HoldingsRowExits & {
  /** The pending withdrawal Cancel takes back, if one can be (`cancellableWithdrawal`). */
  cancellable: Operation | undefined;
  /** A withdrawal from it is under way, so another one withdraws more. */
  withdrawing: boolean;
}) {
  const t = useTranslations();
  const canWrite = useCanWrite();
  const { position } = exits;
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
  const cancel = cancellable ? (
    <HoldingsExitControl
      {...exits}
      exit={{ source: "cancel", withdrawal: cancellable }}
      label={t("DashboardEarn.core.cancelWithdrawal")}
    >
      {t("DashboardEarn.core.cancel")}
    </HoldingsExitControl>
  ) : null;
  // The record page Cancel opens has the row's other verbs beside it.
  if (cancel && exits.recordStrategyId !== undefined) return cancel;
  const withdraw = t("DashboardMarkets.treasury.withdraw");
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {cancel}
      {holdsIntermediate ? (
        <HoldingsExitControl {...exits} exit={{ source: "intermediate" }}>
          <EarnVerb
            full={t("DashboardMarkets.treasury.redeemIntermediate")}
            short={t("DashboardMarkets.treasury.redeemIntermediateShort")}
          />
        </HoldingsExitControl>
      ) : null}
      {holdsShares ? (
        <HoldingsExitControl {...exits} exit={{ source: "shares" }}>
          {withdrawing ? (
            <EarnVerb full={t("DashboardMarkets.treasury.withdrawMore")} short={withdraw} />
          ) : (
            withdraw
          )}
        </HoldingsExitControl>
      ) : null}
    </div>
  );
}

/**
 * An exit opened in place on a row with no record page: the withdraw or cancel section, framed
 * under the table, for that one position. Its heading takes focus as it opens.
 */
function HoldingsExitSection({
  exit,
  operations,
  ...section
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
  const shared = {
    ...section,
    framed: true,
    headingRef: focusEarnSectionHeading,
    operations,
    strategy: {
      name: positionDisplayName(position),
      provider: position.provider,
      shareMint: position.shareMint,
    },
  };
  if (exit.source === "cancel") {
    return (
      <LazyEarnCancelSection
        {...shared}
        operations={operations ?? []}
        position={position}
        withdrawal={exit.withdrawal}
      />
    );
  }
  return (
    <LazyEarnWithdrawSection
      {...shared}
      initialPosition={position}
      positions={[position]}
      source={exit.source}
    />
  );
}

interface HoldingsPositionRows {
  balanceOf: (position: EarnCustodyPosition) => HoldingsPositionBalance;
  /** The shelf strategy whose record a position's row opens; left out, rows stay plain. */
  recordStrategyIdOf?: (position: EarnCustodyPosition) => string | undefined;
  /** Each position's newest movement under way (`earnInFlightMovementByPosition`). */
  inFlight: ReadonlyMap<string, EarnMovement>;
  /** The shared operations feed, for what can be cancelled. */
  operations: readonly Operation[] | undefined;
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
  operations,
  positions,
  recordStrategyIdOf,
  table,
  walletById,
}: HoldingsPositionRows & {
  positions: readonly EarnCustodyPosition[];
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
            const status = positionStatusText(movement, position, operations, locale, t);
            const recordStrategyId = recordStrategyIdOf?.(position);
            const wallet = holdingsWalletName(walletById, position.custodyWalletId);
            const detail = earnDetailLine([earnProviderLabel(position.provider), asset.symbol]);
            return (
              <EarnStrategyRecordRow
                asset={asset}
                detail={
                  <>
                    <span className="@2xl:hidden" title={wallet}>
                      {wallet}
                    </span>
                    <span className="hidden @2xl:inline" title={detail}>
                      {detail}
                    </span>
                  </>
                }
                identityClassName={cn(PAYMENTS_TABLE_CELL, HOLDINGS_POSITION_COLUMNS.position)}
                key={position.id}
                name={positionDisplayName(position)}
                strategyId={recordStrategyId}
              >
                <HoldingsPositionBalanceCell
                  positionId={position.id}
                  balance={awaitsPayoutAmount(position) ? undefined : balance.value}
                  tokenMint={position.tokenMint}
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
                  <DashboardIdentity
                    target={{ kind: "wallet", id: position.custodyWalletId }}
                    copyAddress={walletById.get(position.custodyWalletId)?.publicKey}
                  >
                    {wallet}
                  </DashboardIdentity>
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
                      cancellable={cancellableWithdrawal(position.id, operations)}
                      exitPending={exitPending}
                      onToggleExit={(exit) => onToggleExit({ ...exit, table, position })}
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
  unrecordedShareMints,
  ...rows
}: HoldingsPositionRows & {
  /** An exit opened in place on one of its rows, drawn under the table. */
  exitSection: ReactNode;
  failed: boolean;
  isLoading: boolean;
  positions: readonly EarnCustodyPosition[];
  unrecordedShareMints: ReadonlySet<string> | undefined;
}) {
  const t = useTranslations();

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
        <ListEmptyState message={t("DashboardMarkets.treasury.vaultPositionsEmptyTitle")} />
      );
  } else {
    body = <HoldingsPositionsTable {...rows} positions={positions} table="positions" />;
  }

  return (
    <RecordBlock title={t("DashboardMarkets.treasury.vaultPositionsTitle")}>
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
  positions: readonly EarnCustodyPosition[];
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
 * The positions each list shows, newest first as the API orders them: an open one, one waiting on
 * its first shares from a deposit, or one whose balance is still syncing, under No longer offered
 * when its strategy left the shelf (`offShelfPositionIds`), otherwise under Active positions.
 */
function partitionListedPositions(
  positions: readonly EarnCustodyPosition[] | undefined,
  balanceOf: (position: EarnCustodyPosition) => HoldingsPositionBalance,
  offShelfPositionIds: ReadonlySet<string> | undefined,
  inFlight: ReadonlyMap<string, EarnMovement>
) {
  const active: EarnCustodyPosition[] = [];
  const retired: EarnCustodyPosition[] = [];
  for (const position of positions ?? []) {
    const depositing =
      position.closedAt === null && inFlight.get(position.id)?.kind === "earn.deposit";
    if (!isOpenVaultPosition(position) && !depositing && !balanceOf(position).syncing) continue;
    (offShelfPositionIds?.has(position.id) ? retired : active).push(position);
  }
  return { active, retired };
}

/**
 * The one exit open in place on Strategies, for rows with no record page. A row's verb toggles
 * its own, and closing hands focus back to it.
 */
function useHoldingsOpenExit(
  listed: ReturnType<typeof partitionListedPositions>,
  operations: readonly Operation[] | undefined,
  ready: boolean
) {
  const [open, setOpen] = useState<HoldingsOpenExit | null>(null);
  const canWrite = useCanWrite();
  const cancel = useDashboardSearchParam(EARN_ACTION_PARAMS.cancel);
  const positionId = useDashboardSearchParam(EARN_POSITION_PARAM);

  // The URL opens a section once, after both reads answer. Keep that request
  // selected when the feed refreshes or the link leaves the URL.
  useEffect(() => {
    if (!ready || (cancel === null && positionId === null)) return;
    if (cancel !== null) {
      const withdrawal = operations?.find((item) => item.id === cancel);
      if (canWrite && withdrawal && canCancelWithdrawal(withdrawal)) {
        const exit = linkedCancellation(listed, withdrawal);
        if (exit) setOpen(exit);
      }
    } else if (positionId !== null) {
      const balance = document.getElementById(balanceId(positionId));
      if (!balance) return;
      balance.focus({ preventScroll: true });
      balance.scrollIntoView?.({ block: "center" });
    }
    replaceDashboardSearchParams({
      [EARN_ACTION_PARAMS.cancel]: null,
      [EARN_POSITION_PARAM]: null,
    });
  }, [ready, cancel, positionId, listed, operations, canWrite]);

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

function balanceId(positionId: string): string {
  return `earn-balance-${positionId}`;
}

/** Match the selected request even when its strategy has left the shelf. */
function linkedCancellation(
  listed: ReturnType<typeof partitionListedPositions>,
  withdrawal: Operation
): HoldingsOpenExit | undefined {
  const matches = (position: EarnCustodyPosition) => isWithdrawalPosition(withdrawal, position.id);
  const retired = listed.retired.find(matches);
  const position = retired ?? listed.active.find(matches);
  if (!position) return undefined;
  return {
    source: "cancel",
    table: retired ? "retired-positions" : "positions",
    position,
    withdrawal,
  };
}

interface EarnHoldingsWorkspaceContentProps
  extends Pick<HoldingsStrategiesProps, "environment" | "providerAccess" | "strategies"> {
  allocation: HoldingsAllocation;
  balanceOf: (position: EarnCustodyPosition) => HoldingsPositionBalance;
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
  positions: readonly EarnCustodyPosition[] | undefined;
  positionsFailed: boolean;
  /**
   * Until the positions and the project's own shelf both read: the shelf decides which list an
   * open position belongs in, so one it no longer offers never shows under Active positions first.
   */
  positionsLoading: boolean;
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
  strategies,
  summaryLoading,
  wallets,
}: EarnHoldingsWorkspaceContentProps) {
  const walletById = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const inFlight = useMemo(
    () =>
      earnInFlightMovementByPosition(operations, earnTopUpPosition(positions ?? [], strategies)),
    [operations, positions, strategies]
  );
  const listed = useMemo(
    () => partitionListedPositions(positions, balanceOf, allocation.offShelfPositionIds, inFlight),
    [allocation.offShelfPositionIds, balanceOf, inFlight, positions]
  );
  const [exitPending, setExitPending] = useState(false);
  const exits = useHoldingsOpenExit(
    listed,
    operations,
    !positionsLoading && positions !== undefined && operations !== undefined && !exitPending
  );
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
    operations,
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
            key={
              exits.open.source === "cancel" ? exits.open.withdrawal.id : exitToggleId(exits.open)
            }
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
    return (position: EarnCustodyPosition) =>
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
        unrecordedShareMints={allocation.unrecordedShareMints}
      />
      <HoldingsStrategies
        devnetFailed={devnetCatalogueFailed}
        devnetLoading={devnetCatalogueLoading}
        environment={environment}
        failed={catalogueFailed}
        holdingsLoading={summaryLoading}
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
