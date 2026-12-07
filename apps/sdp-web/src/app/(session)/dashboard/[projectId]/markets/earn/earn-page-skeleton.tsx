"use client";

import {
  EarnIntegrationGuideSkeleton,
  EarnMovementsPageSkeleton,
  EarnStrategiesSkeleton,
  EmbeddedYieldPortfolioSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { useActiveEarnTab } from "./use-active-earn-tab";

/**
 * Earn while it loads, drawn for the tab `?tab=` opens so a link to Movements does not load
 * into the Strategies footprint, on the server too (`DashboardUrlStateProvider`). It picks the
 * tab the page does, so a stale `?tab=cash` loads Strategies, where the page lands.
 *
 * @param props - The skeleton's props.
 * @param props.tab - The tab of the page a loading screen paints in place of this URL (null for
 *   none), as `/workspace-loading` does; omitted, the skeleton reads this URL's `?tab=`.
 * @returns The loading tab's skeleton.
 */
export function EarnPageSkeleton({ tab }: { tab?: string | null }) {
  const activeTab = useActiveEarnTab(tab);
  switch (activeTab.id) {
    case "strategies":
      return <EarnStrategiesSkeleton />;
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
