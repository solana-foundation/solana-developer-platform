"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { StatusText } from "@sdp/ui/status-text";
import { useEffect, useRef, useState } from "react";
import { EarnMovementsSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import {
  isEarnOperationTerminal,
  mergeOperations,
  useEarnLinkedOperation,
  useEarnOperations,
} from "@/lib/earn-operations";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import { formatIntentAmount, formatTokenValue } from "./earn-format";
import {
  earnMovementHolding,
  earnMovementKindKey,
  earnMovementStatus,
  isEarnMovement,
} from "./earn-movement-status";
import { EarnOperationReview } from "./earn-transaction-modal";
import {
  awaitsProviderRequest,
  type EarnWithdrawalRecovery,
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
 * operation feed. The holdings summary watches completions (`useEarnOperationStatusChanges`), so
 * this list only draws them. A "View in Earn" link's movement scrolls into view once its row shows, read
 * once by movement when the feed has not loaded it, and the URL then lets the link go: this list
 * keeps the row marked, a later visit opens unmarked.
 */
export function EarnMovements<RecoverablePosition extends Pick<EarnVaultPosition, "id">>({
  onUpdated,
  strategies,
  positions,
  withdrawalRecovery,
}: {
  onUpdated: (operation: Operation) => void;
  strategies?: readonly Pick<EarnStrategy, "id" | "name" | "shareMint">[];
  positions?: readonly (Pick<EarnVaultPosition, "id" | "label" | "providerReference"> & {
    shareMint?: string;
  })[];
  withdrawalRecovery?: EarnWithdrawalRecovery<RecoverablePosition>;
}) {
  const t = useTranslations();
  const { operations, error, hasMore, isLoadingMore, isRefreshingHistory, loadMore } =
    useEarnOperations();
  const linkedParam = useDashboardSearchParam(EARN_MOVEMENT_PARAM);
  // The mark outlives the param, which its row drops once shown, and follows a newer link.
  const [linkedMovementId, setLinkedMovementId] = useState(linkedParam);
  if (linkedParam !== null && linkedParam !== linkedMovementId) setLinkedMovementId(linkedParam);
  const feedHasLink =
    operations?.some((operation) => isLinkedMovement(operation, linkedMovementId)) ?? false;
  // The feed holds the newest history, so once it has loaded without the link one read asks for
  // the operation behind the movement. A queued payout's withdrawal comes back under its request,
  // which the feed may hold already. The row joins this list only, in date order.
  const linkedOperation = useEarnLinkedOperation(
    operations !== undefined && !feedHasLink ? linkedMovementId : null
  );
  const rows =
    operations && linkedOperation ? mergeOperations(operations, [linkedOperation]) : operations;
  const isLinked = (operation: Operation) =>
    isLinkedMovement(operation, linkedMovementId) || operation.id === linkedOperation?.id;
  if (operations === undefined && !error) return <EarnMovementsSkeleton />;
  if (rows?.length === 0 && !error) {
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
      {rows?.map((operation) => {
        const { name, position, strategy } = earnMovementHolding(operation, strategies, positions);
        // The positions read that decides the action can land after this feed, so a row that
        // may offer it keeps the action's height from its first render.
        const recoverySlot = withdrawalRecovery !== undefined && awaitsProviderRequest(operation);
        return (
          <EarnMovementRow
            key={operation.id}
            operation={operation}
            strategyName={name}
            shareMint={position?.shareMint ?? strategy?.shareMint}
            linked={isLinked(operation)}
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

function EarnMovementRow({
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
  const title = t(earnMovementKindKey(operation));
  const status = terminal && isEarnMovement(operation) ? earnMovementStatus(operation) : undefined;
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
        {status ? (
          <StatusText tone={status.tone} className="text-body">
            {t(`DashboardEarn.movementStatus.${status.word}` as const)}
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
