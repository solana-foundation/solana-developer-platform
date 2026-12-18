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
import { cn } from "@sdp/ui/cn";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { Modal } from "@sdp/ui/modal";
import { StatusText } from "@sdp/ui/status-text";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { isEarnOperationTerminal, useEarnOperation } from "@/lib/earn-operations";
import { useClientNow } from "@/lib/use-client-now";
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
  movementRecoveryRoute,
  movementSettlement,
  returnedShares,
} from "./earn-movement-status";
import { durableKey, operationKeys } from "./earn-operation-keys";
import {
  type EarnReviewRenewal,
  quotedSwapRate,
  reviewButtonState,
  reviewDescription,
} from "./earn-review-rules";
import { EarnSummaryLabel } from "./earn-transaction-fields";
import { earnWithdrawalRecoveryRequest } from "./earn-withdraw-request";
import { withdrawSubmitLabel } from "./earn-withdraw-terms";
import {
  EarnWithdrawalOpenRoutes,
  EarnWithdrawalRoutePicker,
  EarnWithdrawalRouteRow,
} from "./earn-withdrawal-routes";
import { useEarnDepositConsent } from "./use-earn-deposit-consent";
import { useAutoPrepare, usePreparedOperation } from "./use-earn-prepared-operation";

/**
 * A movement's review, kept current from the shared feed: Activity opens it in
 * `EarnOperationReviewModal`, and the action sections on a strategy's page draw the same pieces
 * in place (`earn-transaction-section.tsx`). Only the following explicit action can request
 * wallet signing.
 */

/** Renew a reviewed custody transaction while the user is still on Review. */
const REVIEW_REFRESH_MS = 25_000;

/** Send one version-bound action under its retained retry key. */
function sendOperationAction(
  operation: Operation,
  action: "submit" | "cancel" | "refresh",
  optionId: string | undefined,
  key: string
): Promise<Operation> {
  const reviewed = { actionId: operation.actionId, version: operation.version };
  switch (action) {
    case "submit":
      return earnDashboardClient.submit(operation.id, reviewed, key);
    case "cancel":
      return earnDashboardClient.cancel(operation.id, key);
    case "refresh":
      return earnDashboardClient.refresh(
        operation.id,
        optionId ? { ...reviewed, optionId } : reviewed,
        key
      );
    default: {
      const unknownAction: never = action;
      throw new Error(`Unknown operation action: ${unknownAction}`);
    }
  }
}

/** The dialog's title and the strategy it moves money in, focused as it opens. */
function EarnReviewDialogFrame({
  title,
  name,
  focusKey,
  fallbackValue,
  onClose,
  children,
}: {
  title: string;
  name: string | undefined;
  focusKey: string;
  fallbackValue: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const focusRef = useModalFocus({
    focusKey,
    initialFocusSelector: "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-activity-row",
    fallbackValue,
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
          {children}
        </div>
      </div>
    </Modal>
  );
}

/**
 * A movement still under way, opened from its Activity row: its review, kept current from the
 * shared feed. Activity draws no review of its own.
 *
 * @param props.operation - The movement as the row read it.
 * @param props.name - What it moves money in, as the row names it.
 * @param props.provider - The strategy's provider, which a deposit's consent line names.
 * @param props.shareMint - The strategy's share mint, so amounts in it read as shares.
 * @param props.canAct - Whether the member may act on it. A member who cannot write gets the
 *   review and Close: no submission, refresh, route choice, cancellation or recovery.
 * @param props.onRecover - Opens the recovery of a position whose shares a provider request
 *   holds (`reviewRecoveryPosition`); absent offers no recovery.
 * @returns The review dialog.
 */
export function EarnOperationReviewModal({
  operation,
  position,
  name,
  provider,
  shareMint,
  canAct,
  onClose,
  onRecover,
  onUpdated,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  name: string | undefined;
  provider?: string;
  shareMint: string | undefined;
  canAct: boolean;
  onClose: () => void;
  onRecover?: () => void;
  onUpdated?: (operation: Operation) => void;
}) {
  const t = useTranslations();
  const title = t(
    operation.kind === "earn.deposit" ? "DashboardEarn.core.deposit" : "DashboardEarn.core.withdraw"
  );
  return (
    <EarnReviewDialogFrame
      title={title}
      name={name}
      focusKey={operation.id}
      fallbackValue={operation.id}
      onClose={onClose}
    >
      <EarnOperationReview
        operation={operation}
        position={position}
        onUpdated={onUpdated}
        onDone={onClose}
        onRecover={canAct ? onRecover : undefined}
        canAct={canAct}
        shareMint={shareMint}
        provider={provider}
      />
    </EarnReviewDialogFrame>
  );
}

/**
 * Recovery options, pressed in a movement's review: the withdrawal of All from the position
 * whose shares a provider request holds, prepared as the dialog opens, then its review. SDP
 * answers with the recovery beside any exit still open (`select_option`), and nothing moves
 * until the member picks one and submits it; a refusal says why and offers the exits still open.
 *
 * @param props.position - The position the shares return to.
 * @param props.fromOperationId - The movement whose review offered it, whose Activity row takes
 *   focus back when the dialog closes.
 * @param props.name - What it moves money in, as the review named it.
 * @param props.provider - The strategy's provider.
 * @param props.shareMint - The strategy's share mint, so the shares read as shares.
 * @returns The recovery dialog.
 */
export function EarnWithdrawalRecoveryModal({
  position,
  fromOperationId,
  name,
  provider,
  shareMint,
  onClose,
  onUpdated,
}: {
  position: EarnVaultPosition;
  fromOperationId: string;
  name: string | undefined;
  provider: string | undefined;
  shareMint: string | undefined;
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
}) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const preparation = usePreparedOperation(onUpdated);
  const { prepared, busy, failure, run, update } = preparation;
  const request = (route?: Parameters<typeof earnWithdrawalRecoveryRequest>[2]) =>
    earnWithdrawalRecoveryRequest(workspace?.selectedProjectId, position, route);
  useAutoPrepare(() => {
    const { fingerprint, intent } = request();
    return run(fingerprint, intent);
  });
  return (
    <EarnReviewDialogFrame
      title={t("DashboardEarn.core.withdraw")}
      name={name}
      focusKey={prepared?.id ?? `recover:${position.id}`}
      fallbackValue={fromOperationId}
      onClose={onClose}
    >
      {prepared ? (
        <EarnOperationReview
          operation={prepared}
          position={position}
          onUpdated={update}
          onDone={onClose}
          canAct
          shareMint={shareMint}
          provider={provider}
        />
      ) : (
        <div className="mt-5 space-y-4" aria-live="polite">
          {busy ? <EarnOperationPending reason={t("DashboardEarn.core.preparing")} live /> : null}
          {failure ? <Callout variant="danger">{failure.message}</Callout> : null}
          {failure?.openRoutes ? (
            <EarnWithdrawalOpenRoutes
              routes={failure.openRoutes}
              busy={busy}
              onChoose={(route) => {
                const { fingerprint, intent } = request(route);
                void run(fingerprint, intent);
              }}
            />
          ) : null}
          <div className="flex justify-end pt-4">
            <Button variant="secondary" onClick={onClose}>
              {t("DashboardEarn.core.close")}
            </Button>
          </div>
        </div>
      )}
    </EarnReviewDialogFrame>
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

/** The same review and signing UI resumes an operation recovered after reload. */
export function EarnOperationReview({
  operation: initial,
  position,
  onUpdated,
  onDone,
  onRecover,
  canAct,
  shareMint,
  provider,
}: {
  operation: Operation;
  position?: EarnVaultPosition;
  onUpdated?: (operation: Operation) => void;
  /** Closes the dialog hosting this review. */
  onDone?: () => void;
  /** Offers Recovery options beside Close while accepted work waits (`EarnOperationReviewModal`). */
  onRecover?: () => void;
  /**
   * Whether the member may act on it. Only then does a custody review renew its terms while it
   * shows, and only then are its actions and route choices drawn.
   */
  canAct: boolean;
  /** The strategy's share mint, so amounts in it read as shares; unknown leaves mints as they are. */
  shareMint?: string;
  /** The strategy's provider, named by a deposit's consent line; unknown leaves it general. */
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
  const statusKey = `DashboardEarn.core.status.${operation.status}` as const;
  const statusTone = EARN_OPERATION_STATUS_TONE[operation.status];
  // A deposit about to be submitted states who runs the strategy and what the organization
  // confirms by depositing, right above the button that commits it.
  const consent =
    canAct &&
    operation.kind === "earn.deposit" &&
    operation.status === "prepared" &&
    operation.nextAction?.type === "submit";
  const actions = (submitBlocked: boolean) =>
    canAct ? (
      <EarnOperationActions
        operation={operation}
        busy={busy}
        expired={expired}
        renewalStage={review.renewalStage}
        submitBlocked={submitBlocked}
        onAction={review.act}
        onDone={onDone}
        onRecover={onRecover}
      />
    ) : (
      <EarnReviewClose onDone={onDone} />
    );
  return (
    <div className="mt-5 space-y-4" aria-live="polite">
      <p className="text-body font-medium text-primary">
        {statusTone ? <StatusText tone={statusTone}>{t(statusKey)}</StatusText> : t(statusKey)}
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
      <EarnOperationStatus operation={operation} expired={expired} />
      {operation.error ? <Callout variant="danger">{operation.error.message}</Callout> : null}
      {error ? <Callout variant="danger">{error}</Callout> : null}
      {readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
      {consent ? (
        <EarnDepositConsent provider={provider}>{actions}</EarnDepositConsent>
      ) : (
        actions(false)
      )}
    </div>
  );
}

/** A review the member can only read: Close, and nothing that acts on it. */
function EarnReviewClose({ onDone }: { onDone?: () => void }) {
  const t = useTranslations();
  if (!onDone) return null;
  return (
    <div className="flex justify-end pt-4">
      <Button variant="secondary" onClick={onDone}>
        {t("DashboardEarn.core.close")}
      </Button>
    </div>
  );
}

/**
 * The deposit's consent line (D8): who runs the strategy and what the organization confirms by
 * depositing, worded with Clerk's organization and the country its mainnet access request
 * recorded. While those read, the line holds its place and the deposit waits; a read that fails
 * says so in general words rather than blocking. Read once per organization.
 *
 * @param provider - The strategy's provider id; unknown says "The provider".
 * @returns The line and whether it has read.
 */
export function useEarnDepositConsentLine(provider: string | undefined) {
  const t = useTranslations();
  const consent = useEarnDepositConsent();
  const ready = consent.status === "ready";
  const text = t("DashboardEarn.core.consent", {
    provider:
      provider === undefined
        ? t("DashboardEarn.core.consentProviderFallback")
        : earnProviderLabel(provider),
    organization:
      (ready ? consent.organization : undefined) ??
      t("DashboardEarn.core.consentOrganizationFallback"),
    country:
      (ready ? consent.country : undefined) ?? t("DashboardEarn.core.consentCountryFallback"),
  });
  return { text, ready };
}

/**
 * The consent line, then the actions it governs, told to hold the deposit until the line reads.
 * Mounted only where the line shows, so no other review reads the country.
 *
 * @param props.provider - The strategy's provider id.
 * @param props.children - The actions, told whether to hold the deposit.
 */
function EarnDepositConsent({
  provider,
  children,
}: {
  provider: string | undefined;
  children: (submitBlocked: boolean) => ReactNode;
}) {
  const { text, ready } = useEarnDepositConsentLine(provider);
  return (
    <>
      <p
        className={cn("pt-2 text-meta text-pretty text-secondary", !ready && "invisible")}
        aria-hidden={ready ? undefined : true}
      >
        {text}
      </p>
      {children(!ready)}
    </>
  );
}

interface EarnOperationActionButtonProps {
  operation: Operation;
  busy: boolean;
  expired: boolean;
  renewalStage: EarnReviewRenewal["type"];
  /** Holds submission while something it depends on, such as the consent line, still reads. */
  submitBlocked: boolean;
  onAction: (action: "submit" | "cancel" | "refresh") => Promise<void>;
}

function EarnOperationActions({
  onDone,
  onRecover,
  ...actions
}: EarnOperationActionButtonProps & { onDone?: () => void; onRecover?: () => void }) {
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
  if (
    operation.status !== "prepared" &&
    !operation.canCancel &&
    operation.nextAction?.type !== "submit"
  ) {
    // Accepted work with nothing left to decide: the dialog can close while it carries on. A
    // provider request holding every share, or one that ended unpaid, can be recovered from here.
    return onDone ? (
      <div className="flex items-center justify-between gap-3 pt-4">
        <p className="text-meta text-secondary">{t("DashboardEarn.core.continuesInActivity")}</p>
        <div className="flex shrink-0 gap-3">
          {onRecover ? (
            <Button variant="secondary" onClick={onRecover}>
              {t("DashboardEarn.core.recoveryOptions")}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={onDone}>
            {t("DashboardEarn.core.close")}
          </Button>
        </div>
      </div>
    ) : null;
  }
  return <EarnOperationActionButtons {...actions} />;
}

function EarnOperationActionButtons({
  operation,
  busy,
  expired,
  renewalStage,
  submitBlocked,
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
          {t("DashboardEarn.core.cancel")}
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
          disabled={buttons.submitDisabled || submitBlocked}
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

/** Once settled, state only the result proven by this operation. */
function EarnSettlement({ operation }: { operation: Operation }) {
  const t = useTranslations();
  const locale = useLocale();
  const settlement = movementSettlement(operation);
  let label: MessageKey;
  let value: string | undefined;
  switch (settlement) {
    case null:
      return null;
    case "released":
      return <p className="text-body text-secondary">{t("DashboardEarn.outcome.releasedNote")}</p>;
    case "recoveryUnknown":
      label = "DashboardEarn.outcome.recoveryConfirmed";
      break;
    case "returned": {
      label = "DashboardEarn.core.returned";
      const shares = returnedShares(operation);
      if (shares !== undefined) value = formatShareAmount(shares, locale, t, "review");
      break;
    }
    case "earn.deposit":
    case "earn.withdraw": {
      label =
        settlement === "earn.deposit"
          ? "DashboardEarn.movementStatus.deposited"
          : "DashboardEarn.core.delivered";
      const amount = deliveredAmount(operation);
      if (amount) value = formatReviewTokenQuantity(amount, locale, "review");
      break;
    }
    default: {
      const exhaustive: never = settlement;
      throw new Error(`Unhandled settlement: ${String(exhaustive)}`);
    }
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
 * A withdrawal keeps its proceeds rows.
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
  const recovery = movementRecoveryRoute(operation);
  const requestedAmount = requestedOperationAmount(operation, shareMint, locale, t);
  return (
    <DetailList variant="summary">
      {recovery !== "release_current_redemption" ? (
        <DetailRow
          fit="figure"
          label={t(
            operation.terms.inputAmount
              ? "DashboardEarn.core.stepInput"
              : "DashboardEarn.core.requested"
          )}
        >
          {requestedAmount}
        </DetailRow>
      ) : null}
      <EarnSwapRow operation={operation} />
      <EarnWithdrawalRouteRow operation={operation} />
      {operation.nextAction?.type !== "select_option" &&
      recovery !== "release_current_redemption" ? (
        <EarnEstimateRow operation={operation} shareMint={shareMint} />
      ) : null}
      {!recovery ? <EarnOperationLimits operation={operation} shareMint={shareMint} /> : null}
      <EarnPayoutSwapRows operation={operation} shareMint={shareMint} />
      <EarnOperationCosts operation={operation} position={position} />
    </DetailList>
  );
}

/** Recovery returns held assets without quoting a minimum payout. */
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
}: {
  operation: Operation;
  position?: EarnVaultPosition;
}) {
  const t = useTranslations();
  const providerSetsFee = useProviderSetsFee(operation, position);
  if (operation.nextAction?.type === "select_option") return null;
  return (
    <>
      <EarnNetworkFee fees={operation.terms.fees} providerSetsFee={providerSetsFee} />
      {operation.status === "prepared" ? (
        <DetailRow label={t("DashboardEarn.core.accountRent")} fit="wrap">
          {t("DashboardEarn.core.accountRentSeparate")}
        </DetailRow>
      ) : null}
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
}: {
  fees: Operation["terms"]["fees"];
  providerSetsFee: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (fees === null && providerSetsFee) {
    return (
      <DetailRow label={t("DashboardEarn.core.networkFee")} fit="wrap">
        <span className="block">{t("DashboardEarn.core.providerSetsNetworkFee")}</span>
        <span className="block text-meta text-secondary">
          {t("DashboardEarn.core.walletPaysNetworkFee")}
        </span>
      </DetailRow>
    );
  }
  const networkFee = fees?.find(({ kind }) => networkFeePayerLabel(kind) !== undefined);
  const payer = networkFeePayerLabel(networkFee?.kind);
  if (networkFee !== undefined && payer !== undefined) {
    return (
      <DetailRow label={t("DashboardEarn.core.networkFee")} fit="figure">
        <span className="block tabular-nums">{formatFeeTokenQuantity(networkFee, locale)}</span>
        <span className="block text-meta text-secondary">{t(payer)}</span>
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
      const fingerprint = JSON.stringify([
        operation.id,
        action,
        operation.actionId,
        operation.version,
        optionId,
      ]);
      const key = durableKey(fingerprint);
      const updated = await sendOperationAction(operation, action, optionId, key);
      if (action !== "submit") operationKeys.release(fingerprint, key);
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
