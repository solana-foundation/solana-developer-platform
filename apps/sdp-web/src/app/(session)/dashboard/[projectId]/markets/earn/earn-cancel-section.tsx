"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";
import { Callout } from "@sdp/ui/callout";
import { DetailRow } from "@sdp/ui/detail-list";
import { InfoHint } from "@sdp/ui/info-hint";
import { type Ref, useEffect, useEffectEvent } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import { EarnActionSection } from "./earn-action-section";
import { formatReviewAmount } from "./earn-format";
import { sendOperationAction } from "./earn-operation-keys";
import {
  EarnFigurePending,
  EarnOperationCosts,
  EarnOperationCostsPending,
} from "./earn-operation-review";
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
 * @param props.operations - The shared feed. The section closes once the withdrawal can't be
 *   cancelled there any more, as when its provider pays it first.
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
  operations: readonly Operation[];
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
  const timeZone = useTimeZone();
  const section = useEarnSectionOperation(onUpdated, onPendingChange);
  const prepare = () => section.start(() => sendOperationAction(withdrawal, "cancel"));
  useAutoPrepare(prepare);
  const wallet = walletName(position.custodyWalletId);
  useEarnSubmissionHandoff(section, strategy.name, onClose);
  const cancellable = operations.some(
    (listed) => listed.id === withdrawal.id && canCancelWithdrawal(listed)
  );
  const over = !cancellable && !section.pending && !section.submitted;
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (over) close();
  }, [over]);
  const { operation, failure } = section;
  const title = t("DashboardEarn.core.cancelWithdrawal");
  const pending = pendingExitAmount(withdrawal);
  return (
    <EarnActionSection
      actions={
        <EarnSectionActions
          closeLabel={t("DashboardEarn.core.keepWithdrawal")}
          onClose={onClose}
          onRetry={() => void prepare()}
          section={section}
          submitLabel={title}
        />
      }
      fields={<EarnCancelNote withdrawal={withdrawal} />}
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
          <DetailRow fit="figure" label={t("DashboardEarn.core.requestedAt")}>
            {formatDateTime(locale, timeZone, withdrawal.createdAt)}
          </DetailRow>
          {failure ? null : (
            <EarnCancelReturn
              cancellation={operation}
              shareMint={strategy.shareMint}
              withdrawal={withdrawal}
            />
          )}
          <DetailRow fit="wrap" label={t("DashboardMarkets.treasury.custodyWallet")}>
            {wallet}
          </DetailRow>
          {operation ? (
            <EarnOperationCosts operation={operation} position={position} walletName={wallet} />
          ) : null}
          {operation || failure ? null : <EarnOperationCostsPending />}
        </>
      }
      summaryRef={section.summaryRef}
      title={title}
    />
  );
}

/** What cancelling gives back, with what wYLDS is on demand where a redemption leaves it. */
function EarnCancelNote({ withdrawal }: { withdrawal: Operation }) {
  const t = useTranslations();
  return (
    <p className="text-body text-pretty text-secondary">
      {earnCancelNote(withdrawal, t)}
      {cancelsRedemption(withdrawal) ? (
        <>
          {" "}
          <InfoHint className="align-text-bottom" text={t("DashboardEarn.core.wYldsHelp")} />
        </>
      ) : null}
    </p>
  );
}

/**
 * The shares a queued withdrawal's cancellation gives back, as SDP quotes them: the row holds its
 * place until then. A redemption gives back its own token, at an amount no one can state ahead.
 */
function EarnCancelReturn({
  cancellation,
  shareMint,
  withdrawal,
}: {
  cancellation: Operation | undefined;
  shareMint: string | undefined;
  withdrawal: Operation;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (cancelsRedemption(withdrawal)) return null;
  const quoted = cancellation && preparedWithdrawalOption(cancellation)?.amount;
  if (cancellation && !quoted) return null;
  return (
    <DetailRow fit="figure" label={t("DashboardEarn.core.youGetBack")}>
      {quoted ? formatReviewAmount(quoted, shareMint, locale, t) : <EarnFigurePending />}
    </DetailRow>
  );
}
