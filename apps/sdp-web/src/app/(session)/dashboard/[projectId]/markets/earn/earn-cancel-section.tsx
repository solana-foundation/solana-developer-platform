"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";
import { Callout } from "@sdp/ui/callout";
import { DetailRow } from "@sdp/ui/detail-list";
import { type Ref, useEffect, useEffectEvent } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { EarnActionSection } from "./earn-action-section";
import { formatReviewAmount } from "./earn-format";
import { sendOperationAction } from "./earn-operation-keys";
import { EarnOperationCosts, EarnOperationCostsPending } from "./earn-operation-review";
import { canCancelWithdrawal, pendingExitAmount } from "./earn-pending-exit";
import {
  EarnSectionActions,
  EarnSectionStatus,
  useEarnSectionOperation,
} from "./earn-transaction-section";
import type { EarnWithdrawStrategy } from "./earn-withdraw-summary";
import { cancelsRedemption, earnCancelNote } from "./earn-withdrawal-route-copy";
import { useAutoPrepare } from "./use-earn-prepared-operation";
import { useEarnSubmissionHandoff } from "./use-earn-submission-handoff";

/**
 * Cancelling a pending withdrawal, drawn where Deposit and Withdraw open: the one way to cancel,
 * whichever provider holds it. There is nothing to fill in, so SDP prepares it as it opens. Only
 * the submission moves anything, and a toast follows it from there.
 *
 * @param props.withdrawal - The pending withdrawal to take back (`canCancelWithdrawal`).
 * @param props.operations - The shared feed. The section closes once that can't be cancelled there
 *   any more, as when its provider pays it first.
 * @param props.position - The position it leaves, which keeps the money.
 * @param props.strategy - The strategy's name, provider and share mint.
 * @param props.walletName - Names a custody wallet.
 * @param props.headingRef - The heading, which takes focus when the section opens.
 * @param props.framed - Rules above and below, where the section sits inside another block.
 * @param props.onClose - Closes the section.
 * @param props.onUpdated - Takes each operation prepared or observed, for the shared feed.
 * @param props.onPendingChange - Told while a request is in flight.
 */
export function EarnCancelSection({
  withdrawal,
  operations,
  position,
  strategy,
  walletName,
  headingRef,
  framed,
  onClose,
  onUpdated,
  onPendingChange,
}: {
  withdrawal: Operation;
  operations: readonly Operation[] | undefined;
  position: EarnVaultPosition;
  strategy: EarnWithdrawStrategy;
  walletName: (walletId: string) => string;
  headingRef?: Ref<HTMLHeadingElement>;
  framed?: boolean;
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const section = useEarnSectionOperation(onUpdated, onPendingChange);
  const prepare = () => section.start(() => sendOperationAction(withdrawal, "cancel"));
  useAutoPrepare(prepare);
  const wallet = walletName(position.custodyWalletId);
  useEarnSubmissionHandoff(
    section,
    { strategy: strategy.name, provider: strategy.provider, wallet },
    onClose
  );
  const cancellable =
    operations?.some((listed) => listed.id === withdrawal.id && canCancelWithdrawal(listed)) ??
    true;
  const over = !cancellable && !section.pending && !section.submitted;
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (over) close();
  }, [over]);
  const { operation, failure } = section;
  const title = t("DashboardEarn.core.cancelWithdrawal");
  const pending = pendingExitAmount(withdrawal);
  const quoted = operation && preparedWithdrawalOption(operation)?.amount;
  // A redemption gives back its own token, at an amount no one can state ahead.
  const back = cancelsRedemption(withdrawal) ? null : (quoted ?? withdrawal.terms.inputAmount);
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (section.step === "details" && !section.pending) void prepare();
      }}
    >
      <EarnActionSection
        actions={
          <EarnSectionActions
            autoPrepares
            closeLabel={t("DashboardEarn.core.close")}
            onClose={onClose}
            section={section}
            submitLabel={title}
          />
        }
        fields={
          <p className="text-body text-pretty text-secondary">{earnCancelNote(withdrawal, t)}</p>
        }
        framed={framed}
        headingRef={headingRef}
        kind="cancel"
        slot={
          <>
            {failure ? <Callout variant="danger">{failure.message}</Callout> : null}
            <EarnSectionStatus section={section} />
          </>
        }
        summary={
          <>
            {pending ? (
              <DetailRow fit="figure" label={t("DashboardEarn.core.amount")}>
                {formatReviewAmount(pending, strategy.shareMint, locale, t)}
              </DetailRow>
            ) : null}
            {back ? (
              <DetailRow fit="figure" label={t("DashboardEarn.core.youGetBack")}>
                {formatReviewAmount(back, strategy.shareMint, locale, t)}
              </DetailRow>
            ) : null}
            <DetailRow fit="wrap" label={t("DashboardMarkets.treasury.custodyWallet")}>
              {wallet}
            </DetailRow>
            {operation ? <EarnOperationCosts operation={operation} position={position} /> : null}
            {operation || failure ? null : <EarnOperationCostsPending />}
          </>
        }
        title={title}
      />
    </form>
  );
}
