"use client";

import { isRampTransferType } from "@sdp/types/payments";
import { UNIFIED_TRANSACTION_MODULE_CONTRACTS } from "@sdp/types/unified-transactions";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import {
  fetchPaymentTransferFromDashboard,
  type PaymentTransferDetail,
} from "./transaction-detail.data";

const PENDING_PAYMENT_POLL_MS = 15_000;

/**
 * How often a payment's page re-reads its transfer: while the payment is pending, unless it is
 * a ramp, which `useLiveRampTransfer` already polls.
 */
export function pendingPaymentPollInterval(transfer: PaymentTransferDetail | undefined): number {
  if (transfer === undefined) return 0;
  const hasRampPoller = transfer.type !== undefined && isRampTransferType(transfer.type);
  const pending =
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.status[transfer.status] === "pending";
  return pending && !hasRampPoller ? PENDING_PAYMENT_POLL_MS : 0;
}

export function usePaymentTransfer(transferId: string): DashboardRead<PaymentTransferDetail> {
  // SWR hands the interval function only what the browser fetched, never the server's seed, so
  // the transfer this render shows stands in until the first browser read lands. The function
  // runs after render, once `shown` is set.
  let shown: PaymentTransferDetail | undefined;
  const read = useDashboardRead(
    paymentsQueryKeys.paymentTransfer({ transferId }),
    () => fetchPaymentTransferFromDashboard(transferId),
    {
      // Inline, so the read that ends the payment's pending state ends the poll (AGENTS.md).
      refreshInterval: (fetched) => pendingPaymentPollInterval(fetched ?? shown),
      refreshWhenHidden: false,
    }
  );
  if (read.status === "ready") shown = read.data;
  return read;
}
