"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
import { useCallback, useMemo, useRef, useState } from "react";
import { useEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import type { EarnFundingWallet } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import {
  type EarnStrategiesInFlight,
  earnCustodyStrategiesInFlight,
  isPendingExit,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import { useEarnOperationStatusChanges } from "@/lib/earn-operation-status-changes";
import { isEarnOperationTerminal, useEarnOperations } from "@/lib/earn-operations";
import { useSolanaCluster } from "@/lib/use-solana-cluster";
import {
  estimatedHoldingsApy,
  type HoldingsAllocation,
  hasPendingExit,
  holdingsEarnedPending,
  holdingsEarnedUsd,
  holdingsShelfScope,
  onShelfPositions,
  summarizeHoldingsAllocation,
  type VaultShareMintVocabulary,
} from "./holdings-allocation";
import { useHoldingsBalances } from "./use-holdings-balances";

const EMPTY_HOLDINGS_ACTIVITIES = [] as const;

// The shelf polls at the composition worker's own cadence: each row carries the vault composition
// snapshot the worker rewrites every EARN_COMPOSITION_REFRESH_MINUTES, so an open page tracks it
// without a reload or a manual refresh, at the cadence the snapshot can actually change.
export const HOLDINGS_SHELF_REFRESH_MS = EARN_COMPOSITION_REFRESH_MINUTES * 60_000;

/**
 * Every share mint the page knows about, from positions AND the shelf: a wallet can hold receipt
 * tokens for a strategy it has no recorded position in (deposited outside SDP), and those are still
 * vault shares. A USD-stable mint can never be a share mint; a corrupt shelf row claiming one must
 * not make held cash read as unrecorded shares.
 *
 * The known set is best-effort. `complete` is the stricter claim a certified deployed total needs:
 * the shelf landed at all (it is the only witness for a holding with no position row), the read is
 * not stale behind a failed revalidation, and every row named its share mint.
 */
function holdingsShareMints(
  positions: readonly EarnVaultPosition[] | undefined,
  strategies: readonly EarnStrategy[] | undefined,
  strategiesError: unknown
): VaultShareMintVocabulary {
  const known = new Set<string>();
  for (const position of positions ?? []) {
    if (!isWellKnownUsdStableMint(position.shareMint)) {
      known.add(position.shareMint);
    }
  }
  for (const strategy of strategies ?? []) {
    const shareMint = strategy.shareMint;
    if (shareMint && !isWellKnownUsdStableMint(shareMint)) {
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

/** The average APY across what the figures count, or why there is none. */
export type HoldingsApy =
  | { readonly kind: "known"; readonly value: string }
  /** A position holds its par intermediate (Hastra wYLDS), which SDP reads no rate for. */
  | { readonly kind: "intermediate" }
  /** Nothing is held, or a value or a rate is missing. */
  | { readonly kind: "unknown" };

const UNKNOWN_APY = { kind: "unknown" } as const satisfies HoldingsApy;

function holdingsPortfolioApy(
  allocation: HoldingsAllocation,
  positions: readonly EarnVaultPosition[] | undefined,
  positionsError: unknown,
  strategies: readonly EarnStrategy[] | undefined,
  strategiesError: unknown
): HoldingsApy {
  // What a withdrawal has pending earns no rate, so a total waiting only on its payout holds nothing
  // up here.
  const counted =
    allocation.deployedValue !== undefined || allocation.deployedAbsence === "awaitsPayout";
  if (!counted || positionsError || strategiesError) return UNKNOWN_APY;
  const held = onShelfPositions(positions, allocation.offShelfPositionIds);
  const value = estimatedHoldingsApy({ positions: held, strategies });
  if (value !== undefined) return { kind: "known", value };
  return held?.some(({ parIntermediate }) => parIntermediate !== undefined)
    ? { kind: "intermediate" }
    : UNKNOWN_APY;
}

/** First-read stage shared by the holdings and Markets summaries. */
export type HoldingsReadStage = "loading" | "failed" | "ready";

function holdingsReadStage(
  { positions, positionsError, wallets, walletsError }: ReturnType<typeof useHoldingsBalances>,
  listingUnread: boolean
): HoldingsReadStage {
  const positionsUnread = positions === undefined;
  const walletsUnread = wallets === undefined;
  if ((positionsUnread && positionsError) || (walletsUnread && walletsError)) return "failed";
  if (positionsUnread || walletsUnread || listingUnread) return "loading";
  return "ready";
}

/**
 * Refreshes the holdings an operation's settlement changed, the one rule every surface that shows
 * them follows: a movement that completed refreshes its position and wallet as a pair, past that
 * movement; a withdrawal its provider took on, or a request that ended there (paid, or cancelled
 * with its holdings returned), refreshes every holding. Provider heartbeats can change
 * `updatedAt` without changing any holding, so it acts only when the status, resource or result
 * changes.
 *
 * @param balances - The holdings reads to refresh.
 * @returns A callback taking each operation as the feed now has it.
 */
function useHoldingsSettlementRefresh({
  refresh,
  refreshOperation,
}: Pick<ReturnType<typeof useHoldingsBalances>, "refresh" | "refreshOperation">) {
  const settled = useRef(new Map<string, string>());
  return useCallback(
    (operation: Operation) => {
      const balance = JSON.stringify([operation.status, operation.resourceRef, operation.result]);
      if (settled.current.get(operation.id) === balance) return;
      settled.current.set(operation.id, balance);
      const result = operation.result;
      if (!result || !("walletId" in result.source)) return;
      if (operation.status === "completed" && operation.resourceRef?.kind === "earn.movement") {
        void refreshOperation(operation.resourceRef.id, result.positionId, result.source.walletId);
      } else if (
        isPendingExit(operation) ||
        (operation.resourceRef?.kind === "earn.withdrawal_request" &&
          isEarnOperationTerminal(operation))
      ) {
        void refresh();
      }
    },
    [refresh, refreshOperation]
  );
}

/**
 * The strategies whose missing cost basis in a positions read waits on SDP: each SDP moved money in
 * since that read landed, kept until the next one lands, less any now waiting on its provider. The
 * feed can report a movement done a render before its settlement refresh starts, while the read
 * still lacks the movement's principal, so its strategy waits until a read after it.
 *
 * @param inFlight - The feed's custody movements under way (`earnCustodyStrategiesInFlight`).
 * @param read - The latest read's summary; a new one marks a new read.
 * @returns The strategies `holdingsEarnedPending` treats as moving.
 */
function useStrategiesMovedSinceRead(
  { sdp, provider }: EarnStrategiesInFlight,
  read: EarnCorePositionSummary | undefined
): ReadonlySet<string> {
  // Compared during render, React's no-effect way to reset state on a change, so no frame shows
  // the read without the movements it caught.
  const [moved, setMoved] = useState({ read, keys: sdp });
  let keys = moved.keys;
  if (moved.read !== read) {
    keys = sdp;
    setMoved({ read, keys });
  } else if ([...sdp].some((key) => !keys.has(key))) {
    keys = new Set([...keys, ...sdp]);
    setMoved({ read, keys });
  }
  return useMemo(
    () => (provider.size === 0 ? keys : new Set([...keys].filter((key) => !provider.has(key)))),
    [keys, provider]
  );
}

/** What a wallet held as it was last seen to change, and its positions then. */
interface WalletWitness {
  held: string;
  /** Undefined until the positions are read. */
  positions: readonly EarnVaultPosition[] | undefined;
}

type WalletWitnesses = ReadonlyMap<string, WalletWitness>;

/** Each wallet's witness after a read: the one before it while the wallet holds the same. */
function witnessWallets(
  before: WalletWitnesses,
  wallets: readonly EarnFundingWallet[] | undefined,
  positions: readonly EarnVaultPosition[] | undefined
): WalletWitnesses {
  return new Map(
    wallets?.map(({ id, balances }) => {
      const held = JSON.stringify(balances?.map(({ mint, amount }) => [mint, amount]));
      const last = before.get(id);
      if (last?.positions !== undefined && last.held === held) return [id, last];
      return [
        id,
        { held, positions: positions?.filter((position) => position.custodyWalletId === id) },
      ];
    })
  );
}

/**
 * The positions as they stood when each wallet last changed. Wallets are read less often than
 * positions, and after them when a movement settles, so shares SDP has just withdrawn still show in
 * a wallet once their position has closed. The witness needs both to tell them from shares
 * deposited outside SDP. Kept by wallet, since a settled movement reads only its own again.
 *
 * @param wallets - The wallets read; a new value marks a new read.
 * @param positions - The positions read, undefined while unread.
 * @returns Every wallet's positions from when it last changed, or from the first read after that.
 */
function usePositionsAtWalletRead(
  wallets: readonly EarnFundingWallet[] | undefined,
  positions: readonly EarnVaultPosition[] | undefined
): readonly EarnVaultPosition[] {
  const positionsRead = positions !== undefined;
  const [read, setRead] = useState(() => ({
    wallets,
    positionsRead,
    witnesses: witnessWallets(new Map(), wallets, positions),
  }));
  let { witnesses } = read;
  if (read.wallets !== wallets || (positionsRead && !read.positionsRead)) {
    witnesses = witnessWallets(witnesses, wallets, positions);
    setRead({ wallets, positionsRead, witnesses });
  }
  return useMemo(
    () => [...witnesses.values()].flatMap((witness) => witness.positions ?? []),
    [witnesses]
  );
}

/**
 * The project's custody-wallet holdings and the figures summed from them, over one set of reads:
 * the positions and funding wallets (`useHoldingsBalances`) and the project's own shelf. Earn's
 * Strategies tab and the Markets overview both call it, so they share every SWR key and the
 * overview's "In strategies" is the very figure Strategies shows, from the same read.
 *
 * A holding in a strategy the shelf no longer lists stays out of every figure
 * (`offShelfPositionIds`). Earnings use the API's custody summary. A failed read withholds its
 * affected figures, including a stale active feed: money waiting on a provider would go
 * missing from them unsaid. The shared feed refreshes holdings when work settles.
 */
export function useHoldingsSummary({ includePortfolioApy = false } = {}) {
  const cluster = useSolanaCluster();
  const shelf = useEarnStrategies({ refreshIntervalMs: HOLDINGS_SHELF_REFRESH_MS });
  const { operations, activeError: feedError, retry: retryOperations } = useEarnOperations();
  const balances = useHoldingsBalances(EMPTY_HOLDINGS_ACTIVITIES, operations, feedError);
  const {
    lastCertifiedPositionSummary,
    positions,
    positionsError,
    positionSummary,
    wallets,
    walletsError,
  } = balances;
  const { strategies, error: strategiesError } = shelf;
  const shareMints = useMemo(
    () => holdingsShareMints(positions, strategies, strategiesError),
    [positions, strategies, strategiesError]
  );
  const shelfScope = useMemo(
    () => holdingsShelfScope(cluster, strategies, Boolean(strategiesError)),
    [cluster, strategies, strategiesError]
  );
  const positionsAtWalletRead = usePositionsAtWalletRead(wallets, positions);
  const allocation = useMemo(
    () =>
      summarizeHoldingsAllocation({
        positions,
        positionsAtWalletRead,
        positionsFailed: Boolean(positionsError),
        shareMints,
        shelf: shelfScope,
        wallets: walletsError ? undefined : wallets,
      }),
    [
      positions,
      positionsAtWalletRead,
      positionsError,
      shareMints,
      shelfScope,
      wallets,
      walletsError,
    ]
  );
  const portfolioApy = useMemo(
    () =>
      includePortfolioApy
        ? holdingsPortfolioApy(allocation, positions, positionsError, strategies, strategiesError)
        : UNKNOWN_APY,
    [includePortfolioApy, allocation, positions, positionsError, strategies, strategiesError]
  );
  const earnedUsd = useMemo(
    () =>
      positionsError || hasPendingExit(onShelfPositions(positions, allocation.offShelfPositionIds))
        ? undefined
        : holdingsEarnedUsd(positionSummary, shelfScope.strategyKeys),
    [allocation, positions, positionSummary, positionsError, shelfScope]
  );
  const inFlight = useMemo(
    () => earnCustodyStrategiesInFlight(operations, strategies, positions),
    [operations, positions, strategies]
  );
  const movingStrategyKeys = useStrategiesMovedSinceRead(inFlight, positionSummary);
  // Earned waits while SDP moves money, then on the next full read and the API's 30 s window; the
  // summaries show that wait on earned alone, so In strategies, APY and cash never wait on it.
  const earnedPending = useMemo(
    () =>
      !positionsError &&
      holdingsEarnedPending({
        summary: positionSummary,
        lastCertified: lastCertifiedPositionSummary,
        strategyKeys: shelfScope.strategyKeys,
        movingStrategyKeys,
      }),
    [lastCertifiedPositionSummary, movingStrategyKeys, positionSummary, positionsError, shelfScope]
  );
  // The shelf decides what counts and where a holding is listed, and the feed what each one has
  // pending with its provider, so their first answers gate both.
  const listingUnread =
    (strategies === undefined && !strategiesError) || (operations === undefined && !feedError);
  const readStage = holdingsReadStage(balances, listingUnread);
  const refreshSettledHoldings = useHoldingsSettlementRefresh(balances);
  useEarnOperationStatusChanges(refreshSettledHoldings);
  return {
    allocation,
    balances,
    earnedUsd,
    /** Earned to date waits on a movement that just settled (`holdingsEarnedPending`). */
    earnedPending,
    /** Strategies SDP moved money in since the summary was read, for a figure of one's own. */
    movingStrategyKeys,
    /** Strategies a custody movement waits on its provider in (`settling`), at times for days. */
    settlingStrategyKeys: inFlight.provider,
    portfolioApy,
    readStage,
    refreshSettledHoldings,
    shelf,
    /** The shelf or the feed has neither rows nor an error yet, so no holding can be listed. */
    listingUnread,
    /** Re-reads whatever has failed: the positions, the wallets, the shelf and the feed. */
    retryFailedReads: async () => {
      await Promise.allSettled([
        balances.retryFailedReads(),
        strategiesError ? shelf.refresh() : undefined,
        feedError ? retryOperations() : undefined,
      ]);
    },
  };
}
