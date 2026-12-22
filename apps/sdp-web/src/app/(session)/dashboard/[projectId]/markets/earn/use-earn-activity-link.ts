"use client";

import type { Operation } from "@sdp/types/operations";
import { useEffect, useState } from "react";
import { useActivityScope } from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { useEarnLinkedOperation } from "@/lib/earn-operations";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import { isEarnMovement } from "./earn-movement-status";

/** Unresolved withdrawal sources in mixed results cannot be assumed to be custody. */
export function canReviewInTreasury(
  operation: Operation,
  scope: ReturnType<typeof useActivityScope>
) {
  const source =
    operation.intent.kind === "earn.deposit" ? operation.intent.source : operation.result?.source;
  return source ? "walletId" in source : scope === "organization";
}

/** The movement a "View in Earn" link (`?transaction=`) opened Activity on. */
export interface EarnActivityLink {
  /**
   * The linked movement or operation id, null without a link. It outlives the param, which the
   * linked row drops once shown, follows a newer link, and goes when Activity closes.
   */
  movementId: string | null;
  /**
   * The operation behind it: the feed's row, else one read by movement once the feed has loaded
   * without it. Undefined until known, and when nothing is behind it or the read failed.
   */
  operation: Operation | undefined;
}

/** Whether a link names `operation`, by the operation's own id or its movement's. */
export function isLinkedMovement(operation: Operation, movementId: string | null): boolean {
  return (
    movementId !== null &&
    (operation.id === movementId ||
      (operation.resourceRef?.kind === "earn.movement" && operation.resourceRef.id === movementId))
  );
}

/**
 * The link Activity is open on, for the holdings workspace to open its review and the list to
 * mark its row. One the feed has not loaded is read once by movement. A preparation, which
 * Activity never lists, spends the link once its operation is known.
 *
 * @param showing - Whether Activity is the open view; elsewhere a link names nothing.
 * @param operations - The shared feed's operations, undefined until its first read.
 * @returns The linked movement and the operation behind it.
 */
export function useEarnActivityLink(
  showing: boolean,
  operations: readonly Operation[] | undefined
): EarnActivityLink {
  const scope = useActivityScope();
  const param = useDashboardSearchParam(EARN_MOVEMENT_PARAM);
  const [previousScope, setPreviousScope] = useState(scope);
  if (previousScope !== scope) setPreviousScope(scope);
  const [movementId, setMovementId] = useState(showing ? param : null);
  const next = showing ? (param ?? (scope === previousScope ? movementId : null)) : null;
  if (next !== movementId) setMovementId(next);
  const fromFeed =
    scope === "customers" || movementId === null
      ? undefined
      : operations?.find((operation) => isLinkedMovement(operation, movementId));
  const read = useEarnLinkedOperation(
    operations !== undefined && fromFeed === undefined ? movementId : null,
    scope
  );
  const operation = fromFeed ?? read ?? undefined;
  const spent = operation !== undefined && !isEarnMovement(operation) ? movementId : null;
  useEffect(() => {
    if (spent !== null) replaceDashboardSearchParams({ [EARN_MOVEMENT_PARAM]: null });
  }, [spent]);
  return { movementId, operation };
}
