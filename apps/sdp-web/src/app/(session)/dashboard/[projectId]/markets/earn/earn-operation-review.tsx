"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import {
  isSdpProgressOperationStatus,
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
} from "@sdp/types/operations";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { InfoHint } from "@sdp/ui/info-hint";
import { Modal } from "@sdp/ui/modal";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText } from "@sdp/ui/status-text";
import Link from "next/link";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { isEarnOperationTerminal, useEarnOperation } from "@/lib/earn-operations";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useModalFocus } from "@/lib/use-modal-focus";
import { custodyApprovalView, useCustodyApprovalWindow } from "./earn-custody-approval";
import {
  EARN_OPERATION_STATUS_TONE,
  earnProviderLabel,
  formatAskedWithdrawal,
  formatBasisPoints,
  formatFeeTokenQuantity,
  formatIntentAmount,
  formatProviderAmount,
  formatReviewAmount,
  formatReviewTokenQuantity,
  formatShareAmount,
  tokenSymbol,
} from "./earn-format";
import { useProviderSetsFee } from "./earn-funding-wallets";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import {
  deliveredAmount,
  depositInputAmount,
  earnMovementKindKey,
  earnMovementStatus,
  failedByExpiry,
  isEarnMovement,
  isPendingExit,
  movementRecoveryRoute,
  movementSettlement,
  providerRequestState,
  returnedShares,
} from "./earn-movement-status";
import { sendOperationAction } from "./earn-operation-keys";
import {
  type EarnReviewRenewal,
  quotedSwapRate,
  reviewButtonState,
  reviewDescription,
} from "./earn-review-rules";
import { EarnSummaryLabel } from "./earn-transaction-fields";
import { withdrawSubmitLabel } from "./earn-withdraw-terms";
import { cancelsRedemption, earnCancelledNote, earnCancelNote } from "./earn-withdrawal-route-copy";
import { EarnWithdrawalRoutePicker, EarnWithdrawalRouteRow } from "./earn-withdrawal-routes";

/**
 * A movement's review, kept current from the shared feed: Activity opens it in
 * `EarnOperationReviewModal`, and the action sections on a strategy's page draw the same pieces
 * in place (`earn-transaction-section.tsx`). Only the following explicit action can request
 * wallet signing.
 */

/** Renew a reviewed custody transaction while the user is still on Review. */
const REVIEW_REFRESH_MS = 25_000;

/**
 * A movement opened from its Activity row, kept current from the shared feed.
 *
 * @param props.operation - The movement as the feed last read it, or the operation cancelling it.
 * @param props.rowId - The movement its Activity row lists, which takes focus back on close.
 * @param props.name - What it moves money in, as the row names it.
 * @param props.provider - The provider to credit on a deposit review.
 * @param props.shareMint - The strategy's share mint, so amounts in it read as shares.
 * @param props.canAct - Whether the member may act on it. A member who cannot write gets the
 *   review and Close: no submission, refresh, route choice or cancellation.
 * @param props.cancelHref - Where a withdrawal its provider holds is cancelled (`earnCancelHref`).
 * @returns The review dialog.
 */
export function EarnOperationReviewModal({
  operation,
  position,
  rowId,
  name,
  provider,
  shareMint,
  canAct,
  cancelHref,
  onClose,
  onUpdated,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  rowId: string;
  name: string | undefined;
  provider?: string;
  shareMint: string | undefined;
  canAct: boolean;
  cancelHref?: string;
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
}) {
  const t = useTranslations();
  const title = t(
    movementRecoveryRoute(operation) === undefined
      ? earnMovementKindKey(operation)
      : "DashboardEarn.core.cancelWithdrawal"
  );
  const focusRef = useModalFocus({
    focusKey: rowId,
    initialFocusSelector: "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-activity-row",
    fallbackValue: rowId,
  });
  return (
    <Modal {...EARN_TRANSACTION_MODAL_FRAME} isOpen ariaLabel={title} onClose={onClose}>
      <div ref={focusRef} className="flex min-h-0 flex-1 flex-col">
        <div className="p-6">
          <h2
            className="pr-8 text-subheading font-medium text-primary outline-none"
            data-modal-focus-target
            tabIndex={-1}
          >
            {title}
          </h2>
          {name ? <p className="mt-2 break-words text-body text-secondary">{name}</p> : null}
          <EarnOperationReview
            key={operation.id}
            operation={operation}
            position={position}
            onUpdated={onUpdated}
            onDone={onClose}
            cancelHref={cancelHref}
            canAct={canAct}
            shareMint={shareMint}
            provider={provider}
          />
        </div>
      </div>
    </Modal>
  );
}

/**
 * An operation under review, kept current: its newest observation (the shared feed, else its own
 * read), what its actions are doing, and the renewal that keeps a visible custody review's terms
 * fresh. Takes no operation before one is prepared, so a section that prepares in place calls it
 * from the start and keeps its fields mounted.
 *
 * @param initial - The operation as last known; undefined before one is prepared.
 * @param options.onUpdated - Takes each newer observation.
 * @param options.foreground - The viewer has it open: it joins the one-second observation batch.
 * @param options.reviewVisible - Renews the terms while the review shows (`useEarnReviewRefresh`).
 * @returns The operation and what acts on it.
 */
export function useEarnOperationReview(
  initial: Operation | undefined,
  {
    onUpdated,
    foreground,
    reviewVisible,
  }: {
    onUpdated?: (operation: Operation) => void;
    foreground: boolean;
    reviewVisible: boolean;
  }
) {
  const {
    operation: observed,
    error: readError,
    refresh,
    update,
  } = useEarnOperation(initial?.id, initial, onUpdated, foreground && initial !== undefined);
  const operation = observed ?? initial;
  const { busy, pressing, error, act } = useEarnOperationActions(
    operation,
    onUpdated,
    update,
    refresh
  );
  const review = useEarnReviewRefresh(operation, reviewVisible, busy, act);
  const nowMs = useClientNow(1_000);
  const expired =
    nowMs !== null && isStoredDeadlineReached(operation?.terms.expiresAt ?? null, nowMs);
  return {
    operation,
    readError: Boolean(readError),
    busy,
    /** A press is being answered; a background renewal is not one. */
    pressing,
    error,
    expired,
    renewalStage: review.stage,
    act: review.act,
    /** Prepares another route's terms through the same version-bound refresh. */
    chooseRoute: (optionId: string) => act("refresh", optionId),
  };
}

/** Show an expiry or settlement update once, keeping actionable errors separate. */
function reviewStatus(operation: Operation, t: ReturnType<typeof useTranslations>) {
  const { status, nextAction, error } = operation;
  const settlementWait = status === "settling" && nextAction?.type === "wait";
  if (error && failedByExpiry(operation)) {
    return { label: error.message, tone: "neutral", settlementWait, error: null } as const;
  }
  const request = settlementWait && !error ? providerRequestState(operation) : undefined;
  if (request && isEarnMovement(operation)) {
    const { word, tone } = earnMovementStatus(operation);
    let key: MessageKey;
    switch (request) {
      case "checking":
        key = "DashboardMarkets.strategyRecord.requestChecking";
        break;
      case "waiting":
        key = "DashboardMarkets.strategyRecord.waitingForSettlement";
        break;
      case "ready":
      case "returning":
        key = `DashboardEarn.movementStatus.${word}`;
        break;
      default:
        return request satisfies never;
    }
    return { label: t(key), tone, settlementWait, error };
  }
  return {
    label: settlementWait ? nextAction.reason : t(`DashboardEarn.core.status.${status}` as const),
    tone: EARN_OPERATION_STATUS_TONE[status],
    settlementWait,
    error,
  };
}

/** The same review and signing UI resumes an operation recovered after reload. */
export function EarnOperationReview({
  operation: initial,
  position,
  onUpdated,
  onDone,
  cancelHref,
  canAct,
  shareMint,
  provider,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  onUpdated?: (operation: Operation) => void;
  /** Closes the dialog hosting this review. */
  onDone?: () => void;
  /** Where a withdrawal its provider holds is cancelled (`EarnOperationReviewModal`). */
  cancelHref?: string;
  /**
   * Whether the member may act on it. Only then does a custody review renew its terms while it
   * shows, and only then are its actions and route choices drawn.
   */
  canAct: boolean;
  /** The strategy's share mint, so amounts in it read as shares; unknown leaves mints as they are. */
  shareMint?: string;
  /** The provider to credit on a deposit review, when known. */
  provider?: string;
}) {
  const t = useTranslations();
  const review = useEarnOperationReview(initial, {
    onUpdated,
    foreground: true,
    reviewVisible: canAct,
  });
  const operation = review.operation ?? initial;
  const { busy, error, expired, readError } = review;
  const { label, tone, settlementWait, error: operationError } = reviewStatus(operation, t);
  const showProvider =
    provider &&
    canAct &&
    operation.kind === "earn.deposit" &&
    operation.status === "prepared" &&
    operation.nextAction?.type === "submit";
  return (
    <div className="mt-5 space-y-4" aria-live="polite">
      <p className="text-body font-medium text-primary">
        {tone ? <StatusText tone={tone}>{label}</StatusText> : label}
      </p>
      <EarnReviewSummary operation={operation} position={position} shareMint={shareMint} />
      {canAct ? (
        <EarnWithdrawalRoutePicker
          operation={operation}
          busy={busy}
          shareMint={shareMint}
          onChoose={(optionId) => void review.chooseRoute(optionId)}
        />
      ) : null}
      {settlementWait ? null : <EarnOperationStatus operation={operation} expired={expired} />}
      {operationError ? <Callout variant="danger">{operationError.message}</Callout> : null}
      {error ? <Callout variant="danger">{error}</Callout> : null}
      {readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
      {showProvider ? (
        <p className="pt-2 text-meta text-pretty text-secondary">
          {t("DashboardEarn.core.strategyProvider", { provider: earnProviderLabel(provider) })}
        </p>
      ) : null}
      {canAct ? (
        <EarnOperationActions
          operation={operation}
          busy={busy}
          expired={expired}
          renewalStage={review.renewalStage}
          onAction={review.act}
          onDone={onDone}
          cancelHref={cancelHref}
        />
      ) : (
        <EarnReviewClose onDone={onDone} />
      )}
    </div>
  );
}

/** Closing the review leaves accepted work running in Activity. */
function EarnReviewClose({
  onDone,
  cancelHref,
  showProgress = false,
}: {
  onDone?: () => void;
  cancelHref?: string;
  showProgress?: boolean;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  if (!onDone) return null;
  return (
    <div className="flex items-center gap-3 pt-4">
      {showProgress ? (
        <p className="text-meta text-secondary">{t("DashboardEarn.core.continuesInActivity")}</p>
      ) : null}
      <div className="ml-auto flex shrink-0 gap-3">
        {cancelHref ? (
          <Button asChild variant="secondary">
            <Link href={href(cancelHref)} onClick={onDone}>
              {t("DashboardEarn.core.cancelWithdrawal")}
            </Link>
          </Button>
        ) : null}
        <Button variant="secondary" onClick={onDone}>
          {t("DashboardEarn.core.close")}
        </Button>
      </div>
    </div>
  );
}

interface EarnOperationActionButtonProps {
  operation: Operation;
  busy: boolean;
  expired: boolean;
  renewalStage: EarnReviewRenewal["type"];
  onAction: (action: "submit" | "cancel" | "refresh") => Promise<void>;
}

function EarnOperationActions({
  onDone,
  cancelHref,
  ...actions
}: EarnOperationActionButtonProps & { onDone?: () => void; cancelHref?: string }) {
  const t = useTranslations();
  const { operation } = actions;
  if (isEarnOperationTerminal(operation)) {
    return onDone ? (
      <div className="flex justify-end pt-4">
        <Button onClick={onDone}>
          {t(
            operation.status === "completed"
              ? "DashboardEarn.core.done"
              : "DashboardEarn.core.close"
          )}
        </Button>
      </div>
    ) : null;
  }
  const pendingExit = isPendingExit(operation);
  // Only work that hasn't reached its provider stops from here. Taking back what the provider
  // holds is a transaction of its own, reviewed on the strategy's page.
  const cancelsHere = operation.canCancel && !pendingExit;
  if (operation.status !== "prepared" && !cancelsHere && operation.nextAction?.type !== "submit") {
    return (
      <EarnReviewClose
        onDone={onDone}
        showProgress={operation.status !== "settling"}
        cancelHref={pendingExit && operation.canCancel ? cancelHref : undefined}
      />
    );
  }
  return <EarnOperationActionButtons {...actions} />;
}

function EarnOperationActionButtons({
  operation,
  busy,
  expired,
  renewalStage,
  onAction,
}: EarnOperationActionButtonProps) {
  const t = useTranslations();
  const nextAction = operation.nextAction;
  const buttons = reviewButtonState(renewalStage, busy, expired);
  const canRefresh =
    operation.status === "prepared" && (nextAction?.type === "refresh" || buttons.offerRetry);
  return (
    <div className="flex flex-wrap justify-end gap-3 pt-4">
      {operation.canCancel ? (
        <Button variant="secondary" loading={busy} onClick={() => void onAction("cancel")}>
          {t(
            // Stopping a cancellation leaves its withdrawal as it was.
            movementRecoveryRoute(operation) === undefined
              ? "DashboardEarn.core.cancel"
              : "DashboardEarn.core.keepWithdrawal"
          )}
        </Button>
      ) : null}
      {canRefresh ? (
        <Button variant="secondary" disabled={busy} onClick={() => void onAction("refresh")}>
          {t("DashboardEarn.core.refreshTerms")}
        </Button>
      ) : null}
      {nextAction?.type === "submit" ? (
        <Button
          loading={buttons.submitLoading}
          disabled={buttons.submitDisabled}
          onClick={() => void onAction("submit")}
        >
          {operation.kind === "earn.deposit"
            ? t("DashboardEarn.core.submitDeposit")
            : withdrawSubmitLabel(operation, t)}
        </Button>
      ) : null}
    </div>
  );
}

/** What cancelling returns, with the conversion details available on demand. */
export function EarnCancelNote({ operation }: { operation: Operation }) {
  const t = useTranslations();
  return (
    <p className="text-body text-pretty text-secondary">
      {earnCancelNote(operation, t)}
      {cancelsRedemption(operation) ? (
        <>
          {" "}
          <InfoHint className="align-text-bottom" text={t("DashboardEarn.core.wYldsHelp")} />
        </>
      ) : null}
    </p>
  );
}

function EarnReviewNote({ operation }: { operation: Operation }) {
  const route = movementRecoveryRoute(operation);
  switch (route) {
    case "recover_expired_escrow":
    case "release_current_redemption":
      return <EarnCancelNote operation={operation} />;
    case undefined: {
      const description = reviewDescription(operation);
      return description ? <p className="text-body text-secondary">{description}</p> : null;
    }
    default: {
      const exhaustive: never = route;
      throw new Error(`Unhandled recovery route: ${String(exhaustive)}`);
    }
  }
}

/** Once an operation ends, its quote no longer applies. */
function EarnReviewSummary({
  operation,
  position,
  shareMint,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  shareMint: string | undefined;
}) {
  if (isEarnOperationTerminal(operation)) return <EarnSettlement operation={operation} />;
  return (
    <>
      <EarnReviewNote operation={operation} />
      <EarnOperationTerms operation={operation} position={position} shareMint={shareMint} />
    </>
  );
}

/** Once settled, state only the result proven by this operation. */
function EarnSettlement({ operation }: { operation: Operation }) {
  const t = useTranslations();
  const locale = useLocale();
  const settlement = movementSettlement(operation);
  if (settlement === null) return null;
  let label: MessageKey;
  let value: string | undefined;
  if (settlement === "returned") {
    const shares = returnedShares(operation);
    // With no returned amount to state, the sentence says what a cancellation left instead.
    if (shares === undefined)
      return <p className="text-body text-secondary">{earnCancelledNote(operation, t)}</p>;
    label = "DashboardEarn.core.returned";
    value = formatShareAmount(shares, locale, t, "review");
  } else {
    label =
      operation.kind === "earn.deposit"
        ? "DashboardEarn.movementStatus.deposited"
        : "DashboardEarn.core.delivered";
    const amount = deliveredAmount(operation);
    if (amount) value = formatReviewTokenQuantity(amount, locale, "review");
  }
  return (
    <DetailList variant="summary">
      <DetailRow fit="figure" label={t(label)}>
        {value ?? t("DashboardEarn.outcome.amountUnknown")}
      </DetailRow>
    </DetailList>
  );
}

/**
 * The terms under review. A deposit reads as what it buys: the swap when it pays in another
 * token, the shares it gets, the tolerance it was prepared at and the fewest shares it accepts.
 * A withdrawal keeps its proceeds rows. A cancellation pays nothing, so it states only what comes
 * back, where its route says how much.
 */
function EarnOperationTerms({
  operation,
  position,
  shareMint,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  shareMint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const cancels = movementRecoveryRoute(operation) !== undefined;
  return (
    <DetailList variant="summary">
      {cancels ? null : (
        <DetailRow
          fit="figure"
          label={t(
            operation.terms.inputAmount
              ? "DashboardEarn.core.stepInput"
              : "DashboardEarn.core.requested"
          )}
        >
          {requestedOperationAmount(operation, shareMint, locale, t)}
        </DetailRow>
      )}
      <EarnSwapRow operation={operation} />
      <EarnWithdrawalRouteRow operation={operation} />
      {cancels && operation.terms.estimate === null ? null : (
        <EarnEstimateRow operation={operation} shareMint={shareMint} />
      )}
      {cancels ? null : <EarnOperationLimits operation={operation} shareMint={shareMint} />}
      <EarnPayoutSwapRows operation={operation} shareMint={shareMint} />
      <EarnOperationCosts operation={operation} position={position} />
    </DetailList>
  );
}

/** The tolerance a deposit was prepared at, and the least the quote accepts. */
function EarnOperationLimits({
  operation,
  shareMint,
}: {
  operation: Operation;
  shareMint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const deposit = operation.intent.kind === "earn.deposit" ? operation.intent : undefined;
  const tolerance =
    deposit?.slippageBps === undefined ? undefined : formatBasisPoints(deposit.slippageBps, locale);
  return (
    <>
      {tolerance === undefined ? null : (
        <DetailRow label={t("DashboardEarn.core.slippageTolerance")} fit="figure">
          {tolerance}
        </DetailRow>
      )}
      {operation.terms.minimum ? (
        <DetailRow
          fit="figure"
          label={
            deposit ? (
              <EarnSummaryLabel
                label={t("DashboardEarn.core.minimumShares")}
                hint={
                  tolerance === undefined
                    ? t("DashboardEarn.core.minimumSharesHelpPlain")
                    : t("DashboardEarn.core.minimumSharesHelp", { tolerance })
                }
              />
            ) : (
              t("DashboardEarn.core.minimum")
            )
          }
        >
          {formatReviewAmount(operation.terms.minimum, shareMint, locale, t)}
        </DetailRow>
      ) : null}
    </>
  );
}

/**
 * Pair the estimate with the amount going into the strategy. Shares always pair with it. Another
 * mint's estimate, or a missing quote, pairs only after a swap: the Swap row names just its
 * tokens, so the amount the swap sets aside would show nowhere else.
 */
export function EarnEstimateRow({
  operation,
  shareMint,
}: {
  operation: Operation;
  shareMint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { estimate, swap } = operation.terms;
  const input = depositInputAmount(operation);
  const amount = estimate
    ? formatReviewAmount(estimate, shareMint, locale, t)
    : t("DashboardEarn.core.quoteUnavailable");
  const setAside = input ? swap?.depositAmount : undefined;
  if (!input || (estimate && estimate.mint !== shareMint)) {
    const label = movementRecoveryRoute(operation)
      ? t("DashboardEarn.core.youGetBack")
      : t("DashboardEarn.core.estimate");
    return (
      <DetailRow fit="figure" label={label}>
        <EarnEstimateFigure amount={amount} deposit={setAside} />
      </DetailRow>
    );
  }
  if (!estimate) {
    return (
      <DetailRow fit="figure" label={t("DashboardEarn.core.estimatedShares")}>
        <EarnEstimateFigure amount={amount} deposit={setAside} />
      </DetailRow>
    );
  }
  return (
    <DetailRow
      fit="figure"
      label={
        <EarnSummaryLabel
          label={t("DashboardEarn.core.estimatedShares")}
          hint={t("DashboardEarn.core.estimatedSharesHelp")}
        />
      }
    >
      <EarnEstimateFigure amount={amount} deposit={setAside ?? input} />
    </DetailRow>
  );
}

/** An estimate, and under it the amount it is for when there is one. */
function EarnEstimateFigure({
  amount,
  deposit,
}: {
  amount: string;
  deposit: { mint: string; value: string } | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (deposit === undefined) return amount;
  return (
    <>
      <span className="block tabular-nums">{amount}</span>
      <span className="block text-meta text-secondary tabular-nums">
        {t("DashboardEarn.core.sharesForDeposit", {
          amount: formatReviewTokenQuantity(deposit, locale, "review"),
        })}
      </span>
    </>
  );
}

/**
 * A funding swap: one row naming the token the deposit pays with and the strategy's token, then
 * the quoted rate. Its amounts stay in the rows that own them: what the deposit spends, and what
 * enters the vault beside the shares. Nothing when the deposit pays in the strategy's own token.
 */
export function EarnSwapRow({ operation }: { operation: Operation }) {
  const t = useTranslations();
  const locale = useLocale();
  const { swap } = operation.terms;
  const input = depositInputAmount(operation);
  if (!swap || !input) return null;
  const rate = quotedSwapRate(input.value, swap.quotedOutput.value);
  return (
    <>
      <DetailRow label={t("DashboardEarn.core.swap")} fit="wrap">
        {t("DashboardEarn.core.swapPair", {
          from: tokenSymbol(input.mint),
          to: tokenSymbol(swap.depositAmount.mint),
        })}
      </DetailRow>
      {rate !== undefined ? (
        <DetailRow label={t("DashboardEarn.core.quotedRate")} fit="figure">
          {t("DashboardEarn.core.swapRate", {
            source: tokenSymbol(input.mint),
            rate: formatProviderAmount(rate, locale, tokenSymbol(swap.quotedOutput.mint), 9),
          })}
        </DetailRow>
      ) : null}
    </>
  );
}

/**
 * A withdrawal paid out in another stablecoin: the swap, what it is quoted to pay and the least
 * it pays before the transaction fails. The proceeds rows above stay in the position's token.
 * The strategy page's summary and the review Activity opens both draw it, so no confirmation
 * leaves the swap out.
 */
export function EarnPayoutSwapRows({
  operation,
  shareMint,
}: {
  operation: Operation;
  shareMint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const payout = operation.terms.payout;
  if (payout === undefined) return null;
  const from = tokenSymbol(payout.swapInput.mint);
  return (
    <>
      <DetailRow
        fit="wrap"
        label={
          <EarnSummaryLabel
            hint={t("DashboardEarn.core.payoutSwapRouteHelp", { from })}
            label={t("DashboardEarn.core.payoutSwap")}
          />
        }
      >
        {t("DashboardEarn.core.payoutSwapRoute", {
          input: formatReviewAmount(payout.swapInput, shareMint, locale, t),
          to: tokenSymbol(payout.quotedOutput.mint),
        })}
      </DetailRow>
      <DetailRow fit="figure" label={t("DashboardEarn.core.payoutYouReceive")}>
        {formatReviewAmount(payout.quotedOutput, shareMint, locale, t)}
      </DetailRow>
      <DetailRow
        fit="figure"
        label={
          <EarnSummaryLabel
            hint={t("DashboardEarn.core.payoutMinimumHelp")}
            label={t("DashboardEarn.core.payoutMinimumReceived", {
              token: tokenSymbol(payout.minimumOutput.mint),
            })}
          />
        }
      >
        {formatReviewAmount(payout.minimumOutput, shareMint, locale, t)}
      </DetailRow>
    </>
  );
}

/** Network fees and rent are separate from the quoted amount. */
export function EarnOperationCosts({
  operation,
  position,
  walletName,
}: {
  walletName?: string;
  operation: Operation;
  position?: EarnVaultPosition;
}) {
  const t = useTranslations();
  const providerSetsFee = useProviderSetsFee(operation, position);
  return (
    <>
      <EarnNetworkFee
        fees={operation.terms.fees}
        providerSetsFee={providerSetsFee}
        walletName={walletName}
      />
      {operation.status === "prepared" ? (
        <DetailRow label={t("DashboardEarn.core.accountRent")} fit="wrap">
          {t("DashboardEarn.core.accountRentSeparate")}
        </DetailRow>
      ) : null}
    </>
  );
}

/** A figure's place while SDP prepares it, drawn over a blank line of its text to take its room. */
export function EarnFigurePending() {
  return (
    <div className="relative">
      {"\u00a0"}
      <SkeletonBlock className="absolute inset-y-0.5 right-0 w-24" />
    </div>
  );
}

/** The cost rows' place while SDP prepares, so the terms land without moving the page. */
export function EarnOperationCostsPending() {
  const t = useTranslations();
  return (
    <>
      <DetailRow fit="figure" label={t("DashboardEarn.core.networkFee")}>
        <EarnFigurePending />
        <span aria-hidden="true" className="block text-meta">
          {"\u00a0"}
        </span>
      </DetailRow>
      <DetailRow fit="wrap" label={t("DashboardEarn.core.accountRent")}>
        {t("DashboardEarn.core.accountRentSeparate")}
      </DetailRow>
    </>
  );
}

export function CustodyApprovalPrompt({
  action,
}: {
  action: Extract<Operation["nextAction"], { type: "sign_in_provider" }>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const windowState = useCustodyApprovalWindow(action.expiresAt);
  const view = custodyApprovalView(action, windowState, { t, locale, timeZone });
  switch (view.stage) {
    case "checking":
      return null;
    case "closed":
      return <Callout variant="warning">{view.note}</Callout>;
    case "open":
      return (
        <Callout variant="info">
          <p>{view.note}</p>
          {view.detail && <p>{view.detail}</p>}
          {view.action && (
            <a
              className="underline"
              href={view.action.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {view.action.label}
            </a>
          )}
        </Callout>
      );
    default: {
      const exhaustive: never = view;
      return exhaustive;
    }
  }
}

export function EarnOperationStatus({
  operation,
  expired,
}: {
  operation: Operation;
  expired: boolean;
}) {
  const t = useTranslations();
  const nextAction = operation.nextAction;
  return (
    <>
      {nextAction?.type === "sign_in_provider" ? (
        <CustodyApprovalPrompt action={nextAction} />
      ) : null}
      {nextAction?.type === "wait" ? (
        <EarnOperationPending
          reason={nextAction.reason}
          live={isSdpProgressOperationStatus(operation.status)}
        />
      ) : null}
      {nextAction?.type === "sign_transaction" ? (
        <Callout variant="info">{t("DashboardEarn.core.walletSignature")}</Callout>
      ) : null}
      {operation.status === "settling" ? (
        <p className="text-meta text-secondary">{t("DashboardEarn.core.settlementNote")}</p>
      ) : null}
      {expired && operation.status === "prepared" ? (
        <Callout variant="warning">{t("DashboardEarn.core.expired")}</Callout>
      ) : null}
    </>
  );
}

/**
 * Work still under way, centred so progress reads at a glance. While SDP itself is moving
 * (`live`), a halo leaves the dot and the words breathe on one beat (keyframes in
 * `globals.css`); a provider wait that can last days keeps the dot still. Reduced motion keeps
 * both still, and the review's polite live region announces the words.
 *
 * @param props.reason - The API's own words for what the operation is waiting on.
 * @param props.live - Whether the wait is a short SDP-side step worth animating.
 * @returns The pending status line.
 */
export function EarnOperationPending({ reason, live }: { reason: string; live: boolean }) {
  return (
    <p className="flex items-center justify-center gap-2.5 py-3 text-body text-secondary">
      <EarnPendingDot live={live} />
      <span
        className={
          live ? "motion-safe:animate-[earn-pending-breathe_2.4s_ease-in-out_infinite]" : undefined
        }
      >
        {reason}
      </span>
    </p>
  );
}

/**
 * The dot of work still under way: a halo leaves it while SDP itself is moving it (`live`), and a
 * provider wait that can last days keeps it still. Reduced motion keeps it still too.
 *
 * @param props.live - Whether the wait is a short SDP-side step worth animating.
 */
export function EarnPendingDot({ live }: { live: boolean }) {
  return (
    <span aria-hidden="true" className="relative flex size-2 shrink-0">
      {live ? (
        <span className="absolute inset-0 rounded-full bg-info motion-safe:animate-[earn-pending-halo_2.4s_cubic-bezier(0,0,0.2,1)_infinite]" />
      ) : null}
      <span className="relative size-2 rounded-full bg-info" />
    </span>
  );
}

function requestedOperationAmount(
  operation: Operation,
  shareMint: string | undefined,
  locale: string,
  t: ReturnType<typeof useTranslations>
): string {
  const input = operation.terms.inputAmount;
  if (!input) return formatIntentAmount(operation.intent, locale, t, "review");
  const { intent } = operation;
  if (
    intent.kind === "earn.withdraw" &&
    intent.amount.kind === "intermediate" &&
    intent.amount.mint === input.mint
  ) {
    return formatAskedWithdrawal({ kind: "intermediate", ...input }, locale, t, "review");
  }
  return formatReviewAmount(input, shareMint, locale, t);
}

function networkFeePayerLabel(kind?: string): MessageKey | undefined {
  switch (kind) {
    case OPERATION_NETWORK_FEE_KIND.wallet:
      return "DashboardEarn.core.walletPaysNetworkFee";
    case OPERATION_NETWORK_FEE_KIND.partner:
      return "DashboardEarn.core.partnerPaysNetworkFee";
    case OPERATION_NETWORK_FEE_KIND.sponsored:
      return "DashboardEarn.core.sdpPaysNetworkFee";
    default:
      return undefined;
  }
}

function EarnNetworkFee({
  fees,
  providerSetsFee,
  walletName,
}: {
  walletName?: string;
  fees: Operation["terms"]["fees"];
  providerSetsFee: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const walletPayer = walletName
    ? t("DashboardEarn.core.walletPaidFee", { wallet: walletName })
    : t("DashboardEarn.core.walletPaysNetworkFee");
  if (fees === null && providerSetsFee) {
    return (
      <DetailRow label={t("DashboardEarn.core.networkFee")} fit="wrap">
        <span className="block">{t("DashboardEarn.core.providerSetsNetworkFee")}</span>
        <span className="block wrap-anywhere whitespace-normal text-meta text-secondary">
          {walletPayer}
        </span>
      </DetailRow>
    );
  }
  const networkFee = fees?.find(({ kind }) => networkFeePayerLabel(kind) !== undefined);
  const payer = networkFeePayerLabel(networkFee?.kind);
  if (networkFee !== undefined && payer !== undefined) {
    return (
      <DetailRow label={t("DashboardEarn.core.networkFee")} fit="wrap">
        <span className="block whitespace-nowrap tabular-nums">
          {formatFeeTokenQuantity(networkFee, locale)}
        </span>
        <span className="block wrap-anywhere whitespace-normal text-meta text-secondary">
          {networkFee.kind === OPERATION_NETWORK_FEE_KIND.wallet ? walletPayer : t(payer)}
        </span>
      </DetailRow>
    );
  }
  if (fees !== null && fees.length > 0) {
    return (
      <DetailRow label={t("DashboardEarn.core.fees")}>
        {fees.map((fee) => formatFeeTokenQuantity(fee, locale)).join(", ")}
      </DetailRow>
    );
  }
  return (
    <DetailRow label={t("DashboardEarn.core.networkFee")}>
      {t("DashboardEarn.core.quoteUnavailable")}
    </DetailRow>
  );
}

/**
 * Keep a visible custody review current with one versioned refresh at a time.
 * An overdue click refreshes the terms and leaves submission to the next click.
 */
function useEarnReviewRefresh(
  operation: Operation | undefined,
  reviewVisible: boolean,
  busy: boolean,
  act: ReturnType<typeof useEarnOperationActions>["act"]
) {
  // Before anything is prepared there is no action to renew, so nothing runs.
  const actionId = operation?.actionId ?? "";
  const enabled =
    reviewVisible && operation?.status === "prepared" && operation.nextAction?.type === "submit";
  const [renewal, setRenewal] = useState<EarnReviewRenewal>({ type: "current" });
  const clock = useRef<{ actionId: string; refreshAt: number }>(undefined);
  const stage: EarnReviewRenewal["type"] =
    renewal.type !== "current" && renewal.actionId === actionId ? renewal.type : "current";

  async function renew(background: boolean) {
    setRenewal({ type: "renewing", actionId });
    try {
      await act("refresh", undefined, background);
    } finally {
      // A replacement action has a new id. The old action stays stale if renewal failed.
      setRenewal((current) =>
        current.type === "renewing" && current.actionId === actionId
          ? { type: "stale", actionId }
          : current
      );
    }
  }

  const refreshReview = useEffectEvent(() => {
    if (!enabled || busy || stage !== "current") return;
    void renew(true);
  });
  useEffect(() => {
    if (!enabled || busy || stage !== "current") return;
    if (clock.current?.actionId !== actionId) {
      clock.current = { actionId, refreshAt: Date.now() + REVIEW_REFRESH_MS };
    }
    const { refreshAt } = clock.current;
    function refreshVisibleReview() {
      if (document.visibilityState === "visible" && Date.now() >= refreshAt) refreshReview();
    }
    const timer = setTimeout(refreshVisibleReview, Math.max(0, refreshAt - Date.now()));
    document.addEventListener("visibilitychange", refreshVisibleReview);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshVisibleReview);
    };
  }, [actionId, busy, enabled, stage]);

  return {
    stage,
    act: (action: Parameters<typeof act>[0]) => {
      if (action === "refresh" && stage === "stale") return renew(false);
      if (
        action === "submit" &&
        enabled &&
        clock.current?.actionId === actionId &&
        Date.now() >= clock.current.refreshAt
      ) {
        return renew(false);
      }
      return act(action);
    },
  };
}

function useEarnOperationActions(
  operation: Operation | undefined,
  onUpdated: ((operation: Operation) => void) | undefined,
  update: (operation: Operation) => Promise<Operation | undefined>,
  refresh: () => Promise<Operation | undefined>
) {
  const t = useTranslations();
  const [busy, setBusy] = useState(false);
  const [pressing, setPressing] = useState(false);
  const [failure, setFailure] = useState<{ actionId: string; message: string }>();
  const pending = useRef(false);
  const latestOperation = useRef<Operation | undefined>(operation);
  useEffect(() => {
    latestOperation.current = operation;
  }, [operation]);
  async function act(
    action: "submit" | "cancel" | "refresh",
    optionId?: string,
    background = false
  ) {
    if (pending.current || operation === undefined) return;
    if (action === "cancel" && !operation.canCancel) return;
    pending.current = true;
    setBusy(true);
    setPressing(!background);
    setFailure(undefined);
    try {
      const updated = await sendOperationAction(operation, action, optionId);
      if (updated.version < (latestOperation.current?.version ?? 0)) return;
      onUpdated?.(updated);
      await update(updated);
      if (!background) await refresh();
    } catch (caught) {
      setFailure({
        actionId: operation.actionId,
        message: caught instanceof Error ? caught.message : t("DashboardEarn.core.actionFailed"),
      });
      // A stale request can mean another tab already refreshed or submitted this version.
      if (action === "refresh") await refresh().catch(() => undefined);
    } finally {
      pending.current = false;
      setBusy(false);
      setPressing(false);
    }
  }

  return {
    busy,
    pressing,
    error:
      operation !== undefined && failure?.actionId === operation.actionId
        ? failure.message
        : undefined,
    act,
  };
}
