"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  DashboardController,
  TransferDirection,
} from "@/hooks/use-dashboard-controller";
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

export type TransferPhase = "amount" | "review" | "progress";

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
 * discards its preparation.
 *
 * @param input - The flow being shown, whether the dialog is open, the
 * dashboard read and the controller's transfer actions.
 * @returns The phase to show, its data and the customer's actions.
 */
export function useTransferFlow({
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
  const [phase, setPhase] = useState<TransferPhase>(
    flow.operationId ? "progress" : "amount"
  );
  const [amount, setAmount] = useState("");
  const [operationId, setOperationId] = useState(flow.operationId);
  // The request the dialog waits on; a newer request or Back takes it over.
  const [pending, setPending] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const tickets = useRef(0);
  // Bumped whenever the customer leaves a review, so a late preparation is discarded.
  const generation = useRef(0);
  // A submission can fail after the customer closed the dialog.
  const isOpen = useRef(open);
  useEffect(() => {
    isOpen.current = open;
  }, [open]);

  const operation = data.operations.find((item) => item.id === operationId);
  const expired = useExpired(operation?.terms.expiresAt ?? null);
  const signable = isSignable(operation);
  const busy = pending !== null;
  const trimmed = amount.trim();
  const amountValid = isPositiveDecimal(trimmed);
  const available =
    flow.direction === "to-savings"
      ? data.checking.balance
      : data.savings.balance;
  const overBalance = amountValid && exceedsBalance(trimmed, available);
  // A review whose submission SDP accepted after all (a lost response) is a transfer now.
  const view: TransferPhase =
    phase === "review" && operation && isTransferVisible(operation, false)
      ? "progress"
      : phase;

  function nextTicket(): number {
    tickets.current += 1;
    return tickets.current;
  }

  /** Walking away from a review discards its preparation, best effort. */
  function abandonReview() {
    generation.current += 1;
    if (
      operation?.status === "prepared" &&
      !actions.confirming.has(operation.id)
    )
      void actions.discard(operation);
  }

  async function startReview() {
    if (!amountValid || overBalance) return;
    // New terms replace any earlier preparation, which is discarded.
    abandonReview();
    const reviewing = generation.current;
    const ticket = nextTicket();
    setPhase("review");
    setOperationId(undefined);
    setError(undefined);
    setPending(ticket);
    try {
      const prepared = await actions.prepare(flow.direction, trimmed);
      if (reviewing !== generation.current) {
        void actions.discard(prepared);
        return;
      }
      setOperationId(prepared.id);
    } catch (cause) {
      if (reviewing === generation.current)
        setError(errorMessage(cause, "Could not get terms for this transfer"));
    } finally {
      setPending((current) => (current === ticket ? null : current));
    }
  }

  function back() {
    abandonReview();
    setOperationId(undefined);
    setError(undefined);
    setPending(null);
    setPhase("amount");
  }

  async function chooseRoute(optionId: string) {
    if (!operation || busy) return;
    const reviewing = generation.current;
    const ticket = nextTicket();
    setError(undefined);
    setPending(ticket);
    try {
      await actions.chooseRoute(operation, optionId);
    } catch (cause) {
      if (reviewing === generation.current)
        setError(errorMessage(cause, "Could not prepare this route"));
    } finally {
      setPending((current) => (current === ticket ? null : current));
    }
  }

  async function confirm() {
    if (!operation || !signable || expired || busy) return;
    const ticket = nextTicket();
    setPhase("progress");
    setError(undefined);
    setPending(ticket);
    try {
      await actions.confirm(operation);
    } catch (cause) {
      // Back to the terms, where confirming again retries the same saved action.
      const message = errorMessage(cause, "Could not submit this transfer");
      setPhase("review");
      setError(message);
      if (!isOpen.current)
        toast.error("Transfer not submitted", { description: message });
    } finally {
      setPending((current) => (current === ticket ? null : current));
    }
  }

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen && view === "review") abandonReview();
    onOpenChange(nextOpen);
  }

  return {
    view,
    amount,
    trimmed,
    setAmount,
    available,
    amountValid,
    overBalance,
    operation,
    busy,
    error,
    expired,
    signable,
    startReview,
    back,
    chooseRoute,
    confirm,
    changeOpen,
  };
}

export type TransferFlowState = ReturnType<typeof useTransferFlow>;
