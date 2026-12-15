"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { Modal } from "@sdp/ui/modal";
import { Loader2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { type EarnOperationsFeed, observeInEarnFeed } from "@/lib/earn-operations";
import { positionDisplayName } from "./earn-format";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import { earnMovementHolding } from "./earn-movement-status";
import { earnQueryKeys } from "./earn-query-key";
import { type EarnWithdrawalRecovery, reviewRecoveryPosition } from "./earn-withdrawal-recovery";
import { isOpenVaultPosition } from "./holdings/holdings-allocation";

/**
 * Activity's one dialog: a movement's review, opened from its row, and the recovery its Recovery
 * options opens. A new deposit or withdrawal is never a dialog: it is drawn in place on its
 * strategy's page (`earn-deposit-section.tsx`, `earn-withdraw-section.tsx`).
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

const EarnWithdrawalRecoveryModal = dynamic(
  () =>
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-operation-review").then(
      (module) => module.EarnWithdrawalRecoveryModal
    ),
  { loading: EarnReviewModalLoading, ssr: false }
);

/** Activity's open dialog: a movement's review, or the recovery pressed in one. */
export type EarnHoldingsDialog =
  | { kind: "review"; operation: Operation }
  | { kind: "recover"; position: EarnVaultPosition; fromOperationId: string };

/**
 * The one dialog Activity has open, and what opens each kind. Recovery options replaces the
 * review it was pressed in.
 *
 * @returns The open dialog and what opens or closes it.
 */
export function useEarnHoldingsDialogState() {
  const [dialog, setDialog] = useState<EarnHoldingsDialog | null>(null);
  const closeDialog = useCallback(() => setDialog(null), []);
  const openReview = useCallback(
    (operation: Operation) => setDialog({ kind: "review", operation }),
    []
  );
  const openRecovery = useCallback(
    (position: EarnVaultPosition, fromOperationId: string) =>
      setDialog({ kind: "recover", position, fromOperationId }),
    []
  );
  return { dialog, closeDialog, openReview, openRecovery };
}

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
 * A queued exit can escrow every share, which takes its position off every holdings list while
 * the provider request is open, including after it expires unfilled. Those positions stay
 * recoverable: a withdrawal of All, where the API offers any recovery route. A viewer gets none.
 *
 * @param positions - The custody positions read, undefined while it loads.
 * @returns The recovery offer, or undefined for a viewer.
 */
export function useEarnWithdrawalRecovery(
  positions: readonly EarnVaultPosition[] | undefined
): EarnWithdrawalRecovery<EarnVaultPosition> | undefined {
  const canWrite = useCanWrite();
  return useMemo(
    () =>
      canWrite
        ? {
            positions: (positions ?? []).filter(
              (position) => position.closedAt === null && !isOpenVaultPosition(position)
            ),
          }
        : undefined,
    [canWrite, positions]
  );
}

/**
 * The open dialog, drawn. The review follows the feed's newest read of its movement, so the
 * strategy it names and the recovery it offers keep up while it stays open; a member who cannot
 * write reads it and closes it. Its Recovery options replaces it with the recovery's withdrawal.
 */
export function EarnHoldingsDialogs({
  dialog,
  onClose,
  onRecover,
  onUpdated,
  operations,
  positions,
  strategies,
  withdrawalRecovery,
}: {
  dialog: EarnHoldingsDialog | null;
  onClose: () => void;
  /** Opens the recovery's withdrawal for a position the review offers it for. */
  onRecover: (position: EarnVaultPosition, fromOperationId: string) => void;
  onUpdated: (operation: Operation) => void;
  operations: readonly Operation[] | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  strategies: readonly EarnStrategy[] | undefined;
  withdrawalRecovery: EarnWithdrawalRecovery<EarnVaultPosition> | undefined;
}) {
  const canWrite = useCanWrite();
  switch (dialog?.kind) {
    case undefined:
      return null;
    case "review": {
      const reviewing =
        operations?.find(({ id }) => id === dialog.operation.id) ?? dialog.operation;
      const holding = earnMovementHolding(reviewing, strategies, positions);
      const recovery = reviewRecoveryPosition(reviewing, withdrawalRecovery, positions);
      return (
        <EarnOperationReviewModal
          canAct={canWrite}
          name={holding?.name}
          onClose={onClose}
          onRecover={recovery ? () => onRecover(recovery, reviewing.id) : undefined}
          onUpdated={onUpdated}
          operation={reviewing}
          position={holding?.position}
          provider={holding?.strategy?.provider ?? holding?.position?.provider}
          shareMint={holding?.position?.shareMint ?? holding?.strategy?.shareMint}
        />
      );
    }
    case "recover": {
      const { position } = dialog;
      return (
        <EarnWithdrawalRecoveryModal
          fromOperationId={dialog.fromOperationId}
          name={positionDisplayName(position)}
          onClose={onClose}
          onUpdated={onUpdated}
          position={position}
          provider={position.provider}
          shareMint={position.shareMint}
        />
      );
    }
    default: {
      const exhaustive: never = dialog;
      throw new Error(`Unhandled Earn dialog: ${JSON.stringify(exhaustive)}`);
    }
  }
}
