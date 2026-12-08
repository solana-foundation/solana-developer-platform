"use client";

import { useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { EARN_STRATEGY_PARAM, earnTabHref } from "@/lib/earn-routes";
import type { EarnProviderAccess } from "./earn-deposit-availability";
import { EarnIntegrationGuide } from "./earn-integration-guide";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";
import { EarnHoldingsWorkspace } from "./holdings/holdings-workspace";
import { useActiveEarnTab } from "./use-active-earn-tab";

/**
 * Earn's tabs switch in the browser (`?tab=` is shallow), so the server resolves what any tab
 * needs once and this picks the panel. A tab Earn does not have (a stale `?tab=cash`) falls
 * back to Strategies, as the header strip does. The server renders the tab the request names
 * (`DashboardUrlStateProvider`), so hydration mounts only that panel and starts only its reads.
 *
 * @param props - The workspace props.
 * @param props.apiBaseUrl - The public API address the Embed tab's snippets name.
 * @param props.providerAccess - Which providers this deployment can deposit into, or null when
 *   it could not be read.
 * @param props.hasActiveApiKey - Whether this project has an active key, or null when unread.
 * @returns The active tab's panel.
 */
export function EarnWorkspace({
  apiBaseUrl,
  hasActiveApiKey,
  providerAccess,
}: {
  apiBaseUrl: string | null;
  hasActiveApiKey: boolean | null;
  providerAccess: EarnProviderAccess | null;
}) {
  const activeTab = useActiveEarnTab();
  const strategyId = useDashboardSearchParam(EARN_STRATEGY_PARAM);
  switch (activeTab.id) {
    case "strategies":
    case "movements":
      return <EarnHoldingsWorkspace providerAccess={providerAccess} view={activeTab.id} />;
    case "customers":
      return <EmbeddedYieldDashboard integrationHref={earnTabHref("integration")} />;
    case "integration":
      return (
        <EarnIntegrationGuide
          apiBaseUrl={apiBaseUrl}
          hasActiveApiKey={hasActiveApiKey}
          key={strategyId}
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
