"use client";

import {
  EarnCashSkeleton,
  EarnIntegrationGuideSkeleton,
  EarnMovementsPageSkeleton,
  EarnStrategiesSkeleton,
  EmbeddedYieldPortfolioSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { EARN_TABS } from "@/lib/earn-routes";

/**
 * Earn while it loads, drawn for the tab `?tab=` opens so a link to Movements does not load
 * into the Strategies footprint, on the server too (`DashboardUrlStateProvider`).
 *
 * @returns The loading tab's skeleton.
 */
export function EarnPageSkeleton() {
  const tab = selectActiveDashboardTab(EARN_TABS, useDashboardTab());
  switch (tab.id) {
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
      const exhaustive: never = tab;
      throw new Error(`Unhandled Earn tab: ${JSON.stringify(exhaustive)}`);
    }
  }
}
