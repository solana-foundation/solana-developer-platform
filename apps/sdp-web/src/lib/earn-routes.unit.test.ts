import { describe, expect, it } from "vitest";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import {
  EARN_MOVEMENT_PARAM,
  EARN_STRATEGY_PARAM,
  earnTabHref,
  visibleEarnTabs,
} from "./earn-routes";

describe("earnTabHref", () => {
  it("opens the default tab with no query", () => {
    expect(earnTabHref("strategies")).toBe("/dashboard/markets/earn");
  });

  it.each(["cash", "movements", "customers", "integration"] as const)(
    "names the %s tab in ?tab=",
    (tab) => {
      expect(earnTabHref(tab)).toBe(`/dashboard/markets/earn?tab=${tab}`);
    }
  );

  it("adds the tab's own parameters after the tab, encoded", () => {
    expect(earnTabHref("movements", { [EARN_MOVEMENT_PARAM]: "em_1" })).toBe(
      "/dashboard/markets/earn?tab=movements&transaction=em_1"
    );
    expect(earnTabHref("integration", { [EARN_STRATEGY_PARAM]: "kamino/usdc vault" })).toBe(
      "/dashboard/markets/earn?tab=integration&strategy=kamino%2Fusdc+vault"
    );
  });

  it("keeps a parameter on the default tab without naming the tab", () => {
    expect(earnTabHref("strategies", { [EARN_STRATEGY_PARAM]: "strat_1" })).toBe(
      "/dashboard/markets/earn?strategy=strat_1"
    );
  });
});

describe("visibleEarnTabs", () => {
  it.each([
    [true, ["strategies", "cash", "movements", "customers", "integration"]],
    [false, ["strategies", "movements", "customers", "integration"]],
  ])("offers Cash only while custody runs (custody %s)", (custody, ids) => {
    const tabs = visibleEarnTabs({ ...dashboardFlagsAt("beta"), custody });

    expect(tabs.map((tab) => tab.id)).toEqual(ids);
  });
});
