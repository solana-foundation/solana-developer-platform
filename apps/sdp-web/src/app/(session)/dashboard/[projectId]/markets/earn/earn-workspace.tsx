"use client";

import { TreasurySolutionsWorkspace } from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/treasury-solutions-workspace";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { earnTabHref } from "@/lib/earn-routes";
import type { EarnProviderAccess } from "./earn-deposit-availability";
import { EarnIntegrationGuide } from "./earn-integration-guide";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";
import { useActiveEarnTab } from "./use-active-earn-tab";

/**
 * Earn's tabs switch in the browser (`?tab=` is shallow), so the server resolves what any tab
 * needs once and this picks the panel. A tab the deployment does not run falls back to
 * Strategies, as the header strip leaves it out. The server renders the tab the request names
 * (`DashboardUrlStateProvider`), so hydration mounts only that panel and starts only its reads.
 *
 * @param props - The workspace props.
 * @param props.apiBaseUrl - The public API address the Integration tab's snippets name.
 * @param props.providerAccess - Which providers this deployment can deposit into, or null when
 *   it could not be read.
 * @param props.strategyId - The strategy the Integration tab opens on, from `?strategy=`.
 * @returns The active tab's panel.
 */
export function EarnWorkspace({
  apiBaseUrl,
  providerAccess,
  strategyId,
}: {
  apiBaseUrl: string | null;
  providerAccess: EarnProviderAccess | null;
  strategyId: string | undefined;
}) {
  const { dashboardAccess, flags } = useDashboardWorkspace();
  const activeTab = useActiveEarnTab(dashboardAccess.capabilities, flags);
  switch (activeTab.id) {
    case "strategies":
    case "cash":
    case "movements":
      return <TreasurySolutionsWorkspace providerAccess={providerAccess} view={activeTab.id} />;
    case "customers":
      return <EmbeddedYieldDashboard integrationHref={earnTabHref("integration")} />;
    case "integration":
      return (
        <EarnIntegrationGuide
          apiBaseUrl={apiBaseUrl}
          providerAccess={providerAccess}
          strategyId={strategyId}
        />
      );
    default: {
      const exhaustive: never = activeTab;
      throw new Error(`Unhandled Earn tab: ${JSON.stringify(exhaustive)}`);
    }
  }
}
