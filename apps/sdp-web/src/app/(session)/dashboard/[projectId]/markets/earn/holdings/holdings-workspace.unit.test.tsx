// @vitest-environment jsdom

import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import {
  EARN_PROVIDERS,
  earnDepositStyle,
  earnStrategyParticipation,
} from "@sdp/types/provider-access";
import { CLUSTER_BY_SDP_ENVIRONMENT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useEffectEvent, useMemo } from "react";
import { SWRConfig, useSWRConfig } from "swr";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EarnActionSectionSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-action-section";
import type { EarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import * as fundingWallets from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import { SplitSectionMount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-lazy-sections";
import * as coreOperations from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movements";
import {
  earnExitsUnderWay,
  withPendingExit,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import {
  splitSection,
  type WithdrawSectionProps,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-section-preload";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import {
  type DashboardHeaderTabCount,
  DashboardHeaderTabsCountContext,
  DashboardHeaderTabsTrailingContext,
} from "@/components/dashboard-header-tabs-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import {
  type EarnOperationsFeed,
  isEarnOperationTerminal,
  useEarnOperation,
  useEarnOperations,
} from "@/lib/earn-operations";
import {
  TEST_SHARE_MINT as SHARE_MINT,
  testCancellation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
  testWithdrawalBeingCancelled,
} from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { type EarnHoldingsView, EarnHoldingsWorkspace } from "./holdings-workspace";
import { useHoldingsSummary } from "./use-holdings-summary";

/** Discovery always returns `capabilities`; fixture rows get its open answer unless they set one. */
function withDiscoveryCapabilities<Result extends { strategies: readonly object[] | undefined }>(
  result: Result
) {
  return {
    ...result,
    strategies: result.strategies?.map((row) => ({
      capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
      ...row,
    })),
  };
}

const VAULT_DIRECT_EARN_PROVIDERS = EARN_PROVIDERS.filter(
  (provider) => earnDepositStyle(provider) === "vault_direct"
);

// jsdom implements no ResizeObserver, while the details modal's tabs read it.
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom implements no matchMedia, while the workspace's motion components read
// it through useReducedMotion.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const mocks = vi.hoisted(() => ({
  canWrite: true,
  environment: "sandbox" as "sandbox" | "production",
  // Every cluster value useEarnStrategies was asked for, across renders.
  strategiesClusterRequests: [] as Array<"devnet" | "mainnet-beta" | undefined>,
  refreshStrategies: vi.fn(),
  refreshPositions: vi.fn(),
  positionsAfterMovementIds: [] as string[],
  refreshWalletBalances: vi.fn(),
  refreshWallets: vi.fn(),
  // The review dialog a pending Activity row opens.
  review: undefined as
    | {
        operation: Operation;
        name: string | undefined;
        shareMint: string | undefined;
        canAct: boolean;
        cancelHref?: string;
        rowId: string;
        onClose: () => void;
        onUpdated?: (operation: Operation) => void;
      }
    | undefined,
  walletBalances: undefined as
    | Array<{
        token: string;
        mint: string;
        amount: string;
        uiAmount: string;
        decimals: number;
        usdPrice?: number;
      }>
    | undefined,
  livePositionTokenMint: "",
  livePositionTokenValue: "125.25" as string | undefined,
  // The read's portfolio summary, behind est. earnings.
  positionSummary: undefined as EarnCorePositionSummary | undefined,
  // The last certified summary a targeted read carries while it withholds its own.
  positionLastCertifiedSummary: undefined as EarnCorePositionSummary | undefined,
  // Far in the past, so the read predates any movement a test submits.
  positionsReadStartedAt: 1_000,
  positionsReadLandedAt: 1_000,
  livePositionShares: "119.5",
  // SAFETY: widens the initial undefined to what a test sets.
  livePositionParIntermediate: undefined as
    | { mint: string; amount: string; withdrawableAmount: string; tokenValue: string }
    | undefined,
  exitedPositionParIntermediate: undefined as
    | { mint: string; amount: string; withdrawableAmount: string; tokenValue: string }
    | undefined,
  positionsError: false,
  positionsEmpty: false,
  strategiesLoading: false,
  strategiesUnavailable: false,
  strategiesStaleError: false,
  mainnetStrategiesLoading: false,
  mainnetStrategiesUnavailable: false,
  strategyMissingShareMint: false,
  walletsError: false,
  corruptStableShareMint: false,
  secondWalletBalances: undefined as
    | Array<{ token: string; mint: string; amount: string; uiAmount: string; decimals: number }>
    | undefined,
  // The composition discovery attaches to the "Kamino JLP Vault" mainnet
  // mirror row; absent before the vault's first successful refresh.
  composition: undefined as EarnCachedVaultComposition | undefined,
}));

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// A share mint known only through the strategy catalogue — no position row.
const CATALOGUE_SHARE_MINT = "ShareCatalogue11111111111111111111111111111";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({ sdpEnvironment: mocks.environment }),
  useCanWrite: () => mocks.canWrite,
  useOptionalDashboardWorkspace: () => ({
    dashboardAccess: { capabilities: { canManageCustody: true } },
    flags: { custody: true },
  }),
}));

/** The wallets as last read: one array until a test changes what they hold, as SWR keeps it. */
function useWalletsRead(
  walletBalances: typeof mocks.walletBalances,
  secondWalletBalances: typeof mocks.secondWalletBalances
) {
  return useMemo(
    () => [
      {
        id: "cwlt_live",
        isRuntimeExecutionAllowed: true,
        walletId: "privy_live",
        publicKey: "LiveWallet111111111111111111111111111111111",
        label: "Operating treasury",
        purpose: null,
        status: "active",
        createdAt: "2026-08-18T00:00:00.000Z",
        provider: "privy",
        balances: walletBalances,
      },
      ...(secondWalletBalances
        ? [
            {
              id: "cwlt_second",
              isRuntimeExecutionAllowed: true,
              walletId: "privy_second",
              publicKey: "SecondWallet1111111111111111111111111111111",
              label: "Reserve treasury",
              purpose: null,
              status: "active",
              createdAt: "2026-08-18T00:00:00.000Z",
              provider: "privy",
              balances: secondWalletBalances,
            },
          ]
        : []),
    ],
    [walletBalances, secondWalletBalances]
  );
}

vi.mock(
  "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets")
    >()),
    useEarnFundingWallets: () => ({
      error: mocks.walletsError ? new Error("wallets unavailable") : undefined,
      isLoading: false,
      refreshBalances: mocks.refreshWalletBalances,
      refresh: mocks.refreshWallets,
      wallets: useWalletsRead(mocks.walletBalances, mocks.secondWalletBalances),
    }),
  })
);

vi.mock("@/app/(session)/dashboard/[projectId]/markets/earn/earn-data", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-data")
  >()),
  useEarnStrategies: (options?: { cluster?: "devnet" | "mainnet-beta" }) =>
    withDiscoveryCapabilities(
      (() => {
        mocks.strategiesClusterRequests.push(options?.cluster);
        // The Strategies tab's mainnet preview shelf. Rows arrive `fundable: false`,
        // exactly as the API derives them for a sandbox project.
        if (options?.cluster === "mainnet-beta") {
          const mainnetUnavailable =
            mocks.mainnetStrategiesUnavailable || mocks.mainnetStrategiesLoading;
          return {
            error: mocks.mainnetStrategiesUnavailable
              ? new Error("mainnet catalogue unavailable")
              : undefined,
            isLoading: mocks.mainnetStrategiesLoading,
            refresh: mocks.refreshStrategies,
            strategies: mainnetUnavailable
              ? undefined
              : [
                  {
                    ...earnStrategyParticipation("kamino"),
                    id: "earn_strategy_mainnet_mirror",
                    provider: "kamino",
                    providerReference: "KvaultMainnet111111111111111111111111111111",
                    name: "Kamino JLP Vault",
                    sourceKind: "defi",
                    depositMints: [USDC_MINT],
                    shareMint: "ShareMainnet111111111111111111111111111111",
                    apyType: "variable",
                    currentApy: "0.081",
                    riskMetadata: { tvlUsd: 32_000_000 },
                    liquidityTerm: "instant",
                    status: "active",
                    hostCluster: "mainnet-beta",
                    fundable: false,
                    createdAt: "2026-08-18T00:00:00.000Z",
                    updatedAt: "2026-08-18T00:00:00.000Z",
                    composition: mocks.composition,
                  },
                  // Mainnet rows that share a name with devnet rows, so tests must
                  // pick a row by its network.
                  {
                    ...earnStrategyParticipation("kamino"),
                    id: "earn_strategy_mainnet_steakhouse",
                    provider: "kamino",
                    providerReference: "KvaultMainnetSteakhouse1111111111111111111",
                    name: "Steakhouse USDC",
                    sourceKind: "defi",
                    depositMints: [USDC_MINT],
                    shareMint: "ShareMainnetSteakhouse111111111111111111111",
                    apyType: "variable",
                    currentApy: "0.058",
                    riskMetadata: { tvlUsd: 40_000_000 },
                    liquidityTerm: "instant",
                    status: "active",
                    hostCluster: "mainnet-beta",
                    fundable: false,
                    createdAt: "2026-08-18T00:00:00.000Z",
                    updatedAt: "2026-08-18T00:00:00.000Z",
                  },
                  {
                    ...earnStrategyParticipation("kamino"),
                    id: "earn_strategy_mainnet_allez",
                    provider: "kamino",
                    providerReference: "KvaultMainnetAllez1111111111111111111111",
                    name: "Allez USDC",
                    sourceKind: "defi",
                    depositMints: [USDC_MINT],
                    shareMint: "ShareMainnetAllez111111111111111111111111",
                    apyType: "variable",
                    currentApy: "0.045",
                    riskMetadata: { tvlUsd: 18_000_000 },
                    liquidityTerm: "instant",
                    status: "active",
                    hostCluster: "mainnet-beta",
                    fundable: false,
                    createdAt: "2026-08-18T00:00:00.000Z",
                    updatedAt: "2026-08-18T00:00:00.000Z",
                  },
                ],
          };
        }
        const strategiesUnavailable = mocks.strategiesUnavailable || mocks.strategiesLoading;
        const hostCluster = CLUSTER_BY_SDP_ENVIRONMENT[mocks.environment];
        return {
          error:
            mocks.strategiesUnavailable || mocks.strategiesStaleError
              ? new Error("catalogue unavailable")
              : undefined,
          isLoading: mocks.strategiesLoading,
          refresh: mocks.refreshStrategies,
          strategies: strategiesUnavailable
            ? undefined
            : [
                {
                  ...earnStrategyParticipation("kamino"),
                  id: "earn_strategy_live",
                  provider: "kamino",
                  providerReference: "Kvault11111111111111111111111111111111111",
                  name: "Steakhouse USDC",
                  sourceKind: "defi",
                  depositMints: [USDC_MINT],
                  shareMint: SHARE_MINT,
                  apyType: "variable",
                  currentApy: "0.062",
                  riskMetadata: { tvlUsd: 12_345_678.9 },
                  liquidityTerm: "instant",
                  status: "active",
                  hostCluster,
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
                {
                  ...earnStrategyParticipation("kamino"),
                  id: "earn_strategy_catalogue_only",
                  provider: "kamino",
                  providerReference: "KvaultCatalogue1111111111111111111111111111",
                  name: "Allez USDC",
                  sourceKind: "defi",
                  depositMints: [USDC_MINT],
                  ...(mocks.strategyMissingShareMint
                    ? {}
                    : {
                        shareMint: mocks.corruptStableShareMint ? USDC_MINT : CATALOGUE_SHARE_MINT,
                      }),
                  apyType: "variable",
                  currentApy: "0.041",
                  riskMetadata: { tvlUsd: 25_000_000 },
                  liquidityTerm: "instant",
                  status: "active",
                  hostCluster,
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
                // A devnet vault with no mainnet namesake still shows: curation
                // decides the shelf, not a name match.
                {
                  ...earnStrategyParticipation("kamino"),
                  id: "earn_strategy_devnet_only",
                  provider: "kamino",
                  providerReference: "KvaultDevnetOnly11111111111111111111111111",
                  name: "Kamino Vault USDC",
                  sourceKind: "defi",
                  depositMints: [USDC_MINT],
                  shareMint: "ShareDevnetOnly111111111111111111111111111",
                  apyType: "variable",
                  currentApy: "0.055",
                  riskMetadata: { tvlUsd: 5_000_000 },
                  liquidityTerm: "instant",
                  status: "active",
                  hostCluster,
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
                // Its mainnet namesake is off the mainnet shelf; the devnet row shows anyway.
                {
                  ...earnStrategyParticipation("kamino"),
                  id: "earn_strategy_rockaway_devnet",
                  provider: "kamino",
                  providerReference: "KvaultRockaway11111111111111111111111111",
                  name: "RockawayX RWA USDC",
                  sourceKind: "defi",
                  depositMints: [USDC_MINT],
                  shareMint: "ShareRockaway111111111111111111111111111111",
                  apyType: "variable",
                  currentApy: "0.048",
                  riskMetadata: { tvlUsd: 8_000_000 },
                  liquidityTerm: "instant",
                  status: "active",
                  hostCluster,
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
                // A delayed-liquidity fund with no observed APY yet: liquidity must
                // name Veda's share lock as a lock and the APY cell must stay a
                // placeholder, never a fabricated rate.
                {
                  ...earnStrategyParticipation("veda"),
                  id: "earn_strategy_delayed_fund",
                  provider: "veda",
                  providerReference: "VedaFund1111111111111111111111111111111111",
                  name: "Veda Treasury Fund",
                  sourceKind: "rwa",
                  depositMints: [USDC_MINT],
                  shareMint: "ShareDelayed11111111111111111111111111111111",
                  apyType: "fixed",
                  liquidityTerm: "delayed",
                  redemptionDelayDays: 7,
                  status: "active",
                  hostCluster,
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
              ],
        };
      })()
    ),
  useEarnVaultPositions: (operations?: readonly Operation[]) => {
    const exits = earnExitsUnderWay(operations);
    const exited = {
      id: "earn_vault_position_exited",
      provider: "kamino",
      providerReference: "KvaultExited1111111111111111111111111111111",
      label: "Exited provider vault",
      custodyWalletId: "cwlt_live",
      tokenMint: USDC_MINT,
      shareMint: "ShareExited11111111111111111111111111111111",
      createdAt: "2026-08-16T00:00:00.000Z",
      closedAt: null,
      feeSponsored: false,
      shares: "0",
      tokenValue: "0",
    };
    const held = mocks.positionsEmpty
      ? []
      : [
          {
            id: "earn_vault_position_live",
            provider: "kamino",
            providerReference: "Kvault11111111111111111111111111111111111",
            label: "Steakhouse USDC",
            custodyWalletId: "cwlt_live",
            tokenMint: mocks.livePositionTokenMint,
            shareMint: SHARE_MINT,
            createdAt: "2026-08-18T00:00:00.000Z",
            closedAt: null,
            feeSponsored: false,
            shares: mocks.livePositionShares,
            tokenValue: mocks.livePositionTokenValue,
            parIntermediate: mocks.livePositionParIntermediate,
          },
          {
            id: "earn_vault_position_retired",
            provider: "kamino",
            providerReference: "KvaultRetired111111111111111111111111111111",
            label: "Retired provider vault",
            custodyWalletId: "cwlt_live",
            tokenMint: USDC_MINT,
            shareMint: "ShareRetired1111111111111111111111111111111",
            createdAt: "2026-08-17T00:00:00.000Z",
            closedAt: null,
            feeSponsored: false,
            shares: "5",
            tokenValue: "5.25",
            // As the API answers for one whose deposits were swapped from USDT.
            suggestedPayoutMint: WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address,
          },
          mocks.exitedPositionParIntermediate
            ? { ...exited, parIntermediate: mocks.exitedPositionParIntermediate }
            : exited,
        ];
    // As the real read does: each position with what the feed says its withdrawals have pending.
    const positions = held.map((position) => withPendingExit(position, exits));
    return {
      // Real SWR keeps stale data alongside an error; the workspace guard is
      // what must refuse to render it as live.
      error: mocks.positionsError ? new Error("positions unavailable") : undefined,
      isLoading: false,
      // The mutation resolves with a real read envelope; tests independently
      // advance the rendered cache to exercise the render/refresh boundary.
      refresh: (movementIds?: readonly string[]) => {
        mocks.refreshPositions(movementIds);
        return Promise.resolve({
          positions,
          startedAt: mocks.positionsReadStartedAt,
          landedAt: mocks.positionsReadLandedAt,
          afterMovementIds: movementIds,
          minimumSlot: movementIds?.length ? 101 : undefined,
        });
      },
      positions,
      // One read whose contents follow the mocks; a test moves its clock and
      // shares to stand for the next read landing.
      reads: [
        {
          startedAt: mocks.positionsReadStartedAt,
          landedAt: mocks.positionsReadLandedAt,
          afterMovementIds: mocks.positionsAfterMovementIds,
          positions,
          summary: mocks.positionSummary,
          lastCertifiedSummary: mocks.positionLastCertifiedSummary,
        },
      ],
    };
  },
}));

// Activity's dialog stands in for itself; the action sections it shares code with keep the real
// module.
vi.mock(
  "@/app/(session)/dashboard/[projectId]/markets/earn/earn-operation-review",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-operation-review")
    >()),
    EarnOperationReviewModal: (props: NonNullable<typeof mocks.review>) => {
      mocks.review = props;
      return <div role="dialog">{`Review ${props.operation.id}`}</div>;
    },
  })
);

function coreOperation(status: Operation["status"]): Operation {
  return {
    id: "core-operation",
    kind: "earn.deposit",
    status,
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { walletId: "cwlt_live" },
      amount: { mint: USDC_MINT, value: "100" },
    },
    actionId: "action",
    version: 1,
    nextAction:
      status === "completed" ? null : { type: "wait", reason: "Waiting for confirmation" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: { kind: "earn.movement", id: "core-movement" },
    result: {
      positionId: "earn_vault_position_live",
      signature: "signature",
      source: { walletId: "cwlt_live" },
      settledAmount: null,
      settlementOutcome: null,
    },
    error: null,
    canCancel: false,
    cancelRequestedAt: null,
    createdAt: "2026-11-18T00:00:00Z",
    updatedAt: "2026-11-18T00:00:00Z",
  };
}

/** The activity list's props, read off the spy that stands in for it. */
let coreFeed: Parameters<typeof coreOperations.EarnMovements>[0] | undefined;

/** What the shared operation feed's next active and history reads return. */
const feed: { active: Operation[]; recent: Operation[] } = { active: [], recent: [] };

/** The feed as it answers with nothing in it. */
const ANSWERED_FEED: EarnOperationsFeed = {
  operations: [],
  activeIds: [],
  nextCursor: null,
  expanded: false,
  ended: [],
};

/** Each test's SWR cache, so no feed read or operation observer carries into the next test. */
let swrCache = new Map();

/** The header tab row's trailing slot, where the read stamp renders. */
let tabRow: HTMLDivElement;

/** The counts the workspace last set beside header tabs, by tab id (null: cleared). */
let tabCounts = new Map<string, DashboardHeaderTabCount | null>();
const setTabCount = (tabId: string, count: DashboardHeaderTabCount | null) => {
  tabCounts.set(tabId, count);
};

/** The test cache's `mutate`, as the feed's own pollers revalidate with it. */
let mutateCache: ReturnType<typeof useSWRConfig>["mutate"] | undefined;

function CaptureMutate() {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    mutateCache = mutate;
  }, [mutate]);
  return null;
}

/** The operations an `earnDashboardClient.operations` read of the stubbed feed returns. */
function feedRead(query: Parameters<typeof earnDashboardClient.operations>[0]): Operation[] {
  let readCase: "selected" | "active" | "recent" = "recent";
  if (query?.operationIds) readCase = "selected";
  else if (query?.status === "active") readCase = "active";
  switch (readCase) {
    case "selected": {
      const ids = new Set(query?.operationIds?.split(","));
      return [...feed.active, ...feed.recent].filter(({ id }) => ids.has(id));
    }
    case "active":
      return feed.active;
    case "recent":
      return feed.recent;
    default: {
      const unexpected: never = readCase;
      throw new Error(`Unexpected operations read: ${unexpected}`);
    }
  }
}

/**
 * Publishes `operation` through the shared feed, active until it is terminal, and has the feed
 * read it, as a poll would: the workspace's completion watch sees what the feed sees.
 */
async function observe(operation: Operation) {
  feed.active = isEarnOperationTerminal(operation) ? [] : [operation];
  feed.recent = [operation];
  const revalidate = mutateCache;
  if (revalidate === undefined) throw new Error("Render the workspace before observing the feed");
  await act(async () => {
    await revalidate(earnQueryKeys.operations());
  });
}

/** `withdrawal`, leaving one of the fixture's positions for its wallet. */
function leaving(holding: "exited" | "live" | "retired", withdrawal: Operation): Operation {
  const positionId = `earn_vault_position_${holding}`;
  return {
    ...withdrawal,
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    result: withdrawal.result && {
      ...withdrawal.result,
      positionId,
      strategyId: `earn_strategy_${holding}`,
      source: { walletId: "cwlt_live" },
    },
  };
}

/** A withdrawal from the live position, pending with its provider at 100 USDC. */
function liveExit(overrides: Partial<Operation> = {}): Operation {
  return leaving("live", testPendingWithdrawal({ id: "live-exit", ...overrides }));
}

/** One from the retired position, which no shelf lists, so no record page takes its verbs. */
function retiredExit(overrides: Partial<Operation> = {}): Operation {
  return leaving("retired", testPendingWithdrawal({ id: "retired-exit", ...overrides }));
}

/** The live position once a withdrawal has taken every share out of the wallet. */
function emptyLivePosition() {
  mocks.livePositionShares = "0";
  mocks.livePositionTokenValue = "0";
  mocks.walletBalances = [
    { token: "USDC", mint: USDC_MINT, amount: "2500000000", uiAmount: "2500", decimals: 6 },
  ];
}

/** The Strategies Needs action block's heading, which counts what waits ("2 actions required"). */
const NEEDS_ACTION_HEADING = /^\d+ actions? required$/;

/** A deposit into the live strategy from the live wallet, past its broadcast. */
function liveDeposit(status: Operation["status"]): Operation {
  return {
    ...coreOperation(status),
    intent: {
      kind: "earn.deposit",
      strategyId: "earn_strategy_live",
      source: { walletId: "cwlt_live" },
      amount: { mint: USDC_MINT, value: "100" },
    },
  };
}

/** A deposit into the live strategy from the live wallet that failed: short of SOL for the fee. */
function failedDeposit(overrides: Partial<Operation> = {}): Operation {
  return {
    ...coreOperation("failed"),
    id: "failed-deposit",
    intent: {
      kind: "earn.deposit",
      strategyId: "earn_strategy_live",
      source: { walletId: "cwlt_live" },
      amount: { mint: USDC_MINT, value: "400" },
    },
    nextAction: null,
    resourceRef: null,
    result: null,
    error: { code: "FEE_BALANCE", message: "The wallet was short of SOL for the fee." },
    ...overrides,
  };
}

/** A feed holding `operations` whose every read fails until `answer`. */
function failingFeed(operations: Operation[]): { answer: () => void } {
  swrCache = new Map();
  feed.active = operations;
  feed.recent = operations;
  const read = vi
    .spyOn(earnDashboardClient, "operations")
    .mockRejectedValue(new Error("Operation history unavailable"));
  return {
    answer: () => {
      read.mockImplementation(async (query) => ({ operations: feedRead(query), nextCursor: null }));
    },
  };
}

/** The retry Markets and a strategy's page offer over the same reads. */
function RetryReads() {
  const { retryFailedReads } = useHoldingsSummary();
  return (
    <button onClick={() => void retryFailedReads()} type="button">
      Retry reads
    </button>
  );
}

/** Publishes `operations` as the feed's history, active while not terminal, and has it read. */
async function publishFeed(operations: Operation[]) {
  feed.active = operations.filter((operation) => !isEarnOperationTerminal(operation));
  feed.recent = operations;
  const revalidate = mutateCache;
  if (revalidate === undefined) throw new Error("Render the workspace before publishing the feed");
  await act(async () => {
    await revalidate(earnQueryKeys.operations());
  });
}

// A fresh element per call: React bails out of re-rendering a subtree handed
// the identical element instance, which would leave the mocked hooks unread.
// Rerendering with another view is a tab switch: the same workspace stays mounted.
const workspaceElement = (view: EarnHoldingsView = "strategies", beside?: ReactNode) => (
  <SWRConfig value={{ provider: () => swrCache, dedupingInterval: 0 }}>
    <CaptureMutate />
    <EnglishTestI18n>
      <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
        <DashboardHeaderTabsCountContext.Provider value={setTabCount}>
          <EarnHoldingsWorkspace
            providerAccess={{
              kamino: { entitled: true, configured: true, enabled: true },
            }}
            view={view}
          />
        </DashboardHeaderTabsCountContext.Provider>
      </DashboardHeaderTabsTrailingContext.Provider>
    </EnglishTestI18n>
    {beside}
  </SWRConfig>
);

function LiveOperationDetail({ operation }: { operation: Operation }) {
  // The workspace watches the shared feed itself; this row only keeps the detail read going.
  useEarnOperation(operation.id, operation, () => undefined);
  return null;
}

function LiveOperationsFeed({
  operationId,
  onPollReady,
}: {
  operationId: string;
  onPollReady: (poll: () => Promise<unknown>) => void;
}) {
  const { operations } = useEarnOperations();
  const { mutate } = useSWRConfig();
  const reportPollReady = useEffectEvent(onPollReady);
  useEffect(() => {
    reportPollReady(() => mutate(earnQueryKeys.operations()));
  }, [mutate]);
  const operation = operations?.find(({ id }) => id === operationId);
  return (
    <>
      <p data-testid="observed-exit">{operation?.status ?? "absent"}</p>
      {operation && !isEarnOperationTerminal(operation) ? (
        <LiveOperationDetail operation={operation} />
      ) : null}
    </>
  );
}

function renderWorkspace(view?: EarnHoldingsView) {
  return render(workspaceElement(view));
}

/** Opens Activity from a "View in Earn" link to `movementId`, over a feed of `operations`. */
function renderLinkedActivity(movementId: string, operations: Operation[]) {
  window.history.replaceState(null, "", `/?tab=movements&transaction=${movementId}`);
  feed.active = operations.filter((operation) => !isEarnOperationTerminal(operation));
  feed.recent = operations;
  return renderWorkspace("movements");
}

/** The summary's hero figure: what is in strategies the shelf lists. */
/** The live position's strategy summary: its live value beside `earned` and `costBasis`. */
function liveStrategySummary(
  earned: string | null,
  costBasis: string | null = "125"
): EarnCorePositionSummary {
  const total = {
    tokenMint: USDC_MINT,
    walletCount: 1,
    positionCount: 1,
    unavailablePositionCount: 0,
    tokenValue: "125.25",
    costBasis,
    earned,
  };
  return {
    costBasisCoverage: "complete",
    unknownCostBasisPositionCount: 0,
    walletCount: 1,
    positionCount: 1,
    unavailablePositionCount: 0,
    totalsByStrategy: [
      {
        provider: "kamino",
        providerReference: "Kvault11111111111111111111111111111111111",
        label: "Steakhouse USDC",
        walletCount: 1,
        positionCount: 1,
        totalsByToken: [total],
      },
    ],
    totalsByToken: [total],
  };
}

function summaryFigure(): string | undefined {
  const label = within(document.body).getByRole("heading", { name: "In strategies" });
  return label.nextElementSibling?.textContent ?? undefined;
}

/** What est. earnings shows: its figure, or its placeholder's words while it refreshes. */
function earnedReading(): string | undefined {
  const reading = screen.getByText("est. earnings").closest("div");
  if (!reading) throw new Error("Expected the est. earnings reading");
  return reading.firstElementChild?.textContent ?? undefined;
}

/** A block of the tab by its heading: Active positions, No longer offered, and so on. */
function section(name: string): HTMLElement {
  const block = screen.getByRole("heading", { name }).closest("section");
  if (!block) throw new Error(`Expected the ${name} block`);
  return block;
}

/** The Active positions row for the recorded live position: the one whose exit is Withdraw. */
function livePositionRow(): HTMLTableRowElement {
  const row = screen
    .getAllByText("Steakhouse USDC")
    .map((element) => element.closest("tr"))
    .find((candidate) => candidate && within(candidate).queryByRole("link", { name: "Withdraw" }));
  if (!row) throw new Error("Expected position row");
  return row;
}

/** The live position's record page, opened on its withdrawal. */
const LIVE_WITHDRAW_HREF =
  "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_live?withdraw=earn_vault_position_live";

/** The live position's record page, opened on cancelling its pending withdrawal. */
const LIVE_CANCEL_HREF =
  "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_live?cancel=live-exit";

/** The live strategy's record page, opened on its deposit. */
const LIVE_DEPOSIT_HREF = "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_live?deposit=1";

/** Each body row's first cell, as its text reads: the name with its detail line. */
function firstColumn(table: HTMLTableElement): (string | null | undefined)[] {
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0]?.textContent);
}

/** The Available strategies table. */
function strategiesTable(): HTMLTableElement {
  const table = section("Available strategies").querySelector("table");
  if (!table) throw new Error("Expected the available strategies table");
  return table;
}

/** The live position's row under Active positions. */
function liveRow(): HTMLTableRowElement {
  const row = within(section("Active positions")).getByText("Steakhouse USDC").closest("tr");
  if (!row) throw new Error("Expected the live position row");
  return row;
}

/** The live position's balance. */
function liveBalance(): string | null | undefined {
  return liveRow().querySelector("[data-earn-vault-balance-value]")?.firstElementChild?.textContent;
}

/** The live position's Status cell: the word and the line under it. */
function liveStatus(): string | null | undefined {
  return within(liveRow()).getAllByRole("cell")[3]?.textContent;
}

// The devnet strategy rows carry the cluster badge, and a name can exist on
// both shelves once the intersection filter is satisfied — the badge is what
// distinguishes the depositable devnet row from its mainnet mirror.
const devnetStrategyRow = (name: string) =>
  screen
    .queryAllByText(name)
    .map((element) => element.closest("tr"))
    .find((row) => row?.textContent?.includes("Devnet"));

beforeEach(() => {
  // The feed has answered before the first paint, which waits for it.
  swrCache = new Map([[earnQueryKeys.operations(), { data: ANSWERED_FEED }]]);
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  tabCounts = new Map();
  mutateCache = undefined;
  coreFeed = undefined;
  feed.active = [];
  feed.recent = [];
  mocks.canWrite = true;
  mocks.positionsAfterMovementIds = [];
  mocks.environment = "sandbox";
  mocks.strategiesClusterRequests = [];
  mocks.review = undefined;
  mocks.walletBalances = [
    { token: "USDC", mint: USDC_MINT, amount: "2500000000", uiAmount: "2500", decimals: 6 },
    // The vault receipt token the custody wallet actually holds on chain, for
    // a position that IS recorded. It must render as vault ownership, never as
    // a token tile.
    { token: "kUSDC", mint: SHARE_MINT, amount: "119500000", uiAmount: "119.5", decimals: 6 },
  ];
  mocks.livePositionTokenMint = USDC_MINT;
  mocks.livePositionTokenValue = "125.25";
  mocks.positionSummary = undefined;
  mocks.positionLastCertifiedSummary = undefined;
  mocks.positionsReadStartedAt = 1_000;
  mocks.positionsReadLandedAt = 1_000;
  mocks.livePositionShares = "119.5";
  mocks.livePositionParIntermediate = undefined;
  mocks.exitedPositionParIntermediate = undefined;
  mocks.positionsError = false;
  mocks.positionsEmpty = false;
  mocks.strategiesLoading = false;
  mocks.strategiesUnavailable = false;
  mocks.strategiesStaleError = false;
  mocks.mainnetStrategiesLoading = false;
  mocks.mainnetStrategiesUnavailable = false;
  mocks.secondWalletBalances = undefined;
  mocks.strategyMissingShareMint = false;
  mocks.walletsError = false;
  mocks.corruptStableShareMint = false;
  mocks.composition = undefined;
  vi.clearAllMocks();
  vi.spyOn(coreOperations, "EarnMovements").mockImplementation((props) => {
    coreFeed = props;
    return <div hidden />;
  });
  vi.spyOn(earnDashboardClient, "operations").mockImplementation(async (query) => ({
    operations: feedRead(query),
    nextCursor: null,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  tabRow.remove();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

beforeAll(async () => {
  // Transform the sections once, so the first one a test opens waits on no build and
  // findByRole's timeout covers only the open.
  await Promise.all([
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-withdraw-section"),
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-cancel-section"),
  ]);
});

describe("EarnHoldingsWorkspace", () => {
  it("waits for an operation outcome before refreshing balances", async () => {
    renderWorkspace();
    await observe(coreOperation("submitted"));
    expect(mocks.refreshPositions).not.toHaveBeenCalled();
    expect(mocks.refreshWalletBalances).not.toHaveBeenCalled();
    expect(within(livePositionRow()).getByText("$125.25")).toBeTruthy();
    await observe(coreOperation("completed"));
    expect(mocks.refreshPositions).toHaveBeenCalledWith(["core-movement"]);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledWith(101, ["cwlt_live"]);
    expect(screen.queryByText("$225.25")).toBeNull();
    await observe(coreOperation("completed"));
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
  });

  it("refreshes holdings when work finishes on a tab that does not list it", async () => {
    // Strategies draws no activity rows, so the summary's own watch must refresh.
    renderWorkspace("strategies");
    expect(coreFeed).toBeUndefined();
    await observe(coreOperation("submitted"));
    await observe(coreOperation("completed"));
    expect(mocks.refreshPositions).toHaveBeenCalledWith(["core-movement"]);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledWith(101, ["cwlt_live"]);
  });

  it("refreshes holdings and cash when a delayed operation outcome changes", async () => {
    renderWorkspace();
    await observe(liveExit({ status: "submitted" }));
    await observe(liveExit());
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
    expect(mocks.refreshStrategies).not.toHaveBeenCalled();
  });

  it("refreshes queue balances at escrow confirmation, not submission or heartbeat", async () => {
    renderWorkspace();
    const submitted = liveExit({ status: "submitted", updatedAt: "2026-11-18T00:00:00Z" });
    await observe(submitted);
    await observe({ ...submitted, updatedAt: "2026-11-18T00:00:15Z" });
    expect(mocks.refreshPositions).not.toHaveBeenCalled();
    expect(mocks.refreshWalletBalances).not.toHaveBeenCalled();
    const settling = {
      ...submitted,
      status: "settling" as const,
      updatedAt: "2026-11-18T00:00:30Z",
    };
    await observe(settling);
    await observe({ ...settling, updatedAt: "2026-11-18T00:00:45Z" });
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
  });

  it("refreshes the shares a cancelled withdrawal returns, never as money paid", async () => {
    renderWorkspace();
    const exit = liveExit();
    await observe(exit);
    await observe({
      ...exit,
      status: "cancelled",
      nextAction: null,
      canCancel: false,
      result: exit.result && {
        ...exit.result,
        settlementOutcome: "cancelled",
        settledAmount: { mint: SHARE_MINT, value: "10" },
      },
    });
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("$10.00")).toBeNull();
    expect(liveStatus()).toBe("Active");
  });

  it("does not reread holdings or cash for a provider heartbeat", async () => {
    renderWorkspace();
    const operation = liveExit({ updatedAt: "2026-11-18T00:00:00Z" });
    await observe({ ...operation, status: "submitted" });
    await observe(operation);
    await observe({ ...operation, updatedAt: "2026-11-18T00:00:15Z" });
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
    await observe({ ...operation, status: "completed", updatedAt: "2026-11-18T00:00:30Z" });
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(2);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(2);
  });

  it("resolves an old exit missing from the feed in a shared batch and refreshes its exact wallet", async () => {
    vi.useFakeTimers();
    // This feed answers its own first read.
    swrCache = new Map();
    const pending = { ...coreOperation("settling"), createdAt: "2026-11-17T00:00:00Z" };
    const recent = Array.from({ length: 50 }, (_, index) => ({
      ...coreOperation("completed"),
      id: `recent-${index}`,
    }));
    let activeReads = 0;
    let finish: ((value: Operation) => void) | undefined;
    const response = new Promise<Operation>((resolve) => {
      finish = resolve;
    });
    const list = vi.spyOn(earnDashboardClient, "operations").mockImplementation(async (query) => {
      let responseCase: "selected" | "active" | "recent" = "recent";
      if (query?.operationIds) responseCase = "selected";
      else if (query?.status === "active") responseCase = "active";
      switch (responseCase) {
        case "selected":
          return { operations: [await response], nextCursor: null };
        case "active":
          return { operations: ++activeReads === 1 ? [pending] : [], nextCursor: null };
        case "recent":
          return { operations: recent, nextCursor: null };
        default: {
          const unexpected: never = responseCase;
          throw new Error(`Unexpected operations response: ${unexpected}`);
        }
      }
    });
    let poll: () => Promise<unknown> = async () => undefined;
    try {
      render(
        workspaceElement(
          "strategies",
          <LiveOperationsFeed
            operationId={pending.id}
            onPollReady={(read) => {
              poll = read;
            }}
          />
        )
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => poll());
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByTestId("observed-exit").textContent).toBe("settling");
      await act(async () => {
        finish?.(coreOperation("completed"));
        await response;
      });
      expect(screen.getByTestId("observed-exit").textContent).toBe("completed");
      expect(mocks.refreshPositions).toHaveBeenCalledExactlyOnceWith(["core-movement"]);
      expect(mocks.refreshWalletBalances).toHaveBeenCalledExactlyOnceWith(101, ["cwlt_live"]);
      await act(() => poll());
      expect(screen.getByTestId("observed-exit").textContent).toBe("absent");
    } finally {
      list.mockRestore();
    }
  });

  it("holds an exit opened in place at its footprint while the section's code loads", async () => {
    // The section's code loads once per page and stays loaded (module scope), so a split of its
    // own stands for a page that has opened none yet, whichever test ran first.
    const notLoaded = splitSection<WithdrawSectionProps>(() =>
      import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-withdraw-section").then(
        (module) => module.EarnWithdrawSection
      )
    );
    const position: EarnVaultPosition = {
      id: "earn_vault_position_retired",
      provider: "kamino",
      providerReference: "KvaultRetired111111111111111111111111111111",
      label: "Retired provider vault",
      custodyWalletId: "cwlt_live",
      tokenMint: USDC_MINT,
      shareMint: "ShareRetired1111111111111111111111111111111",
      createdAt: "2026-08-17T00:00:00.000Z",
      closedAt: null,
      feeSponsored: false,
      shares: "5",
      tokenValue: "5.25",
    };
    render(
      <EnglishTestI18n>
        <SplitSectionMount
          fallback={<EarnActionSectionSkeleton />}
          section={notLoaded}
          sectionProps={{
            initialPosition: position,
            onClose: () => undefined,
            operations: [],
            positions: [position],
            source: "shares",
            strategy: {
              name: "Retired provider vault",
              provider: "kamino",
              shareMint: position.shareMint,
              cluster: "devnet",
            },
            walletName: () => "Operating treasury",
          }}
        />
      </EnglishTestI18n>
    );

    // Mounted before its code arrives, it holds the section's footprint, never an empty gap.
    expect(document.querySelector("[data-earn-action-section-skeleton]")).not.toBeNull();
    expect(screen.queryByRole("region")).toBeNull();

    // The form takes its place once the code arrives.
    expect(
      await screen.findByRole("region", { name: "Withdraw from Retired provider vault" })
    ).toBeTruthy();
    expect(document.querySelector("[data-earn-action-section-skeleton]")).toBeNull();
  });

  it("renders live wallets, positions and the strategy catalogue", () => {
    renderWorkspace();

    expect(screen.getAllByText("Operating treasury").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(screen.queryByRole("heading", { name: "Custody wallets" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Active positions" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Available strategies" })).toBeTruthy();

    const vaultRows = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .filter((row): row is HTMLTableRowElement => row !== null);
    const vaultPositionRow = vaultRows.find((row) =>
      within(row).queryByRole("link", { name: "Withdraw" })
    );
    const vaultStrategyRow = vaultRows.find((row) => row.textContent?.includes("6.2%"));
    if (!vaultPositionRow || !vaultStrategyRow) {
      throw new Error("Expected separate vault position and strategy rows");
    }
    expect(vaultStrategyRow.textContent).toContain("6.2%");
    expect(within(vaultStrategyRow).queryByText("Available")).toBeNull();

    const activePositionsTable = vaultPositionRow.closest("table");
    if (!activePositionsTable) throw new Error("Expected the active positions table");
    expect(
      within(activePositionsTable)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["Position", "Balance", "Wallet", "Status", "Actions"]);
    // Status reads as words in its tone, not a pill: in its column, and under the balance on a
    // phone, where the column drops out.
    const statusWords = within(vaultPositionRow).getAllByText("Active");
    expect(statusWords).toHaveLength(2);
    for (const word of statusWords) expect(word.className).toContain("text-success");
    expect(
      statusWords.some((word) => word.closest("td")?.querySelector("[data-earn-vault-balance]"))
    ).toBe(true);

    // PRO-1723: the summary totals what is in strategies above the tables. The retired vault is
    // off the shelf, so it is listed under No longer offered and left out of the figure.
    expect(screen.getByText("est. APY")).toBeTruthy();
    expect(summaryFigure()).toBe("$125.25");
    expect(screen.queryByText("kUSDC")).toBeNull();
    expect(screen.queryByText("119.5")).toBeNull();
    expect(within(section("Active positions")).queryByText("Retired provider vault")).toBeNull();
    const retired = section("No longer offered");
    expect(within(retired).getByText("Retired provider vault")).toBeTruthy();
    expect(within(retired).getByRole("button", { name: "Withdraw" })).toBeTruthy();
    expect(screen.queryByText("Exited provider vault")).toBeNull();

    // The exit verb is LIVE (PRO-1702) and takes no availability gate: money
    // out beats money off. A strategy the shelf lists takes its exit and its
    // deposit on its record page, where both open in place.
    expect(
      within(vaultPositionRow).getByRole("link", { name: "Withdraw" }).getAttribute("href")
    ).toBe(LIVE_WITHDRAW_HREF);
    expect(
      within(vaultStrategyRow).getByRole("link", { name: "Deposit" }).getAttribute("href")
    ).toBe(LIVE_DEPOSIT_HREF);
  });

  it("shows a read-only member every holding and no money action", async () => {
    // The API refuses a viewer's writes, so no money action is offered.
    mocks.canWrite = false;
    const view = renderWorkspace();

    expect(screen.getAllByText("Steakhouse USDC").length).toBeGreaterThan(0);
    expect(screen.getByText("Retired provider vault")).toBeTruthy();
    expect(summaryFigure()).toBe("$125.25");
    for (const name of ["Deposit", "Withdraw"]) {
      expect(screen.queryByRole("link", { name })).toBeNull();
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    // A pending withdrawal reads the same, with no Cancel.
    await publishFeed([liveExit()]);
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
    expect(screen.queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
    // A review opened from Activity can be read and closed, never acted on.
    view.rerender(workspaceElement("movements"));
    act(() => coreFeed?.onReview(liveExit()));
    await waitFor(() => expect(mocks.review?.operation.id).toBe("live-exit"));
    expect(mocks.review?.canAct).toBe(false);
  });

  it("reads each position's status from the feed, in its movement's word alone", async () => {
    renderWorkspace();
    expect(liveStatus()).toBe("Active");

    await publishFeed([liveExit({ status: "submitted" })]);
    expect(liveStatus()).toBe("Withdrawing");
    // A second exit while the first is under way withdraws more, on the same record page.
    expect(
      within(liveRow()).getByRole("link", { name: "Withdraw more" }).getAttribute("href")
    ).toBe(LIVE_WITHDRAW_HREF);
    expect(within(liveRow()).queryByRole("link", { name: "Withdraw" })).toBeNull();
  });

  it.each([
    ["fulfillable", "Withdrawal pending$100.00"],
    ["expired_cancelable", "Withdrawal expired$100.00"],
    ["cancelling", "Cancelling"],
    ["closed_or_unknown", "Checking outcome"],
  ] as const)("says where a %s withdrawal request stands", async (status, reads) => {
    renderWorkspace();
    const exit = testPendingWithdrawal({ id: "live-exit" }, "solver_queue");
    await publishFeed([
      leaving("live", {
        ...exit,
        cancelRequestedAt: status === "cancelling" ? "2026-11-25T00:00:00Z" : null,
        result: exit.result && {
          ...exit.result,
          withdrawalRequest: {
            status,
            paymentCanStartAt: "2026-11-18T00:00:00Z",
            sharesRecoverableAfter: "2026-11-25T00:00:00Z",
          },
        },
      }),
    ]);
    expect(liveStatus()).toBe(reads);
  });

  it("reads a top-up on the position it adds to before SDP records it", async () => {
    renderWorkspace();
    const topUp = failedDeposit({
      id: "unsigned-top-up",
      status: "awaiting_signature",
      nextAction: { type: "wait", reason: "Waiting for a signature" },
      error: null,
    });

    // SDP names a deposit's position once it lands; until then its wallet and strategy do.
    await publishFeed([topUp]);
    expect(liveStatus()).toBe("Depositing");

    // An exit started after it is the newer movement, so the row reads that one.
    await publishFeed([topUp, liveExit({ createdAt: "2026-11-19T00:00:00Z" })]);
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
  });

  it("keeps a position its par intermediate still funds and offers only its par redemption", async () => {
    mocks.exitedPositionParIntermediate = {
      mint: "wYLDS111111111111111111111111111111111111111",
      amount: "2000",
      withdrawableAmount: "2000",
      tokenValue: "2000",
    };
    renderWorkspace();

    const residualRow = screen
      .getAllByText("Exited provider vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.querySelector("[data-earn-vault-par-intermediate]"));
    if (!residualRow) throw new Error("Expected the residual position row");
    expect(residualRow.querySelector("[data-earn-vault-par-intermediate]")?.textContent).toBe(
      "Includes $2,000.00 in wYLDS"
    );
    expect(within(residualRow).getByText("$2,000.00")).toBeTruthy();
    expect(within(residualRow).queryByRole("button", { name: "Withdraw" })).toBeNull();
    // Its vault is off the shelf: listed under No longer offered, out of In strategies.
    const retired = section("No longer offered");
    expect(residualRow.closest("section")).toBe(retired);
    expect(summaryFigure()).toBe("$125.25");

    // No shelf lists its strategy, so no record page takes the redemption: it opens in place,
    // under the table, as a redemption of the intermediate rather than of shares.
    const redeem = within(residualRow).getByRole("button", { name: "Redeem wYLDS" });
    await userEvent.setup().click(redeem);
    const exit = await within(retired).findByRole("region", {
      name: /^Redeem .+ from Exited provider vault$/,
    });
    expect(redeem.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(within(exit).getByRole("heading"));
    expect(screen.queryByRole("dialog")).toBeNull();

    // A phone has one line there, which a pending withdrawal takes from the intermediate.
    await publishFeed([leaving("exited", testPendingWithdrawal({ id: "exited-exit" }))]);
    expect(residualRow.querySelector("[data-earn-vault-par-slot]")?.textContent).toBe(
      "Withdrawal pendingIncludes $2,000.00 in wYLDS"
    );
  });

  // A position's mark draws the token it holds; its strategy's draws USDC, which it lists.
  it.each([
    ["USDC", "0.001", "<$0.01", "USDC", { position: true, strategy: true }],
    ["USDG", "1234.569", "$1,234.56", "USDG", { position: true, strategy: false }],
    ["USDY", "1234.569", "1,234.56 USDY", "No USD price", { position: false, strategy: false }],
  ] as const)(
    "values a held %s by its own mint in both tables, naming it where the mark can't",
    (symbol, value, figure, note, spokenOnly) => {
      mocks.livePositionTokenMint = requiredWellKnownMint(symbol, "mainnet-beta");
      mocks.livePositionTokenValue = value;
      renderWorkspace();

      const strategy = devnetStrategyRow("Steakhouse USDC");
      if (!strategy) throw new Error("Expected the strategy row");
      for (const [row, isSpokenOnly] of [
        [liveRow(), spokenOnly.position],
        [strategy, spokenOnly.strategy],
      ] as const) {
        const cell = within(row).getAllByRole("cell")[1];
        if (!cell) throw new Error("Expected a holding");
        expect(within(cell).getByText(figure)).toBeTruthy();
        expect(within(cell).getByText(note).classList.contains("sr-only")).toBe(isSpokenOnly);
      }
    }
  );

  it("renders strategy columns with the provider under each strategy and liquidity in words", () => {
    renderWorkspace();

    const instantRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!instantRow) throw new Error("Expected the instant strategy row");
    expect(within(instantRow).getByText("Kamino · Devnet")).toBeTruthy();
    expect(within(instantRow).getByText("Instant")).toBeTruthy();
    expect(within(instantRow).getAllByRole("cell")).toHaveLength(6);

    const strategyTable = instantRow.closest("table");
    if (!strategyTable) throw new Error("Expected the available strategies table");
    expect(
      within(strategyTable)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["Strategy", "Your position", "APY", "TVL", "Liquidity", "Actions"]);
    expect(within(instantRow).getByText("$12.3M")).toBeTruthy();
    const held = within(instantRow).getAllByRole("cell")[1];
    if (!held) throw new Error("Expected Your position");
    expect(within(held).getByText("$125.25")).toBeTruthy();
    expect(within(held).getByText("USDC").classList.contains("sr-only")).toBe(true);

    const delayedRow = screen.getByText("Veda Treasury Fund").closest("tr");
    if (!delayedRow) throw new Error("Expected the delayed strategy row");
    expect(within(delayedRow).getByText("Veda · Devnet")).toBeTruthy();
    // Liquidity names Veda's share lock as a lock: never T+N, which would say when a
    // withdrawal pays, and never a capped instant amount.
    expect(within(delayedRow).getByText("7-day share lock")).toBeTruthy();
    expect(within(delayedRow).queryByText(/T\+/)).toBeNull();
    // No position and no observed APY render the placeholder, never a fabricated figure.
    const cells = within(delayedRow).getAllByRole("cell");
    expect(cells[1]?.textContent).toBe("\u2014");
    expect(cells[2]?.textContent).toBe("\u2014");
    expect(delayedRow.textContent).not.toMatch(/\d%/);
  });

  it("links a vault with holdings to its record, without an unexplained deployment figure", () => {
    mocks.composition = {
      asOf: "2026-09-14T17:53:52.895Z",
      fetchedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      allocations: [{ reserve: "reserve-1", marketName: "SOL/BTC Market", actualPct: "100" }],
      unallocated: { pct: "0" },
    };
    renderWorkspace();

    const mainnetRow = screen
      .getAllByText("Kamino JLP Vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("8.1%"));
    if (!mainnetRow) throw new Error("Expected the mainnet mirror strategy row");
    // The composition lives on the record; the row states no deployment figure of its own.
    expect(within(mainnetRow).queryByText(/deployed/)).toBeNull();
    expect(within(mainnetRow).queryByRole("button", { name: /Show details/ })).toBeNull();
    const link = within(mainnetRow).getByRole("link", { name: /Kamino JLP Vault/ });
    expect(link.getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_mainnet_mirror"
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("links every row to its record, whatever it reports beyond the row", () => {
    renderWorkspace();

    // The devnet shelf's instant row shares the mainnet mirror's name: pick
    // the devnet row by its own observed APY. Discovery has no snapshot for
    // it, so its detail line is the provider and network alone.
    const instantRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!instantRow) throw new Error("Expected the instant strategy row");
    const strategyCell = within(instantRow).getAllByRole("cell")[0];
    if (!strategyCell) throw new Error("Expected the strategy cell");
    expect(within(strategyCell).getByText("Kamino · Devnet")).toBeTruthy();
    expect(
      within(strategyCell)
        .getByRole("link", { name: /Steakhouse USDC/ })
        .getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/markets/earn/earn_strategy_live");

    // A vault that reports nothing beyond its row still has a record to open.
    const delayedRow = screen.getByText("Veda Treasury Fund").closest("tr");
    if (!delayedRow) throw new Error("Expected the delayed strategy row");
    expect(within(delayedRow).getByText("Veda · Devnet")).toBeTruthy();
    expect(
      within(delayedRow)
        .getByRole("link", { name: /Veda Treasury Fund/ })
        .getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/markets/earn/earn_strategy_delayed_fund");
    // The row's actions stay their own controls, never inside the link.
    for (const row of [instantRow, delayedRow]) {
      for (const button of within(row).queryAllByRole("button")) {
        expect(button.closest("a")).toBeNull();
      }
    }
  });

  it("keeps positions newest first until sorted by balance", async () => {
    // Two holdings off the shelf: the retired vault and one its par intermediate still funds.
    mocks.exitedPositionParIntermediate = {
      mint: "wYLDS111111111111111111111111111111111111111",
      amount: "2000",
      withdrawableAmount: "2000",
      tokenValue: "2000",
    };
    const user = userEvent.setup();
    renderWorkspace();

    const table = section("No longer offered").querySelector("table");
    if (!table) throw new Error("Expected the no longer offered table");
    const balanceHeader = within(table).getByRole("columnheader", { name: "Balance" });
    // The API's order, newest first: a balance that changes under an action never moves its row.
    expect(balanceHeader.getAttribute("aria-sort")).toBe("none");
    expect(firstColumn(table)).toEqual([
      "Retired provider vaultOperating treasuryKamino · USDC",
      "Exited provider vaultOperating treasuryKamino · USDC",
    ]);

    await user.click(within(table).getByRole("button", { name: "Balance" }));
    expect(balanceHeader.getAttribute("aria-sort")).toBe("descending");
    expect(firstColumn(table)).toEqual([
      "Exited provider vaultOperating treasuryKamino · USDC",
      "Retired provider vaultOperating treasuryKamino · USDC",
    ]);

    await user.click(within(table).getByRole("button", { name: "Balance" }));
    expect(balanceHeader.getAttribute("aria-sort")).toBe("ascending");
    expect(firstColumn(table)).toEqual([
      "Retired provider vaultOperating treasuryKamino · USDC",
      "Exited provider vaultOperating treasuryKamino · USDC",
    ]);
  });

  it("lists strategies held first, then by name, and sorts by APY or TVL with unavailable values last", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const sortBy = async (name: string) => {
      await user.click(screen.getByRole("combobox", { name: "Sort" }));
      await user.click(await screen.findByRole("option", { name }));
    };
    // Sandbox lists its own Devnet shelf first; the Mainnet preview stays below whatever the sort.
    expect(firstColumn(strategiesTable())).toEqual([
      "Steakhouse USDCKamino · Devnet",
      "Allez USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
      "Allez USDCKamino",
      "Kamino JLP VaultKamino",
      "Steakhouse USDCKamino",
    ]);

    await sortBy("APY");
    expect(firstColumn(strategiesTable())).toEqual([
      "Steakhouse USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Allez USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
      "Kamino JLP VaultKamino",
      "Steakhouse USDCKamino",
      "Allez USDCKamino",
    ]);

    await sortBy("TVL");
    expect(firstColumn(strategiesTable())).toEqual([
      "Allez USDCKamino · Devnet",
      "Steakhouse USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
      "Steakhouse USDCKamino",
      "Kamino JLP VaultKamino",
      "Allez USDCKamino",
    ]);

    await sortBy("Name");
    expect(firstColumn(strategiesTable())).toEqual([
      "Allez USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Steakhouse USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
      "Allez USDCKamino",
      "Kamino JLP VaultKamino",
      "Steakhouse USDCKamino",
    ]);
  });

  it("composes filters and search in the same table, and clears them when nothing matches", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const table = strategiesTable();
    const toolbar = section("Available strategies");
    // The real menu: Filter opens it, a filter's name opens its choices, a choice closes it.
    // The choice is a plain click: jsdom has no layout, so moving the pointer off the submenu's
    // trigger closes the submenu before a pointer click lands (as in @sdp/ui's own menu test).
    const choose = async (filter: string, choice: string) => {
      await user.click(within(toolbar).getByRole("button", { name: /^Filter/ }));
      await user.click(await screen.findByRole("menuitem", { name: new RegExp(`^${filter}`) }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: choice }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    const names = () => firstColumn(strategiesTable());

    await choose("Asset class", "Real-world assets");
    expect(names()).toEqual(["Veda Treasury FundVeda · Devnet"]);
    await choose("Asset class", "Any");
    await choose("Provider", "Kamino");
    expect(names()).not.toContain("Veda Treasury FundVeda · Devnet");
    await choose("Holding", "Held");
    expect(names()).toEqual(["Steakhouse USDCKamino · Devnet"]);
    await choose("Holding", "Not held");
    await user.type(
      screen.getByRole("searchbox", { name: "Search strategy or provider" }),
      "allez"
    );
    expect(names()).toEqual(["Allez USDCKamino · Devnet", "Allez USDCKamino"]);
    // A filter, a search or a sort only reorders the rows: the table stays the same element.
    expect(strategiesTable()).toBe(table);

    await choose("Holding", "Held");
    expect(screen.getByText("No strategies match")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(names()).toHaveLength(8);
  });

  it("reads an unreadable wallet balance as unavailable across every figure, never zero", () => {
    mocks.walletBalances = undefined;
    renderWorkspace();

    expect(screen.getByLabelText("A wallet balance could not be read")).toBeTruthy();
    // Deployed goes unavailable too: an unread wallet may hold a receipt token
    // with no recorded position, so the recorded sum is not a certified total.
    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
    expect(screen.queryByLabelText("$130.50 in open vault positions")).toBeNull();
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("$2,500.00")).toBeNull();
    expect(screen.queryByText("100.0%")).toBeNull();
    // And the strategy rows stop claiming an absence they cannot support.
    expect(screen.queryByText("No active position")).toBeNull();
  });

  it("counts a Mainnet swap source in supported stablecoins", () => {
    mocks.environment = "production";
    mocks.walletBalances = [
      {
        token: "PYUSD",
        mint: WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address,
        amount: "40000000",
        uiAmount: "40",
        decimals: 6,
      },
      {
        token: "ACME",
        mint: "Issued11111111111111111111111111111111111111",
        amount: "1000000000",
        uiAmount: "1000",
        decimals: 6,
        usdPrice: 1,
      },
    ];
    renderWorkspace();

    expect(screen.getByText("supported stablecoins").previousElementSibling?.textContent).toBe(
      "$40.00"
    );
  });

  it("counts on Sandbox only the stablecoins a Devnet strategy takes", () => {
    // Swaps run on mainnet only, so a devnet deposit starts from a mint its strategy takes.
    mocks.walletBalances = [
      { token: "USDC", mint: USDC_MINT, amount: "40000000", uiAmount: "40", decimals: 6 },
      {
        token: "ACME",
        mint: "Issued11111111111111111111111111111111111111",
        amount: "1000000000",
        uiAmount: "1000",
        decimals: 6,
        usdPrice: 1,
      },
    ];
    renderWorkspace();

    expect(screen.getByText("supported stablecoins").previousElementSibling?.textContent).toBe(
      "$40.00"
    );
    expect(
      screen.getByLabelText(
        "Wallet balances in stablecoins supported by these strategies. Deposit options depend on the wallet and available swap routes."
      )
    ).toBeTruthy();
    expect(screen.queryByText("$1,040.00")).toBeNull();
  });

  it("says beside an empty positions list that a wallet holds shares deposited outside SDP", () => {
    mocks.positionsEmpty = true;
    mocks.walletBalances = [
      { token: "USDC", mint: USDC_MINT, amount: "2500000000", uiAmount: "2500", decimals: 6 },
      {
        token: "kPYUSD",
        mint: CATALOGUE_SHARE_MINT,
        amount: "7000000",
        uiAmount: "7",
        decimals: 6,
      },
    ];
    renderWorkspace();

    expect(screen.getByText("No positions yet")).toBeTruthy();
    expect(screen.getByText("A wallet holds shares deposited outside SDP.")).toBeTruthy();
    expect(screen.getByLabelText("Excludes shares deposited outside SDP.")).toBeTruthy();
    expect(screen.queryByText("Positions may be incomplete")).toBeNull();
  });

  it("never claims an empty positions list while no read says which tokens are shares", () => {
    // "No positions yet" is a claim of absence like any other.
    mocks.positionsEmpty = true;
    mocks.strategiesStaleError = true;
    renderWorkspace();

    expect(screen.getByText("Positions may be incomplete")).toBeTruthy();
    expect(screen.getByText("Refresh to try again.")).toBeTruthy();
    expect(screen.queryByText("No positions yet")).toBeNull();
    expect(screen.queryByText(/outside SDP/)).toBeNull();
  });

  it("never says shares SDP just withdrew were deposited outside it", () => {
    const view = renderWorkspace();
    // The positions read lands first, so the wallet still shows what the closed position held.
    mocks.positionsEmpty = true;
    view.rerender(workspaceElement());
    expect(summaryFigure()).toBe("$0.00");
    expect(screen.queryByLabelText("Excludes shares deposited outside SDP.")).toBeNull();
    expect(screen.queryByText(/outside SDP/)).toBeNull();

    // Shares left in the wallet once the withdrawn ones have gone are not that position's.
    mocks.walletBalances = mocks.walletBalances?.map((balance) =>
      balance.mint === SHARE_MINT ? { ...balance, amount: "5000000", uiAmount: "5" } : balance
    );
    view.rerender(workspaceElement());
    expect(screen.getByLabelText("Excludes shares deposited outside SDP.")).toBeTruthy();
    expect(devnetStrategyRow("Steakhouse USDC")?.textContent).toContain("Outside SDP");
  });

  it("never says so either while only another wallet is read again", () => {
    const usdc = (amount: string) => [
      { token: "USDC", mint: USDC_MINT, amount: `${amount}000000`, uiAmount: amount, decimals: 6 },
    ];
    mocks.secondWalletBalances = usdc("10");
    const view = renderWorkspace();
    mocks.positionsEmpty = true;
    view.rerender(workspaceElement());

    // A movement of the second wallet settles, and reads that wallet alone.
    mocks.secondWalletBalances = usdc("20");
    view.rerender(workspaceElement());
    expect(screen.queryByText(/outside SDP/)).toBeNull();
    expect(devnetStrategyRow("Steakhouse USDC")?.textContent).not.toContain("Outside SDP");

    // The first wallet's own read can answer from a cache older than the withdrawal.
    mocks.walletBalances = mocks.walletBalances?.map((balance) => ({ ...balance }));
    view.rerender(workspaceElement());
    expect(screen.queryByLabelText("Excludes shares deposited outside SDP.")).toBeNull();
    expect(screen.queryByText(/outside SDP/)).toBeNull();
  });

  it("keeps what SDP recorded while another wallet holds shares deposited outside SDP", () => {
    // The live wallet's position in this vault is recorded; the reserve wallet holds the same
    // vault's shares with no row behind them.
    mocks.secondWalletBalances = [
      { token: "kUSDC", mint: SHARE_MINT, amount: "5000000", uiAmount: "5", decimals: 6 },
    ];
    renderWorkspace();

    const usdcRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!usdcRow) throw new Error("Expected the USDC strategy row");
    expect(usdcRow.textContent).toContain("$125.25");
    expect(usdcRow.textContent).not.toContain("Live value unavailable");
    expect(summaryFigure()).toBe("$125.25");
    expect(screen.getByLabelText("Excludes shares deposited outside SDP.")).toBeTruthy();
  });

  it("says nothing it cannot witness when the wallet read fails outright", () => {
    mocks.walletsError = true;
    renderWorkspace();

    expect(screen.getByLabelText("A wallet balance could not be read")).toBeTruthy();
    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("No active position")).toBeNull();
    // No bar without a share: an empty track would read as 0% deployed.
    expect(screen.queryByTestId("holdings-allocation-bar")).toBeNull();
  });

  it("never reads held cash as vault shares when a catalogue row claims a stable mint", () => {
    // A corrupt or mis-synced row must not turn the wallet's USDC into shares no
    // position records, which the summary would say it leaves out.
    mocks.corruptStableShareMint = true;
    renderWorkspace();

    expect(summaryFigure()).toBe("$125.25");
    expect(screen.queryByLabelText("Excludes shares deposited outside SDP.")).toBeNull();
    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
  });

  it("renders no allocation bar when the split is unavailable", () => {
    mocks.livePositionTokenValue = undefined;
    renderWorkspace();

    expect(screen.queryByTestId("holdings-allocation-bar")).toBeNull();
  });

  it("renders the summary hero and stat line without the legacy allocation bar", () => {
    renderWorkspace();

    expect(screen.queryByTestId("holdings-allocation-bar")).toBeNull();
    expect(screen.getByRole("heading", { name: "In strategies" })).toBeTruthy();
    expect(screen.getByText("est. APY")).toBeTruthy();
    expect(screen.getByText("supported stablecoins")).toBeTruthy();
    expect(screen.getByText("est. earnings")).toBeTruthy();
  });

  it("says what keeps est. APY from an average: wYLDS, or a value or rate still missing", () => {
    renderWorkspace();
    expect(screen.getByLabelText("Value-weighted live rate across open positions")).toBeTruthy();
    cleanup();

    // Every position has a live value and rate here.
    mocks.livePositionParIntermediate = {
      mint: "wYLDS111111111111111111111111111111111111111",
      amount: "10",
      withdrawableAmount: "10",
      tokenValue: "10",
    };
    renderWorkspace();
    expect(summaryFigure()).toBe("$135.25");
    expect(
      screen.getByLabelText("A position holds wYLDS, and SDP has no rate for it.")
    ).toBeTruthy();
    cleanup();

    mocks.livePositionTokenValue = undefined;
    renderWorkspace();
    expect(
      screen.getByLabelText("Shows once every position has a live value and rate.")
    ).toBeTruthy();
  });

  it("keeps a sub-cent change in the est. earnings hint and the balance unchanged", () => {
    mocks.positionSummary = liveStrategySummary("-0.000001", "125.250001");
    renderWorkspace();

    expect(earnedReading()).toBe("≈$0.00");
    expect(
      screen.getByRole("button", {
        name: /Estimated earnings are −\$0\.000001\. For each open position, we count only funds deposited through SDP since its last full exit\./,
      })
    ).toBeDefined();
    expect(summaryFigure()).toBe("$125.25");
  });

  it("holds only est. earnings while the API withholds them after settlement", () => {
    // The API states the live value and cost basis but withholds earned for 30 s after a
    // movement settles.
    mocks.positionSummary = liveStrategySummary(null);
    renderWorkspace();

    const earned = screen.getByText("est. earnings").closest("div");
    if (!earned) throw new Error("Expected the est. earnings reading");
    expect(within(earned).getByRole("status").textContent).toBe("Updating balance…");
    // In strategies, APY and cash never wait on earned.
    expect(summaryFigure()).toBe("$125.25");
    expect(section("In strategies").querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it("holds est. earnings while a targeted read withholds a summary read mid-deposit", () => {
    // A poll landed while the deposit settled, so the last certified summary has no cost basis;
    // the deposit's targeted read then withholds the summary until the next full read.
    mocks.positionLastCertifiedSummary = liveStrategySummary(null, null);
    renderWorkspace();

    const earned = screen.getByText("est. earnings").closest("div");
    if (!earned) throw new Error("Expected the est. earnings reading");
    expect(within(earned).getByRole("status").textContent).toBe("Updating balance…");
    expect(summaryFigure()).toBe("$125.25");
  });

  it("holds est. earnings from a read mid-deposit until a read after the deposit", async () => {
    // A poll landed while SDP confirmed a deposit, so the read states no cost basis for its
    // strategy. Unexplained, that reads as unavailable.
    const midDeposit = liveStrategySummary(null, null);
    mocks.positionSummary = midDeposit;
    const view = renderWorkspace();
    expect(earnedReading()).toBe("—");
    const deposit = liveDeposit("submitted");
    await observe(deposit);
    expect(earnedReading()).toBe("Updating balance…");

    // The feed reports the deposit done, and its settlement refresh lands without a summary
    // change here: the read from before still waits on the deposit.
    await observe({ ...deposit, status: "completed", nextAction: null });
    expect(mocks.refreshPositions).toHaveBeenCalledWith(["core-movement"]);
    expect(earnedReading()).toBe("Updating balance…");

    // The targeted read withholds the summary, carrying the one read mid-deposit.
    mocks.positionSummary = undefined;
    mocks.positionLastCertifiedSummary = midDeposit;
    view.rerender(workspaceElement());
    expect(earnedReading()).toBe("Updating balance…");

    // The next full read states the figure.
    mocks.positionSummary = liveStrategySummary("0.25");
    mocks.positionLastCertifiedSummary = undefined;
    view.rerender(workspaceElement());
    expect(earnedReading()).toBe("+$0.25");
  });

  it("holds est. earnings after a deposit fails until the next read", async () => {
    // A failed deposit starts no settlement refresh, so the read from before it waits on the
    // next poll rather than reading as unavailable.
    mocks.positionSummary = liveStrategySummary(null, null);
    const view = renderWorkspace();
    const deposit = liveDeposit("submitted");
    await observe(deposit);
    await observe({
      ...deposit,
      status: "failed",
      nextAction: null,
      error: { code: "TRANSACTION_FAILED", message: "The transaction failed onchain." },
    });
    expect(mocks.refreshPositions).not.toHaveBeenCalled();
    expect(earnedReading()).toBe("Updating balance…");

    mocks.positionSummary = liveStrategySummary("0.25");
    view.rerender(workspaceElement());
    expect(earnedReading()).toBe("+$0.25");
  });

  it("leaves est. earnings unavailable once a withdrawal waits on its provider", async () => {
    mocks.positionSummary = liveStrategySummary(null, null);
    const view = renderWorkspace();
    await observe(liveExit({ status: "submitted" }));
    expect(earnedReading()).toBe("Updating balance…");

    // An open provider request keeps the ledger from stating the principal for days.
    await observe(liveExit());
    expect(earnedReading()).toBe("—");

    // The API's totals leave out a position whose every share is there, so they are the rest's.
    mocks.positionSummary = liveStrategySummary("0.25");
    view.rerender(workspaceElement());
    expect(earnedReading()).toBe("—");
  });

  it("treats a catalogue row with no share mint as an incomplete vocabulary", () => {
    // A row that never named its share mint contributes nothing to the
    // vocabulary, so a real vault behind it is unnameable and no deployed
    // figure can be certified.
    mocks.strategyMissingShareMint = true;
    renderWorkspace();

    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Shows once strategies load")).toBeTruthy();
    expect(screen.queryByText("5.0%")).toBeNull();
  });

  it("treats a stale catalogue behind a failed revalidation as incomplete", () => {
    // SWR keeps the stale rows and sets the error. Stale means possibly
    // MISSING a newly added strategy's share mint, so no deployed figure can
    // be certified. The strategy card keeps its mainnet shelf and surfaces the
    // failed Devnet refresh without leaving stale Devnet deposit actions open.
    mocks.strategiesStaleError = true;
    renderWorkspace();

    // Stale rows cannot say which mints a Devnet strategy takes either, so both figures wait.
    expect(screen.getAllByLabelText("Shows once strategies load")).toHaveLength(2);
    expect(screen.queryByText("5.0%")).toBeNull();
    expect(screen.queryByText("95.0%")).toBeNull();
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
  });

  it("keeps a deployed wallet honest when the positions read fails", () => {
    mocks.positionsError = true;
    renderWorkspace();

    expect(within(livePositionRow()).getByText("$125.25")).toBeTruthy();
    expect(within(livePositionRow()).getByText("Last verified balance")).toBeTruthy();
    expect(livePositionRow().querySelector('[data-earn-vault-balance="stale"]')).toBeTruthy();

    // Summary side: deployed unavailable, never zero.
    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
  });

  it("never erases a receipt-token holding that no recorded position accounts for", () => {
    // kPYUSD's mint is known only from the strategy catalogue and has no
    // position row (deposited outside SDP), so it is not cash. The summary
    // keeps what SDP recorded and says what that leaves out. Also pins the
    // catalogue half of the share-mint union: drop it and nothing says so.
    mocks.walletBalances = [
      { token: "USDC", mint: USDC_MINT, amount: "2500000000", uiAmount: "2500", decimals: 6 },
      { token: "kUSDC", mint: SHARE_MINT, amount: "119500000", uiAmount: "119.5", decimals: 6 },
      {
        token: "kPYUSD",
        mint: CATALOGUE_SHARE_MINT,
        amount: "7000000",
        uiAmount: "7",
        decimals: 6,
      },
    ];
    renderWorkspace();

    expect(summaryFigure()).toBe("$125.25");
    expect(screen.getByLabelText("Excludes shares deposited outside SDP.")).toBeTruthy();
    expect(screen.queryByLabelText("A position value could not be read")).toBeNull();

    // The strategy row must not contradict it with "No active position".
    const catalogueOnlyRow = devnetStrategyRow("Allez USDC");
    if (!catalogueOnlyRow) throw new Error("Expected the catalogue-only strategy row");
    expect(catalogueOnlyRow.textContent).toContain("Outside SDP");
    expect(catalogueOnlyRow.textContent).not.toContain("No active position");
    expect(screen.queryByText("kPYUSD")).toBeNull();
  });

  it("reports every money figure as unavailable while the strategy catalogue is not", () => {
    // The catalogue is the only witness that a token with no position row is a
    // receipt, so nothing deployed can be certified without it.
    mocks.strategiesUnavailable = true;
    renderWorkspace();

    expect(screen.getAllByLabelText("Shows once strategies load")).toHaveLength(2);
    expect(screen.queryByText("5.0%")).toBeNull();
    expect(screen.queryByText("95.0%")).toBeNull();
    expect(summaryFigure()).toBe("\u2014");
    // The wallet card must agree rather than showing a confident total.
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
  });

  it("renders the empty-float caption for a readable empty treasury", () => {
    mocks.positionsEmpty = true;
    mocks.walletBalances = [];
    renderWorkspace();

    // Readable zeros are real zeros; only the shares stay unallocated.
    expect(screen.getAllByText("$0.00").length).toBeGreaterThan(0);
    expect(screen.getByText("est. APY")).toBeTruthy();
  });

  it("reads an unhydratable position as unavailable in the summary, never zero", () => {
    mocks.livePositionTokenValue = undefined;
    renderWorkspace();

    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("0.0%")).toBeNull();
    expect(screen.queryByText("100.0%")).toBeNull();
    // The wallet's deployed line refuses a partial total for the same reason:
    // the one readable value appears only as that position's own balance,
    // never as a wallet or summary total.
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
    const readableValues = screen.getAllByText("$5.25");
    expect(readableValues.length).toBeGreaterThan(0);
    expect(readableValues.every((el) => el.closest("[data-earn-vault-balance]") !== null)).toBe(
      true
    );
  });

  it("opens an exit in place on a row no record page takes, and closes it from either end", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    // A strategy the shelf lists takes its exit on its record page.
    expect(
      within(livePositionRow()).getByRole("link", { name: "Withdraw" }).getAttribute("href")
    ).toBe(LIVE_WITHDRAW_HREF);

    // No shelf lists the retired vault's strategy, so its exit opens under its own table.
    const retired = section("No longer offered");
    const toggle = within(retired).getByRole("button", { name: "Withdraw" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await user.click(toggle);
    const name = "Withdraw from Retired provider vault";
    const exit = await within(retired).findByRole("region", { name });
    const frame = exit.closest("[data-earn-section-frame]");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(frame?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(within(exit).getByRole("heading", { name }));
    expect(section("Active positions").querySelector("[data-earn-action-section]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Its toggle closes it: the section goes inert as it leaves.
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(frame?.hasAttribute("inert")).toBe(true);

    // So does its Cancel, which hands focus back to the toggle.
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const reopened = await within(retired).findByRole("region", { name });
    const reopenedFrame = reopened.closest("[data-earn-section-frame]");
    expect(reopenedFrame?.hasAttribute("inert")).toBe(false);
    await user.click(within(reopened).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(reopenedFrame?.hasAttribute("inert")).toBe(true);
  });

  // Without Web Animations (jsdom, or reduced motion) the exit ends at once, and the section
  // still leaves the page.
  it("takes a closed exit off the page", async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const toggle = within(section("No longer offered")).getByRole("button", { name: "Withdraw" });

    await user.click(toggle);
    const exit = await screen.findByRole("region", {
      name: "Withdraw from Retired provider vault",
    });
    await user.click(toggle);
    await waitFor(() => expect(exit.isConnected).toBe(false));
  });

  it("lists a failed deposit under Needs action until a newer attempt replaces it", async () => {
    renderWorkspace();
    expect(screen.queryByRole("heading", { name: NEEDS_ACTION_HEADING })).toBeNull();

    await publishFeed([failedDeposit()]);
    const block = screen.getByRole("heading", { name: "1 action required" }).closest("section");
    if (!block) throw new Error("Expected the Needs action block");
    // Deposit is on the strategy's record, so the failure opens it.
    const row = within(block).getByRole("link");
    expect(row.getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_live"
    );
    expect(within(row).getByText("Steakhouse USDC")).toBeTruthy();
    // Beside the name, or under the amount in a narrow container.
    expect(within(row).getAllByText("Deposit failed")).toHaveLength(2);
    expect(within(row).getByText("$400.00 USDC")).toBeTruthy();
    expect(
      within(row).getByText("Operating treasury · The wallet was short of SOL for the fee.")
    ).toBeTruthy();

    // The next read carries the retry, so the failure leaves without a reload.
    await publishFeed([
      failedDeposit({
        id: "retried-deposit",
        status: "completed",
        error: null,
        createdAt: "2026-11-19T00:00:00Z",
      }),
      failedDeposit(),
    ]);
    expect(screen.queryByRole("heading", { name: NEEDS_ACTION_HEADING })).toBeNull();
  });

  it("shows a viewer no Needs action, since each item waits on an action", async () => {
    mocks.canWrite = false;
    renderWorkspace();
    await publishFeed([failedDeposit()]);
    expect(screen.queryByRole("heading", { name: NEEDS_ACTION_HEADING })).toBeNull();
    expect(tabCounts.get("strategies")).toBeNull();
  });

  it("counts Needs action beside the Strategies tab on Strategies and Movements alike", async () => {
    const view = renderWorkspace();
    expect(tabCounts.get("strategies")).toBeNull();

    await publishFeed([failedDeposit()]);
    expect(tabCounts.get("strategies")).toEqual({ count: 1, label: "needs action" });
    // Movements is the same workspace, so the count stays while it is open.
    view.rerender(workspaceElement("movements"));
    expect(tabCounts.get("strategies")).toEqual({ count: 1, label: "needs action" });

    // The retry resolves the only item, so the count goes with it.
    await publishFeed([
      failedDeposit({
        id: "retried-deposit",
        status: "completed",
        error: null,
        createdAt: "2026-11-19T00:00:00Z",
      }),
      failedDeposit(),
    ]);
    expect(tabCounts.get("strategies")).toBeNull();

    // Customers and Integration never mount the workspace, so leaving clears the count.
    await publishFeed([failedDeposit()]);
    expect(tabCounts.get("strategies")).toEqual({ count: 1, label: "needs action" });
    view.unmount();
    expect(tabCounts.get("strategies")).toBeNull();
  });

  it("lists an unpaid withdrawal under Needs action, which opens its Cancel", async () => {
    renderWorkspace();
    const unpaid = leaving("live", testUnpaidWithdrawal({ id: "live-exit" }));
    await publishFeed([unpaid]);
    const block = section("1 action required");
    const row = within(block).getByRole("link");
    expect(row.getAttribute("href")).toBe(LIVE_CANCEL_HREF);
    expect(within(row).getAllByText("Withdrawal expired")).toHaveLength(2);
    expect(
      within(row).getByText("Cancel to return your shares to Operating treasury.")
    ).toBeTruthy();
    expect(tabCounts.get("strategies")).toEqual({ count: 1, label: "needs action" });

    // Cancelling it answers it, so the row leaves as the cancellation is submitted.
    await publishFeed(testWithdrawalBeingCancelled(unpaid));
    expect(screen.queryByRole("heading", { name: NEEDS_ACTION_HEADING })).toBeNull();
    expect(tabCounts.get("strategies")).toBeNull();
  });

  it("opens the selected expired request when a delisted position has two", async () => {
    const user = userEvent.setup();
    const older = leaving("retired", testUnpaidWithdrawal({ id: "older" }));
    const newest = leaving(
      "retired",
      testUnpaidWithdrawal({
        id: "newest",
        resourceRef: { kind: "earn.withdrawal_request", id: "another" },
      })
    );
    const cancel = vi
      .spyOn(earnDashboardClient, "cancel")
      .mockResolvedValue(testCancellation(older, { status: "prepared" }));
    window.history.replaceState(null, "", "/dashboard/prj_test_sandbox/markets/earn");
    renderWorkspace();
    await publishFeed([newest, older]);
    const links = within(section("2 actions required")).getAllByRole("link");
    const link = links.find((item) => item.getAttribute("href")?.endsWith("?cancel=older"));
    if (!link) throw new Error("Missing the older request");
    await user.click(link);
    await within(section("No longer offered")).findByRole("region", { name: "Cancel withdrawal" });
    await waitFor(() =>
      expect(cancel).toHaveBeenCalledExactlyOnceWith("older", expect.any(String))
    );
    expect(window.location.search).toBe("");
    // A feed refresh must not reopen the link or switch to the newer request.
    await publishFeed([newest, { ...older }]);
    expect(
      within(section("No longer offered")).getByRole("region", { name: "Cancel withdrawal" })
    ).toBeTruthy();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("focuses the wallet balance from a cancellation receipt and shows the wallet on phones", async () => {
    window.history.replaceState(null, "", "/?position=earn_vault_position_live");
    renderWorkspace();
    await waitFor(() =>
      expect(document.activeElement).toBe(liveRow().querySelector("[data-earn-vault-balance]"))
    );
    expect(window.location.search).toBe("");
    const nameCell = liveRow().cells.item(0);
    if (!nameCell) throw new Error("Missing position");
    expect(within(nameCell).getByText("Operating treasury").classList.contains("@2xl:hidden")).toBe(
      true
    );
  });

  it("counts an unpaid withdrawal past the rows Needs action shows", async () => {
    renderWorkspace();
    // Five older failures fill Needs action, so the withdrawal is its sixth item and has no row.
    const failures = Array.from({ length: 5 }, (_, index) =>
      failedDeposit({
        id: `failed-deposit-${index}`,
        intent: {
          kind: "earn.deposit",
          strategyId: `earn_strategy_${index}`,
          source: { walletId: "cwlt_live" },
          amount: { mint: USDC_MINT, value: "400" },
        },
      })
    );
    const unpaid = leaving("live", testUnpaidWithdrawal({ id: "live-exit" }));
    await publishFeed([...failures, unpaid]);
    // The tab counts every item, as the block's title does, not only the rows it shows.
    expect(tabCounts.get("strategies")).toEqual({ count: 6, label: "need action" });
    expect(
      within(section("6 actions required"))
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    ).not.toContain(LIVE_CANCEL_HREF);
    // Its position still cancels it.
    expect(
      within(liveRow()).getByRole("link", { name: "Cancel withdrawal" }).getAttribute("href")
    ).toBe(LIVE_CANCEL_HREF);
  });

  it("keeps a position whose withdrawal took every share, at what is still to be paid", async () => {
    emptyLivePosition();
    renderWorkspace();
    expect(within(section("Active positions")).queryByText("Steakhouse USDC")).toBeNull();

    await publishFeed([liveExit()]);
    expect(liveBalance()).toBe("$100.00 USDC");
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
    expect(summaryFigure()).toBe("$100.00");
    // Nothing is left to withdraw, so the row cancels and nothing else.
    expect(
      within(liveRow())
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    ).toContain(LIVE_CANCEL_HREF);
    expect(within(liveRow()).queryByRole("link", { name: /^Withdraw/ })).toBeNull();

    // Paid: the position is over.
    await publishFeed([liveExit({ status: "completed", nextAction: null, canCancel: false })]);
    expect(within(section("Active positions")).queryByText("Steakhouse USDC")).toBeNull();
  });

  it("counts a part withdrawal in the balance until it is paid, and says how much", async () => {
    renderWorkspace();
    await publishFeed([liveExit()]);
    expect(liveBalance()).toBe("$225.25 USDC");
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
    expect(summaryFigure()).toBe("$225.25");
  });

  it("says a provider sets the amount when it pays, never a made-up figure", async () => {
    emptyLivePosition();
    renderWorkspace();
    // A provider order carries no quote, and its provider takes no cancellation.
    await publishFeed([
      leaving("live", testPendingWithdrawal({ id: "live-exit" }, "provider_order")),
    ]);
    expect(liveBalance()).toBe("—");
    expect(liveStatus()).toBe("Withdrawal pendingAmount pending");
    expect(within(liveRow()).queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
    // Nor does the total leave it out: it is unknown, and says why.
    expect(summaryFigure()).toBe("—");
    expect(screen.getByLabelText("Waiting for a withdrawal amount")).toBeTruthy();
    // The strategy's own row says the same, not that a read failed.
    const listed = devnetStrategyRow("Steakhouse USDC")?.textContent;
    expect(listed).toContain("Amount pending");
    expect(listed).not.toContain("Live value unavailable");
  });

  it("keeps what is left in the wallet on the row of a withdrawal with no amount yet", async () => {
    renderWorkspace();
    await publishFeed([
      leaving("live", testPendingWithdrawal({ id: "live-exit" }, "provider_order")),
    ]);
    // The status beside it says there is more to come, which a total has no room to.
    expect(liveBalance()).toBe("$125.25 USDC");
    expect(liveStatus()).toBe("Withdrawal pendingAmount pending");
    expect(summaryFigure()).toBe("—");
    // What is still invested earns its rate either way.
    expect(within(section("In strategies")).getByText("6.2%")).toBeTruthy();
  });

  it("cancels a pending withdrawal from its strategy's page, which has its other verbs", async () => {
    renderWorkspace();
    await publishFeed([liveExit()]);
    const cancel = within(liveRow()).getByRole("link", { name: "Cancel withdrawal" });
    expect(cancel.textContent).toBe("Cancel");
    expect(cancel.getAttribute("href")).toBe(LIVE_CANCEL_HREF);
    expect(within(liveRow()).queryByRole("link", { name: /^Withdraw/ })).toBeNull();

    // One its provider won't take back, as before a queued request expires, has no Cancel.
    await publishFeed([liveExit({ canCancel: false })]);
    expect(within(liveRow()).queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
    expect(
      within(liveRow()).getByRole("link", { name: "Withdraw more" }).getAttribute("href")
    ).toBe(LIVE_WITHDRAW_HREF);
  });

  it("reads a withdrawal being cancelled as one row that says only that", async () => {
    renderWorkspace();
    await publishFeed(testWithdrawalBeingCancelled(liveExit(), { status: "awaiting_signature" }));
    expect(liveStatus()).toBe("Cancelling");
    expect(within(liveRow()).queryByRole("link", { name: "Cancel withdrawal" })).toBeNull();
    // This first read cannot establish whether the wallet includes the return.
    expect(summaryFigure()).toBe("\u2014");
  });

  it("opens Cancel in place on a row no record page takes", async () => {
    const user = userEvent.setup();
    const cancel = vi
      .spyOn(earnDashboardClient, "cancel")
      .mockResolvedValue(testCancellation(retiredExit(), { status: "prepared" }));
    renderWorkspace();
    await publishFeed([retiredExit()]);
    const retired = section("No longer offered");
    const toggle = within(retired).getByRole("button", { name: "Cancel withdrawal" });
    // No page has the row's other verbs, so they stay beside it.
    expect(within(retired).getByRole("button", { name: "Withdraw more" })).toBeTruthy();
    await user.click(toggle);
    const opened = await within(retired).findByRole("region", { name: "Cancel withdrawal" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(within(opened).getByRole("heading"));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    expect(cancel.mock.calls[0]?.[0]).toBe("retired-exit");

    // Closing it hands focus back to the row's Cancel, with nothing submitted.
    await user.click(within(opened).getByRole("button", { name: "Keep withdrawal" }));
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("draws no positions until the feed says what each has pending", async () => {
    swrCache = new Map();
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.spyOn(earnDashboardClient, "operations").mockImplementation(async (query) => {
      await answered;
      return { operations: feedRead(query), nextCursor: null };
    });
    feed.active = [liveExit()];
    feed.recent = [liveExit()];
    renderWorkspace();
    expect(section("Active positions").querySelector("table [data-earn-vault-balance]")).toBeNull();
    expect(screen.queryByText("$125.25")).toBeNull();

    await act(async () => {
      answer();
      await answered;
    });
    await waitFor(() => expect(summaryFigure()).toBe("$225.25"));
    expect(within(section("Available strategies")).getByText("$225.25")).toBeTruthy();
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
  });

  it("withholds totals when active operations go stale after a successful read", async () => {
    renderWorkspace();
    await publishFeed([liveExit()]);
    await waitFor(() => expect(summaryFigure()).toBe("$225.25"));
    vi.mocked(earnDashboardClient.operations).mockRejectedValueOnce(new Error("Feed unavailable"));
    await publishFeed([liveExit()]);
    await waitFor(() => expect(summaryFigure()).toBe("—"));
    expect(within(liveRow()).getByText("Last verified balance")).toBeTruthy();
    await publishFeed([liveExit()]);
    await waitFor(() => expect(summaryFigure()).toBe("$225.25"));
  });

  it("reads no balance, status or total until the feed answers once, with exits open", async () => {
    const user = userEvent.setup();
    const { answer } = failingFeed([liveExit()]);
    renderWorkspace();

    // Only the feed knows about the 100 USDC with the provider, so no figure may leave it out.
    await waitFor(() => expect(summaryFigure()).toBe("—"));
    expect(screen.getByRole("button", { name: "A position value could not be read" })).toBeTruthy();
    expect(within(section("Available strategies")).queryByText("$125.25")).toBeNull();
    expect(liveBalance()).toBe("Could not read");
    expect(liveStatus()).toBe("Could not read");
    expect(within(liveRow()).queryByText("Last verified balance")).toBeNull();
    const retired = within(section("No longer offered"));
    expect(retired.getAllByText("Could not read")).toHaveLength(2);
    // Money out stays open.
    expect(within(liveRow()).getByRole("link", { name: "Withdraw" }).getAttribute("href")).toBe(
      LIVE_WITHDRAW_HREF
    );
    expect(retired.getByRole("button", { name: "Withdraw" })).toBeTruthy();

    answer();
    await user.click(
      within(tabRow).getByRole("button", { name: /Refresh positions, balances and activity/ })
    );
    await waitFor(() => expect(summaryFigure()).toBe("$225.25"));
    expect(liveStatus()).toBe("Withdrawal pending$100.00");
  });

  it("reads the feed again from Active positions, whose rows stay while it does", async () => {
    const user = userEvent.setup();
    const { answer } = failingFeed([liveExit()]);
    renderWorkspace();
    const retry = await within(section("Active positions")).findByRole("button", {
      name: "Try again",
    });
    await user.click(retry);
    expect(liveStatus()).toBe("Could not read");

    answer();
    await user.click(retry);
    await waitFor(() => expect(liveStatus()).toBe("Withdrawal pending$100.00"));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("stays unread when an exit is prepared before the feed has answered", async () => {
    const user = userEvent.setup();
    failingFeed([liveExit()]);
    vi.spyOn(earnDashboardClient, "withdraw").mockResolvedValue(
      retiredExit({ status: "prepared", nextAction: { type: "submit" }, result: null })
    );
    renderWorkspace();
    await waitFor(() => expect(liveStatus()).toBe("Could not read"));

    const retired = within(section("No longer offered"));
    await user.click(retired.getByRole("button", { name: "Withdraw" }));
    const exit = within(
      await retired.findByRole("region", { name: "Withdraw from Retired provider vault" })
    );
    await user.type(await exit.findByRole("textbox", { name: "Amount" }), "1");
    await user.click(exit.getByRole("button", { name: "Review" }));
    expect(await exit.findByRole("button", { name: "Request withdrawal" })).toBeTruthy();

    // The one operation prepared here is not the feed: the live position's withdrawal is unread.
    expect(liveStatus()).toBe("Could not read");
    expect(liveBalance()).toBe("Could not read");
  });

  it("claims no empty list while the feed has never answered, and Retry reads it again", async () => {
    const user = userEvent.setup();
    emptyLivePosition();
    const { answer } = failingFeed([liveExit()]);
    render(workspaceElement("strategies", <RetryReads />));
    await waitFor(() =>
      expect(section("Active positions").textContent).toContain("Positions could not be loaded")
    );
    // A position the shelf no longer lists stays in its own block.
    expect(section("No longer offered").textContent).toContain("Retired provider vault");

    answer();
    await user.click(screen.getByRole("button", { name: "Retry reads" }));
    await waitFor(() => expect(liveStatus()).toBe("Withdrawal pending$100.00"));
  });

  it("opens a pending movement's review as its one dialog, named by its holding", async () => {
    const view = renderWorkspace("movements");
    await publishFeed([liveExit()]);
    act(() => coreFeed?.onReview(liveExit()));
    await waitFor(() => expect(screen.getByRole("dialog").textContent).toBe("Review live-exit"));
    expect(mocks.review?.name).toBe("Steakhouse USDC");
    expect(mocks.review?.shareMint).toBe(SHARE_MINT);
    expect(mocks.review?.canAct).toBe(true);
    // Cancelling it opens where every other surface opens it.
    expect(
      `/dashboard/prj_test_sandbox${mocks.review?.cancelHref?.replace("/dashboard", "")}`
    ).toBe(LIVE_CANCEL_HREF);

    // The workspace stays mounted across its tabs, so the open review survives a switch.
    view.rerender(workspaceElement("strategies"));
    expect(screen.getByRole("heading", { name: "Active positions" })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toBe("Review live-exit");

    // The review follows the feed's newest read of its movement.
    await publishFeed([
      liveExit({ status: "completed", nextAction: null, updatedAt: "2026-11-18T00:05:00Z" }),
    ]);
    expect(mocks.review?.operation.status).toBe("completed");
    act(() => mocks.review?.onClose());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a link's work under way in its review once", async () => {
    renderLinkedActivity("live-exit", [liveExit()]);
    await waitFor(() => expect(screen.getByRole("dialog").textContent).toBe("Review live-exit"));
    expect(coreFeed?.link.movementId).toBe("live-exit");
    expect(coreFeed?.link.operation?.id).toBe("live-exit");

    // Closing it spends the link: a newer read of the movement opens nothing.
    act(() => mocks.review?.onClose());
    await publishFeed([liveExit({ updatedAt: "2026-11-18T00:05:00Z" })]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a linked preparation's review, which Activity never lists, and spends the link", async () => {
    renderLinkedActivity("under-review", [
      liveExit({ id: "under-review", status: "prepared", nextAction: { type: "submit" } }),
    ]);
    await waitFor(() => expect(screen.getByRole("dialog").textContent).toBe("Review under-review"));
    expect(window.location.search).toBe("?tab=movements");
  });

  it("opens no review for a link to a movement that has ended", async () => {
    renderLinkedActivity("live-exit", [liveExit({ status: "completed", nextAction: null })]);
    await waitFor(() => expect(coreFeed?.link.operation?.status).toBe("completed"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reviews the cancellation in place of a withdrawal being cancelled", async () => {
    renderWorkspace("movements");
    const exit = liveExit();
    await publishFeed(testWithdrawalBeingCancelled(exit, { status: "awaiting_signature" }));
    act(() => coreFeed?.onReview(exit));
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toBe("Review cancel-live-exit")
    );
    // Closing it hands focus back to the withdrawal's row, the only one Activity lists.
    expect(mocks.review?.rowId).toBe("live-exit");
    expect(mocks.review?.name).toBe("Steakhouse USDC");

    // Once it has cancelled the withdrawal, the review is the withdrawal's again.
    await publishFeed([
      testCancellation(exit, { status: "completed", nextAction: null }),
      { ...exit, status: "cancelled", nextAction: null, canCancel: false },
    ]);
    expect(screen.getByRole("dialog").textContent).toBe("Review live-exit");
    expect(mocks.review?.operation.status).toBe("cancelled");
  });

  it("offers the payout stablecoin where the strategy is no longer offered", async () => {
    const user = userEvent.setup();
    mocks.environment = "production";
    renderWorkspace();

    const retired = within(section("No longer offered"));
    await user.click(retired.getByRole("button", { name: "Withdraw" }));
    const exit = await retired.findByRole("region", {
      name: "Withdraw from Retired provider vault",
    });
    const receiveAs = await within(exit).findByRole("combobox", { name: "Receive as" });
    expect(receiveAs.textContent).toBe("USDT");
  });

  it.each([
    ["is still reading", { isLoading: true, error: undefined }],
    ["could not be read", { isLoading: false, error: new Error("Wallets unavailable") }],
  ])("never shows an internal wallet id while the wallet list %s", (_state, read) => {
    vi.spyOn(fundingWallets, "useEarnFundingWallets").mockReturnValue({
      ...read,
      wallets: undefined,
      refresh: mocks.refreshWallets,
      refreshBalances: mocks.refreshWalletBalances,
    });
    renderWorkspace();

    expect(within(liveRow()).getAllByText("Unnamed wallet").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("cwlt_");
  });

  it("keeps the vault exit verb live in production, where deposits are closed", () => {
    // ADR 0002: the environment fail-close guards the way IN only. A position
    // that exists in production must keep its way out.
    mocks.environment = "production";
    renderWorkspace();

    expect(
      within(livePositionRow()).getByRole("link", { name: "Withdraw" }).getAttribute("href")
    ).toBe(LIVE_WITHDRAW_HREF);
  });

  it("opens Veda vault deposits in production once its mainnet vault is live", () => {
    // Kamino opened in PRO-1986; PRO-1777 filled Veda's mainnet deployment, so
    // the deposit-environment map opens its rows to Production projects too —
    // each provider's own deployment table decides, never a global switch.
    mocks.environment = "production";
    render(
      <EnglishTestI18n>
        <EarnHoldingsWorkspace
          providerAccess={{
            kamino: { entitled: true, configured: true, enabled: true },
            veda: { entitled: true, configured: true, enabled: true },
          }}
          view="strategies"
        />
      </EnglishTestI18n>
    );

    const row = screen.getByText("Veda Treasury Fund").closest("tr");
    if (!row) throw new Error("Expected vault strategy row");
    expect(within(row).queryByText("Sandbox only")).toBeNull();
    expect(within(row).getByRole("link", { name: "Deposit" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_delayed_fund?deposit=1"
    );
    expect(screen.getByLabelText(/Rates are provider-reported and can change/)).toBeTruthy();
  });
});

describe("EarnHoldingsWorkspace — combined strategy catalogue (PRO-1742)", () => {
  it("shows both networks in sandbox while keeping mainnet deposits disabled", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    expect(section).not.toBeNull();
    const catalogue = within(section as HTMLElement);
    expect(mocks.strategiesClusterRequests).toContain("mainnet-beta");
    expect(catalogue.queryByRole("switch")).toBeNull();

    const mainnetRow = catalogue.getByText("Kamino JLP Vault").closest("tr");
    const devnetRow = devnetStrategyRow("Steakhouse USDC");
    expect(mainnetRow).not.toBeNull();
    expect(devnetRow).toBeDefined();
    const mainnetCells = within(mainnetRow as HTMLTableRowElement);
    expect(mainnetCells.getByText("$32M")).toBeTruthy();
    expect(mainnetCells.queryByText(/Devnet/)).toBeNull();
    expect(within(devnetRow as HTMLTableRowElement).getByText("Kamino · Devnet")).toBeTruthy();
    expect(mainnetCells.queryByRole("link", { name: "Deposit" })).toBeNull();
    expect(mainnetCells.queryByRole("button", { name: "Deposit" })).toBeNull();
    expect(mainnetCells.getByText("Mainnet only")).toBeTruthy();
    expect(
      within(devnetRow as HTMLTableRowElement)
        .getByRole("link", { name: "Deposit" })
        .getAttribute("href")
    ).toBe(LIVE_DEPOSIT_HREF);

    const reason = "Mainnet vaults are view-only in Sandbox.";
    const reasonHint = mainnetCells.getByRole("button", { name: reason });
    await user.hover(reasonHint);
    expect(await screen.findByText(reason)).toBeTruthy();
  });

  it("keeps production on its environment shelf with no network toggle", () => {
    mocks.environment = "production";
    renderWorkspace();

    expect(screen.queryByRole("switch")).toBeNull();
    // Production's default shelf is already mainnet, so no explicit cluster is needed.
    expect(mocks.strategiesClusterRequests).not.toContain("mainnet-beta");
  });

  it("shows the whole curated devnet shelf in Sandbox, whatever the mainnet shelf lists", () => {
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    // The API curates each cluster's shelf; the page adds no filter of its own.
    for (const name of [
      "Steakhouse USDC",
      "Allez USDC",
      "Kamino Vault USDC",
      "RockawayX RWA USDC",
    ]) {
      expect(devnetStrategyRow(name)).toBeDefined();
    }
    expect(catalogue.getByText("Veda Treasury Fund")).toBeTruthy();
  });

  it("keeps mainnet strategies visible while the Devnet catalogue loads", () => {
    mocks.strategiesLoading = true;
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    expect(devnetStrategyRow("Steakhouse USDC")).toBeUndefined();
    expect(catalogue.getByText("Loading Devnet strategies.")).toBeTruthy();
    const row = catalogue.getByText("Kamino JLP Vault").closest("tr");
    if (!row) throw new Error("Expected the mainnet preview row");
    const held = within(row).getAllByRole("cell")[1];
    expect(within(held).getByText("Updating balance…")).toBeTruthy();
    expect(within(held).queryByRole("status")).toBeNull();
    expect(catalogue.queryByText("Live value unavailable")).toBeNull();
  });

  it("holds Active positions until the project's shelf reads, so a retired one never shows there", () => {
    mocks.strategiesLoading = true;
    const view = renderWorkspace();

    expect(within(section("Active positions")).queryByText("Steakhouse USDC")).toBeNull();
    expect(screen.queryByText("Retired provider vault")).toBeNull();

    mocks.strategiesLoading = false;
    view.rerender(workspaceElement("strategies"));

    expect(within(section("Active positions")).getByText("Steakhouse USDC")).toBeTruthy();
    expect(within(section("Active positions")).queryByText("Retired provider vault")).toBeNull();
    expect(within(section("No longer offered")).getByText("Retired provider vault")).toBeTruthy();
  });

  it("keeps mainnet strategies visible when the Devnet catalogue fails", () => {
    mocks.strategiesUnavailable = true;
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    expect(catalogue.getByText("Kamino JLP Vault")).toBeTruthy();
    expect(devnetStrategyRow("Steakhouse USDC")).toBeUndefined();
    expect(catalogue.getByText("Devnet strategies could not be loaded.")).toBeTruthy();
    expect(catalogue.queryByText("Strategies could not be loaded")).toBeNull();
    expect(catalogue.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
    expect(catalogue.queryByText("Updating balance…")).toBeNull();
  });

  it("keeps devnet strategies depositable when the mainnet catalogue fails (PRO-1961)", () => {
    mocks.mainnetStrategiesUnavailable = true;
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    const devnetRow = catalogue.getByText("Steakhouse USDC").closest("tr");
    if (!devnetRow) throw new Error("Expected the devnet strategy row");
    expect(within(devnetRow).getByRole("link", { name: "Deposit" }).getAttribute("href")).toBe(
      LIVE_DEPOSIT_HREF
    );
    expect(catalogue.queryByText("Kamino JLP Vault")).toBeNull();
    expect(catalogue.getByText("Mainnet strategies could not be loaded.")).toBeTruthy();
    expect(catalogue.queryByText("Strategies could not be loaded")).toBeNull();
  });

  it("keeps devnet strategies visible while the mainnet catalogue loads (PRO-1961)", () => {
    mocks.mainnetStrategiesLoading = true;
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    expect(catalogue.getByText("Steakhouse USDC")).toBeTruthy();
    expect(catalogue.queryByText("Kamino JLP Vault")).toBeNull();
    expect(catalogue.getByText("Loading Mainnet strategies.")).toBeTruthy();
  });

  it("reserves the full catalogue error for both shelves failing (PRO-1961)", () => {
    mocks.mainnetStrategiesUnavailable = true;
    mocks.strategiesUnavailable = true;
    renderWorkspace();

    const section = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    if (!section) throw new Error("Expected the strategy catalogue");
    const catalogue = within(section);
    expect(catalogue.getByText("Strategies could not be loaded")).toBeTruthy();
    expect(catalogue.queryByText("Steakhouse USDC")).toBeNull();
    expect(catalogue.queryByText("Kamino JLP Vault")).toBeNull();
    expect(
      catalogue.queryByText(
        /strategies could not be loaded\.|Loading (Devnet|Mainnet) strategies\./
      )
    ).toBeNull();
  });

  it("reads positions and wallets once each, both shelves and the feed, from the tab row's read stamp", async () => {
    window.history.replaceState(null, "", "/?scope=customers&activityPage=3");
    const user = userEvent.setup();
    renderWorkspace();
    vi.clearAllMocks();

    await user.click(
      within(tabRow).getByRole("button", { name: "Refresh positions, balances and activity" })
    );
    await waitFor(() => expect(mocks.refreshWalletBalances).toHaveBeenCalledOnce());
    expect(mocks.refreshPositions).toHaveBeenCalledOnce();
    expect(mocks.refreshStrategies).toHaveBeenCalledTimes(2);
    expect(window.location.search).toBe("?scope=customers");
    // The activity feed reads again too, so Movements needs no Refresh of its own.
    await waitFor(() => expect(earnDashboardClient.operations).toHaveBeenCalled());
    // The stamp is the shelf's one refresh now.
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  it("keeps the read stamp spinning until the shelves have read too", async () => {
    let settleShelves: () => void = () => {};
    const shelves = new Promise<void>((resolve) => {
      settleShelves = resolve;
    });
    mocks.refreshStrategies.mockReturnValueOnce(shelves).mockReturnValueOnce(shelves);
    renderWorkspace();
    const stamp = within(tabRow).getByRole("button", {
      name: "Refresh positions, balances and activity",
    });

    await userEvent.setup().click(stamp);
    await waitFor(() => expect(mocks.refreshWalletBalances).toHaveBeenCalled());
    expect(stamp.getAttribute("aria-busy")).toBe("true");

    await act(async () => settleShelves());
    await waitFor(() => expect(stamp.getAttribute("aria-busy")).not.toBe("true"));
  });
});

describe("EarnHoldingsWorkspace: provider access", () => {
  const available = { entitled: true, configured: true, enabled: true };
  const everyProvider: EarnProviderAccess = Object.fromEntries(
    VAULT_DIRECT_EARN_PROVIDERS.map((provider) => [provider, available])
  );

  function renderWithAccess(providerAccess: EarnProviderAccess | null) {
    return render(
      <EnglishTestI18n>
        <EarnHoldingsWorkspace providerAccess={providerAccess} view="strategies" />
      </EnglishTestI18n>
    );
  }

  it("offers deposits when every provider is configured and running", () => {
    renderWithAccess(everyProvider);

    const row = devnetStrategyRow("Steakhouse USDC");
    if (!row) throw new Error("Expected the devnet Steakhouse row");
    expect(within(row).getByRole("link", { name: "Deposit" }).getAttribute("href")).toBe(
      LIVE_DEPOSIT_HREF
    );
  });

  it("says access could not be checked when the read failed", () => {
    renderWithAccess(null);

    const row = devnetStrategyRow("Steakhouse USDC");
    if (!row) throw new Error("Expected the devnet Steakhouse row");
    expect(within(row).getByText("Couldn't check access")).toBeTruthy();
  });

  it("judges the deposits hint by the project's own shelf, never the mainnet preview", () => {
    const closed = /Deposits are unavailable for the listed strategies/;
    renderWithAccess(everyProvider);
    expect(screen.queryByLabelText(closed)).toBeNull();
    expect(screen.getByLabelText(/Rates are provider-reported and can change/)).toBeTruthy();
    cleanup();

    // No own-shelf row can open a deposit, so the hint says so, while the
    // mirrored mainnet rows (never fundable from sandbox) cannot reopen it.
    renderWithAccess(
      Object.fromEntries(
        VAULT_DIRECT_EARN_PROVIDERS.map((provider) => [
          provider,
          { entitled: true, configured: false, enabled: false },
        ])
      )
    );
    expect(screen.getByLabelText(closed)).toBeTruthy();
    // Each closed row says why in words.
    const row = devnetStrategyRow("Steakhouse USDC");
    if (!row) throw new Error("Expected the devnet Steakhouse row");
    expect(within(row).getByText("Provider not set up")).toBeTruthy();
  });
});
