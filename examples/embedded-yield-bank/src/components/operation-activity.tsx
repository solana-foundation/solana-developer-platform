import { LandmarkIcon, PiggyBankIcon } from "lucide-react";
import type { EarnOperation } from "@/lib/core-operation";
import { formatDate, formatTokenAmount } from "@/lib/format";
import { isTransferVisible, requestedAmount } from "@/lib/transfer";
import { TransferBadge, TransferProgressBar } from "./transfer-status";

/**
 * Every transfer the customer approved, newest first, each showing where it is.
 * Selecting one opens it in the transfer dialog.
 */
export function OperationActivity({
  operations,
  confirming,
  token,
  onOpen,
}: {
  operations: readonly EarnOperation[];
  confirming: ReadonlySet<string>;
  token: { mint: string; symbol: string };
  onOpen: (operation: EarnOperation) => void;
}) {
  const transfers = operations.filter((operation) =>
    isTransferVisible(operation, confirming.has(operation.id))
  );
  if (transfers.length === 0) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">Activity</h2>
      <ul className="divide-y overflow-hidden rounded-2xl border">
        {transfers.map((operation) => (
          <TransferRow
            key={operation.id}
            operation={operation}
            token={token}
            onOpen={onOpen}
          />
        ))}
      </ul>
    </section>
  );
}

function TransferRow({
  operation,
  token,
  onOpen,
}: {
  operation: EarnOperation;
  token: { mint: string; symbol: string };
  onOpen: (operation: EarnOperation) => void;
}) {
  const deposit = operation.kind === "earn.deposit";
  const Icon = deposit ? PiggyBankIcon : LandmarkIcon;
  const format = (amount: { mint: string; value: string }) =>
    formatTokenAmount(amount, token);
  const amount =
    operation.status === "completed"
      ? settledLabel(operation, format)
      : requestedAmount(operation, format);
  return (
    <li className="relative animate-in fade-in-0 slide-in-from-top-1 duration-300 ease-out">
      <button
        type="button"
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:bg-muted/60"
        onClick={() => onOpen(operation)}
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted">
          <Icon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">
            {deposit ? "To savings" : "To checking"}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {formatDate(operation.createdAt)}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className="text-sm font-medium tabular-nums">{amount}</span>
          <TransferBadge operation={operation} />
        </span>
      </button>
      {/* Drawn over the row's padding, so it comes and goes without moving anything. */}
      <div className="pointer-events-none absolute inset-x-4 bottom-1.5">
        <TransferProgressBar operation={operation} />
      </div>
    </li>
  );
}

/**
 * What a completed transfer settled, or a dash while SDP has not observed it.
 * Never the requested amount, and recovered shares never read as dollars.
 */
function settledLabel(
  operation: EarnOperation,
  format: (amount: { mint: string; value: string }) => string
): string {
  const settled = operation.result?.settledAmount;
  return settled ? format(settled) : "—";
}
