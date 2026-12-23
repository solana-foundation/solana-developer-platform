"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { Modal } from "@sdp/ui/modal";
import { Loader2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useRef } from "react";
import { useSWRConfig } from "swr";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { type EarnOperationsFeed, observeInEarnFeed } from "@/lib/earn-operations";
import { earnCancelHref } from "@/lib/earn-routes";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import { earnMovementHolding, earnMovementStrategy } from "./earn-movement-status";
import { cancellationUnderWay } from "./earn-pending-exit";
import { earnQueryKeys } from "./earn-query-key";

/**
 * Activity's one dialog: a movement's review, opened from its row. A deposit, a withdrawal or a
 * cancellation is never started in one: each is drawn in place on its strategy's page
 * (`earn-deposit-section.tsx`, `earn-withdraw-section.tsx`, `earn-cancel-section.tsx`).
 */

/** The dialog's footprint while its code loads, at the width the dialog opens at. */
function EarnReviewModalLoading() {
  const t = useTranslations();
  const label = t("Shared.SharedComponents.loading");
  return (
    <Modal isOpen ariaLabel={label} showCloseButton={false} {...EARN_TRANSACTION_MODAL_FRAME}>
      <div
        aria-live="polite"
        className="flex min-h-28 items-center justify-center gap-2 p-6 text-body text-secondary"
        role="status"
      >
        <Loader2Icon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        {label}
      </div>
    </Modal>
  );
}

const EarnOperationReviewModal = dynamic(
  () =>
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-operation-review").then(
      (module) => module.EarnOperationReviewModal
    ),
  { loading: EarnReviewModalLoading, ssr: false }
);

/**
 * What a review or an action section reports back: each new observation of its operation goes
 * into the shared feed, so every list sees it without another read, and its settlement refreshes
 * the holdings it changed (`refreshSettledHoldings`). A repeat of the last observation does
 * nothing.
 *
 * @param refreshSettledHoldings - The holdings refresh `useHoldingsSummary` returns.
 * @returns The `onUpdated` callback every Earn review and section takes.
 */
export function useEarnOperationUpdates(refreshSettledHoldings: (operation: Operation) => void) {
  const { mutate } = useSWRConfig();
  const observed = useRef(new Map<string, string>());
  return useCallback(
    (operation: Operation) => {
      const observation = JSON.stringify(operation);
      if (observed.current.get(operation.id) === observation) return;
      observed.current.set(operation.id, observation);
      void mutate<EarnOperationsFeed>(
        earnQueryKeys.operations(),
        (current) => observeInEarnFeed(current, [operation]),
        { revalidate: false }
      );
      refreshSettledHoldings(operation);
    },
    [mutate, refreshSettledHoldings]
  );
}

/**
 * Activity's one dialog: the review of the movement its row opened. It follows the feed's newest
 * read of it, and while a withdrawal is being cancelled it shows the cancellation, so whatever
 * that waits on (a custody approval) can be acted on. A member who cannot write reads it and
 * closes it.
 *
 * @param props.movement - The movement under review, null while none is.
 */
export function EarnMovementReviewDialog({
  movement,
  onClose,
  onUpdated,
  operations,
  positions,
  strategies,
}: {
  movement: Operation | null;
  onClose: () => void;
  onUpdated: (operation: Operation) => void;
  operations: readonly Operation[] | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: readonly EarnStrategy[] | undefined;
}) {
  const canWrite = useCanWrite();
  if (movement === null) return null;
  const current = operations?.find(({ id }) => id === movement.id) ?? movement;
  const { name, position, strategy } = earnMovementHolding(current, strategies, positions);
  return (
    <EarnOperationReviewModal
      canAct={canWrite}
      cancelHref={earnCancelHref(
        current.id,
        earnMovementStrategy(current, strategies, positions)?.id
      )}
      name={name}
      onClose={onClose}
      onUpdated={onUpdated}
      operation={cancellationUnderWay(current, operations) ?? current}
      position={position}
      provider={strategy?.provider ?? position?.provider}
      rowId={movement.id}
      shareMint={position?.shareMint ?? strategy?.shareMint}
    />
  );
}
