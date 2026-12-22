"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useEarnVaultPositions } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { useEarnFundingWallets } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-funding-wallets";
import {
  displayedVaultBalance,
  hasUnconfirmedVaultMovement,
  isCommittedVaultMovement,
  pendingVaultBalanceReads,
  type VaultActivity,
} from "./holdings-vault-balance";

type SubmissionTarget = Pick<
  EarnVaultPosition,
  "provider" | "providerReference" | "custodyWalletId"
>;
export type HoldingsPositionBalance = ReturnType<typeof displayedVaultBalance>;

/** Delay before retrying after the given number of consecutive failed refreshes. */
export function holdingsRefreshRetryDelay(failures: number): number {
  return Math.min(5_000 * 2 ** Math.max(failures - 1, 0), 60_000);
}

/**
 * One coordinator for submission, confirmation, and both sides of a balance refresh.
 *
 * @param activities - The movements whose balances a refresh must verify.
 * @param operations - The shared feed, which says what each position has pending.
 * @param feedError - Why the active feed is unavailable. A position's pending withdrawal
 *   is unknown, so its balance would read whole: the positions read counts as failed.
 */
export function useHoldingsBalances(
  activities: readonly VaultActivity[],
  operations?: readonly Operation[],
  feedError?: Error
) {
  const funding = useEarnFundingWallets();
  const vaults = useEarnVaultPositions(operations, Boolean(feedError));
  // Only once there are positions to doubt: until then the page is still loading them.
  const positionsError = vaults.error ?? (vaults.positions ? feedError : undefined);
  const [submissions, setSubmissions] = useState<readonly SubmissionTarget[]>([]);
  const [refreshes, setRefreshes] = useState<readonly { movementIds: ReadonlySet<string> }[]>([]);
  const [refreshError, setRefreshError] = useState<Error>();
  const [pairedMovementIds, setPairedMovementIds] = useState<ReadonlySet<string>>(() => new Set());
  const movementWalletIds = useRef(new Map<string, string>());
  // Outstanding verification is independent of the bounded activity display.
  const pendingPairs = useRef(new Map<string, VaultActivity>());
  const operationTargets = useRef(
    new Map<string, { positionId: string; custodyWalletId: string }>()
  );
  const [unpairedPositionIds, setUnpairedPositionIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const generation = useRef(0);
  const failures = useRef(0);
  const requested = useRef(new Set<string>());
  const latestRead = vaults.reads.at(-1);
  const operationRefresh = useRef<Promise<void> | undefined>(undefined);

  const beginSubmission = useCallback((target: SubmissionTarget) => {
    // Each disposer owns only this attempt, including close/reopen while a POST is pending.
    const submission = { ...target };
    setSubmissions((current) => [...current, submission]);
    return () => setSubmissions((current) => current.filter((item) => item !== submission));
  }, []);

  const refresh = useCallback(
    async (movementIds?: readonly string[]) => {
      const current = ++generation.current;
      const currentActivities = new Map([
        ...pendingPairs.current,
        ...activities.map((activity) => [activity.movement.movementId, activity] as const),
      ]);
      const movements = new Map<string, { positionId: string; custodyWalletId?: string }>([
        ...[...currentActivities.values()].map(
          ({ movement }) => [movement.movementId, movement] as const
        ),
        ...operationTargets.current,
      ]);
      const request = {
        movementIds: new Set([
          ...pendingPairs.current.keys(),
          ...operationTargets.current.keys(),
          ...(movementIds ??
            activities
              .filter(
                ({ movement }) =>
                  isCommittedVaultMovement(movement) && movement.committedObservedAt !== undefined
              )
              .map(({ movement }) => movement.movementId)),
        ]),
      };
      const positionsById = new Map(vaults.positions?.map((position) => [position.id, position]));
      setRefreshes((current) => [...current, request]);
      setPairedMovementIds(
        (previous) =>
          new Set([...previous].filter((id) => movements.has(id) && !request.movementIds.has(id)))
      );
      const requestedActivities = [...currentActivities.values()].filter(({ movement }) =>
        request.movementIds.has(movement.movementId)
      );
      for (const activity of requestedActivities)
        pendingPairs.current.set(activity.movement.movementId, activity);
      setUnpairedPositionIds(
        new Set([
          ...[...pendingPairs.current.values()].map(({ movement }) => movement.positionId),
          ...[...operationTargets.current.values()].map(({ positionId }) => positionId),
        ])
      );
      // Capture submission metadata before a full withdrawal removes its position.
      for (const { movement } of requestedActivities) {
        const walletId =
          movement.custodyWalletId ?? positionsById.get(movement.positionId)?.custodyWalletId;
        if (walletId) movementWalletIds.current.set(movement.movementId, walletId);
      }
      try {
        const ids = [...request.movementIds];
        const positionRead = Promise.resolve(
          ids.length > 0
            ? vaults.refresh(
                ids,
                new Map(
                  requestedActivities
                    .map(({ movement }) => [movement.movementId, movement.positionId] as const)
                    .concat(
                      [...operationTargets.current].map(
                        ([id, target]) => [id, target.positionId] as const
                      )
                    )
                )
              )
            : vaults.refresh(ids.length > 0 ? ids : undefined)
        );
        const results = await Promise.allSettled([
          positionRead,
          positionRead.then((read) => {
            if (request.movementIds.size === 0) return funding.refreshBalances();
            if (
              !read ||
              read.minimumSlot === undefined ||
              pendingVaultBalanceReads(requestedActivities, read).length > 0
            ) {
              throw new Error("Vault balance read did not verify the requested movements");
            }
            // A new deposit may first appear in this response, after the request began.
            const returnedPositions = new Map(
              read.positions.map((position) => [position.id, position])
            );
            const walletIds = [...request.movementIds].map((movementId) => {
              const movement = movements.get(movementId);
              const walletId =
                (movement
                  ? returnedPositions.get(movement.positionId)?.custodyWalletId
                  : undefined) ?? movementWalletIds.current.get(movementId);
              if (!walletId) throw new Error("Confirmed movement wallet is not yet available");
              movementWalletIds.current.set(movementId, walletId);
              return walletId;
            });
            return funding.refreshBalances(read.minimumSlot, [...new Set(walletIds)]);
          }),
        ]);
        if (current === generation.current) {
          const failed = results.some((result) => result.status === "rejected");
          failures.current = failed ? failures.current + 1 : 0;
          setRefreshError(
            failed ? new Error("Holdings balances could not be refreshed") : undefined
          );
          if (!failed) {
            for (const id of request.movementIds) {
              pendingPairs.current.delete(id);
              operationTargets.current.delete(id);
            }
            setUnpairedPositionIds(
              new Set([
                ...[...pendingPairs.current.values()].map(({ movement }) => movement.positionId),
                ...[...operationTargets.current.values()].map(({ positionId }) => positionId),
              ])
            );
            setPairedMovementIds((previous) => new Set([...previous, ...request.movementIds]));
          }
        }
      } finally {
        setRefreshes((current) => current.filter((item) => item !== request));
      }
    },
    [activities, vaults.positions, vaults.refresh, funding.refreshBalances]
  );

  useEffect(() => {
    const currentIds = new Set(activities.map(({ movement }) => movement.movementId));
    requested.current = new Set([...requested.current].filter((id) => currentIds.has(id)));
    for (const id of movementWalletIds.current.keys()) {
      if (!currentIds.has(id) && !pendingPairs.current.has(id) && !operationTargets.current.has(id))
        movementWalletIds.current.delete(id);
    }
    const confirmed = activities.filter(
      ({ movement }) =>
        isCommittedVaultMovement(movement) && movement.committedObservedAt !== undefined
    );
    const unrequested = confirmed.filter(
      ({ movement }) => !requested.current.has(movement.movementId)
    );
    if (unrequested.length === 0) return;
    for (const { movement } of unrequested) requested.current.add(movement.movementId);
    void refresh(confirmed.map(({ movement }) => movement.movementId));
  }, [activities, refresh]);

  const retry = useEffectEvent(() => void refresh());
  useEffect(() => {
    if (!refreshError) return;
    let due = false;
    const run = () => {
      if (!due || document.hidden) return;
      due = false;
      retry();
    };
    const timer = setTimeout(() => {
      due = true;
      run();
    }, holdingsRefreshRetryDelay(failures.current));
    document.addEventListener("visibilitychange", run);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [refreshError]);

  const balanceOf = useCallback(
    (position: EarnVaultPosition): HoldingsPositionBalance => {
      const awaitingPair =
        unpairedPositionIds.has(position.id) ||
        activities.some(
          ({ movement }) =>
            movement.positionId === position.id &&
            isCommittedVaultMovement(movement) &&
            movement.committedObservedAt !== undefined &&
            !pairedMovementIds.has(movement.movementId)
        ) ||
        refreshes.some((read) =>
          activities.some(
            ({ movement }) =>
              movement.positionId === position.id && read.movementIds.has(movement.movementId)
          )
        );
      if (
        awaitingPair ||
        submissions.some(
          (submission) =>
            submission.provider === position.provider &&
            submission.providerReference === position.providerReference &&
            submission.custodyWalletId === position.custodyWalletId
        )
      ) {
        return { value: undefined, syncing: true };
      }
      return displayedVaultBalance(vaults.reads, position.id, activities, positionsError);
    },
    [
      activities,
      pairedMovementIds,
      positionsError,
      unpairedPositionIds,
      submissions,
      refreshes,
      vaults.reads,
    ]
  );

  const refreshOperation = useCallback(
    (movementId: string, positionId: string, custodyWalletId: string) => {
      operationTargets.current.set(movementId, { positionId, custodyWalletId });
      movementWalletIds.current.set(movementId, custodyWalletId);
      if (operationRefresh.current) return operationRefresh.current;
      // One observer batch can complete many movements in the same render. Refresh
      // their combined position/wallet set once, then drain arrivals during that read.
      const started = Promise.resolve().then(async () => {
        while (operationTargets.current.size > 0) {
          const requestedIds = [...operationTargets.current.keys()];
          // The next batch depends on refresh consuming this shared queue.
          // react-doctor-disable-next-line async-await-in-loop
          await refresh();
          if (requestedIds.some((id) => operationTargets.current.has(id))) return;
        }
      });
      operationRefresh.current = started;
      const settle = () => {
        operationRefresh.current = undefined;
      };
      started.then(settle, settle);
      return started;
    },
    [refresh]
  );

  return {
    positions: vaults.positions,
    positionsError,
    positionsLoading: vaults.isLoading,
    /** When the latest positions read landed, in epoch milliseconds. */
    positionsReadAt: latestRead?.landedAt,
    positionSummary: latestRead?.summary,
    /** The last certified summary while a targeted read withholds `positionSummary`. */
    lastCertifiedPositionSummary: latestRead?.lastCertifiedSummary,
    wallets: funding.wallets,
    walletsError: funding.error || refreshError,
    walletsLoading: funding.isLoading,
    balancesRefreshing:
      submissions.length > 0 ||
      unpairedPositionIds.size > 0 ||
      hasUnconfirmedVaultMovement(activities) ||
      refreshes.length > 0 ||
      activities.some(
        ({ movement }) =>
          isCommittedVaultMovement(movement) &&
          movement.committedObservedAt !== undefined &&
          !pairedMovementIds.has(movement.movementId)
      ) ||
      pendingVaultBalanceReads(activities, latestRead).length > 0,
    balanceOf,
    beginSubmission,
    refresh,
    refreshOperation,
    retryFailedReads: () => {
      if (refreshError) return refresh();
      return Promise.allSettled([
        vaults.error ? vaults.refresh() : undefined,
        funding.error ? funding.refresh() : undefined,
      ]);
    },
  };
}
