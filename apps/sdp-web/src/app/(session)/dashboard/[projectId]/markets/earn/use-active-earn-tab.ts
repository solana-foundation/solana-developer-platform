"use client";

import type { DashboardFlags } from "@/flags/dashboard";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { EARN_TABS, visibleEarnTabs } from "@/lib/earn-routes";

/**
 * The Earn tab `?tab=` opens: the one the header strip selects, which the page renders and its
 * loading skeleton draws. A tab the deployment does not run (Cash without custody) opens
 * Strategies, as the strip leaves it out.
 *
 * @param flags - The deployment's flags; a loading screen drawn before them offers every tab.
 * @returns The active Earn tab entry.
 */
export function useActiveEarnTab(flags: DashboardFlags | undefined) {
  return selectActiveDashboardTab(
    flags === undefined ? EARN_TABS : visibleEarnTabs(flags),
    useDashboardTab()
  );
}
