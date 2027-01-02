"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import { OPERATION_NETWORK_FEE_KIND, type Operation } from "@sdp/types/operations";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { Modal } from "@sdp/ui/modal";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { StatusText } from "@sdp/ui/status-text";
import Link from "next/link";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  scopedHref,
  useActivityScope,
} from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { isEarnOperationTerminal, useEarnOperation } from "@/lib/earn-operations";
import { transactionHref } from "@/lib/payments-routes";
import { useClientNow } from "@/lib/use-client-now";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useModalFocus } from "@/lib/use-modal-focus";
import { custodyApprovalView, useCustodyApprovalWindow } from "./earn-custody-approval";
import {
  earnProviderLabel,
  formatAskedWithdrawal,
  formatBasisPoints,
  formatFeeTokenQuantity,
  formatIntentAmount,
  formatReviewAmount,
  formatShareAmount,
  formatTickerAmount,
  formatTokenQuantity,
  tokenSymbol,
} from "./earn-format";
import { useProviderSetsFee } from "./earn-funding-wallets";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import {
  deliveredAmount,
  depositInputAmount,
  earnMovementKindKey,
  earnMovementStatus,
  errorUnderWay,
  isEarnMovement,
  isPendingExit,
  movementRecoveryRoute,
  movementSettlement,
  REQUEST_STATE_STATUS,
  recordedMovementId,
  returnedShares,
} from "./earn-movement-status";
import { sendOperationAction } from "./earn-operation-keys";
import { isCancellationInFlight } from "./earn-pending-exit";
import { earnRequestFailure } from "./earn-request-failure";
import {
  type EarnReviewRenewal,
  type EarnReviewWait,
  quotedSwapRate,
  reviewButtonState,
  reviewDescription,
} from "./earn-review-rules";
import { earnStatusNote } from "./earn-section-outcome";
import { EarnSummaryLabel } from "./earn-transaction-fields";
import { withdrawSubmitLabel } from "./earn-withdraw-terms";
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
  const title = t(earnMovementKindKey(operation));
  return (
    <Modal {...EARN_TRANSACTION_MODAL_FRAME} isOpen ariaLabel={title} onClose={onClose}>
      <EarnReviewModalContent name={name} rowId={rowId} title={title}>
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
      </EarnReviewModalContent>
    </Modal>
  );
}

/** The review under its heading, which takes focus as the dialog opens (`useModalFocus`). */
function EarnReviewModalContent({
  children,
  name,
  rowId,
  title,
}: {
  children: ReactNode;
  name: string | undefined;
  rowId: string;
  title: string;
}) {
  const focusRef = useModalFocus({
    focusKey: rowId,
    initialFocusSelector: "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-activity-row",
    fallbackValue: rowId,
  });
  return (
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
        {children}
      </div>
    </div>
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
  const { wait, answered, error, act } = useEarnOperationActions(
    operation,
    onUpdated,
    update,
    refresh
  );
  const review = useEarnReviewRefresh(operation, reviewVisible, wait, act);
  const nowMs = useClientNow(1_000);
  const expired =
    nowMs !== null && isStoredDeadlineReached(operation?.terms.expiresAt ?? null, nowMs);
  return {
    operation,
    readError: Boolean(readError),
    wait,
    answered,
    error,
    expired,
    renewalStage: review.stage,
    act: review.act,
    /** Prepares another route's terms through the same version-bound refresh. */
    chooseRoute: (optionId: string) => act("refresh", optionId),
  };
}

/**
 * Where it stands, in the word its Activity row reads. The operation that cancels a withdrawal
 * reads as that withdrawal does, and a preparation nobody submitted has no word.
 */
function reviewStatus(operation: Operation) {
  if (isEarnMovement(operation)) return earnMovementStatus(operation);
  if (isCancellationInFlight(operation)) return REQUEST_STATE_STATUS.returning;
  return movementSettlement(operation) === "returned" ? REQUEST_STATE_STATUS.returned : undefined;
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
  const locale = useLocale();
  const review = useEarnOperationReview(initial, {
    onUpdated,
    foreground: true,
    reviewVisible: canAct,
  });
  const operation = review.operation ?? initial;
  const status = reviewStatus(operation);
  const note = earnStatusNote(operation, locale, t);
  const showProvider =
    provider &&
    canAct &&
    operation.kind === "earn.deposit" &&
    operation.status === "prepared" &&
    operation.nextAction?.type === "submit";
  return (
    <div className="mt-5 space-y-4" aria-live="polite">
      {status || note ? (
        <div className="space-y-1 text-body">
          {status ? (
            <StatusText className="block font-medium" tone={status.tone}>
              {t(`DashboardEarn.movementStatus.${status.word}` as const)}
            </StatusText>
          ) : null}
          {note ? <p className="text-pretty wrap-anywhere text-secondary">{note}</p> : null}
        </div>
      ) : null}
      <EarnReviewSummary operation={operation} position={position} shareMint={shareMint} />
      {canAct ? (
        <EarnWithdrawalRoutePicker
          operation={operation}
          busy={review.wait !== "none"}
          shareMint={shareMint}
          onChoose={(optionId) => void review.chooseRoute(optionId)}
        />
      ) : null}
      <EarnOperationStatus operation={operation} review={review} />
      {showProvider ? (
        <p className="pt-2 text-meta text-pretty text-secondary">
          {t("DashboardEarn.core.strategyProvider", { provider: earnProviderLabel(provider) })}
        </p>
      ) : null}
      <EarnReviewFooter
        canAct={canAct}
        cancelHref={cancelHref}
        onDone={onDone}
        operation={operation}
        review={review}
      />
    </div>
  );
}

type EarnOperationReviewState = ReturnType<typeof useEarnOperationReview>;

/**
 * What the member can do about it, then the way out. A preparation's own Cancel is its way out;
 * every other state ends in Close, which leaves accepted work running.
 */
function EarnReviewFooter({
  canAct,
  cancelHref,
  onDone,
  operation,
  review,
}: {
  canAct: boolean;
  cancelHref?: string;
  onDone?: () => void;
  operation: Operation;
  review: EarnOperationReviewState;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  const scope = useActivityScope();
  const ended = isEarnOperationTerminal(operation);
  const movementId = ended ? recordedMovementId(operation) : undefined;
  return (
    <div className="flex flex-wrap justify-end gap-3 pt-4 empty:hidden">
      {canAct && !ended ? (
        <EarnOperationActions
          cancelHref={cancelHref}
          onDone={onDone}
          operation={operation}
          review={review}
        />
      ) : null}
      {movementId === undefined ? null : (
        <Button asChild variant="secondary">
          <Link href={href(scopedHref(transactionHref(movementId), scope))} onClick={onDone}>
            {t("DashboardEarn.core.viewTransaction")}
          </Link>
        </Button>
      )}
      {onDone && !(canAct && operation.status === "prepared") ? (
        <Button variant="secondary" onClick={onDone}>
          {t("DashboardEarn.core.close")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What stopping the operation here is called. Once it is submitted, Cancel alone would read as
 * closing the dialog. Stopping a cancellation leaves its withdrawal as it was.
 */
function cancelLabelKey(operation: Operation): MessageKey {
  if (movementRecoveryRoute(operation) !== undefined) return "DashboardEarn.core.keepWithdrawal";
  if (operation.status === "prepared") return "DashboardEarn.core.cancel";
  return operation.kind === "earn.deposit"
    ? "DashboardEarn.core.cancelDeposit"
    : "DashboardEarn.core.cancelWithdrawal";
}

/**
 * A button that acts on the operation under review, in a section and in the dialog. It is never
 * natively disabled, which would drop the focus it has: while terms renew it is held, and while
 * SDP answers a press it spins.
 *
 * @param props.onPress - What a press does, while the button waits on nothing.
 * @param props.waitsOn - What the button waits on (`reviewButtonState`).
 */
export function EarnReviewButton({
  children,
  onPress,
  size,
  variant,
  waitsOn,
}: Pick<ComponentProps<typeof Button>, "children" | "size" | "variant"> & {
  onPress: () => void;
  waitsOn: EarnReviewWait;
}) {
  const ready = waitsOn === "none";
  return (
    <Button
      aria-disabled={ready ? undefined : true}
      className={waitsOn === "renewal" ? "pointer-events-none opacity-40" : undefined}
      loading={waitsOn === "press"}
      onClick={ready ? onPress : undefined}
      size={size}
      type="button"
      variant={variant}
    >
      {children}
    </Button>
  );
}

function EarnOperationActions({
  cancelHref,
  onDone,
  operation,
  review: { act, expired, renewalStage, wait },
}: {
  cancelHref?: string;
  onDone?: () => void;
  operation: Operation;
  review: EarnOperationReviewState;
}) {
  const t = useTranslations();
  const href = useProjectHref();
  const { canCancel, nextAction, status } = operation;
  if (isPendingExit(operation)) {
    // Taking back what the provider holds is a transaction of its own, reviewed on the
    // strategy's page. Only work that hasn't reached its provider stops from here.
    return canCancel && cancelHref ? (
      <Button asChild variant="secondary">
        <Link href={href(cancelHref)} onClick={onDone}>
          {t("DashboardEarn.core.cancelWithdrawal")}
        </Link>
      </Button>
    ) : null;
  }
  const buttons = reviewButtonState(renewalStage, wait, expired);
  const canRefresh =
    status === "prepared" && (nextAction?.type === "refresh" || buttons.offerRetry);
  return (
    <>
      {canCancel ? (
        <EarnReviewButton onPress={() => void act("cancel")} variant="secondary" waitsOn={wait}>
          {t(cancelLabelKey(operation))}
        </EarnReviewButton>
      ) : null}
      {canRefresh ? (
        <EarnReviewButton onPress={() => void act("refresh")} variant="secondary" waitsOn={wait}>
          {t("DashboardEarn.core.refreshTerms")}
        </EarnReviewButton>
      ) : null}
      {nextAction?.type === "submit" ? (
        <EarnReviewButton onPress={() => void act("submit")} waitsOn={buttons.submitWait}>
          {operation.kind === "earn.deposit"
            ? t("DashboardEarn.core.submitDeposit")
            : withdrawSubmitLabel(operation, t)}
        </EarnReviewButton>
      ) : null}
    </>
  );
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
  const description = reviewDescription(operation);
  return (
    <>
      {description ? <p className="text-body text-secondary">{description}</p> : null}
      <EarnOperationTerms operation={operation} position={position} shareMint={shareMint} />
    </>
  );
}

/** What SDP proves an ended operation moved, undefined where it can't, else what it asked to move. */
function endedAmount(
  operation: Operation,
  locale: string,
  t: ReturnType<typeof useTranslations>
): string | undefined {
  if (movementSettlement(operation) !== "delivered")
    return formatIntentAmount(operation.intent, locale, t, "review");
  const delivered = deliveredAmount(operation);
  return delivered && formatTickerAmount(delivered, locale, "review");
}

/** One amount for every way it can end. Its word, and the line under it, say the rest. */
function EarnSettlement({ operation }: { operation: Operation }) {
  const t = useTranslations();
  const locale = useLocale();
  const shares = returnedShares(operation);
  const amount =
    shares === undefined
      ? endedAmount(operation, locale, t)
      : formatShareAmount(shares, locale, t, "review");
  if (amount === undefined) return null;
  return (
    <DetailList className="tabular-nums" variant="summary">
      <DetailRow
        fit="figure"
        label={t(
          shares === undefined ? "DashboardEarn.core.amount" : "DashboardEarn.core.returned"
        )}
      >
        {amount}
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
  const input = operation.terms.inputAmount;
  return (
    <DetailList className="tabular-nums" variant="summary">
      {cancels ? null : (
        <DetailRow
          fit="figure"
          label={t(
            input && input.mint === shareMint
              ? "DashboardEarn.core.redeeming"
              : "DashboardEarn.core.amount"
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
              t("DashboardEarn.core.minimumReceived")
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
 * What the quote says it gets. After a funding swap, the amount the swap sets aside for the
 * strategy sits under it: the Swap row names just its tokens, so it would show nowhere else.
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
      <EarnEstimateFigure amount={amount} deposit={setAside} />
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
      <span className="block">{amount}</span>
      <span className="block text-meta text-secondary">
        {t("DashboardEarn.core.sharesForDeposit", {
          amount: formatTickerAmount(deposit, locale, "review"),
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
            rate: formatTokenQuantity(rate, locale, tokenSymbol(swap.quotedOutput.mint), "exact"),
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

/**
 * What work under review needs said, in the dialog and in a section alike: whatever waits on
 * someone (a custody approval, a wallet signature), terms that lapsed, and what went wrong. Work
 * that ended says why beside its word.
 *
 * @param props.operation - The operation under review.
 * @param props.review - What its actions and reads report (`useEarnOperationReview`).
 */
export function EarnOperationStatus({
  operation,
  review,
}: {
  operation: Operation;
  review: Pick<EarnOperationReviewState, "error" | "expired" | "readError">;
}) {
  const t = useTranslations();
  const { nextAction } = operation;
  const error = errorUnderWay(operation);
  return (
    <>
      {nextAction?.type === "sign_in_provider" ? (
        <CustodyApprovalPrompt action={nextAction} />
      ) : null}
      {nextAction?.type === "sign_transaction" ? (
        <Callout variant="info">{t("DashboardEarn.core.walletSignature")}</Callout>
      ) : null}
      {review.expired && operation.status === "prepared" ? (
        <Callout variant="warning">{t("DashboardEarn.core.expired")}</Callout>
      ) : null}
      {error ? (
        <Callout variant="danger">
          <p>{error.message}</p>
          {nextAction?.type === "wait" ? <p>{nextAction.reason}</p> : null}
        </Callout>
      ) : null}
      {review.error ? <Callout variant="danger">{review.error}</Callout> : null}
      {review.readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
    </>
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
        <span className="block whitespace-nowrap">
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
  wait: EarnReviewWait,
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
    if (!enabled || wait !== "none" || stage !== "current") return;
    void renew(true);
  });
  useEffect(() => {
    if (!enabled || wait !== "none" || stage !== "current") return;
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
  }, [actionId, enabled, stage, wait]);

  return {
    stage,
    act: (action: Parameters<typeof act>[0]) => {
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
  const [wait, setWait] = useState<EarnReviewWait>("none");
  const [answered, setAnswered] = useState(0);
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
    setWait(background ? "renewal" : "press");
    setFailure(undefined);
    try {
      const updated = await sendOperationAction(operation, action, optionId);
      if (updated.version < (latestOperation.current?.version ?? 0)) return;
      onUpdated?.(updated);
      await update(updated);
      if (background) return;
      if (optionId === undefined) setAnswered((count) => count + 1);
      await refresh();
    } catch (caught) {
      setFailure({
        actionId: operation.actionId,
        message: earnRequestFailure(caught, action, t),
      });
      // A stale request can mean another tab already refreshed or submitted this version.
      if (action === "refresh") await refresh().catch(() => undefined);
    } finally {
      pending.current = false;
      setWait("none");
    }
  }

  return {
    wait,
    /** How many presses SDP has answered, but for a route's: its row keeps the reader. */
    answered,
    error:
      operation !== undefined && failure?.actionId === operation.actionId
        ? failure.message
        : undefined,
    act,
  };
}
