import { z } from "zod";
import { SOL_MINT, type SolanaCluster, wellKnownMint } from "./well-known-tokens";

/** https://developers.fireblocks.com/reference/getsupportedassets */
export const FIREBLOCKS_SUPPORTED_ASSETS_PATH = "/v1/supported_assets";

/**
 * The asset catalogue and address books are whole-workspace lists that Fireblocks does not page,
 * and a vault page carries every asset of each of its accounts.
 */
export const FIREBLOCKS_LIST_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const optionalText = z
  .string()
  .max(256)
  .nullish()
  .transform((value) => value ?? undefined);
export const fireblocksSupportedAssetsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      type: z.string(),
      nativeAsset: optionalText,
      issuerAddress: optionalText,
      decimals: z.number().int().min(0).max(255).optional(),
    })
  )
  .max(100_000);
type FireblocksSupportedAsset = z.infer<typeof fireblocksSupportedAssetsSchema>[number];

/** A transfer needs a unique mapping in both directions on this Solana network. */
export function fireblocksTransferAssets(
  assets: FireblocksSupportedAsset[],
  nativeAsset: string
): ReadonlyMap<string, { assetId: string; decimals: number }> {
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of assets) {
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  const seen = new Set<string>();
  const byMint = new Map<string, { assetId: string; decimals: number }>();
  for (const { id, type, nativeAsset: network, issuerAddress: mint, decimals } of assets) {
    if (type !== "SOL_ASSET" || network !== nativeAsset || !mint) continue;
    if (seen.has(mint)) {
      byMint.delete(mint);
      continue;
    }
    seen.add(mint);
    if (duplicates.has(id) || decimals === undefined || decimals > 18) continue;
    byMint.set(mint, { assetId: id, decimals });
  }
  return byMint;
}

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

/** A recovered signature that must never reach a broadcaster the moment it is cancelled. */
export const FIREBLOCKS_SIGNATURE_ACCEPTED_STATUSES = ["SIGNED", "COMPLETED"] as const;
const signatureAccepted: ReadonlySet<string> = new Set(FIREBLOCKS_SIGNATURE_ACCEPTED_STATUSES);
export function isFireblocksSignatureAccepted(status: string): boolean {
  return signatureAccepted.has(status);
}

/** Statuses Fireblocks reports once it is broadcasting a transaction itself. */
export const FIREBLOCKS_BROADCAST_STATUSES = ["BROADCASTING", "CONFIRMING", "COMPLETED"] as const;
const broadcastStatuses: ReadonlySet<string> = new Set(FIREBLOCKS_BROADCAST_STATUSES);
export function isFireblocksBroadcastStatus(status: string): boolean {
  return broadcastStatuses.has(status);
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
