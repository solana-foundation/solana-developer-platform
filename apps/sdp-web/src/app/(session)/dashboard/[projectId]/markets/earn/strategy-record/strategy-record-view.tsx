"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import { LIVE_READ_LEDGER_MARGIN_MS } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { InfoHint } from "@sdp/ui/info-hint";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { ArrowUpRightIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import {
  EarnActionSectionSkeleton,
  EarnSectionReveal,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-action-section";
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
  formatPositionAmount,
  formatProviderApy,
  formatShareAmount,
  formatTickerAmount,
  netReturnReading,
  tokenSymbol,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  custodyWalletName,
  type EarnFundingWallet,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import { useEarnOperationUpdates } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-holdings-dialog";
import {
  LazyEarnDepositSection,
  LazyEarnWithdrawSection,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-lazy-sections";
import { formatMovementTickerAmount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import { earnRouteChoicesByPosition } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you";
import { BalanceRefreshing } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-blocks";
import { focusEarnSectionHeading } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-focus";
import {
  preloadEarnDepositSection,
  preloadEarnSectionsWhenIdle,
  preloadEarnWithdrawSection,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-preload";
import { earnStrategyAsset } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import { useEarnSubmissionsMoving } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-submissions";
import type { EarnVaultParRedemptionSource } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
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
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { mergeOperations, useEarnOperations } from "@/lib/earn-operations";
import { EARN_ACTION_PARAMS, EARN_STRATEGY_PARAM, earnTabHref } from "@/lib/earn-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useStepFade } from "@/lib/use-step-fade";
import {
  findRecordStrategy,
  type RecordAmount,
  type RecordFigure,
  type StrategyRecordFacts,
  type StrategyRecordHoldings,
  type StrategyRecordLookup,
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
 * and the questions a depositor asks. Deposit and withdraw open in place, under the state band,
 * never in a dialog. Every read is the one Strategies makes (`useHoldingsSummary`, the shelves
 * and the operations feed), so moving between the two reads nothing again. Until the strategy,
 * its holdings and the feed have all answered, the record shows one skeleton in one place, the
 * route's own, and then the whole record at once; later reads refresh it in place.
 *
 * @param props.strategyId - The strategy the URL names.
 * @param props.canImportFireblocks - Whether the deposit section offers Import wallets from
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
  const [shown, setShown] = useState(false);
  const summary = useHoldingsSummary();
  const { refreshSettledHoldings, shelf } = summary;
  const shelves = useHoldingsCatalogueShelves(sdpEnvironment, shelf);
  const { ended, error: feedError, operations } = useEarnOperations();
  const feedPending = operations === undefined && feedError === undefined;
  const onUpdated = useEarnOperationUpdates(refreshSettledHoldings);
  const lookup = useRecordLookup(strategyId, shelves);
  const retry = async () => {
    await Promise.allSettled([
      shelf.refresh(),
      shelves.catalogueCluster === undefined ? undefined : shelves.refreshCatalogue(),
    ]);
  };

  let body: ReactNode = null;
  let answered = true;
  switch (lookup.kind) {
    case "loading":
      answered = false;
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
    case "found": {
      const holdings = strategyRecordHoldings(
        lookup.strategy,
        strategyRecordReads(summary, operations, feedPending)
      );
      answered = holdings.kind !== "loading" && !feedPending;
      body = (
        <StrategyRecordBody
          canImportFireblocks={canImportFireblocks}
          ended={ended}
          feedPending={feedPending}
          holdings={holdings}
          onUpdated={onUpdated}
          operations={operations}
          providerAccess={providerAccess}
          ready={shown || answered}
          strategy={lookup.strategy}
          summary={summary}
        />
      );
      break;
    }
    default: {
      const exhaustive: never = lookup;
      throw new Error(`Unhandled strategy lookup: ${JSON.stringify(exhaustive)}`);
    }
  }

  // Once shown, the record stays: a later read that waits again refreshes the block it feeds.
  if (answered && !shown) setShown(true);
  const ready = answered || (shown && lookup.kind !== "loading");

  return (
    <DashboardWorkspaceOverviewPanel
      aria-busy={ready ? undefined : "true"}
      data-strategy-record={lookup.kind}
    >
      {body}
      {/* The second child in every case, so the route's skeleton holds one place until ready. */}
      {ready ? null : <StrategyRecordSkeletonContent />}
    </DashboardWorkspaceOverviewPanel>
  );
}

type CatalogueShelves = ReturnType<typeof useHoldingsCatalogueShelves>;

/**
 * The strategy the record shows, kept through a re-read. A shelf read again after it failed has
 * nothing to show while it reads, so the record keeps its last answer, failed or not found, with
 * Try again spinning, rather than going blank.
 *
 * @param strategyId - The strategy the URL names.
 * @param shelves - The shelves the project reads (`useHoldingsCatalogueShelves`).
 * @returns The lookup to show.
 */
function useRecordLookup(strategyId: string, shelves: CatalogueShelves): StrategyRecordLookup {
  const lookup = findRecordStrategy(strategyId, {
    strategies: shelves.lastReadStrategies,
    loading: shelves.catalogueLoading,
    failed: Boolean(
      shelves.catalogueError || shelves.mainnetCatalogueError || shelves.devnetCatalogueError
    ),
  });
  const [lastMissing, setLastMissing] = useState<"failed" | "not_found">();
  const missing = lookup.kind === "failed" || lookup.kind === "not_found" ? lookup.kind : undefined;
  if (lookup.kind !== "loading" && missing !== lastMissing) setLastMissing(missing);
  return lookup.kind === "loading" && lastMissing !== undefined ? { kind: lastMissing } : lookup;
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
  return custodyWalletName(walletId, walletById, t("DashboardMarkets.treasury.unnamedWallet"));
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
 * What a request's Get shares back does: opens the section that answers it, or holds the
 * button's place while the positions read names the position it returns shares to.
 */
type SharesBack =
  | { readonly kind: "offered"; readonly positionId: string; readonly onPress: () => void }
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

/** The inline action the record has open: a deposit, an exit, or Get shares back. */
type RecordSection =
  | { readonly kind: "deposit" }
  | {
      readonly kind: "withdraw";
      readonly source: EarnVaultParRedemptionSource;
      /** The position it opens on; its From offers every wallet holding the same exit. */
      readonly position: EarnVaultPosition;
    }
  | {
      readonly kind: "recover";
      readonly position: EarnVaultPosition;
      /** The route choice already waiting on the position (one Needs action names). */
      readonly adopt: Operation | undefined;
    };

/** A header verb: it opens its own section, and closes it pressed again. */
type RecordToggle = "deposit" | "withdraw" | "redeem";

/** The exit each header verb opens. */
const TOGGLE_SOURCES = {
  withdraw: "shares",
  redeem: "intermediate",
} as const satisfies Record<Exclude<RecordToggle, "deposit">, EarnVaultParRedemptionSource>;

/** The header verb a section answers to; Get shares back has none, since a request opens it. */
function sectionToggle(section: RecordSection | null): RecordToggle | undefined {
  switch (section?.kind) {
    case undefined:
    case "recover":
      return undefined;
    case "deposit":
      return "deposit";
    case "withdraw":
      return section.source === "intermediate" ? "redeem" : "withdraw";
    default: {
      const exhaustive: never = section;
      throw new Error(`Unhandled record section: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** What keys a section, so another verb, position or route choice opens it fresh. */
function sectionKey(section: RecordSection): string {
  switch (section.kind) {
    case "deposit":
      return "deposit";
    case "withdraw":
      return `withdraw:${section.source}:${section.position.id}`;
    case "recover":
      return `recover:${section.position.id}:${section.adopt?.id ?? ""}`;
    default: {
      const exhaustive: never = section;
      throw new Error(`Unhandled record section: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** The control that opened a section, which takes focus back when it closes. */
function sectionOpener(section: RecordSection): HTMLElement | undefined {
  const [attribute, value] =
    section.kind === "recover"
      ? ["data-earn-shares-back", section.position.id]
      : ["data-earn-action-toggle", sectionToggle(section)];
  return Array.from(document.querySelectorAll<HTMLElement>(`[${attribute}]`)).find(
    (element) => element.getAttribute(attribute) === value
  );
}

/**
 * The record's one open section, and what opens and closes it: a header verb toggles its own, and
 * closing a section hands focus back to the control that opened it.
 *
 * @param exits - The project's ways out of the strategy, for a verb to open on.
 * @returns The open section, and what opens, toggles and closes one.
 */
function useRecordSection(exits: readonly StrategyRecordExit[]) {
  const [section, setSection] = useState<RecordSection | null>(null);
  const close = useCallback(() => {
    if (section !== null) sectionOpener(section)?.focus();
    setSection(null);
  }, [section]);
  const toggle = useCallback(
    (verb: RecordToggle) => {
      if (sectionToggle(section) === verb) {
        setSection(null);
        return;
      }
      if (verb === "deposit") {
        setSection({ kind: "deposit" });
        return;
      }
      // A verb opens on the first wallet that holds its exit; the section's From changes it.
      const exit = exits.find(({ parSource }) => parSource === TOGGLE_SOURCES[verb]);
      if (exit !== undefined) {
        setSection({ kind: "withdraw", source: exit.parSource, position: exit.position });
      }
    },
    [exits, section]
  );
  return { section, open: setSection, close, toggle };
}

/**
 * Opens the section a link names, as Strategies links here: `?withdraw=` or `?redeem=` with a
 * position id, or `?deposit=1`. A position's link waits for the positions read; one this member
 * cannot act on (a viewer, a strategy closed to deposits, a position without that exit) opens
 * nothing. Either way the parameter leaves the URL, so a reload or Back opens nothing again.
 *
 * @returns Whether a link waits on its section, whose place the record holds meanwhile.
 */
function useRecordActionLink({
  canDeposit,
  canWrite,
  exits,
  open,
  positionsRead,
}: {
  canDeposit: boolean;
  canWrite: boolean;
  exits: readonly StrategyRecordExit[];
  open: (section: RecordSection) => void;
  /** Whether the positions read has answered, with positions or an error. */
  positionsRead: boolean;
}): boolean {
  const withdraw = useDashboardSearchParam(EARN_ACTION_PARAMS.withdraw);
  const redeem = useDashboardSearchParam(EARN_ACTION_PARAMS.redeem);
  const deposit = useDashboardSearchParam(EARN_ACTION_PARAMS.deposit);
  const positionId = withdraw ?? redeem;
  const linked = positionId !== null || deposit !== null;
  const ready = !canWrite || positionId === null || positionsRead;
  const resolve = useEffectEvent(() => {
    replaceDashboardSearchParams({
      [EARN_ACTION_PARAMS.withdraw]: null,
      [EARN_ACTION_PARAMS.redeem]: null,
      [EARN_ACTION_PARAMS.deposit]: null,
    });
    if (!canWrite) return;
    if (positionId === null) {
      if (canDeposit) open({ kind: "deposit" });
      return;
    }
    const source = withdraw === null ? "intermediate" : "shares";
    const exit = exits.find(
      (candidate) => candidate.position.id === positionId && candidate.parSource === source
    );
    if (exit !== undefined) open({ kind: "withdraw", source, position: exit.position });
  });
  useEffect(() => {
    // `open` sets the section state of the record calling this hook, which a link opens once the
    // positions read answers, then leaves the URL: no child state moves to a parent.
    // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent
    if (linked && ready) resolve();
  }, [linked, ready]);
  return canWrite && linked;
}

/**
 * What each request's Get shares back does: it answers the route choice already waiting on the
 * position (`earnRouteChoicesByPosition`), else prepares the recovery's withdrawal, whose answer
 * offers the recovery route; either opens in place. A member who cannot write gets neither.
 */
function useSharesBack({
  canWrite,
  open,
  operations,
  positionsRead,
  strategyPositions,
}: {
  canWrite: boolean;
  open: (section: RecordSection) => void;
  operations: EarnOperationsFeed["operations"];
  positionsRead: boolean;
  strategyPositions: readonly EarnVaultPosition[];
}) {
  const routeChoices = useMemo(() => earnRouteChoicesByPosition(operations ?? []), [operations]);
  return (request: StrategyRecordRequest): SharesBack | undefined => {
    if (!canWrite || request.state !== "ready") return undefined;
    // The feed can answer before positions do; the button's place is held meanwhile, so the
    // row keeps its height when it lands.
    if (!positionsRead) return SHARES_BACK_PENDING;
    const position = strategyPositions.find(({ id }) => id === request.positionId);
    if (position === undefined) return undefined;
    const adopt = routeChoices.get(position.id);
    return {
      kind: "offered",
      positionId: position.id,
      onPress: () => open({ kind: "recover", position, adopt }),
    };
  };
}

/** Why the strategy takes no deposit: the band's word, and its sentence behind the (i). */
function recordClosedReason(
  availability: EarnVaultDepositAvailability,
  strategy: HoldingsStrategy,
  t: Translate
): { label: string; hint: string } {
  return {
    label: earnDepositAvailabilityLabel(availability, HOLDINGS_AVAILABILITY_LABELS, strategy, t),
    hint: earnDepositAvailabilityLabel(availability, EARN_DEPOSIT_AVAILABILITY_HINTS, strategy, t),
  };
}

function StrategyRecordBody({
  canImportFireblocks,
  ended,
  feedPending,
  holdings,
  onUpdated,
  operations,
  providerAccess,
  ready,
  strategy,
  summary,
}: {
  canImportFireblocks: boolean;
  ended: EarnOperationsFeed["ended"];
  /** Whether the shared feed has yet to answer: no read and no error. */
  feedPending: boolean;
  /** What the project holds in the strategy (`strategyRecordHoldings`). */
  holdings: StrategyRecordHoldings;
  onUpdated: (operation: Operation) => void;
  operations: EarnOperationsFeed["operations"];
  providerAccess: EarnProviderAccess | null;
  /** Whether the record shows: until then it sets only its title, beside the route's skeleton. */
  ready: boolean;
  strategy: HoldingsStrategy;
  summary: HoldingsSummary;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  const canWrite = useCanWrite();
  const { sdpEnvironment } = useDashboardWorkspace();
  const { balances, shelf } = summary;
  const { positions, positionsError, wallets } = balances;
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
  const availability = recordDepositAvailability(strategy, sdpEnvironment, providerAccess);
  const canDeposit = availability === "available";
  const positionsRead = positions !== undefined || Boolean(positionsError);
  const { section, open, close, toggle } = useRecordSection(exits);
  // While the open section has a request in flight, nothing opens another or closes it.
  const [sectionPending, setSectionPending] = useState(false);
  const linkPending = useRecordActionLink({ canDeposit, canWrite, exits, open, positionsRead });
  const sharesBack = useSharesBack({
    canWrite,
    open,
    operations,
    positionsRead,
    strategyPositions,
  });
  const state = strategyRecordState(availability, holdings, withdrawals);
  const incoming = strategyRecordIncoming(operations, strategy);
  const lastTransaction = strategyRecordLastTransaction(knownOperations, strategy, positionIds);
  const facts = strategyRecordFacts(strategy);
  const asset = earnStrategyAsset(strategy);
  const walletById = useMemo(
    () => new Map((wallets ?? []).map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const walletName = useCallback(
    (walletId: string) => recordWalletName(walletId, walletById, t),
    [t, walletById]
  );
  const withdrawing = state.kind === "withdrawing";
  // On the project's own shelf, Embed can offer it to customers; a preview row cannot.
  const onOwnShelf = shelf.strategies?.some(({ id }) => id === strategy.id) ?? false;

  const mark = useMemo(
    () => <TokenMark mint={asset?.mint} size="md" symbol={asset?.symbol} />,
    [asset?.mint, asset?.symbol]
  );
  const holdingsLoading = holdings.kind === "loading";
  const openVerb = sectionToggle(section);
  const sectionOpen = section !== null;
  // A deposit or withdrawal this tab submitted, while SDP moves it: its verb spins.
  const {
    deposit: depositMoving,
    withdraw: withdrawMoving,
    redeem: redeemMoving,
  } = useEarnSubmissionsMoving(strategy.id, positionIds);
  const actions = useMemo(() => {
    if (!canWrite) return undefined;
    // The actions show with the record, and closed to deposits they wait on the holdings for a
    // way out; a phone gives them a row of their own, so the route's block holds it meanwhile.
    if (!ready || (!canDeposit && holdingsLoading)) return <HeaderActionSkeleton />;
    return (
      <StrategyRecordActions
        canDeposit={canDeposit}
        closedReason={canDeposit ? undefined : recordClosedReason(availability, strategy, t)}
        depositMoving={depositMoving}
        exits={exits}
        onToggle={toggle}
        open={openVerb}
        pending={sectionPending}
        sectionOpen={sectionOpen}
        withdrawing={withdrawing}
        redeemMoving={redeemMoving}
        withdrawMoving={withdrawMoving}
      />
    );
  }, [
    availability,
    canDeposit,
    canWrite,
    depositMoving,
    exits,
    holdingsLoading,
    openVerb,
    ready,
    sectionOpen,
    sectionPending,
    strategy,
    t,
    toggle,
    withdrawing,
    withdrawMoving,
    redeemMoving,
  ]);
  usePreloadSections(canWrite && ready);

  const title = <DashboardPageTitle actions={actions} mark={mark} title={strategy.name} />;
  if (!ready) return title;
  return (
    <>
      {title}
      <div className="-mt-1" data-strategy-record-body>
        <RecordStack>
          {/* The band and the section it opens over are one block, so the space between them
              opens and closes with the section. */}
          <div className="flex min-w-0 flex-col">
            <StrategyRecordBand
              feedPending={feedPending}
              holdings={holdings}
              state={state}
              strategy={strategy}
            />
            <EarnSectionReveal open={section !== null || linkPending}>
              <RecordSectionSlot
                canImportFireblocks={canImportFireblocks}
                exits={exits}
                onClose={close}
                onPendingChange={setSectionPending}
                onUpdated={onUpdated}
                operations={operations}
                section={section}
                strategy={strategy}
                walletName={walletName}
              />
            </EarnSectionReveal>
          </div>
          <StrategyRecordHoldingsBlock
            apy={facts.apy}
            holdings={holdings}
            onRetry={summary.retryFailedReads}
            strategy={strategy}
          />
          {requests.length > 0 ? (
            <StrategyRecordRequests
              pending={sectionPending}
              requests={requests}
              sharesBack={sharesBack}
              strategy={strategy}
              walletName={walletName}
            />
          ) : null}
          {holdings.kind === "held" && holdings.position.wallets.length > 1 ? (
            <StrategyRecordWallets position={holdings.position} walletName={walletName} />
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
 * Loads the sections' code once the record shows for a member who can act, so the first press
 * opens one at once.
 */
function usePreloadSections(enabled: boolean) {
  useEffect(() => (enabled ? preloadEarnSectionsWhenIdle() : undefined), [enabled]);
}

/**
 * The section's place under the band: the open section, or its footprint while a link that opens
 * one waits on the positions. Another section taking its place fades in, as a flow's next step
 * does, while the frame around it eases to its height.
 */
function RecordSectionSlot({
  section,
  ...props
}: Omit<Parameters<typeof RecordActionSection>[0], "section"> & {
  section: RecordSection | null;
}) {
  const key = section === null ? "pending" : sectionKey(section);
  const fadeRef = useStepFade<HTMLDivElement>(key);
  return (
    <div className="pt-8 md:pt-16" ref={fadeRef}>
      {section === null ? (
        <EarnActionSectionSkeleton />
      ) : (
        <RecordActionSection {...props} key={key} section={section} />
      )}
    </div>
  );
}

/**
 * The open section, under the band: the deposit, the withdrawal from the position it opened on
 * (any wallet holding the same exit can be picked under From), or Get shares back. Its heading
 * takes focus as it opens.
 */
function RecordActionSection({
  canImportFireblocks,
  exits,
  onClose,
  onPendingChange,
  onUpdated,
  operations,
  section,
  strategy,
  walletName,
}: {
  canImportFireblocks: boolean;
  exits: readonly StrategyRecordExit[];
  onClose: () => void;
  /** Told while the section has a request in flight. */
  onPendingChange: (pending: boolean) => void;
  onUpdated: (operation: Operation) => void;
  operations: EarnOperationsFeed["operations"];
  section: RecordSection;
  strategy: HoldingsStrategy;
  walletName: (walletId: string) => string;
}) {
  if (section.kind === "deposit") {
    return (
      <LazyEarnDepositSection
        canImportFireblocks={canImportFireblocks}
        headingRef={focusEarnSectionHeading}
        onClose={onClose}
        onPendingChange={onPendingChange}
        onUpdated={onUpdated}
        strategy={strategy}
      />
    );
  }
  const shared = {
    headingRef: focusEarnSectionHeading,
    onClose,
    onPendingChange,
    onUpdated,
    operations,
    strategy: {
      name: strategy.name,
      provider: strategy.provider,
      shareMint: strategy.shareMint,
      withdrawalSlippage: strategy.withdrawalSlippage,
    },
    walletName,
  };
  if (section.kind === "recover") {
    return (
      <LazyEarnWithdrawSection
        {...shared}
        initialPosition={section.position}
        positions={[section.position]}
        recover={{ adopt: section.adopt }}
        source="shares"
      />
    );
  }
  return (
    <LazyEarnWithdrawSection
      {...shared}
      initialPosition={section.position}
      positions={exits
        .filter(({ parSource }) => parSource === section.source)
        .map(({ position }) => position)}
      source={section.source}
    />
  );
}

/**
 * The record's header actions: Withdraw (Withdraw more while a withdrawal is under way) where
 * the project holds the strategy, Redeem where it holds a par intermediate, and Deposit while the
 * strategy takes deposits, else why it takes none. Each opens its section under the band and
 * closes it pressed again; Deposit steps back to an outline while any section is open. All wait
 * while the open section has a request in flight, and a verb spins while SDP moves the work this
 * tab submitted with it (the design's busy Depositing and Withdrawing; ours keeps its words).
 */
function StrategyRecordActions({
  canDeposit,
  closedReason,
  depositMoving,
  exits,
  onToggle,
  open,
  pending,
  sectionOpen,
  withdrawing,
  withdrawMoving,
  redeemMoving,
}: {
  canDeposit: boolean;
  /** Why the strategy takes no deposit: the band's word, and its sentence behind the (i). */
  closedReason: { label: string; hint: string } | undefined;
  /** SDP is moving a deposit this tab submitted into the strategy. */
  depositMoving: boolean;
  exits: readonly StrategyRecordExit[];
  onToggle: (verb: RecordToggle) => void;
  /** The verb whose section is open. */
  open: RecordToggle | undefined;
  /** The open section has a request in flight. */
  pending: boolean;
  /** Whether any section is open, Get shares back included. */
  sectionOpen: boolean;
  withdrawing: boolean;
  /** SDP is moving a withdrawal this tab submitted from one of the strategy's positions. */
  withdrawMoving: boolean;
  redeemMoving: boolean;
}) {
  const t = useTranslations();
  const redeems = exits.some(({ parSource }) => parSource === "intermediate");
  const withdraws = exits.some(({ parSource }) => parSource === "shares");
  const toggle = { onToggle, open, pending };
  // The header sets its action slot with no gap of its own.
  return (
    <div className="flex items-center gap-2">
      {redeems ? (
        <RecordToggleButton {...toggle} loading={redeemMoving} verb="redeem">
          {t("DashboardMarkets.treasury.redeemIntermediate")}
        </RecordToggleButton>
      ) : null}
      {withdraws ? (
        <RecordToggleButton {...toggle} loading={withdrawMoving} verb="withdraw">
          {t(
            withdrawing
              ? "DashboardMarkets.treasury.withdrawMore"
              : "DashboardMarkets.treasury.withdraw"
          )}
        </RecordToggleButton>
      ) : null}
      {canDeposit ? (
        <RecordToggleButton
          {...toggle}
          loading={depositMoving}
          primary={!sectionOpen}
          verb="deposit"
        >
          {t("DashboardMarkets.treasury.deposit")}
        </RecordToggleButton>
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

/** One header verb, pressed while its section is open. */
function RecordToggleButton({
  children,
  loading = false,
  onToggle,
  open,
  pending,
  primary = false,
  verb,
}: {
  children: ReactNode;
  /** SDP is moving the work this verb submitted. */
  loading?: boolean;
  onToggle: (verb: RecordToggle) => void;
  open: RecordToggle | undefined;
  /** The open section has a request in flight. */
  pending: boolean;
  /** The page's one filled action, while no section is open. */
  primary?: boolean;
  verb: RecordToggle;
}) {
  // Pointing at a verb loads its section's code, ahead of the press that opens it.
  const preload = verb === "deposit" ? preloadEarnDepositSection : preloadEarnWithdrawSection;
  return (
    <Button
      aria-pressed={open === verb}
      className={cn(HEADER_ACTION_SIZE_CLASS, "aria-pressed:bg-fill-subtle")}
      data-earn-action-toggle={verb}
      disabled={pending}
      loading={loading}
      onClick={() => onToggle(verb)}
      onFocus={preload}
      onPointerEnter={preload}
      size="sm"
      type="button"
      variant={primary ? "default" : "outline"}
    >
      {children}
    </Button>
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
  const formatted = formatPositionAmount(amount, mint, locale);
  return loss ? `−${formatted}` : formatted;
}

/** Wallet copy names a loss directly. The position shows its minus sign. */
function earnedReading(value: string, mint: string, locale: string) {
  const { loss, amount = value } = netReturnReading(value);
  const formatted = formatPositionAmount(amount, mint, locale);
  return { loss, text: loss || !isPositiveDecimal(amount) ? formatted : `+${formatted}` };
}

const HERO_FIGURE =
  "flex min-h-11 flex-wrap items-center gap-x-2 text-amount font-medium text-primary tabular-nums";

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
      {formatPositionAmount(figure.value, mint, locale, true)}
      <span className="text-quote font-normal text-tertiary">{tokenSymbol(mint)}</span>
    </p>
  );
}

/** Show a signed net change when the API confirms a negative return. */
function EarnedFact({
  position,
  mint,
}: {
  position: StrategyRecordPosition;
  mint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { earned: figure, deposited, value } = position;
  if (figure.kind === "pending" && deposited.kind === "value" && value.kind === "value") {
    return (
      <RecordFact
        label={t("DashboardMarkets.strategyRecord.earned")}
        hint={t("DashboardMarkets.strategyRecord.earnedUpdatingHint", {
          seconds: LIVE_READ_LEDGER_MARGIN_MS / 1_000,
        })}
      >
        <span className={QUIET_FIGURE} role="status">
          {t("DashboardMarkets.strategyRecord.earnedUpdating")}
        </span>
      </RecordFact>
    );
  }
  const earned =
    figure.kind === "value" && mint !== undefined
      ? earnedReading(figure.value, mint, locale)
      : undefined;
  return (
    <RecordFact
      hint={earned?.loss ? t("DashboardMarkets.overview.earnedCaption") : undefined}
      label={t(
        earned?.loss
          ? "DashboardMarkets.strategyRecord.netChange"
          : "DashboardMarkets.strategyRecord.earned"
      )}
    >
      {earned ? (
        <span className="tabular-nums">{earned.loss ? `−${earned.text}` : earned.text}</span>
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
            <EarnedFact position={position} mint={mint} />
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
                    formatPositionAmount(wallet.value.value, mint, locale)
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
  pending,
  requests,
  sharesBack,
  strategy,
  walletName,
}: {
  /** The open section has a request in flight, so Get shares back waits. */
  pending: boolean;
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
                {formatMovementTickerAmount(operation, locale, t)}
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
                    <Button
                      data-earn-shares-back={getBack.positionId}
                      disabled={pending}
                      onClick={getBack.onPress}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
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
