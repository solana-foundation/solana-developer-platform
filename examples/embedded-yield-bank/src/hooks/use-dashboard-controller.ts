"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, getDashboard, getOperations } from "@/lib/api";
import {
  prepareDepositOperation,
  prepareWithdrawalOperation,
  refreshPreparedOperation,
  requestOperationCancellation,
  resumePendingOperation,
  submitPreparedOperation,
} from "@/lib/core-api";
import {
  type EarnOperation,
  isOperationActive,
  isOperationInFlight,
} from "@/lib/core-operation";
import { laterRead, mergeOperations } from "@/lib/transfer";
import type { DashboardData } from "@/types";

export type TransferDirection = "to-savings" | "to-checking";

const BACKGROUND_REFRESH_MS = 30_000;
const RATE_LIMIT_PAUSE_MS = 10_000;
const FAST_POLL_MS = 2_000;

/**
 * Delay before the next status read of work in flight. Matches SDP's worker:
 * every two seconds while it moves, then backing off, because every viewer of
 * the hosted demo shares one API key's request budget.
 */
function statusPollDelay(stillForMs: number): number {
  if (stillForMs < 2 * 60_000) return FAST_POLL_MS;
  if (stillForMs < 10 * 60_000) return 10_000;
  return 30_000;
}

/** Drop reads the dashboard has caught up with. */
function pruneObserved(
  observed: Readonly<Record<string, EarnOperation>>,
  listed: readonly EarnOperation[]
): Readonly<Record<string, EarnOperation>> {
  const byId = new Map(listed.map((operation) => [operation.id, operation]));
  const kept = Object.entries(observed).filter(([id, read]) => {
    const known = byId.get(id);
    return !known || laterRead(known, read) !== known;
  });
  return kept.length === Object.keys(observed).length
    ? observed
    : Object.fromEntries(kept);
}

/**
 * Dashboard reads plus the transfers this page starts. Progress shows the
 * moment the customer acts; balances only ever come from reads, and a
 * transfer reads as finished in the same render as the balances it changed.
 */
export function useDashboardController() {
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  // Operation reads made since the last dashboard read, by ID.
  const [observed, setObserved] = useState<
    Readonly<Record<string, EarnOperation>>
  >({});
  // Preparations the customer confirmed whose submission is still in flight.
  const [confirming, setConfirming] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const loaded = useRef(false);
  const pausedUntil = useRef(0);
  const dashboardRead = useRef<Promise<DashboardData | null> | null>(null);
  // While a transfer moves, the chain confirms before SDP finishes it, so a
  // background dashboard read would show its balances before its status.
  const transferMoving = useRef(false);
  const cancelRefused = useRef(false);

  const observe = useCallback((reads: readonly EarnOperation[]) => {
    setObserved((current) => {
      let next = current;
      for (const read of reads) {
        const known = next[read.id];
        if (known && laterRead(known, read) === known) continue;
        next = { ...next, [read.id]: read };
      }
      return next;
    });
  }, []);

  /** One dashboard read at a time; callers during a read share it. Null when it failed. */
  const refresh = useCallback((): Promise<DashboardData | null> => {
    dashboardRead.current ??= (async () => {
      try {
        const next = await getDashboard();
        loaded.current = true;
        setData(next);
        setError(undefined);
        setObserved((current) => pruneObserved(current, next.operations));
        return next;
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 429) {
          pausedUntil.current =
            Date.now() + (caught.retryAfterMs ?? RATE_LIMIT_PAUSE_MS);
          if (loaded.current) return null;
        }
        setError(
          caught instanceof Error ? caught.message : "Unable to load the demo"
        );
        return null;
      } finally {
        dashboardRead.current = null;
      }
    })();
    return dashboardRead.current;
  }, []);

  useEffect(() => {
    function refreshIdle() {
      if (
        !document.hidden &&
        Date.now() >= pausedUntil.current &&
        !transferMoving.current
      )
        void refresh();
    }
    void refresh();
    const timer = window.setInterval(refreshIdle, BACKGROUND_REFRESH_MS);
    document.addEventListener("visibilitychange", refreshIdle);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIdle);
    };
  }, [refresh]);

  useEffect(() => {
    let active = true;
    async function recover() {
      try {
        if (await resumePendingOperation()) {
          if (active) await refresh();
        }
      } catch (caught) {
        if (active)
          toast.error(
            caught instanceof Error
              ? caught.message
              : "Pending transfer needs recovery"
          );
      }
    }
    void recover();
    const timer = window.setInterval(
      () => void recover(),
      BACKGROUND_REFRESH_MS
    );
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const operations = useMemo(
    () => mergeOperations(data?.operations ?? [], Object.values(observed)),
    [data, observed]
  );
  const watchedIds = operations
    .filter(
      (operation) =>
        isOperationInFlight(operation) || confirming.has(operation.id)
    )
    .map((operation) => operation.id)
    .join(",");

  // Watch only work in flight, with one light read per tick.
  useEffect(() => {
    if (!watchedIds) return;
    const ids = watchedIds.split(",");
    const watched = new Set(ids);
    let stopped = false;
    let running = false;
    let timer: number | undefined;
    let lastSeen = "";
    let movedAt = Date.now();
    // An API that refuses the light read gets full dashboard reads instead.
    let lightReads = true;
    transferMoving.current = true;
    function note(reads: readonly EarnOperation[]) {
      const seen = reads.map((read) => `${read.id}:${read.status}`).join();
      if (seen === lastSeen) return;
      lastSeen = seen;
      movedAt = Date.now();
    }
    async function readStatuses() {
      const reads = await getOperations(ids);
      if (stopped) return;
      note(reads);
      observe(reads.filter(isOperationInFlight));
      // A final status waits for the dashboard read that carries its balances.
      if (reads.some((read) => !isOperationActive(read))) {
        if ((await refresh()) === null && !stopped) observe(reads);
      }
    }
    async function readDashboard() {
      const next = await refresh();
      if (next) note(next.operations.filter((item) => watched.has(item.id)));
    }
    async function tick() {
      if (stopped || running) return;
      running = true;
      window.clearTimeout(timer);
      try {
        if (!document.hidden && Date.now() >= pausedUntil.current) {
          if (lightReads) await readStatuses();
          else await readDashboard();
        }
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 429) {
          pausedUntil.current =
            Date.now() + (caught.retryAfterMs ?? RATE_LIMIT_PAUSE_MS);
        } else {
          lightReads = false;
          await readDashboard();
        }
      } finally {
        running = false;
      }
      if (stopped) return;
      const delay = statusPollDelay(Date.now() - movedAt);
      transferMoving.current = delay === FAST_POLL_MS;
      timer = window.setTimeout(() => void tick(), delay);
    }
    // Back from another tab: time away is not time stalled, so read now.
    function returned() {
      if (document.hidden) return;
      movedAt = Date.now();
      void tick();
    }
    timer = window.setTimeout(() => void tick(), FAST_POLL_MS);
    document.addEventListener("visibilitychange", returned);
    return () => {
      stopped = true;
      transferMoving.current = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [watchedIds, observe, refresh]);

  const prepare = useCallback(
    async (direction: TransferDirection, amount: string) => {
      const operation =
        direction === "to-savings"
          ? await prepareDepositOperation(amount)
          : await prepareWithdrawalOperation({ amount });
      observe([operation]);
      return operation;
    },
    [observe]
  );

  const chooseRoute = useCallback(
    async (operation: EarnOperation, optionId: string) => {
      const prepared = await refreshPreparedOperation(operation, optionId);
      observe([prepared]);
      return prepared;
    },
    [observe]
  );

  /**
   * Best-effort cleanup of a preparation the customer walked away from. A key
   * without Earn Manage refuses every cancel, so the first refusal ends the
   * attempts; an uncancelled preparation still moves nothing.
   */
  const discard = useCallback(
    async (operation: EarnOperation) => {
      if (
        operation.status !== "prepared" ||
        !operation.canCancel ||
        cancelRefused.current
      )
        return;
      try {
        observe([await requestOperationCancellation(operation)]);
      } catch {
        // It stays prepared, unsigned, and out of the activity feed.
        cancelRefused.current = true;
      }
    },
    [observe]
  );

  /** Only this explicit confirmation signs; the feed shows it immediately. */
  const confirm = useCallback(
    async (operation: EarnOperation) => {
      setConfirming((current) => new Set(current).add(operation.id));
      try {
        const submitted = await submitPreparedOperation(operation);
        // A final answer waits for the dashboard read that carries its balances.
        if (isOperationActive(submitted) || (await refresh()) === null)
          observe([submitted]);
        return submitted;
      } finally {
        setConfirming((current) => {
          const next = new Set(current);
          next.delete(operation.id);
          return next;
        });
      }
    },
    [observe, refresh]
  );

  const refreshDashboard = useCallback(() => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }, [refresh]);

  const view = useMemo(
    () => (data ? { ...data, operations } : undefined),
    [data, operations]
  );

  return {
    error: data ? undefined : error,
    loading: !data && !error,
    refreshing,
    view,
    confirming,
    retry: () => void refresh(),
    refresh: refreshDashboard,
    prepare,
    chooseRoute,
    discard,
    confirm,
  };
}

export type DashboardController = ReturnType<typeof useDashboardController>;
