import {
  isCancelingRecurringPaymentStatus,
  isRecurringPaymentLifecycleClaimableStatus,
  type PaymentRecurringPaymentLifecycleOperation,
  type PaymentRecurringPaymentStatus,
  type PaymentRecurringPaymentTransitionResult,
  RECURRING_PAYMENT_ACTIVATION_TRANSITION,
  RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS,
  RECURRING_PAYMENT_UPDATE_TRANSITION,
} from "@sdp/types/payments";
import { z } from "zod";
import {
  firstCollectionDueAfterMs,
  minimumCollectionDueAtMs,
  resolveCollectionScheduleMs,
} from "./recurring-collection-timing";

export const RECURRING_PAYMENT_OPERATION_STALE_AFTER_MS = 15 * 60 * 1000;

export type RecurringPaymentLifecycleOperation = PaymentRecurringPaymentLifecycleOperation;
export type RecurringPaymentTransition = PaymentRecurringPaymentTransitionResult;

export const recurringPaymentScheduleRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("requested"), dueAt: z.string(), clampToMinimum: z.boolean() }),
  z.object({ kind: z.literal("next_period") }),
]);
export type RecurringPaymentScheduleRequest = z.infer<typeof recurringPaymentScheduleRequestSchema>;

export type RecurringPaymentScheduleResolution =
  | {
      kind: "scheduled";
      nextCollectionDueAt: string;
      minimumDueAt: string;
      clamped: boolean;
    }
  | {
      kind: "too_early";
      minimumDueAt: string;
    };

export function getRecurringPaymentOperationStaleBefore(nowIso: string): string {
  return new Date(
    new Date(nowIso).getTime() - RECURRING_PAYMENT_OPERATION_STALE_AFTER_MS
  ).toISOString();
}
export function isRecurringPaymentOperationStale(input: {
  updatedAt: string;
  nowIso: string;
}): boolean {
  const updatedAt = new Date(input.updatedAt).getTime();
  const staleBefore = new Date(getRecurringPaymentOperationStaleBefore(input.nowIso)).getTime();
  return Number.isFinite(updatedAt) && Number.isFinite(staleBefore) && updatedAt <= staleBefore;
}

/**
 * Where a cancel stands for a schedule in `status`: already canceled, in flight (recoverable once
 * stale), claimable from a running or paused schedule, or invalid.
 *
 * @param input.status - The schedule's status.
 * @param input.updatedAt - When it last changed, for the stale window.
 * @param input.nowIso - Now.
 * @returns The cancel's transition.
 */
export function decideRecurringPaymentCancelTransition(input: {
  status: PaymentRecurringPaymentStatus;
  updatedAt: string;
  nowIso: string;
}): RecurringPaymentTransition {
  if (input.status === RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS.cancel.finalStatus) {
    return "already_final";
  }
  if (isCancelingRecurringPaymentStatus(input.status)) {
    return isRecurringPaymentOperationStale(input) ? "recoverable" : "processing";
  }
  return isRecurringPaymentLifecycleClaimableStatus("cancel", input.status)
    ? "claimable"
    : "invalid";
}

export function decideRecurringPaymentActivationTransition(input: {
  status: PaymentRecurringPaymentStatus;
  updatedAt: string;
  nowIso: string;
}): RecurringPaymentTransition {
  const { claimableStatus, finalStatus, processingStatus } =
    RECURRING_PAYMENT_ACTIVATION_TRANSITION;
  if (input.status === finalStatus) return "already_final";
  if (input.status === processingStatus) {
    return isRecurringPaymentOperationStale(input) ? "recoverable" : "processing";
  }
  return input.status === claimableStatus ? "claimable" : "invalid";
}

export function decideRecurringPaymentUpdateTransition(input: {
  status: PaymentRecurringPaymentStatus;
  updatedAt: string;
  nowIso: string;
}): RecurringPaymentTransition {
  const { claimableStatuses, processingStatus } = RECURRING_PAYMENT_UPDATE_TRANSITION;
  if (input.status === processingStatus) {
    return isRecurringPaymentOperationStale(input) ? "recoverable" : "processing";
  }
  return claimableStatuses.some((status) => status === input.status) ? "claimable" : "invalid";
}

/**
 * One full period after `dueAt`. Delegates to the verified
 * {@link minimumCollectionDueAtMs} for positive integral periods; anything
 * else (a non-positive or fractional period, an unparseable date) keeps the
 * pre-verification arithmetic unchanged, since the core's contract covers
 * only positive integral periods over finite epoch-millisecond values.
 */
export function nextRecurringPaymentCollectionDueAt(dueAt: string, periodHours: number): string {
  const periodMs = periodHours * 60 * 60 * 1000;
  const dueMs = new Date(dueAt).getTime();
  if (periodHours > 0 && Number.isInteger(periodMs) && Number.isFinite(dueMs)) {
    return new Date(minimumCollectionDueAtMs(dueMs, periodMs)).toISOString();
  }
  return new Date(dueMs + periodMs).toISOString();
}

/**
 * The first collection boundary strictly after `now`, in whole periods from
 * `dueAt`. A skipped period is never caught up: the subscriptions program
 * forfeits an elapsed period's allowance too.
 *
 * Delegates to the verified {@link firstCollectionDueAfterMs} for positive
 * integral periods over non-negative epoch-millisecond times (the properties
 * proved there: strictly after now, on the period grid from `dueAt`, at
 * least one full period after it); anything else keeps the pre-verification
 * arithmetic unchanged, since the core's contract covers only that domain.
 */
export function firstRecurringPaymentDueAfter(
  dueAt: string,
  periodHours: number,
  now: Date
): string {
  if (!(periodHours > 0)) {
    throw new Error(`Recurring payment period must be positive, got ${periodHours} hours`);
  }
  const periodMs = periodHours * 60 * 60 * 1000;
  const dueMs = new Date(dueAt).getTime();
  const nowMs = now.getTime();
  if (
    Number.isInteger(periodMs) &&
    Number.isFinite(dueMs) && dueMs >= 0 &&
    Number.isFinite(nowMs) && nowMs >= 0
  ) {
    return new Date(firstCollectionDueAfterMs(dueMs, periodMs, nowMs)).toISOString();
  }
  const periods = Math.max(1, Math.floor((nowMs - dueMs) / periodMs) + 1);
  return new Date(dueMs + periods * periodMs).toISOString();
}

export function hasRecurringPaymentAdvancedPastDueAt(
  nextDueAt: string | null,
  dueAt: string
): boolean {
  const nextDueTime = nextDueAt ? new Date(nextDueAt).getTime() : Number.NaN;
  const dueTime = new Date(dueAt).getTime();
  return Number.isFinite(nextDueTime) && Number.isFinite(dueTime) && nextDueTime > dueTime;
}

/**
 * Decides a collection schedule against the minimum: a requested time at or
 * after the minimum stands; one before it is refused (`too_early`) or pulled
 * up to the minimum (`clamped`); a request for the next period slot takes the
 * minimum.
 *
 * Delegates to the verified {@link resolveCollectionScheduleMs} for positive
 * integral periods over finite dates (the property proved there: an admitted
 * resolution never collects before the minimum); anything else keeps the
 * pre-verification behavior unchanged, since the core's contract covers only
 * that domain.
 */
export function resolveRecurringPaymentCollectionSchedule(input: {
  request: RecurringPaymentScheduleRequest;
  periodStartAt: string;
  periodHours: number;
}): RecurringPaymentScheduleResolution {
  const minimumDueAt = nextRecurringPaymentCollectionDueAt(input.periodStartAt, input.periodHours);
  const requested = input.request.kind === "requested" ? input.request.dueAt : minimumDueAt;
  const periodMs = input.periodHours * 60 * 60 * 1000;
  if (input.periodHours > 0 && Number.isInteger(periodMs)) {
    const minimumDueAtMs = new Date(minimumDueAt).getTime();
    const requestedMs = new Date(requested).getTime();
    if (Number.isFinite(minimumDueAtMs) && Number.isFinite(requestedMs)) {
      const schedule = resolveCollectionScheduleMs(
        {
          requestedDueAtMs: input.request.kind === "requested" ? requestedMs : null,
          clampToMinimum: input.request.kind === "requested" ? input.request.clampToMinimum : false,
        },
        minimumDueAtMs
      );
      if (!schedule.admitted) {
        return { kind: "too_early", minimumDueAt };
      }
      return {
        kind: "scheduled",
        nextCollectionDueAt: schedule.clamped ? minimumDueAt : requested,
        minimumDueAt,
        clamped: schedule.clamped,
      };
    }
  }

  // A non-positive or fractional period, or an unparseable date (NaN), keeps
  // the pre-verification behavior below.
  if (new Date(requested).getTime() < new Date(minimumDueAt).getTime()) {
    if (input.request.kind === "requested" && input.request.clampToMinimum) {
      return {
        kind: "scheduled",
        nextCollectionDueAt: minimumDueAt,
        minimumDueAt,
        clamped: true,
      };
    }
    return { kind: "too_early", minimumDueAt };
  }

  return {
    kind: "scheduled",
    nextCollectionDueAt: requested,
    minimumDueAt,
    clamped: false,
  };
}

export function generateProgramPlanId(): string {
  const bytes = new Uint8Array(8);
  let value = 0n;

  while (value === 0n) {
    crypto.getRandomValues(bytes);
    value = new DataView(bytes.buffer).getBigUint64(0, false);
  }

  return value.toString();
}
