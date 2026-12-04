"use client";

import {
  EarnCashSkeleton,
  EarnIntegrationGuideSkeleton,
  EarnMovementsPageSkeleton,
  EarnStrategiesSkeleton,
  EmbeddedYieldPortfolioSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { DashboardFlags } from "@/flags/dashboard";
import { useActiveEarnTab } from "./use-active-earn-tab";

/**
 * Earn while it loads, drawn for the tab `?tab=` opens so a link to Movements does not load
 * into the Strategies footprint, on the server too (`DashboardUrlStateProvider`). It offers the
 * tabs the page does, so `?tab=cash` without custody loads Strategies, where the page lands.
 *
 * @param props - The skeleton's props.
 * @param props.flags - The deployment's flags from a loading screen drawn before the workspace;
 *   the route's own loading state reads the workspace's.
 * @param props.tab - The tab of the page a loading screen paints in place of this URL (null for
 *   none), as `/workspace-loading` does; omitted, the skeleton reads this URL's `?tab=`.
 * @returns The loading tab's skeleton.
 */
export function EarnPageSkeleton({ flags, tab }: { flags?: DashboardFlags; tab?: string | null }) {
  const workspace = useOptionalDashboardWorkspace();
  const activeTab = useActiveEarnTab(
    workspace?.dashboardAccess.capabilities ?? null,
    flags ?? workspace?.flags,
    tab
  );
  switch (activeTab.id) {
    case "strategies":
      return <EarnStrategiesSkeleton />;
    case "cash":
      return <EarnCashSkeleton />;
    case "movements":
      return <EarnMovementsPageSkeleton />;
    case "customers":
      return <EmbeddedYieldPortfolioSkeleton />;
    case "integration":
      return <EarnIntegrationGuideSkeleton />;
    default: {
      const exhaustive: never = activeTab;
      throw new Error(`Unhandled Earn tab: ${JSON.stringify(exhaustive)}`);
    }
  }
}
