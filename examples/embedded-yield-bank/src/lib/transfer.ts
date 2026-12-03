import type { EarnOperation } from "./core-operation";

type Status = EarnOperation["status"];

/**
 * How far along each status is. Queued and awaiting a signature can follow
 * each other, so they rank equal and the newer read decides. Every final
 * status ranks last.
 */
const STATUS_RANK = {
  prepared: 0,
  queued: 1,
  awaiting_signature: 1,
  submitted: 2,
  settling: 3,
  completed: 4,
  failed: 4,
  cancelled: 4,
} as const satisfies Record<Status, number>;

/**
 * The later of two reads of one operation. Reads can land out of order (a
 * dashboard read that started before a status poll finished), and a transfer
 * on screen never moves backwards.
 *
 * @param a - One read of the operation.
 * @param b - Another read of the same operation.
 * @returns Whichever is further along, else the more recently updated.
 */
export function laterRead(a: EarnOperation, b: EarnOperation): EarnOperation {
  const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
  if (rank !== 0) return rank > 0 ? a : b;
  const updated = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
  if (updated !== 0) return updated > 0 ? a : b;
  return a.version >= b.version ? a : b;
}

/**
 * The dashboard's operations, each replaced by a later read when the page has
 * one, plus operations the page prepared since. Newest first.
 *
 * @param listed - Operations from the last dashboard read.
 * @param observed - Reads the page made since: preparations, submissions, polls.
 * @returns One entry per operation.
 */
export function mergeOperations(
  listed: readonly EarnOperation[],
  observed: readonly EarnOperation[]
): EarnOperation[] {
  const byId = new Map(listed.map((operation) => [operation.id, operation]));
  for (const operation of observed) {
    const known = byId.get(operation.id);
    byId.set(operation.id, known ? laterRead(known, operation) : operation);
  }
  return [...byId.values()].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
}

/** Steps a transfer shows: approve, send, confirm, settle. */
export const TRANSFER_STEP_COUNT = 4;

/** A step still in progress: approve, send, confirm or settle. */
export type PendingStep = 0 | 1 | 2 | 3;

/**
 * Where a transfer stands: the step in progress, the step it failed or was
 * returned on, or every step done.
 */
export type TransferProgress =
  | { outcome: "pending"; step: PendingStep }
  | { outcome: "completed"; step: typeof TRANSFER_STEP_COUNT }
  | { outcome: "failed"; step: 1 | 2 }
  | { outcome: "cancelled"; step: 3 };

/**
 * Where a transfer is in its four steps. A preparation on screen is one the
 * customer just confirmed, so it reads as approving.
 *
 * @param operation - The latest read of the transfer.
 * @returns The current step and how the transfer ended, if it has.
 */
export function transferProgress(operation: EarnOperation): TransferProgress {
  switch (operation.status) {
    case "prepared":
      return { step: 0, outcome: "pending" };
    case "queued":
    case "awaiting_signature":
      return { step: 1, outcome: "pending" };
    case "submitted":
      return { step: 2, outcome: "pending" };
    case "settling":
      return { step: 3, outcome: "pending" };
    case "completed":
      return { step: TRANSFER_STEP_COUNT, outcome: "completed" };
    // A signature means it reached Solana and failed there.
    case "failed":
      return { step: operation.result?.signature ? 2 : 1, outcome: "failed" };
    // Only a provider's queued withdrawal ends this way once submitted.
    case "cancelled":
      return { step: 3, outcome: "cancelled" };
    default: {
      const unknownStatus: never = operation.status;
      throw new Error(`Unknown operation status: ${unknownStatus}`);
    }
  }
}

/**
 * Each step's label, in order. Deposits land in savings and withdrawals in
 * checking; recovered strategy shares are not a payout to checking.
 *
 * @param operation - The transfer.
 * @returns Four labels.
 */
export function transferStepLabels(operation: EarnOperation): string[] {
  let destination = "In checking";
  if (operation.kind === "earn.deposit") destination = "In savings";
  if (operation.result?.settlementOutcome === "recovered")
    destination = "Shares recovered";
  return ["Approved", "Sent to Solana", "Confirmed", destination];
}

const ACTIVE_LABELS = {
  0: "Approving",
  1: "Sending",
  2: "Confirming",
  3: "Settling",
} as const satisfies Record<PendingStep, string>;

/**
 * A transfer's state in one or two words, for its badge.
 *
 * @param operation - The latest read of the transfer.
 * @returns What it is doing now, or how it ended.
 */
export function transferStatusLabel(operation: EarnOperation): string {
  const progress = transferProgress(operation);
  switch (progress.outcome) {
    case "completed":
      return operation.result?.settlementOutcome === "recovered"
        ? "Recovered"
        : "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Returned";
    case "pending":
      return operation.nextAction?.type === "sign_in_provider"
        ? "Waiting for signature"
        : ACTIVE_LABELS[progress.step];
    default: {
      const unknownProgress: never = progress;
      throw new Error(
        `Unknown transfer progress: ${JSON.stringify(unknownProgress)}`
      );
    }
  }
}

/**
 * Whether a transfer belongs in the activity feed. A preparation is not a
 * transfer until the customer confirms it, and cancelling one leaves nothing
 * to show.
 *
 * @param operation - The latest read of the operation.
 * @param confirming - Whether the customer just confirmed it on this page.
 * @returns `true` for anything the customer approved.
 */
export function isTransferVisible(
  operation: EarnOperation,
  confirming: boolean
): boolean {
  if (operation.status === "prepared") return confirming;
  return operation.status !== "cancelled" || operation.resourceRef !== null;
}

/** What a transfer asked to move: a token amount, or a share-denominated request. */
export type RequestedQuantity =
  | { kind: "token"; amount: { mint: string; value: string } }
  | { kind: "all" }
  | { kind: "shares"; value: string };

/**
 * What the customer asked to move, from the operation's intent.
 *
 * @param operation - The transfer.
 * @returns The requested quantity.
 */
export function requestedQuantity(operation: EarnOperation): RequestedQuantity {
  if (operation.intent.kind === "earn.deposit")
    return { kind: "token", amount: operation.intent.amount };
  const { amount } = operation.intent;
  switch (amount.kind) {
    case "all":
      return { kind: "all" };
    case "shares":
      return { kind: "shares", value: amount.value };
    case "token":
    case "intermediate":
      return {
        kind: "token",
        amount: { mint: amount.mint, value: amount.value },
      };
    default: {
      const unknownAmount: never = amount;
      throw new Error(
        `Unknown withdrawal amount: ${JSON.stringify(unknownAmount)}`
      );
    }
  }
}

/**
 * What the customer asked to move, formatted for a label.
 *
 * @param operation - The transfer.
 * @param format - Formats a token amount.
 * @returns A display string.
 */
export function requestedAmount(
  operation: EarnOperation,
  format: (amount: { mint: string; value: string }) => string
): string {
  const quantity = requestedQuantity(operation);
  switch (quantity.kind) {
    case "token":
      return format(quantity.amount);
    case "all":
      return "All holdings";
    case "shares":
      return `${quantity.value} shares`;
    default: {
      const unknownQuantity: never = quantity;
      throw new Error(`Unknown quantity: ${JSON.stringify(unknownQuantity)}`);
    }
  }
}

export interface SettledNotice {
  tone: "success" | "error" | "info";
  title: string;
  description?: string;
}

/**
 * What to tell a customer who was not watching when a transfer ends. It
 * names only the amount SDP verified as settled, and recovered strategy
 * shares are never described as money moved to checking.
 *
 * @param operation - The transfer, read after it ended.
 * @param format - Formats a token amount.
 * @returns The notice, or `null` while the transfer is still moving.
 */
export function settledNotice(
  operation: EarnOperation,
  format: (amount: { mint: string; value: string }) => string
): SettledNotice | null {
  const destination =
    operation.kind === "earn.deposit" ? "savings" : "checking";
  const progress = transferProgress(operation);
  switch (progress.outcome) {
    case "completed":
      return completedNotice(operation, destination, format);
    case "failed":
      return operation.error
        ? {
            tone: "error",
            title: "Transfer failed",
            description: operation.error.message,
          }
        : { tone: "error", title: "Transfer failed" };
    case "cancelled":
      return { tone: "info", title: `Transfer to ${destination} returned` };
    case "pending":
      return null;
    default: {
      const unknownProgress: never = progress;
      throw new Error(
        `Unknown transfer progress: ${JSON.stringify(unknownProgress)}`
      );
    }
  }
}

function completedNotice(
  operation: EarnOperation,
  destination: string,
  format: (amount: { mint: string; value: string }) => string
): SettledNotice {
  if (operation.result?.settlementOutcome === "recovered")
    return { tone: "success", title: "Shares recovered" };
  const settled = operation.result?.settledAmount;
  return settled
    ? { tone: "success", title: `Moved ${format(settled)} to ${destination}` }
    : { tone: "success", title: `Transfer to ${destination} completed` };
}
