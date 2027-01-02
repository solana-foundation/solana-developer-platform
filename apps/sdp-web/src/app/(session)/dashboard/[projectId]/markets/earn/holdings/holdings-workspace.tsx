"use client";

import type { Operation } from "@sdp/types/operations";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useActivityScope } from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import type { EarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import {
  EarnMovementReviewDialog,
  useEarnOperationUpdates,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-holdings-dialog";
import { EarnMovements } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movements";
import {
  EarnNeedsYouBlock,
  useEarnNeedsYouItems,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you-block";
import {
  canReviewInTreasury,
  type EarnActivityLink,
  useEarnActivityLink,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/use-earn-activity-link";
import { useHeaderTabCount } from "@/components/dashboard-header-tabs";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { TabRowReadStamp } from "@/components/read-stamp";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { isEarnOperationTerminal, useEarnOperations } from "@/lib/earn-operations";
import type { EarnTabId } from "@/lib/earn-routes";
import { EarnHoldingsWorkspaceContent } from "./holdings-workspace-content";
import { useHoldingsCatalogueShelves } from "./use-holdings-catalogue-shelves";
import { useHoldingsSummary } from "./use-holdings-summary";

/** The Earn tabs this workspace draws: everything funded from the project's custody wallets. */
export type EarnHoldingsView = Extract<EarnTabId, "strategies" | "movements">;

/**
 * The movement under review in the workspace's one dialog, Activity's. A "View in Earn" link to
 * work still under way opens its review, once per link: a preparation, which Activity never
 * lists, is reached only that way.
 *
 * @param link - The link Activity is open on.
 * @returns The movement under review and what opens or closes it.
 */
function useEarnMovementReview(link: EarnActivityLink) {
  const scope = useActivityScope();
  const [reviewed, openReview] = useState<Operation | null>(null);
  const closeReview = useCallback(() => openReview(null), []);
  const [linkReviewed, setLinkReviewed] = useState<string | null>(null);
  if (
    link.movementId !== linkReviewed &&
    (link.movementId === null || link.operation !== undefined)
  ) {
    setLinkReviewed(link.movementId);
    if (
      link.operation !== undefined &&
      canReviewInTreasury(link.operation, scope) &&
      !isEarnOperationTerminal(link.operation)
    ) {
      openReview(link.operation);
    }
  }
  return { reviewed, openReview, closeReview };
}

/**
 * Earn's custody-wallet tabs over one set of reads. Switching between Strategies and Activity
 * keeps this workspace mounted, so its reads, an open dialog and the completion watch carry
 * across the switch; only the blocks drawn change. Deposit and withdraw live on each strategy's
 * record page, which Strategies' rows link to.
 *
 * @param props - The workspace props.
 * @param props.providerAccess - Which providers this deployment can deposit into, or null when
 *   it could not be read.
 * @param props.view - The tab to draw.
 * @returns The tab's blocks and any open review dialog.
 */
export function EarnHoldingsWorkspace({
  providerAccess,
  view,
}: {
  providerAccess: EarnProviderAccess | null;
  view: EarnHoldingsView;
}) {
  const t = useTranslations();
  const { sdpEnvironment } = useDashboardWorkspace();
  const {
    allocation,
    balances,
    earnedPending,
    earnedUsd,
    portfolioApy,
    readStage,
    refreshSettledHoldings,
    retryFailedReads,
    shelf,
    listingUnread,
  } = useHoldingsSummary({ includePortfolioApy: view === "strategies" });
  const {
    catalogueCluster,
    catalogueStrategies,
    catalogueError,
    catalogueLoading,
    mainnetCatalogueError,
    mainnetCatalogueLoading,
    devnetCatalogueError,
    devnetCatalogueLoading,
    refreshCatalogue,
  } = useHoldingsCatalogueShelves(sdpEnvironment, shelf);
  // One read of the feed the activity list reads: what waits on the owner, what each position has
  // under way, and the operation behind a "View in Earn" link.
  const { operations, refresh: refreshOperations } = useEarnOperations();
  const link = useEarnActivityLink(view === "movements", operations);
  const { reviewed, openReview, closeReview } = useEarnMovementReview(link);
  const {
    positions,
    positionsError,
    positionsLoading,
    positionsReadAt,
    wallets,
    walletsError,
    balancesRefreshing,
    balanceOf,
    refresh: refreshHoldingsBalances,
  } = balances;
  const onOperationUpdated = useEarnOperationUpdates(refreshSettledHoldings);
  const needsYou = useEarnNeedsYouItems(operations);
  // The Strategies tab counts what Needs action lists, on Strategies and Activity alike: the
  // other tabs never read the feed, so they show no count.
  useHeaderTabCount(
    "strategies" satisfies EarnTabId,
    needsYou.length,
    t(
      needsYou.length === 1
        ? "DashboardEarn.needsYou.tabCountOne"
        : "DashboardEarn.needsYou.tabCount"
    )
  );
  const activeWallets = useMemo(() => wallets ?? [], [wallets]);
  // The read stamp is the one refresh of everything on Strategies and Activity: positions and
  // wallets once each, the shelves, whose failures also say to refresh, and the activity feed,
  // back to its newest page. The stamp spins until every read has settled.
  const refreshHoldings = async () => {
    replaceDashboardSearchParams({ activityPage: null });
    await Promise.allSettled([
      refreshHoldingsBalances(),
      shelf.refresh(),
      catalogueCluster === undefined ? undefined : refreshCatalogue(),
      refreshOperations(),
    ]);
  };
  let panel: ReactNode;
  switch (view) {
    case "strategies":
      panel = (
        <EarnHoldingsWorkspaceContent
          allocation={allocation}
          catalogueFailed={Boolean(catalogueError)}
          catalogueLoading={catalogueLoading && catalogueStrategies === undefined}
          devnetCatalogueFailed={Boolean(devnetCatalogueError)}
          devnetCatalogueLoading={devnetCatalogueLoading}
          earned={earnedUsd}
          earnedPending={earnedPending}
          environment={sdpEnvironment}
          mainnetCatalogueFailed={Boolean(mainnetCatalogueError)}
          mainnetCatalogueLoading={mainnetCatalogueLoading}
          needsYou={
            <EarnNeedsYouBlock
              items={needsYou}
              positions={positions}
              strategies={catalogueStrategies}
              variant="actions"
              wallets={wallets}
              walletsFailed={Boolean(walletsError)}
            />
          }
          onOperationUpdated={onOperationUpdated}
          onRetry={retryFailedReads}
          operations={operations}
          portfolioApy={portfolioApy}
          positions={listingUnread ? undefined : positions}
          positionsFailed={Boolean(positionsError)}
          positionsLoading={positionsLoading || listingUnread}
          balanceOf={balanceOf}
          providerAccess={providerAccess}
          strategies={catalogueStrategies}
          summaryLoading={readStage === "loading"}
          balancesRefreshing={balancesRefreshing}
          wallets={activeWallets}
        />
      );
      break;
    case "movements":
      panel = (
        <EarnMovements
          link={link}
          onReview={openReview}
          positions={positions}
          shelf={shelf.strategies}
          shelfFailed={Boolean(shelf.error)}
          strategies={catalogueStrategies}
          wallets={wallets}
          walletsFailed={Boolean(walletsError)}
        />
      );
      break;
    default: {
      const exhaustive: never = view;
      throw new Error(`Unhandled Earn holdings view: ${JSON.stringify(exhaustive)}`);
    }
  }
  return (
    <DashboardWorkspaceOverviewPanel>
      <TabRowReadStamp
        label={t("DashboardEarn.refreshHoldings")}
        onRefresh={refreshHoldings}
        readAt={positionsReadAt}
      />
      {panel}

      <EarnMovementReviewDialog
        movement={reviewed}
        onClose={closeReview}
        onUpdated={onOperationUpdated}
        operations={operations}
        positions={positions}
        strategies={catalogueStrategies}
      />
    </DashboardWorkspaceOverviewPanel>
  );
}
