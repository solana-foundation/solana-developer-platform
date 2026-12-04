"use client";

import type { DashboardFlags } from "@/flags/dashboard";
import type { DashboardCapabilities } from "@/lib/dashboard-access";
import { visibleDashboardTabs } from "@/lib/dashboard-tab-visibility";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { EARN_TABS } from "@/lib/earn-routes";

/**
 * The Earn tab `?tab=` opens: the one the header strip selects, which the page renders and its
 * loading skeleton draws. A tab the deployment does not run (Cash without custody) opens
 * Strategies, as the strip leaves it out: the same rule (`visibleDashboardTabs`) picks both.
 *
 * @param capabilities - The member's capabilities, or null before the workspace knows them.
 * @param flags - The deployment's flags; a loading screen drawn before them offers every tab.
 * @param requestedTab - The tab of a page a loading screen paints in place of this URL (null for
 *   none); omitted, this URL's `?tab=`.
 * @returns The active Earn tab entry.
 */
export function useActiveEarnTab(
  capabilities: DashboardCapabilities | null,
  flags: DashboardFlags | undefined,
  requestedTab?: string | null
) {
  const urlTab = useDashboardTab();
  return selectActiveDashboardTab(
    flags === undefined ? EARN_TABS : visibleDashboardTabs(EARN_TABS, capabilities, flags),
    requestedTab === undefined ? urlTab : requestedTab
  );
}
