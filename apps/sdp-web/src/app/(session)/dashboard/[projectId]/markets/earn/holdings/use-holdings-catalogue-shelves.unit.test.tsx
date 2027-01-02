// @vitest-environment jsdom
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as earnData from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { useHoldingsCatalogueShelves } from "./use-holdings-catalogue-shelves";

/** What the mainnet preview shelf's read answers in the current test. */
let mainnetShelf: { strategies: EarnCoreStrategy[] | undefined; error: Error | undefined };

function strategy(id: string, overrides: Partial<EarnCoreStrategy> = {}): EarnCoreStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    ...UNPUBLISHED_EARN_STRATEGY_FACTS,
    id,
    provider: "kamino",
    providerReference: `vault-${id}`,
    name: id,
    sourceKind: "defi",
    depositMints: ["usdc-mint"],
    apyType: "variable",
    rate: {
      value: "0.05",
      measure: "apy",
      basis: "provider_reported",
      observedAt: "2026-12-01T00:00:00Z",
      source: { provider: "kamino", providerReference: `vault-${id}` },
    },
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    ...overrides,
  };
}

function ownShelf(strategies: EarnCoreStrategy[], error: Error | undefined) {
  return { strategies, error, isLoading: false, refresh: async () => undefined };
}

beforeEach(() => {
  mainnetShelf = { strategies: undefined, error: undefined };
  vi.spyOn(earnData, "useEarnStrategies").mockImplementation(() => ({
    ...mainnetShelf,
    isLoading: false,
    refresh: async () => undefined,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useHoldingsCatalogueShelves", () => {
  it("keeps a failed Sandbox shelf's last rows for a record while Strategies drops them", () => {
    mainnetShelf.strategies = [
      strategy("shared", { hostCluster: "mainnet-beta", fundable: false }),
      strategy("mainnet-only", { hostCluster: "mainnet-beta", fundable: false }),
    ];
    const devnet = ownShelf([strategy("shared"), strategy("devnet-only")], new Error("down"));
    const { result } = renderHook(() => useHoldingsCatalogueShelves("sandbox", devnet));

    expect(result.current.catalogueStrategies?.map(({ id }) => id)).toEqual([
      "shared",
      "mainnet-only",
    ]);
    expect(result.current.catalogueStrategies?.[0]?.fundable).toBe(false);
    // The record still finds the devnet copy, the one the project can fund.
    expect(result.current.lastReadStrategies?.map(({ id }) => id)).toEqual([
      "shared",
      "devnet-only",
      "mainnet-only",
    ]);
    expect(result.current.lastReadStrategies?.[0]?.fundable).toBe(true);
  });

  it("reads production's one shelf as it is, error or not", () => {
    mainnetShelf.strategies = [strategy("vault", { hostCluster: "mainnet-beta" })];
    mainnetShelf.error = new Error("down");
    const { result } = renderHook(() =>
      useHoldingsCatalogueShelves("production", ownShelf([], undefined))
    );

    expect(result.current.lastReadStrategies).toBe(result.current.catalogueStrategies);
    expect(result.current.lastReadStrategies?.map(({ id }) => id)).toEqual(["vault"]);
  });
});
