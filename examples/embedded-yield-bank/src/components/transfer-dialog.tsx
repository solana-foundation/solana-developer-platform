import { ArrowUpRightIcon } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type TransferActions,
  type TransferFlow,
  type TransferFlowState,
  type TransferStage,
  type TransferView,
  useTransferFlow,
} from "@/hooks/use-transfer-flow";
import { type EarnOperation, preparedRoute } from "@/lib/core-operation";
import { isPositiveDecimal } from "@/lib/decimal";
import {
  currencyPrefix,
  formatAmount,
  formatApy,
  formatExactDecimal,
  formatExactShares,
  formatQueueTerms,
  formatTokenAmount,
} from "@/lib/format";
import { strategyApy } from "@/lib/strategy";
import { requestedQuantity, transferProgress } from "@/lib/transfer";
import { cn } from "@/lib/utils";
import type { DashboardData } from "@/types";
import { TransferBadge, TransferSteps } from "./transfer-status";

const SHARE_DIGITS = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 4,
});

type FormatAmount = (value: { mint: string; value: string }) => string;

/**
 * One dialog for a whole transfer: the amount, SDP's live terms, then the
 * transfer's progress. Closing never stops a transfer in flight; the activity
 * feed keeps showing it.
 */
export function TransferDialog({
  flow,
  open,
  onOpenChange,
  onOperation,
  data,
  actions,
}: {
  flow: TransferFlow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOperation: (operationId: string | undefined) => void;
  data: DashboardData;
  actions: TransferActions;
}) {
  const state = useTransferFlow({
    flow,
    open,
    onOpenChange,
    onOperation,
    data,
    actions,
  });
  const saving = flow.direction === "to-savings";
  const { strategy } = data.savings;
  const format: FormatAmount = (value) => formatTokenAmount(value, data.token);
  const shown = displayedAmount(state, data.token);
  const prefix = shown.money ? currencyPrefix(data.token.symbol) : "";

  function submitAmount(event: FormEvent) {
    event.preventDefault();
    void state.startReview();
  }

  return (
    <Dialog open={open} onOpenChange={state.changeOpen}>
      <DialogContent className="max-h-[calc(100svh-2rem)] gap-5 overflow-y-auto sm:max-w-md">
        <form className="contents" onSubmit={submitAmount}>
          <DialogHeader>
            <DialogTitle>
              {dialogTitle(
                state.view,
                saving,
                state.operation,
                `${prefix}${shown.text}`
              )}
            </DialogTitle>
            <DialogDescription>
              {saving
                ? `From checking into ${strategy.name}.`
                : `From ${strategy.name} to checking.`}
            </DialogDescription>
          </DialogHeader>
          <TransferHero
            state={state}
            inputPrefix={currencyPrefix(data.token.symbol)}
            prefix={prefix}
            shownAmount={shown.text}
          />
          {/* Every phase keeps this footprint, so the dialog never jumps. */}
          <div
            key={state.view}
            className="flex min-h-[138px] flex-col gap-3 animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out"
          >
            <TransferBody
              state={state}
              data={data}
              saving={saving}
              format={format}
            />
          </div>
          <DialogFooter className="sm:items-center">
            <TransferFooter state={state} cluster={data.wallet.cluster} />
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface ShownAmount {
  text: string;
  /** Whether it is account-token money shown after the box's currency sign. */
  money: boolean;
}

/** An exact amount of the account token; dollar stablecoins take the box's "$". */
function exactMoney(value: string, symbol: string): ShownAmount {
  const digits = formatExactDecimal(value);
  return currencyPrefix(symbol)
    ? { text: digits, money: true }
    : { text: `${digits} ${symbol}`, money: false };
}

/** The locked amount: exactly what was typed, else what the transfer names. */
function displayedAmount(
  state: TransferFlowState,
  token: DashboardData["token"]
): ShownAmount {
  if (state.trimmed) return exactMoney(state.trimmed, token.symbol);
  if (!state.operation) return { text: "", money: false };
  const quantity = requestedQuantity(state.operation);
  switch (quantity.kind) {
    case "token":
      return quantity.amount.mint === token.mint
        ? exactMoney(quantity.amount.value, token.symbol)
        : { text: formatTokenAmount(quantity.amount, token), money: false };
    case "all":
      return { text: "All holdings", money: false };
    case "shares":
      return { text: `${quantity.value} shares`, money: false };
    default: {
      const unknownQuantity: never = quantity;
      throw new Error(`Unknown quantity: ${JSON.stringify(unknownQuantity)}`);
    }
  }
}

/** The amount: an input while it is chosen, locked in the same box after. */
function TransferHero({
  state,
  inputPrefix,
  prefix,
  shownAmount,
}: {
  state: TransferFlowState;
  inputPrefix: string;
  prefix: string;
  shownAmount: string;
}) {
  if (state.view === "amount") {
    return (
      <AmountInput
        amount={state.amount}
        available={state.available}
        prefix={inputPrefix}
        invalid={state.overBalance}
        onAmountChange={state.setAmount}
      />
    );
  }
  return (
    <AmountDisplay prefix={prefix} value={shownAmount}>
      <HeroAccessory state={state} />
    </AmountDisplay>
  );
}

/**
 * Beside the locked amount: a way back while reviewing, then the live status.
 * A failed submission may still go through, so it offers no way back.
 */
function HeroAccessory({ state }: { state: TransferFlowState }) {
  if (state.view === "review") {
    if (state.submitFailed) return null;
    return (
      <Button type="button" variant="ghost" size="sm" onClick={state.back}>
        Edit
      </Button>
    );
  }
  if (!state.operation) return null;
  return (
    <span aria-live="polite" className="flex">
      <TransferBadge operation={state.operation} />
    </span>
  );
}

function TransferBody({
  state,
  data,
  saving,
  format,
}: {
  state: TransferFlowState;
  data: DashboardData;
  saving: boolean;
  format: FormatAmount;
}) {
  const { view, operation } = state;
  // A stage's error belongs to its review; once SDP has the transfer, its own error shows.
  const error = view === "review" ? stageError(state.stage) : undefined;
  return (
    <>
      {view === "amount" ? (
        <AmountSummary
          saving={saving}
          available={state.available}
          symbol={data.token.symbol}
          overBalance={state.overBalance}
          data={data}
        />
      ) : null}
      {view === "review" ? (
        <ReviewTerms
          operation={operation}
          loading={state.busy}
          expired={state.expired && !state.submitFailed}
          saving={saving}
          format={format}
          formatEstimate={(value) =>
            value.mint === data.token.mint
              ? formatAmount(value.value, data.token.symbol)
              : format(value)
          }
          shareMint={data.savings.strategy.shareMint}
          onChooseRoute={(optionId) => void state.chooseRoute(optionId)}
        />
      ) : null}
      {view === "progress" && operation ? (
        <TransferSteps
          operation={operation}
          detail={settledDetail(operation, format)}
        />
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {state.retrying ? (
        <p className="text-sm text-muted-foreground">
          It will retry automatically, so you can close this.
        </p>
      ) : null}
      {view === "progress" && operation?.error ? (
        <p className="text-sm text-destructive" role="alert">
          {operation.error.message}
        </p>
      ) : null}
    </>
  );
}

function TransferFooter({
  state,
  cluster,
}: {
  state: TransferFlowState;
  cluster: DashboardData["wallet"]["cluster"];
}) {
  switch (state.view) {
    case "amount":
      return (
        <>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="submit"
            disabled={!state.amountValid || state.overBalance}
          >
            Review
          </Button>
        </>
      );
    case "review":
      return state.submitFailed ? (
        <SubmitRetryActions
          busy={state.busy}
          signable={state.signable}
          onConfirm={() => void state.confirm()}
        />
      ) : (
        <ReviewActions
          unprepared={state.stage.phase === "unprepared"}
          busy={state.busy}
          expired={state.expired}
          signable={state.signable}
          onBack={state.back}
          onRetry={() => void state.startReview()}
          onConfirm={() => void state.confirm()}
        />
      );
    case "progress":
      return <ProgressActions operation={state.operation} cluster={cluster} />;
    default: {
      const unknownView: never = state.view;
      throw new Error(`Unknown transfer phase: ${unknownView}`);
    }
  }
}

/** The error a stage carries, if any. */
function stageError(stage: TransferStage): string | undefined {
  switch (stage.phase) {
    case "unprepared":
    case "terms":
      return stage.error;
    case "amount":
    case "preparing":
    case "progress":
      return undefined;
    default: {
      const unknownStage: never = stage;
      throw new Error(
        `Unknown transfer stage: ${JSON.stringify(unknownStage)}`
      );
    }
  }
}

function dialogTitle(
  phase: TransferView,
  saving: boolean,
  operation: EarnOperation | undefined,
  amount: string
): string {
  const destination = saving ? "savings" : "checking";
  if (phase === "amount") return `Move to ${destination}`;
  if (phase === "review") return "Review transfer";
  switch (operation ? transferProgress(operation).outcome : "pending") {
    case "completed":
      return operation?.result?.settlementOutcome === "recovered"
        ? "Shares recovered"
        : `Moved to ${destination}`;
    case "failed":
      return "Transfer failed";
    case "cancelled":
      return "Transfer returned";
    default:
      return `Moving ${amount} to ${destination}`;
  }
}

function settledDetail(
  operation: EarnOperation,
  format: FormatAmount
): string | undefined {
  const settled = operation.result?.settledAmount;
  return operation.status === "completed" && settled
    ? format(settled)
    : undefined;
}

const AMOUNT_BOX =
  "relative flex w-full items-center rounded-xl text-2xl font-semibold tracking-tight tabular-nums";

function AmountInput({
  amount,
  available,
  prefix,
  invalid,
  onAmountChange,
}: {
  amount: string;
  available: string | undefined;
  prefix: string;
  invalid: boolean;
  onAmountChange: (value: string) => void;
}) {
  const canUseMax = available !== undefined && isPositiveDecimal(available);
  return (
    <div className={cn(AMOUNT_BOX, "h-14")}>
      {prefix ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-3.5 text-muted-foreground"
        >
          {prefix}
        </span>
      ) : null}
      <Input
        aria-label="Amount"
        autoComplete="off"
        inputMode="decimal"
        placeholder="0.00"
        value={amount}
        aria-invalid={invalid}
        onChange={(event) => onAmountChange(event.target.value)}
        className={cn(
          "h-14 rounded-xl pr-16 text-2xl font-semibold tracking-tight tabular-nums md:text-2xl",
          prefix ? "pl-8" : "pl-3.5"
        )}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="absolute right-2.5 text-muted-foreground"
        disabled={!canUseMax}
        onClick={() => available && onAmountChange(available)}
      >
        Max
      </Button>
    </div>
  );
}

/** The confirmed amount, in the same box and type as the input it replaces. */
function AmountDisplay({
  prefix,
  value,
  children,
}: {
  prefix: string;
  value: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        AMOUNT_BOX,
        "min-h-14 justify-between gap-3 border border-transparent bg-muted/60 py-2 pr-2.5",
        prefix ? "pl-8" : "pl-3.5"
      )}
    >
      {prefix ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-3.5 text-muted-foreground"
        >
          {prefix}
        </span>
      ) : null}
      <span className="min-w-0 wrap-anywhere">{value}</span>
      {children}
    </div>
  );
}

function SummaryRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right tabular-nums wrap-anywhere">
        {children}
      </dd>
    </div>
  );
}

function AmountSummary({
  saving,
  available,
  symbol,
  overBalance,
  data,
}: {
  saving: boolean;
  available: string | undefined;
  symbol: string;
  overBalance: boolean;
  data: DashboardData;
}) {
  const { strategy } = data.savings;
  const source = saving ? "checking" : "savings";
  return (
    <dl className="flex flex-col gap-2.5 rounded-xl bg-muted/60 p-3.5">
      <SummaryRow label="Available">
        <span className={cn(overBalance && "text-destructive")}>
          {available === undefined
            ? "Updating"
            : `${formatAmount(available, symbol)} in ${source}`}
        </span>
      </SummaryRow>
      {saving ? (
        <SummaryRow label="Earns">
          {formatApy(strategyApy(strategy))}
        </SummaryRow>
      ) : (
        <SummaryRow label="Arrives">{arrivalLabel(strategy)}</SummaryRow>
      )}
    </dl>
  );
}

function ReviewTerms({
  operation,
  loading,
  expired,
  saving,
  format,
  formatEstimate,
  shareMint,
  onChooseRoute,
}: {
  operation: EarnOperation | undefined;
  loading: boolean;
  expired: boolean;
  saving: boolean;
  format: FormatAmount;
  formatEstimate: FormatAmount;
  shareMint: string | undefined;
  onChooseRoute: (optionId: string) => void;
}) {
  if (operation?.status !== "prepared") {
    // Structural stand-ins while SDP prepares the terms.
    return loading || !operation ? (
      <dl
        className="flex flex-col gap-2.5 rounded-xl bg-muted/60 p-3.5"
        aria-busy={loading}
      >
        {["You receive", "At least", "Fees"].map((label) => (
          <SummaryRow key={label} label={label}>
            <Skeleton className="ml-auto h-4 w-24 bg-foreground/[0.06]" />
          </SummaryRow>
        ))}
      </dl>
    ) : null;
  }
  if (operation.nextAction?.type === "select_option") {
    return (
      <fieldset className="flex flex-col gap-2" disabled={loading}>
        <legend className="mb-2 text-sm text-muted-foreground">
          Choose how to withdraw
        </legend>
        {operation.terms.options.map((option) => (
          <Button
            key={option.id}
            type="button"
            variant="outline"
            className="h-auto justify-between rounded-xl px-3.5 py-3 text-left"
            onClick={() => onChooseRoute(option.id)}
          >
            <span>{option.label}</span>
            <span className="text-muted-foreground">
              {option.settlement === "instant"
                ? "Right away"
                : "Pays out later"}
            </span>
          </Button>
        ))}
      </fieldset>
    );
  }
  const isShares = (value: { mint: string }) =>
    shareMint !== undefined && value.mint === shareMint;
  // An estimate is a quote, so it may round; the minimum is enforced, so it never does.
  const approximate = (value: { mint: string; value: string }) =>
    isShares(value) ? formatShares(value.value) : formatEstimate(value);
  const exact = (value: { mint: string; value: string }) =>
    isShares(value) ? formatExactShares(value.value) : format(value);
  const { estimate, minimum, fees } = operation.terms;
  return (
    <>
      <dl
        className={cn(
          "flex flex-col gap-2.5 rounded-xl bg-muted/60 p-3.5 transition-opacity duration-200",
          (expired || loading) && "opacity-50"
        )}
      >
        <SummaryRow label="You receive">
          {estimate ? `≈ ${approximate(estimate)}` : "Not quoted"}
        </SummaryRow>
        {minimum ? (
          <SummaryRow label="At least">{exact(minimum)}</SummaryRow>
        ) : null}
        <SummaryRow label="Fees">{feesLabel(fees, format)}</SummaryRow>
        {!saving && operation.terms.description ? (
          <SummaryRow label="Route">{operation.terms.description}</SummaryRow>
        ) : null}
      </dl>
      <DelayedRouteNote operation={operation} />
      {expired ? (
        <p className="text-sm text-muted-foreground">
          These terms expired. Get new ones to continue.
        </p>
      ) : null}
    </>
  );
}

/** SDP prepares the instant route when one is open; say so when it couldn't, with a queue's terms. */
function DelayedRouteNote({ operation }: { operation: EarnOperation }) {
  const route =
    operation.kind === "earn.withdraw" ? preparedRoute(operation) : null;
  if (route?.settlement !== "delayed") return null;
  return (
    <p className="text-sm text-muted-foreground">
      This route pays out later. The balance moves once the payout settles.
      {route.discountBps !== undefined && route.fillWindowSeconds !== undefined
        ? ` ${formatQueueTerms(route.discountBps, route.fillWindowSeconds)}`
        : null}
    </p>
  );
}

function ReviewActions({
  unprepared,
  busy,
  expired,
  signable,
  onBack,
  onRetry,
  onConfirm,
}: {
  unprepared: boolean;
  busy: boolean;
  expired: boolean;
  signable: boolean;
  onBack: () => void;
  onRetry: () => void;
  onConfirm: () => void;
}) {
  return (
    <>
      <Button type="button" variant="outline" onClick={onBack}>
        Back
      </Button>
      <ReviewPrimaryAction
        unprepared={unprepared}
        busy={busy}
        expired={expired}
        signable={signable}
        onRetry={onRetry}
        onConfirm={onConfirm}
      />
    </>
  );
}

/** When money reaches checking: the route's own timing, never a promise SDP did not make. */
function arrivalLabel(strategy: DashboardData["savings"]["strategy"]): string {
  switch (strategy.liquidityTerm) {
    case "instant":
      return "Right away";
    case "delayed":
      return strategy.redemptionDelayDays
        ? `In about ${strategy.redemptionDelayDays} days`
        : "When the provider pays out";
    default: {
      const unknownTerm: never = strategy.liquidityTerm;
      throw new Error(`Unknown liquidity term: ${unknownTerm}`);
    }
  }
}

/** Quoted fees: unknown until SDP quotes them, then each fee or none. */
function feesLabel(
  fees: EarnOperation["terms"]["fees"],
  format: FormatAmount
): string {
  if (fees === null) return "Not yet known";
  if (fees.length === 0) return "None";
  return fees.map(format).join(", ");
}

/**
 * The review's primary action: retry a failed preparation, replace expired
 * terms, or confirm the terms on screen.
 */
function ReviewPrimaryAction({
  unprepared,
  busy,
  expired,
  signable,
  onRetry,
  onConfirm,
}: {
  unprepared: boolean;
  busy: boolean;
  expired: boolean;
  signable: boolean;
  onRetry: () => void;
  onConfirm: () => void;
}) {
  if (unprepared)
    return (
      <Button type="button" onClick={onRetry}>
        Try again
      </Button>
    );
  if (expired && signable)
    return (
      <Button type="button" onClick={onRetry}>
        Get new terms
      </Button>
    );
  return (
    <Button
      type="button"
      disabled={busy || !signable}
      aria-busy={busy}
      onClick={onConfirm}
    >
      Confirm
    </Button>
  );
}

/** A strategy share count, as the review shows it. */
function formatShares(value: string): string {
  const count = Number(value);
  return `${SHARE_DIGITS.format(count)} ${count === 1 ? "share" : "shares"}`;
}

/**
 * After a failed submission only the same confirmation can run again: its
 * saved, signed submission may still go through, so closing keeps it.
 */
function SubmitRetryActions({
  busy,
  signable,
  onConfirm,
}: {
  busy: boolean;
  signable: boolean;
  onConfirm: () => void;
}) {
  return (
    <>
      <DialogClose asChild>
        <Button type="button" variant="outline">
          Close
        </Button>
      </DialogClose>
      <Button
        type="button"
        disabled={busy || !signable}
        aria-busy={busy}
        onClick={onConfirm}
      >
        Confirm again
      </Button>
    </>
  );
}

function explorerUrl(
  signature: string,
  cluster: DashboardData["wallet"]["cluster"]
): string {
  const query = cluster === "devnet" ? "?cluster=devnet" : "";
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}${query}`;
}

function ProgressActions({
  operation,
  cluster,
}: {
  operation: EarnOperation | undefined;
  cluster: DashboardData["wallet"]["cluster"];
}) {
  const signature = operation?.result?.signature;
  const done = operation ? transferProgress(operation).outcome : undefined;
  return (
    <>
      {signature ? (
        <a
          href={explorerUrl(signature, cluster)}
          target="_blank"
          rel="noreferrer"
          className="mr-auto inline-flex items-center gap-1 self-center text-sm text-muted-foreground transition-colors hover:text-foreground animate-in fade-in-0 duration-300"
        >
          View transaction
          <ArrowUpRightIcon className="size-3.5" />
        </a>
      ) : null}
      <DialogClose asChild>
        <Button
          type="button"
          variant={done === "completed" ? "default" : "outline"}
        >
          {done === "completed" ? "Done" : "Close"}
        </Button>
      </DialogClose>
    </>
  );
}
