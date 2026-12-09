"use client";

import {
  EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
  EARN_SWAP_MAX_SLIPPAGE_BPS,
  type EarnStrategy,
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
import { cn } from "@sdp/ui/cn";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { Select, SelectItem, SelectSeparator } from "@sdp/ui/select";
import { StatusText } from "@sdp/ui/status-text";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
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
import {
  earnDepositFundingMints,
  earnVaultDepositOnlyEnvironment,
} from "./earn-deposit-availability";
import {
  exceedsSpendable,
  fundingMintDecimals,
  walletFundingMints,
  walletSpendable,
} from "./earn-deposit-funding";
import {
  EARN_OPERATION_STATUS_TONE,
  earnProviderLabel,
  formatBasisPoints,
  formatIntentAmount,
  formatOperationAmount,
  formatProviderAmount,
  formatTokenQuantity,
  formatTokenValue,
  tokenSymbol,
} from "./earn-format";
import { useEarnFundingWallets, walletDisplayName } from "./earn-funding-wallets";
import { EARN_TRANSACTION_MODAL_FRAME } from "./earn-modal";
import {
  EARN_SLIPPAGE_PRESETS_BPS,
  EARN_SLIPPAGE_RANGE_BPS,
  type EarnSlippageChoice,
  earnSlippageBps,
  earnSlippageChoice,
} from "./earn-slippage";
import {
  EarnAmountField,
  EarnFormField,
  EarnSlippageField,
  EarnSummaryLabel,
} from "./earn-transaction-fields";
import { routesStillOpen } from "./earn-withdrawal-route-refusal";
import {
  EarnWithdrawalOpenRoutes,
  EarnWithdrawalRoutePicker,
  EarnWithdrawalRouteRow,
} from "./earn-withdrawal-routes";
import { useEarnDepositConsent } from "./use-earn-deposit-consent";
import { useEarnDepositEligibility } from "./use-earn-deposit-eligibility";

const operationKeys = createIdempotencyKeyStore("sdp:earn:core-actions:v1");

/** Renew a reviewed custody transaction while the user is still on Review. */
const REVIEW_REFRESH_MS = 25_000;
const DEFAULT_WITHDRAWAL_SLIPPAGE_BPS = 50;

const WITHDRAWAL_UNITS = ["token", "shares"] as const;
const withdrawalUnitSchema = z.enum(WITHDRAWAL_UNITS);
type WithdrawalUnit = z.infer<typeof withdrawalUnitSchema>;

const POSITIVE_AMOUNT = "DashboardEarn.core.positiveAmount" satisfies MessageKey;
const INVALID_SLIPPAGE = "DashboardEarn.core.invalidSlippage" satisfies MessageKey;

/** The From menu's actions, listed after the wallets; neither is a wallet id. */
const CREATE_WALLET_ACTION = "action:create-wallet";
const IMPORT_FIREBLOCKS_ACTION = "action:import-fireblocks";

const slippageChoiceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("preset"), bps: z.number() }),
  z.object({ kind: z.literal("custom"), text: z.string() }),
]);

/**
 * The details step as entered. A custom amount must be a positive decimal (All reads the
 * position instead). A withdrawal's slippage must then be whole basis points within the API's
 * cap, read as `Number` reads the field; a deposit's tolerance is its control's, checked as it
 * changes. One message at a time, the amount's first.
 *
 * @param kind - The dialog's direction.
 */
function preparationFormSchema(kind: ActionProps["kind"]) {
  return z
    .object({
      /** The deposit's funding wallet; null until chosen, meaning the first eligible one. */
      walletId: z.string().nullable(),
      /** The funding mint; null, or one the wallet cannot pay in, means the deposit mint. */
      mint: z.string().nullable(),
      amount: z.string(),
      withdrawAll: z.boolean(),
      withdrawUnit: withdrawalUnitSchema,
      /** A withdrawal's tolerance in basis points, as typed. */
      slippage: z.string(),
      /**
       * A deposit's tolerance as chosen, with whether it was chosen for a swap: it holds only
       * while the deposit funds the same way. Null takes the default for how it funds.
       */
      depositSlippage: z.object({ choice: slippageChoiceSchema, swap: z.boolean() }).nullable(),
    })
    .transform((values, ctx) => {
      if (!values.withdrawAll && !isPositiveDecimal(values.amount)) {
        ctx.addIssue({ code: "custom", path: ["amount"], message: POSITIVE_AMOUNT });
        return z.NEVER;
      }
      if (kind === "deposit") return { ...values, slippageBps: undefined };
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
}

/**
 * The tolerance a deposit opens on: Jupiter's default for a swap, else the strategy's own
 * default. Undefined when the strategy's builder takes no tolerance and nothing is swapped, so
 * the dialog asks for none and the intent carries none.
 *
 * @param strategy - The strategy deposited into.
 * @param swap - Whether the deposit funds through a swap.
 * @returns The default tolerance in basis points, when one applies.
 */
function defaultDepositSlippageBps(
  strategy: Pick<EarnStrategy, "depositSlippage">,
  swap: boolean
): number | undefined {
  return swap ? EARN_SWAP_DEFAULT_SLIPPAGE_BPS : strategy.depositSlippage?.defaultToleranceBps;
}

/**
 * The tolerance a deposit sends. A choice holds only while the deposit funds the way it was
 * chosen for, so one made for a swap never carries over to a direct deposit, whichever change
 * (token, wallet, a balance read) switched it; otherwise the default for how it funds applies.
 *
 * @param props - The dialog's direction and subject; a withdrawal takes its tolerance as typed.
 * @param chosen - The tolerance as chosen, with whether it was chosen for a swap.
 * @param swap - Whether the deposit funds through a swap.
 * @returns The choice the control shows and the basis points sent, both undefined when none
 *   applies, and whether the choice is outside the API's range, which blocks Review.
 */
function depositSlippageOf(
  props: ActionProps,
  chosen: { choice: EarnSlippageChoice; swap: boolean } | null,
  swap: boolean
): { choice: EarnSlippageChoice | undefined; bps: number | undefined; invalid: boolean } {
  let choice: EarnSlippageChoice | undefined;
  if (chosen !== null && chosen.swap === swap) {
    choice = chosen.choice;
  } else if (props.kind === "deposit") {
    const defaultBps = defaultDepositSlippageBps(props.strategy, swap);
    if (defaultBps !== undefined) {
      choice = earnSlippageChoice(defaultBps, EARN_SLIPPAGE_PRESETS_BPS);
    }
  }
  if (choice === undefined) return { choice, bps: undefined, invalid: false };
  const bps = earnSlippageBps(choice, EARN_SLIPPAGE_RANGE_BPS);
  return { choice, bps, invalid: bps === undefined };
}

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
      /**
       * Lists Import wallets from Fireblocks under From: the server's answer to whether the
       * Fireblocks connection page opens for this member (`custodyConnectionPageGate`).
       */
      canImportFireblocks?: boolean;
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

/**
 * What a preparation's retry key is claimed under: every input that shapes the request, so a
 * retry of the same request reuses its key and any change claims a new one.
 *
 * @param projectId - The project the request runs in.
 * @param props - The dialog's direction and subject.
 * @param request - The request's inputs. `slippage` is a deposit's tolerance in basis points
 *   (undefined when it sends none) or a withdrawal's as typed.
 * @returns The fingerprint.
 */
function preparationFingerprint(
  projectId: string | undefined,
  props: ActionProps,
  request: {
    wallet: string | undefined;
    tokenMint: string;
    amount: string;
    withdrawAll: boolean;
    withdrawUnit: WithdrawalUnit;
    slippage: number | string | undefined;
    route: EarnWithdrawalExitRouteId | undefined;
  }
): string {
  const deposit = props.kind === "deposit";
  return JSON.stringify([
    projectId,
    "prepare",
    props.kind,
    deposit ? props.strategy.id : props.position.id,
    deposit ? request.wallet : props.position.custodyWalletId,
    request.tokenMint,
    !deposit && props.intermediate === true,
    request.withdrawAll ? null : request.amount,
    request.withdrawAll,
    request.withdrawUnit,
    // The tolerance sent, never how it was entered: the 0.5% preset and a custom "0.5" are one
    // request and claim one key.
    request.slippage === undefined ? null : String(request.slippage),
    request.route ?? null,
  ]);
}

/**
 * The mint a preparation spends: for a deposit, the chosen token while the wallet can pay in it,
 * else the deposit mint; for a withdrawal, the position's exit mint.
 */
function preparationMint(
  props: ActionProps,
  payableMints: readonly string[],
  chosenMint: string | null
): string | undefined {
  if (props.kind === "deposit") {
    return chosenMint !== null && payableMints.includes(chosenMint) ? chosenMint : payableMints[0];
  }
  return props.intermediate ? props.position.parIntermediate?.mint : props.position.tokenMint;
}

function useEarnPreparation(props: ActionProps) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const { wallets } = useEarnFundingWallets();
  const schema = useMemo(() => preparationFormSchema(props.kind), [props.kind]);
  const form = useZodForm(
    schema,
    {
      walletId: null,
      mint: null,
      amount: "",
      withdrawAll: props.kind === "withdraw" && props.defaultWithdrawAll === true,
      withdrawUnit: "token",
      slippage: String(DEFAULT_WITHDRAWAL_SLIPPAGE_BPS),
      depositSlippage: null,
    },
    (message) => {
      if (message === POSITIVE_AMOUNT) return t(POSITIVE_AMOUNT);
      if (message === INVALID_SLIPPAGE) return t(INVALID_SLIPPAGE);
      return message;
    }
  );
  const [prepared, setPrepared] = useState<Operation>();
  const [busy, setBusy] = useState(false);
  const [slippageOpen, setSlippageOpen] = useState(false);
  // Why preparing failed, with any exits still open for the user to take instead.
  const [failure, setFailure] = useState<{
    message: string;
    openRoutes: EarnWithdrawalExitRouteId[] | undefined;
  }>();
  const eligibleWallets = wallets?.filter((wallet) => wallet.isRuntimeExecutionAllowed) ?? [];
  const selectedWallet = form.values.walletId ?? eligibleWallets[0]?.id;
  const selectedWalletRow = eligibleWallets.find(({ id }) => id === selectedWallet);
  const depositEligibility = useEarnDepositEligibility(
    props.kind === "deposit" && !prepared ? props.strategy : undefined,
    selectedWallet
  );
  const depositReviewAllowed = depositEligibility.reviewAllowed;
  const fundingMints = props.kind === "deposit" ? earnDepositFundingMints(props.strategy) : [];
  const depositMint = fundingMints[0];
  const payableMints = walletFundingMints(fundingMints, selectedWalletRow);
  const tokenMint = preparationMint(props, payableMints, form.values.mint);
  const swapOutputMint =
    tokenMint !== undefined && tokenMint !== depositMint ? depositMint : undefined;
  const swap = swapOutputMint !== undefined;
  const {
    choice: depositSlippage,
    bps: depositSlippageBps,
    invalid: slippageInvalid,
  } = depositSlippageOf(props, form.values.depositSlippage, swap);

  // What the chosen wallet holds of the chosen token, from the read the hint shows.
  const spendable =
    props.kind === "deposit" && tokenMint !== undefined
      ? walletSpendable(selectedWalletRow, tokenMint)
      : undefined;
  const overBalance = exceedsSpendable(form.values.amount, spendable);
  const depositBlocked = overBalance || slippageInvalid;

  function chooseFundingMint(mint: string | null) {
    if (mint === null || !payableMints.includes(mint)) return;
    form.setField("mint", mint);
  }

  function chooseDepositSlippage(choice: EarnSlippageChoice) {
    form.setField("depositSlippage", { choice, swap });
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
      if (!selectedWallet || depositBlocked) return;
      intent = {
        kind: "earn.deposit",
        strategyId: props.strategy.id,
        source: { walletId: selectedWallet },
        amount: { mint: tokenMint, value: amount },
        ...(depositSlippageBps === undefined ? {} : { slippageBps: depositSlippageBps }),
      };
    } else {
      // The withdrawal schema always reads its tolerance; this only narrows the type.
      if (slippageBps === undefined) return;
      intent = withdrawalIntent(props, amount, withdrawAll, withdrawUnit, slippageBps, route);
    }
    const fingerprint = preparationFingerprint(workspace?.selectedProjectId, props, {
      wallet: selectedWallet,
      tokenMint,
      amount,
      withdrawAll,
      withdrawUnit,
      slippage: props.kind === "deposit" ? depositSlippageBps : slippage,
      route,
    });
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
    selectedWalletRow,
    depositEligibility,
    depositReviewAllowed,
    payableMints,
    tokenMint,
    swapOutputMint,
    chooseFundingMint,
    depositSlippage,
    chooseDepositSlippage,
    slippageOpen,
    setSlippageOpen,
    spendable,
    overBalance,
    depositBlocked,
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
  const title =
    props.kind === "deposit"
      ? t("DashboardEarn.core.depositInto", { name: props.strategy.name })
      : t("DashboardEarn.core.withdraw");
  return (
    <Modal {...EARN_TRANSACTION_MODAL_FRAME} isOpen ariaLabel={title} onClose={props.onClose}>
      <EarnTransactionContent action={props} title={title} />
    </Modal>
  );
}

/**
 * A movement still under way, opened from its Activity row: the same review the action dialog
 * shows, kept current from the shared feed. Activity draws no review of its own.
 *
 * @param props.operation - The movement as the row read it.
 * @param props.name - What it moves money in, as the row names it.
 * @param props.provider - The strategy's provider, which a deposit's consent line names.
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
  provider,
  shareMint,
  reviewVisible,
  onClose,
  onRecover,
  onUpdated,
}: {
  operation: Operation;
  name: string | undefined;
  provider?: string;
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
            strategy={{ name, provider }}
          />
        </div>
      </div>
    </Modal>
  );
}

/** The dialog's form, then its operation's review, under the title and strategy name. */
function EarnTransactionContent({ action: props, title }: { action: ActionProps; title: string }) {
  const preparation = useEarnPreparation(props);
  const { prepared, setPrepared } = preparation;
  const focusRef = useModalFocus({
    focusKey: prepared?.id ?? "details",
    initialFocusSelector: "[data-modal-focus-target]",
    fallbackAttribute: "data-earn-strategy-id",
    fallbackValue: props.kind === "deposit" ? props.strategy.id : props.position.id,
  });
  const stepRef = useStepFade<HTMLDivElement>(actionStep(prepared));

  return (
    <div ref={focusRef} className="flex min-h-0 flex-1 flex-col">
      <div className="p-6">
        <h2
          className="break-words pr-8 text-subheading font-medium text-primary outline-none"
          data-modal-focus-target
          tabIndex={-1}
        >
          {title}
        </h2>
        {/* A deposit's title names its strategy; a withdrawal names its holding here. */}
        {props.kind === "withdraw" ? (
          <p className="mt-2 text-body text-secondary">
            <span className="min-w-0 break-words">{props.position.label}</span>
          </p>
        ) : null}
        <div ref={stepRef}>
          {prepared ? (
            <EarnOperationReview
              operation={prepared}
              onUpdated={(operation) => {
                setPrepared(operation);
                props.onUpdated?.(operation);
              }}
              onDone={props.onClose}
              foreground
              reviewVisible
              shareMint={
                props.kind === "deposit" ? props.strategy.shareMint : props.position.shareMint
              }
              strategy={
                props.kind === "deposit"
                  ? { name: props.strategy.name, provider: props.strategy.provider }
                  : { name: props.position.label, provider: props.position.provider }
              }
            />
          ) : (
            <EarnPreparationForm action={props} preparation={preparation} />
          )}
        </div>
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
        <EarnDepositFields
          strategy={action.strategy}
          canImportFireblocks={action.canImportFireblocks === true}
          preparation={preparation}
        />
      ) : (
        <>
          <EarnWithdrawalQuantityFields
            position={action.position}
            intermediate={action.intermediate}
            preparation={preparation}
          />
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
                action.intermediate ? null : <EarnWithdrawalUnitSelect preparation={preparation} />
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
        </>
      )}
      <p className="text-meta text-secondary">{t("DashboardEarn.core.prepareNote")}</p>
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
            (!selectedWallet ||
              !preparation.tokenMint ||
              !preparation.depositReviewAllowed ||
              preparation.depositBlocked)
          }
        >
          {t("DashboardEarn.core.review")}
        </Button>
      </div>
    </form>
  );
}

/**
 * What a deposit takes before Review: where the money comes from, what it pays in and how much,
 * then the tolerance and who pays the network fee. A strategy no sandbox runs says so first,
 * since its first deposit is a real one.
 */
function EarnDepositFields({
  strategy,
  canImportFireblocks,
  preparation,
}: {
  strategy: EarnStrategyWithCapabilities;
  canImportFireblocks: boolean;
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const noRehearsal =
    workspace?.sdpEnvironment === "production" &&
    earnVaultDepositOnlyEnvironment(strategy.provider) === "production";
  return (
    <>
      {noRehearsal ? (
        <Callout title={t("DashboardEarn.core.noRehearsalTitle")} variant="info">
          {t("DashboardEarn.core.noRehearsal", { name: strategy.name })}
        </Callout>
      ) : null}
      <EarnFundingSourceFields
        preparation={preparation}
        canImportFireblocks={canImportFireblocks}
      />
      <EarnDepositAmountField preparation={preparation} />
      <EarnDepositSummary strategy={strategy} preparation={preparation} />
    </>
  );
}

/**
 * The deposit's amount in the token it pays with. Under it: what the wallet holds, why the
 * amount cannot go through, or that the balance did not read. More than the wallet holds blocks
 * Review; an unread balance blocks nothing, since the API checks what it builds.
 */
function EarnDepositAmountField({
  preparation,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { form, tokenMint, spendable, overBalance, selectedWalletRow, busy } = preparation;
  const symbol = tokenMint === undefined ? "" : tokenSymbol(tokenMint);
  const available =
    spendable === undefined ? undefined : formatTokenQuantity(spendable, locale, symbol);
  let hint: string | undefined;
  if (form.errors.amount !== undefined) {
    hint = form.errors.amount;
  } else if (available !== undefined) {
    hint = t(
      overBalance ? "DashboardEarn.core.amountOverBalance" : "DashboardEarn.core.amountAvailable",
      { amount: available }
    );
  } else if (selectedWalletRow !== undefined && tokenMint !== undefined) {
    hint = t("DashboardEarn.core.balanceUnread");
  }
  return (
    <EarnAmountField
      id="earn-core-amount"
      label={t("DashboardEarn.core.amount")}
      value={form.values.amount}
      unit={symbol}
      maxDecimals={
        tokenMint === undefined ? undefined : fundingMintDecimals(selectedWalletRow, tokenMint)
      }
      hint={hint}
      invalid={form.errors.amount !== undefined || overBalance}
      disabled={busy}
      onChange={(value) => form.setField("amount", value)}
      onMax={
        spendable !== undefined && isPositiveDecimal(spendable)
          ? () => form.setField("amount", spendable)
          : undefined
      }
    />
  );
}

/**
 * The deposit's terms known before Review: its slippage tolerance, where the strategy takes one,
 * and who pays the network fee. SDP pays only where the strategy says so (`feeSponsored`) and the
 * deposit swaps nothing: a swap-funded deposit is paid by the wallet.
 */
function EarnDepositSummary({
  strategy,
  preparation,
}: {
  strategy: EarnStrategyWithCapabilities;
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const {
    depositSlippage,
    chooseDepositSlippage,
    slippageOpen,
    setSlippageOpen,
    swapOutputMint,
    busy,
  } = preparation;
  const swap = swapOutputMint !== undefined;
  const provider = earnProviderLabel(strategy.provider);
  return (
    <div className="divide-y divide-border-default border-t border-border-default">
      {depositSlippage === undefined ? null : (
        <EarnSlippageField
          id="earn-deposit-slippage"
          label={t("DashboardEarn.core.slippageTolerance")}
          help={t(
            swap ? "DashboardEarn.core.slippageSwapHelp" : "DashboardEarn.core.slippageHelp",
            { provider }
          )}
          choice={depositSlippage}
          range={EARN_SLIPPAGE_RANGE_BPS}
          presets={EARN_SLIPPAGE_PRESETS_BPS}
          open={slippageOpen}
          onToggle={() => setSlippageOpen((open) => !open)}
          onChange={chooseDepositSlippage}
          disabled={busy}
        />
      )}
      <DetailList variant="summary">
        <DetailRow label={t("DashboardEarn.core.networkFee")} fit="wrap">
          {t(
            strategy.feeSponsored && !swap
              ? "DashboardEarn.core.sdpPaysNetworkFee"
              : "DashboardEarn.core.walletPaysNetworkFee"
          )}
        </DetailRow>
      </DetailList>
    </div>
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

/**
 * The terms' description, unless it only repeats the prepared route's name: the Route row names
 * the route and a queue's terms, so the description shows only when it says more, such as a
 * release's consent or an older queue's label.
 */
function reviewDescription(operation: Operation): string | undefined {
  const prepared = operation.kind === "earn.withdraw" ? preparedWithdrawalOption(operation) : null;
  const routeName =
    prepared === null ? undefined : (earnWithdrawalRouteOf(prepared)?.label ?? prepared.label);
  return operation.terms.description === routeName ? undefined : operation.terms.description;
}

/** The same review and signing UI resumes an operation recovered after reload. */
export function EarnOperationReview({
  operation: initial,
  onUpdated,
  onDone,
  onRecover,
  shareMint,
  strategy,
  foreground,
  reviewVisible,
}: {
  operation: Operation;
  onUpdated?: (operation: Operation) => void;
  /** Closes the dialog hosting this review. */
  onDone?: () => void;
  /** Offers Recovery options beside Close while accepted work waits (`EarnOperationReviewModal`). */
  onRecover?: () => void;
  /** The strategy's share mint, so amounts in it read as shares; unknown leaves mints as they are. */
  shareMint?: string;
  /**
   * What the money moves in: a deposit's Route row names it, and its consent line names the
   * provider. Unknown leaves both in general words.
   */
  strategy?: { name: string | undefined; provider: string | undefined };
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

  const { busy, error, act } = useEarnOperationActions(operation, onUpdated, update, refresh);

  const review = useEarnReviewRefresh(operation, reviewVisible === true, busy, act);

  const description = reviewDescription(operation);
  const statusKey = `DashboardEarn.core.status.${operation.status}` as const;
  const statusTone = EARN_OPERATION_STATUS_TONE[operation.status];
  // A deposit about to be submitted states who runs the strategy and what the organization
  // confirms by depositing, right above the button that commits it.
  const consent =
    operation.kind === "earn.deposit" &&
    operation.status === "prepared" &&
    operation.nextAction?.type === "submit";
  const actions = (submitBlocked: boolean) => (
    <EarnOperationActions
      operation={operation}
      busy={busy}
      expired={expired}
      renewalStage={review.stage}
      submitBlocked={submitBlocked}
      onAction={review.act}
      onDone={onDone}
      onRecover={onRecover}
    />
  );
  return (
    <div className="mt-5 space-y-4" aria-live="polite">
      <p className="text-body font-medium text-primary">
        {statusTone ? <StatusText tone={statusTone}>{t(statusKey)}</StatusText> : t(statusKey)}
      </p>
      {description ? <p className="text-body text-secondary">{description}</p> : null}
      <EarnOperationTerms
        operation={operation}
        shareMint={shareMint}
        strategyName={strategy?.name}
      />
      {operation.status === "prepared" && operation.terms.swap ? (
        <p className="text-meta text-secondary">{t("DashboardEarn.core.swapRemainder")}</p>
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
      {consent ? (
        <EarnDepositConsent provider={strategy?.provider}>{actions}</EarnDepositConsent>
      ) : (
        actions(false)
      )}
    </div>
  );
}

/**
 * The deposit's consent line (D8), then the actions it governs. The line waits for the
 * organization's name and country, holding its place and the deposit until both answer; a read
 * that fails says so in general words rather than blocking. Mounted only where the line shows,
 * so no other review reads the country.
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

type EarnReviewRenewal =
  | { type: "current" }
  | { type: "renewing"; actionId: string }
  | { type: "stale"; actionId: string };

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
    // provider request holding every share can still be recovered from here.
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
  submitBlocked,
  onAction,
}: EarnOperationActionButtonProps) {
  const t = useTranslations();
  const locale = useLocale();
  const nextAction = operation.nextAction;
  const buttons = reviewButtonState(renewalStage, busy, expired);
  const canRefresh =
    operation.status === "prepared" && (nextAction?.type === "refresh" || buttons.offerRetry);
  // A deposit's button names what it spends: the step's input once terms carry it, else the
  // amount asked for.
  const spends =
    operation.intent.kind === "earn.deposit"
      ? (operation.terms.inputAmount ?? operation.intent.amount)
      : undefined;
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
          {spends === undefined
            ? t("DashboardEarn.core.submit")
            : t("DashboardEarn.core.submitDeposit", {
                amount: formatReviewTokenQuantity(spends, locale),
              })}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The terms under review. A deposit reads as what it buys: its route when it swaps (the quoted
 * swap, then what enters the vault), the shares it gets, the tolerance it was prepared at and the
 * fewest shares it accepts. A withdrawal keeps its proceeds rows.
 *
 * @param props.strategyName - Names the vault in a swap's deposit step; unknown says less.
 */
function EarnOperationTerms({
  operation,
  shareMint,
  strategyName,
}: {
  operation: Operation;
  shareMint: string | undefined;
  strategyName: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const requestedAmount = requestedOperationAmount(operation, shareMint, locale, t);
  const deposit = operation.intent.kind === "earn.deposit" ? operation.intent : undefined;
  const tolerance =
    deposit?.slippageBps === undefined ? undefined : formatBasisPoints(deposit.slippageBps, locale);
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
      <EarnSwapRouteRow operation={operation} strategyName={strategyName} />
      <EarnWithdrawalRouteRow operation={operation} />
      {operation.terms.estimate ? (
        <DetailRow
          label={
            deposit ? (
              <EarnSummaryLabel
                label={t("DashboardEarn.core.youGet")}
                hint={t("DashboardEarn.core.youGetHelp")}
              />
            ) : (
              t("DashboardEarn.core.estimate")
            )
          }
        >
          {formatOperationAmount(operation.terms.estimate, shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {tolerance === undefined ? null : (
        <DetailRow label={t("DashboardEarn.core.slippageTolerance")} fit="figure">
          {tolerance}
        </DetailRow>
      )}
      {operation.terms.minimum ? (
        <DetailRow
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
          {formatOperationAmount(operation.terms.minimum, shareMint, locale, t)}
        </DetailRow>
      ) : null}
      <EarnOperationCosts operation={operation} />
    </DetailList>
  );
}

/**
 * A funding swap's Route row: the quoted swap, then what enters the vault. Nothing when the
 * deposit pays in the strategy's own token.
 *
 * @param props.strategyName - Names the vault in the deposit step; unknown says less.
 */
function EarnSwapRouteRow({
  operation,
  strategyName,
}: {
  operation: Operation;
  strategyName: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { swap, inputAmount } = operation.terms;
  if (!swap) return null;
  const asked = operation.intent.kind === "earn.deposit" ? operation.intent.amount : undefined;
  const depositAmount = formatReviewTokenQuantity(swap.depositAmount, locale);
  return (
    <DetailRow label={t("DashboardEarn.core.route")} fit="wrap">
      <ol className="space-y-1">
        <li>
          {t("DashboardEarn.core.routeSwap", {
            input: formatReviewTokenQuantity(inputAmount ?? asked ?? swap.quotedOutput, locale),
            output: formatReviewTokenQuantity(swap.quotedOutput, locale),
          })}
        </li>
        <li>
          {strategyName === undefined
            ? t("DashboardEarn.core.routeDepositUnnamed", { amount: depositAmount })
            : t("DashboardEarn.core.routeDeposit", { amount: depositAmount, name: strategyName })}
        </li>
      </ol>
    </DetailRow>
  );
}

/**
 * The network fee and who pays it, then, until submission, that account rent is charged on its
 * own. A route still to be chosen (`select_option`) shows neither.
 */
function EarnOperationCosts({ operation }: { operation: Operation }) {
  const t = useTranslations();
  if (operation.nextAction?.type === "select_option") return null;
  return (
    <>
      <EarnNetworkFee fees={operation.terms.fees} />
      {operation.status === "prepared" ? (
        <DetailRow label={t("DashboardEarn.core.accountRent")} fit="wrap">
          {t("DashboardEarn.core.accountRentSeparate")}
        </DetailRow>
      ) : null}
    </>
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
        <p className="text-meta text-secondary">{t("DashboardEarn.core.settlementNote")}</p>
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
        <span className="block text-meta text-secondary">{t(payer)}</span>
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

/**
 * Where a deposit's wallet comes from: Create a wallet for a member who may make one where
 * custody runs, and Import wallets from Fireblocks where the server says that page opens.
 *
 * @param canImportFireblocks - The server's answer for the Fireblocks connection page.
 * @returns Each action's address, or undefined where the member cannot take it.
 */
function useFundingWalletActions(canImportFireblocks: boolean) {
  const href = useProjectHref();
  const workspace = useOptionalDashboardWorkspace();
  const canCreateWallet =
    workspace?.flags.custody === true && workspace.dashboardAccess.capabilities.canManageCustody;
  return {
    createWallet: canCreateWallet ? href(`${DASHBOARD_SIDE_NAV_HREFS.wallets}/setup`) : undefined,
    importFireblocks: canImportFireblocks
      ? href("/dashboard/integrations/fireblocks/connections/new")
      : undefined,
  };
}

/**
 * From and Pay with. From lists the wallets that may sign, then where to get another. Pay with
 * lists the strategy's token, then each other stablecoin the wallet holds, which Jupiter swaps
 * in the same transaction; a sandbox, or a provider that cannot take a swap, offers only the
 * strategy's token.
 */
function EarnFundingSourceFields({
  preparation,
  canImportFireblocks,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
  canImportFireblocks: boolean;
}) {
  const walletActions = useFundingWalletActions(canImportFireblocks);
  return (
    <>
      {preparation.noWallets ? (
        <EarnNoFundingWallets walletActions={walletActions} />
      ) : (
        <EarnFundingWalletField preparation={preparation} walletActions={walletActions} />
      )}
      <EarnPayWithField preparation={preparation} />
    </>
  );
}

/** From: the wallets that may sign, then the actions that leave the dialog to get another. */
function EarnFundingWalletField({
  preparation: { form, eligibleWallets, selectedWallet, busy },
  walletActions,
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
  walletActions: ReturnType<typeof useFundingWalletActions>;
}) {
  const t = useTranslations();
  const router = useRouter();
  const unnamedWallet = t("DashboardMarkets.treasury.unnamedWallet");
  const hasActions =
    walletActions.createWallet !== undefined || walletActions.importFireblocks !== undefined;
  return (
    <EarnFormField id="earn-funding-wallet" label={t("DashboardEarn.core.from")}>
      <Select
        id="earn-funding-wallet"
        value={selectedWallet ?? null}
        disabled={busy}
        onValueChange={(value) => {
          // The actions leave the dialog for their page; the wallet stays as it was.
          if (value === CREATE_WALLET_ACTION && walletActions.createWallet) {
            router.push(walletActions.createWallet);
          } else if (value === IMPORT_FIREBLOCKS_ACTION && walletActions.importFireblocks) {
            router.push(walletActions.importFireblocks);
          } else if (value !== null) {
            form.setField("walletId", value);
          }
        }}
        placeholder={t("DashboardEarn.core.chooseWallet")}
      >
        {eligibleWallets.map((wallet) => (
          <SelectItem key={wallet.id} value={wallet.id}>
            {walletDisplayName(wallet, unnamedWallet)}
          </SelectItem>
        ))}
        {hasActions && eligibleWallets.length > 0 ? <SelectSeparator /> : null}
        {walletActions.createWallet ? (
          <SelectItem value={CREATE_WALLET_ACTION}>
            {t("DashboardEarn.core.createWallet")}
          </SelectItem>
        ) : null}
        {walletActions.importFireblocks ? (
          <SelectItem value={IMPORT_FIREBLOCKS_ACTION}>
            {t("DashboardEarn.core.importFireblocks")}
          </SelectItem>
        ) : null}
      </Select>
    </EarnFormField>
  );
}

/** Pay with: the tokens the chosen wallet can pay in, naming the swap when one is chosen. */
function EarnPayWithField({
  preparation: {
    selectedWalletRow,
    payableMints,
    tokenMint,
    swapOutputMint,
    chooseFundingMint,
    busy,
  },
}: {
  preparation: ReturnType<typeof useEarnPreparation>;
}) {
  const t = useTranslations();
  const swapNotice =
    tokenMint !== undefined && swapOutputMint !== undefined
      ? t("DashboardEarn.core.swapFundingNotice", {
          from: tokenSymbol(tokenMint),
          to: tokenSymbol(swapOutputMint),
        })
      : undefined;
  const depositMint = payableMints[0];
  const payWithHelp =
    payableMints.length > 1 && selectedWalletRow !== undefined && depositMint !== undefined
      ? t("DashboardEarn.core.payWithHelp", {
          wallet: walletDisplayName(
            selectedWalletRow,
            t("DashboardMarkets.treasury.unnamedWallet")
          ),
          symbol: tokenSymbol(depositMint),
        })
      : undefined;
  return (
    <EarnFormField
      id="earn-funding-token"
      label={t("DashboardEarn.core.payWith")}
      help={payWithHelp}
      hint={swapNotice}
      hintId="earn-funding-swap"
    >
      <Select
        id="earn-funding-token"
        ariaDescribedBy={swapNotice === undefined ? undefined : "earn-funding-swap"}
        value={tokenMint ?? null}
        disabled={busy || payableMints.length === 0}
        onValueChange={chooseFundingMint}
      >
        {payableMints.map((mint) => (
          <SelectItem key={mint} value={mint}>
            {tokenSymbol(mint)}
          </SelectItem>
        ))}
      </Select>
    </EarnFormField>
  );
}

/**
 * The wallet step of a project with no custody wallet: a deposit has nothing to spend from, so
 * it says so, and offers the ways to get one the member may take.
 */
function EarnNoFundingWallets({
  walletActions,
}: {
  walletActions: ReturnType<typeof useFundingWalletActions>;
}) {
  const t = useTranslations();
  return (
    <Callout title={t("DashboardMarkets.treasury.walletsEmptyTitle")} variant="info">
      <p>{t("DashboardMarkets.treasury.walletsEmptyDescription")}</p>
      {walletActions.createWallet || walletActions.importFireblocks ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {walletActions.createWallet ? (
            <Button asChild size="sm" variant="outline">
              <Link href={walletActions.createWallet}>{t("DashboardCustody.createWallet")}</Link>
            </Button>
          ) : null}
          {walletActions.importFireblocks ? (
            <Button asChild size="sm" variant="outline">
              <Link href={walletActions.importFireblocks}>
                {t("DashboardEarn.core.importFireblocks")}
              </Link>
            </Button>
          ) : null}
        </div>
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
  refresh: () => Promise<Operation | undefined>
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
    }
  }

  return {
    busy,
    error: failure?.actionId === operation.actionId ? failure.message : undefined,
    act,
  };
}
