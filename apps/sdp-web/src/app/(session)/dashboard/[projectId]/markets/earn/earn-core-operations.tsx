"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation, OperationStatus } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { StatusText } from "@sdp/ui/status-text";
import { useEffect, useRef, useState } from "react";
import { EarnMovementsSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { isEarnOperationTerminal, useEarnOperations } from "@/lib/earn-core-data";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import { EarnOperationReview } from "./earn-core-action-modal";
import { EARN_OPERATION_STATUS_TONE, formatIntentAmount, formatTokenValue } from "./earn-format";
import {
  awaitsProviderRequest,
  type EarnWithdrawalRecovery,
  isWithdrawalPosition,
  recoverableWithdrawalPosition,
} from "./earn-withdrawal-recovery";

/** How a settled amount reads: a recovery releases assets and a cancellation returns them. */
const SETTLED_MESSAGE = {
  delivered: "DashboardEarn.core.delivered",
  cancelled: "DashboardEarn.core.returned",
  recovered: "DashboardEarn.core.recovered",
} as const satisfies Record<
  NonNullable<NonNullable<Operation["result"]>["settlementOutcome"]>,
  string
>;

/**
 * Calls `onChange` whenever an operation in the shared feed changes status, so holdings and cash
 * refresh on Strategies, Cash and Movements alike, whether or not the activity list is on
 * screen. It reads the feed the list reads (one shared query, no timer of its own). The first
 * read of an operation is only recorded, except an operation the feed reported active that has
 * already finished: that is a completion this page has not seen. Historical completions never
 * call it.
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

/**
 * The older pages a "View in Earn" link reads to find its movement, 1,000 rows of history: no
 * read finds an operation by its ledger row, so the list pages back until the row loads.
 */
const LINKED_MOVEMENT_PAGE_LIMIT = 20;

/** Whether a row is the movement a "View in Earn" link names: its operation or its ledger row. */
function isLinkedMovement(operation: Operation, movementId: string | null): boolean {
  return (
    movementId !== null &&
    (operation.id === movementId ||
      (operation.resourceRef?.kind === "earn.movement" && operation.resourceRef.id === movementId))
  );
}

/**
 * Earn's movements: pending work survives the action dialog and reloads through the shared
 * operation feed. The parent watches completions (`useEarnOperationStatusChanges`), so this list
 * only draws them. A "View in Earn" link's movement scrolls into view once its row is loaded,
 * paging back through older history until it is, and the URL then lets the link go: this list
 * keeps the row marked, a later visit opens unmarked.
 */
export function EarnCoreOperations<RecoverablePosition extends Pick<EarnVaultPosition, "id">>({
  onUpdated,
  strategies,
  positions,
  withdrawalRecovery,
}: {
  onUpdated: (operation: Operation) => void;
  strategies?: readonly Pick<EarnStrategy, "id" | "name" | "shareMint">[];
  positions?: readonly (Pick<EarnVaultPosition, "id" | "label"> & { shareMint?: string })[];
  withdrawalRecovery?: EarnWithdrawalRecovery<RecoverablePosition>;
}) {
  const t = useTranslations();
  const { operations, error, hasMore, isLoadingMore, isRefreshingHistory, loadMore } =
    useEarnOperations();
  const linkedParam = useDashboardSearchParam(EARN_MOVEMENT_PARAM);
  // The mark outlives the param, which its row drops once shown, and follows a newer link.
  const [linkedMovementId, setLinkedMovementId] = useState(linkedParam);
  if (linkedParam !== null && linkedParam !== linkedMovementId) setLinkedMovementId(linkedParam);
  const linkedLoaded =
    linkedMovementId === null ||
    (operations?.some((operation) => isLinkedMovement(operation, linkedMovementId)) ?? false);
  // One page at a time, until the row loads, the history ends, a page fails or the limit is
  // spent, and never while a refresh reads the newest page. The ref counts this link's pages,
  // holds a second call while one is in flight, and remembers that the row has shown: a refresh
  // back to the newest page then stays there.
  const linkPaging = useRef<{
    movementId: string | null;
    pages: number;
    inFlight: boolean;
    shown: boolean;
  }>({ movementId: null, pages: 0, inFlight: false, shown: false });
  useEffect(() => {
    const paging = linkPaging.current;
    if (paging.movementId !== linkedMovementId) {
      paging.movementId = linkedMovementId;
      paging.pages = 0;
      paging.shown = false;
    }
    if (linkedLoaded) paging.shown = true;
    if (paging.shown || operations === undefined || error || !hasMore) return;
    if (isLoadingMore || isRefreshingHistory) return;
    if (paging.inFlight || paging.pages >= LINKED_MOVEMENT_PAGE_LIMIT) return;
    paging.pages += 1;
    paging.inFlight = true;
    void loadMore().finally(() => {
      paging.inFlight = false;
    });
  }, [
    error,
    hasMore,
    isLoadingMore,
    isRefreshingHistory,
    linkedLoaded,
    linkedMovementId,
    loadMore,
    operations,
  ]);
  if (operations === undefined && !error) return <EarnMovementsSkeleton />;
  if (operations?.length === 0 && !error) {
    return (
      <ListEmptyState
        description={t("DashboardEarn.core.noOperationsDescription")}
        message={t("DashboardEarn.core.noOperationsTitle")}
      />
    );
  }
  const recoveryFor = (operation: Operation): (() => void) | undefined => {
    if (!withdrawalRecovery) return undefined;
    const position = recoverableWithdrawalPosition(operation, withdrawalRecovery);
    return position ? () => withdrawalRecovery.onOpen(position) : undefined;
  };
  return (
    <section className="space-y-4">
      <h2 className="text-subheading font-medium text-primary">
        {t("DashboardEarn.core.operations")}
      </h2>
      {error ? <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout> : null}
      {operations?.map((operation) => {
        const intent = operation.intent;
        const strategyId =
          intent.kind === "earn.deposit" ? intent.strategyId : operation.result?.strategyId;
        const strategy = strategies?.find((candidate) => candidate.id === strategyId);
        const position =
          intent.kind === "earn.deposit"
            ? undefined
            : positions?.find((candidate) => isWithdrawalPosition(operation, candidate.id));
        const strategyName = position?.label ?? strategy?.name;
        // The positions read that decides the action can land after this feed, so a row that
        // may offer it keeps the action's height from its first render.
        const recoverySlot = withdrawalRecovery !== undefined && awaitsProviderRequest(operation);
        return (
          <EarnCoreOperationRow
            key={operation.id}
            operation={operation}
            strategyName={strategyName}
            shareMint={position?.shareMint ?? strategy?.shareMint}
            linked={isLinkedMovement(operation, linkedMovementId)}
            onUpdated={onUpdated}
            recoverySlot={recoverySlot}
            onRecover={recoverySlot ? recoveryFor(operation) : undefined}
          />
        );
      })}
      {hasMore ? (
        <Button
          variant="secondary"
          disabled={isRefreshingHistory}
          loading={isLoadingMore}
          onClick={() => void loadMore()}
        >
          {t("Shared.SharedComponents.loadMore")}
        </Button>
      ) : null}
    </section>
  );
}

function EarnCoreOperationRow({
  operation,
  strategyName,
  shareMint,
  linked,
  onUpdated,
  recoverySlot,
  onRecover,
}: {
  operation: Operation;
  strategyName: string | undefined;
  shareMint: string | undefined;
  /** The movement a "View in Earn" link opened this tab on. */
  linked: boolean;
  onUpdated: (operation: Operation) => void;
  recoverySlot: boolean;
  onRecover: (() => void) | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const terminal = isEarnOperationTerminal(operation);
  const rowRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!linked) return;
    rowRef.current?.scrollIntoView({ block: "center" });
    // Shown: the link is spent, so switching back to Movements later does not mark the row again.
    replaceDashboardSearchParams({ [EARN_MOVEMENT_PARAM]: null });
  }, [linked]);
  const settled = operation.result?.settledAmount;
  const requested = formatIntentAmount(operation.intent, locale, t);
  const title =
    operation.kind === "earn.deposit"
      ? t("DashboardEarn.core.deposit")
      : t("DashboardEarn.core.withdraw");
  return (
    <article
      ref={rowRef}
      aria-current={linked ? "true" : undefined}
      className={cn(
        "border-b border-[var(--table-border)] pb-5",
        // The linked row takes the rail's wash; the negative margin keeps its text in line.
        linked && "-mx-3 rounded-control bg-primary/4 px-3 pt-3"
      )}
    >
      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-3",
          recoverySlot && "min-h-[var(--button-height-md)]"
        )}
      >
        <h3 className="text-body font-medium text-primary">
          {title}
          {`: ${requested}`}
        </h3>
        {terminal ? (
          <StatusText
            tone={EARN_OPERATION_STATUS_TONE[operation.status] ?? "neutral"}
            className="text-body"
          >
            {t(`DashboardEarn.core.status.${operation.status}` as const)}
          </StatusText>
        ) : null}
        {!terminal && onRecover ? (
          <Button size="sm" variant="secondary" onClick={onRecover}>
            {t("DashboardEarn.core.recoveryOptions")}
          </Button>
        ) : null}
      </div>
      {strategyName ? <p className="mt-2 text-body text-secondary">{strategyName}</p> : null}
      {terminal && operation.error ? (
        <p className="mt-2 text-body text-secondary">{operation.error.message}</p>
      ) : null}
      {settled ? (
        <p className="mt-2 text-body text-secondary">
          {t(SETTLED_MESSAGE[operation.result?.settlementOutcome ?? "delivered"])}:{" "}
          {formatTokenValue(settled.value, settled.mint, locale)}
        </p>
      ) : null}
      {!terminal ? (
        <EarnOperationReview operation={operation} onUpdated={onUpdated} shareMint={shareMint} />
      ) : null}
    </article>
  );
}
