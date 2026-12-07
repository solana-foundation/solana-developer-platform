"use client";

import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";
import { EARN_TABS } from "@/lib/earn-routes";

/**
 * The Earn tab `?tab=` opens: the one the header strip selects, which the page renders and its
 * loading skeleton draws. A tab Earn does not have (a stale `?tab=cash`) opens Strategies, by
 * the strip's own rule (`selectActiveDashboardTab`).
 *
 * @param requestedTab - The tab of a page a loading screen paints in place of this URL (null for
 *   none); omitted, this URL's `?tab=`.
 * @returns The active Earn tab entry.
 */
export function useActiveEarnTab(requestedTab?: string | null) {
  const urlTab = useDashboardTab();
  return selectActiveDashboardTab(EARN_TABS, requestedTab === undefined ? urlTab : requestedTab);
}
