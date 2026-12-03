import { CheckIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { EarnOperation } from "@/lib/core-operation";
import {
  TRANSFER_STEP_COUNT,
  type TransferProgress,
  transferProgress,
  transferStatusLabel,
  transferStepLabels,
} from "@/lib/transfer";
import { cn } from "@/lib/utils";

const OUTCOME_TONE = {
  pending: "status-warning",
  completed: "status-success",
  failed: "status-destructive",
  cancelled: "",
} as const satisfies Record<TransferProgress["outcome"], string>;

const BAR_TONE = {
  pending: "bg-warning/70",
  completed: "bg-success/70",
  failed: "bg-destructive/60",
  cancelled: "bg-muted-foreground/40",
} as const satisfies Record<TransferProgress["outcome"], string>;

/** A transfer's state as a dot badge: amber and breathing while it moves. */
export function TransferBadge({ operation }: { operation: EarnOperation }) {
  const { outcome } = transferProgress(operation);
  return (
    <Badge variant="outline" className={OUTCOME_TONE[outcome]}>
      <span
        className={cn(
          "status-dot",
          outcome === "pending" && "status-dot-live",
          outcome === "cancelled" && "text-muted-foreground"
        )}
      />
      {transferStatusLabel(operation)}
    </Badge>
  );
}

/**
 * How far a transfer in flight has come. It fills by transform and fades out
 * once the transfer ends, so it never shifts layout.
 */
export function TransferProgressBar({
  operation,
}: {
  operation: EarnOperation;
}) {
  const { step, outcome } = transferProgress(operation);
  const pending = outcome === "pending";
  return (
    <div
      className={cn(
        "h-0.5 overflow-hidden rounded-full bg-muted transition-opacity duration-300",
        pending ? "opacity-100" : "opacity-0 delay-500"
      )}
      role="progressbar"
      aria-hidden={!pending}
      aria-label="Transfer progress"
      aria-valuemin={0}
      aria-valuemax={TRANSFER_STEP_COUNT}
      aria-valuenow={Math.min(step, TRANSFER_STEP_COUNT)}
    >
      <div
        className={cn(
          "h-full origin-left rounded-full transition-[transform,background-color] duration-500 ease-out motion-reduce:transition-none",
          BAR_TONE[outcome]
        )}
        style={{
          transform: `scaleX(${pending ? (step + 0.5) / TRANSFER_STEP_COUNT : 1})`,
        }}
      />
    </div>
  );
}

type StepState = "done" | "active" | "pending" | "failed";

function stepState(
  index: number,
  { step, outcome }: ReturnType<typeof transferProgress>
): StepState {
  if (index < step) return "done";
  if (index > step) return "pending";
  return outcome === "failed" || outcome === "cancelled" ? "failed" : "active";
}

/**
 * The four steps of a transfer, each with its state. The last step can carry
 * a detail, such as the settled amount.
 */
export function TransferSteps({
  operation,
  detail,
}: {
  operation: EarnOperation;
  detail?: string;
}) {
  const progress = transferProgress(operation);
  const labels = transferStepLabels(operation);
  return (
    <ol className="flex flex-col">
      {labels.map((label, index) => {
        const state = stepState(index, progress);
        const last = index === labels.length - 1;
        return (
          <li key={label} className="relative flex items-center gap-3 py-1.5">
            {last ? null : (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-[calc(50%+12px)] left-[9.5px] h-[calc(100%-24px)] w-px transition-colors duration-300",
                  state === "done" ? "bg-success/40" : "bg-border"
                )}
              />
            )}
            <StepIcon state={state} />
            <span
              className={cn(
                "flex-1 text-sm transition-colors duration-200",
                state === "pending" && "text-muted-foreground",
                state === "active" && "font-medium",
                state === "failed" && "font-medium text-destructive"
              )}
            >
              {label}
              <span className="sr-only">{` (${state})`}</span>
            </span>
            {last && detail ? (
              <span className="text-sm tabular-nums text-muted-foreground animate-in fade-in-0 duration-300">
                {detail}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function StepIcon({ state }: { state: StepState }) {
  switch (state) {
    case "done":
      return (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-success text-white animate-in zoom-in-50 fade-in-0 duration-200 ease-out">
          <CheckIcon className="size-3" strokeWidth={3} />
        </span>
      );
    case "active":
      return (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-warning/30 bg-warning/5">
          <LoaderCircleIcon className="size-3 animate-spin text-warning motion-reduce:animate-none" />
        </span>
      );
    case "failed":
      return (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-destructive text-white animate-in zoom-in-50 duration-200">
          <XIcon className="size-3" strokeWidth={3} />
        </span>
      );
    case "pending":
      return (
        <span className="size-5 shrink-0 rounded-full border border-border bg-background" />
      );
    default: {
      const unknownState: never = state;
      throw new Error(`Unknown step state: ${unknownState}`);
    }
  }
}
