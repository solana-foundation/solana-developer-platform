"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import {
  type CustomerTotals,
  type EarnCorePosition,
  type EarnCorePositionSummary,
  type EarnCoreStrategy,
  type EarnCustomersResponse,
  type EarnCustomerView,
  type EarnCustomerViewTotals,
  LIVE_READ_LEDGER_MARGIN_MS,
} from "@sdp/types/earn-core";
import { earnBalanceReadContextSchema } from "@sdp/types/earn-wire";
import type { Operation } from "@sdp/types/operations";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import type { EarnCustomersQuery } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnCoreSummarySchema } from "@/lib/earn-response-schemas";
import { useCadencedSWR } from "@/lib/use-cadenced-swr";
import { useProjectId } from "@/lib/use-dashboard-project";
import {
  type EarnExitsUnderWay,
  type EarnPendingExit,
  earnExitsUnderWay,
  isReadAheadOfFeed,
  withPendingExit,
} from "./earn-pending-exit";
import { earnQueryKeys } from "./earn-query-key";
import { earnVaultWalletValue } from "./earn-vault-holding";

/**
 * A custody holding as the positions read returns it: the vault position with the ledger figures
 * behind its earnings (`costBasis`, `earned`), each null while the ledger can't state it, and what
 * its withdrawals had pending when the read began (absent while the feed was unread).
 */
export type EarnCustodyPosition = EarnVaultPosition &
  Pick<EarnCorePosition, "costBasis" | "costBasisKnown" | "earned" | "attribution"> & {
    pendingExit?: EarnPendingExit | null;
  };

/** Strategy discovery and live positions shared by every Earn product. */
async function requestJson<T>(path: string): Promise<{ status: number; body: T | undefined }> {
  const response = await dashboardRequest(path, {});
  let body: T | undefined;
  try {
    body = (await response.json()) as T;
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/** A failed or malformed read cannot become a partial portfolio. */
async function requestJsonOk<T>(path: string): Promise<T> {
  const { status, body } = await requestJson<T>(path);
  if (status < 200 || status >= 300 || !body) {
    throw new Error(errorMessage(body, status));
  }
  return body;
}

function errorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error?: { message?: string } }).error;
    if (error?.message) return error.message;
  }
  return `Request failed (${status})`;
}

const LIVE_FEED_REFRESH_MS = 15_000;
// Stay past the dashboard's 10 s SWR dedupe window on every poll.
const MIN_EARNINGS_REFRESH_MS = 11_000;
const IDLE_REFRESH_MS = 120_000;
const EARN_PAGE_SIZE = 100;
const EARN_PAGE_LIMIT = 20;

/** A scheduling hint only for holdings where the API withholds just earnings. */
function latestSettlementMs(
  read: EarnVaultPositionsRead,
  operations: readonly Operation[] | undefined
): number | undefined {
  if (read.summary?.costBasisCoverage !== "complete" || !operations) return undefined;
  const pending = new Map<string, string>();
  for (const position of read.positions) {
    if (
      position.earned === null &&
      position.costBasis != null &&
      position.tokenValue !== undefined
    ) {
      pending.set(position.id, position.custodyWalletId);
    }
  }
  if (pending.size === 0) return undefined;

  let latest: number | undefined;
  for (const { status, result, updatedAt } of operations) {
    if (status !== "completed" || !result || !("walletId" in result.source)) continue;
    if (pending.get(result.positionId) !== result.source.walletId) continue;
    const updatedAtMs = parseStoredTimestamp(updatedAt);
    if (!Number.isFinite(updatedAtMs)) continue;
    if (latest === undefined || updatedAtMs > latest) latest = updatedAtMs;
  }
  return latest;
}

/**
 * Aim the next one or two live polls just past the ledger margin. The
 * API alone decides when the balance and principal are safe to compare.
 */
export function earnVaultPositionsRefreshInterval(
  read: EarnVaultPositionsRead | undefined
): number {
  if (read?.positions.length === 0) return IDLE_REFRESH_MS;
  if (read?.lastSettledAtMs === undefined) return LIVE_FEED_REFRESH_MS;
  const remaining = read.lastSettledAtMs + LIVE_READ_LEDGER_MARGIN_MS - read.landedAt;
  if (remaining <= 0 || remaining > LIVE_READ_LEDGER_MARGIN_MS) return LIVE_FEED_REFRESH_MS;
  // Leave a second for clock skew without delaying a regular poll.
  const polls = Math.ceil(remaining / LIVE_FEED_REFRESH_MS);
  const interval = Math.ceil((remaining + 1_000) / polls);
  return Math.min(LIVE_FEED_REFRESH_MS, Math.max(MIN_EARNINGS_REFRESH_MS, interval));
}

/**
 * Read the complete strategy catalogue for the shelf. Tables sort locally, so
 * every page is required before rendering catalogue totals or ordering.
 *
 * Omit `cluster` everywhere except the mainnet preview on Earn's Strategies
 * tab. Omitted, the API answers the project's own shelf (the one a caller can
 * act on). Named, it reads that cluster's curated shelf, whose rows arrive
 * `fundable: false` from a sandbox project. The API accepts it from a
 * dashboard session only.
 */
export async function fetchEarnStrategies(cluster?: SolanaCluster): Promise<EarnCoreStrategy[]> {
  const strategies: EarnCoreStrategy[] = [];

  for (let page = 1; page <= EARN_PAGE_LIMIT; page += 1) {
    const discovery = await earnDashboardClient.discovery({
      page,
      pageSize: EARN_PAGE_SIZE,
      cluster,
    });
    const body = { data: discovery };

    strategies.push(...body.data.strategies);
    if (strategies.length >= body.data.total) {
      return strategies;
    }
    if (body.data.strategies.length < EARN_PAGE_SIZE) {
      throw new Error("Earn strategies pagination ended before the reported total");
    }
  }

  throw new Error("Earn strategies pagination exceeded its safety limit");
}

export function useEarnStrategies(options?: {
  cluster?: SolanaCluster;
  /** Poll cadence for surfaces that render data the worker rewrites; omitted never polls. */
  refreshIntervalMs?: number;
  /** False reads nothing, for a page that needs the shelf only for some rows. */
  enabled?: boolean;
}) {
  const cluster = options?.cluster;
  // The cluster is part of the key: two views of different shelves must never
  // serve each other's cache entry, while the default view keeps deduping with
  // every other default caller.
  //
  // keepPreviousData → a cluster-toggle key flip keeps the current rows on
  // screen while the full paged fetch reruns, instead of tearing the table to
  // skeletons (same pattern as activity-tab and wallet-card-balance-value).
  //
  // No focus refetch: catalogue figures move only on the five-minute metrics
  // cron, so a focus would re-page the whole shelf for nothing new. A reload
  // or the page's own Refresh reads it again. A surface that must track the
  // cron between reloads (the Strategies tab's shelves, whose rows carry the
  // vault composition snapshot) opts into `refreshIntervalMs` instead.
  const { data, error, isLoading, mutate } = useSWR(
    options?.enabled === false
      ? null
      : earnQueryKeys.strategies({ cluster: cluster ?? "environment-default" }),
    () => fetchEarnStrategies(cluster),
    {
      keepPreviousData: true,
      revalidateOnFocus: false,
      refreshInterval: options?.refreshIntervalMs,
    }
  );
  const refresh = async () => {
    await mutate();
  };
  return { strategies: data, error, isLoading, refresh };
}

/** The keyset page both live-position collections return. */
interface PositionPage<Position> {
  positions: Position[];
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * The cursor-paging loop every keyset-paged earn read shares. There is one
 * copy on purpose: the guard ladder here is what stops a bad server from
 * hurting the customer, and five drifting restatements of it had already
 * started to diverge.
 *
 * - The `seenCursors` guard turns a server that repeats or rewinds its cursor
 *   into a thrown error instead of a loop.
 * - A `hasMore` page shorter than the requested page size is refused the same
 *   way: a server that reports more rows than it returned in one page is
 *   contradicting itself, and the page-total readers already refuse that.
 * - The page-limit fallthrough throws rather than returning the prefix
 *   collected so far — a partial portfolio is worse than an error because it
 *   can hide money.
 */
export async function fetchAllCursorPages<T>(input: {
  /** Names the collection in the thrown pagination errors. */
  subject: string;
  pageSize: number;
  fetchPage: (
    before: string | undefined
  ) => Promise<{ items: T[]; hasMore: boolean; nextCursor: string | null }>;
}): Promise<T[]> {
  const items: T[] = [];
  const seenCursors = new Set<string>();
  let before: string | undefined;

  for (let page = 0; page < EARN_PAGE_LIMIT; page += 1) {
    const result = await input.fetchPage(before);
    items.push(...result.items);
    if (!result.hasMore) return items;

    const nextCursor = result.nextCursor;
    if (!nextCursor || nextCursor === before || seenCursors.has(nextCursor)) {
      throw new Error(`${input.subject} pagination did not advance`);
    }
    if (result.items.length < input.pageSize) {
      throw new Error(`${input.subject} pagination returned a short page while reporting more`);
    }
    seenCursors.add(nextCursor);
    before = nextCursor;
  }

  // A partial portfolio is worse than an error because it can hide money.
  throw new Error(`${input.subject} pagination exceeded its safety limit`);
}

/**
 * Reads every page of one live-position collection over the shared cursor
 * pager.
 */
async function fetchAllPositionPages<Position>(
  path: (query: URLSearchParams) => string,
  subject: string,
  afterMovementIds: readonly string[] = [],
  observeMinimumSlot?: (slot: number) => void,
  observeSummary?: (summary: EarnCorePositionSummary) => void
): Promise<Position[]> {
  return fetchAllCursorPages<Position>({
    subject,
    pageSize: EARN_PAGE_SIZE,
    async fetchPage(before) {
      const query = new URLSearchParams({ limit: String(EARN_PAGE_SIZE) });
      if (before) query.set("before", before);
      if (afterMovementIds.length > 0) query.set("afterMovementIds", afterMovementIds.join(","));
      if (!before && observeSummary) query.set("includeSummary", "true");

      const body = await requestJsonOk<{
        data: PositionPage<Position> & { balanceReadContext?: unknown; summary?: unknown };
      }>(path(query));
      if (!before && observeSummary) {
        const summary = earnCoreSummarySchema.safeParse(body.data.summary);
        if (summary.success) observeSummary(summary.data);
      }
      if (afterMovementIds.length > 0) {
        const context = earnBalanceReadContextSchema.safeParse(body.data.balanceReadContext);
        const acknowledgedMovements = new Set(context.success ? context.data.afterMovementIds : []);
        if (!context.success || afterMovementIds.some((id) => !acknowledgedMovements.has(id))) {
          throw new Error("Vault position read did not establish confirmation freshness");
        }
        observeMinimumSlot?.(context.data.minimumSlot);
      }
      return {
        items: body.data.positions,
        hasMore: body.data.hasMore,
        nextCursor: body.data.nextCursor,
      };
    },
  });
}

/**
 * Reads every vault position held by the selected project. The API uses an
 * opaque keyset cursor and hydrates balances live from chain, so cursor
 * progression — not row count — decides when the read is complete.
 */
export async function fetchEarnVaultPositions(
  afterMovementIds: readonly string[] = [],
  observeMinimumSlot?: (slot: number) => void,
  observeSummary?: (summary: EarnCorePositionSummary) => void
): Promise<EarnCustodyPosition[]> {
  const positions = await fetchAllPositionPages<import("@sdp/types/earn-core").EarnCorePosition>(
    // Each custody position carries its payout suggestion, so the withdraw form reads none of
    // its own; a targeted refresh reads position detail, which always carries it.
    (query) =>
      `/api/dashboard/markets/earn/positions?sourceType=wallet&includePayoutSuggestions=true&${query}`,
    "Vault positions",
    afterMovementIds,
    observeMinimumSlot,
    observeSummary
  );
  return positions.map((position) => {
    if (!("walletId" in position.source)) throw new Error("Invalid custody position identity");
    if (position.createdAt === null) throw new Error("Unexpected untracked custody position");
    return {
      ...position,
      createdAt: position.createdAt,
      custodyWalletId: position.source.walletId,
    };
  });
}

/** A positions snapshot and client read times, used to refresh after confirmation. */
export interface EarnVaultPositionsRead {
  positions: EarnCustodyPosition[];
  summary?: EarnCorePositionSummary;
  /**
   * While a targeted or superseded read withholds `summary`, the last one a full read certified,
   * so a reader can tell whether earned to date only waits on the next full read, which drops it.
   */
  lastCertifiedSummary?: EarnCorePositionSummary;
  startedAt: number;
  landedAt: number;
  /** Fixed per snapshot so a late feed response cannot restart a pending poll. */
  lastSettledAtMs?: number;
  /** A wallet read overlapped an operation change or an active feed failure. */
  needsFeedRefresh?: boolean;
  afterMovementIds?: readonly string[];
  minimumSlot?: number;
  minimumSlotsByPositionId?: ReadonlyMap<string, number>;
  minimumSlotMovementIdsByPositionId?: ReadonlyMap<string, string>;
}

/**
 * Keep each position's evidence together. A position with more than 100
 * movements gets its own batches, so their minimum slots can be compared
 * without borrowing the slot of an unrelated position.
 */
function vaultBalanceReadBatches(
  movementIds: readonly string[],
  positionIds?: ReadonlyMap<string, string>
): string[][] {
  if (movementIds.length <= 100) return [[...movementIds]];
  const byPosition = new Map<string, string[]>();
  for (const id of movementIds) {
    const positionId = positionIds?.get(id);
    if (!positionId) throw new Error("Missing position for batched balance verification");
    const group = byPosition.get(positionId) ?? [];
    group.push(id);
    byPosition.set(positionId, group);
  }
  const batches: string[][] = [];
  let batch: string[] = [];
  for (const group of byPosition.values()) {
    if (batch.length + group.length > 100) {
      if (batch.length > 0) batches.push(batch);
      batch = [];
    }
    if (group.length > 100) {
      for (let index = 0; index < group.length; index += 100)
        batches.push(group.slice(index, index + 100));
    } else batch.push(...group);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** At most two portfolio reads at once, even after a prolonged outage. */
async function readVaultBalanceBatches(batches: readonly string[][]) {
  const results: {
    batch: string[];
    positions: EarnCustodyPosition[];
    minimumSlot?: number;
    summary?: EarnCorePositionSummary;
  }[] = [];
  let next = 0;
  let stopped = false;
  async function readNext(): Promise<void> {
    if (stopped) return;
    const index = next++;
    const batch = batches[index];
    if (!batch) return;
    try {
      let minimumSlot: number | undefined;
      let summary: EarnCorePositionSummary | undefined;
      const positions = await fetchEarnVaultPositions(
        batch,
        (slot) => {
          minimumSlot = Math.max(minimumSlot ?? 0, slot);
        },
        batches.length === 1
          ? (value) => {
              summary = value;
            }
          : undefined
      );
      results[index] = { batch, positions, minimumSlot, summary };
      return readNext();
    } catch (error) {
      stopped = true;
      throw error;
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, batches.length) }, () => readNext()));
  return results;
}

export async function readEarnVaultPositions(
  afterMovementIds: readonly string[] = [],
  positionIds?: ReadonlyMap<string, string>
): Promise<EarnVaultPositionsRead> {
  const startedAt = Date.now();
  const batches = vaultBalanceReadBatches(afterMovementIds, positionIds);
  const verified = new Map<string, { position: EarnCustodyPosition | undefined; slot: number }>();
  let positions: EarnCustodyPosition[] = [];
  let minimumSlot: number | undefined;
  const reads = await readVaultBalanceBatches(batches);
  for (const { batch, positions: batchPositions, minimumSlot: batchSlot } of reads) {
    positions = batchPositions;
    if (batchSlot !== undefined) minimumSlot = Math.max(minimumSlot ?? 0, batchSlot);
    if (batches.length > 1) {
      const byId = new Map(positions.map((position) => [position.id, position]));
      for (const id of batch) {
        const positionId = positionIds?.get(id);
        if (!positionId || batchSlot === undefined)
          throw new Error("Missing position balance verification");
        // Multiple batches for one position must use the greatest proven slot,
        // even when confirmation arrival order differs from chain slot order.
        if ((verified.get(positionId)?.slot ?? -1) <= batchSlot)
          verified.set(positionId, { position: byId.get(positionId), slot: batchSlot });
      }
    }
  }
  if (batches.length > 1) {
    const combined = new Map(positions.map((position) => [position.id, position]));
    for (const [id, { position }] of verified) {
      if (position) combined.set(id, position);
      else combined.delete(id);
    }
    positions = [...combined.values()];
  }
  return {
    positions,
    summary: reads[0]?.summary,
    startedAt,
    landedAt: Date.now(),
    afterMovementIds,
    minimumSlot,
  };
}

/** Read only changed positions, preserving the same movement and slot checks as a full read. */
async function readTargetedVaultPositions(
  afterMovementIds: readonly string[],
  positionIds: ReadonlyMap<string, string>
): Promise<EarnVaultPositionsRead> {
  const startedAt = Date.now();
  const groups = new Map<string, string[]>();
  for (const movementId of afterMovementIds) {
    const positionId = positionIds.get(movementId);
    if (!positionId) throw new Error("Missing position for balance verification");
    const ids = groups.get(positionId) ?? [];
    ids.push(movementId);
    groups.set(positionId, ids);
  }
  const pending = [...groups];
  const positions: EarnCustodyPosition[] = [];
  const minimumSlotsByPositionId = new Map<string, number>();
  const minimumSlotMovementIdsByPositionId = new Map<string, string>();
  let minimumSlot: number | undefined;
  let next = 0;
  let stopped = false;
  async function readNext(): Promise<void> {
    while (!stopped && next < pending.length) {
      const group = pending[next++];
      if (!group) return;
      const [positionId, ids] = group;
      let strongest: import("@sdp/types/earn-core").EarnCorePosition | undefined;
      let strongestSlot = -1;
      let strongestMovementId: string | undefined;
      for (let index = 0; !stopped && index < ids.length; index += 100) {
        const batch = ids.slice(index, index + 100);
        const position = await earnDashboardClient.position(positionId, {
          afterMovementIds: batch.join(","),
        });
        const context = earnBalanceReadContextSchema.parse(position.balanceReadContext);
        const acknowledged = new Set(context.afterMovementIds);
        if (
          batch.some((id) => !acknowledged.has(id)) ||
          context.minimumSlotMovementId === undefined ||
          !batch.includes(context.minimumSlotMovementId)
        )
          throw new Error("Position read did not establish confirmation freshness");
        if (context.minimumSlot >= strongestSlot) {
          strongest = position;
          strongestSlot = context.minimumSlot;
          strongestMovementId = context.minimumSlotMovementId;
        }
      }
      if (
        !strongest ||
        !strongestMovementId ||
        !("walletId" in strongest.source) ||
        strongest.createdAt === null
      )
        throw new Error("Invalid custody position identity");
      minimumSlot = Math.max(minimumSlot ?? 0, strongestSlot);
      minimumSlotsByPositionId.set(positionId, strongestSlot);
      minimumSlotMovementIdsByPositionId.set(positionId, strongestMovementId);
      const position = {
        ...strongest,
        createdAt: strongest.createdAt,
        custodyWalletId: strongest.source.walletId,
      };
      if (
        !isVerifiedClosedPosition(position) &&
        (position.shares === undefined || earnVaultWalletValue(position) === undefined)
      )
        throw new Error("Position balance is unavailable after the operation");
      positions.push(position);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(2, pending.length) }, async () => {
      try {
        await readNext();
      } catch (error) {
        stopped = true;
        throw error;
      }
    })
  );
  return {
    positions,
    afterMovementIds,
    minimumSlot,
    minimumSlotsByPositionId,
    minimumSlotMovementIdsByPositionId,
    startedAt,
    landedAt: Date.now(),
  };
}

/** Retain one last verified value per current position, plus the newest raw read. */
export function appendVaultPositionsRead(
  reads: readonly EarnVaultPositionsRead[],
  read: EarnVaultPositionsRead
): readonly EarnVaultPositionsRead[] {
  if (reads[reads.length - 1] === read) return reads;
  const missing = new Set(
    read.positions
      .filter((position) => earnVaultWalletValue(position) === undefined)
      .map(({ id }) => id)
  );
  const retained: EarnVaultPositionsRead[] = [];
  for (let index = reads.length - 1; index >= 0 && missing.size > 0; index -= 1) {
    const previous = reads[index];
    if (!previous) continue;
    const positions = previous.positions.filter((position) => {
      if (!missing.has(position.id) || earnVaultWalletValue(position) === undefined) return false;
      missing.delete(position.id);
      return true;
    });
    if (positions.length > 0) retained.unshift({ ...previous, positions });
  }
  return [...retained, read];
}

function vaultPositionsReadKey(
  afterMovementIds: readonly string[],
  positionIds: ReadonlyMap<string, string> | undefined,
  exits: EarnExitsUnderWay | undefined
): string {
  return JSON.stringify([
    exits?.key,
    afterMovementIds.map((id) => [id, positionIds?.get(id) ?? null]),
  ]);
}

function isVerifiedClosedPosition(position: EarnVaultPosition): boolean {
  return (
    position.closedAt !== null &&
    position.shares !== undefined &&
    isEarnVaultHoldingEmpty({
      shares: position.shares,
      parIntermediate: position.parIntermediate,
    })
  );
}

/** A return can already be in the wallet on the first read, including a late feed. */
function hasUnpricedReturn(
  positions: readonly EarnCustodyPosition[],
  exits: EarnExitsUnderWay | undefined
) {
  return positions.some(
    (position) =>
      exits?.returning.has(position.id) &&
      position.pendingExit != null &&
      position.pendingExit.tokenValue === undefined
  );
}

function retainedMinimumSlot(read: EarnVaultPositionsRead, observed: ReadonlyMap<string, number>) {
  let minimumSlot = read.minimumSlot;
  for (const { id } of read.positions) {
    const previous = observed.get(id);
    if (previous !== undefined) minimumSlot = Math.max(minimumSlot ?? 0, previous);
  }
  return minimumSlot;
}

/**
 * A read that cannot certify the portfolio withholds its summary and carries the last certified
 * one.
 */
function mergedSummary(
  incoming: EarnVaultPositionsRead,
  previous: EarnVaultPositionsRead | undefined,
  withheld: boolean,
  readExits: EarnExitsUnderWay | undefined
): Pick<EarnVaultPositionsRead, "summary" | "lastCertifiedSummary"> {
  if (!withheld && !hasUnpricedReturn(incoming.positions, readExits))
    return { summary: incoming.summary, lastCertifiedSummary: undefined };
  return {
    summary: undefined,
    lastCertifiedSummary: previous?.summary ?? previous?.lastCertifiedSummary,
  };
}

/** A slow response must preserve newer updates, including positions already closed. */
function retainNewerPositions(
  positions: Map<string, EarnCustodyPosition>,
  shown: ReadonlyMap<string, EarnCustodyPosition>,
  closed: ReadonlySet<string>,
  superseded: (id: string) => boolean
): boolean {
  let retained = false;
  for (const [id, position] of shown) {
    if (!superseded(id)) continue;
    positions.set(id, position);
    retained = true;
  }
  for (const id of closed) {
    if (!superseded(id)) continue;
    positions.delete(id);
    retained = true;
  }
  return retained;
}

/**
 * Live position values refresh while the surface is mounted, idling while none exists
 * (`earnVaultPositionsRefreshInterval`); `reads` keeps the recent history, newest last. The poll
 * and explicit refreshes share one in-flight read when their requests are identical. A targeted
 * refresh reads only the changed positions and withholds the summary, carrying the last certified
 * one, until the next full read.
 *
 * @param operations - The shared feed, for what each position has pending with its provider. A
 *   read that shows a withdrawal the feed has yet to report keeps that position's last copy.
 */
export function useEarnVaultPositions(operations?: readonly Operation[], feedUnavailable = false) {
  const exits = useMemo(() => earnExitsUnderWay(operations), [operations]);
  const feed = useRef({ key: exits?.key, unavailable: feedUnavailable });
  useLayoutEffect(() => {
    feed.current = { key: exits?.key, unavailable: feedUnavailable };
  }, [exits?.key, feedUnavailable]);
  const afterMovementIds = useRef<readonly string[]>([]);
  const movementPositionIds = useRef<ReadonlyMap<string, string> | undefined>(undefined);
  const inFlight = useRef(new Map<string, Promise<EarnVaultPositionsRead>>());
  const version = useRef(0);
  const latest = useRef<EarnVaultPositionsRead | undefined>(undefined);
  const observedVersions = useRef(new Map<string, number>());
  const observedSlots = useRef(new Map<string, number>());
  const strongestProofs = useRef(new Map<string, { movementId: string; slot: number }>());
  const outstandingProofs = useRef(new Map<string, string>());
  const closed = useRef(new Set<string>());
  const merge = useCallback(
    (
      incoming: EarnVaultPositionsRead,
      readVersion: number,
      targeted: boolean,
      readExits: EarnExitsUnderWay | undefined
    ) => {
      const superseded = (id: string) => (observedVersions.current.get(id) ?? -1) > readVersion;
      const shown = new Map(
        latest.current?.positions.map((position) => [position.id, position] as const)
      );
      // Never promote a wallet read under a stale feed to the next baseline.
      // A withdrawal may already be back in the wallet as the read lands.
      const stale =
        feedUnavailable ||
        feed.current.unavailable ||
        (readExits !== undefined && readExits.key !== feed.current.key);
      const positions =
        targeted || stale
          ? new Map(shown)
          : new Map(incoming.positions.map((position) => [position.id, position]));
      let withheld =
        retainNewerPositions(positions, shown, closed.current, superseded) || targeted || stale;
      const minimumSlot = retainedMinimumSlot(incoming, observedSlots.current);
      const baseline = targeted ? undefined : shown;
      for (const read of incoming.positions) {
        if (superseded(read.id)) continue;
        const held = baseline?.get(read.id);
        if (stale) {
          positions.set(read.id, held ?? { ...read, pendingExit: {} });
          continue;
        }
        const position = withPendingExit(read, readExits, held);
        const previousSlot = observedSlots.current.get(position.id);
        // A targeted read proves a movement but cannot vouch for a separate return.
        if (held && isReadAheadOfFeed(position, held, readExits)) {
          positions.set(position.id, held);
          withheld = true;
          continue;
        }
        if (isVerifiedClosedPosition(position)) {
          positions.delete(position.id);
          closed.current.add(position.id);
        } else {
          positions.set(position.id, position);
          closed.current.delete(position.id);
        }
        observedVersions.current.set(position.id, readVersion);
        const slot = incoming.minimumSlotsByPositionId?.get(position.id);
        if (slot !== undefined)
          observedSlots.current.set(position.id, Math.max(previousSlot ?? 0, slot));
      }
      const snapshot = {
        ...incoming,
        minimumSlot,
        positions: [...positions.values()],
        needsFeedRefresh: stale,
      };
      const merged = {
        ...snapshot,
        ...mergedSummary(snapshot, latest.current, withheld, readExits),
      };
      latest.current = merged;
      return merged;
    },
    [feedUnavailable]
  );
  const retainProofs = useCallback((incoming: EarnVaultPositionsRead) => {
    for (const [positionId, movementId] of incoming.minimumSlotMovementIdsByPositionId ?? []) {
      const slot = incoming.minimumSlotsByPositionId?.get(positionId);
      if (slot === undefined) throw new Error("Missing position observation slot");
      const previous = strongestProofs.current.get(positionId);
      if (previous === undefined || slot >= previous.slot)
        strongestProofs.current.set(positionId, { movementId, slot });
      for (const id of incoming.afterMovementIds ?? []) {
        if (outstandingProofs.current.get(id) === positionId) outstandingProofs.current.delete(id);
      }
    }
    const retained = new Map(outstandingProofs.current);
    for (const [positionId, proof] of strongestProofs.current)
      retained.set(proof.movementId, positionId);
    movementPositionIds.current = retained;
    afterMovementIds.current = [...retained.keys()];
  }, []);
  const read = useCallback(() => {
    const ids = afterMovementIds.current;
    const positionIds = movementPositionIds.current;
    const key = vaultPositionsReadKey(ids, positionIds, exits);
    const running = inFlight.current.get(key);
    if (running) return running;
    const readVersion = ++version.current;
    const started = readEarnVaultPositions(ids, positionIds).then((incoming) => {
      const snapshot = merge(incoming, readVersion, false, exits);
      return { ...snapshot, lastSettledAtMs: latestSettlementMs(snapshot, operations) };
    });
    const settle = () => {
      if (inFlight.current.get(key) === started) inFlight.current.delete(key);
    };
    inFlight.current.set(key, started);
    started.then(settle, settle);
    return started;
  }, [exits, merge, operations]);
  const { data, error, isLoading, mutate } = useCadencedSWR(
    earnQueryKeys.vaultPositions(),
    read,
    earnVaultPositionsRefreshInterval
  );
  // A wallet read begun before the feed answered may still include the withdrawn
  // funds. Wait for a fresh read before adding anything the provider now holds.
  const [firstExits, setFirstExits] = useState(exits);
  if (firstExits === undefined && exits !== undefined) setFirstExits(exits);
  const overlappingRead = useMemo(() => {
    if (!data || !firstExits?.pending.size) return undefined;
    let overlap = false;
    const positions = data.positions.map((position) => {
      if (position.pendingExit !== undefined || !firstExits.pending.has(position.id))
        return position;
      overlap = true;
      return { ...position, pendingExit: {} };
    });
    return overlap ? { ...data, positions, summary: undefined } : undefined;
  }, [data, firstExits]);
  const needsRefresh =
    !feedUnavailable &&
    exits !== undefined &&
    (overlappingRead !== undefined || data?.needsFeedRefresh === true);
  useEffect(() => {
    if (needsRefresh) void mutate();
  }, [needsRefresh, mutate]);
  const newest = overlappingRead ?? data;
  const [history, setHistory] = useState<readonly EarnVaultPositionsRead[]>([]);
  useEffect(() => {
    if (newest) {
      if (latest.current === undefined) latest.current = newest;
      setHistory((current) => appendVaultPositionsRead(current, newest));
    }
  }, [newest]);
  // The history state lands one render late; fold the newest read in directly.
  const reads = useMemo(
    () => (newest ? appendVaultPositionsRead(history, newest) : history),
    [newest, history]
  );
  const refresh = useCallback(
    (movementIds?: readonly string[], positionIds?: ReadonlyMap<string, string>) => {
      if (movementIds && positionIds && movementIds.length > 0) {
        const retained = new Map(movementPositionIds.current);
        for (const [id, positionId] of positionIds) {
          retained.set(id, positionId);
          outstandingProofs.current.set(id, positionId);
        }
        movementPositionIds.current = retained;
        afterMovementIds.current = [...new Set([...afterMovementIds.current, ...movementIds])];
        // A detail response cannot establish the rest of an uninitialized portfolio.
        if (latest.current === undefined)
          return mutate(read(), { revalidate: false, throwOnError: true }).catch(async (cause) => {
            await mutate();
            throw cause;
          });
        const targets = new Set(movementIds.map((id) => positionIds.get(id)));
        const proofIds = afterMovementIds.current.filter((id) => targets.has(retained.get(id)));
        const key = `targeted:${vaultPositionsReadKey(proofIds, retained, exits)}`;
        let started = inFlight.current.get(key);
        if (!started) {
          const readVersion = ++version.current;
          started = readTargetedVaultPositions(proofIds, retained).then((incoming) => {
            const merged = merge(incoming, readVersion, true, exits);
            retainProofs(incoming);
            return merged;
          });
          const settle = () => inFlight.current.delete(key);
          inFlight.current.set(key, started);
          started.then(settle, settle);
        }
        return mutate(started, { revalidate: false, throwOnError: true });
      }
      if (movementIds) {
        afterMovementIds.current = [...movementIds];
        movementPositionIds.current = positionIds;
      }
      // Explicit mutation propagates failures; a bare SWR revalidation can
      // resolve with cached data after its fetcher failed.
      return mutate(read(), { revalidate: false, throwOnError: true });
    },
    [exits, mutate, read, merge, retainProofs]
  );
  return { positions: newest?.positions, reads, error, isLoading, refresh };
}

export type EarnCustomersSummary = EarnCorePositionSummary & {
  customerTotals: Record<EarnCustomerView, EarnCustomerViewTotals>;
};

export async function fetchEarnWalletPositionSummary(): Promise<EarnCustomersSummary> {
  const response = await earnDashboardClient.positions({
    sourceType: "address",
    includeSummary: true,
    includeCustomerRoutes: true,
    limit: 1,
  });
  const { summary } = response;
  if (!summary) throw new Error("Missing wallet position summary");
  const { customerTotals } = summary;
  if (!customerTotals) throw new Error("Missing customer totals");
  return { ...summary, customerTotals };
}

export function earnWalletSummaryRefreshInterval(
  detailsVisible: boolean,
  environment = process.env.NODE_ENV
): number {
  if (environment === "development") return 3_000;
  return detailsVisible ? 15_000 : 60_000;
}

/** Read time moves only when a new customer snapshot lands. */
async function readCustomerPositions() {
  const summary = await fetchEarnWalletPositionSummary();
  return { summary, readAt: Date.now() };
}

/** Live customer portfolio totals refresh while the Customers tab is mounted. */
export function useEarnWalletPositionSummary({
  detailsVisible = false,
}: {
  detailsVisible?: boolean;
} = {}) {
  const { data, error, isLoading, isValidating, mutate } = useSWR(
    earnQueryKeys.customerPositions(),
    readCustomerPositions,
    customersPoll(earnWalletSummaryRefreshInterval(detailsVisible))
  );
  return {
    summary: data?.summary,
    readAt: data?.readAt,
    error,
    isInitialLoading: isLoading && data === undefined,
    refresh: async () => {
      if (!isValidating) await mutate();
    },
  };
}

/** A failed refresh retains the last successful read for this period. */
export type CustomerTotalsRead =
  | { status: "loading"; totals: undefined }
  | { status: "failed"; totals: CustomerTotals | undefined; retrying: boolean; retry: () => void }
  | { status: "ready"; totals: CustomerTotals };

/** Customer totals for one period leave the positions alone. */
export function useEarnCustomerTotals({
  from,
  to,
}: {
  from?: string;
  to?: string;
}): CustomerTotalsRead {
  const project = useProjectId();
  const { data, error, isValidating, mutate } = useSWR(
    earnQueryKeys.customerTotals(project, from, to),
    () => earnDashboardClient.customerTotals({ from, to }),
    {
      // Another period's figures never stand in for this one's.
      keepPreviousData: false,
      refreshInterval: earnWalletSummaryRefreshInterval(false),
    }
  );
  if (error !== undefined) {
    return { status: "failed", totals: data, retrying: isValidating, retry: () => void mutate() };
  }
  return data === undefined
    ? { status: "loading", totals: undefined }
    : { status: "ready", totals: data };
}

const DASHBOARD_DEDUPE_MS = 10_000;

function customersPoll(refreshInterval: number | undefined) {
  return refreshInterval !== undefined && refreshInterval < DASHBOARD_DEDUPE_MS
    ? { refreshInterval, dedupingInterval: Math.floor(refreshInterval / 2) }
    : { refreshInterval };
}

function customersList(query: EarnCustomersQuery | null) {
  return JSON.stringify(
    query && [query.view, query.provider, query.providerReference, query.search, query.ownerAddress]
  );
}

export function useEarnCustomers(
  query: EarnCustomersQuery | null,
  {
    refreshInterval,
    onRead,
  }: {
    refreshInterval: number | undefined;
    onRead?: (customers: EarnCustomersResponse) => void;
  }
) {
  const project = useProjectId();
  const key = query === null ? null : earnQueryKeys.customers(project, query);
  const read = JSON.stringify(key);
  const list = customersList(query);
  const { data, error, isValidating, mutate } = useSWR(
    key,
    query === null
      ? null
      : async () => ({ read, list, customers: await earnDashboardClient.customers(query) }),
    {
      ...customersPoll(refreshInterval),
      keepPreviousData: true,
      onSuccess: (answer) => onRead?.(answer.customers),
    }
  );
  return {
    customers: data?.customers,
    isCurrent: data?.read === read,
    isSameList: data?.list === list,
    isReading: isValidating,
    error,
    retry: () => void mutate(),
  };
}
