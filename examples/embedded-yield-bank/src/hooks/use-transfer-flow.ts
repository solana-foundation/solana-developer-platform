"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  DashboardController,
  TransferDirection,
} from "@/hooks/use-dashboard-controller";
import { hasSavedSubmission } from "@/lib/core-api";
import type { EarnOperation } from "@/lib/core-operation";
import { compareDecimals, isPositiveDecimal } from "@/lib/decimal";
import { isTransferVisible } from "@/lib/transfer";
import type { DashboardData } from "@/types";

export interface TransferFlow {
  /** Increments on every open, so each one starts fresh. */
  session: number;
  direction: TransferDirection;
  /** Opens an existing transfer on its progress instead of a new one. */
  operationId?: string;
}

/**
 * Where the dialog is. Only reviewed terms can carry a submit failure: the
 * saved submission may still go through, so that stage offers confirming
 * again or closing, never discarding or new terms.
 */
export type TransferStage =
  | { phase: "amount" }
  | { phase: "preparing" }
  | { phase: "unprepared"; error: string }
  | {
      phase: "terms";
      operationId: string;
      error?: string;
      /** Set once a submission failed; `retrying` when recovery resends it. */
      failedSubmit?: { retrying: boolean };
    }
  | { phase: "progress"; operationId: string };

/** What the dialog shows: the amount, the review, or the transfer's progress. */
export type TransferView = "amount" | "review" | "progress";

export type TransferActions = Pick<
  DashboardController,
  "confirming" | "prepare" | "chooseRoute" | "discard" | "confirm"
>;

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

/** Whether the customer can confirm this preparation as it stands. */
function isSignable(operation: EarnOperation | undefined): boolean {
  const next = operation?.nextAction;
  return (
    operation?.status === "prepared" &&
    (next?.type === "sign_transaction" || next?.type === "submit")
  );
}

/** Whether a valid amount asks for more than is available. */
function exceedsBalance(amount: string, available: string | undefined) {
  return available !== undefined && compareDecimals(amount, available) > 0;
}

function stageOperationId(stage: TransferStage): string | undefined {
  switch (stage.phase) {
    case "terms":
    case "progress":
      return stage.operationId;
    case "amount":
    case "preparing":
    case "unprepared":
      return undefined;
    default: {
      const unknownStage: never = stage;
      throw new Error(
        `Unknown transfer stage: ${JSON.stringify(unknownStage)}`
      );
    }
  }
}

function stageView(
  stage: TransferStage,
  operation: EarnOperation | undefined
): TransferView {
  switch (stage.phase) {
    case "amount":
      return "amount";
    case "preparing":
    case "unprepared":
      return "review";
    // Terms SDP accepted after all (a lost response) are a transfer now.
    case "terms":
      return operation && isTransferVisible(operation, false)
        ? "progress"
        : "review";
    case "progress":
      return "progress";
    default: {
      const unknownStage: never = stage;
      throw new Error(
        `Unknown transfer stage: ${JSON.stringify(unknownStage)}`
      );
    }
  }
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
 * One transfer from amount to outcome. Terms are prepared only when the
 * customer asks for them, only `confirm` signs, and walking away from a review
 * discards its preparation unless a submission was attempted.
 *
 * @param input - The flow being shown, whether the dialog is open, the
 * dashboard read, the controller's transfer actions, and a callback told which
 * operation the dialog shows.
 * @returns The stage and view, their data and the customer's actions.
 */
export function useTransferFlow({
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
  const [stage, setStage] = useState<TransferStage>(() =>
    flow.operationId
      ? { phase: "progress", operationId: flow.operationId }
      : { phase: "amount" }
  );
  const [amount, setAmount] = useState("");
  // The request the dialog waits on; a newer request takes it over.
  const [pending, setPending] = useState<number | null>(null);
  const tickets = useRef(0);
  // Bumped whenever the customer leaves a review, so a late preparation is discarded.
  const generation = useRef(0);
  // A submission can fail after the customer closed the dialog.
  const isOpen = useRef(open);
  useEffect(() => {
    isOpen.current = open;
  }, [open]);

  const operationId = stageOperationId(stage);
  const operation = data.operations.find((item) => item.id === operationId);
  const expired = useExpired(operation?.terms.expiresAt ?? null);
  const signable = isSignable(operation);
  const failedSubmit = stage.phase === "terms" ? stage.failedSubmit : undefined;
  const submitFailed = failedSubmit !== undefined;
  const busy = pending !== null || stage.phase === "preparing";
  const trimmed = amount.trim();
  const amountValid = isPositiveDecimal(trimmed);
  const available =
    flow.direction === "to-savings"
      ? data.checking.balance
      : data.savings.balance;
  const overBalance = amountValid && exceedsBalance(trimmed, available);
  const view = stageView(stage, operation);

  function nextTicket(): number {
    tickets.current += 1;
    return tickets.current;
  }

  /** Walking away from unsubmitted terms discards their preparation, best effort. */
  function abandonReview() {
    generation.current += 1;
    if (
      !submitFailed &&
      operation?.status === "prepared" &&
      !actions.confirming.has(operation.id)
    )
      void actions.discard(operation);
  }

  async function startReview() {
    if (!amountValid || overBalance || submitFailed) return;
    // New terms replace any earlier preparation, which is discarded.
    abandonReview();
    const reviewing = generation.current;
    setStage({ phase: "preparing" });
    try {
      const prepared = await actions.prepare(flow.direction, trimmed);
      if (reviewing !== generation.current) {
        void actions.discard(prepared);
        return;
      }
      setStage({ phase: "terms", operationId: prepared.id });
      onOperation(prepared.id);
    } catch (cause) {
      if (reviewing === generation.current)
        setStage({
          phase: "unprepared",
          error: errorMessage(cause, "Could not get terms for this transfer"),
        });
    }
  }

  function back() {
    if (submitFailed) return;
    abandonReview();
    setPending(null);
    setStage({ phase: "amount" });
    onOperation(undefined);
  }

  async function chooseRoute(optionId: string) {
    if (!operation || busy || stage.phase !== "terms") return;
    const reviewing = generation.current;
    const ticket = nextTicket();
    setStage({ ...stage, error: undefined });
    setPending(ticket);
    try {
      await actions.chooseRoute(operation, optionId);
    } catch (cause) {
      if (reviewing === generation.current)
        setStage({
          ...stage,
          error: errorMessage(cause, "Could not prepare this route"),
        });
    } finally {
      setPending((current) => (current === ticket ? null : current));
    }
  }

  /**
   * Sign and submit the terms on screen. After a failed attempt this retries
   * the same saved submission, even past expiry: its signed bytes may already
   * have been sent.
   */
  async function confirm() {
    if (!operation || !signable || busy || stage.phase !== "terms") return;
    if (expired && !stage.failedSubmit) return;
    const ticket = nextTicket();
    setStage({ phase: "progress", operationId: operation.id });
    setPending(ticket);
    try {
      await actions.confirm(operation);
    } catch (cause) {
      const message = errorMessage(cause, "Could not submit this transfer");
      const retrying = hasSavedSubmission(operation.id);
      setStage({
        phase: "terms",
        operationId: operation.id,
        error: message,
        failedSubmit: { retrying },
      });
      if (!isOpen.current)
        toast.error(
          retrying ? "Transfer will retry" : "Transfer not submitted",
          {
            description: message,
          }
        );
    } finally {
      setPending((current) => (current === ticket ? null : current));
    }
  }

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen && view === "review") abandonReview();
    onOpenChange(nextOpen);
  }

  return {
    stage,
    view,
    amount,
    trimmed,
    setAmount,
    available,
    amountValid,
    overBalance,
    operation,
    busy,
    expired,
    signable,
    submitFailed,
    // Recovery that already submitted it has nothing left to retry.
    retrying: view === "review" && failedSubmit?.retrying === true,
    startReview,
    back,
    chooseRoute,
    confirm,
    changeOpen,
  };
}

export type TransferFlowState = ReturnType<typeof useTransferFlow>;
