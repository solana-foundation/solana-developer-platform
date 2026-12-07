/**
 * @vitest-environment jsdom
 */

import { render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-trailing-context";
import { DashboardUrlStateProvider } from "@/lib/dashboard-url-state";
import { EARN_TABS, type EarnTabId } from "@/lib/earn-routes";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import EarnLoading from "./earn/loading";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const EARN_URL = "/dashboard/prj_test_sandbox/markets/earn";

/** The marker each tab's skeleton carries. */
const TAB_SKELETONS = [
  ["strategies", '[data-loading-layout="earn-strategies"]'],
  ["movements", '[data-loading-layout="earn-movements"]'],
  ["customers", '[data-embedded-yield-loading="portfolio"]'],
  ["integration", '[data-embedded-yield-loading="integrate"]'],
] as const satisfies readonly (readonly [EarnTabId, string])[];

describe("Earn route loading", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
    resetDashboardNavigation();
  });

  it("covers every Earn tab", () => {
    expect(TAB_SKELETONS.map(([tab]) => tab)).toEqual(EARN_TABS.map((tab) => tab.id));
  });

  // A link to Movements must not load into the Strategies footprint.
  it.each(TAB_SKELETONS)("draws the %s tab's skeleton when ?tab= opens it", (tab, selector) => {
    window.history.replaceState(null, "", `${EARN_URL}?tab=${tab}`);
    const { container } = render(<EarnLoading />);

    expect(container.querySelector(selector)).not.toBeNull();
    expect(container.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(0);
  });

  // The read stamp portals into the tab row on Strategies and Movements, so their skeletons
  // hold its place and the header keeps its height when it mounts.
  it.each(TAB_SKELETONS)(
    "holds the read stamp's place in the tab row only where %s has one",
    (tab) => {
      window.history.replaceState(null, "", `${EARN_URL}?tab=${tab}`);
      const tabRow = document.createElement("div");
      document.body.append(tabRow);
      render(
        <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
          <EarnLoading />
        </DashboardHeaderTabsTrailingContext.Provider>
      );

      expect(tabRow.childElementCount).toBe(tab === "customers" || tab === "integration" ? 0 : 1);
      tabRow.remove();
    }
  );

  // A stale `?tab=cash` from before Cash was cut lands on Strategies, as the page does.
  it.each([EARN_URL, `${EARN_URL}?tab=cash`, `${EARN_URL}?tab=unknown`])(
    "draws Strategies under %s",
    (url) => {
      window.history.replaceState(null, "", url);
      const { container } = render(<EarnLoading />);

      expect(container.querySelector('[data-loading-layout="earn-strategies"]')).not.toBeNull();
    }
  );

  it("draws the requested tab's skeleton on the server too", () => {
    setDashboardUrl(`${EARN_URL}?tab=movements`, {});
    const markup = renderToStaticMarkup(
      <DashboardUrlStateProvider>
        <EarnLoading />
      </DashboardUrlStateProvider>
    );

    expect(markup).toContain('data-loading-layout="earn-movements"');
    expect(markup).not.toContain('data-loading-layout="earn-strategies"');
  });
});
