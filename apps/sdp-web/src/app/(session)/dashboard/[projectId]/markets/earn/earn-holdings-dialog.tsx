"use client";

import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { Modal } from "@sdp/ui/modal";
import { Loader2Icon } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { type EarnOperationsFeed, observeInEarnFeed } from "@/lib/earn-operations";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import { earnMovementHolding } from "./earn-movement-status";
import { earnQueryKeys } from "./earn-query-key";
import type { EarnVaultParRedemptionSource } from "./earn-vault-holding";
import {
  type EarnWithdrawalRecovery,
  recoverableWithdrawalPosition,
} from "./earn-withdrawal-recovery";
import { isOpenVaultPosition } from "./holdings/holdings-allocation";

export function EarnTransactionModalLoading() {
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

const EarnTransactionModal = dynamic(
  () =>
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-transaction-modal").then(
      (module) => module.EarnTransactionModal
    ),
  { loading: EarnTransactionModalLoading, ssr: false }
);

const EarnOperationReviewModal = dynamic(
  () =>
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-transaction-modal").then(
      (module) => module.EarnOperationReviewModal
    ),
  { loading: EarnTransactionModalLoading, ssr: false }
);

/** The one dialog an Earn surface has open: a new deposit, an exit, or a movement's review. */
export type EarnHoldingsDialog =
  | { kind: "deposit"; strategy: EarnStrategyWithCapabilities }
  | {
      kind: "withdraw";
      position: EarnVaultPosition;
      parSource: EarnVaultParRedemptionSource;
      withdrawAll: boolean;
    }
  | { kind: "review"; operation: Operation };

/**
 * The one dialog a surface has open, and what opens each kind. An exit opened from a holding
 * never inherits a recovery's All; a recovery opens with All selected, where the API offers any
 * recovery route that applies.
 *
 * @returns The open dialog and what opens or closes it.
 */
export function useEarnHoldingsDialogState() {
  const [dialog, setDialog] = useState<EarnHoldingsDialog | null>(null);
  const closeDialog = useCallback(() => setDialog(null), []);
  const openDeposit = useCallback(
    (strategy: EarnStrategyWithCapabilities) => setDialog({ kind: "deposit", strategy }),
    []
  );
  const openVaultExit = useCallback(
    (position: EarnVaultPosition, parSource: EarnVaultParRedemptionSource = "shares") =>
      setDialog({ kind: "withdraw", position, parSource, withdrawAll: false }),
    []
  );
  const openWithdrawalRecovery = useCallback(
    (position: EarnVaultPosition) =>
      setDialog({ kind: "withdraw", position, parSource: "shares", withdrawAll: true }),
    []
  );
  const openReview = useCallback(
    (operation: Operation) => setDialog({ kind: "review", operation }),
    []
  );
  return { dialog, closeDialog, openDeposit, openVaultExit, openWithdrawalRecovery, openReview };
}

/**
 * What an open dialog reports back: each new observation of its operation goes into the shared
 * feed, so every list sees it without another read, and its settlement refreshes the holdings it
 * changed (`refreshSettledHoldings`). A repeat of the last observation does nothing.
 *
 * @param refreshSettledHoldings - The holdings refresh `useHoldingsSummary` returns.
 * @returns The `onUpdated` callback every Earn dialog takes.
 */
export function useEarnDialogUpdates(refreshSettledHoldings: (operation: Operation) => void) {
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
 * @param onOpen - Opens the recovery's withdrawal (`openWithdrawalRecovery`).
 * @returns The recovery offer, or undefined for a viewer.
 */
export function useEarnWithdrawalRecovery(
  positions: readonly EarnVaultPosition[] | undefined,
  onOpen: (position: EarnVaultPosition) => void
): EarnWithdrawalRecovery<EarnVaultPosition> | undefined {
  const canWrite = useCanWrite();
  return useMemo(
    () =>
      canWrite
        ? {
            positions: (positions ?? []).filter(
              (position) => position.closedAt === null && !isOpenVaultPosition(position)
            ),
            onOpen,
          }
        : undefined,
    [canWrite, onOpen, positions]
  );
}

/**
 * The open dialog, drawn: the deposit or exit form, or a movement's review. The review follows
 * the feed's newest read of its movement, so the strategy it names and the recovery it offers
 * keep up while it stays open; its Recovery options replaces it with the recovery's withdrawal.
 */
export function EarnHoldingsDialogs({
  canImportFireblocks,
  dialog,
  onClose,
  onRecover,
  onUpdated,
  operations,
  positions,
  strategies,
  withdrawalRecovery,
}: {
  /** Whether the deposit dialog's From offers Import wallets from Fireblocks. */
  canImportFireblocks: boolean;
  dialog: EarnHoldingsDialog | null;
  onClose: () => void;
  /** Opens the recovery's withdrawal for a position the review offers it for. */
  onRecover: (position: EarnVaultPosition) => void;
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
    case "deposit":
      return (
        <EarnTransactionModal
          kind="deposit"
          strategy={dialog.strategy}
          canImportFireblocks={canImportFireblocks}
          onClose={onClose}
          onUpdated={onUpdated}
        />
      );
    case "withdraw":
      return (
        <EarnTransactionModal
          kind="withdraw"
          position={dialog.position}
          intermediate={dialog.parSource === "intermediate"}
          defaultWithdrawAll={dialog.withdrawAll}
          onClose={onClose}
          onUpdated={onUpdated}
        />
      );
    case "review": {
      const reviewing =
        operations?.find(({ id }) => id === dialog.operation.id) ?? dialog.operation;
      const holding = earnMovementHolding(reviewing, strategies, positions);
      const recovery = recoverableWithdrawalPosition(reviewing, withdrawalRecovery);
      return (
        <EarnOperationReviewModal
          operation={reviewing}
          name={holding?.name}
          provider={holding?.strategy?.provider ?? holding?.position?.provider}
          shareMint={holding?.position?.shareMint ?? holding?.strategy?.shareMint}
          reviewVisible={canWrite}
          onClose={onClose}
          onRecover={recovery ? () => onRecover(recovery) : undefined}
          onUpdated={onUpdated}
        />
      );
    }
    default: {
      const exhaustive: never = dialog;
      throw new Error(`Unhandled Earn dialog: ${JSON.stringify(exhaustive)}`);
    }
  }
}
