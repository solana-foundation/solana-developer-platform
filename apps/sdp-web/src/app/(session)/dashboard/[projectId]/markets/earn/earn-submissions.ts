"use client";

import type { Operation } from "@sdp/types/operations";
import { useSyncExternalStore } from "react";
import { movementRecoveryRoute } from "./earn-movement-status";

/**
 * The deposits and withdrawals this tab submitted whose toast still follows them. A section hands
 * its work here once SDP accepts it and closes; the dashboard shell's watcher
 * (`earn-submission-toasts.tsx`) keeps its toast current from the shared operations feed, on any
 * page, until the work lands, fails or is dismissed. Kept outside React so the work outlives the
 * section, and the page, that submitted it.
 */

/** What a submission's toast names besides the operation. */
export interface EarnSubmissionNames {
  /** The strategy's name. */
  readonly strategy: string;
  /** The strategy's provider, which counts a deposit and records a request. */
  readonly provider: string | undefined;
  /** The wallet the money leaves or reaches, by name. */
  readonly wallet: string;
}

export interface EarnSubmission {
  /** The project the work runs in: the watch ends quietly once the tab leaves it. */
  readonly projectId: string;
  /** The operation as SDP accepted it. */
  readonly operation: Operation;
  readonly names: EarnSubmissionNames;
  /**
   * SDP's own pipeline is moving the work and its watch is live: the toast loads and the record's
   * verb for it spins. False once it waits on a person or the provider, the watch goes cold, or
   * its reads stop.
   */
  readonly moving: boolean;
}

const EMPTY: readonly EarnSubmission[] = [];
let submissions: readonly EarnSubmission[] = EMPTY;
const listeners = new Set<() => void>();

function publish(next: readonly EarnSubmission[]): void {
  submissions = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Follows a submission with its toast. A second announcement of the same operation changes
 * nothing, so a section that renders again after acceptance never restarts it.
 *
 * @param submission - The accepted work and the names its toast uses.
 */
export function announceEarnSubmission(submission: EarnSubmission): void {
  if (submissions.some(({ operation }) => operation.id === submission.operation.id)) return;
  publish([...submissions, submission]);
}

/**
 * Records whether SDP is moving a submission, for the record's verb.
 *
 * @param operationId - The submission's operation.
 * @param moving - Whether its toast loads.
 */
export function markEarnSubmissionMoving(operationId: string, moving: boolean): void {
  const held = submissions.find(({ operation }) => operation.id === operationId);
  if (held === undefined || held.moving === moving) return;
  publish(
    submissions.map((submission) => (submission === held ? { ...held, moving } : submission))
  );
}

/**
 * Stops following a submission: its last toast stays on its own timer.
 *
 * @param operationId - The submission's operation.
 */
export function endEarnSubmission(operationId: string): void {
  if (!submissions.some(({ operation }) => operation.id === operationId)) return;
  publish(submissions.filter(({ operation }) => operation.id !== operationId));
}

/**
 * Stops following every submission, as when the tab leaves every project.
 *
 * @returns The operations it stopped following.
 */
export function endEarnSubmissions(): readonly string[] {
  const ended = submissions.map(({ operation }) => operation.id);
  if (ended.length > 0) publish(EMPTY);
  return ended;
}

/**
 * The sonner id of a submission's toast, one per operation, so each update replaces it.
 *
 * @param operationId - The submission's operation.
 * @returns Its toast's id.
 */
export function earnSubmissionToastId(operationId: string): string {
  return `earn-submission-${operationId}`;
}

/**
 * The submissions followed now, oldest first.
 *
 * @returns Every submission whose toast is still followed.
 */
export function useEarnSubmissions(): readonly EarnSubmission[] {
  return useSyncExternalStore(
    subscribe,
    () => submissions,
    () => EMPTY
  );
}

/**
 * Whether SDP is moving a deposit into the strategy, or a withdrawal from one of its positions,
 * that this tab submitted. Redeeming intermediate tokens and cancelling a withdrawal each have
 * their own record action.
 *
 * @param strategyId - The record's strategy.
 * @param positionIds - Its positions, which a withdrawal names.
 * @returns Which verbs have work moving.
 */
export function useEarnSubmissionsMoving(
  strategyId: string,
  positionIds: ReadonlySet<string>
): { cancel: boolean; deposit: boolean; withdraw: boolean; redeem: boolean } {
  const followed = useEarnSubmissions();
  let cancel = false;
  let deposit = false;
  let withdraw = false;
  let redeem = false;
  for (const { operation, moving } of followed) {
    if (!moving) continue;
    const { intent } = operation;
    if (intent.kind === "earn.deposit" && intent.strategyId === strategyId) deposit = true;
    if (intent.kind === "earn.withdraw" && positionIds.has(intent.positionId)) {
      if (movementRecoveryRoute(operation) !== undefined) cancel = true;
      else if (intent.amount.kind === "intermediate") redeem = true;
      else withdraw = true;
    }
  }
  return { cancel, deposit, withdraw, redeem };
}

/** Test seam: the submissions followed now. */
export function earnSubmissionsForTest(): readonly EarnSubmission[] {
  return submissions;
}

/** Test seam: forgets every submission. */
export function resetEarnSubmissionsForTest(): void {
  publish(EMPTY);
}
