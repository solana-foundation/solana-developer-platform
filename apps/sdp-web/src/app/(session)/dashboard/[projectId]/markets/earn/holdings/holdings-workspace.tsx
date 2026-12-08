"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type {
  EarnStrategy,
  EarnVaultDepositRecord,
  EarnVaultPosition,
  EarnVaultWithdrawal,
} from "@sdp/types/earn";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { Modal } from "@sdp/ui/modal";
import { Loader2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { useEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import type { EarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import { EARN_TRANSACTION_MODAL_FRAME } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-modal";
import {
  EarnMovements,
  useEarnOperationStatusChanges,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movements";
import { earnNeedsYouItems } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you";
import { EarnNeedsYouBlock } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-needs-you-block";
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
import {
  type EarnOperationsFeed,
  isEarnOperationTerminal,
  useEarnOperations,
} from "@/lib/earn-operations";
import type { EarnTabId } from "@/lib/earn-routes";
import {
  estimatedHoldingsApy,
  type HoldingsAllocation,
  isOpenVaultPosition,
  summarizeHoldingsAllocation,
  type VaultShareMintVocabulary,
} from "./holdings-allocation";
import type { VaultMovementBalanceState } from "./holdings-vault-balance";
import { EarnHoldingsWorkspaceContent } from "./holdings-workspace-content";
import { useHoldingsBalances } from "./use-holdings-balances";

const EMPTY_HOLDINGS_ACTIVITIES = [] as const;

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

function holdingsShareMints(
  positions: readonly EarnVaultPosition[] | undefined,
  strategies: readonly EarnStrategy[] | undefined,
  strategiesError: unknown
): VaultShareMintVocabulary {
  const known = new Set<string>();
  for (const position of positions ?? []) {
    if (!WELL_KNOWN_TOKEN_BY_MINT.get(position.shareMint)?.isUsdStable) {
      known.add(position.shareMint);
    }
  }
  for (const strategy of strategies ?? []) {
    const shareMint = strategy.shareMint;
    if (shareMint && !WELL_KNOWN_TOKEN_BY_MINT.get(shareMint)?.isUsdStable) {
      known.add(shareMint);
    }
  }
  return {
    known,
    complete:
      strategies !== undefined &&
      !strategiesError &&
      strategies.every((strategy) => strategy.shareMint !== undefined),
  };
}

function availableValue<Value>(error: unknown, value: Value | undefined): Value | undefined {
  return error ? undefined : value;
}

function holdingsPortfolioApy(
  allocation: HoldingsAllocation,
  positions: readonly EarnVaultPosition[] | undefined,
  positionsError: unknown,
  strategies: readonly EarnStrategy[] | undefined,
  strategiesError: unknown
): string | undefined {
  if (allocation.deployedValue === undefined || positionsError || strategiesError) return undefined;
  return estimatedHoldingsApy({ positions, strategies });
}

function holdingsSummaryLoading(input: {
  positionsError: unknown;
  positionsLoading: boolean;
  strategiesError: unknown;
  strategiesLoading: boolean;
  walletsError: unknown;
  walletsLoading: boolean;
}): boolean {
  const {
    positionsError,
    positionsLoading,
    strategiesError,
    strategiesLoading,
    walletsError,
    walletsLoading,
  } = input;
  if (walletsError || positionsError || strategiesError) return false;
  return walletsLoading || positionsLoading || strategiesLoading;
}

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

// The allocation summary reads the environment's actionable shelf, so the
// shelves a workspace needs depend on the environment. Sandbox also reads the
// mainnet shelf (`cluster=mainnet-beta`, which the API accepts from a
// dashboard session only); its rows arrive `fundable: false`. Production's
// default shelf is already mainnet.
//
// Both shelves poll at the composition worker's own cadence: the row carries
// the vault composition snapshot the worker rewrites every
// EARN_COMPOSITION_REFRESH_MINUTES, so an open page tracks it without a
// reload or manual Refresh — the polling the deleted allocations hook used to
// own, at the cadence the snapshot can actually change.
const SHELF_REFRESH_MS = EARN_COMPOSITION_REFRESH_MINUTES * 60_000;

function useHoldingsCatalogueShelves(sdpEnvironment: SdpEnvironment) {
  const sandboxCatalogue = sdpEnvironment === "sandbox";
  const catalogueCluster = sandboxCatalogue ? "mainnet-beta" : undefined;
  const {
    strategies,
    error: strategiesError,
    isLoading: strategiesLoading,
    refresh: refreshStrategies,
  } = useEarnStrategies({ refreshIntervalMs: SHELF_REFRESH_MS });
  const {
    strategies: baseCatalogueStrategies,
    error: baseCatalogueError,
    isLoading: baseCatalogueLoading,
    refresh: refreshCatalogue,
  } = useEarnStrategies({ cluster: catalogueCluster, refreshIntervalMs: SHELF_REFRESH_MS });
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
    refreshStrategies,
    strategies,
    strategiesError,
    strategiesLoading,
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
    refreshStrategies,
    strategies,
    strategiesError,
    strategiesLoading,
  } = useHoldingsCatalogueShelves(sdpEnvironment);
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
    walletsError,
    walletsLoading,
    balancesRefreshing,
    balanceOf,
    refresh: refreshHoldingsBalances,
    refreshOperation,
  } = useHoldingsBalances(EMPTY_HOLDINGS_ACTIVITIES);

  const { mutate: mutateCore } = useSWRConfig();
  const observedCoreResults = useRef(new Map<string, { observation: string; balance: string }>());
  const onCoreUpdated = useCallback(
    (operation: Operation) => {
      const observation = JSON.stringify(operation);
      const balance = JSON.stringify([operation.status, operation.resourceRef, operation.result]);
      const previous = observedCoreResults.current.get(operation.id);
      if (previous?.observation === observation) return;
      observedCoreResults.current.set(operation.id, { observation, balance });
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
      // Provider heartbeats can change updatedAt without changing any holdings.
      if (previous?.balance === balance) return;
      const result = operation.result;
      if (!result || !("walletId" in result.source)) return;
      if (operation.status === "completed" && operation.resourceRef?.kind === "earn.movement") {
        void refreshOperation(operation.resourceRef.id, result.positionId, result.source.walletId);
      } else if (
        (operation.resourceRef?.kind === "earn.withdrawal_request" &&
          (operation.status === "settling" || isEarnOperationTerminal(operation))) ||
        (operation.resourceRef?.kind === "earn.withdrawal_recovery" &&
          operation.status === "completed")
      ) {
        void refreshHoldingsBalances();
      }
    },
    [mutateCore, refreshOperation, refreshHoldingsBalances]
  );
  // Strategies refreshes holdings when work finishes too, not only Movements, which lists it.
  useEarnOperationStatusChanges(onCoreUpdated);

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
  // exit Strategies links to. Every item waits on an action, so a viewer gets none.
  const { operations, refresh: refreshOperations } = useEarnOperations();
  const needsYou = useMemo(
    () => (operations === undefined || !canWrite ? [] : earnNeedsYouItems(operations)),
    [canWrite, operations]
  );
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
  // Every share mint the page knows about, from positions AND the catalogue:
  // a wallet can hold receipt tokens for a strategy it has no recorded
  // position in (deposited outside SDP), and those are still vault shares.
  // A USD-stable mint can never be a share mint; a corrupt catalogue row
  // claiming one must not make held cash read as unrecorded shares.
  //
  // The known set is best-effort. `complete` is the stricter claim a certified
  // deployed total needs, and it needs three things:
  //   - the catalogue landed at all (it is the only witness for a holding with
  //     no position row),
  //   - the read is not stale behind a failed revalidation, which would be
  //     missing any strategy added since (the strategy table already renders
  //     its error state over stale rows, so this matches that posture), and
  //   - every row actually NAMED its share mint, since a row without one
  //     contributes nothing and leaves a real vault unnameable.
  const shareMints = useMemo(
    () => holdingsShareMints(positions, strategies, strategiesError),
    [positions, strategies, strategiesError]
  );
  // Every figure on this page comes from here, so no two surfaces can compute
  // the same thing differently.
  const allocation = useMemo(
    () =>
      summarizeHoldingsAllocation({
        positions: availableValue(positionsError, positions),
        shareMints,
        wallets: availableValue(walletsError, wallets),
      }),
    [positions, positionsError, shareMints, wallets, walletsError]
  );
  const portfolioApy = useMemo(
    () => holdingsPortfolioApy(allocation, positions, positionsError, strategies, strategiesError),
    [allocation, positions, positionsError, strategies, strategiesError]
  );
  const summaryLoading = holdingsSummaryLoading({
    positionsError,
    positionsLoading,
    strategiesError,
    strategiesLoading,
    walletsError,
    walletsLoading,
  });
  // The read stamp is the one refresh on Strategies and Movements: positions and wallets once
  // each, the shelves, whose failures also say to refresh, and the activity feed, back to its
  // newest page. The stamp spins until every read has settled.
  const refreshHoldings = async () => {
    await Promise.allSettled([
      refreshHoldingsBalances(),
      refreshStrategies(),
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
