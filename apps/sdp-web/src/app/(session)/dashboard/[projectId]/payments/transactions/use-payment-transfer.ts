"use client";

import { isRampTransferType } from "@sdp/types/payments";
import { UNIFIED_TRANSACTION_MODULE_CONTRACTS } from "@sdp/types/unified-transactions";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { rampTransferPollInterval } from "@/app/(session)/dashboard/[projectId]/payments/ramps/ramp-phase";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import { WATCH_REFRESH_MS } from "@/lib/dashboard-read-cadence";
import {
  fetchPaymentTransferFromDashboard,
  type PaymentTransferDetail,
} from "./transaction-detail.data";

/**
 * How often a payment's page re-reads its transfer: a ramp at the ramp's own cadence until it is
 * final, any other payment while it is pending.
 */
export function paymentTransferPollInterval(transfer: PaymentTransferDetail | undefined): number {
  if (transfer === undefined) return 0;
  if (transfer.type !== undefined && isRampTransferType(transfer.type)) {
    return rampTransferPollInterval(transfer);
  }
  const pending =
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.status[transfer.status] === "pending";
  return pending ? WATCH_REFRESH_MS : 0;
}

export function usePaymentTransfer(transferId: string): DashboardRead<PaymentTransferDetail> {
  // SWR arms the poll before the seed reaches its cache, and then hands the interval function
  // nothing, so the transfer this render shows stands in. The function runs after render, once
  // `shown` is set.
  let shown: PaymentTransferDetail | undefined;
  const read = useDashboardRead(
    paymentsQueryKeys.paymentTransfer({ transferId }),
    () => fetchPaymentTransferFromDashboard(transferId),
    {
      // Inline, so the read that ends the payment's pending state ends the poll (AGENTS.md).
      refreshInterval: (value) => paymentTransferPollInterval(value?.data ?? shown),
      // Below the ramp's fastest cadence, so a ramp's poll is not deduped away (AGENTS.md).
      dedupingInterval: 2_000,
      refreshWhenHidden: false,
    }
  );
  if (read.status === "ready") shown = read.data;
  return read;
}
