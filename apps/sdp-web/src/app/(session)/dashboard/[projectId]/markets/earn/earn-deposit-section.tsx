"use client";

import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import {
  isEarnDepositEligibilityRetryAllowed,
  isEarnDepositOnboardingOffered,
} from "@sdp/types/earn-deposit-eligibility";
import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { DetailRow } from "@sdp/ui/detail-list";
import { Select, SelectItem, SelectSeparator } from "@sdp/ui/select";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, type Ref, useId, useState } from "react";
import { z } from "zod";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { DASHBOARD_SIDE_NAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useZodForm } from "@/lib/use-zod-form";
import { EarnActionSection } from "./earn-action-section";
import { isPositiveDecimal } from "./earn-decimal";
import {
  earnDepositFundingMints,
  earnVaultDepositOnlyEnvironment,
} from "./earn-deposit-availability";
import {
  depositPayment,
  exceedsSpendable,
  fundingMintDecimals,
  walletSpendable,
} from "./earn-deposit-funding";
import {
  depositSlippageOf,
  type EarnDepositSlippageChoice,
  earnDepositRequest,
  earnDepositSlippageChoiceSchema,
} from "./earn-deposit-request";
import {
  earnProviderLabel,
  earnStrategyLiquidityLabel,
  formatBasisPoints,
  formatReviewAmount,
  formatReviewTokenQuantity,
  formatTokenQuantity,
  tokenSymbol,
} from "./earn-format";
import {
  type EarnFundingWallet,
  useEarnFundingWallets,
  walletDisplayName,
} from "./earn-funding-wallets";
import {
  EarnOperationCosts,
  EarnSwapRouteRow,
  useEarnDepositConsentLine,
} from "./earn-operation-review";
import { EarnProviderOnboardingLink } from "./earn-provider-onboarding-link";
import { earnDepositOutcome } from "./earn-section-outcome";
import { EARN_SLIPPAGE_PRESETS_BPS, EARN_SLIPPAGE_RANGE_BPS } from "./earn-slippage";
import {
  EarnAmountField,
  EarnFormField,
  EarnSlippageControl,
  EarnSummaryLabel,
} from "./earn-transaction-fields";
import {
  EarnSectionActions,
  type EarnSectionOperation,
  EarnSectionResult,
  EarnSectionStatus,
  useEarnSectionOperation,
} from "./earn-transaction-section";
import { useEarnDepositEligibility } from "./use-earn-deposit-eligibility";

/** The From menu's actions, listed after the wallets; neither is a wallet id. */
const CREATE_WALLET_ACTION = "action:create-wallet";
const IMPORT_FIREBLOCKS_ACTION = "action:import-fireblocks";

/**
 * A deposit drawn in place on its strategy's page: where the money comes from, what it pays in
 * and how much, beside what that comes to; Review prepares the terms in place, and only Deposit,
 * a press of its own, submits them. The consent line sits above it from the start. Once
 * submitted, the outcome takes the form's place: Depositing, then Deposit confirmed.
 *
 * @param props.strategy - A discovery row, whose capabilities carry the eligibility gate.
 * @param props.canImportFireblocks - Lists Import wallets from Fireblocks under From: the server's
 *   answer to whether the Fireblocks connection page opens for this member.
 * @param props.headingRef - The section's heading, which takes focus as it opens.
 * @param props.onClose - Closes the section; a preparation left on review moves nothing.
 * @param props.onUpdated - Takes each operation prepared or observed.
 * @param props.onPendingChange - Told while a request is in flight, so the page holds the
 *   controls that open or close sections.
 */
export function EarnDepositSection({
  strategy,
  canImportFireblocks,
  headingRef,
  onClose,
  onUpdated,
  onPendingChange,
}: {
  strategy: EarnStrategyWithCapabilities;
  canImportFireblocks: boolean;
  headingRef?: Ref<HTMLHeadingElement>;
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const section = useEarnSectionOperation(onUpdated, undefined, onPendingChange);
  const form = useEarnDepositForm(strategy, section);
  const consent = useEarnDepositConsentLine(strategy.provider);
  const { operation, step } = section;
  // The step's input once terms carry it, else the amount asked for.
  const spends =
    operation?.intent.kind === "earn.deposit"
      ? (operation.terms.inputAmount ?? operation.intent.amount)
      : undefined;
  const asking = step === "details" || step === "review";
  const outcome =
    section.submitted && operation !== undefined
      ? earnDepositOutcome(operation, {
          strategy: strategy.name,
          provider: strategy.provider,
          wallet: walletDisplayName(
            form.selectedWalletRow,
            t("DashboardMarkets.treasury.unnamedWallet")
          ),
          locale,
          t,
        })
      : undefined;
  return (
    <form noValidate onSubmit={form.prepare}>
      <EarnActionSection
        actions={
          <EarnSectionActions
            onClose={onClose}
            outcome={outcome}
            reviewBlocked={form.reviewBlocked}
            section={section}
            submitBlocked={!consent.ready}
            submitLabel={
              spends === undefined
                ? t("DashboardEarn.core.deposit")
                : t("DashboardEarn.core.submitDeposit", {
                    amount: formatReviewTokenQuantity(spends, locale),
                  })
            }
          />
        }
        fields={
          <EarnDepositFields
            canImportFireblocks={canImportFireblocks}
            form={form}
            strategy={strategy}
          />
        }
        headingRef={headingRef}
        kind="deposit"
        note={depositNote(section, t)}
        outcome={
          outcome === undefined ? undefined : (
            <EarnSectionResult outcome={outcome} section={section} />
          )
        }
        slot={
          <>
            {asking ? <EarnDepositEligibilityNotice form={form} strategy={strategy} /> : null}
            {section.failure ? <Callout variant="danger">{section.failure.message}</Callout> : null}
            <EarnSectionStatus section={section} />
          </>
        }
        summary={<EarnDepositSummary form={form} section={section} strategy={strategy} />}
        terms={
          // Who runs the strategy and what the organization confirms by depositing, above the
          // button that commits it. While it reads it holds its place, and Deposit waits.
          asking ? (
            <span
              aria-hidden={consent.ready ? undefined : true}
              className={cn(!consent.ready && "invisible")}
            >
              {consent.text}
            </span>
          ) : undefined
        }
        title={t("DashboardEarn.core.depositInto", { name: strategy.name })}
      />
    </form>
  );
}

/** The line under the actions under review: a swap and its deposit are one transaction. */
function depositNote(section: EarnSectionOperation, t: ReturnType<typeof useTranslations>) {
  if (section.step === "review" && section.operation?.terms.swap) {
    return t("DashboardEarn.core.swapRemainder");
  }
  return undefined;
}

const POSITIVE_AMOUNT = "DashboardEarn.core.positiveAmount" satisfies MessageKey;

/**
 * The deposit's details step as entered. The amount must be a positive decimal; the tolerance
 * is its control's, checked as it changes.
 */
const depositFormSchema = z
  .object({
    /** The funding wallet; null until chosen, meaning the first eligible one. */
    walletId: z.string().nullable(),
    /** The token it pays with; null, or one the wallet cannot pay in, means the deposit mint. */
    mint: z.string().nullable(),
    amount: z.string(),
    /** The token the amount was entered in; null until one is. */
    amountMint: z.string().nullable(),
    /** The tolerance as chosen; null takes the default for how the deposit funds. */
    slippage: earnDepositSlippageChoiceSchema.nullable(),
  })
  .superRefine((values, ctx) => {
    if (!isPositiveDecimal(values.amount)) {
      ctx.addIssue({ code: "custom", path: ["amount"], message: POSITIVE_AMOUNT });
    }
  });

type DepositFormValues = z.input<typeof depositFormSchema>;

/**
 * The wallets From lists and the one chosen: the first eligible one until a member picks. While
 * the section holds a request, its wallet stays listed as last read, as a withdrawal's position
 * does, so a read that drops it never settles From on another wallet, which would let the terms
 * go with nobody choosing.
 *
 * @param wallets - The project's custody wallets, undefined until they read.
 * @param walletId - The wallet picked, null until one is.
 * @param held - Whether the section holds a request (`inputsHeld`).
 */
function useDepositWallet(
  wallets: readonly EarnFundingWallet[] | undefined,
  walletId: string | null,
  held: boolean
) {
  const eligible = wallets?.filter((wallet) => wallet.isRuntimeExecutionAllowed) ?? [];
  const selectedWallet = walletId ?? eligible[0]?.id;
  const fresh = eligible.find(({ id }) => id === selectedWallet);
  const [kept, setKept] = useState(fresh);
  // The newest read of the chosen wallet, kept from render to render.
  if (fresh !== undefined && fresh !== kept) setKept(fresh);
  const selectedWalletRow = fresh ?? (held && kept?.id === selectedWallet ? kept : undefined);
  return {
    eligibleWallets:
      selectedWalletRow === undefined || selectedWalletRow === fresh
        ? eligible
        : [...eligible, selectedWalletRow],
    selectedWallet,
    selectedWalletRow,
  };
}

/**
 * The deposit as entered (`depositFormSchema`) and what each field implies (the swap, the
 * balance, whether Review can prepare it). Any change lets the quoted terms go, so the next
 * Review prepares again; until one does, the fields show the request SDP holds.
 */
function useEarnDepositForm(strategy: EarnStrategyWithCapabilities, section: EarnSectionOperation) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const { wallets } = useEarnFundingWallets();
  const amountId = useId();
  const form = useZodForm(
    depositFormSchema,
    { walletId: null, mint: null, amount: "", amountMint: null, slippage: null },
    (message) => (message === POSITIVE_AMOUNT ? t(POSITIVE_AMOUNT) : message)
  );
  const { values } = form;
  const [slippageOpen, setSlippageOpen] = useState(false);
  const { eligibleWallets, selectedWallet, selectedWalletRow } = useDepositWallet(
    wallets,
    values.walletId,
    section.inputsHeld
  );
  // The issuer's verdict matters only before Review: preparation and broadcast check it again.
  const eligibility = useEarnDepositEligibility(
    section.operation === undefined ? strategy : undefined,
    selectedWallet
  );
  const fundingMints = earnDepositFundingMints(strategy);
  const depositMint = fundingMints[0];
  const { payableMints, tokenMint } = depositPayment(
    fundingMints,
    selectedWalletRow,
    values,
    section.inputsHeld
  );
  // The amount counts in the token it was entered in. A read that changes what the deposit pays
  // with (a chosen stablecoin the wallet no longer holds) would send its digits as another token,
  // so the amount goes before Review can send it. While the section holds a request, the token
  // stays (`depositPayment`), its swap and tolerance with it, so this waits for an edit to let the
  // terms go: they say what Submit sends, and a submission whose answer was lost has spent the
  // token yet retries under them.
  if (values.amountMint !== null && values.amountMint !== tokenMint) {
    form.setFields({ amount: "", amountMint: null });
  }
  const swapOutputMint =
    tokenMint !== undefined && tokenMint !== depositMint ? depositMint : undefined;
  const swap = swapOutputMint !== undefined;
  const tolerance = depositSlippageOf(strategy, values.slippage, swap);
  // What the chosen wallet holds of the chosen token, from the read the hint shows.
  const spendable =
    tokenMint === undefined ? undefined : walletSpendable(selectedWalletRow, tokenMint);
  const overBalance = exceedsSpendable(values.amount, spendable);

  function edit(patch: Partial<DepositFormValues>) {
    // Nobody edits a locked field: a change then is a select settling after a read took its
    // choice away, and the request in flight keeps its terms.
    if (section.inputsLocked) return;
    form.setFields(patch);
    section.edited();
  }

  function prepare(event: FormEvent) {
    event.preventDefault();
    // Enter in a field prepares only while nothing is: the quoted terms never re-prepare on it.
    if (section.step !== "details" || section.pending) return;
    const parsed = form.validate();
    if (!parsed.ok) {
      document.getElementById(amountId)?.focus();
      return;
    }
    if (!eligibility.reviewAllowed || overBalance || tolerance.invalid) return;
    if (selectedWallet === undefined || tokenMint === undefined) return;
    // The wallet a deposit was prepared from stays chosen while the list re-reads.
    if (values.walletId === null) form.setField("walletId", selectedWallet);
    const { intent, fingerprint } = earnDepositRequest(workspace?.selectedProjectId, {
      strategyId: strategy.id,
      walletId: selectedWallet,
      amount: { mint: tokenMint, value: parsed.data.amount },
      slippageBps: tolerance.bps,
    });
    void section.run(fingerprint, intent);
  }

  return {
    amountId,
    amount: values.amount,
    amountError: form.errors.amount,
    eligibleWallets,
    eligibility,
    // Read, and the project has none: nothing to choose, so the section says where to make one.
    noWallets: wallets?.length === 0,
    selectedWallet,
    selectedWalletRow,
    payableMints,
    tokenMint,
    swapOutputMint,
    tolerance,
    slippageOpen,
    spendable,
    overBalance,
    locked: section.inputsLocked,
    reviewBlocked:
      selectedWallet === undefined ||
      tokenMint === undefined ||
      !eligibility.reviewAllowed ||
      overBalance ||
      tolerance.invalid,
    chooseWallet: (id: string) => edit({ walletId: id }),
    chooseMint: (next: string | null) => {
      // The select settles on the token paid with once a read takes the chosen one away; that
      // is no choice, so the amount keeps its own token.
      if (next === null || next === tokenMint || !payableMints.includes(next)) return;
      // Picked by hand, the amount shown moves to the new token with it.
      edit({ mint: next, amountMint: next });
    },
    changeAmount: (value: string) => edit({ amount: value, amountMint: tokenMint ?? null }),
    chooseSlippage: (choice: EarnDepositSlippageChoice["choice"]) =>
      edit({ slippage: { choice, swap } }),
    toggleSlippage: () => setSlippageOpen((open) => !open),
    prepare,
  };
}

type EarnDepositForm = ReturnType<typeof useEarnDepositForm>;

/**
 * What a deposit takes: a note when no sandbox runs the strategy, since its first deposit is a
 * real one; From; Pay with; then the amount.
 */
function EarnDepositFields({
  canImportFireblocks,
  form,
  strategy,
}: {
  canImportFireblocks: boolean;
  form: EarnDepositForm;
  strategy: EarnStrategyWithCapabilities;
}) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const walletActions = useFundingWalletActions(canImportFireblocks);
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
      {form.noWallets ? (
        <EarnNoFundingWallets walletActions={walletActions} />
      ) : (
        <EarnFundingWalletField form={form} walletActions={walletActions} />
      )}
      <EarnPayWithField form={form} />
      <EarnDepositAmountField form={form} />
    </>
  );
}

/**
 * Where a member may go for another wallet: Create a wallet for a custody manager, Import wallets
 * from Fireblocks where that connection page opens.
 *
 * @param canImportFireblocks - Whether the Fireblocks connection page opens for this member.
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

type FundingWalletActions = ReturnType<typeof useFundingWalletActions>;

/** From: the wallets that may sign, then the actions that leave the page to get another. */
function EarnFundingWalletField({
  form,
  walletActions,
}: {
  form: EarnDepositForm;
  walletActions: FundingWalletActions;
}) {
  const t = useTranslations();
  const router = useRouter();
  const id = useId();
  const unnamedWallet = t("DashboardMarkets.treasury.unnamedWallet");
  const hasActions =
    walletActions.createWallet !== undefined || walletActions.importFireblocks !== undefined;
  return (
    <EarnFormField id={id} label={t("DashboardEarn.core.from")}>
      <Select
        disabled={form.locked}
        id={id}
        onValueChange={(value) => {
          // The actions leave for their page; the wallet stays as it was.
          if (value === CREATE_WALLET_ACTION && walletActions.createWallet) {
            router.push(walletActions.createWallet);
          } else if (value === IMPORT_FIREBLOCKS_ACTION && walletActions.importFireblocks) {
            router.push(walletActions.importFireblocks);
          } else if (value !== null) {
            form.chooseWallet(value);
          }
        }}
        placeholder={t("DashboardEarn.core.chooseWallet")}
        value={form.selectedWallet ?? null}
      >
        {form.eligibleWallets.map((wallet) => (
          <SelectItem key={wallet.id} value={wallet.id}>
            {walletDisplayName(wallet, unnamedWallet)}
          </SelectItem>
        ))}
        {hasActions && form.eligibleWallets.length > 0 ? <SelectSeparator /> : null}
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

/**
 * Pay with: the strategy's token, then each other stablecoin the wallet holds, which Jupiter swaps
 * in the same transaction; a sandbox, or a provider that cannot take a swap, offers only the
 * strategy's token. A chosen swap is named under the field.
 */
function EarnPayWithField({ form }: { form: EarnDepositForm }) {
  const t = useTranslations();
  const id = useId();
  const swapId = useId();
  const { payableMints, selectedWalletRow, swapOutputMint, tokenMint } = form;
  const swapNotice =
    tokenMint !== undefined && swapOutputMint !== undefined
      ? t("DashboardEarn.core.swapFundingNotice", {
          from: tokenSymbol(tokenMint),
          to: tokenSymbol(swapOutputMint),
        })
      : undefined;
  const depositMint = payableMints[0];
  const help =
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
      help={help}
      hint={swapNotice}
      hintId={swapId}
      id={id}
      label={t("DashboardEarn.core.payWith")}
    >
      <Select
        ariaDescribedBy={swapNotice === undefined ? undefined : swapId}
        disabled={form.locked || payableMints.length === 0}
        id={id}
        onValueChange={form.chooseMint}
        value={tokenMint ?? null}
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
 * The amount in the token it pays with. Under it: why the amount cannot go through, what the
 * wallet holds, or that the balance did not read. More than the wallet holds blocks Review; an
 * unread balance blocks nothing, since the API checks what it builds.
 */
function EarnDepositAmountField({ form }: { form: EarnDepositForm }) {
  const t = useTranslations();
  const locale = useLocale();
  const { amountError, overBalance, selectedWalletRow, spendable, tokenMint } = form;
  const symbol = tokenMint === undefined ? "" : tokenSymbol(tokenMint);
  const available =
    spendable === undefined ? undefined : formatTokenQuantity(spendable, locale, symbol);
  let hint: string | undefined;
  if (amountError !== undefined) {
    hint = amountError;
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
      disabled={form.locked}
      hint={hint}
      id={form.amountId}
      invalid={amountError !== undefined || overBalance}
      label={t("DashboardEarn.core.amount")}
      maxDecimals={
        tokenMint === undefined ? undefined : fundingMintDecimals(selectedWalletRow, tokenMint)
      }
      onChange={form.changeAmount}
      onMax={
        spendable !== undefined && isPositiveDecimal(spendable)
          ? () => form.changeAmount(spendable)
          : undefined
      }
      unit={symbol}
      value={form.amount}
    />
  );
}

/**
 * What the deposit comes to. Before Review: the tolerance, where the strategy takes one, who pays
 * the network fee and how a withdrawal pays. Once quoted: the swap's route, the shares it gets,
 * the tolerance, the fewest shares it accepts and the fees, from the terms under review. SDP pays
 * the network fee only where the strategy says so (`feeSponsored`) and the deposit swaps nothing.
 */
function EarnDepositSummary({
  form,
  section,
  strategy,
}: {
  form: EarnDepositForm;
  section: EarnSectionOperation;
  strategy: EarnStrategyWithCapabilities;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const { operation } = section;
  const liquidity = earnStrategyLiquidityLabel(strategy, t);
  const tolerance =
    form.tolerance.bps === undefined ? undefined : formatBasisPoints(form.tolerance.bps, locale);
  return (
    <>
      {operation ? <EarnSwapRouteRow operation={operation} strategyName={strategy.name} /> : null}
      {operation?.terms.estimate ? (
        <DetailRow
          fit="figure"
          label={
            <EarnSummaryLabel
              hint={t("DashboardEarn.core.youGetHelp")}
              label={t("DashboardEarn.core.youGet")}
            />
          }
        >
          {formatReviewAmount(operation.terms.estimate, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      <EarnDepositSlippageRow form={form} section={section} strategy={strategy} />
      {operation?.terms.minimum ? (
        <DetailRow
          fit="figure"
          label={
            <EarnSummaryLabel
              hint={
                tolerance === undefined
                  ? t("DashboardEarn.core.minimumSharesHelpPlain")
                  : t("DashboardEarn.core.minimumSharesHelp", { tolerance })
              }
              label={t("DashboardEarn.core.minimumShares")}
            />
          }
        >
          {formatReviewAmount(operation.terms.minimum, strategy.shareMint, locale, t)}
        </DetailRow>
      ) : null}
      {operation ? (
        <EarnOperationCosts operation={operation} />
      ) : (
        <DetailRow fit="wrap" label={t("DashboardEarn.core.networkFee")}>
          {t(
            strategy.feeSponsored && form.swapOutputMint === undefined
              ? "DashboardEarn.core.sdpPaysNetworkFee"
              : "DashboardEarn.core.walletPaysNetworkFee"
          )}
        </DetailRow>
      )}
      {liquidity === undefined ? null : (
        <DetailRow fit="wrap" label={t("DashboardEarn.core.withdrawal")}>
          {liquidity}
        </DetailRow>
      )}
    </>
  );
}

/**
 * The tolerance: a control while the deposit can still change, the tolerance it was sent with
 * once SDP has it. Nothing where the strategy takes none and nothing is swapped.
 */
function EarnDepositSlippageRow({
  form,
  section,
  strategy,
}: {
  form: EarnDepositForm;
  section: EarnSectionOperation;
  strategy: EarnStrategyWithCapabilities;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const id = useId();
  const labelId = `${id}-label`;
  const sent =
    section.operation?.intent.kind === "earn.deposit"
      ? section.operation.intent.slippageBps
      : undefined;
  if (section.step === "progress" || section.step === "done") {
    return sent === undefined ? null : (
      <DetailRow fit="figure" label={t("DashboardEarn.core.slippageTolerance")}>
        {formatBasisPoints(sent, locale)}
      </DetailRow>
    );
  }
  const { choice } = form.tolerance;
  if (choice === undefined) return null;
  const help = t(
    form.swapOutputMint === undefined
      ? "DashboardEarn.core.slippageHelp"
      : "DashboardEarn.core.slippageSwapHelp",
    { provider: earnProviderLabel(strategy.provider) }
  );
  return (
    <DetailRow
      fit="wrap"
      label={
        <EarnSummaryLabel
          hint={help}
          id={labelId}
          label={t("DashboardEarn.core.slippageTolerance")}
        />
      }
    >
      <EarnSlippageControl
        choice={choice}
        disabled={form.locked}
        id={id}
        label={t("DashboardEarn.core.slippageTolerance")}
        labelId={labelId}
        onChange={form.chooseSlippage}
        onToggle={form.toggleSlippage}
        open={form.slippageOpen}
        presets={EARN_SLIPPAGE_PRESETS_BPS}
        range={EARN_SLIPPAGE_RANGE_BPS}
      />
    </DetailRow>
  );
}

/**
 * Shows where to onboard before selecting a wallet, then surfaces the live
 * wallet verdict and the actions available to resolve it.
 */
function EarnDepositEligibilityNotice({
  form,
  strategy,
}: {
  form: EarnDepositForm;
  strategy: EarnStrategyWithCapabilities;
}) {
  const t = useTranslations();
  const { status, refresh } = form.eligibility;
  // The issuer's own onboarding destination, published on the strategy's capability row: the
  // dashboard never names a gated provider itself.
  const onboarding = strategy.capabilities.depositEligibilityOnboarding;
  if (!onboarding) return null;
  let message: MessageKey;
  switch (status) {
    case "not_required":
    case "approved":
      return null;
    case "select_wallet":
      message = "DashboardEarn.core.eligibilityRequired";
      break;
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
  const canOnboard = isEarnDepositOnboardingOffered(status);
  const canRetry = isEarnDepositEligibilityRetryAllowed(status);
  return (
    <Callout variant="info">
      <p role="status">{t(message, { issuer: onboarding.label })}</p>
      {canOnboard || canRetry ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {canOnboard ? <EarnProviderOnboardingLink onboarding={onboarding} /> : null}
          {canRetry ? (
            <Button
              disabled={form.locked}
              onClick={() => void refresh()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("DashboardEarn.core.eligibilityRetry")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Callout>
  );
}

/**
 * From, for a project with no custody wallet: a deposit has nothing to spend from, so it says so
 * and offers the ways to get one the member may take.
 */
function EarnNoFundingWallets({ walletActions }: { walletActions: FundingWalletActions }) {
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
