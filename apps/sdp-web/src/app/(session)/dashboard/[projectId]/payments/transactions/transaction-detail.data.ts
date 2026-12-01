import type { PaymentTransferSummary } from "@sdp/types/payments";
import {
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  type UnifiedTransaction,
} from "@sdp/types/unified-transactions";
import { z } from "zod";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import type { SdpApiClient } from "@/lib/sdp-api";
import { readableApiError } from "@/lib/sdp-api-error";
import { paymentTransferDataSchema } from "./payment-transfer-schema";
import { unifiedTransactionsListResponseSchema } from "./unified-transactions-schema";

/** The transfer record as the API returns it, with the network fee the shared type leaves out. */
export type PaymentTransferDetail = PaymentTransferSummary & {
  /** The Solana fee in lamports, once the transaction landed. */
  fee?: number | null;
};

export type TransactionDetailResult =
  | { status: "found"; transaction: UnifiedTransaction }
  | { status: "not_found" }
  | { status: "error"; error: string };

// The ledger's search matches an id as a prefix, so a whole id finds itself on the first page;
// the page is only there for a module id or signature that happens to share it.
const SEARCH_LIMIT = 25;

/**
 * One ledger transaction by id. The ledger has no read of a single row, so this searches for
 * the id and keeps the exact match.
 *
 * @param apiClient - Authenticated SDP API client.
 * @param transactionId - The ledger id (a payment's is its transfer id).
 * @returns The row, `not_found`, or the load error. Never throws.
 */
export async function fetchTransactionDetail(
  apiClient: SdpApiClient,
  transactionId: string
): Promise<TransactionDetailResult> {
  let transaction: UnifiedTransaction | undefined;
  try {
    const query = new URLSearchParams({ search: transactionId, limit: String(SEARCH_LIMIT) });
    const list = unifiedTransactionsListResponseSchema.parse(
      await apiClient.fetch<unknown>(`/v1/transactions?${query}`)
    );
    transaction = list.transactions.find((row) => row.id === transactionId);
  } catch (error) {
    return { status: "error", error: readableApiError(error) };
  }
  if (!transaction) return { status: "not_found" };
  return { status: "found", transaction };
}

/** The server's read of a payment's transfer, resolving to what the browser's own read does. */
export async function readPaymentTransfer(
  apiClient: SdpApiClient,
  transferId: string
): Promise<PaymentTransferDetail> {
  const data = await apiClient.fetch<unknown>(
    `/v1/payments/transfers/${encodeURIComponent(transferId)}`
  );
  return paymentTransferDataSchema.parse(data).transfer;
}

/** A payment's transfer, read in the browser. Throws on a failed read so it surfaces as `error`. */
export async function fetchPaymentTransferFromDashboard(
  transferId: string
): Promise<PaymentTransferDetail> {
  const result = await dashboardFetch<unknown>(
    `/api/dashboard/payments/transactions/${encodeURIComponent(transferId)}`
  );
  if (!result.ok) throw new Error(result.error);
  return z.object({ data: paymentTransferDataSchema }).parse(result.data).data.transfer;
}

/**
 * The ledger row as its transfer now stands. The transfer read is newer than the ledger's (it
 * also advances a Fireblocks payment), so its status and signature replace the row's, and the
 * row's four-way status follows from the same contract the ledger uses.
 */
export function withTransferState(
  transaction: UnifiedTransaction,
  transfer: PaymentTransferDetail
): UnifiedTransaction {
  if (transaction.module !== "payments") return transaction;
  return {
    ...transaction,
    moduleStatus: transfer.status,
    signature: transfer.signature,
    status: UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.status[transfer.status],
  };
}
