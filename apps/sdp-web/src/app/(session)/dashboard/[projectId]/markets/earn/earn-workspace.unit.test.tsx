// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { DashboardUrlStateProvider, replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { dashboardFlagsAt } from "@/test/release-channel-flags";

const mocks = vi.hoisted(() => ({ custody: true, treasuryMounts: 0 }));

vi.mock("next/navigation", () => import("@/test/next-navigation"));

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({
    dashboardAccess: resolveDashboardAccess("admin"),
    flags: { ...dashboardFlagsAt("beta"), custody: mocks.custody },
  }),
}));
vi.mock(
  "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/treasury-solutions-workspace",
  () => ({
    TreasurySolutionsWorkspace: ({ view }: { view: string }) => {
      useEffect(() => {
        mocks.treasuryMounts += 1;
      }, []);
      return <div data-panel="treasury" data-view={view} />;
    },
  })
);
vi.mock("./embedded-yield-dashboard", () => ({
  EmbeddedYieldDashboard: ({ integrationHref }: { integrationHref: string }) => (
    <div data-panel="customers" data-href={integrationHref} />
  ),
}));
vi.mock("./earn-integration-guide", () => ({
  EarnIntegrationGuide: ({ strategyId }: { strategyId: string | undefined }) => (
    <div data-panel="integration" data-strategy={strategyId} />
  ),
}));

import { EarnWorkspace } from "./earn-workspace";

const EARN_URL = "/dashboard/prj_test_sandbox/markets/earn";

function renderAt(search: string) {
  window.history.replaceState(null, "", `${EARN_URL}${search}`);
  return render(<EarnWorkspace apiBaseUrl={null} providerAccess={null} strategyId="strat_1" />)
    .container;
}

function panel(container: HTMLElement): Record<string, string | undefined> {
  const element = container.querySelector<HTMLElement>("[data-panel]");
  if (element === null) throw new Error("EarnWorkspace rendered no panel");
  return { ...element.dataset };
}

beforeEach(() => {
  mocks.custody = true;
  mocks.treasuryMounts = 0;
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  resetDashboardNavigation();
});

describe("EarnWorkspace", () => {
  it.each([
    ["", "strategies"],
    ["?tab=cash", "cash"],
    ["?tab=movements", "movements"],
    ["?tab=unknown", "strategies"],
  ])("renders the holdings workspace's view for %s", (search, view) => {
    expect(panel(renderAt(search))).toEqual({ panel: "treasury", view });
  });

  it("falls back to Strategies on Cash where custody does not run, as the strip leaves it out", () => {
    mocks.custody = false;

    expect(panel(renderAt("?tab=cash"))).toEqual({ panel: "treasury", view: "strategies" });
  });

  it("renders Customers with Integrate leading to the Integration tab", () => {
    expect(panel(renderAt("?tab=customers"))).toEqual({
      panel: "customers",
      href: "/dashboard/markets/earn?tab=integration",
    });
  });

  it("renders Integration on the strategy ?strategy= named", () => {
    expect(panel(renderAt("?tab=integration"))).toEqual({
      panel: "integration",
      strategy: "strat_1",
    });
  });

  // One holdings workspace serves the three tabs, so an open deposit or withdrawal dialog and
  // the reads behind it survive a tab switch.
  it("keeps the holdings workspace mounted across Strategies, Cash and Movements", () => {
    const container = renderAt("");

    act(() => replaceDashboardSearchParams({ tab: "cash" }));
    expect(panel(container)).toEqual({ panel: "treasury", view: "cash" });
    act(() => replaceDashboardSearchParams({ tab: "movements" }));
    expect(panel(container)).toEqual({ panel: "treasury", view: "movements" });

    expect(mocks.treasuryMounts).toBe(1);
  });

  // The server renders the tab the request names, so hydration never mounts the Strategies
  // panel, and never starts its holdings reads (and their RPC), on a page opened elsewhere.
  it.each([
    ["?tab=customers", { panel: "customers", href: "/dashboard/markets/earn?tab=integration" }],
    ["?tab=integration", { panel: "integration", strategy: "strat_1" }],
  ])("hydrates %s without mounting the holdings workspace", async (search, expected) => {
    window.history.replaceState(null, "", `${EARN_URL}${search}`);
    setDashboardUrl(`${EARN_URL}${search}`, {});
    const element = (
      <DashboardUrlStateProvider>
        <EarnWorkspace apiBaseUrl={null} providerAccess={null} strategyId="strat_1" />
      </DashboardUrlStateProvider>
    );
    const container = document.createElement("div");
    container.innerHTML = renderToString(element);
    // The server drew the requested tab, not Strategies.
    expect(panel(container)).toEqual(expected);
    document.body.append(container);

    await act(async () => {
      hydrateRoot(container, element);
    });

    expect(panel(container)).toEqual(expected);
    expect(mocks.treasuryMounts).toBe(0);
    container.remove();
  });
});
