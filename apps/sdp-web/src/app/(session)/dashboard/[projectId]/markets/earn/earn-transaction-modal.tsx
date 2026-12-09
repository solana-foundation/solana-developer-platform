"use client";

import {
  EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
  EARN_SWAP_MAX_SLIPPAGE_BPS,
  type EarnVaultPosition,
} from "@sdp/types/earn";
import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import {
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteOf,
} from "@sdp/types/earn-withdrawal-routes";
import {
  isSdpProgressOperationStatus,
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
  type OperationIntent,
  operationIntentSchema,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { SOL_DECIMALS } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { Select, SelectItem } from "@sdp/ui/select";
import { StatusText } from "@sdp/ui/status-text";
import Link from "next/link";
import { type FormEvent, type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { z } from "zod";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { DASHBOARD_SIDE_NAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { isEarnOperationTerminal, useEarnOperation } from "@/lib/earn-operations";
import { createIdempotencyKeyStore } from "@/lib/idempotency-key-store";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useStepFade } from "@/lib/use-step-fade";
import { useZodForm } from "@/lib/use-zod-form";
import { isPositiveDecimal } from "./earn-decimal";
import { earnDepositFundingMints } from "./earn-deposit-availability";
import {
  EARN_OPERATION_STATUS_TONE,
  formatIntentAmount,
  formatOperationAmount,
  formatProviderAmount,
  formatTokenQuantity,
  formatTokenValue,
  tokenSymbol,
} from "./earn-format";
import { useEarnFundingWallets, walletDisplayName } from "./earn-funding-wallets";
import { EARN_TRANSACTION_MODAL_FRAME, STRATEGY_DETAILS_MODAL_FRAME } from "./earn-modal";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { routesStillOpen } from "./earn-withdrawal-route-refusal";
import {
  EarnWithdrawalOpenRoutes,
  EarnWithdrawalRoutePicker,
  EarnWithdrawalRouteRow,
} from "./earn-withdrawal-routes";
import { StrategyDetailsTrigger } from "./strategy-details-disclosure";
import { StrategyDetailsContent } from "./strategy-details-modal";
import { hasStrategyDetails } from "./strategy-details-sections";
import { useEarnDepositEligibility } from "./use-earn-deposit-eligibility";
import { useStrategyDisclosure } from "./use-strategy-disclosure";

const operationKeys = createIdempotencyKeyStore("sdp:earn:core-actions:v1");

/** Renew a reviewed custody transaction while the user is still on Review. */
const REVIEW_REFRESH_MS = 25_000;
const DEFAULT_PREPARATION_SLIPPAGE_BPS = 50;

const WITHDRAWAL_UNITS = ["token", "shares"] as const;
const withdrawalUnitSchema = z.enum(WITHDRAWAL_UNITS);
type WithdrawalUnit = z.infer<typeof withdrawalUnitSchema>;

const POSITIVE_AMOUNT = "DashboardEarn.core.positiveAmount" satisfies MessageKey;
const INVALID_SLIPPAGE = "DashboardEarn.core.invalidSlippage" satisfies MessageKey;

/**
 * The details step as entered. A custom amount must be a positive decimal (All reads the
 * position instead), then slippage must be whole basis points within the API's cap, read as
 * `Number` reads the field. One message at a time, the amount's first.
 */
const preparationFormSchema = z
  .object({
    /** The deposit's funding wallet; null until chosen, meaning the first eligible one. */
    walletId: z.string().nullable(),
    /** The funding mint; null means the strategy's deposit mint. */
    mint: z.string().nullable(),
    amount: z.string(),
    withdrawAll: z.boolean(),
    withdrawUnit: withdrawalUnitSchema,
    slippage: z.string(),
  })
  .transform((values, ctx) => {
    if (!values.withdrawAll && !isPositiveDecimal(values.amount)) {
      ctx.addIssue({ code: "custom", path: ["amount"], message: POSITIVE_AMOUNT });
      return z.NEVER;
    }
    const slippageBps = Number(values.slippage);
    if (
      !Number.isInteger(slippageBps) ||
      slippageBps < 0 ||
      slippageBps > EARN_SWAP_MAX_SLIPPAGE_BPS
    ) {
      ctx.addIssue({ code: "custom", path: ["slippage"], message: INVALID_SLIPPAGE });
      return z.NEVER;
    }
    return { ...values, slippageBps };
  });

const preparationClaimSchema = z.strictObject({
  key: z.uuid(),
  intent: operationIntentSchema,
});

function restorePreparation(kept: string) {
  try {
    return preparationClaimSchema.parse(JSON.parse(kept));
  } catch {
    throw new Error(
      "The saved preparation is unavailable. Check activity before starting another request."
    );
  }
}

function durableKey(fingerprint: string, mint?: () => string): string {
  const claim = operationKeys.claim(fingerprint, mint);
  if (!claim.persisted)
    throw new Error(
      "Save access is required to safely retry this action. Enable browser storage and try again."
    );
  return claim.key;
}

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

type ActionProps = {
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
} & (
  | {
      kind: "deposit";
      /** A discovery row, whose capabilities carry the eligibility preflight flag. */
      strategy: EarnStrategyWithCapabilities;
    }
  | {
      kind: "withdraw";
      position: EarnVaultPosition;
      intermediate?: boolean;
      /** Opens with All selected: the API offers recovery routes only to an All withdrawal. */
      defaultWithdrawAll?: boolean;
    }
);

function withdrawalIntent(
  props: Extract<ActionProps, { kind: "withdraw" }>,
  amount: string,
  withdrawAll: boolean,
  unit: WithdrawalUnit,
  slippageBps: number,
  route: EarnWithdrawalExitRouteId | undefined
): OperationIntent {
  const intermediate = props.intermediate ? props.position.parIntermediate : undefined;
  const intent: Extract<OperationIntent, { kind: "earn.withdraw" }> = {
    kind: "earn.withdraw",
    positionId: props.position.id,
    amount: intermediate
      ? {
          kind: "intermediate",
          mint: intermediate.mint,
          value: withdrawAll ? intermediate.withdrawableAmount : amount,
        }
      : withdrawalQuantity(props.position.tokenMint, amount, withdrawAll, unit),
    slippageBps,
  };
  // SDP picks the route unless the user took another after the route it tried couldn't pay.
  if (route !== undefined) intent.route = route;
  return intent;
}

function withdrawalQuantity(
  tokenMint: string,
  amount: string,
  withdrawAll: boolean,
  unit: WithdrawalUnit
): Extract<OperationIntent, { kind: "earn.withdraw" }>["amount"] {
  if (withdrawAll) return { kind: "all" };
  switch (unit) {
    case "shares":
      return { kind: "shares", value: amount };
    case "token":
      return { kind: "token", mint: tokenMint, value: amount };
    default: {
      const unknownUnit: never = unit;
      throw new Error(`Unknown withdrawal unit: ${unknownUnit}`);
    }
  }
}

/** The mint a preparation spends: the chosen funding mint, or the position's exit mint. */
function preparationMint(
  props: ActionProps,
  fundingMints: readonly string[],
  chosenMint: string | null
): string | undefined {
  if (props.kind === "deposit") {
    if (chosenMint === null) return fundingMints[0];
    return fundingMints.includes(chosenMint) ? chosenMint : undefined;
  }
  return props.intermediate ? props.position.parIntermediate?.mint : props.position.tokenMint;
}

function useEarnPreparation(props: ActionProps) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const { wallets } = useEarnFundingWallets();
  const form = useZodForm(
    preparationFormSchema,
    {
      walletId: null,
      mint: null,
      amount: "",
      withdrawAll: props.kind === "withdraw" && props.defaultWithdrawAll === true,
      withdrawUnit: "token",
      slippage: String(DEFAULT_PREPARATION_SLIPPAGE_BPS),
    },
    (message) => {
      if (message === POSITIVE_AMOUNT) return t(POSITIVE_AMOUNT);
      if (message === INVALID_SLIPPAGE) return t(INVALID_SLIPPAGE);
      return message;
    }
  );
  const [prepared, setPrepared] = useState<Operation>();
  const [busy, setBusy] = useState(false);
  // Why preparing failed, with any exits still open for the user to take instead.
  const [failure, setFailure] = useState<{
    message: string;
    openRoutes: EarnWithdrawalExitRouteId[] | undefined;
  }>();
  const eligibleWallets = wallets?.filter((wallet) => wallet.isRuntimeExecutionAllowed) ?? [];
  const selectedWallet = form.values.walletId ?? eligibleWallets[0]?.id;
  const depositEligibility = useEarnDepositEligibility(
    props.kind === "deposit" && !prepared ? props.strategy : undefined,
    selectedWallet
  );
  const depositReviewAllowed = depositEligibility.reviewAllowed;
  const fundingMints = props.kind === "deposit" ? earnDepositFundingMints(props.strategy) : [];
  const depositMint = fundingMints[0];
  const tokenMint = preparationMint(props, fundingMints, form.values.mint);
  const swapOutputMint =
    tokenMint !== undefined && tokenMint !== depositMint ? depositMint : undefined;

  function chooseFundingMint(mint: string | null) {
    if (mint === null || !fundingMints.includes(mint)) return;
    const needsSwap = mint !== depositMint;
    if (needsSwap === (swapOutputMint !== undefined)) {
      form.setField("mint", mint);
      return;
    }
    form.setFields({
      mint,
      slippage: String(
        needsSwap ? EARN_SWAP_DEFAULT_SLIPPAGE_BPS : DEFAULT_PREPARATION_SLIPPAGE_BPS
      ),
    });
  }

  async function prepare(event: FormEvent) {
    event.preventDefault();
    await prepareRoute(undefined);
  }

  /** Prepare on SDP's route, or on the route the user took after SDP's pick was refused. */
  async function prepareRoute(route: EarnWithdrawalExitRouteId | undefined) {
    if (busy || !tokenMint || !depositReviewAllowed) return;
    setFailure(undefined);
    const parsed = form.validate();
    if (!parsed.ok) return;
    const { amount, withdrawAll, withdrawUnit, slippage, slippageBps } = parsed.data;
    let intent: OperationIntent;
    if (props.kind === "deposit") {
      if (!selectedWallet) return;
      intent = {
        kind: "earn.deposit",
        strategyId: props.strategy.id,
        source: { walletId: selectedWallet },
        amount: { mint: tokenMint, value: amount },
        slippageBps,
      };
    } else {
      intent = withdrawalIntent(props, amount, withdrawAll, withdrawUnit, slippageBps, route);
    }
    const fingerprint = JSON.stringify([
      workspace?.selectedProjectId,
      "prepare",
      props.kind,
      props.kind === "deposit" ? props.strategy.id : props.position.id,
      props.kind === "deposit" ? selectedWallet : props.position.custodyWalletId,
      tokenMint,
      props.kind === "withdraw" && props.intermediate === true,
      withdrawAll ? null : amount,
      withdrawAll,
      withdrawUnit,
      slippage,
      route ?? null,
    ]);
    setBusy(true);
    try {
      // Store the exact request with its key: All can depend on a live balance.
      const kept = durableKey(fingerprint, () =>
        JSON.stringify({ key: crypto.randomUUID(), intent })
      );
      const retained = restorePreparation(kept);
      if (props.kind === "deposit" && form.values.walletId === null && selectedWallet) {
        form.setField("walletId", selectedWallet);
      }
      let operation: Operation;
      if (retained.intent.kind === "earn.deposit") {
        const { kind: _, ...body } = retained.intent;
        operation = await earnDashboardClient.deposit(body, retained.key);
      } else {
        const { kind: _, ...body } = retained.intent;
        operation = await earnDashboardClient.withdraw(body, retained.key);
      }
      operationKeys.release(fingerprint, kept);
      setPrepared(operation);
      props.onUpdated?.(operation);
    } catch (caught) {
      setFailure({
        message: caught instanceof Error ? caught.message : t("DashboardEarn.core.actionFailed"),
        openRoutes: routesStillOpen(caught),
      });
    } finally {
      setBusy(false);
    }
  }

  return {
    form,
    eligibleWallets,
    // Read, and the project has none: nothing to choose, so the dialog says where to make one.
    noWallets: wallets?.length === 0,
    selectedWallet,
    depositEligibility,
    depositReviewAllowed,
    fundingMints,
    tokenMint,
    swapOutputMint,
    chooseFundingMint,
    prepared,
    setPrepared,
    busy,
    failure,
    prepare,
    prepareRoute,
  };
}

/** Preparation reviews terms; only the following explicit action can request wallet signing. */
export function EarnTransactionModal(props: ActionProps) {
  const t = useTranslations();
  const details = useStrategyDisclosure();
  const title =
    props.kind === "deposit" ? t("DashboardEarn.core.deposit") : t("DashboardEarn.core.withdraw");
  return (
    <Modal
      {...(details.isOpen ? STRATEGY_DETAILS_MODAL_FRAME : EARN_TRANSACTION_MODAL_FRAME)}
      isOpen
      ariaLabel={
        details.isOpen && props.kind === "deposit"
          ? t("DashboardMarkets.strategyDetails.title", { name: props.strategy.name })
          : title
      }
      onClose={details.isOpen ? details.close : props.onClose}
      closeLabel={details.isOpen ? t("DashboardMarkets.strategyDetails.backToDeposit") : undefined}
    >
      <EarnTransactionContent action={props} details={details} title={title} />
    </Modal>
  );
}

/**
 * A movement still under way, opened from its Activity row: the same review the action dialog
 * shows, kept current from the shared feed. Activity draws no review of its own.
 *
 * @param props.operation - The movement as the row read it.
 * @param props.name - What it moves money in, as the row names it.
 * @param props.shareMint - The strategy's share mint, so amounts in it read as shares.
 * @param props.reviewVisible - Renews a custody review while it shows; only for a member who can
 *   submit it.
 * @param props.onRecover - Reopens the position's exit while a provider request holds its
 *   shares (`recoverableWithdrawalPosition`); absent offers no recovery.
 * @returns The review dialog.
 */
export function EarnOperationReviewModal({
  operation,
  name,
  shareMint,
  reviewVisible,
  onClose,
  onRecover,
  onUpdated,
}: {
  operation: Operation;
  name: string | undefined;
  shareMint: string | undefined;
  reviewVisible: boolean;
  onClose: () => void;
  onRecover?: () => void;
  onUpdated?: (operation: Operation) => void;
}) {
  const t = useTranslations();
  const title = t(
    operation.kind === "earn.deposit" ? "DashboardEarn.core.deposit" : "DashboardEarn.core.withdraw"
  );
  const focusRef = useModalFocus({
    focusKey: operation.id,
    initialFocusSelector: "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-activity-row",
    fallbackValue: operation.id,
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
            operation={operation}
            onUpdated={onUpdated}
            onDone={onClose}
            onRecover={onRecover}
            foreground
            reviewVisible={reviewVisible}
            shareMint={shareMint}
          />
        </div>
      </div>
    </Modal>
  );
}

/** Keep the form and operation mounted while details replace the visible content. */
function EarnTransactionContent({
  action: props,
  details,
  title,
}: {
  action: ActionProps;
  details: ReturnType<typeof useStrategyDisclosure>;
  title: string;
}) {
  const t = useTranslations();
  const preparation = useEarnPreparation(props);
  // The review's own requests join the preparation's, so the details trigger also waits on them.
  const [reviewPending, setReviewPending] = useState(false);
  const { prepared, setPrepared } = preparation;
  const focusRef = useModalFocus({
    focusKey: details.isOpen ? "provider-details" : (prepared?.id ?? "details"),
    initialFocusSelector: details.isOpen ? "[data-details-heading]" : "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-strategy-id",
    fallbackValue: props.kind === "deposit" ? props.strategy.id : props.position.id,
  });
  const stepRef = useStepFade<HTMLDivElement>(actionStep(prepared));
  const viewRef = useStepFade<HTMLDivElement>(details.isOpen ? "info" : "action");
  const strategyName = props.kind === "deposit" ? props.strategy.name : props.position.label;
  // Only a deposit names a strategy, and only one that reports details offers them.
  const detailed =
    props.kind === "deposit" && hasStrategyDetails(props.strategy) ? props.strategy : undefined;

  return (
    <div ref={focusRef} className="flex min-h-0 flex-1 flex-col">
      <div ref={viewRef} className="flex min-h-0 flex-1 flex-col">
        <div className="p-6" hidden={details.isOpen} inert={details.isOpen}>
          <h2
            className="pr-8 text-subheading font-medium text-primary outline-none"
            data-modal-focus-target
            tabIndex={-1}
          >
            {title}
          </h2>
          <p className="mt-2 flex items-center text-body text-secondary">
            <span className="min-w-0 break-words">{strategyName}</span>
            {detailed ? (
              <StrategyDetailsTrigger
                detailsId={details.detailsId}
                name={strategyName}
                onOpen={details.open}
                disabled={preparation.busy || reviewPending}
              />
            ) : null}
          </p>
          <div ref={stepRef}>
            {prepared ? (
              <EarnOperationReview
                operation={prepared}
                onUpdated={(operation) => {
                  setPrepared(operation);
                  props.onUpdated?.(operation);
                }}
                onDone={props.onClose}
                onPendingChange={setReviewPending}
                foreground
                reviewVisible={!details.isOpen}
                shareMint={
                  props.kind === "deposit" ? props.strategy.shareMint : props.position.shareMint
                }
              />
            ) : (
              <EarnPreparationForm action={props} preparation={preparation} />
            )}
          </div>
        </div>
        {detailed ? (
          <div
            id={details.detailsId}
            hidden={!details.isOpen}
            inert={!details.isOpen}
            className={details.isOpen ? "flex min-h-0 flex-1 flex-col" : "hidden"}
          >
            <StrategyDetailsContent
              name={strategyName}
              action={
                <Button type="button" onClick={details.close}>
                  {t("DashboardMarkets.strategyDetails.backToDeposit")}
                </Button>
              }
            >
              <EarnStrategyDetails strategy={detailed} />
            </StrategyDetailsContent>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The dialog's step, so moving between them fades instead of snapping.
 *
 * @param operation - The operation the dialog holds, once prepared.
 * @returns The step on screen.
 */
function actionStep(operation: Operation | undefined): "details" | "review" | "progress" | "done" {
  if (!operation) return "details";
  if (isEarnOperationTerminal(operation)) return "done";
  return operation.status === "prepared" ? "review" : "progress";
}

/** The details step: what to move, then a review that prepares terms without signing. */
function EarnPreparationForm({
  action,
  preparation,
}: {
  action: ActionProps;
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const { form, selectedWallet, busy, failure, prepare, prepareRoute } = preparation;
  return (
    <form className="mt-5 space-y-4" onSubmit={prepare}>
      {action.kind === "deposit" ? (
        <EarnFundingSourceFields preparation={preparation} />
      ) : (
        <EarnWithdrawalQuantityFields
          position={action.position}
          intermediate={action.intermediate}
          preparation={preparation}
        />
      )}
      {!form.values.withdrawAll ? (
        <EarnTextField
          id="earn-core-amount"
          label={t("DashboardEarn.core.amount")}
          inputMode="decimal"
          autoComplete="off"
          value={form.values.amount}
          error={form.errors.amount}
          disabled={busy}
          onChange={(value) => form.setField("amount", value)}
          trailing={
            action.kind === "withdraw" && !action.intermediate ? (
              <EarnWithdrawalUnitSelect preparation={preparation} />
            ) : null
          }
        />
      ) : null}
      <EarnTextField
        id="earn-core-slippage"
        label={t("DashboardEarn.core.slippage")}
        inputMode="numeric"
        value={form.values.slippage}
        error={form.errors.slippage}
        disabled={busy}
        onChange={(value) => form.setField("slippage", value)}
      />
      <p className="text-caption text-secondary">{t("DashboardEarn.core.prepareNote")}</p>
      <EarnDepositEligibilityNotice
        preparation={preparation}
        strategy={action.kind === "deposit" ? action.strategy : undefined}
      />
      {failure ? <Callout variant="danger">{failure.message}</Callout> : null}
      {failure?.openRoutes ? (
        <EarnWithdrawalOpenRoutes
          routes={failure.openRoutes}
          busy={busy}
          onChoose={(route) => void prepareRoute(route)}
        />
      ) : null}
      <div className="flex justify-end gap-3 pt-4">
        <Button type="button" variant="secondary" onClick={action.onClose}>
          {t("DashboardEarn.core.close")}
        </Button>
        <Button
          type="submit"
          loading={busy}
          disabled={
            action.kind === "deposit" &&
            (!selectedWallet || !preparation.tokenMint || !preparation.depositReviewAllowed)
          }
        >
          {t("DashboardEarn.core.review")}
        </Button>
      </div>
    </form>
  );
}

function EarnDepositEligibilityNotice({
  preparation,
  strategy,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
  strategy: Extract<ActionProps, { kind: "deposit" }>["strategy"] | undefined;
}) {
  const t = useTranslations();
  const { status, refresh } = preparation.depositEligibility;
  // The issuer's own onboarding destination, published on the strategy's
  // capability row: the dashboard never names a gated provider itself.
  const onboarding = strategy?.capabilities.depositEligibilityOnboarding;
  let message: MessageKey;
  switch (status) {
    case "not_required":
    case "select_wallet":
    case "approved":
      return null;
    case "checking":
      message = "DashboardEarn.core.eligibilityChecking";
      break;
    case "unavailable":
      message = "DashboardEarn.core.eligibilityUnavailable";
      break;
    case "not_approved":
      message = "DashboardEarn.core.eligibilityNotApproved";
      break;
    default: {
      const exhaustive: never = status;
      throw new Error(`Unexpected deposit eligibility state: ${exhaustive}`);
    }
  }
  return (
    <Callout variant="info">
      <p role="status">{t(message)}</p>
      {status === "not_approved" && onboarding != null ? (
        <a
          className="mt-3 block underline"
          href={onboarding.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("DashboardEarn.core.eligibilityOnboarding", { issuer: onboarding.label })}
        </a>
      ) : null}
      {status !== "checking" ? (
        <Button
          type="button"
          variant="secondary"
          className="mt-3"
          disabled={preparation.busy}
          onClick={() => void refresh()}
        >
          {t("DashboardEarn.core.eligibilityRetry")}
        </Button>
      ) : null}
    </Callout>
  );
}

/**
 * A labelled text input whose validation message sits under it and describes it.
 *
 * @param props.trailing - A control that qualifies the value, such as its unit, set beside it.
 */
function EarnTextField({
  id,
  label,
  inputMode,
  autoComplete,
  value,
  error,
  disabled,
  onChange,
  trailing,
}: {
  id: string;
  label: string;
  inputMode: "decimal" | "numeric";
  autoComplete?: string;
  value: string;
  error: string | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
  trailing?: ReactNode;
}) {
  const errorId = `${id}-error`;
  const input = (
    <Input
      id={id}
      inputMode={inputMode}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      autoComplete={autoComplete}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
    />
  );
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {trailing ? (
        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">{input}</div>
          <div className="w-32 shrink-0">{trailing}</div>
        </div>
      ) : (
        input
      )}
      {error ? (
        <p id={errorId} className="text-meta text-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the position holds, then whether to take part of it or all of it. The figures are the
 * same live position read the holdings table shows, formatted the same way.
 */
function EarnWithdrawalQuantityFields({
  position,
  intermediate,
  preparation,
}: {
  position: EarnVaultPosition;
  intermediate?: boolean;
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { form, busy } = preparation;
  const pending = intermediate ? position.parIntermediate : undefined;
  return (
    <div className="space-y-4">
      <DetailList variant="summary">
        {pending ? (
          <DetailRow label={t("DashboardEarn.core.balance")} fit="figure">
            {formatTokenValue(pending.withdrawableAmount, pending.mint, locale)}
          </DetailRow>
        ) : (
          <>
            <DetailRow label={t("DashboardEarn.core.balance")} fit="figure">
              {formatTokenValue(position.tokenValue, position.tokenMint, locale)}
            </DetailRow>
            <DetailRow label={t("DashboardEarn.core.shares")} fit="figure">
              {formatProviderAmount(position.shares, locale)}
            </DetailRow>
          </>
        )}
      </DetailList>
      <SegmentedControl
        ariaLabel={t("DashboardEarn.core.withdrawalQuantity")}
        disabled={busy}
        options={[
          { value: "amount", label: t("DashboardEarn.core.customAmount") },
          { value: "all", label: t("DashboardEarn.core.withdrawAll") },
        ]}
        value={form.values.withdrawAll ? "all" : "amount"}
        onChange={(value) => form.setField("withdrawAll", value === "all")}
      />
    </div>
  );
}

/** The unit a custom withdrawal amount is read in: the deposit token or the vault's shares. */
function EarnWithdrawalUnitSelect({
  preparation,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const { form, tokenMint, busy } = preparation;
  return (
    <Select
      value={form.values.withdrawUnit}
      ariaLabel={t("DashboardEarn.core.amountUnit")}
      disabled={busy}
      onValueChange={(value) => {
        // Only the listed units can be chosen; anything else leaves the unit as it was.
        const unit = WITHDRAWAL_UNITS.find((candidate) => candidate === value);
        if (unit) form.setField("withdrawUnit", unit);
      }}
    >
      <SelectItem value="token">{tokenSymbol(tokenMint ?? "")}</SelectItem>
      <SelectItem value="shares">{t("DashboardEarn.core.shares")}</SelectItem>
    </Select>
  );
}

/** The same review and signing UI resumes an operation recovered after reload. */
export function EarnOperationReview({
  operation: initial,
  onUpdated,
  onDone,
  onRecover,
  onPendingChange,
  shareMint,
  foreground,
  reviewVisible,
}: {
  operation: Operation;
  onUpdated?: (operation: Operation) => void;
  /** Closes the dialog hosting this review. */
  onDone?: () => void;
  /** Offers Recovery options beside Close while accepted work waits (`EarnOperationReviewModal`). */
  onRecover?: () => void;
  /** Reports this review's requests, so the hosting dialog keeps its controls disabled while one runs. */
  onPendingChange?: (pending: boolean) => void;
  /** The strategy's share mint, so amounts in it read as shares; unknown leaves mints as they are. */
  shareMint?: string;
  /** Set by the dialog the viewer has open: its recent operation joins the shared one-second observation batch. */
  foreground?: boolean;
  /** Enables automatic renewal while the Review pane is visible. */
  reviewVisible?: boolean;
}) {
  const t = useTranslations();
  const {
    operation: observed,
    error: readError,
    refresh,
    update,
  } = useEarnOperation(initial.id, initial, onUpdated, foreground);
  const operation = observed ?? initial;
  const terminal = isEarnOperationTerminal(operation);
  const expired =
    operation.terms.expiresAt !== null && Date.parse(operation.terms.expiresAt) <= Date.now();

  const { busy, error, act } = useEarnOperationActions(
    operation,
    onUpdated,
    update,
    refresh,
    onPendingChange
  );

  const review = useEarnReviewRefresh(operation, reviewVisible === true, busy, act);

  // The Route row names the prepared route and a queue's terms, so its description shows only
  // when it says more than that name: a release's consent, or an older queue's label.
  const prepared = operation.kind === "earn.withdraw" ? preparedWithdrawalOption(operation) : null;
  const routeName =
    prepared === null ? undefined : (earnWithdrawalRouteOf(prepared)?.label ?? prepared.label);
  const description =
    operation.terms.description === routeName ? undefined : operation.terms.description;
  const statusKey = `DashboardEarn.core.status.${operation.status}` as const;
  const statusTone = EARN_OPERATION_STATUS_TONE[operation.status];
  return (
    <div className="mt-5 space-y-4" aria-live="polite">
      <p className="text-body font-medium text-primary">
        {statusTone ? <StatusText tone={statusTone}>{t(statusKey)}</StatusText> : t(statusKey)}
      </p>
      {description ? <p className="text-body text-secondary">{description}</p> : null}
      <EarnOperationTerms operation={operation} shareMint={shareMint} />
      {operation.status === "prepared" && operation.terms.swap ? (
        <p className="text-caption text-secondary">{t("DashboardEarn.core.swapRemainder")}</p>
      ) : null}
      <EarnWithdrawalRoutePicker
        operation={operation}
        busy={busy}
        shareMint={shareMint}
        onChoose={(optionId) => void act("refresh", optionId)}
      />
      <EarnOperationStatus operation={operation} expired={expired} terminal={terminal} />
      {operation.error ? <Callout variant="danger">{operation.error.message}</Callout> : null}
      {error ? <Callout variant="danger">{error}</Callout> : null}
      {readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
      <EarnOperationActions
        operation={operation}
        busy={busy}
        expired={expired}
        renewalStage={review.stage}
        onAction={review.act}
        onDone={onDone}
        onRecover={onRecover}
      />
    </div>
  );
}

type EarnReviewRenewal =
  | { type: "current" }
  | { type: "renewing"; actionId: string }
  | { type: "stale"; actionId: string };

interface EarnOperationActionButtonProps {
  operation: Operation;
  busy: boolean;
  expired: boolean;
  renewalStage: EarnReviewRenewal["type"];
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
    // provider request holding every share can still be recovered from here.
    return onDone ? (
      <div className="flex items-center justify-between gap-3 pt-4">
        <p className="text-caption text-secondary">{t("DashboardEarn.core.continuesInActivity")}</p>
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

function reviewButtonState(stage: EarnReviewRenewal["type"], busy: boolean, expired: boolean) {
  switch (stage) {
    case "current":
      return { offerRetry: false, submitDisabled: busy || expired, submitLoading: busy };
    case "renewing":
      return { offerRetry: false, submitDisabled: true, submitLoading: false };
    case "stale":
      return { offerRetry: !busy, submitDisabled: true, submitLoading: false };
    default: {
      const unhandled: never = stage;
      throw new Error(`Unknown Earn review renewal stage: ${unhandled}`);
    }
  }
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
          disabled={buttons.submitDisabled}
          onClick={() => void onAction("submit")}
        >
          {t("DashboardEarn.core.submit")}
        </Button>
      ) : null}
    </div>
  );
}

function EarnOperationTerms({
  operation,
  shareMint,
}: {
  operation: Operation;
  shareMint: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { swap } = operation.terms;
  const requestedAmount = requestedOperationAmount(operation, shareMint, locale, t);
  return (
    <DetailList variant="summary">
      <DetailRow
        label={t(
          operation.terms.inputAmount
            ? "DashboardEarn.core.stepInput"
            : "DashboardEarn.core.requested"
        )}
      >
        {requestedAmount}
      </DetailRow>
      {swap ? (
        <>
          <DetailRow label={t("DashboardEarn.core.quotedSwapOutput")} fit="figure">
            {formatReviewTokenQuantity(swap.quotedOutput, locale)}
          </DetailRow>
          <DetailRow label={t("DashboardEarn.core.vaultDepositAmount")} fit="figure">
            {formatReviewTokenQuantity(swap.depositAmount, locale)}
          </DetailRow>
        </>
      ) : null}
      <EarnWithdrawalRouteRow operation={operation} />
      {operation.terms.estimate ? (
        <DetailRow label={t("DashboardEarn.core.estimate")}>
          {formatOperationAmount(operation.terms.estimate, shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {operation.terms.minimum ? (
        <DetailRow label={t("DashboardEarn.core.minimum")}>
          {formatOperationAmount(operation.terms.minimum, shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {operation.nextAction?.type !== "select_option" ? (
        <>
          <EarnNetworkFee fees={operation.terms.fees} />
          {operation.status === "prepared" ? (
            <DetailRow label={t("DashboardEarn.core.accountRent")} fit="wrap">
              {t("DashboardEarn.core.accountRentSeparate")}
            </DetailRow>
          ) : null}
        </>
      ) : null}
    </DetailList>
  );
}

function EarnOperationStatus({
  operation,
  expired,
  terminal,
}: {
  operation: Operation;
  expired: boolean;
  terminal: boolean;
}) {
  const t = useTranslations();
  const nextAction = operation.nextAction;
  return (
    <>
      {nextAction?.type === "sign_in_provider" ? (
        <Callout variant="info">
          <p>{nextAction.instructions}</p>
          {nextAction.handoffUrl && new URL(nextAction.handoffUrl).protocol === "https:" ? (
            <a
              className="underline"
              href={nextAction.handoffUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("DashboardEarn.core.openProvider", { provider: nextAction.provider })}
            </a>
          ) : null}
        </Callout>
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
        <p className="text-caption text-secondary">{t("DashboardEarn.core.settlementNote")}</p>
      ) : null}
      {expired && !terminal ? (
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
function EarnOperationPending({ reason, live }: { reason: string; live: boolean }) {
  return (
    <p className="flex items-center justify-center gap-2.5 py-3 text-body text-secondary">
      <span aria-hidden="true" className="relative flex size-2 shrink-0">
        {live ? (
          <span className="absolute inset-0 rounded-full bg-info motion-safe:animate-[earn-pending-halo_2.4s_cubic-bezier(0,0,0.2,1)_infinite]" />
        ) : null}
        <span className="relative size-2 rounded-full bg-info" />
      </span>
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

function formatReviewTokenQuantity(
  amount: { mint: string; value: string },
  locale: string
): string {
  return formatTokenQuantity(amount.value, locale, tokenSymbol(amount.mint));
}

function requestedOperationAmount(
  operation: Operation,
  shareMint: string | undefined,
  locale: string,
  t: ReturnType<typeof useTranslations>
): string {
  const input = operation.terms.inputAmount;
  if (input) {
    return operation.terms.swap
      ? formatReviewTokenQuantity(input, locale)
      : formatOperationAmount(input, shareMint, locale, t);
  }
  return formatIntentAmount(operation.intent, locale, t);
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

function EarnNetworkFee({ fees }: { fees: Operation["terms"]["fees"] }) {
  const t = useTranslations();
  const locale = useLocale();
  const networkFee = fees?.find(({ kind }) => networkFeePayerLabel(kind) !== undefined);
  const payer = networkFeePayerLabel(networkFee?.kind);
  if (networkFee !== undefined && payer !== undefined) {
    return (
      <DetailRow label={t("DashboardEarn.core.networkFee")} fit="figure">
        <span className="block tabular-nums">
          {formatProviderAmount(
            networkFee.value,
            locale,
            tokenSymbol(networkFee.mint),
            SOL_DECIMALS
          )}
        </span>
        <span className="block text-caption text-secondary">{t(payer)}</span>
      </DetailRow>
    );
  }
  if (fees !== null && fees.length > 0) {
    return (
      <DetailRow label={t("DashboardEarn.core.fees")}>
        {fees.map((fee) => formatTokenValue(fee.value, fee.mint, locale)).join(", ")}
      </DetailRow>
    );
  }
  return (
    <DetailRow label={t("DashboardEarn.core.networkFee")}>
      {t("DashboardEarn.core.unknownFees")}
    </DetailRow>
  );
}

function EarnFundingSourceFields({
  preparation,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const {
    form,
    eligibleWallets,
    noWallets,
    selectedWallet,
    fundingMints,
    tokenMint,
    swapOutputMint,
    chooseFundingMint,
    busy,
  } = preparation;
  const swapNotice =
    tokenMint !== undefined && swapOutputMint !== undefined
      ? t("DashboardEarn.core.swapFundingNotice", {
          from: tokenSymbol(tokenMint),
          to: tokenSymbol(swapOutputMint),
        })
      : undefined;
  return (
    <>
      {noWallets ? (
        <EarnNoFundingWallets />
      ) : (
        <div className="space-y-2">
          <Label htmlFor="earn-funding-wallet">{t("DashboardEarn.core.wallet")}</Label>
          <Select
            id="earn-funding-wallet"
            value={selectedWallet}
            disabled={busy}
            onValueChange={(walletId) => form.setField("walletId", walletId)}
            placeholder={t("DashboardEarn.core.chooseWallet")}
          >
            {eligibleWallets.map((wallet) => (
              <SelectItem key={wallet.id} value={wallet.id}>
                {walletDisplayName(wallet, t("DashboardMarkets.treasury.unnamedWallet"))}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="earn-funding-token">{t("DashboardEarn.core.payWith")}</Label>
        <Select
          id="earn-funding-token"
          ariaDescribedBy={swapNotice === undefined ? undefined : "earn-funding-swap"}
          value={tokenMint ?? null}
          disabled={busy || fundingMints.length === 0}
          onValueChange={chooseFundingMint}
        >
          {fundingMints.map((mint) => (
            <SelectItem key={mint} value={mint}>
              {tokenSymbol(mint)}
            </SelectItem>
          ))}
        </Select>
        {swapNotice === undefined ? null : (
          <p id="earn-funding-swap" className="text-caption text-secondary">
            {swapNotice}
          </p>
        )}
      </div>
    </>
  );
}

/**
 * The wallet step of a project with no custody wallet: a deposit has nothing to spend from, so
 * it says so, and offers Create wallet to a member who may make one where custody runs.
 */
function EarnNoFundingWallets() {
  const t = useTranslations();
  const href = useProjectHref();
  const workspace = useOptionalDashboardWorkspace();
  const canCreateWallet =
    workspace?.flags.custody === true && workspace.dashboardAccess.capabilities.canManageCustody;
  return (
    <Callout title={t("DashboardMarkets.treasury.walletsEmptyTitle")} variant="info">
      <p>{t("DashboardMarkets.treasury.walletsEmptyDescription")}</p>
      {canCreateWallet ? (
        <Button asChild className="mt-3" size="sm" variant="outline">
          <Link href={href(`${DASHBOARD_SIDE_NAV_HREFS.wallets}/setup`)}>
            {t("DashboardCustody.createWallet")}
          </Link>
        </Button>
      ) : null}
    </Callout>
  );
}

/**
 * Keep a visible custody review current with one versioned refresh at a time.
 * An overdue click refreshes the terms and leaves submission to the next click.
 */
function useEarnReviewRefresh(
  operation: Operation,
  reviewVisible: boolean,
  busy: boolean,
  act: ReturnType<typeof useEarnOperationActions>["act"]
) {
  const { actionId, nextAction, status } = operation;
  const enabled = reviewVisible && status === "prepared" && nextAction?.type === "submit";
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
  operation: Operation,
  onUpdated: ((operation: Operation) => void) | undefined,
  update: (operation: Operation) => Promise<Operation | undefined>,
  refresh: () => Promise<Operation | undefined>,
  onPendingChange?: (pending: boolean) => void
) {
  const t = useTranslations();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ actionId: string; message: string }>();
  const pending = useRef(false);
  const latestOperation = useRef(operation);
  useEffect(() => {
    latestOperation.current = operation;
  }, [operation]);
  async function act(
    action: "submit" | "cancel" | "refresh",
    optionId?: string,
    background = false
  ) {
    if (pending.current) return;
    if (action === "cancel" && !operation.canCancel) return;
    pending.current = true;
    setBusy(true);
    onPendingChange?.(true);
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
      if (updated.version < latestOperation.current.version) return;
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
      onPendingChange?.(false);
    }
  }

  return {
    busy,
    error: failure?.actionId === operation.actionId ? failure.message : undefined,
    act,
  };
}
