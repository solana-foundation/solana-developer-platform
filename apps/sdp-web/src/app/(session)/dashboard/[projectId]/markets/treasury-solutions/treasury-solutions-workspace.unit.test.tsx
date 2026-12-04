// @vitest-environment jsdom

import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import type { Operation } from "@sdp/types/operations";
import {
  EARN_PROVIDERS,
  earnDepositStyle,
  earnStrategyParticipation,
} from "@sdp/types/provider-access";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useEffectEvent } from "react";
import { SWRConfig, useSWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as coreOperations from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-core-operations";
import type { EarnProviderAccess } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-trailing-context";
import {
  earnCoreClient,
  isEarnOperationTerminal,
  useEarnOperation,
  useEarnOperations,
} from "@/lib/earn-core-data";
import { TREASURY_WALLETS_BODY } from "./treasury-layout";
import {
  EarnTransactionModalLoading,
  TreasurySolutionsWorkspace,
  type TreasuryView,
} from "./treasury-solutions-workspace";

/** Discovery always returns `capabilities`; fixture rows get its open answer unless they set one. */
function withDiscoveryCapabilities<Result extends { strategies: readonly object[] | undefined }>(
  result: Result
) {
  return {
    ...result,
    strategies: result.strategies?.map((row) => ({
      capabilities: { deposit: true, withdraw: true },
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
  canManageCustody: true,
  canWrite: true,
  environment: "sandbox" as "sandbox" | "production",
  // Every cluster value useEarnStrategies was asked for, across renders.
  strategiesClusterRequests: [] as Array<"devnet" | "mainnet-beta" | undefined>,
  refreshStrategies: vi.fn(),
  refreshPositions: vi.fn(),
  positionsAfterMovementIds: [] as string[],
  refreshWalletBalances: vi.fn(),
  refreshWallets: vi.fn(),
  coreAction: undefined as
    | {
        kind: "deposit" | "withdraw";
        intermediate?: boolean;
        defaultWithdrawAll?: boolean;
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
  livePositionTokenValue: "125.25" as string | undefined,
  // Far in the past, so the read predates any movement a test submits.
  positionsReadStartedAt: 1_000,
  positionsReadLandedAt: 1_000,
  livePositionShares: "119.5",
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
  walletsEmpty: false,
  corruptStableShareMint: false,
  secondWalletBalances: undefined as
    | Array<{ token: string; mint: string; amount: string; uiAmount: string; decimals: number }>
    | undefined,
  // The composition discovery attaches to the "Kamino JLP Vault" mainnet
  // mirror row; absent before the vault's first successful refresh.
  composition: undefined as EarnCachedVaultComposition | undefined,
}));

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SHARE_MINT = "Share1111111111111111111111111111111111111";
// A share mint known only through the strategy catalogue — no position row.
const CATALOGUE_SHARE_MINT = "ShareCatalogue11111111111111111111111111111";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({ sdpEnvironment: mocks.environment }),
  useCanWrite: () => mocks.canWrite,
  useOptionalDashboardWorkspace: () => ({
    dashboardAccess: { capabilities: { canManageCustody: mocks.canManageCustody } },
    flags: { custody: true },
  }),
}));

vi.mock("@/app/(session)/dashboard/[projectId]/markets/earn/deposit/earn-funding-wallets", () => ({
  useEarnFundingWallets: () => ({
    error: mocks.walletsError ? new Error("wallets unavailable") : undefined,
    isLoading: false,
    refreshBalances: mocks.refreshWalletBalances,
    refresh: mocks.refreshWallets,
    wallets: mocks.walletsEmpty
      ? []
      : [
          {
            id: "cwlt_live",
            custodyConfigId: "custody_live",
            isRuntimeExecutionAllowed: true,
            walletId: "privy_live",
            publicKey: "LiveWallet111111111111111111111111111111111",
            label: "Operating treasury",
            purpose: null,
            status: "active",
            createdAt: "2026-08-18T00:00:00.000Z",
            provider: "privy",
            balances: mocks.walletBalances,
          },
          ...(mocks.secondWalletBalances
            ? [
                {
                  id: "cwlt_second",
                  custodyConfigId: "custody_live",
                  isRuntimeExecutionAllowed: true,
                  walletId: "privy_second",
                  publicKey: "SecondWallet1111111111111111111111111111111",
                  label: "Reserve treasury",
                  purpose: null,
                  status: "active",
                  createdAt: "2026-08-18T00:00:00.000Z",
                  provider: "privy",
                  balances: mocks.secondWalletBalances,
                },
              ]
            : []),
        ],
  }),
}));

vi.mock("@/app/(session)/dashboard/[projectId]/markets/earn/earn-data", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-data")
  >()),
  useEarnStrategies: (options?: { cluster?: "devnet" | "mainnet-beta" }) =>
    withDiscoveryCapabilities(
      (() => {
        mocks.strategiesClusterRequests.push(options?.cluster);
        // The Treasury preview's mainnet shelf. Rows arrive `fundable: false`,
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
                  hostCluster: "devnet",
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
                  hostCluster: "devnet",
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
                  hostCluster: "devnet",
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
                  hostCluster: "devnet",
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
                // A delayed-liquidity fund with no observed APY yet: liquidity must
                // name its redemption delay and the APY cell must stay a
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
                  hostCluster: "devnet",
                  fundable: true,
                  createdAt: "2026-08-18T00:00:00.000Z",
                  updatedAt: "2026-08-18T00:00:00.000Z",
                },
              ],
        };
      })()
    ),
  useEarnVaultPositions: () => {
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
    const positions = mocks.positionsEmpty
      ? []
      : [
          {
            id: "earn_vault_position_live",
            provider: "kamino",
            providerReference: "Kvault11111111111111111111111111111111111",
            label: "Steakhouse USDC",
            custodyWalletId: "cwlt_live",
            tokenMint: USDC_MINT,
            shareMint: SHARE_MINT,
            createdAt: "2026-08-18T00:00:00.000Z",
            closedAt: null,
            feeSponsored: false,
            shares: mocks.livePositionShares,
            tokenValue: mocks.livePositionTokenValue,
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
          },
          mocks.exitedPositionParIntermediate
            ? { ...exited, parIntermediate: mocks.exitedPositionParIntermediate }
            : exited,
        ];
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
        },
      ],
    };
  },
}));

vi.mock("@/app/(session)/dashboard/[projectId]/markets/earn/earn-core-action-modal", () => ({
  EarnCoreActionModal: (props: {
    kind: "deposit" | "withdraw";
    intermediate?: boolean;
    defaultWithdrawAll?: boolean;
    strategy?: { name: string };
    position?: { label: string };
    onClose: () => void;
    onUpdated?: (operation: Operation) => void;
  }) => {
    mocks.coreAction = props;
    return (
      <div role="dialog">
        {props.kind === "deposit"
          ? `Deposit into ${props.strategy?.name}`
          : `Withdraw from ${props.position?.label}`}
      </div>
    );
  },
}));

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
let coreFeed: Parameters<typeof coreOperations.EarnCoreOperations>[0] | undefined;

/** What the shared operation feed's next active and history reads return. */
const feed: { active: Operation[]; recent: Operation[] } = { active: [], recent: [] };

/** Each test's SWR cache, so no feed read or operation observer carries into the next test. */
let swrCache = new Map();

/** The header tab row's trailing slot, where the read stamp renders. */
let tabRow: HTMLDivElement;

/** The test cache's `mutate`, as the feed's own pollers revalidate with it. */
let mutateCache: ReturnType<typeof useSWRConfig>["mutate"] | undefined;

function CaptureMutate() {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    mutateCache = mutate;
  }, [mutate]);
  return null;
}

/** The operations an `earnCoreClient.operations` read of the stubbed feed returns. */
function feedRead(query: Parameters<typeof earnCoreClient.operations>[0]): Operation[] {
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

/** A withdrawal of the exited fixture whose provider request holds every share. */
function escrowedExit(): Operation {
  const operation = coreOperation("settling");
  return {
    ...operation,
    id: "escrowed-exit",
    kind: "earn.withdraw",
    intent: {
      kind: "earn.withdraw",
      positionId: "earn_vault_position_exited",
      amount: { kind: "all" },
    },
    resourceRef: { kind: "earn.withdrawal_request", id: "queued-request" },
    result: operation.result && { ...operation.result, positionId: "earn_vault_position_exited" },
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
const workspaceElement = (view: TreasuryView = "strategies", beside?: ReactNode) => (
  <SWRConfig value={{ provider: () => swrCache, dedupingInterval: 0 }}>
    <CaptureMutate />
    <EnglishTestI18n>
      <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
        <TreasurySolutionsWorkspace
          providerAccess={{
            kamino: { entitled: true, configured: true, enabled: true },
          }}
          view={view}
        />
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

function renderWorkspace(view?: TreasuryView) {
  return render(workspaceElement(view));
}

/** The summary's hero figure: what is deposited across open positions. */
function summaryFigure(): string | undefined {
  const label = within(document.body).getByRole("heading", { name: "Deposited" });
  return label.nextElementSibling?.textContent ?? undefined;
}

/** The Active positions row for the recorded live position. */
function livePositionRow(): HTMLTableRowElement {
  const row = screen
    .getAllByText("Steakhouse USDC")
    .map((element) => element.closest("tr"))
    .find(
      (candidate) => candidate && within(candidate).queryByRole("button", { name: "Withdraw" })
    );
  if (!row) throw new Error("Expected position row");
  return row;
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
  swrCache = new Map();
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  mutateCache = undefined;
  coreFeed = undefined;
  feed.active = [];
  feed.recent = [];
  mocks.canWrite = true;
  mocks.positionsAfterMovementIds = [];
  mocks.canManageCustody = true;
  mocks.environment = "sandbox";
  mocks.strategiesClusterRequests = [];
  mocks.coreAction = undefined;
  mocks.walletBalances = [
    { token: "USDC", mint: USDC_MINT, amount: "2500000000", uiAmount: "2500", decimals: 6 },
    // The vault receipt token the custody wallet actually holds on chain, for
    // a position that IS recorded. It must render as vault ownership, never as
    // a token tile.
    { token: "kUSDC", mint: SHARE_MINT, amount: "119500000", uiAmount: "119.5", decimals: 6 },
  ];
  mocks.livePositionTokenValue = "125.25";
  mocks.positionsReadStartedAt = 1_000;
  mocks.positionsReadLandedAt = 1_000;
  mocks.livePositionShares = "119.5";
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
  mocks.walletsEmpty = false;
  mocks.corruptStableShareMint = false;
  mocks.composition = undefined;
  vi.clearAllMocks();
  vi.spyOn(coreOperations, "EarnCoreOperations").mockImplementation((props) => {
    coreFeed = props;
    return <div hidden />;
  });
  vi.spyOn(earnCoreClient, "operations").mockImplementation(async (query) => ({
    operations: feedRead(query),
    nextCursor: null,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  tabRow.remove();
});

describe("TreasurySolutionsWorkspace", () => {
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
    // Cash and Strategies draw no activity rows, so the workspace's own watch must refresh.
    renderWorkspace("cash");
    expect(coreFeed).toBeUndefined();
    await observe(coreOperation("submitted"));
    await observe(coreOperation("completed"));
    expect(mocks.refreshPositions).toHaveBeenCalledWith(["core-movement"]);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledWith(101, ["cwlt_live"]);
  });

  it("refreshes holdings and cash when a delayed operation outcome changes", async () => {
    renderWorkspace();
    const operation = coreOperation("settling");
    operation.resourceRef = { kind: "earn.withdrawal_request", id: "queued-request" };
    await observe({ ...operation, status: "submitted" });
    await observe(operation);
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
    expect(mocks.refreshStrategies).not.toHaveBeenCalled();
  });

  it("refreshes queue balances at escrow confirmation, not submission or heartbeat", async () => {
    renderWorkspace();
    const submitted = coreOperation("submitted");
    submitted.resourceRef = { kind: "earn.withdrawal_request", id: "queued-request" };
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

  it("refreshes returned escrow shares without treating recovery as withdrawal proceeds", async () => {
    renderWorkspace();
    const operation = coreOperation("completed");
    operation.kind = "earn.withdraw";
    operation.intent = {
      kind: "earn.withdraw",
      positionId: "earn_vault_position_live",
      amount: { kind: "all" },
    };
    operation.resourceRef = { kind: "earn.withdrawal_recovery", id: "recovery" };
    if (operation.result) {
      operation.result.settlementOutcome = "recovered";
      operation.result.settledAmount = { mint: SHARE_MINT, value: "10" };
    }
    await observe({ ...operation, status: "submitted" });
    await observe(operation);
    expect(mocks.refreshPositions).toHaveBeenCalledTimes(1);
    expect(mocks.refreshWalletBalances).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("$10.00")).toBeNull();
  });

  it("does not reread holdings or cash for a provider heartbeat", async () => {
    renderWorkspace();
    const operation = coreOperation("settling");
    operation.resourceRef = { kind: "earn.withdrawal_request", id: "queued-request" };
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
    const list = vi.spyOn(earnCoreClient, "operations").mockImplementation(async (query) => {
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

  it("shows immediate feedback while a deferred transaction modal loads", () => {
    render(
      <EnglishTestI18n>
        <EarnTransactionModalLoading />
      </EnglishTestI18n>
    );

    expect(screen.getByRole("dialog", { name: "Loading…" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Loading…");
  });

  it("guides a treasury with no wallet straight into wallet setup", () => {
    mocks.walletsEmpty = true;
    mocks.positionsEmpty = true;
    const view = renderWorkspace("cash");

    expect(screen.getByText("No custody wallets yet")).toBeTruthy();
    const action = screen.getByRole("link", { name: "Create wallet" });
    expect(action.getAttribute("href")).toBe("/dashboard/prj_test_sandbox/wallets/setup");
    expect(screen.queryByRole("link", { name: "View all" })).toBeNull();
    // The strategies still list on their own tab.
    view.rerender(workspaceElement("strategies"));
    expect(screen.getByRole("heading", { name: "Available strategies" })).toBeTruthy();
  });

  it("does not offer wallet setup without custody management permission", () => {
    mocks.canManageCustody = false;
    mocks.walletsEmpty = true;
    mocks.positionsEmpty = true;
    renderWorkspace("cash");

    expect(screen.getByText("No custody wallets yet")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Create wallet" })).toBeNull();
  });

  it("renders live wallets, positions and the strategy catalogue", async () => {
    const user = userEvent.setup();
    const view = renderWorkspace();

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
      within(row).queryByRole("button", { name: "Withdraw" })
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
    ).toEqual(["Position", "Wallet", "Status", "Balance", "Actions"]);
    // Status reads as words in its tone, not a pill: in its column, and under the balance on a
    // phone, where the column drops out.
    const statusWords = within(vaultPositionRow).getAllByText("Active");
    expect(statusWords).toHaveLength(2);
    for (const word of statusWords) expect(word.className).toContain("text-success");
    expect(
      statusWords.some((word) => word.closest("td")?.querySelector("[data-earn-vault-balance]"))
    ).toBe(true);

    // PRO-1723: the allocation summary totals the float above the tables.
    expect(screen.getByText("Deposited")).toBeTruthy();
    expect(screen.getByText("est. APY")).toBeTruthy();
    expect(summaryFigure()).toBe("$130.50");
    expect(screen.queryByText("kUSDC")).toBeNull();
    expect(screen.queryByText("119.5")).toBeNull();
    expect(screen.getByText("Retired provider vault")).toBeTruthy();
    expect(screen.queryByText("Exited provider vault")).toBeNull();

    // The exit verb is LIVE (PRO-1702) and takes no availability gate: money
    // out beats money off, so it stays enabled even where deposits are not.
    const vaultWithdraw = within(vaultPositionRow).getByRole("button", { name: "Withdraw" });
    expect((vaultWithdraw as HTMLButtonElement).disabled).toBe(false);

    await user.click(within(vaultStrategyRow).getByRole("button", { name: "Deposit" }));
    expect(screen.getByRole("dialog").textContent).toBe("Deposit into Steakhouse USDC");

    // The Cash tab: vault ownership renders as the wallet's deployed line, never as a
    // receipt-token tile or a raw share count, and the open dialog survives the switch.
    view.rerender(workspaceElement("cash"));
    expect(screen.getByRole("heading", { name: "Custody wallets" })).toBeTruthy();
    expect(screen.getAllByText("Available cash").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Deployed").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$130.50").length).toBeGreaterThan(0);
    expect(screen.queryByText("kUSDC")).toBeNull();
    expect(screen.queryByText("119.5")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Active positions" })).toBeNull();
    expect(screen.getByRole("dialog").textContent).toBe("Deposit into Steakhouse USDC");
  });

  it("shows a read-only member every holding and no money action", () => {
    // The API refuses a viewer's writes, so no money action is offered.
    mocks.canWrite = false;
    const view = renderWorkspace();

    expect(screen.getAllByText("Steakhouse USDC").length).toBeGreaterThan(0);
    expect(summaryFigure()).toBe("$130.50");
    expect(screen.queryByRole("button", { name: "Deposit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
    view.rerender(workspaceElement("movements"));
    expect(coreFeed).toBeDefined();
    expect(coreFeed?.withdrawalRecovery).toBeUndefined();
  });

  it("keeps a position its par intermediate still funds and offers only its par redemption", async () => {
    mocks.exitedPositionParIntermediate = {
      mint: "wYLDS111111111111111111111111111111111111111",
      amount: "2000",
      withdrawableAmount: "2000",
      tokenValue: "2000",
    };
    const view = renderWorkspace();

    const residualRow = screen
      .getAllByText("Exited provider vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.querySelector("[data-earn-vault-par-intermediate]"));
    if (!residualRow) throw new Error("Expected the residual position row");
    expect(residualRow.querySelector("[data-earn-vault-par-intermediate]")?.textContent).toBe(
      "Includes 2,000 wYLDS"
    );
    expect(residualRow.querySelector("[data-earn-vault-balance-value]")?.textContent).toBe(
      "$2,000.00"
    );
    expect(within(residualRow).queryByRole("button", { name: "Withdraw" })).toBeNull();
    expect(summaryFigure()).toBe("$2,130.50");

    await userEvent
      .setup()
      .click(within(residualRow).getByRole("button", { name: "Redeem wYLDS" }));
    expect(screen.getByRole("dialog").textContent).toBe("Withdraw from Exited provider vault");
    expect(mocks.coreAction?.intermediate).toBe(true);

    // The row still offers its own exit, so the activity feed offers no recovery for it.
    view.rerender(workspaceElement("movements"));
    expect(coreFeed?.withdrawalRecovery?.positions).toEqual([]);
  });

  it("renders lean strategy columns with the provider under each strategy", () => {
    renderWorkspace();

    const instantRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!instantRow) throw new Error("Expected the instant strategy row");
    expect(within(instantRow).getByText("Kamino · Devnet")).toBeTruthy();
    expect(within(instantRow).queryByText("Instant")).toBeNull();
    expect(within(instantRow).getAllByRole("cell")).toHaveLength(5);

    const strategyTable = instantRow.closest("table");
    if (!strategyTable) throw new Error("Expected the available strategies table");
    expect(
      within(strategyTable)
        .getAllByRole("columnheader")
        .map((header) => header.textContent)
    ).toEqual(["Strategy", "APY", "TVL", "Your position", "Actions"]);
    expect(within(instantRow).getByText("$12.3M")).toBeTruthy();

    const delayedRow = screen.getByText("Veda Treasury Fund").closest("tr");
    if (!delayedRow) throw new Error("Expected the delayed strategy row");
    expect(within(delayedRow).getByText("Veda · Devnet")).toBeTruthy();
    expect(within(delayedRow).queryByText("Delayed · 7 days")).toBeNull();
    // No observed APY renders the placeholder, never a fabricated rate.
    expect(within(delayedRow).getAllByRole("cell")[1]?.textContent).toBe("\u2014");
    expect(delayedRow.textContent).not.toMatch(/\d%/);
  });

  it("opens a Kamino details modal to disclose its allocations", async () => {
    const user = userEvent.setup();
    // The snapshot rides the discovery row itself: fetched two minutes ago, so
    // the disclosure reads as current.
    mocks.composition = {
      asOf: "2026-09-14T17:53:52.895Z",
      fetchedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      allocations: [
        { reserve: "reserve-1", marketName: "SOL/BTC Market", actualPct: "23.94" },
        {
          reserve: "reserve-2",
          marketName: "A deliberately long lending market name that must wrap",
          actualPct: "76.00",
        },
        // A configured reserve holding nothing says nothing about where the
        // capital is; it never becomes a row.
        { reserve: "reserve-3", marketName: "Empty Market", actualPct: "0" },
      ],
      unallocated: { pct: "0.06" },
    };
    renderWorkspace();

    const mainnetRow = screen
      .getAllByText("Kamino JLP Vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("8.1%"));
    if (!mainnetRow) throw new Error("Expected the mainnet mirror strategy row");
    // The row offers an info icon without an unexplained deployment figure.
    expect(within(mainnetRow).queryByText(/deployed/)).toBeNull();

    const disclosure = within(mainnetRow).getByRole("button", {
      name: "Show details for Kamino JLP Vault",
    });
    await user.click(disclosure);
    // The shared details layout: how the vault earns, then one weight per
    // pool, heaviest first, the idle share last, and nothing else (no token,
    // supplied or APY figures).
    const composition = await screen.findByRole("tabpanel", { name: "Composition" });
    expect(within(composition).getByText(/Borrowers pay interest and pledge assets/)).toBeTruthy();
    expect(
      within(composition)
        .getAllByRole("term")
        .map((term) => [term.textContent, term.nextElementSibling?.textContent])
    ).toEqual([
      ["A deliberately long lending market name that must wrap", "76.0%"],
      ["SOL/BTC Market", "23.9%"],
      ["Held in vault", "0.1%"],
    ]);
    expect(within(composition).queryByText("Empty Market")).toBeNull();
    // A long market name wraps whole inside its row, so nothing can run past
    // the modal's edge.
    const longName = within(composition).getByText(
      "A deliberately long lending market name that must wrap"
    );
    expect(longName.className).toContain("break-words");
    // The provider timestamp is the quiet footer every vault shares, rendered
    // in the viewer's locale and zone (so the exact time is not pinned here).
    expect(within(composition).getByText(/^Data read .+2026/)).toBeTruthy();
  });

  it("omits the idle row when nothing is unallocated", async () => {
    const user = userEvent.setup();
    mocks.composition = {
      asOf: "2026-09-14T17:53:52.895Z",
      fetchedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      allocations: [
        { reserve: "reserve-1", marketName: "SOL/BTC Market", actualPct: "60" },
        // Kamino names an unnamed market by its address; the row shortens it
        // the way SDP shows any address and keeps the full string in `title`.
        {
          reserve: "reserve-2",
          marketName: "Dwg1aeZFYtsyMEkoyJn2ak8oPqaXMWd1uui6FBkM1872",
          actualPct: "40",
        },
      ],
      unallocated: { pct: "0" },
    };
    renderWorkspace();

    const mainnetRow = screen
      .getAllByText("Kamino JLP Vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("8.1%"));
    if (!mainnetRow) throw new Error("Expected the mainnet mirror strategy row");
    const disclosure = within(mainnetRow).getByRole("button", {
      name: "Show details for Kamino JLP Vault",
    });
    await user.click(disclosure);
    const composition = await screen.findByRole("tabpanel", { name: "Composition" });
    expect(
      within(composition)
        .getAllByRole("term")
        .map((term) => [term.textContent, term.nextElementSibling?.textContent])
    ).toEqual([
      ["SOL/BTC Market", "60.0%"],
      ["Dwg1ae…1872", "40.0%"],
    ]);
    expect(within(composition).queryByText("Held in vault")).toBeNull();
    expect(within(composition).getByText("Dwg1ae…1872").getAttribute("title")).toBe(
      "Dwg1aeZFYtsyMEkoyJn2ak8oPqaXMWd1uui6FBkM1872"
    );
  });

  it("offers no details before the vault's first composition refresh, without inventing figures", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const mainnetRow = screen
      .getAllByText("Kamino JLP Vault")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("8.1%"));
    if (!mainnetRow) throw new Error("Expected the mainnet mirror strategy row");
    // The same detail line as a non-Kamino row: discovery has no snapshot for
    // the vault yet, so the row never shows a partial figure.
    expect(within(mainnetRow).getByText("Kamino")).toBeTruthy();
    expect(within(mainnetRow).queryByText(/deployed/)).toBeNull();
    // Nothing beyond the row to show yet, so no info icon and no dialog.
    expect(
      within(mainnetRow).queryByRole("button", { name: "Show details for Kamino JLP Vault" })
    ).toBeNull();
    await user.click(within(mainnetRow).getByText("Kamino JLP Vault"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps devnet Kamino rows free of details discovery never had", () => {
    renderWorkspace();

    // The devnet shelf's instant row shares the mainnet mirror's name: pick
    // the devnet row by its own observed APY.
    const instantRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!instantRow) throw new Error("Expected the instant strategy row");
    // Discovery describes Kamino's mainnet vaults only, so the devnet vault
    // has no snapshot: its detail line is the provider and network alone.
    const strategyCell = within(instantRow).getAllByRole("cell")[0];
    if (!strategyCell) throw new Error("Expected the strategy cell");
    expect(within(strategyCell).getByText("Kamino · Devnet")).toBeTruthy();
    expect(
      within(strategyCell).queryByRole("button", { name: "Show details for Steakhouse USDC" })
    ).toBeNull();
  });

  it("keeps a vault that reports nothing beyond its row a plain row", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const delayedRow = screen.getByText("Veda Treasury Fund").closest("tr");
    if (!delayedRow) throw new Error("Expected the delayed strategy row");
    expect(within(delayedRow).getByText("Veda · Devnet")).toBeTruthy();
    expect(delayedRow.getAttribute("aria-label")).toBeNull();
    expect(within(delayedRow).queryByRole("button", { name: /Show details/ })).toBeNull();
    await user.click(delayedRow);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps positions newest first until sorted, and sorts balances, APYs and TVLs with unavailable values last", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const activeSection = screen
      .getByRole("heading", { name: "Active positions" })
      .closest("section");
    const strategiesSection = screen
      .getByRole("heading", { name: "Available strategies" })
      .closest("section");
    const activeTable = activeSection?.querySelector("table");
    const strategiesTable = strategiesSection?.querySelector("table");
    if (!activeTable || !strategiesTable) throw new Error("Expected both Treasury tables");

    const firstColumn = (table: HTMLTableElement) =>
      within(table)
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("cell")[0]?.textContent);

    const balanceHeader = within(activeTable).getByRole("columnheader", { name: "Balance" });
    // The API's order, newest first: a balance that changes under an action never moves its row.
    expect(balanceHeader.getAttribute("aria-sort")).toBe("none");
    expect(firstColumn(activeTable)).toEqual([
      "Steakhouse USDCKamino · USDC",
      "Retired provider vaultKamino · USDC",
    ]);

    await user.click(within(activeTable).getByRole("button", { name: "Balance" }));
    expect(balanceHeader.getAttribute("aria-sort")).toBe("descending");
    expect(firstColumn(activeTable)).toEqual([
      "Steakhouse USDCKamino · USDC",
      "Retired provider vaultKamino · USDC",
    ]);

    await user.click(within(activeTable).getByRole("button", { name: "Balance" }));
    expect(balanceHeader.getAttribute("aria-sort")).toBe("ascending");
    expect(firstColumn(activeTable)).toEqual([
      "Retired provider vaultKamino · USDC",
      "Steakhouse USDCKamino · USDC",
    ]);

    const apyHeader = within(strategiesTable).getByRole("columnheader", { name: "APY" });
    const tvlHeader = within(strategiesTable).getByRole("columnheader", { name: "TVL" });
    expect(apyHeader.getAttribute("aria-sort")).toBe("descending");
    expect(tvlHeader.getAttribute("aria-sort")).toBe("none");
    expect(firstColumn(strategiesTable)).toEqual([
      "Kamino JLP VaultKamino",
      "Steakhouse USDCKamino",
      "Allez USDCKamino",
      "Steakhouse USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Allez USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
    ]);

    await user.click(within(strategiesTable).getByRole("button", { name: "APY" }));
    expect(apyHeader.getAttribute("aria-sort")).toBe("ascending");
    expect(firstColumn(strategiesTable)).toEqual([
      "Allez USDCKamino",
      "Steakhouse USDCKamino",
      "Kamino JLP VaultKamino",
      "Allez USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "Steakhouse USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
    ]);

    await user.click(within(strategiesTable).getByRole("button", { name: "TVL" }));
    expect(apyHeader.getAttribute("aria-sort")).toBe("none");
    expect(tvlHeader.getAttribute("aria-sort")).toBe("descending");
    expect(firstColumn(strategiesTable)).toEqual([
      "Steakhouse USDCKamino",
      "Kamino JLP VaultKamino",
      "Allez USDCKamino",
      "Allez USDCKamino · Devnet",
      "Steakhouse USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Kamino Vault USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
    ]);

    await user.click(within(strategiesTable).getByRole("button", { name: "TVL" }));
    expect(tvlHeader.getAttribute("aria-sort")).toBe("ascending");
    expect(firstColumn(strategiesTable)).toEqual([
      "Allez USDCKamino",
      "Kamino JLP VaultKamino",
      "Steakhouse USDCKamino",
      "Kamino Vault USDCKamino · Devnet",
      "RockawayX RWA USDCKamino · Devnet",
      "Steakhouse USDCKamino · Devnet",
      "Allez USDCKamino · Devnet",
      "Veda Treasury FundVeda · Devnet",
    ]);
  });

  it("reads an unreadable wallet balance as unavailable across every figure, never zero", () => {
    mocks.walletBalances = undefined;
    const view = renderWorkspace();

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
    // Nor do the wallet tiles claim an empty or a known balance.
    view.rerender(workspaceElement("cash"));
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("$2,500.00")).toBeNull();
  });

  it("counts an SDP-issued stablecoin the static catalogue cannot know", () => {
    // The API prices what it treats as USD-stable at exactly 1, issued tokens
    // included. Dropping those understated the float, and a wallet holding
    // only them read $0.00 with a confident 100% deployed.
    mocks.walletBalances = [
      {
        token: "kUSDC",
        mint: SHARE_MINT,
        amount: "119500000",
        uiAmount: "119.5",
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

    expect(screen.getAllByText("$1,000.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("100.0%")).toBeNull();
  });

  it("never claims an empty positions list over a holding it has no record of", () => {
    // "No positions yet" is a claim of absence like any other.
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

    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
    expect(screen.getByText("Positions may be incomplete")).toBeTruthy();
    expect(screen.queryByText("No positions yet")).toBeNull();
  });

  it("keeps a strategy row from printing a total another wallet contradicts", () => {
    // wallet-a's position in this vault is recorded; the reserve wallet holds
    // the same vault's shares with no row behind them, so the recorded figure
    // is a floor. The summary and that wallet's card both read unavailable, and
    // the row must not disagree with them.
    mocks.secondWalletBalances = [
      { token: "kUSDC", mint: SHARE_MINT, amount: "5000000", uiAmount: "5", decimals: 6 },
    ];
    renderWorkspace();

    const usdcRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row?.textContent?.includes("6.2%"));
    if (!usdcRow) throw new Error("Expected the USDC strategy row");
    expect(usdcRow.textContent).toContain("Live value unavailable");
    expect(usdcRow.textContent).not.toContain("125.25 USDC");
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
  });

  it("says nothing it cannot witness when the wallet read fails outright", () => {
    mocks.walletsError = true;
    const view = renderWorkspace();

    expect(screen.getByLabelText("A wallet balance could not be read")).toBeTruthy();
    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("No active position")).toBeNull();
    // No bar without a share: an empty track would read as 0% deployed.
    expect(screen.queryByTestId("treasury-allocation-bar")).toBeNull();

    view.rerender(workspaceElement("cash"));
    const walletsError = screen.getByText("Wallets could not be loaded. Refresh to try again.");
    // The failed read keeps the tile row's footprint, so the tab does not collapse.
    expect(walletsError.parentElement?.className).toContain(TREASURY_WALLETS_BODY);
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("never hides a cash tile because a catalogue row claims a stable mint as its share mint", () => {
    // A corrupt or mis-synced row must not make real USDC disappear while the
    // summary still counts it: the page would contradict itself about cash.
    mocks.corruptStableShareMint = true;
    renderWorkspace("cash");

    // The tile's amount, which only the wallet card renders.
    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
  });

  it("renders no allocation bar when the split is unavailable", () => {
    mocks.livePositionTokenValue = undefined;
    renderWorkspace();

    expect(screen.queryByTestId("treasury-allocation-bar")).toBeNull();
  });

  it("renders the summary hero and stat line without the legacy allocation bar", () => {
    renderWorkspace();

    expect(screen.queryByTestId("treasury-allocation-bar")).toBeNull();
    expect(screen.getByText("Deposited")).toBeTruthy();
    expect(screen.getByText("available cash")).toBeTruthy();
    expect(screen.getByText("est. APY")).toBeTruthy();
  });

  it("treats a catalogue row with no share mint as an incomplete vocabulary", () => {
    // A row that never named its share mint contributes nothing to the
    // vocabulary, so a real vault behind it is unnameable and no deployed
    // figure can be certified.
    mocks.strategyMissingShareMint = true;
    renderWorkspace();

    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
    expect(screen.queryByText("5.0%")).toBeNull();
  });

  it("treats a stale catalogue behind a failed revalidation as incomplete", () => {
    // SWR keeps the stale rows and sets the error. Stale means possibly
    // MISSING a newly added strategy's share mint, so no deployed figure can
    // be certified. The strategy card keeps its mainnet shelf and surfaces the
    // failed Devnet refresh without leaving stale Devnet deposit actions open.
    mocks.strategiesStaleError = true;
    renderWorkspace();

    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
    expect(screen.queryByText("5.0%")).toBeNull();
    expect(screen.queryByText("95.0%")).toBeNull();
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
  });

  it("keeps a deployed wallet honest when the positions read fails", () => {
    mocks.positionsError = true;
    const view = renderWorkspace();

    expect(within(livePositionRow()).getByText("$125.25")).toBeTruthy();
    expect(within(livePositionRow()).getByText("Last verified balance")).toBeTruthy();
    expect(livePositionRow().querySelector('[data-earn-vault-balance="stale"]')).toBeTruthy();

    // Summary side: deployed unavailable, never zero.
    expect(screen.getByLabelText("A position value could not be read")).toBeTruthy();
    // Wallet card: receipt tiles stay hidden (their mints are known from the
    // stale read), but the deployment must read unavailable, not idle.
    view.rerender(workspaceElement("cash"));
    expect(screen.queryByText("kUSDC")).toBeNull();
    expect(screen.getByText("Deployed")).toBeTruthy();
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
    expect(screen.queryByText("$130.50")).toBeNull();
    expect(screen.queryByText("0.0%")).toBeNull();
  });

  it("never erases a receipt-token holding that no recorded position accounts for", () => {
    // kPYUSD's mint is known only from the strategy catalogue and has no
    // position row (deposited outside SDP), so its tile is hidden. The
    // deployment must then read unavailable rather than the recorded-only
    // total, and the summary must not claim a share of a float it cannot see
    // in full. Also pins the catalogue half of the share-mint union: drop it
    // and the tile reappears here.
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
    const view = renderWorkspace();

    // Every read came back here, so the caption names the real problem rather
    // than blaming a position value the table below is listing fine.
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
    expect(screen.queryByLabelText("A position value could not be read")).toBeNull();
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("0.0%")).toBeNull();
    expect(screen.queryByText("100.0%")).toBeNull();

    // The strategy row must not contradict them with "No active position".
    const catalogueOnlyRow = devnetStrategyRow("Allez USDC");
    if (!catalogueOnlyRow) throw new Error("Expected the catalogue-only strategy row");
    expect(catalogueOnlyRow.textContent).toContain("Live value unavailable");
    expect(catalogueOnlyRow.textContent).not.toContain("No active position");
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();

    // The Cash tab hides the receipt tile and reads the deployment unavailable.
    view.rerender(workspaceElement("cash"));
    expect(screen.queryByText("kPYUSD")).toBeNull();
    expect(screen.getByText("Deployed")).toBeTruthy();
    expect(screen.getAllByText("Live value unavailable").length).toBeGreaterThan(0);
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText("0.0%")).toBeNull();
  });

  it("reports every money figure as unavailable while the strategy catalogue is not", () => {
    // The catalogue is the only witness that a token with no position row is a
    // receipt, so nothing deployed can be certified without it.
    mocks.strategiesUnavailable = true;
    renderWorkspace();

    expect(screen.getAllByText("$2,500.00").length).toBeGreaterThan(0);
    expect(
      screen.getByLabelText("A wallet holds vault shares with no matching position")
    ).toBeTruthy();
    expect(screen.queryByText("5.0%")).toBeNull();
    expect(screen.queryByText("95.0%")).toBeNull();
    expect(screen.queryByText("$130.50")).toBeNull();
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

  it("opens the vault exit modal from a position row", async () => {
    const user = userEvent.setup();
    renderWorkspace();

    const vaultPositionRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row && within(row).queryByRole("button", { name: "Withdraw" }));
    if (!vaultPositionRow) throw new Error("Expected vault position row");

    await user.click(within(vaultPositionRow).getByRole("button", { name: "Withdraw" }));
    expect(screen.getByRole("dialog").textContent).toBe("Withdraw from Steakhouse USDC");
  });

  it("lists a failed deposit under Needs you until a newer attempt replaces it", async () => {
    renderWorkspace();
    expect(screen.queryByRole("heading", { name: /^Needs you/ })).toBeNull();

    await publishFeed([failedDeposit()]);
    const block = screen.getByRole("heading", { name: "Needs you 1 waiting" }).closest("section");
    if (!block) throw new Error("Expected the Needs you block");
    const row = within(block).getByRole("link");
    expect(row.getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn?tab=movements&transaction=failed-deposit"
    );
    expect(row.textContent).toContain(
      "Steakhouse USDCThe wallet was short of SOL for the fee.$400.00"
    );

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
    expect(screen.queryByRole("heading", { name: /^Needs you/ })).toBeNull();
  });

  it("shows a viewer no Needs you, since each item waits on an action", async () => {
    mocks.canWrite = false;
    renderWorkspace();
    await publishFeed([failedDeposit()]);
    expect(screen.queryByRole("heading", { name: /^Needs you/ })).toBeNull();
  });

  it("gives the escrowed exit's link up to a recovery Needs you already lists", async () => {
    renderWorkspace();
    const recovery: Operation = {
      ...escrowedExit(),
      id: "chosen-recovery",
      status: "prepared",
      nextAction: { type: "select_option" },
      resourceRef: null,
      createdAt: "2026-11-20T00:00:00Z",
    };
    await publishFeed([recovery, escrowedExit()]);
    const block = screen.getByRole("heading", { name: "Needs you 1 waiting" }).closest("section");
    if (!block) throw new Error("Expected the Needs you block");
    expect(within(block).getByRole("link").getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn?tab=movements&transaction=chosen-recovery"
    );
    expect(screen.queryByRole("link", { name: "Recovery options" })).toBeNull();
  });

  it("keeps the escrowed exit's link when its recovery sits past the rows Needs you shows", async () => {
    renderWorkspace();
    // Five older failures fill Needs you, so the recovery is its sixth item and has no row.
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
    const recovery: Operation = {
      ...escrowedExit(),
      id: "chosen-recovery",
      status: "prepared",
      nextAction: { type: "select_option" },
      resourceRef: null,
      createdAt: "2026-11-20T00:00:00Z",
    };
    await publishFeed([recovery, ...failures, escrowedExit()]);
    const block = screen.getByRole("heading", { name: "Needs you 6 waiting" }).closest("section");
    if (!block) throw new Error("Expected the Needs you block");
    expect(
      within(block)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    ).not.toContain(
      "/dashboard/prj_test_sandbox/markets/earn?tab=movements&transaction=chosen-recovery"
    );
    expect(screen.getByRole("link", { name: "Recovery options" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn?tab=movements&transaction=escrowed-exit"
    );
  });

  it("links Strategies to the Movements row of an exit its provider request holds", async () => {
    renderWorkspace();
    // The exited fixture is off the table, but nothing waits on its provider yet.
    expect(screen.queryByRole("link", { name: "Recovery options" })).toBeNull();

    await observe(escrowedExit());
    expect(screen.getByRole("link", { name: "Recovery options" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn?tab=movements&transaction=escrowed-exit"
    );
  });

  it("links no recovery for an exit that settles directly, or for a viewer", async () => {
    const view = renderWorkspace();
    await observe({ ...escrowedExit(), resourceRef: { kind: "earn.movement", id: "direct-exit" } });
    expect(screen.queryByRole("link", { name: "Recovery options" })).toBeNull();

    mocks.canWrite = false;
    await observe(escrowedExit());
    view.rerender(workspaceElement());
    expect(screen.queryByRole("link", { name: "Recovery options" })).toBeNull();
  });

  it("reopens an escrowed exit from its activity once the holdings table drops the position", async () => {
    const view = renderWorkspace();
    // The exited fixture holds no shares, so its row and exit are gone from the table.
    expect(screen.queryByText("Exited provider vault")).toBeNull();
    view.rerender(workspaceElement("movements"));
    const recovery = coreFeed?.withdrawalRecovery;
    const escrowed = recovery?.positions[0];
    if (!recovery || !escrowed) throw new Error("Expected a recoverable position");
    expect(recovery.positions.map(({ id }) => id)).toEqual(["earn_vault_position_exited"]);

    await act(async () => recovery.onOpen(escrowed));
    // The dialog module loads on demand, behind its loading frame.
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toBe("Withdraw from Exited provider vault")
    );
    expect(mocks.coreAction?.defaultWithdrawAll).toBe(true);
    expect(mocks.coreAction?.intermediate).toBe(false);

    // Closing the dialog leaves the activity entry in place.
    act(() => mocks.coreAction?.onClose());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(coreFeed?.withdrawalRecovery?.positions).toEqual([escrowed]);

    // A holding row's exit afterwards starts from an amount, not the recovery's All.
    view.rerender(workspaceElement("strategies"));
    await userEvent
      .setup()
      .click(within(livePositionRow()).getByRole("button", { name: "Withdraw" }));
    expect(screen.getByRole("dialog").textContent).toBe("Withdraw from Steakhouse USDC");
    expect(mocks.coreAction?.defaultWithdrawAll).toBe(false);
  });

  it("keeps the vault exit verb live in production, where deposits are closed", () => {
    // ADR 0002: the environment fail-close guards the way IN only. A position
    // that exists in production must keep its way out.
    mocks.environment = "production";
    renderWorkspace();

    const vaultPositionRow = screen
      .getAllByText("Steakhouse USDC")
      .map((element) => element.closest("tr"))
      .find((row) => row && within(row).queryByRole("button", { name: "Withdraw" }));
    if (!vaultPositionRow) throw new Error("Expected vault position row");
    expect(
      (within(vaultPositionRow).getByRole("button", { name: "Withdraw" }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
  });

  it("opens Veda vault deposits in production once its mainnet vault is live", () => {
    // Kamino opened in PRO-1986; PRO-1777 filled Veda's mainnet deployment, so
    // the deposit-environment map opens its rows to Production projects too —
    // each provider's own deployment table decides, never a global switch.
    mocks.environment = "production";
    render(
      <EnglishTestI18n>
        <TreasurySolutionsWorkspace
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
    expect(
      (within(row).getByRole("button", { name: "Deposit" }) as HTMLButtonElement).disabled
    ).toBe(false);
    expect(screen.getByLabelText(/Rates are provider-reported and can change/)).toBeTruthy();
  });
});

describe("TreasurySolutionsWorkspace — combined strategy catalogue (PRO-1742)", () => {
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
    expect(mainnetCells.queryByRole("button", { name: "Deposit" })).toBeNull();
    expect(mainnetCells.getByText("Mainnet only")).toBeTruthy();
    expect(
      within(devnetRow as HTMLTableRowElement)
        .getByRole("button", { name: "Deposit" })
        .hasAttribute("disabled")
    ).toBe(false);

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
    expect(catalogue.getByText("Kamino JLP Vault")).toBeTruthy();
    expect(devnetStrategyRow("Steakhouse USDC")).toBeUndefined();
    expect(catalogue.getByText("Loading Devnet strategies.")).toBeTruthy();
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
    expect(
      within(devnetRow).getByRole("button", { name: "Deposit" }).hasAttribute("disabled")
    ).toBe(false);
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
    const user = userEvent.setup();
    renderWorkspace();
    vi.clearAllMocks();

    await user.click(
      within(tabRow).getByRole("button", { name: "Refresh positions, balances and activity" })
    );
    await waitFor(() => expect(mocks.refreshWalletBalances).toHaveBeenCalledOnce());
    expect(mocks.refreshPositions).toHaveBeenCalledOnce();
    expect(mocks.refreshStrategies).toHaveBeenCalledTimes(2);
    // The activity feed reads again too, so Movements needs no Refresh of its own.
    await waitFor(() => expect(earnCoreClient.operations).toHaveBeenCalled());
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

describe("TreasurySolutionsWorkspace: provider access", () => {
  const available = { entitled: true, configured: true, enabled: true };
  const everyProvider: EarnProviderAccess = Object.fromEntries(
    VAULT_DIRECT_EARN_PROVIDERS.map((provider) => [provider, available])
  );

  function renderWithAccess(providerAccess: EarnProviderAccess | null) {
    return render(
      <EnglishTestI18n>
        <TreasurySolutionsWorkspace providerAccess={providerAccess} view="strategies" />
      </EnglishTestI18n>
    );
  }

  it("offers deposits when every provider is configured and running", () => {
    renderWithAccess(everyProvider);

    const row = devnetStrategyRow("Steakhouse USDC");
    if (!row) throw new Error("Expected the devnet Steakhouse row");
    expect(within(row).getByRole("button", { name: "Deposit" }).hasAttribute("disabled")).toBe(
      false
    );
  });

  it("says access could not be checked when the read failed", () => {
    renderWithAccess(null);

    const row = devnetStrategyRow("Steakhouse USDC");
    if (!row) throw new Error("Expected the devnet Steakhouse row");
    expect(within(row).getByText("Couldn't check access")).toBeTruthy();
  });

  it("judges the deposits hint by the project's own shelf, never the mainnet preview", () => {
    const closed = /No provider takes deposits here yet/;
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
  });
});
