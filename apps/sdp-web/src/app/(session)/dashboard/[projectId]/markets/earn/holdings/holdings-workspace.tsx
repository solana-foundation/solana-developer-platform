"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type {
  EarnStrategy,
  EarnVaultDepositRecord,
  EarnVaultPosition,
  EarnVaultWithdrawal,
} from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { Modal } from "@sdp/ui/modal";
import { Loader2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { useEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import type { EarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import { EARN_TRANSACTION_MODAL_FRAME } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-modal";
import { EarnMovements } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movements";
import {
  EarnNeedsYouBlock,
  useEarnNeedsYouItems,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you-block";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import type { EarnVaultParRedemptionSource } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import {
  earnWithdrawalPositionIds,
  firstRecoverableWithdrawal,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-withdrawal-recovery";
import { useHeaderTabCount } from "@/components/dashboard-header-tabs";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { shownNeedsYouRows } from "@/components/needs-you-rows";
import { TabRowReadStamp } from "@/components/read-stamp";
import { useCanWrite, useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { type EarnOperationsFeed, useEarnOperations } from "@/lib/earn-operations";
import type { EarnTabId } from "@/lib/earn-routes";
import { isOpenVaultPosition } from "./holdings-allocation";
import type { VaultMovementBalanceState } from "./holdings-vault-balance";
import { EarnHoldingsWorkspaceContent } from "./holdings-workspace-content";
import { HOLDINGS_SHELF_REFRESH_MS, useHoldingsSummary } from "./use-holdings-summary";

/** The Earn tabs this workspace draws: everything funded from the project's custody wallets. */
export type EarnHoldingsView = Extract<EarnTabId, "strategies" | "movements">;

export function EarnTransactionModalLoading() {
  const t = useTranslations();
  const label = t("Shared.SharedComponents.loading");
  return (
    <Modal isOpen ariaLabel={label} showCloseButton={false} {...EARN_TRANSACTION_MODAL_FRAME}>
      <div
        aria-live="polite"
        className="flex min-h-28 items-center justify-center gap-2 p-6 text-body text-secondary"
        role="status"
      >
        <Loader2Icon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        {label}
      </div>
    </Modal>
  );
}

const EarnTransactionModal = dynamic(
  () =>
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-transaction-modal").then(
      (module) => module.EarnTransactionModal
    ),
  { loading: EarnTransactionModalLoading, ssr: false }
);
export type TrackedVaultDeposit = Pick<
  EarnVaultDepositRecord,
  "failureReason" | "movementId" | "positionId" | "status"
> &
  VaultMovementBalanceState & {
    createdAt?: string;
    provisionalPosition?: EarnVaultPosition;
  };

export type TrackedVaultWithdrawal = Pick<
  EarnVaultWithdrawal,
  "createdAt" | "failureReason" | "movementId" | "positionId" | "status"
> &
  VaultMovementBalanceState;

/**
 * Sandbox lists the mirrored mainnet shelf above the depositable devnet shelf.
 * Neither shelf gates the other: whichever has loaded renders, and only when
 * both are missing is the catalogue itself unavailable.
 */
function mergeStrategyCatalogues(
  mainnet: readonly EarnCoreStrategy[] | undefined,
  devnet: readonly EarnCoreStrategy[] | undefined
): EarnCoreStrategy[] | undefined {
  if (!mainnet) return devnet ? [...devnet] : undefined;
  if (!devnet) return [...mainnet];

  const combined = [...mainnet];
  const seen = new Set(mainnet.map((strategy) => strategy.id));
  for (const strategy of devnet) {
    if (seen.has(strategy.id)) continue;
    seen.add(strategy.id);
    combined.push(strategy);
  }
  return combined;
}

/**
 * The strategy list Earn's Strategies tab renders. Production shows its own
 * (mainnet) shelf. Sandbox shows the mainnet shelf as a preview above its own
 * devnet shelf, both exactly as the API curates them. This tab is the only
 * place one project sees two clusters' shelves. Each Sandbox shelf drops its
 * rows behind its own failed read, so a stale list never outlives the error
 * that should have replaced it, and neither shelf's failure or slow load takes
 * the other's rows off the screen.
 */
function combinedCatalogueStrategies({
  sandboxCatalogue,
  baseCatalogueStrategies,
  baseCatalogueError,
  strategies,
  strategiesError,
}: {
  sandboxCatalogue: boolean;
  baseCatalogueStrategies: readonly EarnCoreStrategy[] | undefined;
  baseCatalogueError: unknown;
  strategies: readonly EarnCoreStrategy[] | undefined;
  strategiesError: unknown;
}): readonly EarnCoreStrategy[] | undefined {
  if (!sandboxCatalogue) return baseCatalogueStrategies;
  return mergeStrategyCatalogues(
    baseCatalogueError ? undefined : baseCatalogueStrategies,
    strategiesError ? undefined : strategies
  );
}

// The allocation summary reads the environment's actionable shelf (`useHoldingsSummary`), so the
// shelves a workspace needs depend on the environment. Sandbox also reads the mainnet shelf
// (`cluster=mainnet-beta`, which the API accepts from a dashboard session only); its rows arrive
// `fundable: false`. Production's default shelf is already mainnet. Both poll at the composition
// worker's cadence (`HOLDINGS_SHELF_REFRESH_MS`).
function useHoldingsCatalogueShelves(
  sdpEnvironment: SdpEnvironment,
  ownShelf: ReturnType<typeof useEarnStrategies>
) {
  const sandboxCatalogue = sdpEnvironment === "sandbox";
  const catalogueCluster = sandboxCatalogue ? "mainnet-beta" : undefined;
  const { strategies, error: strategiesError, isLoading: strategiesLoading } = ownShelf;
  const {
    strategies: baseCatalogueStrategies,
    error: baseCatalogueError,
    isLoading: baseCatalogueLoading,
    refresh: refreshCatalogue,
  } = useEarnStrategies({
    cluster: catalogueCluster,
    refreshIntervalMs: HOLDINGS_SHELF_REFRESH_MS,
  });
  const catalogueStrategies = useMemo(
    () =>
      combinedCatalogueStrategies({
        sandboxCatalogue,
        baseCatalogueStrategies,
        baseCatalogueError,
        strategies,
        strategiesError,
      }),
    [baseCatalogueError, baseCatalogueStrategies, sandboxCatalogue, strategies, strategiesError]
  );
  // Sandbox reserves the full-card error for both shelves failing; a single
  // failed shelf is reported inline above the rows the other shelf still has.
  const bothShelvesFailed = Boolean(baseCatalogueError && strategiesError);
  const catalogueError = !sandboxCatalogue || bothShelvesFailed ? baseCatalogueError : undefined;
  const mainnetCatalogueError = sandboxCatalogue ? baseCatalogueError : undefined;
  const mainnetCatalogueLoading = sandboxCatalogue && baseCatalogueLoading;
  const devnetCatalogueError = sandboxCatalogue ? strategiesError : undefined;
  const devnetCatalogueLoading = sandboxCatalogue && strategiesLoading;
  const catalogueLoading = baseCatalogueLoading || (sandboxCatalogue && strategiesLoading);
  return {
    catalogueCluster,
    catalogueStrategies,
    catalogueError,
    catalogueLoading,
    mainnetCatalogueError,
    mainnetCatalogueLoading,
    devnetCatalogueError,
    devnetCatalogueLoading,
    refreshCatalogue,
  };
}

/**
 * Earn's custody-wallet tabs over one set of reads. Switching between Strategies and Movements
 * keeps this workspace mounted, so its reads, an open dialog and the completion watch carry
 * across the switch; only the blocks drawn change.
 *
 * @param props - The workspace props.
 * @param props.providerAccess - Which providers this deployment can deposit into, or null when
 *   it could not be read.
 * @param props.view - The tab to draw.
 * @returns The tab's blocks and any open deposit or withdrawal dialog.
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
  const { allocation, balances, portfolioApy, refreshSettledHoldings, shelf, summaryLoading } =
    useHoldingsSummary();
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
  const [depositStrategy, setDepositStrategy] = useState<EarnStrategy | null>(null);
  // One value, so an exit opened from a holding row never inherits a recovery's All.
  const [vaultExit, setVaultExit] = useState<{
    position: EarnVaultPosition;
    parSource: EarnVaultParRedemptionSource;
    withdrawAll: boolean;
  } | null>(null);
  const openVaultExit = useCallback(
    (position: EarnVaultPosition, parSource: EarnVaultParRedemptionSource = "shares") =>
      setVaultExit({ position, parSource, withdrawAll: false }),
    []
  );
  const openWithdrawalRecovery = useCallback(
    (position: EarnVaultPosition) =>
      setVaultExit({ position, parSource: "shares", withdrawAll: true }),
    []
  );
  const canWrite = useCanWrite();
  const {
    positions,
    positionsError,
    positionsLoading,
    positionsReadAt,
    wallets,
    balancesRefreshing,
    balanceOf,
    refresh: refreshHoldingsBalances,
  } = balances;

  const { mutate: mutateCore } = useSWRConfig();
  const observedCoreResults = useRef(new Map<string, string>());
  const onCoreUpdated = useCallback(
    (operation: Operation) => {
      const observation = JSON.stringify(operation);
      if (observedCoreResults.current.get(operation.id) === observation) return;
      observedCoreResults.current.set(operation.id, observation);
      void mutateCore<EarnOperationsFeed>(
        earnQueryKeys.operations(),
        (current) => ({
          activeIds: current?.activeIds ?? [],
          nextCursor: current?.nextCursor ?? null,
          expanded: current?.expanded ?? false,
          operations: current?.operations.some((candidate) => candidate.id === operation.id)
            ? current.operations.map((candidate) =>
                candidate.id === operation.id ? operation : candidate
              )
            : [operation, ...(current?.operations ?? [])],
        }),
        { revalidate: false }
      );
      refreshSettledHoldings(operation);
    },
    [mutateCore, refreshSettledHoldings]
  );

  // A queued exit can escrow every share, which drops its position from the holdings table
  // while the provider request is open, including after it expires unfilled. Its activity row
  // reopens that exit with All selected, where the API offers any recovery route. A viewer
  // gets no exit here, as in the table.
  const withdrawalRecovery = useMemo(
    () =>
      canWrite
        ? {
            positions: (positions ?? []).filter(
              (position) => position.closedAt === null && !isOpenVaultPosition(position)
            ),
            onOpen: openWithdrawalRecovery,
          }
        : undefined,
    [canWrite, openWithdrawalRecovery, positions]
  );
  // One read of the feed the activity list reads: what waits on the owner, and the escrowed
  // exit Strategies links to.
  const { operations, refresh: refreshOperations } = useEarnOperations();
  const needsYou = useEarnNeedsYouItems(operations);
  // The Strategies tab counts what Needs action lists, on Strategies and Movements alike: the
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
  // Strategies no longer lists an escrowed position, so it links to the Movements row that
  // offers its recovery, skipping a position whose recovery Needs action shows a row for.
  const recoveryLinkId = useMemo(() => {
    const covered = new Set(
      shownNeedsYouRows(needsYou).flatMap(({ operation }) => earnWithdrawalPositionIds(operation))
    );
    return firstRecoverableWithdrawal(
      operations?.filter(
        (operation) => !earnWithdrawalPositionIds(operation).some((id) => covered.has(id))
      ),
      withdrawalRecovery
    )?.id;
  }, [needsYou, operations, withdrawalRecovery]);

  const activeWallets = useMemo(() => wallets ?? [], [wallets]);
  // The read stamp is the one refresh on Strategies and Movements: positions and wallets once
  // each, the shelves, whose failures also say to refresh, and the activity feed, back to its
  // newest page. The stamp spins until every read has settled.
  const refreshHoldings = async () => {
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
          catalogueStrategies={catalogueStrategies}
          devnetCatalogueFailed={Boolean(devnetCatalogueError)}
          devnetCatalogueLoading={devnetCatalogueLoading}
          environment={sdpEnvironment}
          mainnetCatalogueFailed={Boolean(mainnetCatalogueError)}
          mainnetCatalogueLoading={mainnetCatalogueLoading}
          needsYou={
            <EarnNeedsYouBlock
              items={needsYou}
              positions={positions}
              strategies={catalogueStrategies}
            />
          }
          onDeposit={setDepositStrategy}
          onWithdrawPosition={openVaultExit}
          portfolioApy={portfolioApy}
          positions={positions}
          positionsFailed={Boolean(positionsError)}
          positionsLoading={positionsLoading}
          balanceOf={balanceOf}
          providerAccess={providerAccess}
          recoverableWithdrawalId={recoveryLinkId}
          summaryLoading={summaryLoading}
          balancesRefreshing={balancesRefreshing}
          vaultDeposits={[]}
          vaultWithdrawals={[]}
          wallets={activeWallets}
        />
      );
      break;
    case "movements":
      panel = (
        <EarnMovements
          onUpdated={onCoreUpdated}
          strategies={catalogueStrategies}
          positions={positions}
          withdrawalRecovery={withdrawalRecovery}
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

      {depositStrategy ? (
        <EarnTransactionModal
          kind="deposit"
          strategy={depositStrategy}
          onClose={() => setDepositStrategy(null)}
          onUpdated={onCoreUpdated}
        />
      ) : null}

      {vaultExit ? (
        <EarnTransactionModal
          kind="withdraw"
          position={vaultExit.position}
          intermediate={vaultExit.parSource === "intermediate"}
          defaultWithdrawAll={vaultExit.withdrawAll}
          onClose={() => setVaultExit(null)}
          onUpdated={onCoreUpdated}
        />
      ) : null}
    </DashboardWorkspaceOverviewPanel>
  );
}
