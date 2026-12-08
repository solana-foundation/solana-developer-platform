import {
  DashboardWorkspaceOverviewPanel,
  dashboardOverviewColumnsClassName,
} from "@/components/dashboard-workspace-panel";
import {
  PaymentsActionsSkeleton,
  PaymentsActivitySkeleton,
  PaymentsBalanceSkeleton,
  PaymentsSummarySkeleton,
} from "./payments-command-center-skeletons";

export function PaymentsPageSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel
      aria-busy="true"
      className="flex min-w-0 flex-col gap-16 pt-4"
      data-loading-layout="payments-overview"
    >
      <div className={dashboardOverviewColumnsClassName}>
        <div className="min-w-0">
          <PaymentsBalanceSkeleton />
          <PaymentsSummarySkeleton />
        </div>
        <PaymentsActionsSkeleton />
      </div>
      <PaymentsActivitySkeleton />
    </DashboardWorkspaceOverviewPanel>
  );
}
