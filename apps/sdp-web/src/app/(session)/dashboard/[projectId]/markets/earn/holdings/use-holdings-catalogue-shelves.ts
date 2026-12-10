"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { useMemo } from "react";
import { useEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { HOLDINGS_SHELF_REFRESH_MS } from "./use-holdings-summary";

/**
 * Sandbox lists its depositable devnet shelf above the mirrored mainnet shelf, and a strategy
 * on both keeps its devnet row, the one the project can fund. Neither shelf gates the other:
 * whichever has loaded renders, and only when both are missing is the catalogue itself
 * unavailable.
 */
function mergeStrategyCatalogues(
  mainnet: readonly EarnCoreStrategy[] | undefined,
  devnet: readonly EarnCoreStrategy[] | undefined
): EarnCoreStrategy[] | undefined {
  if (!devnet) return mainnet ? [...mainnet] : undefined;
  if (!mainnet) return [...devnet];

  const seen = new Set(devnet.map((strategy) => strategy.id));
  return [...devnet, ...mainnet.filter((strategy) => !seen.has(strategy.id))];
}

/**
 * The strategy list Earn's Strategies tab renders. Production shows its own
 * (mainnet) shelf. Sandbox shows the mainnet shelf as a preview below its own
 * devnet shelf, both exactly as the API curates them. Strategies and a strategy's
 * record page are the only places one project sees two clusters' shelves. Each Sandbox
 * shelf drops its rows behind its own failed read, so a stale list never outlives the error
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

/**
 * The shelves a holdings surface lists. The allocation summary reads the environment's
 * actionable shelf (`useHoldingsSummary`), so the shelves needed depend on the environment.
 * Sandbox also reads the mainnet shelf (`cluster=mainnet-beta`, which the API accepts from a
 * dashboard session only); its rows arrive `fundable: false`. Production's default shelf is
 * already mainnet, the same read as its own shelf. Both poll at the composition worker's cadence
 * (`HOLDINGS_SHELF_REFRESH_MS`).
 *
 * @param sdpEnvironment - The project's environment.
 * @param ownShelf - The environment's own shelf, as `useHoldingsSummary` reads it.
 * @returns The listed strategies, each shelf's last answer, and each shelf's load and failure
 *   state.
 */
export function useHoldingsCatalogueShelves(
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
  // A strategy's record keeps the row it found while a later read of that shelf fails: SWR holds
  // each shelf's last answer beside the error, and dropping the row would take away the record's
  // way out of a position. Strategies drops it instead, so no stale list outlives the error.
  const lastReadStrategies = useMemo<readonly EarnCoreStrategy[] | undefined>(
    () =>
      sandboxCatalogue
        ? mergeStrategyCatalogues(baseCatalogueStrategies, strategies)
        : baseCatalogueStrategies,
    [baseCatalogueStrategies, sandboxCatalogue, strategies]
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
    lastReadStrategies,
    catalogueError,
    catalogueLoading,
    mainnetCatalogueError,
    mainnetCatalogueLoading,
    devnetCatalogueError,
    devnetCatalogueLoading,
    refreshCatalogue,
  };
}
