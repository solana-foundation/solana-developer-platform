import {
  CopyIcon,
  LandmarkIcon,
  PiggyBankIcon,
  RefreshCwIcon,
} from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  type SVGProps,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  DashboardController,
  TransferDirection,
} from "@/hooks/use-dashboard-controller";
import type { TransferFlow } from "@/hooks/use-transfer-flow";
import { useTweenedNumber } from "@/hooks/use-tweened-number";
import {
  type EarnOperation,
  isOperationActive,
  isOperationInFlight,
} from "@/lib/core-operation";
import {
  formatAmount,
  formatApy,
  formatDate,
  formatTime,
  formatTokenAmount,
  roundsToZero,
  shortAddress,
} from "@/lib/format";
import { canDeposit, strategyApy } from "@/lib/strategy";
import {
  isTransferVisible,
  requestedAmount,
  settledNotice,
  transferProgress,
} from "@/lib/transfer";
import { cn } from "@/lib/utils";
import type { DashboardData } from "@/types";
import { OperationActivity } from "./operation-activity";
import { TransferDialog } from "./transfer-dialog";

interface OverviewDashboardProps {
  data: DashboardData;
  refreshing: boolean;
  onRefresh: () => void;
  actions: Pick<
    DashboardController,
    "confirming" | "prepare" | "chooseRoute" | "discard" | "confirm"
  >;
}

export function OverviewDashboard({
  data,
  refreshing,
  onRefresh,
  actions,
}: OverviewDashboardProps) {
  const { token, checking, savings, wallet, connection } = data;
  const { strategy } = savings;
  const [flow, setFlow] = useState<TransferFlow>();
  const [open, setOpen] = useState(false);
  // The operation the dialog shows, so only its own outcome skips a toast.
  const [shownId, setShownId] = useState<string>();
  const moving = data.operations.filter(
    (operation) =>
      isTransferVisible(operation, actions.confirming.has(operation.id)) &&
      transferProgress(operation).outcome === "pending"
  );
  useSettledToasts(
    data.operations,
    actions.confirming,
    open ? shownId : undefined,
    token
  );

  function openTransfer(direction: TransferDirection, operationId?: string) {
    setFlow((current) => ({
      session: (current?.session ?? 0) + 1,
      direction,
      operationId,
    }));
    setShownId(operationId);
    setOpen(true);
  }

  async function copyWalletAddress() {
    try {
      await navigator.clipboard.writeText(wallet.address);
      toast.success("Wallet address copied");
    } catch {
      toast.error("Could not copy the wallet address");
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-5 py-8 sm:px-8 sm:py-10 xl:py-12">
      <header className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-[-0.03em] sm:text-[28px]">
            Welcome back, Alex
          </h1>
          <p className="text-sm text-muted-foreground">
            Here is where your money stands today.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-muted-foreground"
          aria-label="Refresh balances"
          onClick={onRefresh}
          disabled={refreshing}
        >
          <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
        </Button>
      </header>

      <section className="flex flex-col gap-6">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            <span>Total balance</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground/60 tabular-nums transition-colors hover:text-foreground"
              aria-label={`Copy wallet address ${wallet.address}`}
              title={wallet.address}
              onClick={() => void copyWalletAddress()}
            >
              {shortAddress(wallet.address)}
              <CopyIcon className="size-3" />
            </button>
          </div>
          <span className="text-5xl font-semibold tracking-[-0.045em] tabular-nums sm:text-6xl">
            <TweenedAmount
              value={data.total ?? checking.balance}
              symbol={token.symbol}
            />
          </span>
          {/* Fixed height so the buttons below never jump when this toggles. */}
          <TotalBalanceStatus
            moving={moving}
            total={data.total}
            token={token}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <TransferButton
            label="Move to savings"
            variant="default"
            disabledReason={depositDisabledReason(
              canDeposit(strategy),
              checking.balance
            )}
            onClick={() => openTransfer("to-savings")}
          />
          <TransferButton
            label="Move to checking"
            variant="outline"
            disabledReason={withdrawDisabledReason(savings)}
            onClick={() => openTransfer("to-checking")}
          />
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-2">
        <AccountCard
          icon={LandmarkIcon}
          name="Checking"
          amount={
            <TweenedAmount value={checking.balance} symbol={token.symbol} />
          }
          detail="Available now"
          footer={`${token.symbol} on Solana`}
        />
        <AccountCard
          icon={PiggyBankIcon}
          name="Savings"
          badge={formatApy(strategyApy(strategy))}
          amount={
            savings.balance === undefined ? (
              "—"
            ) : (
              <TweenedAmount value={savings.balance} symbol={token.symbol} />
            )
          }
          {...savingsDetail(savings, token.symbol, moving.length > 0)}
          footer={savingsFooter(savings)}
        />
      </section>

      <OperationActivity
        operations={data.operations}
        confirming={actions.confirming}
        token={token}
        onOpen={(operation) =>
          openTransfer(
            operation.kind === "earn.deposit" ? "to-savings" : "to-checking",
            operation.id
          )
        }
      />

      <footer className="flex flex-wrap items-center gap-x-2 border-t pt-5 text-xs text-muted-foreground">
        <span className="flex items-center gap-2">
          <span className="status-dot text-success" />
          Solana {wallet.cluster === "mainnet-beta" ? "mainnet" : "devnet"}
        </span>
        <Dot />
        Updated {formatTime(connection.checkedAt)}
      </footer>

      {flow ? (
        <TransferDialog
          key={flow.session}
          flow={flow}
          open={open}
          onOpenChange={setOpen}
          onOperation={setShownId}
          data={data}
          actions={actions}
        />
      ) : null}
    </div>
  );
}

/** A balance that glides to each new reading. */
function TweenedAmount({ value, symbol }: { value: string; symbol: string }) {
  const shown = useTweenedNumber(Number(value));
  return formatAmount(String(shown), symbol);
}

/**
 * Tell the customer when a transfer finishes, unless the open dialog shows
 * that transfer. A confirmed preparation that goes straight to a final status
 * counts as moving.
 */
function useSettledToasts(
  operations: readonly EarnOperation[],
  confirming: ReadonlySet<string>,
  shownId: string | undefined,
  token: DashboardData["token"]
) {
  const moving = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const before = moving.current;
    if (before !== null) {
      for (const operation of operations) {
        if (
          !before.has(operation.id) ||
          isOperationActive(operation) ||
          operation.id === shownId
        )
          continue;
        const notice = settledNotice(
          operation,
          requestedAmount(operation, (value) => formatTokenAmount(value, token))
        );
        if (notice)
          toast[notice.tone](notice.title, { description: notice.description });
      }
    }
    moving.current = new Set(
      operations
        .filter(
          (operation) =>
            isOperationInFlight(operation) || confirming.has(operation.id)
        )
        .map((operation) => operation.id)
    );
  }, [operations, confirming, shownId, token]);
}

function TransferButton({
  label,
  variant,
  disabledReason,
  onClick,
}: {
  label: string;
  variant?: "default" | "outline";
  disabledReason: string | undefined;
  onClick: () => void;
}) {
  const button = (
    <Button
      type="button"
      variant={variant}
      size="lg"
      className="px-4"
      disabled={Boolean(disabledReason)}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  return disabledReason ? (
    <span className="inline-flex" title={disabledReason}>
      {button}
    </span>
  ) : (
    button
  );
}

function TotalBalanceStatus({
  moving,
  total,
  token,
}: {
  moving: EarnOperation[];
  total?: string;
  token: DashboardData["token"];
}) {
  if (moving.length) {
    return (
      <span className="flex min-h-5 items-center text-sm text-muted-foreground">
        <Badge
          variant="outline"
          className="status-warning animate-in fade-in-0 duration-200"
        >
          <span className="status-dot status-dot-live" />
          {movingCopy(moving, token)}
        </Badge>
      </span>
    );
  }
  return (
    <span className="flex min-h-5 items-center text-sm text-muted-foreground">
      {total === undefined
        ? "Savings is being valued. Checking is shown for now."
        : null}
    </span>
  );
}

function movingCopy(
  moving: EarnOperation[],
  token: DashboardData["token"]
): string {
  const [operation] = moving;
  if (moving.length > 1 || !operation)
    return `${moving.length} transfers in progress`;
  const amount = requestedAmount(operation, (value) =>
    formatTokenAmount(value, token)
  );
  return operation.kind === "earn.deposit"
    ? `Moving ${amount} to savings`
    : `Moving ${amount} to checking`;
}

function depositDisabledReason(
  depositsOpen: boolean,
  checkingBalance: string
): string | undefined {
  if (!depositsOpen) return "Savings is not accepting deposits right now";
  if (checkingBalance === "0") return "Add funds to checking first";
  return undefined;
}

function withdrawDisabledReason(
  savings: DashboardData["savings"]
): string | undefined {
  if (!savings.position) return "Savings is empty";
  if (savings.balance === undefined) return "Savings balance is unavailable";
  return undefined;
}

function savingsFooter(savings: DashboardData["savings"]): string {
  const { strategy } = savings;
  const timestamp = strategy.rate?.observedAt
    ? Date.parse(strategy.rate.observedAt)
    : Number.NaN;
  const observation = Number.isFinite(timestamp)
    ? `observed ${formatDate(new Date(timestamp).toISOString())}`
    : "observation time unavailable";
  return `${strategy.name} · Provider-reported APY, ${observation}`;
}

function Dot() {
  return <span aria-hidden="true">·</span>;
}

function savingsDetail(
  savings: DashboardData["savings"],
  symbol: string,
  earningsUpdating: boolean
): { detail: string; positive?: boolean } {
  if (savings.position === null && savings.earned === "0")
    return { detail: "Start earning with your first transfer" };
  if (savings.earned === undefined) {
    return {
      detail: earningsUpdating
        ? "Earnings accrue automatically"
        : "Earnings unavailable",
    };
  }
  if (roundsToZero(savings.earned)) return { detail: "Nothing earned yet" };
  return {
    detail: `${formatAmount(savings.earned, symbol, { signed: true })} earned`,
    positive: !savings.earned.startsWith("-"),
  };
}

function AccountCard({
  icon: Icon,
  name,
  badge,
  amount,
  detail,
  positive = false,
  footer,
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  name: string;
  badge?: string;
  amount: ReactNode;
  detail: string;
  positive?: boolean;
  footer: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-6 rounded-2xl border p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-full bg-muted">
            <Icon className="size-4" />
          </span>
          <span className="text-sm font-medium">{name}</span>
        </div>
        {badge ? (
          <Badge variant="outline" className="status-success">
            {badge}
          </Badge>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-[28px] font-semibold tracking-[-0.03em] tabular-nums">
          {amount}
        </span>
        <span
          className={cn(
            "text-sm",
            positive ? "text-success" : "text-muted-foreground"
          )}
        >
          {detail}
        </span>
      </div>
      <span className="truncate text-xs text-muted-foreground" title={footer}>
        {footer}
      </span>
    </div>
  );
}
