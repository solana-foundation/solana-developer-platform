"use client";

import type { Operation, OperationStatus } from "@sdp/types/operations";
import { useEffect, useRef } from "react";
import { isEarnOperationTerminal, useEarnOperations } from "@/lib/earn-operations";

/**
 * Calls `onChange` whenever an operation in the shared feed changes status. It reads the feed
 * every Earn list reads (one shared query, no timer of its own), so `useHoldingsSummary` watches
 * with it and every surface that shows holdings refreshes them as work settles, whether or not a
 * list of that work is on screen. The first read of an operation is only recorded, except an
 * operation the feed reported active that has already finished: that is a completion this page
 * has not seen. Historical completions never call it.
 *
 * Its own module, apart from the Movements list, so a surface that only watches never loads the
 * list or its review.
 *
 * @param onChange - Receives the operation as the feed now has it.
 */
export function useEarnOperationStatusChanges(onChange: (operation: Operation) => void): void {
  const { operations, activeIds } = useEarnOperations();
  const statuses = useRef(new Map<string, OperationStatus>());
  useEffect(() => {
    if (operations === undefined) return;
    const active = new Set(activeIds);
    for (const operation of operations) {
      const previous = statuses.current.get(operation.id);
      statuses.current.set(operation.id, operation.status);
      const changed =
        previous === undefined
          ? active.has(operation.id) && isEarnOperationTerminal(operation)
          : previous !== operation.status;
      // `onChange` belongs to the component calling this hook, which refreshes its caches once
      // a status change commits: no child state moves to a parent.
      // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent
      if (changed) onChange(operation);
    }
  }, [activeIds, onChange, operations]);
}
