"use client";

import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import {
  fetchPaymentRequestsListFromBrowser,
  type PaymentRequestsListPage,
  type PaymentRequestsListState,
} from "./payment-requests-page.data";

/** The Requests list's page as the URL names it, read through the key its page seeds. */
export function usePaymentRequestsList({
  page,
  pageSize,
  status,
}: PaymentRequestsListState): DashboardRead<PaymentRequestsListPage> {
  return useDashboardRead(
    paymentsQueryKeys.paymentRequests({ page, pageSize, status }),
    () => fetchPaymentRequestsListFromBrowser({ page, pageSize, status }),
    {}
  );
}
