import { ArrowUpRightIcon } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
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
import type {
  DashboardController,
  TransferDirection,
} from "@/hooks/use-dashboard-controller";
import type { EarnOperation } from "@/lib/core-operation";
import { addDecimals, isPositiveDecimal } from "@/lib/decimal";
import {
  currencyPrefix,
  formatAmount,
  formatApy,
  formatTokenAmount,
} from "@/lib/format";
import {
  isTransferVisible,
  requestedAmount,
  transferProgress,
} from "@/lib/transfer";
import { cn } from "@/lib/utils";
import type { DashboardData } from "@/types";
import { TransferBadge, TransferSteps } from "./transfer-status";

export interface TransferFlow {
  /** Increments on every open, so each one starts fresh. */
  session: number;
  direction: TransferDirection;
  /** Opens an existing transfer on its progress instead of a new one. */
  operationId?: string;
}

type Phase = "amount" | "review" | "progress";

type TransferActions = Pick<
  DashboardController,
  "confirming" | "prepare" | "chooseRoute" | "discard" | "confirm"
>;

const SHARE_DIGITS = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 4,
});

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

/** Re-renders when `expiresAt` passes, so expired terms can't be confirmed. */
function useExpired(expiresAt: string | null): boolean {
  const deadline = expiresAt === null ? null : Date.parse(expiresAt);
  const [expired, setExpired] = useState(
    () => deadline !== null && deadline <= Date.now()
  );
  useEffect(() => {
    if (deadline === null) {
      setExpired(false);
      return;
    }
    const remaining = deadline - Date.now();
    setExpired(remaining <= 0);
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return expired;
}

/**
 * One dialog for a whole transfer: the amount, SDP's live terms, then the
 * transfer's progress. Terms are prepared after the customer asks for them
 * and only an explicit confirmation signs. Closing never stops a transfer in
 * flight; the activity feed keeps showing it.
 */
export function TransferDialog({
  flow,
  open,
  onOpenChange,
  data,
  actions,
}: {
  flow: TransferFlow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: DashboardData;
  actions: TransferActions;
}) {
  const saving = flow.direction === "to-savings";
  const { token, savings, checking } = data;
  const { strategy } = savings;
  const available = saving ? checking.balance : savings.balance;
  const prefix = currencyPrefix(token.symbol);
  const [phase, setPhase] = useState<Phase>(
    flow.operationId ? "progress" : "amount"
  );
  const [amount, setAmount] = useState("");
  const [operationId, setOperationId] = useState(flow.operationId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Bumped whenever the customer leaves a review, so a late preparation is discarded.
  const generation = useRef(0);
  // A submission can fail after the customer closed the dialog.
  const isOpen = useRef(open);
  useEffect(() => {
    isOpen.current = open;
  }, [open]);

  const operation =
    operationId === undefined
      ? undefined
      : data.operations.find((item) => item.id === operationId);
  const next = operation?.nextAction;
  const expired = useExpired(operation?.terms.expiresAt ?? null);
  const signable =
    operation?.status === "prepared" &&
    (next?.type === "sign_transaction" || next?.type === "submit");
  const confirming = operation ? actions.confirming.has(operation.id) : false;
  const format = (value: { mint: string; value: string }) =>
    formatTokenAmount(value, token);
  // A review whose submission SDP accepted after all (a lost response) is a transfer now.
  const view: Phase =
    phase === "review" && operation && isTransferVisible(operation, false)
      ? "progress"
      : phase;

  const trimmed = amount.trim();
  const amountValid = isPositiveDecimal(trimmed);
  const overBalance =
    amountValid &&
    available !== undefined &&
    addDecimals([available, `-${trimmed}`]).startsWith("-");

  async function startReview() {
    if (!amountValid || overBalance) return;
    // New terms replace any earlier preparation, which is discarded.
    abandonReview();
    const ticket = generation.current;
    setPhase("review");
    setOperationId(undefined);
    setError(undefined);
    setBusy(true);
    try {
      const prepared = await actions.prepare(flow.direction, trimmed);
      if (ticket !== generation.current) {
        void actions.discard(prepared);
        return;
      }
      setOperationId(prepared.id);
    } catch (caught) {
      if (ticket === generation.current)
        setError(errorMessage(caught, "Could not get terms for this transfer"));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }

  /** Walking away from a review discards its preparation, best effort. */
  function abandonReview() {
    generation.current += 1;
    if (operation?.status === "prepared" && !confirming)
      void actions.discard(operation);
  }

  function back() {
    abandonReview();
    setOperationId(undefined);
    setError(undefined);
    setBusy(false);
    setPhase("amount");
  }

  async function chooseRoute(optionId: string) {
    if (!operation || busy) return;
    const ticket = generation.current;
    setError(undefined);
    setBusy(true);
    try {
      await actions.chooseRoute(operation, optionId);
    } catch (caught) {
      if (ticket === generation.current)
        setError(errorMessage(caught, "Could not prepare this route"));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }

  async function confirm() {
    if (!operation || !signable || expired || busy) return;
    setPhase("progress");
    setError(undefined);
    setBusy(true);
    try {
      await actions.confirm(operation);
    } catch (caught) {
      // Back to the terms, where confirming again retries the same saved action.
      const message = errorMessage(caught, "Could not submit this transfer");
      setPhase("review");
      setError(message);
      if (!isOpen.current)
        toast.error("Transfer not submitted", { description: message });
    } finally {
      setBusy(false);
    }
  }

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen && view === "review") abandonReview();
    onOpenChange(nextOpen);
  }

  function submitAmount(event: FormEvent) {
    event.preventDefault();
    void startReview();
  }

  const shownAmount = withoutPrefix(
    trimmed
      ? formatAmount(trimmed, token.symbol)
      : operation
        ? requestedAmount(operation, format)
        : "",
    prefix
  );

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="max-h-[calc(100svh-2rem)] gap-5 overflow-y-auto sm:max-w-md">
        <form className="contents" onSubmit={submitAmount}>
          <DialogHeader>
            <DialogTitle>
              {dialogTitle(view, saving, operation, shownAmount, prefix)}
            </DialogTitle>
            <DialogDescription>
              {saving
                ? `From checking into ${strategy.name}.`
                : `From ${strategy.name} to checking.`}
            </DialogDescription>
          </DialogHeader>

          {view === "amount" ? (
            <AmountInput
              amount={amount}
              available={available}
              prefix={prefix}
              invalid={overBalance}
              onAmountChange={setAmount}
            />
          ) : (
            <AmountDisplay prefix={prefix} value={shownAmount}>
              {view === "review" ? (
                <Button type="button" variant="ghost" size="sm" onClick={back}>
                  Edit
                </Button>
              ) : operation ? (
                <span aria-live="polite" className="flex">
                  <TransferBadge operation={operation} />
                </span>
              ) : null}
            </AmountDisplay>
          )}

          {/* Every phase keeps this footprint, so the dialog never jumps. */}
          <div
            key={view}
            className="flex min-h-[138px] flex-col gap-3 animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out"
          >
            {view === "amount" ? (
              <AmountSummary
                saving={saving}
                available={available}
                symbol={token.symbol}
                overBalance={overBalance}
                data={data}
              />
            ) : null}
            {view === "review" ? (
              <ReviewTerms
                operation={operation}
                loading={busy}
                expired={expired}
                saving={saving}
                format={format}
                shareMint={strategy.shareMint}
                onChooseRoute={(optionId) => void chooseRoute(optionId)}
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
            {view === "progress" && operation?.error ? (
              <p className="text-sm text-destructive" role="alert">
                {operation.error.message}
              </p>
            ) : null}
          </div>

          <DialogFooter className="sm:items-center">
            {view === "amount" ? (
              <>
                <DialogClose asChild>
                  <Button type="button" variant="outline">
                    Cancel
                  </Button>
                </DialogClose>
                <Button type="submit" disabled={!amountValid || overBalance}>
                  Review
                </Button>
              </>
            ) : null}
            {view === "review" ? (
              <ReviewActions
                operation={operation}
                busy={busy}
                expired={expired}
                signable={signable}
                onBack={back}
                onRetry={() => void startReview()}
                onConfirm={() => void confirm()}
              />
            ) : null}
            {view === "progress" ? (
              <ProgressActions
                operation={operation}
                cluster={data.wallet.cluster}
              />
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function withoutPrefix(value: string, prefix: string): string {
  return prefix && value.startsWith(prefix)
    ? value.slice(prefix.length)
    : value;
}

function dialogTitle(
  phase: Phase,
  saving: boolean,
  operation: EarnOperation | undefined,
  amount: string,
  prefix: string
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
      return `Moving ${prefix}${amount} to ${destination}`;
  }
}

function settledDetail(
  operation: EarnOperation,
  format: (value: { mint: string; value: string }) => string
): string | undefined {
  const settled = operation.result?.settledAmount;
  return operation.status === "completed" && settled
    ? format(settled)
    : undefined;
}

const AMOUNT_BOX =
  "relative flex h-14 w-full items-center rounded-xl text-2xl font-semibold tracking-tight tabular-nums";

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
    <div className={AMOUNT_BOX}>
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
        "justify-between border border-transparent bg-muted/60 pr-2.5",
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
      <span className="min-w-0 truncate">{value}</span>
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
    <div className="flex items-center justify-between gap-4 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right tabular-nums">{children}</dd>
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
          {formatApy(
            strategy.rate
              ? (strategy.rate.value ?? undefined)
              : strategy.currentApy
          )}
        </SummaryRow>
      ) : (
        <SummaryRow label="Arrives">
          {strategy.liquidityTerm === "instant"
            ? "Right away"
            : strategy.redemptionDelayDays
              ? `In about ${strategy.redemptionDelayDays} days`
              : "When the provider pays out"}
        </SummaryRow>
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
  shareMint,
  onChooseRoute,
}: {
  operation: EarnOperation | undefined;
  loading: boolean;
  expired: boolean;
  saving: boolean;
  format: (value: { mint: string; value: string }) => string;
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
  const share = (value: { mint: string; value: string }) =>
    shareMint !== undefined && value.mint === shareMint
      ? `${SHARE_DIGITS.format(Number(value.value))} ${Number(value.value) === 1 ? "share" : "shares"}`
      : format(value);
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
          {estimate ? `≈ ${share(estimate)}` : "Not quoted"}
        </SummaryRow>
        {minimum ? (
          <SummaryRow label="At least">{share(minimum)}</SummaryRow>
        ) : null}
        <SummaryRow label="Fees">
          {fees === null
            ? "Not yet known"
            : fees.length
              ? fees.map(format).join(", ")
              : "None"}
        </SummaryRow>
        {!saving && operation.terms.description ? (
          <SummaryRow label="Route">{operation.terms.description}</SummaryRow>
        ) : null}
      </dl>
      {expired ? (
        <p className="text-sm text-muted-foreground">
          These terms expired. Get new ones to continue.
        </p>
      ) : null}
    </>
  );
}

function ReviewActions({
  operation,
  busy,
  expired,
  signable,
  onBack,
  onRetry,
  onConfirm,
}: {
  operation: EarnOperation | undefined;
  busy: boolean;
  expired: boolean;
  signable: boolean;
  onBack: () => void;
  onRetry: () => void;
  onConfirm: () => void;
}) {
  const failed = !busy && !operation;
  return (
    <>
      <Button type="button" variant="outline" onClick={onBack}>
        Back
      </Button>
      {failed || (expired && signable) ? (
        <Button type="button" onClick={onRetry}>
          {failed ? "Try again" : "Get new terms"}
        </Button>
      ) : (
        <Button
          type="button"
          disabled={busy || !signable}
          aria-busy={busy}
          onClick={onConfirm}
        >
          Confirm
        </Button>
      )}
    </>
  );
}

function explorerUrl(
  signature: string,
  cluster: DashboardData["wallet"]["cluster"]
): string {
  const query = cluster === "devnet" ? "?cluster=devnet" : "";
  return `https://explorer.solana.com/tx/${signature}${query}`;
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
