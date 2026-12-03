import type { DashboardFlags } from "@/flags/dashboard";
import type { DashboardCapabilities } from "@/lib/dashboard-access";

/** What decides whether a member sees a tab: a capability they must hold, a flag that must be on. */
export interface DashboardTabVisibility {
  capability?: keyof DashboardCapabilities;
  flag?: keyof DashboardFlags;
}

/**
 * The tabs a member sees, in order: a tab naming a capability needs the member to hold it, as a
 * header action does, and a tab naming a flag needs the deployment to run that module. The header
 * strip lists these; a page that renders the active panel must pick from the same set.
 *
 * @param tabs - The route's tab entries in display order.
 * @param capabilities - The member's capabilities.
 * @param flags - The deployment's flag snapshot.
 * @returns The visible tab entries, in the same order.
 */
export function visibleDashboardTabs<Tab extends { id: string } & DashboardTabVisibility>(
  tabs: readonly Tab[],
  capabilities: DashboardCapabilities,
  flags: DashboardFlags
): Tab[] {
  return tabs.filter(
    (tab) =>
      (tab.capability === undefined || capabilities[tab.capability]) &&
      (tab.flag === undefined || flags[tab.flag])
  );
}
