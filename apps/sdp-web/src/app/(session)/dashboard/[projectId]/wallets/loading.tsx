import { WalletsOverviewSkeleton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-route-skeletons";
import { DashboardTabRouteSkeleton } from "@/components/dashboard-tab-route-skeleton";

export default function WalletsLoading() {
  return <DashboardTabRouteSkeleton overview={<WalletsOverviewSkeleton />} />;
}
