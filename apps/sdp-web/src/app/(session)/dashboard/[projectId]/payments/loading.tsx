import { DashboardTabRouteSkeleton } from "@/components/dashboard-tab-route-skeleton";
import { PaymentsPageSkeleton } from "./payments-page-skeleton";

export default function PaymentsLoading() {
  return <DashboardTabRouteSkeleton overview={<PaymentsPageSkeleton />} />;
}
