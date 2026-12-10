"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@sdp/ui/dropdown-menu";
import { InfoHint } from "@sdp/ui/info-hint";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { ArrowUpRightIcon, ChevronDownIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useMemo, useState } from "react";
import { isPositiveDecimal } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import {
  type EarnProviderAccess,
  type EarnVaultDepositAvailability,
  earnVaultDepositAvailability,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import {
  EARN_DEPOSIT_AVAILABILITY_HINTS,
  earnDepositAvailabilityLabel,
  earnProviderLabel,
  formatIntentAmount,
  formatProviderApy,
  formatShareAmount,
  formatTickerAmount,
  netReturnReading,
  shortenMarketAddress,
  tokenSymbol,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  type EarnFundingWallet,
  walletDisplayName,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import {
  EarnHoldingsDialogs,
  useEarnDialogUpdates,
  useEarnHoldingsDialogState,
  useEarnWithdrawalRecovery,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-holdings-dialog";
import { movementTokenAmount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import { useEarnNeedsYouItems } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you-block";
import { BalanceRefreshing } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import { earnStrategyAsset } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import type { EarnVaultParRedemptionSource } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import { earnWithdrawalPositionIds } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-withdrawal-recovery";
import { isOpenVaultPosition } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-allocation";
import {
  HOLDINGS_AVAILABILITY_LABELS,
  type HoldingsStrategy,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import { useHoldingsCatalogueShelves } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/use-holdings-catalogue-shelves";
import { useHoldingsSummary } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/use-holdings-summary";
import { HEADER_ACTION_SIZE_CLASS, HeaderActionSkeleton } from "@/components/dashboard-header";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import {
  RecordBlock,
  RecordFact,
  RecordFactGrid,
  RecordStack,
  StateBand,
  type StateBandTone,
} from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
import { useCanWrite, useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { mergeOperations, useEarnOperations } from "@/lib/earn-operations";
import { EARN_STRATEGY_PARAM, earnTabHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  findRecordStrategy,
  type RecordAmount,
  type RecordFigure,
  type StrategyRecordFacts,
  type StrategyRecordHoldings,
  type StrategyRecordPosition,
  type StrategyRecordReads,
  type StrategyRecordRequest,
  type StrategyRecordRequestState,
  type StrategyRecordState,
  strategyRecordFacts,
  strategyRecordHoldings,
  strategyRecordIncoming,
  strategyRecordLastTransaction,
  strategyRecordPositions,
  strategyRecordRequests,
  strategyRecordState,
  strategyRecordWithdrawals,
} from "./strategy-record";
import { StrategyRecordDetails } from "./strategy-record-details";
import { StrategyRecordQuestions } from "./strategy-record-questions";
import {
  StrategyRecordBandSkeleton,
  StrategyRecordPositionSkeleton,
  StrategyRecordSkeletonContent,
} from "./strategy-record-skeleton";

type Translate = ReturnType<typeof useTranslations>;

/** A missing strategy's title mark: the size the route holds for it, still, since none loads. */
const MISSING_MARK = <span aria-hidden="true" className="size-8 rounded-full bg-fill-subtle" />;

/**
 * The action-sized space the route holds for a writer (`actionPlaceholder`), kept where the page
 * offers no action, so a phone's header keeps the row the actions would take.
 */
const NO_ACTIONS_SPACE = (
  <div aria-hidden="true" className="invisible">
    <HeaderActionSkeleton />
  </div>
);

/** The title of a record that names no strategy: the route's word, mark and action space. */
function StrategyRecordMissingTitle() {
  const t = useTranslations();
  const canWrite = useCanWrite();
  return (
    <DashboardPageTitle
      actions={canWrite ? NO_ACTIONS_SPACE : undefined}
      mark={MISSING_MARK}
      title={t("DashboardMarkets.strategyRecord.title")}
    />
  );
}

/**
 * One Earn strategy's record page: where it stands, what the project holds in it, its details
 * and the questions a depositor asks, with the deposit and withdrawal dialogs Strategies opens.
 * Every read is the one Strategies makes (`useHoldingsSummary`, the shelves and the operations
 * feed), so moving between the two reads nothing again.
 *
 * @param props.strategyId - The strategy the URL names.
 * @param props.canImportFireblocks - Whether the deposit dialog offers Import wallets from
 *   Fireblocks, which shows only where that connection page opens.
 * @param props.providerAccess - Which providers this deployment can deposit into, or null when
 *   it could not be read.
 */
export function EarnStrategyRecord({
  canImportFireblocks,
  providerAccess,
  strategyId,
}: {
  canImportFireblocks: boolean;
  providerAccess: EarnProviderAccess | null;
  strategyId: string;
}) {
  const t = useTranslations();
  const { sdpEnvironment } = useDashboardWorkspace();
  const summary = useHoldingsSummary();
  const { balances, refreshSettledHoldings, shelf } = summary;
  const shelves = useHoldingsCatalogueShelves(sdpEnvironment, shelf);
  const { ended, error: feedError, operations } = useEarnOperations();
  const { dialog, closeDialog, openDeposit, openReview, openVaultExit, openWithdrawalRecovery } =
    useEarnHoldingsDialogState();
  const onDialogUpdated = useEarnDialogUpdates(refreshSettledHoldings);
  const withdrawalRecovery = useEarnWithdrawalRecovery(balances.positions, openWithdrawalRecovery);
  const lookup = findRecordStrategy(strategyId, {
    strategies: shelves.lastReadStrategies,
    loading: shelves.catalogueLoading,
    failed: Boolean(
      shelves.catalogueError || shelves.mainnetCatalogueError || shelves.devnetCatalogueError
    ),
  });
  const retry = async () => {
    await Promise.allSettled([
      shelf.refresh(),
      shelves.catalogueCluster === undefined ? undefined : shelves.refreshCatalogue(),
    ]);
  };

  let body: ReactNode;
  switch (lookup.kind) {
    case "loading":
      body = <StrategyRecordSkeletonContent />;
      break;
    case "failed":
      body = (
        <>
          <StrategyRecordMissingTitle />
          <ListEmptyState
            message={t("DashboardMarkets.strategyRecord.loadFailedTitle")}
            description={t("DashboardMarkets.strategyRecord.loadFailedBody")}
            action={<RecordRetryButton onRetry={retry} />}
          />
        </>
      );
      break;
    case "not_found":
      body = <StrategyRecordNotFound />;
      break;
    case "found":
      body = (
        <StrategyRecordBody
          ended={ended}
          feedPending={operations === undefined && feedError === undefined}
          onDeposit={openDeposit}
          onRecover={openWithdrawalRecovery}
          onReview={openReview}
          onWithdraw={openVaultExit}
          operations={operations}
          providerAccess={providerAccess}
          strategy={lookup.strategy}
          summary={summary}
        />
      );
      break;
    default: {
      const exhaustive: never = lookup;
      throw new Error(`Unhandled strategy lookup: ${JSON.stringify(exhaustive)}`);
    }
  }

  return (
    <DashboardWorkspaceOverviewPanel
      aria-busy={lookup.kind === "loading" ? "true" : undefined}
      data-strategy-record={lookup.kind}
    >
      {body}
      <EarnHoldingsDialogs
        canImportFireblocks={canImportFireblocks}
        dialog={dialog}
        onClose={closeDialog}
        onRecover={openWithdrawalRecovery}
        onUpdated={onDialogUpdated}
        operations={operations}
        positions={balances.positions}
        strategies={shelves.lastReadStrategies}
        withdrawalRecovery={withdrawalRecovery}
      />
    </DashboardWorkspaceOverviewPanel>
  );
}

/** Try again: re-reads what failed, spinning in place while it reads. */
function RecordRetryButton({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const t = useTranslations();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };
  return (
    <Button
      loading={retrying}
      onClick={() => void retry()}
      size="sm"
      type="button"
      variant="outline"
    >
      {t("DashboardMarkets.strategyRecord.retry")}
    </Button>
  );
}

function StrategyRecordNotFound() {
  const t = useTranslations();
  const href = useProjectHref();
  return (
    <>
      <StrategyRecordMissingTitle />
      <ListEmptyState
        message={t("DashboardMarkets.strategyRecord.notFoundTitle")}
        description={t("DashboardMarkets.strategyRecord.notFoundBody")}
        action={
          <Button asChild size="sm" variant="outline">
            <Link href={href(earnTabHref("strategies"))}>
              {t("DashboardMarkets.strategyRecord.backToEarn")}
            </Link>
          </Button>
        }
      />
    </>
  );
}

type HoldingsSummary = ReturnType<typeof useHoldingsSummary>;

/** One way out of the strategy: a position's shares, or the par intermediate it holds. */
interface StrategyRecordExit {
  readonly key: string;
  readonly position: EarnVaultPosition;
  readonly parSource: EarnVaultParRedemptionSource;
}

/**
 * The exits the project's open positions in the strategy offer, as Strategies' rows do: the
 * shares unless a read proves there are none, and a redeemable par intermediate. Never gated on
 * deposits, the shelf or the environment: money out beats money off (ADR 0002).
 */
function strategyRecordExits(positions: readonly EarnVaultPosition[]): StrategyRecordExit[] {
  return positions.filter(isOpenVaultPosition).flatMap((position) => {
    const exits: StrategyRecordExit[] = [];
    const redeemable = position.parIntermediate?.withdrawableAmount;
    if (redeemable !== undefined && isPositiveDecimal(redeemable)) {
      exits.push({ key: `${position.id}:intermediate`, position, parSource: "intermediate" });
    }
    if (position.shares === undefined || !isEarnVaultHoldingEmpty({ shares: position.shares })) {
      exits.push({ key: `${position.id}:shares`, position, parSource: "shares" });
    }
    return exits;
  });
}

/** A custody wallet's name: its label, else its shortened address, else a plain stand-in. */
function recordWalletName(
  walletId: string,
  walletById: ReadonlyMap<string, EarnFundingWallet>,
  t: Translate
): string {
  const wallet = walletById.get(walletId);
  return wallet === undefined
    ? t("DashboardMarkets.treasury.unnamedWallet")
    : walletDisplayName(wallet, shortenMarketAddress(wallet.publicKey));
}

/** The deposit verdict: Strategies' rule, with a Sandbox project's Mainnet preview view-only. */
function recordDepositAvailability(
  strategy: HoldingsStrategy,
  environment: ReturnType<typeof useDashboardWorkspace>["sdpEnvironment"],
  providerAccess: EarnProviderAccess | null
): EarnVaultDepositAvailability {
  if (environment === "sandbox" && strategy.hostCluster === "mainnet-beta") {
    return "cluster_unavailable";
  }
  return earnVaultDepositAvailability(strategy, environment, providerAccess);
}

type EarnOperationsFeed = ReturnType<typeof useEarnOperations>;

/**
 * What a request's Get shares back does: opens the dialog that answers it, or holds the
 * button's place while the positions read names the position it returns shares to.
 */
type SharesBack =
  | { readonly kind: "offered"; readonly onPress: () => void }
  | { readonly kind: "pending" };

const SHARES_BACK_PENDING = { kind: "pending" } as const satisfies SharesBack;

/**
 * The reads the record's holdings come from, all Strategies' own. The witness of unrecorded
 * shares is unavailable while a read it needs is in flight, so "holds nothing" waits for it
 * rather than claiming an absence.
 */
function strategyRecordReads(
  { allocation, balances, movingStrategyKeys, settlingStrategyKeys, shelf }: HoldingsSummary,
  operations: EarnOperationsFeed["operations"],
  feedPending: boolean
): StrategyRecordReads {
  const witnessPending =
    allocation.unrecordedShareMints === undefined &&
    !balances.walletsError &&
    !balances.positionsError &&
    !shelf.error &&
    (balances.walletsLoading || balances.positionsLoading || shelf.strategies === undefined);
  return {
    positions: balances.positions,
    positionsError: Boolean(balances.positionsError),
    summary: balances.positionSummary,
    lastCertifiedSummary: balances.lastCertifiedPositionSummary,
    movingStrategyKeys,
    settlingStrategyKeys,
    unrecordedShareMints: allocation.unrecordedShareMints,
    witnessPending,
    refreshing: balances.balancesRefreshing,
    operations,
    feedPending,
  };
}

/** Details' Funded from: the one wallet the holding is in, and since when; none with several. */
function recordFundedFrom(
  holdings: StrategyRecordHoldings,
  walletById: ReadonlyMap<string, EarnFundingWallet>,
  t: Translate
): { wallet: string; since: string | undefined } | undefined {
  if (holdings.kind !== "held" || holdings.position.wallets.length !== 1) return undefined;
  const [only] = holdings.position.wallets;
  return { wallet: recordWalletName(only.walletId, walletById, t), since: only.since };
}

function StrategyRecordBody({
  ended,
  feedPending,
  onDeposit,
  onRecover,
  onReview,
  onWithdraw,
  operations,
  providerAccess,
  strategy,
  summary,
}: {
  ended: EarnOperationsFeed["ended"];
  /** Whether the shared feed has yet to answer: no read and no error. */
  feedPending: boolean;
  onDeposit: (strategy: HoldingsStrategy) => void;
  /** Opens the withdrawal that returns a position's set-aside shares (`openWithdrawalRecovery`). */
  onRecover: (position: EarnVaultPosition) => void;
  onReview: (operation: Operation) => void;
  onWithdraw: (position: EarnVaultPosition, parSource?: EarnVaultParRedemptionSource) => void;
  operations: EarnOperationsFeed["operations"];
  providerAccess: EarnProviderAccess | null;
  strategy: HoldingsStrategy;
  summary: HoldingsSummary;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  const canWrite = useCanWrite();
  const { sdpEnvironment } = useDashboardWorkspace();
  const { balances, shelf } = summary;
  const { positions, positionsError, wallets } = balances;
  const holdings = strategyRecordHoldings(
    strategy,
    strategyRecordReads(summary, operations, feedPending)
  );
  const strategyPositions = useMemo(
    () => strategyRecordPositions(strategy, positions),
    [positions, strategy]
  );
  const exits = useMemo(() => strategyRecordExits(strategyPositions), [strategyPositions]);
  const positionIds = new Set(strategyPositions.map(({ id }) => id));
  const withdrawals = strategyRecordWithdrawals(operations, strategy, positionIds);
  // A movement that ended may have left the feed's newest page, and the feed keeps it (`ended`),
  // so a returned request and the last transaction stay on the record.
  const knownOperations = useMemo(
    () => (operations === undefined ? undefined : mergeOperations(operations, ended ?? [])),
    [ended, operations]
  );
  const requests = useMemo(
    () => strategyRecordRequests(knownOperations, strategy, strategyPositions),
    [knownOperations, strategy, strategyPositions]
  );
  // Get shares back answers a route choice already waiting on the position (one Needs action
  // names), else opens the recovery's withdrawal, whose preparation offers the recovery route.
  // A member who cannot write gets neither.
  const needsYou = useEarnNeedsYouItems(operations);
  const routeChoices = useMemo(() => {
    const byPosition = new Map<string, Operation>();
    for (const { operation, reason } of needsYou) {
      if (reason !== "choose_route") continue;
      for (const id of earnWithdrawalPositionIds(operation)) byPosition.set(id, operation);
    }
    return byPosition;
  }, [needsYou]);
  const sharesBack = (request: StrategyRecordRequest): SharesBack | undefined => {
    if (!canWrite || request.state !== "ready") return undefined;
    // The feed can answer before positions do; the button's place is held meanwhile, so the
    // row keeps its height when it lands.
    if (positions === undefined && !positionsError) return SHARES_BACK_PENDING;
    if (request.positionId === undefined) return undefined;
    const choice = routeChoices.get(request.positionId);
    if (choice !== undefined) return { kind: "offered", onPress: () => onReview(choice) };
    const position = strategyPositions.find(({ id }) => id === request.positionId);
    return position === undefined
      ? undefined
      : { kind: "offered", onPress: () => onRecover(position) };
  };
  const availability = recordDepositAvailability(strategy, sdpEnvironment, providerAccess);
  const state = strategyRecordState(availability, holdings, withdrawals);
  const incoming = strategyRecordIncoming(operations, strategy);
  const lastTransaction = strategyRecordLastTransaction(knownOperations, strategy, positionIds);
  const facts = strategyRecordFacts(strategy);
  const asset = earnStrategyAsset(strategy);
  const walletById = useMemo(
    () => new Map((wallets ?? []).map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const withdrawing = state.kind === "withdrawing";
  // On the project's own shelf, Embed can offer it to customers; a preview row cannot.
  const onOwnShelf = shelf.strategies?.some(({ id }) => id === strategy.id) ?? false;

  const mark = useMemo(
    () => <TokenMark mint={asset?.mint} size="md" symbol={asset?.symbol} />,
    [asset?.mint, asset?.symbol]
  );
  const holdingsLoading = holdings.kind === "loading";
  const actions = useMemo(() => {
    if (!canWrite) return undefined;
    // Closed to deposits, the actions wait on the holdings for a way out; a phone gives them a
    // row of their own, so a block holds it meanwhile.
    if (availability !== "available" && holdingsLoading) return <HeaderActionSkeleton />;
    return (
      <StrategyRecordActions
        canDeposit={availability === "available"}
        closedReason={
          availability === "available"
            ? undefined
            : {
                label: earnDepositAvailabilityLabel(
                  availability,
                  HOLDINGS_AVAILABILITY_LABELS,
                  strategy,
                  t
                ),
                hint: earnDepositAvailabilityLabel(
                  availability,
                  EARN_DEPOSIT_AVAILABILITY_HINTS,
                  strategy,
                  t
                ),
              }
        }
        exits={exits}
        onDeposit={() => onDeposit(strategy)}
        onWithdraw={onWithdraw}
        walletName={(walletId) => recordWalletName(walletId, walletById, t)}
        withdrawing={withdrawing}
      />
    );
  }, [
    availability,
    canWrite,
    exits,
    holdingsLoading,
    onDeposit,
    onWithdraw,
    strategy,
    t,
    walletById,
    withdrawing,
  ]);

  return (
    <>
      <DashboardPageTitle actions={actions} mark={mark} title={strategy.name} />
      <div className="-mt-1" data-strategy-record-body>
        <RecordStack>
          <StrategyRecordBand
            feedPending={feedPending}
            holdings={holdings}
            state={state}
            strategy={strategy}
          />
          <StrategyRecordHoldingsBlock
            apy={facts.apy}
            holdings={holdings}
            onRetry={summary.retryFailedReads}
            strategy={strategy}
          />
          {requests.length > 0 ? (
            <StrategyRecordRequests
              requests={requests}
              sharesBack={sharesBack}
              strategy={strategy}
              walletName={(walletId) => recordWalletName(walletId, walletById, t)}
            />
          ) : null}
          {holdings.kind === "held" && holdings.position.wallets.length > 1 ? (
            <StrategyRecordWallets
              position={holdings.position}
              walletName={(walletId) => recordWalletName(walletId, walletById, t)}
            />
          ) : null}
          <StrategyRecordDetails
            facts={facts}
            fundedFrom={recordFundedFrom(holdings, walletById, t)}
            incoming={incoming.total}
            lastTransaction={lastTransaction}
            strategy={strategy}
          />
          <div className="flex flex-col gap-4">
            <StrategyRecordQuestions asset={asset} strategy={strategy} />
            {onOwnShelf ? (
              <Link
                className="inline-flex w-fit items-center gap-1 rounded-sm text-body font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong"
                href={href(earnTabHref("integration", { [EARN_STRATEGY_PARAM]: strategy.id }))}
              >
                {t("DashboardMarkets.strategyRecord.offerToCustomers")}
                <ArrowUpRightIcon aria-hidden="true" className="size-4" />
              </Link>
            ) : null}
          </div>
        </RecordStack>
      </div>
    </>
  );
}

/**
 * The record's header actions: Withdraw (Withdraw more while a withdrawal is under way) where
 * the project holds the strategy, Redeem where it holds a par intermediate, and Deposit while the
 * strategy takes deposits, else why it takes none. A verb with several wallets behind it asks
 * which one.
 */
function StrategyRecordActions({
  canDeposit,
  closedReason,
  exits,
  onDeposit,
  onWithdraw,
  walletName,
  withdrawing,
}: {
  canDeposit: boolean;
  /** Why the strategy takes no deposit: the band's word, and its sentence behind the (i). */
  closedReason: { label: string; hint: string } | undefined;
  exits: readonly StrategyRecordExit[];
  onDeposit: () => void;
  onWithdraw: (position: EarnVaultPosition, parSource?: EarnVaultParRedemptionSource) => void;
  walletName: (walletId: string) => string;
  withdrawing: boolean;
}) {
  const t = useTranslations();
  const redeem = exits.filter(({ parSource }) => parSource === "intermediate");
  const withdraw = exits.filter(({ parSource }) => parSource === "shares");
  // The header sets its action slot with no gap of its own.
  return (
    <div className="flex items-center gap-2">
      <StrategyRecordExitButton
        exits={redeem}
        label={t("DashboardMarkets.treasury.redeemIntermediate")}
        onWithdraw={onWithdraw}
        walletName={walletName}
      />
      <StrategyRecordExitButton
        exits={withdraw}
        label={t(
          withdrawing
            ? "DashboardMarkets.treasury.withdrawMore"
            : "DashboardMarkets.treasury.withdraw"
        )}
        onWithdraw={onWithdraw}
        walletName={walletName}
      />
      {canDeposit ? (
        <Button className={HEADER_ACTION_SIZE_CLASS} onClick={onDeposit} size="sm" type="button">
          {t("DashboardMarkets.treasury.deposit")}
        </Button>
      ) : closedReason ? (
        // A header action's height, so the slot the route held keeps its size on a phone.
        <span
          className="inline-flex min-h-[2.125rem] items-center gap-1.5 text-meta text-secondary max-md:min-h-[2.375rem]"
          data-strategy-record-closed
        >
          {closedReason.label}
          <InfoHint text={closedReason.hint} />
        </span>
      ) : null}
    </div>
  );
}

/** One exit verb: a button for one wallet, a menu of wallets for several, nothing for none. */
function StrategyRecordExitButton({
  exits,
  label,
  onWithdraw,
  walletName,
}: {
  exits: readonly StrategyRecordExit[];
  label: string;
  onWithdraw: (position: EarnVaultPosition, parSource?: EarnVaultParRedemptionSource) => void;
  walletName: (walletId: string) => string;
}) {
  const t = useTranslations();
  const [only] = exits;
  if (only === undefined) return null;
  if (exits.length === 1) {
    return (
      <Button
        className={HEADER_ACTION_SIZE_CLASS}
        onClick={() => onWithdraw(only.position, only.parSource)}
        size="sm"
        type="button"
        variant="outline"
      >
        {label}
      </Button>
    );
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          className={HEADER_ACTION_SIZE_CLASS}
          iconRight={<ChevronDownIcon aria-hidden="true" className="size-4" />}
          size="sm"
          type="button"
          variant="outline"
        >
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>{t("DashboardMarkets.strategyRecord.chooseWallet")}</DropdownMenuLabel>
        {exits.map((exit) => (
          <DropdownMenuItem
            key={exit.key}
            onSelect={() => onWithdraw(exit.position, exit.parSource)}
          >
            {t("DashboardMarkets.strategyRecord.withdrawFrom", {
              wallet: walletName(exit.position.custodyWalletId),
            })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Amounts in one or more mints, each with its ticker, joined as one phrase. */
function formatRecordAmounts(amounts: readonly RecordAmount[], locale: string): string {
  return amounts.map(({ mint, value }) => formatTickerAmount(value, mint, locale)).join(", ");
}

const BAND_TONES = {
  withdrawing: "info",
  active: "ok",
  open: "ok",
  closed: "warn",
} as const satisfies Record<StrategyRecordState["kind"], StateBandTone>;

/** The band's state word and the line under it. */
function bandCopy(
  state: StrategyRecordState,
  holdings: StrategyRecordHoldings,
  strategy: HoldingsStrategy,
  symbol: string | undefined,
  locale: string,
  t: Translate
): { word: string; body: string | undefined } {
  switch (state.kind) {
    case "withdrawing": {
      const word = t("DashboardMarkets.strategyRecord.stateWithdrawing");
      if (state.amount) {
        const amount = formatRecordAmounts([state.amount], locale);
        return {
          word,
          body:
            state.count === 1
              ? t("DashboardMarkets.strategyRecord.stateWithdrawingAmount", { amount })
              : t("DashboardMarkets.strategyRecord.stateWithdrawingAmountRequests", {
                  amount,
                  count: state.count,
                }),
        };
      }
      return {
        word,
        body:
          state.count === 1
            ? t("DashboardMarkets.strategyRecord.stateWithdrawingOne")
            : t("DashboardMarkets.strategyRecord.stateWithdrawingMany", { count: state.count }),
      };
    }
    case "active":
      return {
        word: t("DashboardMarkets.strategyRecord.stateActive"),
        body: t("DashboardMarkets.strategyRecord.stateActiveBody"),
      };
    case "open": {
      const word = t("DashboardMarkets.strategyRecord.stateOpen");
      if (holdings.kind === "none" && holdings.withdrewAll) {
        return { word, body: t("DashboardMarkets.strategyRecord.stateReopenBody") };
      }
      // Deposit offers the strategy's own token only, so the band promises no swap.
      if (symbol === undefined) return { word, body: undefined };
      return { word, body: t("DashboardMarkets.strategyRecord.stateOpenBody", { symbol }) };
    }
    case "closed":
      return {
        word: earnDepositAvailabilityLabel(
          state.availability,
          HOLDINGS_AVAILABILITY_LABELS,
          strategy,
          t
        ),
        body: earnDepositAvailabilityLabel(
          state.availability,
          EARN_DEPOSIT_AVAILABILITY_HINTS,
          strategy,
          t
        ),
      };
    default: {
      const exhaustive: never = state;
      throw new Error(`Unhandled strategy record state: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** Where the strategy stands for the project: Withdrawing, Active, open, or why it is closed. */
function StrategyRecordBand({
  feedPending,
  holdings,
  state,
  strategy,
}: {
  feedPending: boolean;
  holdings: StrategyRecordHoldings;
  state: StrategyRecordState;
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  // Until the holdings read, the band cannot tell Active from open or closed, nor Withdrawing from
  // the rest until the feed answers, so it holds its place. A failed read states what the other
  // tells, and the deposit verdict holds either way.
  if (state.kind !== "withdrawing" && (holdings.kind === "loading" || feedPending)) {
    return <StrategyRecordBandSkeleton />;
  }
  const { word, body } = bandCopy(
    state,
    holdings,
    strategy,
    earnStrategyAsset(strategy)?.symbol,
    locale,
    t
  );
  return (
    <StateBand state={word} tone={BAND_TONES[state.kind]}>
      {body}
    </StateBand>
  );
}

const QUIET_FIGURE = "text-tertiary";

/** A figure the record cannot state, in the words that say why. */
function MissingFigure({
  figure,
  refreshingClassName = "h-3.5 w-20",
}: {
  figure: Exclude<RecordFigure<unknown>, { kind: "value" }>;
  refreshingClassName?: string;
}) {
  const t = useTranslations();
  switch (figure.kind) {
    case "pending":
      return <BalanceRefreshing className={refreshingClassName} />;
    case "unread":
      return (
        <span className={QUIET_FIGURE}>{t("DashboardMarkets.strategyRecord.couldNotRead")}</span>
      );
    case "settling":
      return (
        <span className={QUIET_FIGURE}>
          {t("DashboardMarkets.strategyRecord.waitingForSettlement")}
        </span>
      );
    case "unpublished":
      return (
        <span className={QUIET_FIGURE}>{t("DashboardMarkets.strategyRecord.notPublished")}</span>
      );
    default: {
      const exhaustive: never = figure;
      throw new Error(`Unhandled record figure: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** The provider-reported APY's provenance and observation time, as Strategies' rate hint reads. */
function useApyHint(strategy: HoldingsStrategy, observedAt: string | null): string {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const timestamp = formatDateTime(locale, timeZone, observedAt ?? undefined);
  const provenance = t("DashboardEarn.core.rateProviderReported", {
    provider: earnProviderLabel(strategy.rate?.source.provider ?? strategy.provider),
  });
  const observation = timestamp
    ? t("DashboardEarn.core.rateObserved", { timestamp })
    : t("DashboardEarn.core.rateObservationUnknown");
  return `${provenance} ${observation}`;
}

/** The APY fact, with its provenance behind the (i). */
function ApyFact({
  apy,
  strategy,
}: {
  apy: StrategyRecordFacts["apy"];
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const hint = useApyHint(strategy, apy.kind === "value" ? apy.value.observedAt : null);
  return (
    <RecordFact
      hint={apy.kind === "value" ? hint : undefined}
      label={t("DashboardMarkets.strategyRecord.apy")}
    >
      {apy.kind === "value" ? (
        <span className="tabular-nums">{formatProviderApy(apy.value.value, locale)}</span>
      ) : (
        <MissingFigure figure={apy} />
      )}
    </RecordFact>
  );
}

/**
 * A signed amount with its ticker: net principal turns negative once payouts exceed deposits,
 * and reads with a minus.
 */
function signedTickerAmount(value: string, mint: string, locale: string): string {
  const { loss, amount = value } = netReturnReading(value);
  const formatted = formatTickerAmount(amount, mint, locale);
  return loss ? `−${formatted}` : formatted;
}

/** A signed earned figure: a gain with its plus sign, a loss unsigned under "Lost". */
function earnedReading(value: string, mint: string, locale: string) {
  const { loss, amount = value } = netReturnReading(value);
  const formatted = formatTickerAmount(amount, mint, locale);
  return { loss, text: loss || !isPositiveDecimal(amount) ? formatted : `+${formatted}` };
}

const HERO_FIGURE = "flex h-11 items-center text-amount font-medium text-primary tabular-nums";

/** Why an amount reads no figure: a value with no mint to name it cannot be read. */
function mintlessFigure(
  figure: RecordFigure<string>
): Exclude<RecordFigure<string>, { kind: "value" }> {
  return figure.kind === "value" ? { kind: "unread" } : figure;
}

/** Position where the project holds the strategy, its skeleton while that reads, else the APY. */
function StrategyRecordHoldingsBlock({
  apy,
  holdings,
  onRetry,
  strategy,
}: {
  apy: StrategyRecordFacts["apy"];
  holdings: StrategyRecordHoldings;
  onRetry: () => Promise<unknown>;
  strategy: HoldingsStrategy;
}) {
  if (holdings.kind === "held") {
    return (
      <StrategyRecordPositionBlock apy={apy} position={holdings.position} strategy={strategy} />
    );
  }
  if (holdings.kind === "loading") return <StrategyRecordPositionSkeleton />;
  return (
    <StrategyRecordApyBlock
      apy={apy}
      failed={holdings.kind === "failed"}
      onRetry={onRetry}
      strategy={strategy}
    />
  );
}

/** The position's value in its mint, large, with the mint's ticker beside it. */
function PositionValueFigure({
  figure,
  mint,
}: {
  figure: RecordFigure<string>;
  mint: string | undefined;
}) {
  const locale = useLocale();
  if (figure.kind !== "value" || mint === undefined) {
    return (
      <div className="flex h-11 items-center text-quote">
        <MissingFigure figure={mintlessFigure(figure)} refreshingClassName="h-9 w-56 max-w-full" />
      </div>
    );
  }
  return (
    <p className={HERO_FIGURE}>
      {formatTickerAmount(figure.value, mint, locale, true)}
      <span className="ms-2 text-quote font-normal text-tertiary">{tokenSymbol(mint)}</span>
    </p>
  );
}

/** Earned to date with its plus sign, or under Lost when the position is down. */
function EarnedFact({ figure, mint }: { figure: RecordFigure<string>; mint: string | undefined }) {
  const t = useTranslations();
  const locale = useLocale();
  const earned =
    figure.kind === "value" && mint !== undefined
      ? earnedReading(figure.value, mint, locale)
      : undefined;
  return (
    <RecordFact
      label={t(
        earned?.loss
          ? "DashboardMarkets.strategyRecord.lost"
          : "DashboardMarkets.strategyRecord.earned"
      )}
    >
      {earned ? (
        <span className="tabular-nums">{earned.text}</span>
      ) : (
        <MissingFigure figure={mintlessFigure(figure)} />
      )}
    </RecordFact>
  );
}

/** Net principal in the position's mint, with a minus once payouts exceed deposits. */
function DepositedFact({
  figure,
  mint,
}: {
  figure: RecordFigure<string>;
  mint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  return (
    <RecordFact label={t("DashboardMarkets.strategyRecord.deposited")}>
      {figure.kind === "value" && mint !== undefined ? (
        <span className="tabular-nums">{signedTickerAmount(figure.value, mint, locale)}</span>
      ) : (
        <MissingFigure figure={mintlessFigure(figure)} />
      )}
    </RecordFact>
  );
}

/** What the project holds: the position's value, then earned, APY, deposited and shares. */
function StrategyRecordPositionBlock({
  apy,
  position,
  strategy,
}: {
  apy: StrategyRecordFacts["apy"];
  position: StrategyRecordPosition;
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const mint = position.tokenMint ?? earnStrategyAsset(strategy)?.mint;
  return (
    <RecordBlock quiet title={t("DashboardMarkets.strategyRecord.position")}>
      <div>
        <PositionValueFigure figure={position.value} mint={mint} />
        <div className="mt-4">
          <RecordFactGrid columns={4}>
            <EarnedFact figure={position.earned} mint={mint} />
            <ApyFact apy={apy} strategy={strategy} />
            <DepositedFact figure={position.deposited} mint={mint} />
            <RecordFact label={t("DashboardMarkets.strategyRecord.sharesHeld")}>
              {position.shares.kind === "value" ? (
                <span className="tabular-nums">
                  {formatShareAmount(position.shares.value, locale, t)}
                </span>
              ) : (
                <MissingFigure figure={position.shares} />
              )}
            </RecordFact>
          </RecordFactGrid>
        </div>
      </div>
    </RecordBlock>
  );
}

/**
 * The APY, alone, where the project holds nothing: the rate a deposit would earn. When the
 * holdings could not be read, it says so beside the rate, with Try again.
 */
function StrategyRecordApyBlock({
  apy,
  failed,
  onRetry,
  strategy,
}: {
  apy: StrategyRecordFacts["apy"];
  failed: boolean;
  onRetry: () => Promise<unknown>;
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const hint = useApyHint(strategy, apy.kind === "value" ? apy.value.observedAt : null);
  return (
    <RecordBlock
      hint={apy.kind === "value" ? hint : undefined}
      quiet
      title={t("DashboardMarkets.strategyRecord.apy")}
    >
      <div className="flex flex-col gap-2">
        {apy.kind === "value" ? (
          <p className={HERO_FIGURE}>{formatProviderApy(apy.value.value, locale)}</p>
        ) : (
          <div className="flex h-11 items-center text-quote">
            <MissingFigure figure={apy} refreshingClassName="h-9 w-32" />
          </div>
        )}
        {failed ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-body text-secondary">
              {t("DashboardMarkets.strategyRecord.positionUnreadBody")}
            </p>
            <RecordRetryButton onRetry={onRetry} />
          </div>
        ) : null}
      </div>
    </RecordBlock>
  );
}

/** Each wallet's part of the position, largest first, when more than one holds it. */
function StrategyRecordWallets({
  position,
  walletName,
}: {
  position: StrategyRecordPosition;
  walletName: (walletId: string) => string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const href = useProjectHref();
  const mint = position.tokenMint;
  return (
    <RecordBlock title={t("DashboardMarkets.strategyRecord.byWallet")}>
      <ul className="flex flex-col" data-strategy-record-wallets>
        {position.wallets.map((wallet) => {
          const since = wallet.since ? formatDate(locale, timeZone, wallet.since) : undefined;
          const clauses: string[] = [];
          if (wallet.earned !== undefined && mint !== undefined) {
            const { loss, text } = earnedReading(wallet.earned, mint, locale);
            if (loss) {
              clauses.push(
                since
                  ? t("DashboardMarkets.strategyRecord.walletLostSince", {
                      amount: text,
                      date: since,
                    })
                  : t("DashboardMarkets.strategyRecord.walletLostToDate", { amount: text })
              );
            } else {
              clauses.push(
                since
                  ? t("DashboardMarkets.strategyRecord.walletEarnedSince", {
                      amount: text,
                      date: since,
                    })
                  : t("DashboardMarkets.strategyRecord.walletEarnedToDate", { amount: text })
              );
            }
          }
          if (wallet.incoming.length > 0) {
            clauses.push(
              t("DashboardMarkets.strategyRecord.walletIncoming", {
                amount: formatRecordAmounts(wallet.incoming, locale),
              })
            );
          }
          return (
            <li
              className="flex flex-col gap-1 border-b border-border-subtle py-3 first:pt-0 last:border-b-0"
              key={wallet.walletId}
            >
              <span className="flex items-baseline justify-between gap-4 text-body text-primary">
                <Link
                  className="min-w-0 truncate rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong"
                  href={href(`/dashboard/wallets/${encodeURIComponent(wallet.walletId)}`)}
                >
                  {walletName(wallet.walletId)}
                </Link>
                <span className="shrink-0 tabular-nums">
                  {wallet.value.kind === "value" && mint !== undefined ? (
                    formatTickerAmount(wallet.value.value, mint, locale)
                  ) : (
                    <MissingFigure
                      figure={wallet.value.kind === "value" ? { kind: "unread" } : wallet.value}
                    />
                  )}
                </span>
              </span>
              {clauses.length > 0 ? (
                <span className="text-meta text-secondary tabular-nums">{clauses.join(" ")}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </RecordBlock>
  );
}

/** A request's amount: the token amount asked, with its ticker, else shares or everything. */
function requestAmount(operation: Operation, locale: string, t: Translate): string {
  const token = movementTokenAmount(operation);
  return token
    ? formatTickerAmount(token.value, token.mint, locale)
    : formatIntentAmount(operation.intent, locale, t);
}

const REQUEST_STATE_TONES = {
  ready: "attention",
  waiting: "progress",
  checking: "progress",
  returning: "progress",
  returned: "neutral",
} as const satisfies Record<StrategyRecordRequestState, StatusTone>;

const REQUEST_STATE_WORDS = {
  ready: "DashboardMarkets.strategyRecord.requestReady",
  waiting: "DashboardMarkets.strategyRecord.requestWaiting",
  checking: "DashboardMarkets.strategyRecord.requestChecking",
  returning: "DashboardMarkets.strategyRecord.requestReturning",
  returned: "DashboardMarkets.strategyRecord.requestReturned",
} as const satisfies Record<StrategyRecordRequestState, MessageKey>;

/**
 * The line under a request: who pays it and from when, or what became of its shares. Only a
 * row with Get shares back (or its place, while positions read) tells the reader to press it.
 */
function requestLine(
  state: StrategyRecordRequestState,
  values: { provider: string; wallet: string; date: string | undefined },
  offersSharesBack: boolean,
  t: Translate
): string {
  const { provider, wallet, date } = values;
  switch (state) {
    case "waiting":
      return date
        ? t("DashboardMarkets.strategyRecord.requestWaitingFromBody", { provider, wallet, date })
        : t("DashboardMarkets.strategyRecord.requestWaitingBody", { provider, wallet });
    case "ready":
      if (offersSharesBack) {
        return date
          ? t("DashboardMarkets.strategyRecord.requestReadyBody", { wallet, date })
          : t("DashboardMarkets.strategyRecord.requestReadyUndatedBody", { wallet });
      }
      return date
        ? t("DashboardMarkets.strategyRecord.requestReadyViewerBody", { wallet, date })
        : t("DashboardMarkets.strategyRecord.requestReadyViewerUndatedBody", { wallet });
    case "checking":
      return t("DashboardMarkets.strategyRecord.requestCheckingBody", { provider, wallet });
    case "returning":
      return t("DashboardMarkets.strategyRecord.requestReturningBody", { wallet });
    case "returned":
      return date
        ? t("DashboardMarkets.strategyRecord.requestReturnedBody", { wallet, date })
        : t("DashboardMarkets.strategyRecord.requestReturnedUndatedBody", { wallet });
    default: {
      const exhaustive: never = state;
      throw new Error(`Unhandled request state: ${String(exhaustive)}`);
    }
  }
}

/**
 * The provider withdrawal requests out of the project's holding, as the API reports each one
 * (`result.withdrawalRequest`): one whose payment window ended unpaid offers Get shares back to a
 * member who can write, one waiting on payment says from when, and one returning or returned says
 * where its shares went. A row opens nothing: Activity lists the same movements.
 */
function StrategyRecordRequests({
  requests,
  sharesBack,
  strategy,
  walletName,
}: {
  requests: readonly StrategyRecordRequest[];
  /** What Get shares back does for a request, undefined where it offers none. */
  sharesBack: (request: StrategyRecordRequest) => SharesBack | undefined;
  strategy: HoldingsStrategy;
  walletName: (walletId: string) => string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const provider = earnProviderLabel(strategy.provider);
  return (
    <RecordBlock title={t("DashboardMarkets.strategyRecord.withdrawalRequests")}>
      <ul className="flex flex-col" data-strategy-record-requests>
        {requests.map((request) => {
          const { operation, state, walletId } = request;
          const wallet =
            walletId === undefined
              ? t("DashboardMarkets.treasury.unnamedWallet")
              : walletName(walletId);
          const date = formatDate(locale, timeZone, request.date) ?? undefined;
          const getBack = sharesBack(request);
          return (
            <li
              className="grid gap-y-1 border-b border-border-subtle py-3 first:pt-0 last:border-b-0 @2xl:grid-cols-[minmax(0,1fr)_auto] @2xl:gap-x-6"
              data-request-state={state}
              key={operation.id}
            >
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-body text-primary tabular-nums @2xl:col-start-1">
                {requestAmount(operation, locale, t)}
                <StatusText className="text-meta" tone={REQUEST_STATE_TONES[state]}>
                  {t(REQUEST_STATE_WORDS[state])}
                </StatusText>
              </span>
              <span className="text-meta text-secondary tabular-nums @2xl:col-start-1">
                {requestLine(state, { provider, wallet, date }, getBack !== undefined, t)}
              </span>
              {getBack ? (
                <span className="mt-2 justify-self-start @2xl:col-start-2 @2xl:row-span-2 @2xl:row-start-1 @2xl:mt-0 @2xl:self-center @2xl:justify-self-end">
                  {getBack.kind === "offered" ? (
                    <Button onClick={getBack.onPress} size="sm" type="button" variant="outline">
                      {t("DashboardMarkets.strategyRecord.getSharesBack")}
                    </Button>
                  ) : (
                    <SkeletonBlock className="h-[var(--button-height-sm)] w-32 rounded-[var(--button-radius-sm)]" />
                  )}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </RecordBlock>
  );
}
