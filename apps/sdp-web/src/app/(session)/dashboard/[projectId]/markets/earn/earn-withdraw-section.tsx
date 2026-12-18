"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import {
  EARN_WITHDRAWAL_EXIT_ROUTE_IDS,
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteOf,
} from "@sdp/types/earn-withdrawal-routes";
import type { Operation } from "@sdp/types/operations";
import { type SolanaCluster, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { DetailRow } from "@sdp/ui/detail-list";
import { HeightReveal } from "@sdp/ui/height-reveal";
import { Select, SelectItem } from "@sdp/ui/select";
import { ChevronRightIcon } from "lucide-react";
import { AnimatePresence } from "motion/react";
import {
  type FormEvent,
  type Ref,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from "react";
import useSWR from "swr";
import { z } from "zod";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { useZodForm } from "@/lib/use-zod-form";
import { EarnActionSection } from "./earn-action-section";
import { earnAmountError, earnAmountSchema } from "./earn-amount";
import { compareUnsignedDecimals } from "./earn-decimal";
import {
  earnProviderLabel,
  formatBasisPoints,
  formatShareAmount,
  formatTokenQuantity,
  tokenSymbol,
} from "./earn-format";
import { EarnOperationPending } from "./earn-operation-review";
import { earnQueryKeys } from "./earn-query-key";
import { reviewDescription } from "./earn-review-rules";
import {
  EARN_SLIPPAGE_PRESETS_BPS,
  EARN_SLIPPAGE_RANGE_BPS,
  type EarnSlippageChoice,
  earnSlippageChoiceSchema,
  earnSlippageOf,
} from "./earn-slippage";
import {
  EarnAmountField,
  EarnFormField,
  EarnSlippageControl,
  EarnSummaryLabel,
} from "./earn-transaction-fields";
import {
  EarnSectionActions,
  type EarnSectionOperation,
  EarnSectionStatus,
  useEarnSectionOperation,
} from "./earn-transaction-section";
import {
  defaultWithdrawalSlippageBps,
  type EarnWithdrawLimit,
  type EarnWithdrawMax,
  type EarnWithdrawSource,
  earnPayoutMint,
  earnPayoutMints,
  earnPositionOutgoing,
  earnWithdrawalRecoveryRequest,
  earnWithdrawalRequest,
  earnWithdrawLimit,
  earnWithdrawLimitIn,
  earnWithdrawMax,
  earnWithdrawMaxSchema,
  earnWithdrawUnitSchema,
  exceedsFree,
} from "./earn-withdraw-request";
import { type EarnWithdrawStrategy, EarnWithdrawSummary } from "./earn-withdraw-summary";
import { withdrawNote, withdrawSubmitLabel } from "./earn-withdraw-terms";
import { EarnWithdrawalOpenRoutes, EarnWithdrawalRoutePicker } from "./earn-withdrawal-routes";
import { useAutoPrepare } from "./use-earn-prepared-operation";
import { useEarnSubmissionHandoff } from "./use-earn-submission-handoff";

type Translate = ReturnType<typeof useTranslations>;

/**
 * Get shares back: the withdrawal that returns a position's set-aside shares. SDP answers it
 * with the recovery beside any exit still open (`select_option`); the member already said which
 * they want, so a lone recovery is prepared for review, and nothing moves until they submit it.
 */
interface EarnWithdrawRecovery {
  /** The route choice already waiting on the position (Needs action names it), adopted as is. */
  readonly adopt?: Operation;
}

/**
 * A withdrawal drawn in place on its strategy's page: the position it takes from, when more than
 * one wallet holds the strategy, and how much, beside what that comes to. Review prepares the
 * route SDP picks (instant first, ADR 0013) and its terms in place; the other open routes sit
 * under Other ways to withdraw, and only the submission, a press of its own, moves anything.
 * Once SDP accepts it, the section closes and a toast follows it, worded by the route it took.
 *
 * @param props.positions - The positions the From field offers, all in this strategy.
 * @param props.initialPosition - The position it opens on, kept while a submitted withdrawal takes
 *   it off the positions read.
 * @param props.source - Whether it takes the position's shares or redeems its par intermediate.
 * @param props.recover - Opens on Get shares back: no amount, prepared as it opens.
 * @param props.strategy - The strategy's name, provider and share mint.
 * @param props.operations - The shared operations feed, for what is already on its way out.
 * @param props.walletName - Names a custody wallet.
 * @param props.headingRef - The section's heading, which takes focus as it opens.
 * @param props.framed - Rules above and below, inside another block.
 * @param props.onClose - Closes the section; a preparation left on review moves nothing.
 * @param props.onUpdated - Takes each operation prepared or observed.
 * @param props.onPendingChange - Told while a request is in flight, so the page holds the
 *   controls that open or close sections.
 */
export function EarnWithdrawSection({
  positions,
  initialPosition,
  source,
  recover,
  strategy,
  operations,
  walletName,
  headingRef,
  framed,
  onClose,
  onUpdated,
  onPendingChange,
}: {
  positions: readonly EarnVaultPosition[];
  initialPosition: EarnVaultPosition;
  source: EarnWithdrawSource;
  recover?: EarnWithdrawRecovery;
  strategy: EarnWithdrawStrategy;
  operations: readonly Operation[] | undefined;
  walletName: (walletId: string) => string;
  headingRef?: Ref<HTMLHeadingElement>;
  framed?: boolean;
  onClose: () => void;
  onUpdated?: (operation: Operation) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const section = useEarnSectionOperation(onUpdated, recover?.adopt, onPendingChange);
  const { position, listed, choosePosition } = useWithdrawPosition(
    positions,
    initialPosition,
    section.inputsHeld
  );
  const form = useEarnWithdrawForm({
    position,
    source,
    recover,
    section,
    operations,
    withdrawalSlippage: strategy.withdrawalSlippage,
    cluster: strategy.cluster,
  });
  useRecoveryChoice(section, recover !== undefined);
  const { operation, step } = section;
  const recovering = recover !== undefined;
  useEarnSubmissionHandoff(
    section,
    {
      strategy: strategy.name,
      provider: strategy.provider,
      wallet: walletName(position.custodyWalletId),
    },
    onClose
  );
  return (
    <form noValidate onSubmit={form.prepare}>
      <EarnActionSection
        actions={
          <EarnSectionActions
            onClose={onClose}
            reviewBlocked={form.reviewBlocked}
            section={section}
            submitLabel={withdrawSubmitLabel(operation, t)}
          />
        }
        fields={
          <EarnWithdrawFields
            choosePosition={choosePosition}
            form={form}
            position={position}
            positions={listed}
            recovering={recovering}
            section={section}
            strategy={strategy}
            walletName={walletName}
          />
        }
        framed={framed}
        headingRef={headingRef}
        kind="withdraw"
        note={withdrawNote(operation, step, t)}
        slot={<EarnWithdrawSlot form={form} section={section} />}
        summary={
          <EarnWithdrawSummary
            operation={operation}
            position={position}
            // With several positions, the From field names the wallet; Get shares back has none.
            showPaidTo={recovering || listed.length <= 1}
            slippage={
              recovering ? null : (
                <EarnWithdrawSlippageRow form={form} section={section} strategy={strategy} />
              )
            }
            step={step}
            strategy={strategy}
            walletName={walletName}
          />
        }
        terms={step === "review" ? reviewTerms(operation) : undefined}
        title={withdrawTitle(strategy, source, position, recovering, t)}
      />
    </form>
  );
}

/**
 * What the withdrawal takes: From the position of, when more than one wallet holds the strategy,
 * and the amount; Get shares back takes neither. Once SDP has prepared it, the route choice:
 * every route while SDP waits for one, else the other open routes, folded.
 */
function EarnWithdrawFields({
  choosePosition,
  form,
  position,
  positions,
  recovering,
  section,
  strategy,
  walletName,
}: {
  choosePosition: (positionId: string) => void;
  form: EarnWithdrawForm;
  position: EarnVaultPosition;
  positions: readonly EarnVaultPosition[];
  recovering: boolean;
  section: EarnSectionOperation;
  strategy: EarnWithdrawStrategy;
  walletName: (walletId: string) => string;
}) {
  const t = useTranslations();
  const { operation } = section;
  if (recovering) {
    if (operation === undefined) {
      return section.busy ? (
        <EarnOperationPending live reason={t("DashboardEarn.core.preparing")} />
      ) : null;
    }
    return <EarnWithdrawRoutes section={section} strategy={strategy} />;
  }
  return (
    <>
      {positions.length > 1 ? (
        <EarnWithdrawFromField
          locked={section.inputsLocked}
          onChoose={(id) => form.switchPosition(() => choosePosition(id))}
          position={position}
          positions={positions}
          walletName={walletName}
        />
      ) : null}
      <EarnWithdrawAmountField form={form} />
      <EarnWithdrawPayoutField
        form={form}
        positionId={position.id}
        tokenMint={position.tokenMint}
      />
      {operation ? <EarnWithdrawRoutes section={section} strategy={strategy} /> : null}
    </>
  );
}

function EarnWithdrawRoutes({
  section,
  strategy,
}: {
  section: EarnSectionOperation;
  strategy: EarnWithdrawStrategy;
}) {
  if (section.operation === undefined) return null;
  return (
    <EarnWithdrawalRoutePicker
      busy={section.pending}
      onChoose={(optionId) => void section.review.chooseRoute(optionId)}
      operation={section.operation}
      shareMint={strategy.shareMint}
    />
  );
}

/**
 * Between the columns and the actions: why preparing failed, with a button per exit still open
 * when SDP refused the route it tried, then the operation's status.
 */
function EarnWithdrawSlot({
  form,
  section,
}: {
  form: EarnWithdrawForm;
  section: EarnSectionOperation;
}) {
  const { failure } = section;
  return (
    <>
      {failure ? <Callout variant="danger">{failure.message}</Callout> : null}
      {failure?.openRoutes ? (
        <EarnWithdrawalOpenRoutes
          busy={section.pending}
          onChoose={form.takeRoute}
          routes={failure.openRoutes}
        />
      ) : null}
      <EarnSectionStatus section={section} />
    </>
  );
}

/** The line the submission agrees to: the terms' description, where it says more than the route. */
function reviewTerms(operation: Operation | undefined): string | undefined {
  return operation === undefined ? undefined : reviewDescription(operation);
}

/** Withdraw from the strategy, Redeem its par intermediate, or Get shares back. */
function withdrawTitle(
  strategy: EarnWithdrawStrategy,
  source: EarnWithdrawSource,
  position: EarnVaultPosition,
  recovering: boolean,
  t: Translate
): string {
  if (recovering) return t("DashboardMarkets.strategyRecord.getSharesBack");
  // The par intermediate is Hastra's wYLDS, which the token list doesn't name; the copy does,
  // as the Redeem button and the holdings row do.
  if (source === "intermediate" && position.parIntermediate !== undefined) {
    return t("DashboardEarn.parRedemption.titleIntermediate", { position: strategy.name });
  }
  return t("DashboardEarn.core.withdrawFrom", { name: strategy.name });
}

/**
 * The position the withdrawal takes from, and the positions From lists. A submitted withdrawal
 * can take it off the positions read (a queued exit escrows every share), so the last one read
 * stays while the section reports on the work. While the section holds a request it also stays
 * listed, so a read that drops it never settles From on another position, which would let the
 * terms go with nobody choosing.
 *
 * @param held - Whether the section holds a request (`inputsHeld`).
 */
function useWithdrawPosition(
  positions: readonly EarnVaultPosition[],
  initialPosition: EarnVaultPosition,
  held: boolean
) {
  const [positionId, setPositionId] = useState(initialPosition.id);
  const [kept, setKept] = useState(initialPosition);
  const fresh = positions.find(({ id }) => id === positionId);
  // The newest read of the chosen position, kept from render to render.
  if (fresh !== undefined && fresh !== kept) setKept(fresh);
  return {
    // Keep the wallet identity for retries, but a missing position no
    // longer tells us how many shares are available for a new Max.
    position: fresh ?? { ...kept, withdrawableShares: undefined },
    listed: fresh === undefined && held ? [...positions, kept] : positions,
    choosePosition: setPositionId,
  };
}

/**
 * The withdrawal's details step as entered: the amount, the unit the position counted in when
 * it was entered, what Max asked for, the tolerance and, after SDP refused the route it tried,
 * the exit taken instead. A typed amount must be a positive decimal; Max fills in one.
 */
const withdrawFormSchema = z.object({
  amount: earnAmountSchema,
  unit: earnWithdrawUnitSchema,
  max: earnWithdrawMaxSchema.optional(),
  slippage: earnSlippageChoiceSchema.optional(),
  route: z.enum(EARN_WITHDRAWAL_EXIT_ROUTE_IDS).optional(),
  /** The stablecoin chosen to receive; undefined until chosen, so the suggestion applies. */
  payout: z.string().optional(),
});

type WithdrawFormValues = z.input<typeof withdrawFormSchema>;

/** A new price can update Max's estimate. A new quantity needs a fresh choice. */
function withdrawAmountRefresh(
  values: WithdrawFormValues,
  unit: EarnWithdrawLimit["unit"],
  offer: ReturnType<typeof earnWithdrawMax>
): { kind: "clear" } | { kind: "revalue"; amount: string } | undefined {
  if (values.unit !== unit) return { kind: "clear" };
  if (values.max === undefined) return undefined;
  if (
    offer?.max?.kind !== values.max.kind ||
    compareUnsignedDecimals(offer.max.shares, values.max.shares) !== 0
  ) {
    return { kind: "clear" };
  }
  if (values.amount !== offer.amount) return { kind: "revalue", amount: offer.amount };
  return undefined;
}

/**
 * The withdrawal as entered (`withdrawFormSchema`) and what it implies, from the live position
 * read. Any change lets the quoted terms go, so the next Review prepares again; until one does,
 * the fields show the request SDP holds.
 */
function useEarnWithdrawForm({
  position,
  source,
  recover,
  section,
  operations,
  withdrawalSlippage,
  cluster,
}: {
  position: EarnVaultPosition;
  source: EarnWithdrawSource;
  recover: EarnWithdrawRecovery | undefined;
  section: EarnSectionOperation;
  operations: readonly Operation[] | undefined;
  withdrawalSlippage: EarnWithdrawStrategy["withdrawalSlippage"];
  cluster: SolanaCluster | undefined;
}) {
  const t = useTranslations();
  const workspace = useOptionalDashboardWorkspace();
  const projectId = workspace?.selectedProjectId;
  const amountId = useId();
  const live = earnWithdrawLimit(position, source);
  const form = useZodForm(withdrawFormSchema, {
    amount: "",
    unit: live.unit,
    max: undefined,
    slippage: undefined,
    route: undefined,
    payout: undefined,
  });
  const [slippageOpen, setSlippageOpen] = useState(false);
  const { values } = form;
  const limit = section.inputsHeld
    ? earnWithdrawLimitIn(live, values.unit, position.tokenMint)
    : live;
  const { payoutMints, payoutMint } = useEarnPayoutChoice({
    cluster,
    position,
    offered: recover === undefined && limit.unit === "token",
    section,
    chosen: values.payout,
  });
  const maxOffer = earnWithdrawMax(limit);
  // Keep prepared terms intact for retries.
  if (recover === undefined && !section.inputsHeld) {
    const refresh = withdrawAmountRefresh(values, limit.unit, maxOffer);
    if (refresh?.kind === "clear") {
      edit({ amount: "", unit: limit.unit, max: undefined });
    } else if (refresh?.kind === "revalue") {
      form.setField("amount", refresh.amount);
    }
  }
  const defaultBps =
    source === "shares"
      ? defaultWithdrawalSlippageBps(position.provider, withdrawalSlippage)
      : undefined;
  const tolerance = earnSlippageOf(
    section.operation?.intent.kind === "earn.withdraw"
      ? section.operation.intent.slippageBps
      : defaultBps,
    values.slippage
  );
  // Max can never ask for more than is free; a typed amount can.
  const overFree = values.max === undefined && exceedsFree(values.amount, limit.free);
  // Max sends shares or All, so its token estimate isn't a typed token amount.
  const amountError = earnAmountError(
    values.amount,
    form.errors.amount,
    values.max === undefined && limit.mint !== undefined
      ? WELL_KNOWN_TOKEN_BY_MINT.get(limit.mint)?.decimals
      : undefined,
    t
  );

  function send(nextRoute: EarnWithdrawalExitRouteId | undefined) {
    if (recover !== undefined) {
      const { fingerprint, intent } = earnWithdrawalRecoveryRequest(
        projectId,
        position,
        nextRoute,
        withdrawalSlippage
      );
      return section.run(fingerprint, intent);
    }
    const parsed = form.validate();
    if (!parsed.ok || amountError !== undefined || overFree) {
      document.getElementById(amountId)?.focus();
      return;
    }
    if (tolerance.invalid) return;
    const { fingerprint, intent } = earnWithdrawalRequest(projectId, position, {
      source,
      amount: parsed.data.amount,
      max: parsed.data.max,
      unit: parsed.data.unit,
      slippageBps: tolerance.bps,
      route: nextRoute,
      payoutMint,
    });
    return section.run(fingerprint, intent);
  }

  // Get shares back has nothing to fill in, so it prepares as it opens, unless it adopted the
  // route choice already waiting on the position.
  useAutoPrepare(async () => {
    if (recover !== undefined && recover.adopt === undefined) await send(undefined);
  });

  function edit(patch: Partial<WithdrawFormValues>) {
    // Nobody edits a locked field: a change then is a select settling after a read took its
    // choice away, and the request in flight keeps its terms.
    if (section.inputsLocked) return;
    // A route taken after a refusal answered the old inputs; new ones let SDP pick again.
    form.setFields({ ...patch, route: undefined });
    section.edited();
  }

  function prepare(event: FormEvent) {
    event.preventDefault();
    // Enter in a field prepares only while nothing is: the quoted terms never re-prepare on it.
    if (section.step !== "details" || section.pending) return;
    void send(values.route);
  }

  return {
    amountId,
    amount: values.amount,
    amountError,
    limit,
    /** What Max fills in and asks for; undefined while what is free didn't read. */
    maxOffer,
    outgoing: earnPositionOutgoing(operations, position.id, limit.mint),
    overFree,
    slippage: tolerance.choice,
    slippageOpen,
    payoutMint,
    payoutMints,
    choosePayout: (mint: string) => edit({ payout: mint }),
    locked: section.inputsLocked,
    reviewBlocked:
      recover === undefined && (amountError !== undefined || overFree || tolerance.invalid),
    prepare,
    /** Prepares again on an exit the refusal named as still open. */
    takeRoute: (next: EarnWithdrawalExitRouteId) => {
      form.setField("route", next);
      void send(next);
    },
    changeAmount: (value: string) => edit({ amount: value, max: undefined }),
    /**
     * Takes another wallet's position; the amount and payout asked of the last one go with it,
     * so the new position's own suggestion applies.
     */
    switchPosition: (choose: () => void) => {
      // As in edit: a locked From only moves when a read took its position away.
      if (section.inputsLocked) return;
      choose();
      edit({ amount: "", max: undefined, payout: undefined });
    },
    takeMax: (offer: { amount: string; max: EarnWithdrawMax | undefined }) =>
      edit({ amount: offer.amount, max: offer.max }),
    chooseSlippage: (choice: EarnSlippageChoice) => edit({ slippage: choice }),
    toggleSlippage: () => setSlippageOpen((open) => !open),
  };
}

type EarnWithdrawForm = ReturnType<typeof useEarnWithdrawForm>;

/**
 * The stablecoins the withdrawal can pay out in, and the one it sends: what a held request
 * names, else the choice, else SDP's suggestion, else the position's token.
 */
function useEarnPayoutChoice({
  cluster,
  position,
  offered,
  section,
  chosen,
}: {
  cluster: SolanaCluster | undefined;
  position: EarnVaultPosition;
  offered: boolean;
  section: EarnSectionOperation;
  chosen: string | undefined;
}) {
  const candidates = offered ? earnPayoutMints(cluster, position.tokenMint) : [];
  const read = useEarnPayoutSuggestion(candidates.length > 1 ? position.id : undefined);
  // The menu waits for the API to say this deployment offers payout swaps.
  const payoutMints = read?.offered === true ? candidates : [];
  const suggested = read?.suggested;
  const intent = section.operation?.intent;
  const held =
    section.inputsHeld && intent?.kind === "earn.withdraw"
      ? (intent.payoutMint ?? position.tokenMint)
      : undefined;
  return {
    payoutMints,
    payoutMint: earnPayoutMint({
      mints: payoutMints,
      tokenMint: position.tokenMint,
      held,
      chosen,
      suggested,
    }),
  };
}

/**
 * Whether the deployment offers payout swaps, and the stablecoin SDP suggests (the one every
 * recorded deposit was swapped from), read from the position's detail each time the withdrawal
 * form opens, since a later deposit can change it. The detail
 * leaves `suggestedPayoutMint` out where payout swaps aren't offered. Undefined until it reads,
 * when it fails, or with no position to ask about; the withdrawal then pays in the position's
 * token, with no menu.
 */
function useEarnPayoutSuggestion(
  positionId: string | undefined
): { offered: boolean; suggested: string | undefined } | undefined {
  const { data } = useSWR(
    positionId === undefined ? null : earnQueryKeys.payoutSuggestion(positionId),
    async () => {
      if (positionId === undefined) return null;
      const { suggestedPayoutMint } = await earnDashboardClient.position(positionId);
      return {
        offered: suggestedPayoutMint !== undefined,
        suggested: suggestedPayoutMint ?? undefined,
      };
    },
    // One reader, read on mount only: no dedupe window, so reopening the form within seconds
    // of closing it still reads the current suggestion. Never the last position's answer while
    // another's reads (the dashboard keeps previous data): one wallet's suggestion would pick
    // the payout for another's withdrawal.
    {
      keepPreviousData: false,
      revalidateOnFocus: false,
      revalidateOnMount: true,
      dedupingInterval: 0,
      shouldRetryOnError: false,
    }
  );
  return data ?? undefined;
}

/**
 * Get shares back, answered with a route choice: the member already said they want the shares,
 * so a lone recovery among the routes is prepared for review, once per operation. Anything else
 * (several recoveries, none, or a failed attempt) stays a choice they make.
 */
function useRecoveryChoice(section: EarnSectionOperation, recovering: boolean) {
  const chosen = useRef<string>(undefined);
  const { operation } = section;
  const recoveries =
    operation?.nextAction?.type === "select_option"
      ? operation.terms.options.filter(
          (option) => earnWithdrawalRouteOf(option)?.purpose === "recovery"
        )
      : [];
  const only = recoveries.length === 1 ? recoveries[0]?.id : undefined;
  const operationId = operation?.id;
  const choose = useEffectEvent((optionId: string) => {
    void section.review.chooseRoute(optionId);
  });
  useEffect(() => {
    if (!recovering || only === undefined || operationId === undefined) return;
    if (chosen.current === operationId) return;
    chosen.current = operationId;
    choose(only);
  }, [only, operationId, recovering]);
}

/** From the position of: one per wallet that holds the strategy; a change clears the amount. */
function EarnWithdrawFromField({
  locked,
  onChoose,
  position,
  positions,
  walletName,
}: {
  locked: boolean;
  onChoose: (positionId: string) => void;
  position: EarnVaultPosition;
  positions: readonly EarnVaultPosition[];
  walletName: (walletId: string) => string;
}) {
  const t = useTranslations();
  const id = useId();
  return (
    <EarnFormField id={id} label={t("DashboardEarn.core.fromPosition")}>
      <Select
        disabled={locked}
        id={id}
        onValueChange={(value) => {
          if (value !== null && value !== position.id) onChoose(value);
        }}
        value={position.id}
      >
        {positions.map((candidate) => (
          <SelectItem key={candidate.id} value={candidate.id}>
            {walletName(candidate.custodyWalletId)}
          </SelectItem>
        ))}
      </Select>
    </EarnFormField>
  );
}

/**
 * The unit an amount is counted in: the token's symbol, wYLDS for the par intermediate (named
 * by the copy, as the title is), or shares when the value didn't read.
 */
function limitUnit(limit: EarnWithdrawLimit, t: Translate): string {
  if (limit.unit === "intermediate") return t("DashboardEarn.parRedemption.intermediateUnit");
  return limit.mint === undefined ? t("DashboardEarn.core.shareUnit") : tokenSymbol(limit.mint);
}

/** An amount in the limit's unit, as the hint words it. */
function formatLimitAmount(value: string, limit: EarnWithdrawLimit, locale: string, t: Translate) {
  return limit.unit === "shares"
    ? formatShareAmount(value, locale, t)
    : formatTokenQuantity(value, locale, limitUnit(limit, t));
}

/** The line under the amount: why it cannot go through, else what is free and on its way out. */
function withdrawAmountHint(form: EarnWithdrawForm, locale: string, t: Translate): string {
  const { amountError, limit, outgoing, overFree } = form;
  if (amountError !== undefined) return amountError;
  if (limit.free === undefined) return t("DashboardEarn.core.withdrawFreeUnread");
  const free = formatLimitAmount(limit.free, limit, locale, t);
  if (overFree && compareUnsignedDecimals(limit.free, "0") === 0)
    return t("DashboardEarn.core.noWithdrawBalance");
  if (overFree) return t("DashboardEarn.core.withdrawOverFree", { amount: free });
  const available =
    limit.unit === "token"
      ? t("DashboardEarn.core.withdrawValue", { amount: free })
      : t("DashboardEarn.core.withdrawFree", { amount: free });
  return outgoing === undefined
    ? available
    : t("DashboardEarn.core.withdrawFreeOutgoing", {
        available,
        outgoing: formatLimitAmount(outgoing, limit, locale, t),
      });
}

/**
 * The amount, in the position's token while its value reads, else in shares. Max takes exactly
 * what is free (`withdrawableShares`), never the locked shares too. More than is free blocks
 * Review; a free figure that did not read blocks nothing, since SDP checks what it builds.
 */
function EarnWithdrawAmountField({ form }: { form: EarnWithdrawForm }) {
  const t = useTranslations();
  const locale = useLocale();
  const offer = form.maxOffer;
  return (
    <EarnAmountField
      disabled={form.locked}
      hint={withdrawAmountHint(form, locale, t)}
      id={form.amountId}
      invalid={form.amountError !== undefined || form.overFree}
      label={t("DashboardEarn.core.amount")}
      onChange={form.changeAmount}
      onMax={offer === undefined ? undefined : () => form.takeMax(offer)}
      unit={limitUnit(form.limit, t)}
      value={form.amount}
    />
  );
}

/**
 * Receive as, folded under More options as Other ways to withdraw is: the stablecoin the
 * withdrawal pays out in, apart from the amount, which always counts in the position's token.
 * Shown only where payout swaps are offered for this position. It opens on its own while the
 * payout differs from the position's token (SDP's suggestion, or a held request's), so a swap
 * is never chosen out of sight; the review states the swap's terms. Closing it holds only for
 * the payout it showed: another position, or a payout that changes without a choice, opens it
 * again. Opening it holds, so choosing the position's token inside it never folds it away.
 */
function EarnWithdrawPayoutField({
  form,
  positionId,
  tokenMint,
}: {
  form: EarnWithdrawForm;
  positionId: string;
  tokenMint: string | undefined;
}) {
  const t = useTranslations();
  const id = useId();
  const panelId = useId();
  const [toggled, setToggled] = useState<{ open: boolean; payout: string; position: string }>();
  if (form.payoutMints.length < 2) return null;
  const swaps = form.payoutMint !== tokenMint;
  const held =
    toggled !== undefined &&
    toggled.position === positionId &&
    (toggled.open || toggled.payout === form.payoutMint);
  const open = held && toggled !== undefined ? toggled.open : swaps;
  return (
    <div>
      <button
        type="button"
        className="flex items-center gap-1.5 text-body text-secondary transition-colors hover:text-primary"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setToggled({ open: !open, payout: form.payoutMint, position: positionId })}
      >
        {t("DashboardEarn.core.moreOptions")}
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-4 transition-transform duration-(--motion-duration-slow) ease-reveal",
            open && "rotate-90"
          )}
        />
      </button>
      <div id={panelId}>
        <AnimatePresence initial={false}>
          {open ? (
            <HeightReveal key="payout">
              <div className="pt-3">
                <EarnFormField id={id} label={t("DashboardEarn.core.payoutReceiveAs")}>
                  <Select
                    disabled={form.locked}
                    id={id}
                    onValueChange={(value) => {
                      if (value !== null && value !== form.payoutMint) form.choosePayout(value);
                    }}
                    value={form.payoutMint}
                  >
                    {form.payoutMints.map((mint) => (
                      <SelectItem key={mint} value={mint}>
                        {tokenSymbol(mint)}
                      </SelectItem>
                    ))}
                  </Select>
                </EarnFormField>
              </div>
            </HeightReveal>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}

/**
 * The tolerance: a control while the withdrawal can still change, the tolerance it was sent with
 * once SDP has it. Only an instant route's quote takes it, so the summary draws it there.
 */
function EarnWithdrawSlippageRow({
  form,
  section,
  strategy,
}: {
  form: EarnWithdrawForm;
  section: EarnSectionOperation;
  strategy: EarnWithdrawStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const id = useId();
  const labelId = `${id}-label`;
  if (section.step === "progress" || section.step === "done") {
    const sent =
      section.operation?.intent.kind === "earn.withdraw"
        ? section.operation.intent.slippageBps
        : undefined;
    return sent === undefined ? null : (
      <DetailRow fit="figure" label={t("DashboardEarn.core.slippageTolerance")}>
        {formatBasisPoints(sent, locale)}
      </DetailRow>
    );
  }
  if (form.slippage === undefined) return null;
  const help = t("DashboardEarn.core.slippageWithdrawHelp", {
    provider:
      strategy.provider === undefined
        ? t("DashboardEarn.core.consentProviderFallback")
        : earnProviderLabel(strategy.provider),
  });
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
        choice={form.slippage}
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
