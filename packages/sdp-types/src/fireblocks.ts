import { z } from "zod";
import type { CustodyProposalEvent } from "./custody-proposals";
import { SOL_MINT, type SolanaCluster, wellKnownMint } from "./well-known-tokens";

/** The native TRANSFER path supports only SOL and this cluster's canonical USDC mint. */
export function isFireblocksPaymentMint(mint: string, cluster: SolanaCluster): boolean {
  return mint === SOL_MINT || mint === wellKnownMint("USDC", cluster);
}

/** Provider spellings that prove a terminal cancellation. */
export const FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES = ["CANCELLED", "CANCELED"] as const;
const cancelledTransactions: ReadonlySet<string> = new Set(
  FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES
);

/** Acknowledgment or CANCELLING alone never proves cancellation. */
export function isFireblocksTransactionCancelled(status: string): boolean {
  return cancelledTransactions.has(status);
}

/** Provider states shared by parsing, persistence and presentation. */
export const FIREBLOCKS_FAILED_TRANSACTION_STATUSES = [
  "FAILED",
  "REJECTED",
  ...FIREBLOCKS_CANCELLED_TRANSACTION_STATUSES,
  "BLOCKED",
] as const;
const failedTransactions: ReadonlySet<string> = new Set(FIREBLOCKS_FAILED_TRANSACTION_STATUSES);
export function isFireblocksTransactionFailed(status: string): boolean {
  return failedTransactions.has(status);
}

/** Known states before broadcast where a cancellation request may still stop execution. */
export const FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES = [
  "SUBMITTED",
  "PENDING_AML_SCREENING",
  "PENDING_ENRICHMENT",
  "PENDING_AUTHORIZATION",
  "QUEUED",
  "PENDING_SIGNATURE",
  "PENDING_3RD_PARTY_MANUAL_APPROVAL",
  "PENDING_3RD_PARTY",
] as const;
const cancellableTransactions: ReadonlySet<string> = new Set(
  FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES
);

/** Unknown states and cancellation acknowledgments never authorize another cancellation POST. */
export function isFireblocksTransactionCancellable(status: string): boolean {
  return cancellableTransactions.has(status);
}

/**
 * Whether Fireblocks confirmed it refused a transaction because of a policy rule: status
 * `BLOCKED` with the documented sub-status `BLOCKED_BY_POLICY`
 * (https://developers.fireblocks.com/reference/transaction-substatuses). Any other terminal
 * state, including `BLOCKED` without that sub-status, stays the provider's own failure.
 *
 * @param transaction - The Fireblocks transaction's status and sub-status.
 * @returns True only for a confirmed policy refusal.
 */
export function isFireblocksPolicyRefusal(transaction: {
  status: string;
  subStatus?: string | null;
}): boolean {
  return transaction.status === "BLOCKED" && transaction.subStatus === "BLOCKED_BY_POLICY";
}

export const FIREBLOCKS_ADDRESS_STATUSES = [
  "WAITING_FOR_APPROVAL",
  "APPROVED",
  "CANCELLED",
  "REJECTED",
  "FAILED",
] as const;
export type FireblocksAddressStatus = (typeof FIREBLOCKS_ADDRESS_STATUSES)[number];

/** COMPLETED requires verified settlement details; unfamiliar provider states remain pending. */
export function fireblocksPaymentStatus(
  status: string,
  settlementVerified: boolean
): "failed" | "confirmed" | "processing" {
  switch (status) {
    case "COMPLETED":
      return settlementVerified ? "confirmed" : "processing";
    default:
      return isFireblocksTransactionFailed(status) ? "failed" : "processing";
  }
}

/** Signing and provider-broadcast proposals share the same pre-broadcast cancellation rules. */
export const FIREBLOCKS_CANCELLABLE_PROPOSAL_STATUSES = FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES;
export function isFireblocksProposalCancellable(status: string): boolean {
  return isFireblocksTransactionCancellable(status);
}

/** Historical values in migration 0229. Canonical and rollout status columns now accept open text. */
export const FIREBLOCKS_SIGNING_PROPOSAL_STATUSES = [
  "SUBMITTING",
  "SUBMITTED",
  "QUEUED",
  "PENDING_AML_SCREENING",
  "PENDING_AUTHORIZATION",
  "PENDING_SIGNATURE",
  "PENDING_3RD_PARTY_MANUAL_APPROVAL",
  "PENDING_3RD_PARTY",
  "PENDING_STATUS_UPDATE",
  "SIGNED",
  "BROADCASTING",
  "CONFIRMING",
  "COMPLETED",
  ...FIREBLOCKS_FAILED_TRANSACTION_STATUSES,
] as const;
export type FireblocksSigningProposalStatus = (typeof FIREBLOCKS_SIGNING_PROPOSAL_STATUSES)[number];

/** A recovered signature that must never reach a broadcaster the moment it is cancelled. */
export const FIREBLOCKS_SIGNATURE_ACCEPTED_STATUSES = ["SIGNED", "COMPLETED"] as const;
const signatureAccepted: ReadonlySet<string> = new Set(FIREBLOCKS_SIGNATURE_ACCEPTED_STATUSES);
export function isFireblocksSignatureAccepted(status: string): boolean {
  return signatureAccepted.has(status);
}

/** Sign-only proposals stop polling once the signature is accepted or the transaction failed. */
const signingFinished: ReadonlySet<string> = new Set([
  "SIGNED",
  "BROADCASTING",
  "CONFIRMING",
  "COMPLETED",
  ...FIREBLOCKS_FAILED_TRANSACTION_STATUSES,
]);
export function isFireblocksSigningFinished(status: string): boolean {
  return signingFinished.has(status);
}

/** The provider's two spellings of a confirmed cancellation. */
export function isFireblocksCancellationConfirmed(status: string): boolean {
  return status === "CANCELLED" || status === "CANCELED";
}

export const fireblocksProposalSummarySchema = z.object({
  id: z.string(),
  kind: z.enum(["signing", "transfer"]),
  operation: z.string(),
  status: z.string(),
  transactionId: z.string().nullable(),
  createdAt: z.string(),
  cancellationRequestedAt: z.string().nullable(),
  canCancel: z.boolean(),
});
export type FireblocksProposalSummary = z.infer<typeof fireblocksProposalSummarySchema>;

/** Unknown status text is retained, but never proves cancellation is possible. */
export function fireblocksSigningPhase(
  status: string
): Extract<CustodyProposalEvent, { type: "observed" }>["phase"] {
  if (isFireblocksTransactionCancelled(status)) return "cancelled";
  if (isFireblocksTransactionFailed(status)) return "failed";
  if (isFireblocksSigningFinished(status)) return "signed";
  return isFireblocksProposalCancellable(status) ? "pending" : "executing";
}
