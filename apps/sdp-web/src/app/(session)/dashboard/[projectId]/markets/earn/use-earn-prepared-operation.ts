"use client";

import type { EarnWithdrawalExitRouteId } from "@sdp/types/earn-withdrawal-routes";
import type { Operation, OperationIntent } from "@sdp/types/operations";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslations } from "@/i18n/provider";
import { EarnApiError } from "@/lib/earn-client";
import { prepareEarnOperation } from "./earn-operation-keys";
import { routesStillOpen } from "./earn-withdrawal-route-refusal";

/** Why preparing failed, with any exits the API says are still open to take instead. */
interface EarnPreparationFailure {
  readonly message: string;
  readonly openRoutes: EarnWithdrawalExitRouteId[] | undefined;
}

/**
 * A deposit or withdrawal prepared in place: the operation once SDP has prepared it, kept as its
 * newest observation, and why preparing failed. One request at a time; preparing never signs.
 *
 * @param onUpdated - Takes each operation prepared or observed, for the shared feed.
 * @param initial - An operation already prepared, such as a route choice Needs action names,
 *   which the section adopts instead of preparing another.
 * @returns The preparation and what changes it.
 */
export function usePreparedOperation(
  onUpdated?: (operation: Operation) => void,
  initial?: Operation
) {
  const t = useTranslations();
  const [prepared, setPrepared] = useState<Operation | undefined>(initial);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<EarnPreparationFailure>();
  const running = useRef(false);

  /**
   * Takes a newer observation of the operation held. One of another operation, such as a refresh
   * that lands after an edit let its quote go, never brings it back: only the next Review
   * prepares again.
   */
  const update = useCallback(
    (operation: Operation) => {
      setPrepared((current) => (current?.id === operation.id ? operation : current));
      onUpdated?.(operation);
    },
    [onUpdated]
  );

  /**
   * Prepares the request under its retry key. A refusal keeps its message and
   * any open exits unless the form handles it with a more specific notice.
   */
  async function run(
    fingerprint: string,
    intent: OperationIntent,
    handleRefusal?: (caught: EarnApiError) => Promise<boolean>
  ) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const operation = await prepareEarnOperation(fingerprint, intent);
      // A preparation answered after the section submitted its work keeps that work on review:
      // the section is closing and its toast reports it (`use-earn-submission-handoff`), so a
      // late answer never takes its place.
      setPrepared((current) =>
        current === undefined || current.status === "prepared" ? operation : current
      );
      onUpdated?.(operation);
    } catch (caught) {
      if (caught instanceof EarnApiError && (await handleRefusal?.(caught))) return;
      setFailure({
        message: caught instanceof Error ? caught.message : t("DashboardEarn.core.actionFailed"),
        openRoutes: routesStillOpen(caught),
      });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  /**
   * Lets go of the prepared terms after an input changes, so the next Review prepares again. The
   * operation stays prepared and moves nothing. Work already submitted is never let go: its
   * inputs are read-only from then on.
   */
  function drop() {
    setFailure(undefined);
    setPrepared((current) =>
      current === undefined || current.status === "prepared" ? undefined : current
    );
  }

  return { prepared, busy, failure, run, update, drop };
}

/**
 * Prepares once as the surface opens, for one the member opened to recover a position (Get
 * shares back, Recovery options), which has nothing to fill in first. The retry key stops a
 * second request for the same inputs, and the ref a second start while mounted.
 *
 * @param start - Sends the preparation; called once.
 */
export function useAutoPrepare(start: () => Promise<void>) {
  const started = useRef(false);
  const begin = useEffectEvent(() => {
    void start();
  });
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    begin();
  }, []);
}
