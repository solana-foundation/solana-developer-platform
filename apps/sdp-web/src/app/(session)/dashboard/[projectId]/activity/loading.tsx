"use client";

import { PaymentsTransactionsPageSkeleton } from "@/app/(session)/dashboard/[projectId]/payments/payments-route-skeletons";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";

export default function TransactionsLoading() {
  const { flags } = useDashboardWorkspace();
  return <PaymentsTransactionsPageSkeleton flags={flags} />;
}
