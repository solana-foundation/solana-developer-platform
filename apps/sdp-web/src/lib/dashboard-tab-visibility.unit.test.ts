import { describe, expect, it } from "vitest";
import type { DashboardFlags } from "@/flags/dashboard";
import { type DashboardCapabilities, resolveDashboardAccess } from "@/lib/dashboard-access";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import { visibleDashboardTabs } from "./dashboard-tab-visibility";
import { EARN_TABS } from "./earn-routes";

const TABS = [
  { id: "all" },
  { id: "keys", capability: "canManageApiKeys" },
  { id: "wallets", flag: "custody" },
  { id: "both", capability: "canManageApiKeys", flag: "custody" },
] as const satisfies readonly {
  id: string;
  capability?: keyof DashboardCapabilities;
  flag?: keyof DashboardFlags;
}[];

function visibleIds(role: "admin" | "viewer", custody: boolean): string[] {
  const { capabilities } = resolveDashboardAccess(role);
  const flags = { ...dashboardFlagsAt("experimental"), custody };
  return visibleDashboardTabs(TABS, capabilities, flags).map((tab) => tab.id);
}

describe("visibleDashboardTabs", () => {
  it("keeps every tab, in order, for a member who holds the capability where the flag is on", () => {
    expect(visibleIds("admin", true)).toEqual(["all", "keys", "wallets", "both"]);
  });

  it("drops a tab whose capability the member lacks", () => {
    expect(visibleIds("viewer", true)).toEqual(["all", "wallets"]);
  });

  it("drops a tab whose flag is off", () => {
    expect(visibleIds("admin", false)).toEqual(["all", "keys"]);
  });

  it("drops a tab naming a capability while the member's access is unknown", () => {
    const flags = { ...dashboardFlagsAt("experimental"), custody: true };

    expect(visibleDashboardTabs(TABS, null, flags).map((tab) => tab.id)).toEqual([
      "all",
      "wallets",
    ]);
  });

  it.each([
    [true, ["strategies", "cash", "movements", "customers", "integration"]],
    [false, ["strategies", "movements", "customers", "integration"]],
  ])("offers Earn's Cash only while custody runs (custody %s)", (custody, ids) => {
    const flags = { ...dashboardFlagsAt("beta"), custody };

    expect(visibleDashboardTabs(EARN_TABS, null, flags).map((tab) => tab.id)).toEqual(ids);
  });
});
